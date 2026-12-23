"use strict";

const { spawn, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

/**
 * Módulo de Terminal Interactiva Windows (PowerShell / CMD)
 * - Acceso estricto: requireLogin + solo localhost (127.0.0.1 / ::1)
 * - Sesiones persistentes en memoria aunque cambies de módulo en la Bóveda
 * - Streaming SSE en vivo + buffer de historial por sesión
 */
module.exports = function registerTerminalRoutes(app, { pool, requireLogin }) {
  pool
    .query(`
      CREATE TABLE IF NOT EXISTS terminal_atajos (
        id SERIAL PRIMARY KEY,
        nombre TEXT NOT NULL,
        ruta TEXT NOT NULL DEFAULT '',
        comando TEXT NOT NULL DEFAULT '',
        icono TEXT NOT NULL DEFAULT '🚀',
        java_rapido BOOLEAN NOT NULL DEFAULT TRUE,
        grupo TEXT NOT NULL DEFAULT '',
        favorito BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE terminal_atajos ADD COLUMN IF NOT EXISTS java_rapido BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE terminal_atajos ADD COLUMN IF NOT EXISTS grupo TEXT NOT NULL DEFAULT '';
      ALTER TABLE terminal_atajos ADD COLUMN IF NOT EXISTS favorito BOOLEAN NOT NULL DEFAULT FALSE;
    `)
    .catch((e) => console.error("[Terminal] Error creando/actualizando tabla terminal_atajos:", e.message));

  function onlyLocalhost(req, res, next) {
    const ip = String(req.ip || (req.socket && req.socket.remoteAddress) || "").trim();
    const isLocal =
      ip === "127.0.0.1" ||
      ip === "::1" ||
      ip === "::ffff:127.0.0.1" ||
      ip === "localhost";
    if (!isLocal) {
      return res.status(403).json({
        ok: false,
        error: "La terminal solo está permitida desde este mismo equipo (localhost).",
      });
    }
    next();
  }

  const sessions = new Map();
  const globalClients = new Set();
  let seqCounter = 1;
  const BASE_ENV = Object.assign({}, process.env, { FORCE_COLOR: "0" });

  function getDefaultCwd() {
    const home = os.homedir();
    try {
      if (fs.existsSync(home)) return home;
    } catch (_) {}
    return process.cwd();
  }

  let cachedDrives = null;
  let cachedDrivesAt = 0;
  function listWindowsDrives() {
    const now = Date.now();
    if (cachedDrives && now - cachedDrivesAt < 60000) return cachedDrives;
    const drives = [];
    for (let code = 67; code <= 90; code++) {
      const letter = String.fromCharCode(code) + ":\\";
      try {
        if (fs.existsSync(letter)) drives.push(letter);
      } catch (_) {}
    }
    cachedDrives = drives.length ? drives : ["C:\\"];
    cachedDrivesAt = now;
    return cachedDrives;
  }

  // Si un .bat (ej. lanzar.bat) solo contiene una línea simple `java ...` sin variables %VAR% ni operadores,
  // la ejecutamos directamente con java.exe sin intermediario cmd.exe (ahorra proceso extra y arranca más rápido).
  function tryUnwrapSimpleBat(batInner, cwd) {
    try {
      const parts = parseCommandArgs(batInner);
      if (parts.length !== 1) return null; // si pasan argumentos al .bat (%1), mejor usar cmd.exe
      const fullPath = path.resolve(cwd, parts[0]);
      if (!fs.existsSync(fullPath)) return null;
      const st = fs.statSync(fullPath);
      if (!st.isFile() || st.size > 16384) return null;
      const raw = fs.readFileSync(fullPath, "utf8");
      const useful = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => {
          if (!l) return false;
          if (/^@?echo\s+(off|on)$/i.test(l)) return false;
          if (/^(rem\b|::)/i.test(l)) return false;
          if (/^@?chcp\s+/i.test(l)) return false;
          if (/^@?title\s+/i.test(l)) return false;
          return true;
        });
      if (useful.length !== 1) return null;
      const line = useful[0].replace(/^@/, "").trim();
      if (/[%|&;<>^!]/.test(line)) return null;
      if (!/^java(?:w)?(?:\.exe)?\s+/i.test(line)) return null;
      const javaParts = parseCommandArgs(line);
      if (javaParts.length < 2) return null;
      return { bin: javaParts[0], args: javaParts.slice(1), line };
    } catch (_) {
      return null;
    }
  }

  function pushBuffer(sess, item) {
    sess.buffer.push(item);
    if (sess.buffer.length > 1500) sess.buffer.splice(0, sess.buffer.length - 1500);
  }

  function sendEvent(sess, eventName, payload) {
    if (!sess) return;
    if (eventName === "out") {
      pushBuffer(sess, { type: "out", stream: payload.stream, text: payload.text });
    } else if (eventName === "cmd") {
      pushBuffer(sess, { type: "cmd", prompt: payload.prompt, command: payload.command });
    } else if (eventName === "clear") {
      sess.buffer = [];
    }
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sess.clients) {
      try {
        client.write(data);
        if (typeof client.flush === "function") client.flush();
      } catch (_) {}
    }
    if (globalClients.size > 0) {
      const gData = `event: msg\ndata: ${JSON.stringify({ sessionId: sess.id, type: eventName, payload })}\n\n`;
      for (const gc of globalClients) {
        try {
          gc.write(gData);
          if (typeof gc.flush === "function") gc.flush();
        } catch (_) {}
      }
    }
  }

  function killProcessTree(child) {
    if (!child || !child.pid) return;
    try {
      if (process.platform === "win32") {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
      } else {
        child.kill("SIGKILL");
      }
    } catch (_) {}
  }

  function parseCommandArgs(str) {
    const args = [];
    let cur = "";
    let quote = null;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (quote) {
        if (ch === quote) quote = null;
        else cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (cur) { args.push(cur); cur = ""; }
      } else {
        cur += ch;
      }
    }
    if (cur) args.push(cur);
    return args;
  }

  function summarizeSession(s) {
    return {
      id: s.id,
      name: s.name,
      cwd: s.cwd,
      shell: s.shell,
      running: !!s.proc,
      command: s.currentCommand || "",
      lastCommand: s.lastCommand || s.currentCommand || "",
      errorCount: s.errorCount || 0,
      lastError: s.lastError || "",
      lastLines: s.buffer.slice(-25),
    };
  }

  // Vista principal /terminal
  app.get("/terminal", requireLogin, onlyLocalhost, (req, res) => {
    res.render("terminal", {
      title: "Terminal Windows",
      active: "terminal",
      defaultCwd: getDefaultCwd(),
      drives: listWindowsDrives(),
    });
  });

  // Listar todas las sesiones activas (para reconexión y widget flotante global)
  app.get("/api/terminal/sessions", requireLogin, onlyLocalhost, (req, res) => {
    const list = [];
    for (const s of sessions.values()) list.push(summarizeSession(s));
    res.json({ ok: true, sessions: list });
  });

  // Inyecta flags de arranque rápido para Java 8 sin duplicar ni chocar con un GC ya definido (ej. UseG1GC)
  function applyJavaFastFlags(args) {
    const list = Array.isArray(args) ? args.slice() : [];
    const joined = list.join(" ");
    const extra = [];
    if (!/TieredStopAtLevel/i.test(joined)) extra.push("-XX:TieredStopAtLevel=1");
    if (!/-Xverify/i.test(joined)) extra.push("-Xverify:none");
    if (!/-XX:\+Use\w+GC/i.test(joined)) extra.push("-XX:+UseSerialGC");
    return extra.concat(list);
  }

  // Extraer lógica de ejecución en función reutilizable (para /exec y arranque en 1 sola petición desde /session)
  function executeInSession(sess, rawCmd, opts) {
    const javaFast = !!(opts && opts.javaFast);
    if (!rawCmd) return { ok: true, cwd: sess.cwd };

    // Si hay un proceso en ejecución, enviar texto a su stdin
    if (sess.proc && sess.proc.stdin && !sess.proc.stdin.destroyed) {
      sess.proc.stdin.write(rawCmd + "\r\n");
      sendEvent(sess, "out", { stream: "in", text: rawCmd + "\n" });
      return { ok: true, sentToStdin: true, cwd: sess.cwd };
    }

    const pfx = sess.shell === "cmd" ? "" : "PS ";
    sendEvent(sess, "cmd", { prompt: `${pfx}${sess.cwd}>`, command: rawCmd });

    if (/^(cls|clear)$/i.test(rawCmd)) {
      sendEvent(sess, "clear", {});
      return { ok: true, cwd: sess.cwd };
    }

    if (/^[A-Za-z]:\\?$/.test(rawCmd)) {
      const target = rawCmd.endsWith("\\") ? rawCmd.toUpperCase() : rawCmd.toUpperCase() + "\\";
      try {
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
          sess.cwd = target;
          sendEvent(sess, "cwd", { cwd: sess.cwd });
          return { ok: true, cwd: sess.cwd };
        }
      } catch (_) {}
      sendEvent(sess, "out", { stream: "err", text: `No se encuentra la unidad ${target}\n` });
      return { ok: true, cwd: sess.cwd };
    }

    const cdMatch = /^(?:cd|chdir|sl|set-location)(\.\.|\\|\/|\s+.*)?$/i.exec(rawCmd);
    if (cdMatch) {
      let arg = (cdMatch[1] || "").trim();
      if (!arg) {
        sendEvent(sess, "out", { stream: "out", text: sess.cwd + "\n" });
        return { ok: true, cwd: sess.cwd };
      }
      arg = arg.replace(/^\/d\s+/i, "").trim();
      if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
        arg = arg.slice(1, -1);
      }
      if (arg === "~") arg = os.homedir();
      const target = path.resolve(sess.cwd, arg);
      try {
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
          sess.cwd = target;
          sendEvent(sess, "cwd", { cwd: sess.cwd });
          return { ok: true, cwd: sess.cwd };
        }
        sendEvent(sess, "out", {
          stream: "err",
          text: `No se encuentra la ruta de acceso '${target}' porque no existe.\n`,
        });
        return { ok: true, cwd: sess.cwd };
      } catch (err) {
        sendEvent(sess, "out", { stream: "err", text: `Error accediendo a '${target}': ${err.message}\n` });
        return { ok: true, cwd: sess.cwd };
      }
    }

    // Ejecución ultrarrápida: binarios directos (~10ms) y cmd.exe (~20ms)
    let bin, args, hideWin = true, verbatimArgs = false;
    const hasShellOps = /[|&;<>`$]/.test(rawCmd);
    const isDirectJava = /^java(?:w)?(?:\.exe)?\s+/i.test(rawCmd) && !hasShellOps;
    const isCmdWrapper = /^cmd(?:\.exe)?\s+\/c\s+/i.test(rawCmd);
    const isBatDirect = /^(?:"[^"]+\.(?:bat|cmd)"|'[^']+\.(?:bat|cmd)'|[^\s"']+\.(?:bat|cmd))(?:\s+.*)?$/i.test(rawCmd) && !hasShellOps;
    const isDirectFastBin = /^(git|node|npm|npx|psql|pg_dump|ping|taskkill|netstat|ipconfig|whoami|hostname|curl|python|py|where|dotnet|mvn|gradle|adb|docker)(?:\.exe)?(\s|$)/i.test(rawCmd) && !hasShellOps;
    const isFastCmdBuiltin = /^(dir|ls|type|cat|echo|set|ver|mkdir|md|rmdir|rd|del|copy|move|ren|findstr|tree)(\s|$)/i.test(rawCmd) && !/[`$]/.test(rawCmd);

    if (isDirectJava || isDirectFastBin) {
      const parts = parseCommandArgs(rawCmd);
      bin = parts[0];
      args = isDirectJava && javaFast ? applyJavaFastFlags(parts.slice(1)) : parts.slice(1);
      hideWin = !isDirectJava;
      if (isDirectJava && javaFast) {
        sendEvent(sess, "out", { stream: "ok", text: `⚡ Java rápido: ${bin} ${args.join(" ")}\n` });
      }
    } else if (isCmdWrapper || isBatDirect) {
      let inner = isCmdWrapper ? rawCmd.replace(/^cmd(?:\.exe)?\s+\/c\s+/i, "").trim() : rawCmd.trim();
      inner = inner.replace(/^["']([^"'\s]+)["']$/, "$1");
      inner = inner.replace(/^([^\s"']+)/, (tok) => tok.replace(/\//g, "\\"));
      const unwrapped = tryUnwrapSimpleBat(inner, sess.cwd);
      if (unwrapped) {
        bin = unwrapped.bin;
        args = javaFast ? applyJavaFastFlags(unwrapped.args) : unwrapped.args;
        hideWin = false;
        verbatimArgs = false;
        const shownLine = javaFast ? `⚡ ${bin} ${args.join(" ")}` : unwrapped.line;
        sendEvent(sess, "out", { stream: javaFast ? "ok" : "info", text: `${sess.cwd}>${shownLine}\n` });
      } else {
        bin = "cmd.exe";
        args = ["/d", "/c", inner];
        hideWin = false;
        verbatimArgs = true;
      }
    } else if (sess.shell === "cmd" || isFastCmdBuiltin) {
      bin = "cmd.exe";
      const cmdClean = rawCmd.replace(/^ls(\s|$)/i, "dir$1").replace(/^cat(\s|$)/i, "type$1");
      args = ["/d", "/c", "chcp 65001 >nul & " + cmdClean];
      verbatimArgs = true;
    } else {
      bin = "powershell.exe";
      const psScript =
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
        "$OutputEncoding = [System.Text.Encoding]::UTF8; " +
        rawCmd;
      args = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript];
    }

    sess.currentCommand = rawCmd;
    sess.lastCommand = rawCmd;
    sess.errorCount = 0;
    sess.lastError = "";
    sendEvent(sess, "status", { running: true, command: rawCmd });

    const child = spawn(bin, args, {
      cwd: sess.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: hideWin,
      windowsVerbatimArguments: verbatimArgs,
      env: BASE_ENV,
    });
    sess.proc = child;

    const ERROR_RE = /\b(ERROR|FATAL|Exception|Caused by:|OutOfMemoryError)\b/i;
    function trackErrors(txt, isStderr) {
      if (!txt) return;
      if (isStderr || ERROR_RE.test(txt)) {
        const errLine = txt.split(/\r?\n/).find((l) => ERROR_RE.test(l)) || txt.split(/\r?\n/)[0] || "";
        if (errLine.trim()) {
          sess.errorCount = (sess.errorCount || 0) + 1;
          sess.lastError = errLine.trim().slice(0, 140);
        }
      }
    }

    child.stdout.on("data", (chunk) => {
      sess.lastActivity = Date.now();
      const txt = chunk.toString("utf8");
      trackErrors(txt, false);
      sendEvent(sess, "out", { stream: "out", text: txt });
    });
    child.stderr.on("data", (chunk) => {
      sess.lastActivity = Date.now();
      const txt = chunk.toString("utf8");
      trackErrors(txt, true);
      sendEvent(sess, "out", { stream: "err", text: txt });
    });
    child.on("error", (err) => {
      if (sess.proc === child) { sess.proc = null; sess.currentCommand = ""; }
      sendEvent(sess, "out", { stream: "err", text: `Error al iniciar '${bin}': ${err.message}\n` });
      sendEvent(sess, "status", { running: false, code: -1 });
    });
    child.on("close", (code) => {
      if (sess.proc === child) { sess.proc = null; sess.currentCommand = ""; }
      sendEvent(sess, "status", { running: false, code: code === null ? 0 : code });
    });

    return { ok: true, pid: child.pid, cwd: sess.cwd };
  }

  // Crear sesión de terminal (acepta `command` opcional para crear y lanzar en 1 sola petición HTTP)
  app.post("/api/terminal/session", requireLogin, onlyLocalhost, (req, res) => {
    const id = crypto.randomBytes(8).toString("hex");
    let cwd = String((req.body && req.body.cwd) || "").trim() || getDefaultCwd();
    try {
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) cwd = getDefaultCwd();
    } catch (_) {
      cwd = getDefaultCwd();
    }
    const shell = req.body && req.body.shell === "cmd" ? "cmd" : "powershell";
    const name = String((req.body && req.body.name) || "").trim() || ((shell === "cmd" ? "cmd " : "powershell ") + (seqCounter++));
    const sess = {
      id,
      name,
      cwd,
      shell,
      proc: null,
      currentCommand: "",
      buffer: [
        {
          type: "out",
          stream: "info",
          text: `⚡ Consola lista en ${cwd} — escribe directo aquí (Tab = sugerencias, clic derecho = pegar).\n`,
        },
      ],
      clients: new Set(),
      lastActivity: Date.now(),
    };
    sessions.set(id, sess);
    const initCmd = String((req.body && req.body.command) || "").trim();
    const initJavaFast = !!(req.body && req.body.javaFast);
    let executed = false;
    if (initCmd) {
      try { executeInSession(sess, initCmd, { javaFast: initJavaFast }); executed = true; } catch (_) {}
    }
    res.json({ ok: true, executed, session: summarizeSession(sess) });
  });

  // Renombrar / cambiar tipo de shell
  app.patch("/api/terminal/session/:id", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (!sess) return res.status(404).json({ ok: false, error: "Sesión no encontrada" });
    if (req.body && typeof req.body.name === "string" && req.body.name.trim()) {
      sess.name = req.body.name.trim().slice(0, 32);
    }
    if (req.body && (req.body.shell === "cmd" || req.body.shell === "powershell")) {
      sess.shell = req.body.shell;
    }
    res.json({ ok: true, session: summarizeSession(sess) });
  });

  // Stream SSE único multiplexado para TODAS las consolas (evita el límite de 6 conexiones HTTP/1.1 de Chrome)
  app.get("/api/terminal/stream-all", requireLogin, onlyLocalhost, (req, res) => {
    if (req.socket && req.socket.setNoDelay) req.socket.setNoDelay(true);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (res.flushHeaders) res.flushHeaders();

    globalClients.add(res);
    const snap = [];
    for (const s of sessions.values()) {
      snap.push({
        id: s.id,
        name: s.name,
        cwd: s.cwd,
        shell: s.shell,
        running: !!s.proc,
        command: s.currentCommand || "",
        lastCommand: s.lastCommand || s.currentCommand || "",
        buffer: s.buffer,
      });
    }
    res.write(`event: init_all\ndata: ${JSON.stringify({ sessions: snap })}\n\n`);
    if (typeof res.flush === "function") res.flush();

    const hb = setInterval(() => {
      try { res.write(": ping\n\n"); } catch (_) {}
    }, 20000);

    req.on("close", () => {
      clearInterval(hb);
      globalClients.delete(res);
    });
  });

  // Stream SSE en tiempo real (reproduce el buffer previo al reconectar)
  app.get("/api/terminal/stream/:id", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (!sess) return res.status(404).end();

    if (req.socket && req.socket.setNoDelay) req.socket.setNoDelay(true);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (res.flushHeaders) res.flushHeaders();

    sess.clients.add(res);
    sess.lastActivity = Date.now();

    res.write(
      `event: init\ndata: ${JSON.stringify({
        id: sess.id,
        name: sess.name,
        cwd: sess.cwd,
        shell: sess.shell,
        running: !!sess.proc,
        command: sess.currentCommand || "",
        lastCommand: sess.lastCommand || sess.currentCommand || "",
        buffer: sess.buffer,
      })}\n\n`
    );

    const hb = setInterval(() => {
      try { res.write(": ping\n\n"); } catch (_) {}
    }, 20000);

    req.on("close", () => {
      clearInterval(hb);
      sess.clients.delete(res);
    });
  });

  // Ejecutar comando en la sesión
  app.post("/api/terminal/exec/:id", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (!sess) return res.status(404).json({ ok: false, error: "Sesión no encontrada" });
    sess.lastActivity = Date.now();

    const rawCmd = String((req.body && req.body.command) || "").trim();
    if (req.body && (req.body.shell === "cmd" || req.body.shell === "powershell")) {
      sess.shell = req.body.shell;
    }
    // Si viene un cwd explícito (ej. clic ▶ en el explorador), actualizar ruta en la misma petición sin round-trip extra
    if (req.body && typeof req.body.cwd === "string" && req.body.cwd.trim() && !sess.proc) {
      const targetCwd = req.body.cwd.trim();
      try {
        if (targetCwd.toLowerCase() !== sess.cwd.toLowerCase() && fs.existsSync(targetCwd) && fs.statSync(targetCwd).isDirectory()) {
          sess.cwd = targetCwd;
          sendEvent(sess, "cwd", { cwd: sess.cwd });
        }
      } catch (_) {}
    }
    try {
      const result = executeInSession(sess, rawCmd, { javaFast: !!(req.body && req.body.javaFast) });
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Lanzar programa (.jar / .bat / .exe) en ventana nativa visible de Windows (SW_SHOWNORMAL = 1)
  app.post("/api/terminal/launch/:id", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (!sess) return res.status(404).json({ ok: false, error: "Sesión no encontrada" });
    const rawCmd = String((req.body && req.body.command) || "").trim();
    if (!rawCmd) return res.status(400).json({ ok: false, error: "Indica un comando a lanzar." });
    try {
      const vbsPath = path.join(__dirname, "tools", "lanzar_visible.vbs");
      const child = spawn("wscript.exe", ["//B", "//Nologo", vbsPath, sess.cwd, rawCmd], {
        cwd: sess.cwd,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      sendEvent(sess, "out", {
        stream: "ok",
        text: `🪟 Lanzado en ventana visible de Windows: ${rawCmd} (en ${sess.cwd})\n`,
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Leer archivo de texto/configuración para editar o seguir en vivo (tail) dentro de /terminal
  app.get("/api/terminal/file", requireLogin, onlyLocalhost, (req, res) => {
    const filePath = String(req.query.path || "").trim();
    if (!filePath) return res.status(400).json({ ok: false, error: "Ruta requerida." });
    try {
      if (!fs.existsSync(filePath)) return res.status(404).json({ ok: false, error: "Archivo no encontrado." });
      const st = fs.statSync(filePath);
      if (st.isDirectory()) return res.status(400).json({ ok: false, error: "Es una carpeta, no un archivo." });
      const since = Number(req.query.since || 0);
      const sinceSize = req.query.sinceSize !== undefined ? Number(req.query.sinceSize) : -1;
      if (since > 0 && Math.floor(st.mtimeMs) === Math.floor(since) && (sinceSize < 0 || st.size === sinceSize)) {
        return res.json({ ok: true, unchanged: true, mtimeMs: st.mtimeMs, size: st.size });
      }
      // Lectura incremental ultrarrápida (solo los bytes nuevos agregados al log)
      const offset = Number(req.query.offset || 0);
      if (req.query.tail === "1" && offset > 0 && st.size > offset && (st.size - offset) <= 512 * 1024) {
        const deltaLen = st.size - offset;
        const fd = fs.openSync(filePath, "r");
        const buf = Buffer.alloc(deltaLen);
        fs.readSync(fd, buf, 0, deltaLen, offset);
        fs.closeSync(fd);
        return res.json({
          ok: true,
          delta: true,
          path: filePath,
          name: path.basename(filePath),
          ext: path.extname(filePath).toLowerCase(),
          mtimeMs: st.mtimeMs,
          size: st.size,
          content: buf.toString("utf8")
        });
      }
      // Si el log pesa más de 2 MB y se pide en modo tail, leemos los últimos 512 KB para no saturar el navegador
      let content = "";
      let truncated = false;
      if (st.size > 2 * 1024 * 1024) {
        if (req.query.tail === "1") {
          const tailBytes = 512 * 1024;
          const fd = fs.openSync(filePath, "r");
          const buf = Buffer.alloc(tailBytes);
          fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
          fs.closeSync(fd);
          content = buf.toString("utf8");
          const firstNl = content.indexOf("\n");
          if (firstNl > 0) content = content.slice(firstNl + 1);
          truncated = true;
        } else {
          return res.status(400).json({ ok: false, error: "El archivo supera 2 MB (demasiado grande para editar aquí)." });
        }
      } else {
        content = fs.readFileSync(filePath, "utf8");
      }
      res.json({
        ok: true,
        path: filePath,
        name: path.basename(filePath),
        ext: path.extname(filePath).toLowerCase(),
        size: st.size,
        mtimeMs: st.mtimeMs,
        truncated,
        content,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Limpiar alerta de error en una sesión
  app.post("/api/terminal/session/:id/ack-error", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (sess) { sess.errorCount = 0; sess.lastError = ""; }
    res.json({ ok: true });
  });

  // Monitor rápido de procesos Java y puertos TCP activos en Windows (tasklist + netstat, < 80ms)
  app.get("/api/terminal/java-procs", requireLogin, onlyLocalhost, (req, res) => {
    const runExec = (bin, args) =>
      new Promise((resolve) => {
        execFile(bin, args, { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
          resolve(err ? "" : String(out || ""));
        });
      });

    Promise.all([
      runExec("tasklist", ["/FI", "IMAGENAME eq java.exe", "/FO", "CSV", "/NH"]),
      runExec("tasklist", ["/FI", "IMAGENAME eq javaw.exe", "/FO", "CSV", "/NH"]),
      runExec("netstat", ["-ano", "-p", "TCP"]),
    ])
      .then(([tl1, tl2, netOut]) => {
        const portsByPid = new Map();
        netOut.split(/\r?\n/).forEach((ln) => {
          const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+(LISTENING|ESCUCHANDO)\s+(\d+)/i.exec(ln);
          if (m) {
            const port = m[1], pid = Number(m[3]);
            if (!portsByPid.has(pid)) portsByPid.set(pid, []);
            if (!portsByPid.get(pid).includes(port)) portsByPid.get(pid).push(port);
          }
        });

        const procs = [];
        const seen = new Set();
        (tl1 + "\n" + tl2).split(/\r?\n/).forEach((ln) => {
          const cols = ln.match(/"([^"]*)"/g);
          if (!cols || cols.length < 5) return;
          const img = cols[0].replace(/"/g, "");
          const pid = Number(cols[1].replace(/"/g, ""));
          const memRaw = cols[4].replace(/"/g, "").replace(/[^\d]/g, "");
          if (!pid || seen.has(pid)) return;
          seen.add(pid);
          const memMb = memRaw ? Math.round(Number(memRaw) / 1024) : 0;
          // Buscar si coincide con alguna sesión abierta en la terminal
          let sessName = "";
          for (const s of sessions.values()) {
            if (s.proc && s.proc.pid === pid) { sessName = s.name; break; }
          }
          procs.push({
            pid,
            image: img,
            memMb,
            ports: portsByPid.get(pid) || [],
            sessName,
          });
        });
        procs.sort((a, b) => b.memMb - a.memMb);
        res.json({ ok: true, procs });
      })
      .catch((err) => res.status(500).json({ ok: false, error: err.message }));
  });

  // Matar un proceso Java específico por PID
  app.post("/api/terminal/kill-pid/:pid", requireLogin, onlyLocalhost, (req, res) => {
    const pid = Number(req.params.pid);
    if (!pid || pid < 10) return res.status(400).json({ ok: false, error: "PID inválido." });
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      if (err) return res.status(500).json({ ok: false, error: "No se pudo cerrar el proceso " + pid });
      res.json({ ok: true, pid });
    });
  });

  // Guardar archivo editado directamente en Windows
  app.post("/api/terminal/file", requireLogin, onlyLocalhost, (req, res) => {
    const filePath = String((req.body && req.body.path) || "").trim();
    const content = typeof (req.body && req.body.content) === "string" ? req.body.content : null;
    if (!filePath || content === null) {
      return res.status(400).json({ ok: false, error: "Ruta y contenido requeridos." });
    }
    try {
      fs.writeFileSync(filePath, content, "utf8");
      res.json({ ok: true, size: Buffer.byteLength(content, "utf8") });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Detener proceso actual (Ctrl+C / taskkill árbol — espera a que termine de cerrar para liberar el puerto antes de relanzar)
  app.post("/api/terminal/kill/:id", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (!sess) return res.status(404).json({ ok: false, error: "Sesión no encontrada" });
    if (sess.proc) {
      const p = sess.proc;
      sess.proc = null;
      sess.currentCommand = "";
      sendEvent(sess, "out", { stream: "warn", text: "\n^C Proceso detenido por el usuario.\n" });
      sendEvent(sess, "status", { running: false, code: 130 });
      if (process.platform === "win32" && p && p.pid) {
        return execFile("taskkill", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true, timeout: 4000 }, () => {
          res.json({ ok: true });
        });
      }
      try { p.kill("SIGKILL"); } catch (_) {}
    }
    res.json({ ok: true });
  });

  // Cerrar sesión explícitamente (botón 🗑)
  app.delete("/api/terminal/session/:id", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (sess) {
      if (sess.proc) killProcessTree(sess.proc);
      for (const c of sess.clients) {
        try { c.end(); } catch (_) {}
      }
      sessions.delete(req.params.id);
    }
    res.json({ ok: true });
  });

  // Autocompletado interactivo de rutas, carpetas y archivos reales en Windows
  app.get("/api/terminal/autocomplete", requireLogin, onlyLocalhost, (req, res) => {
    const cwd = String(req.query.cwd || getDefaultCwd()).trim();
    const raw = String(req.query.prefix || "").trim();
    const onlyDirs = req.query.dirsOnly === "1";

    try {
      let clean = raw.replace(/^["']/, "");
      let searchDir = cwd;
      let partial = clean;
      let displayPrefix = "";

      if (clean) {
        const lastSep = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
        if (lastSep >= 0) {
          const dirPart = clean.slice(0, lastSep + 1);
          partial = clean.slice(lastSep + 1);
          displayPrefix = dirPart;
          searchDir = path.resolve(cwd, dirPart);
        } else if (/^[A-Za-z]:$/.test(clean)) {
          searchDir = clean.toUpperCase() + "\\";
          partial = "";
          displayPrefix = searchDir;
        }
      }

      if (!fs.existsSync(searchDir) || !fs.statSync(searchDir).isDirectory()) {
        return res.json({ ok: true, items: [], searchDir });
      }

      const partialLow = partial.toLowerCase();
      const entries = fs.readdirSync(searchDir, { withFileTypes: true });
      const items = [];

      for (const ent of entries) {
        const name = ent.name;
        if (partialLow && !name.toLowerCase().includes(partialLow)) continue;
        const isDir = ent.isDirectory();
        if (onlyDirs && !isDir) continue;

        const ext = isDir ? "" : path.extname(name).toLowerCase();
        const isExec = [".jar", ".bat", ".cmd", ".ps1", ".exe", ".sh", ".sql", ".js"].includes(ext);
        const startsWith = partialLow ? name.toLowerCase().startsWith(partialLow) : true;

        const needsQuotes = name.includes(" ");
        const baseJoin = displayPrefix ? displayPrefix + name : (".\\" + name);
        const insertValue = isDir
          ? (needsQuotes ? `"${baseJoin}\\"` : `${baseJoin}\\`)
          : (needsQuotes ? `"${baseJoin}"` : baseJoin);

        items.push({
          name,
          isDir,
          ext,
          isExec,
          startsWith,
          fullPath: path.join(searchDir, name),
          insertValue,
        });
      }

      items.sort((a, b) => {
        if (a.startsWith !== b.startsWith) return a.startsWith ? -1 : 1;
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        if (a.isExec !== b.isExec) return a.isExec ? -1 : 1;
        return a.name.localeCompare(b.name, "es", { sensitivity: "base" });
      });

      res.json({ ok: true, searchDir, items: items.slice(0, 60) });
    } catch (err) {
      res.json({ ok: true, items: [], error: err.message });
    }
  });

  // Explorador rápido del directorio actual
  app.get("/api/terminal/ls", requireLogin, onlyLocalhost, (req, res) => {
    let cwd = String(req.query.cwd || getDefaultCwd()).trim();
    try {
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) cwd = getDefaultCwd();
      const entries = fs.readdirSync(cwd, { withFileTypes: true });
      const dirs = [];
      const files = [];
      for (const ent of entries) {
        if (ent.name.startsWith("$") || ent.name === "System Volume Information") continue;
        if (ent.isDirectory()) {
          dirs.push({ name: ent.name, fullPath: path.join(cwd, ent.name) });
        } else {
          const ext = path.extname(ent.name).toLowerCase();
          files.push({
            name: ent.name,
            ext,
            fullPath: path.join(cwd, ent.name),
            runnable: [".jar", ".bat", ".cmd", ".ps1", ".exe", ".js"].includes(ext),
          });
        }
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name, "es", { sensitivity: "base" }));
      files.sort((a, b) => {
        if (a.runnable !== b.runnable) return a.runnable ? -1 : 1;
        return a.name.localeCompare(b.name, "es", { sensitivity: "base" });
      });

      const parent = path.dirname(cwd);
      res.json({
        ok: true,
        cwd,
        parent: parent !== cwd ? parent : null,
        drives: listWindowsDrives(),
        dirs: dirs.slice(0, 120),
        files: files.slice(0, 120),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // CRUD de Atajos / Comandos favoritos (PostgreSQL — ordenados por Favoritos primero y luego A-Z)
  app.get("/api/terminal/atajos", requireLogin, onlyLocalhost, async (req, res) => {
    try {
      const r = await pool.query(
        `SELECT id, nombre, ruta, comando, icono,
                COALESCE(java_rapido, TRUE) AS java_rapido,
                COALESCE(grupo, '') AS grupo,
                COALESCE(favorito, FALSE) AS favorito
           FROM terminal_atajos
          ORDER BY COALESCE(favorito, FALSE) DESC, LOWER(nombre) ASC`
      );
      res.json({ ok: true, atajos: r.rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/terminal/atajos", requireLogin, onlyLocalhost, async (req, res) => {
    try {
      const nombre = String((req.body && req.body.nombre) || "").trim().slice(0, 80);
      const ruta = String((req.body && req.body.ruta) || "").trim().slice(0, 400);
      const comando = String((req.body && req.body.comando) || "").trim().slice(0, 500);
      const icono = String((req.body && req.body.icono) || "🚀").trim().slice(0, 8);
      const grupo = String((req.body && req.body.grupo) || "").trim().slice(0, 40);
      const favorito = !!(req.body && req.body.favorito);
      const javaRapido = req.body && typeof req.body.java_rapido === "boolean" ? req.body.java_rapido : true;
      if (!nombre || (!ruta && !comando)) {
        return res.status(400).json({ ok: false, error: "Indica un nombre y una ruta o comando." });
      }
      const r = await pool.query(
        `INSERT INTO terminal_atajos (nombre, ruta, comando, icono, java_rapido, grupo, favorito)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, nombre, ruta, comando, icono, java_rapido, grupo, favorito`,
        [nombre, ruta, comando, icono, javaRapido, grupo, favorito]
      );
      res.json({ ok: true, atajo: r.rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.patch("/api/terminal/atajos/:id", requireLogin, onlyLocalhost, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const b = req.body || {};
      const sets = [];
      const vals = [];
      let n = 1;
      if (typeof b.nombre === "string" && b.nombre.trim()) { sets.push(`nombre = $${n++}`); vals.push(b.nombre.trim().slice(0, 80)); }
      if (typeof b.ruta === "string") { sets.push(`ruta = $${n++}`); vals.push(b.ruta.trim().slice(0, 400)); }
      if (typeof b.comando === "string") { sets.push(`comando = $${n++}`); vals.push(b.comando.trim().slice(0, 500)); }
      if (typeof b.icono === "string" && b.icono.trim()) { sets.push(`icono = $${n++}`); vals.push(b.icono.trim().slice(0, 8)); }
      if (typeof b.grupo === "string") { sets.push(`grupo = $${n++}`); vals.push(b.grupo.trim().slice(0, 40)); }
      if (typeof b.favorito === "boolean") { sets.push(`favorito = $${n++}`); vals.push(b.favorito); }
      if (typeof b.java_rapido === "boolean") { sets.push(`java_rapido = $${n++}`); vals.push(b.java_rapido); }
      if (!sets.length) return res.status(400).json({ ok: false, error: "Sin campos para actualizar." });
      vals.push(id);
      const r = await pool.query(
        `UPDATE terminal_atajos SET ${sets.join(", ")} WHERE id = $${n}
         RETURNING id, nombre, ruta, comando, icono, java_rapido, grupo, favorito`,
        vals
      );
      res.json({ ok: true, atajo: r.rows[0] || null });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/terminal/atajos/:id", requireLogin, onlyLocalhost, async (req, res) => {
    try {
      await pool.query("DELETE FROM terminal_atajos WHERE id = $1", [Number(req.params.id)]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });
};
