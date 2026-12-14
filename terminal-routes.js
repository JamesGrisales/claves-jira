"use strict";

const { spawn, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

/**
 * Módulo de Terminal Interactiva Windows (PowerShell / CMD)
 * - Acceso estricto: requireLogin + solo peticiones desde localhost (127.0.0.1 / ::1)
 * - Cero dependencias nativas C++ (usa child_process.spawn + SSE en vivo)
 * - Carga bajo demanda: 0% CPU/RAM cuando no hay sesiones activas
 */
module.exports = function registerTerminalRoutes(app, { pool, requireLogin }) {
  // Tabla de atajos/comandos favoritos en PostgreSQL
  pool
    .query(`
      CREATE TABLE IF NOT EXISTS terminal_atajos (
        id SERIAL PRIMARY KEY,
        nombre TEXT NOT NULL,
        ruta TEXT NOT NULL DEFAULT '',
        comando TEXT NOT NULL DEFAULT '',
        icono TEXT NOT NULL DEFAULT '🚀',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `)
    .catch((e) => console.error("[Terminal] Error creando tabla terminal_atajos:", e.message));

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

  // Sesiones activas en memoria (se destruyen al cerrarse)
  const sessions = new Map();

  function getDefaultCwd() {
    const home = os.homedir();
    try {
      if (fs.existsSync(home)) return home;
    } catch (_) {}
    return process.cwd();
  }

  function listWindowsDrives() {
    const drives = [];
    for (let code = 67; code <= 90; code++) {
      const letter = String.fromCharCode(code) + ":\\";
      try {
        if (fs.existsSync(letter)) drives.push(letter);
      } catch (_) {}
    }
    return drives.length ? drives : ["C:\\"];
  }

  function sendEvent(sess, eventName, payload) {
    if (!sess) return;
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sess.clients) {
      try {
        client.write(data);
      } catch (_) {}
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

  // Limpieza periódica de sesiones huérfanas sin clientes hace más de 30 min
  setInterval(() => {
    const now = Date.now();
    for (const [id, sess] of sessions.entries()) {
      if (sess.clients.size === 0 && !sess.proc && now - sess.lastActivity > 30 * 60 * 1000) {
        sessions.delete(id);
      }
    }
  }, 5 * 60 * 1000).unref();

  // Vista principal /terminal
  app.get("/terminal", requireLogin, onlyLocalhost, (req, res) => {
    res.render("terminal", {
      title: "Terminal Windows",
      active: "terminal",
      defaultCwd: getDefaultCwd(),
      drives: listWindowsDrives(),
    });
  });

  // Crear sesión de terminal
  app.post("/api/terminal/session", requireLogin, onlyLocalhost, (req, res) => {
    const id = crypto.randomBytes(8).toString("hex");
    let cwd = String((req.body && req.body.cwd) || "").trim() || getDefaultCwd();
    try {
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) cwd = getDefaultCwd();
    } catch (_) {
      cwd = getDefaultCwd();
    }
    const shell = req.body && req.body.shell === "cmd" ? "cmd" : "powershell";
    const sess = {
      id,
      cwd,
      shell,
      proc: null,
      clients: new Set(),
      lastActivity: Date.now(),
    };
    sessions.set(id, sess);
    res.json({ ok: true, id, cwd, shell });
  });

  // Stream SSE en tiempo real
  app.get("/api/terminal/stream/:id", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (!sess) return res.status(404).end();

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (res.flushHeaders) res.flushHeaders();

    sess.clients.add(res);
    sess.lastActivity = Date.now();

    res.write(
      `event: init\ndata: ${JSON.stringify({
        cwd: sess.cwd,
        shell: sess.shell,
        running: !!sess.proc,
      })}\n\n`
    );

    const hb = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch (_) {}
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
    if (!rawCmd) return res.json({ ok: true, cwd: sess.cwd });

    // Si hay un proceso en ejecución, enviar el texto a su stdin
    if (sess.proc && sess.proc.stdin && !sess.proc.stdin.destroyed) {
      try {
        sess.proc.stdin.write(rawCmd + "\r\n");
        sendEvent(sess, "out", { stream: "in", text: rawCmd + "\n" });
        return res.json({ ok: true, sentToStdin: true, cwd: sess.cwd });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    // 1. Comando cls / clear
    if (/^(cls|clear)$/i.test(rawCmd)) {
      sendEvent(sess, "clear", {});
      return res.json({ ok: true, cwd: sess.cwd });
    }

    // 2. Cambio de unidad directo (ej. "D:" o "C:")
    if (/^[A-Za-z]:\\?$/.test(rawCmd)) {
      const target = rawCmd.endsWith("\\") ? rawCmd.toUpperCase() : rawCmd.toUpperCase() + "\\";
      try {
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
          sess.cwd = target;
          sendEvent(sess, "cwd", { cwd: sess.cwd });
          return res.json({ ok: true, cwd: sess.cwd });
        }
      } catch (_) {}
      sendEvent(sess, "out", { stream: "err", text: `No se encuentra la unidad ${target}\n` });
      return res.json({ ok: true, cwd: sess.cwd });
    }

    // 3. Cambio de directorio (cd, cd.., cd \, Set-Location, sl)
    const cdMatch = /^(?:cd|chdir|sl|set-location)(\.\.|\\|\/|\s+.*)?$/i.exec(rawCmd);
    if (cdMatch) {
      let arg = (cdMatch[1] || "").trim();
      if (!arg) {
        sendEvent(sess, "out", { stream: "out", text: sess.cwd + "\n" });
        return res.json({ ok: true, cwd: sess.cwd });
      }
      // Quitar /d de CMD y comillas envolventes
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
          return res.json({ ok: true, cwd: sess.cwd });
        }
        sendEvent(sess, "out", {
          stream: "err",
          text: `No se encuentra la ruta de acceso '${target}' porque no existe.\n`,
        });
        return res.json({ ok: true, cwd: sess.cwd });
      } catch (err) {
        sendEvent(sess, "out", { stream: "err", text: `Error accediendo a '${target}': ${err.message}\n` });
        return res.json({ ok: true, cwd: sess.cwd });
      }
    }

    // 4. Ejecutar comando real en PowerShell o CMD
    let bin, args;
    if (sess.shell === "cmd") {
      bin = "cmd.exe";
      args = ["/d", "/c", "chcp 65001 >nul & " + rawCmd];
    } else {
      bin = "powershell.exe";
      const psScript =
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
        "$OutputEncoding = [System.Text.Encoding]::UTF8; " +
        rawCmd;
      args = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript];
    }

    sendEvent(sess, "status", { running: true, command: rawCmd });

    const child = spawn(bin, args, {
      cwd: sess.cwd,
      windowsHide: true,
      env: Object.assign({}, process.env, { FORCE_COLOR: "0" }),
    });
    sess.proc = child;

    child.stdout.on("data", (chunk) => {
      sess.lastActivity = Date.now();
      sendEvent(sess, "out", { stream: "out", text: chunk.toString("utf8") });
    });
    child.stderr.on("data", (chunk) => {
      sess.lastActivity = Date.now();
      sendEvent(sess, "out", { stream: "err", text: chunk.toString("utf8") });
    });
    child.on("error", (err) => {
      if (sess.proc === child) sess.proc = null;
      sendEvent(sess, "out", { stream: "err", text: `Error al iniciar proceso: ${err.message}\n` });
      sendEvent(sess, "status", { running: false, code: -1 });
    });
    child.on("close", (code) => {
      if (sess.proc === child) sess.proc = null;
      sendEvent(sess, "status", { running: false, code: code === null ? 0 : code });
    });

    res.json({ ok: true, pid: child.pid, cwd: sess.cwd });
  });

  // Detener proceso actual (Ctrl+C / taskkill árbol)
  app.post("/api/terminal/kill/:id", requireLogin, onlyLocalhost, (req, res) => {
    const sess = sessions.get(req.params.id);
    if (!sess) return res.status(404).json({ ok: false, error: "Sesión no encontrada" });
    if (sess.proc) {
      const p = sess.proc;
      sess.proc = null;
      killProcessTree(p);
      sendEvent(sess, "out", { stream: "warn", text: "\n^C Proceso detenido por el usuario.\n" });
      sendEvent(sess, "status", { running: false, code: 130 });
    }
    res.json({ ok: true });
  });

  // Cerrar sesión completamente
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
      // Quitar comilla inicial si existe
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
        const baseJoin = displayPrefix ? displayPrefix + name : (isDir ? ".\\" + name : ".\\" + name);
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

      // Ordenar: primero los que empiezan por lo escrito, luego carpetas, luego ejecutables/jar, luego alfabético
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

  // Explorador rápido del directorio actual (para navegar carpetas y lanzar .jar con 1 clic)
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

  // CRUD de Atajos / Comandos favoritos (PostgreSQL)
  app.get("/api/terminal/atajos", requireLogin, onlyLocalhost, async (req, res) => {
    try {
      const r = await pool.query("SELECT id, nombre, ruta, comando, icono FROM terminal_atajos ORDER BY id ASC");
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
      if (!nombre || (!ruta && !comando)) {
        return res.status(400).json({ ok: false, error: "Indica un nombre y una ruta o comando." });
      }
      const r = await pool.query(
        "INSERT INTO terminal_atajos (nombre, ruta, comando, icono) VALUES ($1, $2, $3, $4) RETURNING id, nombre, ruta, comando, icono",
        [nombre, ruta, comando, icono]
      );
      res.json({ ok: true, atajo: r.rows[0] });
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
