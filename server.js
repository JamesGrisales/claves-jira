require("dns").setDefaultResultOrder("ipv4first");
require("dotenv").config();
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception capturada:", err);
  if (err.code === "EADDRINUSE") process.exit(1);
});


const express = require("express");

// =========================================================================
// VERSIÓN Y COMMIT EN CACHÉ (antes se ejecutaba `git` de forma síncrona en CADA petición,
// bloqueando todo el servidor ~90 ms por cada página, fetch o actualización en vivo)
// =========================================================================
const VERSION_FALLBACK = "2.12.70";
const versionInfo = { version: VERSION_FALLBACK, commit: "", refreshedAt: 0, refreshing: false };

function leerVersionPackage() {
  try {
    const raw = require("fs").readFileSync(require("path").join(__dirname, "package.json"), "utf8");
    versionInfo.version = JSON.parse(raw).version || VERSION_FALLBACK;
  } catch (_) {}
}

function refrescarVersionInfo() {
  if (versionInfo.refreshing) return;
  versionInfo.refreshing = true;
  leerVersionPackage();
  require("child_process").execFile(
    "git",
    ["rev-parse", "--short", "HEAD"],
    { cwd: __dirname, timeout: 4000, windowsHide: true },
    (err, stdout) => {
      if (!err && stdout) versionInfo.commit = String(stdout).trim();
      versionInfo.refreshedAt = Date.now();
      versionInfo.refreshing = false;
    }
  );
}

// Carga inicial síncrona (una sola vez al arrancar) para que la primera página ya muestre el commit
leerVersionPackage();
try {
  versionInfo.commit = require("child_process")
    .execSync("git rev-parse --short HEAD", { cwd: __dirname, timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
    .toString()
    .trim();
} catch (_) {}
versionInfo.refreshedAt = Date.now();

function getAppVersion() {
  // Refresco en segundo plano (no bloqueante) como máximo cada 30 s
  if (Date.now() - versionInfo.refreshedAt > 30000) refrescarVersionInfo();
  return versionInfo.version;
}

function getGitCommit() {
  if (Date.now() - versionInfo.refreshedAt > 30000) refrescarVersionInfo();
  return versionInfo.commit;
}

const compression = require("compression");
const session = require("express-session");
const pgSession = require("connect-pg-simple")(session);
const expressLayouts = require("express-ejs-layouts");
const bcrypt = require("bcryptjs");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

const { pool, initDb } = require("./db");
// =========================================================================
// CACHÉ DE ALTO RENDIMIENTO EN MEMORIA (TTL con invalidación inmediata)
// =========================================================================
const memCache = {
  store: new Map(),
  get(key) {
    const item = this.store.get(key);
    if (!item) return null;
    if (Date.now() > item.exp) {
      this.store.delete(key);
      return null;
    }
    return item.val;
  },
  set(key, val, ttlSeconds = 25) {
    this.store.set(key, { val, exp: Date.now() + (ttlSeconds * 1000) });
  },
  del(prefix) {
    if (!prefix) { this.store.clear(); return; }
    for (const k of this.store.keys()) {
      if (k.startsWith(prefix)) this.store.delete(k);
    }
  }
};

const { encryptValue, decryptValue } = require("./crypto-vault");
const multer = require("multer");
const { procesarArchivo } = require("./procesar-archivo");
const { leerArchivoClaves, leerTextoClaves, compararConBd, normalizar } = require("./importar-claves");
const { esExcel, leerLibro, hojasATexto, guardarLibro } = require("./excel-hoja");
const biometria = require("./biometria-service");

// Excel (.xlsx, .xlsm, .xls, .csv) se guarda y se muestra como hoja de cálculo
const EXTENSIONES_PERMITIDAS = [".txt", ".sql", ".docx", ".pdf", ".xlsx", ".xlsm", ".xls", ".csv"];

// Tamaño máximo por archivo (en MB). Se puede cambiar en el archivo .env con
// MAX_UPLOAD_MB=200, por ejemplo.
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB) || 100;

// Los archivos se guardan primero en la carpeta temporal del sistema (disco), no
// en memoria, para poder aceptar archivos grandes y varios a la vez.
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, os.tmpdir()),
    filename: (req, file, cb) =>
      cb(null, "boveda-" + Date.now() + "-" + crypto.randomBytes(6).toString("hex")),
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();

    if (!EXTENSIONES_PERMITIDAS.includes(ext)) {
      (req.rechazados = req.rechazados || []).push(
        nombreArchivoLimpio(file.originalname)
      );
      return cb(null, false);
    }

    cb(null, true);
  },
});

// Detecta si el contenido de una nota parece código SQL (para mostrarlo
// con numeración de líneas). Se considera SQL si: el archivo adjunto era
// .sql, el apartado/título lo menciona explícitamente, alguna línea
// empieza con una sentencia típica (SELECT, INSERT INTO, UPDATE, etc.),
// o aparecen al menos 2 señales sueltas (WHERE, JOIN, GROUP BY...).
const SQL_INICIO_DE_LINEA =
  /^\s*(select|insert\s+into|update|delete\s+from|create\s+(or\s+replace\s+)?(table|view|procedure|function|index|trigger)|alter\s+table|drop\s+(table|view|index)|truncate\s+table|merge\s+into|with)\b/im;

const SQL_SEÑALES_SUELTAS = [
  /\bwhere\b/i,
  /\bjoin\b/i,
  /\bgroup\s+by\b/i,
  /\border\s+by\b/i,
  /\bvalues\s*\(/i,
];

function pareceSql(nota) {
  const tipo = (nota.archivo_tipo || "").toLowerCase();
  if (tipo === "sql") return true;

  // Si fue marcado o subido explícitamente como archivo de texto (.txt sin palabras de sql)
  if (tipo === "txt" && !/\bsql\b/i.test(nota.titulo || "") && !/\bsql\b/i.test(nota.categoria || "")) {
    return false;
  }

  if (/\bsql\b/i.test(nota.categoria || "") || /\bsql\b/i.test(nota.titulo || "")) {
    return true;
  }

  // Las notas y apuntes manuales (sin archivo adjunto) se visualizan con resaltado de código/colores por defecto
  if (!nota.archivo_tipo && !nota.archivo_nombre) {
    return true;
  }

  const texto = nota.contenido || "";
  if (SQL_INICIO_DE_LINEA.test(texto)) return true;

  const señales = SQL_SEÑALES_SUELTAS.filter((p) => p.test(texto)).length;
  return señales >= 1;
}

const app = express();
const PORT = process.env.PORT || 5050;

// Siempre forzar acceso con localhost (requerido para WebAuthn y Sensor de Huella de Windows Hello)
app.use((req, res, next) => {
  if (req.hostname === "127.0.0.1" || req.hostname === "::1") {
    const host = req.headers.host || "";
    const portSuffix = host.includes(":") ? `:${host.split(":")[1]}` : (PORT === 80 ? "" : `:${PORT}`);
    return res.redirect(301, `http://localhost${portSuffix}${req.originalUrl}`);
  }
  next();
});

// Compresión Gzip/Deflate para acelerar transferencias HTML, CSS, JS y JSON
// (Excluimos el stream SSE de /terminal para que cada línea salga al instante en < 1ms sin buffering de zlib)
app.use(
  compression({
    level: 6,
    filter: (req, res) => {
      if (req.path && req.path.startsWith("/api/terminal/stream")) return false;
      const ct = res.getHeader("Content-Type");
      if (ct && String(ct).includes("text/event-stream")) return false;
      return compression.filter(req, res);
    },
  })
);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
// Cache de plantillas compiladas en memoria (evita leer y compilar ~500 KB de EJS en cada petición).
// Se invalida sola al guardar cualquier archivo de /views, así los cambios visuales se ven con Ctrl + F5 sin reiniciar.
app.set("view cache", true);
try {
  const ejsLib = require("ejs");
  let clearTimer = null;
  fs.watch(path.join(__dirname, "views"), { recursive: true }, () => {
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => {
      try {
        ejsLib.clearCache();
        if (app.cache) Object.keys(app.cache).forEach((k) => delete app.cache[k]);
      } catch (_) {}
    }, 120);
  });
} catch (e) {
  console.warn("No se pudo vigilar /views; se desactiva la caché de plantillas:", e.message);
  app.set("view cache", false);
}

app.use(expressLayouts);
app.set("layout", "layout");

app.use(
  express.urlencoded({
    extended: true,
    limit: Math.max(MAX_UPLOAD_MB * 3, 100) + "mb",
    parameterLimit: 10000,
  })
);
app.use(express.json({ limit: "50mb" }));

// Archivos estáticos con cache HTTP en el navegador
app.use(express.static(path.join(__dirname, "public"), {
  maxAge: "7d",
  etag: true,
}));

// Librería de Excel para el navegador (con cabeceras de cache inmutable)
app.get("/xlsx.min.js", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=604800, immutable");
  res.sendFile(require.resolve("xlsx/dist/xlsx.full.min.js"));
});

// Store de sesiones PostgreSQL con caché en memoria:
// - get(): reutiliza la sesión leída hace < 5 s (evita 1 SELECT por cada fetch/polling)
// - touch(): renueva la expiración en BD como máximo 1 vez por minuto (evita 1 UPDATE por cada petición)
// - set()/destroy(): actualizan/invalidan la caché al instante (login, logout y flashes siguen exactos)
const sessionStore = new pgSession({
  pool,
  createTableIfMissing: true,
});
(function aplicarCacheSesiones(store) {
  const cache = new Map(); // sid -> { json, at }
  const lastTouch = new Map(); // sid -> timestamp
  const GET_TTL = 5000;
  const TOUCH_EVERY = 60000;
  const origGet = store.get.bind(store);
  const origSet = store.set.bind(store);
  const origDestroy = store.destroy.bind(store);
  const origTouch = store.touch ? store.touch.bind(store) : null;

  store.get = function (sid, cb) {
    const hit = cache.get(sid);
    if (hit && Date.now() - hit.at < GET_TTL) {
      try { return cb(null, JSON.parse(hit.json)); } catch (_) {}
    }
    origGet(sid, (err, sess) => {
      if (!err && sess) cache.set(sid, { json: JSON.stringify(sess), at: Date.now() });
      else cache.delete(sid);
      cb(err, sess);
    });
  };
  store.set = function (sid, sess, cb) {
    try { cache.set(sid, { json: JSON.stringify(sess), at: Date.now() }); } catch (_) { cache.delete(sid); }
    lastTouch.set(sid, Date.now());
    origSet(sid, sess, cb);
  };
  store.destroy = function (sid, cb) {
    cache.delete(sid);
    lastTouch.delete(sid);
    origDestroy(sid, cb);
  };
  if (origTouch) {
    store.touch = function (sid, sess, cb) {
      const now = Date.now();
      const prev = lastTouch.get(sid) || 0;
      if (now - prev < TOUCH_EVERY) return cb && cb(null);
      lastTouch.set(sid, now);
      origTouch(sid, sess, cb);
    };
  }
  // Limpieza periódica de entradas viejas para no acumular memoria
  setInterval(() => {
    const limite = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of cache) if (v.at < limite) cache.delete(k);
    for (const [k, v] of lastTouch) if (v < limite) lastTouch.delete(k);
  }, 5 * 60 * 1000).unref();
})(sessionStore);

app.use(
  session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET || "cambia-esto",
    resave: false,
    saveUninitialized: false,
    rolling: true, // Renueva la cookie con cada interacción activa del usuario
    cookie: {
      maxAge: 1000 * 60 * 60 * 8,
    },
  })
);

// Cache en memoria para conteo de papelera (evita 2 subconsultas SQL pesadas en cada navegación o polling)
const papeleraCache = { count: 0, expiresAt: 0 };
function invalidarPapeleraCache() {
  papeleraCache.expiresAt = 0;
}

// Usuario y mensajes flash disponibles en todas las vistas
app.use(async (req, res, next) => {
  res.locals.currentUser = req.session.user || null;
  res.locals.flashes = req.session.flashes || [];
  res.locals.currentPath = req.path;
  res.locals.papeleraCount = papeleraCache.count;
  const curVer = getAppVersion();
  const curCommit = getGitCommit();
  res.locals.appVersion = "v" + curVer;
  res.locals.rawVersion = curVer;
  res.locals.gitCommit = curCommit;
  res.locals.buildString = "v" + curVer + (curCommit ? " (" + curCommit + ")" : "");

  req.session.flashes = [];

  // Cantidad de elementos en la papelera (para el menú de arriba)
  // Se ignora para llamadas a API, imágenes o descargas para no saturar la base de datos
  const p = req.path;
  if (
    req.session.user &&
    req.method === "GET" &&
    !p.startsWith("/api/") &&
    !p.includes("/api/") &&
    !p.includes("/imagen/") &&
    !p.endsWith("/archivo") &&
    !p.endsWith("/contenido") &&
    !p.endsWith("/buscar")
  ) {
    const ahora = Date.now();
    if (ahora >= papeleraCache.expiresAt) {
      try {
        const { rows } = await pool.query(
          `SELECT (SELECT COUNT(*) FROM notas WHERE eliminado_en IS NOT NULL)
                + (SELECT COUNT(*) FROM jaivana_notas WHERE eliminado_en IS NOT NULL) AS total`
        );
        papeleraCache.count = Number(rows[0].total) || 0;
        papeleraCache.expiresAt = ahora + 15000; // 15 segundos de cache
      } catch (error) {
        // si falla el conteo no debe romper la página
      }
    }
    res.locals.papeleraCount = papeleraCache.count;
  }

  next();
});

function flash(req, category, message) {
  if (!req.session.flashes) {
    req.session.flashes = [];
  }

  req.session.flashes.push({
    category,
    message,
  });
}

function requireLogin(req, res, next) {
  if (!req.session.user) {
    const isAjaxOrFetch = req.xhr ||
      (req.headers.accept && req.headers.accept.includes("json")) ||
      (req.headers["sec-fetch-dest"] === "empty") ||
      req.path.startsWith("/api/") ||
      req.path.includes("/clave") ||
      req.path.includes("/actualizar-") ||
      req.path.includes("/contenido") ||
      req.path.includes("/hoja") ||
      req.path.includes("/buscar");

    if (isAjaxOrFetch) {
      return res.status(401).json({
        ok: false,
        error: "Sesión pausada o expirada por tiempo de inactividad. Por favor recarga la página.",
        sesionExpirada: true
      });
    }
    return res.redirect("/login");
  }

  next();
}

// Endpoint de verificación ligera de estado de sesión y conectividad
app.get("/api/sesion/estado", (req, res) => {
  if (req.session && req.session.user) {
    return res.json({ ok: true, activo: true, usuario: req.session.user.username });
  }
  return res.status(401).json({ ok: false, activo: false, error: "Sesión pausada o expirada por inactividad." });
});

async function anyUserExists() {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::int AS c FROM users"
  );

  return rows[0].c > 0;
}

// ---------------------------------------------------------------------------
// Autenticación
// ---------------------------------------------------------------------------

app.get("/registro", async (req, res) => {
  const primero = !(await anyUserExists());

  res.render("register", {
    primero,
    title: primero ? "Crear primer usuario" : "Crear usuario",
  });
});

app.post("/registro", async (req, res) => {
  const primero = !(await anyUserExists());
  const estaLogueado = !!req.session.user;

  const username = (req.body.username || "").trim();
  const password = req.body.password || "";
  const confirm = req.body.confirm || "";

  if (!username || !password) {
    flash(
      req,
      "error",
      "Usuario y contraseña son obligatorios."
    );
  } else if (password !== confirm) {
    flash(
      req,
      "error",
      "Las contraseñas no coinciden."
    );
  } else if (password.length < 6) {
    flash(
      req,
      "error",
      "La contraseña debe tener al menos 6 caracteres."
    );
  } else {
    const existe = await pool.query(
      "SELECT id FROM users WHERE username = $1",
      [username]
    );

    if (existe.rows.length > 0) {
      flash(
        req,
        "error",
        "Ese usuario ya existe."
      );
    } else {
      const hash = await bcrypt.hash(password, 12);

      const result = await pool.query(
        "INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username",
        [username, hash]
      );

      const nuevoUsuario = result.rows[0];

      // Si ya estaba logueado con otra cuenta, notificar y regresar a la bóveda
      if (estaLogueado) {
        flash(
          req,
          "ok",
          `Usuario "${nuevoUsuario.username}" creado correctamente.`
        );
        return res.redirect("/");
      }

      // Si se registró desde el login o es el primer usuario, iniciar sesión automáticamente
      req.session.user = {
        id: nuevoUsuario.id,
        username: nuevoUsuario.username,
      };

      /* Bienvenida animada en layout (login_sync=1) */

      return res.redirect("/?login_sync=1");
    }
  }

  return res.redirect("/registro");
});

app.get("/login", async (req, res) => {
  if (!(await anyUserExists())) {
    return res.redirect("/registro");
  }

  // Nunca mostrar menú ni barra de usuario en la pantalla de login
  res.locals.currentUser = null;

  // Al abrir /login, asegurarse de limpiar cualquier sesión previa activa para exigir inicio de sesión
  if (req.session && req.session.user) {
    delete req.session.user;
    req.session.save(() => {
      res.render("login", {
        title: "Iniciar sesión",
        currentUser: null,
      });
    });
    return;
  }

  res.render("login", {
    title: "Iniciar sesión",
    currentUser: null,
  });
});

app.post("/login", async (req, res) => {
  const username = (req.body.username || "").trim();
  const password = req.body.password || "";
  const isAjax = req.xhr || (req.headers["accept"] && req.headers["accept"].includes("application/json")) || req.body.ajax === "1" || req.headers["x-requested-with"] === "XMLHttpRequest";

  const { rows } = await pool.query(
    "SELECT * FROM users WHERE username = $1",
    [username]
  );

  const user = rows[0];

  if (
    user &&
    (await bcrypt.compare(
      password,
      user.password_hash
    ))
  ) {
    req.session.user = {
      id: user.id,
      username: user.username,
    };

    /* La bienvenida se muestra con la pantalla animada del layout (login_sync=1) */

    if (isAjax) {
      return res.json({ ok: true, redirect: "/?login_sync=1" });
    }
    return res.redirect("/?login_sync=1");
  }

  if (isAjax) {
    return res.json({ ok: false, error: "Usuario o contraseña incorrectos." });
  }

  flash(
    req,
    "error",
    "Usuario o contraseña incorrectos."
  );

  res.redirect("/login");
});

app.get("/logout", (req, res) => {
  req.session.destroy(() => {
    res.redirect("/login");
  });
});

// --- RUTAS DE AUTENTICACIÓN BIOMÉTRICA (WEBAUTHN / WINDOWS HELLO / HUELLA) ---
app.get("/api/biometria/registro-challenge", requireLogin, biometria.registroChallenge);
app.post("/api/biometria/registro-verificar", requireLogin, biometria.registroGuardar);
app.get("/api/biometria/login-challenge", biometria.loginChallenge);
app.post("/api/biometria/login-verificar", biometria.loginVerificar);
app.get("/api/biometria/estado", biometria.estadoBiometria);
app.delete("/api/biometria/:id?", requireLogin, biometria.eliminarHuella);

app.get("/cambiar-clave", requireLogin, (req, res) => {
  res.render("change_password", {
    title: "Mi contraseña y huella digital",
  });
});

app.post("/cambiar-clave", requireLogin, async (req, res) => {
  const {
    actual,
    nueva,
    confirmar,
  } = req.body;

  const { rows } = await pool.query(
    "SELECT * FROM users WHERE id = $1",
    [req.session.user.id]
  );

  const user = rows[0];

  const actualOk = await bcrypt.compare(
    actual || "",
    user.password_hash
  );

  if (!actualOk) {
    flash(
      req,
      "error",
      "La contraseña actual no es correcta."
    );
  } else if ((nueva || "").length < 6) {
    flash(
      req,
      "error",
      "La nueva contraseña debe tener al menos 6 caracteres."
    );
  } else if (nueva !== confirmar) {
    flash(
      req,
      "error",
      "La confirmación no coincide con la nueva contraseña."
    );
  } else if (
    await bcrypt.compare(
      nueva,
      user.password_hash
    )
  ) {
    flash(
      req,
      "error",
      "La nueva contraseña debe ser distinta a la actual."
    );
  } else {
    const hash = await bcrypt.hash(nueva, 12);

    await pool.query(
      "UPDATE users SET password_hash = $1 WHERE id = $2",
      [hash, user.id]
    );

    flash(
      req,
      "ok",
      "Tu contraseña de acceso se actualizó correctamente."
    );

    return res.redirect("/");
  }

  res.redirect("/cambiar-clave");
});

// ---------------------------------------------------------------------------
// Bóveda de empresas
// ---------------------------------------------------------------------------

app.get("/", requireLogin, async (req, res) => {
  let rows = memCache.get("companies:list");
  if (!rows) {
    const qRes = await pool.query(
      'SELECT id, empresa, updated_at, COALESCE(copias_count, 0)::int AS copias_count FROM companies ORDER BY empresa COLLATE "C" ASC'
    );
    rows = qRes.rows;
    memCache.set("companies:list", rows, 25);
  }

  const topFrecuentes = [...rows]
    .filter(r => (r.copias_count || 0) > 0)
    .sort((a, b) => (b.copias_count || 0) - (a.copias_count || 0))
    .slice(0, 4);

  res.render("dashboard", {
    title: "Claves Jira por empresa",
    companies: rows,
    topFrecuentes,
  });
});


app.post("/empresa/:id/registrar-copia", requireLogin, async (req, res) => {
  try {
    const { id } = req.params;
    const { rows } = await pool.query(
      "UPDATE companies SET copias_count = COALESCE(copias_count, 0) + 1 WHERE id = $1 RETURNING copias_count",
      [id]
    );
    memCache.del("companies:list");
    memCache.del("companies");
    res.json({ ok: true, copias_count: rows[0] ? rows[0].copias_count : 1 });
  } catch (e) {
    console.error("Error registrando copia:", e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/empresa/:id/clave", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM companies WHERE id = $1",
      [req.params.id]
    );

    if (!rows[0]) {
      return res.status(404).json({
        error: "Empresa no encontrada.",
      });
    }

    const clave = decryptValue(
      rows[0].clave_cifrada
    );

    return res.json({
      clave,
    });
  } catch (error) {
    console.error(
      `Error descifrando clave de empresa ${req.params.id}:`,
      error.message
    );

    return res.status(500).json({
      error:
        "No se pudo descifrar la clave almacenada. " +
        "Es posible que el registro tenga un formato antiguo o esté dañado.",
    });
  }
});

app.get("/api/seguridad/auditoria", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, empresa, clave_cifrada, updated_at FROM companies ORDER BY empresa COLLATE "C" ASC'
    );
    const ahora = Date.now();
    const meses6 = 180 * 24 * 60 * 60 * 1000;

    function evaluarClave(pw) {
      if (!pw) return { debil: true, motivos: ["Clave vacía"], score: 0 };
      const len = pw.length;
      const motivos = [];
      let score = 0;
      if (len < 8) motivos.push("Menos de 8 caracteres");
      else if (len >= 14) score += 2;
      else score += 1;

      if (!/[A-Z]/.test(pw)) motivos.push("Sin mayúsculas");
      else score++;
      if (!/[0-9]/.test(pw)) motivos.push("Sin números");
      else score++;
      if (!/[^A-Za-z0-9]/.test(pw)) motivos.push("Sin símbolos especiales");
      else score++;

      if (/(.)\1{2,}/.test(pw)) motivos.push("Caracteres repetidos seguidos");
      if (/1234|abcd|qwerty|admin|password/i.test(pw)) motivos.push("Patrón predecible");

      return {
        debil: len < 8 || motivos.length >= 2,
        motivos,
        score: Math.min(5, score)
      };
    }

    const mapaClaves = new Map();
    const duplicadas = [];
    const debiles = [];
    const desactualizadas = [];

    for (const r of rows) {
      let clave = "";
      try {
        clave = decryptValue(r.clave_cifrada);
      } catch (e) {
        clave = "";
      }
      const evalClave = evaluarClave(clave);
      const fechaMod = r.updated_at ? new Date(r.updated_at).getTime() : 0;
      const dias = fechaMod > 0 ? Math.floor((ahora - fechaMod) / (24 * 60 * 60 * 1000)) : null;
      const esAntigua = fechaMod > 0 ? (ahora - fechaMod > meses6) : false;

      if (clave) {
        if (!mapaClaves.has(clave)) mapaClaves.set(clave, []);
        mapaClaves.get(clave).push({ id: r.id, empresa: r.empresa, fecha: r.updated_at, dias });
      }

      if (evalClave.debil) {
        debiles.push({ id: r.id, empresa: r.empresa, motivos: evalClave.motivos, fecha: r.updated_at, dias });
      }

      if (esAntigua) {
        desactualizadas.push({ id: r.id, empresa: r.empresa, dias, fecha: r.updated_at });
      }
    }

    for (const [clave, empList] of mapaClaves.entries()) {
      if (empList.length > 1) {
        duplicadas.push({
          empresas: empList,
          cantidad: empList.length
        });
      }
    }

    const total = rows.length;
    const fallas = duplicadas.reduce((a, b) => a + b.cantidad, 0) * 1.5 + debiles.length * 1.2 + desactualizadas.length * 0.5;
    const salud = total > 0 ? Math.max(10, Math.min(100, Math.round(100 - (fallas / total) * 100))) : 100;

    res.json({
      total,
      salud,
      duplicadas,
      debiles,
      desactualizadas
    });
  } catch (error) {
    console.error("Error en auditoría:", error);
    res.status(500).json({ error: "No se pudo realizar la auditoría de la bóveda." });
  }
});

app.post("/empresa/agregar", requireLogin, async (req, res) => {
  try {
    const empresa = (
      req.body.empresa || ""
    ).trim();

    const clave = (
      req.body.clave || ""
    ).trim();

    if (!empresa || !clave) {
      flash(
        req,
        "error",
        "Nombre de empresa y clave son obligatorios."
      );

      return res.redirect("/");
    }

    const claveCifrada = encryptValue(clave);

    await pool.query(
      "INSERT INTO companies (empresa, clave_cifrada) VALUES ($1, $2)",
      [
        empresa,
        claveCifrada,
      ]
    );

    flash(
      req,
      "ok",
      `Empresa «${empresa}» agregada.`
    );

    res.redirect("/");
  } catch (error) {
    console.error(
      "Error agregando empresa:",
      error.message
    );

    flash(
      req,
      "error",
      "No fue posible agregar la empresa."
    );

    res.redirect("/");
  }
});

// ---------------------------------------------------------------------------
// Importar claves desde un archivo (.txt, .csv, .xml, .xlsx, .xls)
// Paso 1: vista previa (no cambia nada). Paso 2: aplicar lo que el usuario marque.
// ---------------------------------------------------------------------------

const EXT_CLAVES = [".txt", ".csv", ".xml", ".xlsx", ".xls"];

const uploadClaves = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

app.post("/empresas/importar-claves/vista-previa", requireLogin, (req, res) => {
  const cType = (req.headers["content-type"] || "").toLowerCase();

  // Función común para comparar pares con la BD y devolver la vista previa
  async function responderVistaPrevia(nombreOrigen, pares, avisos) {
    if (!pares.length) {
      return res.status(422).json({
        error:
          "No se encontraron pares «empresa / clave» válidos. " +
          "Asegúrate de que cada empresa vaya con su clave (ej: columnas de Excel, CSV, XML o una debajo de la otra).",
        avisos,
      });
    }

    const { rows } = await pool.query(
      "SELECT id, empresa, clave_cifrada FROM companies"
    );

    const bd = rows.map((r) => {
      let clave = null;
      try {
        clave = decryptValue(r.clave_cifrada);
      } catch (e) {
        // si no se puede descifrar se tratará como "cambia"
      }
      return { id: r.id, empresa: r.empresa, clave };
    });

    const cmp = compararConBd(pares, bd);

    res.json({
      archivo: nombreOrigen,
      items: cmp.items,
      libres: cmp.libres,
      avisos: avisos.concat(cmp.avisos),
    });
  }

  // 1. Si el cliente envía JSON con texto directo
  if (cType.includes("application/json")) {
    return express.json({ limit: "5mb" })(req, res, async () => {
      try {
        const textoPegado = (req.body && typeof req.body.texto === "string" ? req.body.texto : "").trim();
        if (!textoPegado) {
          return res.status(400).json({ error: "Ingresa o pega el texto con las claves para continuar." });
        }
        const { pares, avisos } = leerTextoClaves(textoPegado);
        await responderVistaPrevia("Texto pegado directamente", pares, avisos);
      } catch (error) {
        console.error("Error interpretando texto pegado de claves:", error.message);
        res.status(500).json({ error: "Error al interpretar el texto: " + error.message });
      }
    });
  }

  // 2. Si el cliente sube un archivo o envía FormData
  uploadClaves.single("archivo")(req, res, async (err) => {
    if (err) {
      return res.status(400).json({
        error:
          err.code === "LIMIT_FILE_SIZE"
            ? "El archivo pesa más de 5 MB."
            : "No se pudo recibir el archivo.",
      });
    }

    try {
      // Caso 2a: Archivo adjunto
      if (req.file) {
        const ext = path.extname(req.file.originalname).toLowerCase();
        if (!EXT_CLAVES.includes(ext)) {
          return res.status(400).json({
            error: "Formato no permitido. Usa .txt, .csv, .xml, .xlsx o .xls.",
          });
        }
        const { pares, avisos } = leerArchivoClaves(req.file.buffer, ext);
        return await responderVistaPrevia(req.file.originalname, pares, avisos);
      }

      // Caso 2b: Texto enviado en FormData (campo 'texto')
      const textoForm = (req.body && typeof req.body.texto === "string" ? req.body.texto : "").trim();
      if (textoForm) {
        const { pares, avisos } = leerTextoClaves(textoForm);
        return await responderVistaPrevia("Texto pegado directamente", pares, avisos);
      }

      return res.status(400).json({ error: "Selecciona un archivo o pega el texto con las claves." });
    } catch (error) {
      console.error("Error leyendo archivo de claves:", error.message);
      res.status(500).json({
        error: "No se pudo leer el archivo: " + error.message,
      });
    }
  });
});

app.post(
  "/empresas/importar-claves/aplicar",
  requireLogin,
  express.json({ limit: "1mb" }),
  async (req, res) => {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];

    if (!items.length || items.length > 1000) {
      return res.status(400).json({ error: "No hay cambios para aplicar." });
    }

    const client = await pool.connect();
    let actualizadas = 0;
    let creadas = 0;
    const sinCambios = [];
    const omitidas = [];

    try {
      await client.query("BEGIN");

      const { rows: existentes } = await client.query(
        "SELECT id, empresa, clave_cifrada FROM companies"
      );
      const idsValidos = new Set(existentes.map((e) => e.id));
      const clavesPorId = new Map();
      for (const e of existentes) {
        try {
          clavesPorId.set(e.id, decryptValue(e.clave_cifrada));
        } catch (_) {}
      }
      const nombresUsados = new Set(existentes.map((e) => normalizar(e.empresa)));
      const idsTocados = new Set();

      for (const it of items) {
        const empresa = String(it.empresa || "").trim();
        const clave = String(it.clave || "").trim();

        if (!clave || clave.length > 500 || !empresa) {
          omitidas.push(empresa || "(sin nombre)");
          continue;
        }

        if (it.id) {
          const id = Number(it.id);

          if (!Number.isInteger(id) || !idsValidos.has(id) || idsTocados.has(id)) {
            omitidas.push(empresa);
            continue;
          }

          if (clavesPorId.has(id) && clavesPorId.get(id) === clave) {
            sinCambios.push(empresa);
            idsTocados.add(id);
            continue;
          }

          const cifrada = encryptValue(clave);
          await client.query(
            "UPDATE companies SET clave_cifrada = $1, updated_at = NOW() WHERE id = $2",
            [cifrada, id]
          );
          idsTocados.add(id);
          actualizadas++;
        } else {
          if (nombresUsados.has(normalizar(empresa))) {
            omitidas.push(empresa);
            continue;
          }

          const cifrada = encryptValue(clave);
          await client.query(
            "INSERT INTO companies (empresa, clave_cifrada) VALUES ($1, $2)",
            [empresa, cifrada]
          );
          nombresUsados.add(normalizar(empresa));
          creadas++;
        }
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Error importando claves:", error.message);
      return res.status(500).json({
        error: "No se pudo aplicar la importación. No se cambió nada.",
      });
    } finally {
      client.release();
    }

    let msg = `Importación lista: ${actualizadas} ${actualizadas === 1 ? "clave actualizada" : "claves actualizadas"}`;
    if (creadas) msg += `, ${creadas} ${creadas === 1 ? "empresa nueva" : "empresas nuevas"}`;
    if (sinCambios.length) msg += `, ${sinCambios.length} sin cambios (clave igual a la actual)`;
    msg += ".";
    if (omitidas.length) msg += ` Se omitieron ${omitidas.length}: ${omitidas.slice(0, 5).join(", ")}${omitidas.length > 5 ? "…" : ""}.`;

    flash(req, actualizadas || creadas ? "ok" : "error", msg);
    res.json({ ok: true, actualizadas, creadas, sinCambios, omitidas });
  }
);

app.post("/empresa/:id/renombrar", requireLogin, async (req, res) => {
  try {
    const nuevoNombre = (req.body.empresa || "").trim();

    if (!nuevoNombre) {
      flash(req, "error", "El nombre de la empresa no puede quedar vacío.");
      return res.redirect("/");
    }

    const { rows: existe } = await pool.query(
      "SELECT id FROM companies WHERE LOWER(empresa) = LOWER($1) AND id <> $2",
      [nuevoNombre, req.params.id]
    );

    if (existe[0]) {
      flash(req, "error", `Ya existe otra empresa llamada «${nuevoNombre}».`);
      return res.redirect("/");
    }

    const { rows } = await pool.query(
      "UPDATE companies SET empresa = $1 WHERE id = $2 RETURNING id",
      [nuevoNombre, req.params.id]
    );

    if (!rows[0]) {
      flash(req, "error", "Esa empresa ya no existe.");
      return res.redirect("/");
    }

    flash(req, "ok", `Empresa renombrada a «${nuevoNombre}».`);

    res.redirect("/");
  } catch (error) {
    console.error("Error renombrando empresa:", error.message);

    flash(req, "error", "No fue posible renombrar la empresa.");

    res.redirect("/");
  }
});

app.post("/empresa/:id/actualizar", requireLogin, async (req, res) => {
  try {
    const {
      clave_anterior,
      clave_nueva,
    } = req.body;

    const { rows } = await pool.query(
      "SELECT * FROM companies WHERE id = $1",
      [req.params.id]
    );

    const row = rows[0];

    if (!row) {
      flash(
        req,
        "error",
        "Esa empresa ya no existe."
      );

      return res.redirect("/");
    }

    let claveReal;

    try {
      claveReal = decryptValue(
        row.clave_cifrada
      );
    } catch (error) {
      console.error(
        `Error descifrando empresa ${row.id}:`,
        error.message
      );

      flash(
        req,
        "error",
        "La clave almacenada de esta empresa no se puede descifrar. Debe revisarse o volver a registrarse."
      );

      return res.redirect("/");
    }

    if (
      (clave_anterior || "") !== claveReal
    ) {
      flash(
        req,
        "error",
        "La clave anterior no coincide con la registrada. No se hizo ningún cambio."
      );

      return res.redirect("/");
    }

    if (
      !clave_nueva ||
      !clave_nueva.trim()
    ) {
      flash(
        req,
        "error",
        "Debes escribir la nueva clave."
      );

      return res.redirect("/");
    }

    if (clave_nueva.trim() === claveReal) {
      flash(
        req,
        "error",
        `La nueva clave de «${row.empresa}» es igual a la actual. Escribe una clave diferente; no se hizo ningún cambio.`
      );

      return res.redirect("/");
    }

    const nuevaClaveCifrada =
      encryptValue(
        clave_nueva.trim()
      );

    await pool.query(
      "UPDATE companies SET clave_cifrada = $1, updated_at = NOW() WHERE id = $2",
      [
        nuevaClaveCifrada,
        row.id,
      ]
    );

    flash(
      req,
      "ok",
      `Clave de «${row.empresa}» actualizada.`
    );

    res.redirect("/");
  } catch (error) {
    console.error(
      "Error actualizando empresa:",
      error.message
    );

    flash(
      req,
      "error",
      "No fue posible actualizar la clave."
    );

    res.redirect("/");
  }
});

app.post("/empresa/:id/eliminar", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM companies WHERE id = $1",
      [req.params.id]
    );

    await pool.query(
      "DELETE FROM companies WHERE id = $1",
      [req.params.id]
    );

    if (rows[0]) {
      flash(
        req,
        "ok",
        `Empresa «${rows[0].empresa}» eliminada.`
      );
    }

    res.redirect("/");
  } catch (error) {
    console.error(
      "Error eliminando empresa:",
      error.message
    );

    flash(
      req,
      "error",
      "No fue posible eliminar la empresa."
    );

    res.redirect("/");
  }
});

// ---------------------------------------------------------------------------
// Notas / apuntes técnicos (por apartados)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Listado, contenido bajo demanda y búsqueda de Notas / Jaivaná
// ---------------------------------------------------------------------------
// El listado NO envía el texto completo de cada nota (puede ser enorme): envía
// solo los datos básicos y el tamaño. El contenido se pide cuando se abre la nota.

function crearRutasDeListado({ base, tabla, vista, titulo, cfg }) {
  app.get(base, requireLogin, async (req, res) => {
    const cacheKey = `${tabla}:list`;
    let cached = memCache.get(cacheKey);
    let rows, catRows;
    if (cached) {
      rows = cached.rows;
      catRows = cached.catRows;
    } else {
      // Consultas en paralelo para reducir latencia a la mitad
      const [notasRes, catRes] = await Promise.all([
        pool.query(
          `SELECT id, categoria, titulo, updated_at, archivo_nombre, archivo_tipo,
                  LEFT(contenido, 2500) AS muestra,
                  LENGTH(contenido) AS largo,
                  (LENGTH(contenido) - LENGTH(REPLACE(contenido, chr(10), '')) + 1) AS lineas
           FROM ${tabla}
           WHERE eliminado_en IS NULL
           ORDER BY categoria COLLATE "C" ASC, titulo COLLATE "C" ASC`
        ),
        pool.query(
          `SELECT DISTINCT categoria FROM ${tabla} WHERE eliminado_en IS NULL ORDER BY 1 ASC`
        ),
      ]);

      rows = notasRes.rows;
      catRows = catRes.rows;

      rows.forEach((r) => {
        r.es_excel = esExcel(r.archivo_tipo);
        r.es_pdf = (r.archivo_tipo || "").toLowerCase() === "pdf";
        r.es_sql =
          !r.es_excel &&
          !r.es_pdf &&
          pareceSql({
            contenido: r.muestra,
            archivo_tipo: r.archivo_tipo,
            categoria: r.categoria,
            titulo: r.titulo,
          });
        r.largo = Number(r.largo);
        r.lineas = Number(r.lineas);
        delete r.muestra;
      });

      memCache.set(cacheKey, { rows, catRows }, 25);
    }

    res.render(vista, {
      title: titulo,
      notas: rows,
      categorias: catRows.map((r) => r.categoria),
      cfg,
      maxUploadMb: MAX_UPLOAD_MB,
    });
  });

  // Texto completo de una nota (se pide al abrirla)
  app.get(base + "/:id/contenido", requireLogin, async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).send("Id inválido.");

      const { rows } = await pool.query(
        `SELECT contenido FROM ${tabla} WHERE id = $1`,
        [req.params.id]
      );

      if (!rows[0]) return res.status(404).send("No existe.");

      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.send(rows[0].contenido);
    } catch (error) {
      console.error("Error leyendo contenido:", error.message);
      res.status(500).send("No fue posible leer el contenido.");
    }
  });

  // Búsqueda en título, apartado y TODO el contenido (lo hace la base de datos)
  app.get(base + "/buscar", requireLogin, async (req, res) => {
    try {
      const q = String(req.query.q || "").trim();

      if (!q) return res.json({ ids: null });

      const patron = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";

      const { rows } = await pool.query(
        `SELECT id FROM ${tabla}
         WHERE eliminado_en IS NULL
           AND (titulo ILIKE $1 OR categoria ILIKE $1 OR contenido ILIKE $1)`,
        [patron]
      );

      res.json({ ids: rows.map((r) => r.id) });
    } catch (error) {
      console.error("Error buscando:", error.message);
      res.status(500).json({ ids: null, error: "No fue posible buscar." });
    }
  });
}

crearRutasDeListado({
  base: "/notas",
  tabla: "notas",
  vista: "notas",
  titulo: "Notas y comandos",
  cfg: {
    base: "/notas",
    titulo: "Notas y comandos",
    plural: "notas",
    agregar: "+ Agregar nota",
    placeCat: "Ej: Ventoy USB",
    placeTit: "Ej: Preparar la USB",
    placeCont: "Pega aquí el comando, script o apunte…",
    vacio: "Todavía no hay notas guardadas. Agrega la primera arriba.",
    buscarDentro: "Buscar dentro de esta nota…",
    papeleraUno: "Mover esta nota a la papelera",
    el: "la nota",
    todos: "las",
  },
});
crearRutasDeListado({
  base: "/jaivana",
  tabla: "jaivana_notas",
  vista: "jaivana",
  titulo: "Apuntes Jaivaná",
  cfg: {
    base: "/jaivana",
    titulo: "Apuntes Jaivaná",
    plural: "apuntes",
    agregar: "+ Agregar apunte",
    placeCat: "Ej: Facturación electrónica y DIAN",
    placeTit: "Ej: Marcar factura enviada a la DIAN",
    placeCont: "Pega aquí la consulta SQL, procedimiento o apunte…",
    vacio: "Todavía no hay apuntes guardados. Agrega el primero arriba.",
    buscarDentro: "Buscar dentro de este apunte…",
    papeleraUno: "Mover este apunte a la papelera",
    el: "el apunte",
    todos: "los",
  },
});

// ---------------------------------------------------------------------------
// Subida de archivos (.txt, .sql, .docx, .pdf) a Notas y Jaivaná
// ---------------------------------------------------------------------------

const MIMES_IMG_SERVIR = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/gif": "image/gif",
  "image/bmp": "image/bmp",
  "image/webp": "image/webp",
};

// Corrige nombres con tildes/ñ que algunos navegadores envían mal codificados
function nombreArchivoLimpio(nombre) {
  try {
    const arreglado = Buffer.from(nombre, "latin1").toString("utf8");
    return arreglado.includes("\uFFFD") ? nombre : arreglado;
  } catch (e) {
    return nombre;
  }
}

// Procesa un archivo (texto + imágenes) y lo guarda como una nota.
// Devuelve la cantidad de imágenes guardadas.
async function guardarArchivoComoNota({ file, categoria, titulo, tabla, tablaImg }) {
  const nombreOriginal = nombreArchivoLimpio(file.originalname);
  const ext = path.extname(nombreOriginal).toLowerCase().replace(".", "");
  const tituloFinal = titulo || nombreOriginal.replace(/\.[^.]+$/, "");

  const contenidoBinario = file.buffer || (await fs.promises.readFile(file.path));

  let texto = "";
  let imagenes = [];
  try {
    if (esExcel(ext)) {
      // Hojas de cálculo: se guarda el texto (para buscar/copiar) y el archivo original
      texto = hojasATexto(leerLibro(contenidoBinario, ext));
    } else {
      const r = await procesarArchivo({ originalname: nombreOriginal, buffer: contenidoBinario });
      texto = r.texto;
      imagenes = r.imagenes;
    }
  } catch (error) {
    console.error("Error procesando archivo:", nombreOriginal, error.message);
  }

  if (!texto) {
    texto =
      "(No se pudo extraer texto de este archivo. Descarga el archivo original abajo para verlo.)";
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `INSERT INTO ${tabla} (categoria, titulo, contenido, archivo_nombre, archivo_tipo, archivo_datos)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [categoria, tituloFinal, texto, nombreOriginal, ext, contenidoBinario]
    );

    for (const img of imagenes) {
      await client.query(
        `INSERT INTO ${tablaImg} (nota_id, orden, mime, datos) VALUES ($1, $2, $3, $4)`,
        [rows[0].id, img.numero, img.mime, img.datos]
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  return imagenes.length;
}

function crearRutasDeSubida({ base, tabla, tablaImg }) {
  app.post(
    base + "/subir",
    requireLogin,
    upload.array("archivos", 20),
    async (req, res) => {
      try {
        const archivos = req.files || [];
        const rechazados = req.rechazados || [];

        if (!archivos.length) {
          flash(
            req,
            "error",
            rechazados.length
              ? `Ningún archivo válido. No permitidos: ${rechazados.join(", ")} (solo .txt, .sql, .docx, .pdf, .xlsx, .xls y .csv).`
              : "Selecciona al menos un archivo (.txt, .sql, .docx, .pdf, .xlsx, .xls o .csv)."
          );
          return res.redirect(base);
        }

        const categoria = (req.body.categoria || "").trim();

        if (!categoria) {
          flash(req, "error", "Elige o escribe un apartado (categoría) para los archivos.");
          return res.redirect(base);
        }

        // El título manual solo aplica si se sube un único archivo
        const tituloManual = archivos.length === 1 ? (req.body.titulo || "").trim() : "";

        let subidos = 0;
        let totalImagenes = 0;
        const fallidos = [];

        for (const file of archivos) {
          try {
            totalImagenes += await guardarArchivoComoNota({
              file,
              categoria,
              titulo: tituloManual,
              tabla,
              tablaImg,
            });
            subidos++;
          } catch (error) {
            console.error("Error guardando", file.originalname, error.message);
            fallidos.push(nombreArchivoLimpio(file.originalname));
          }
        }

        let mensaje = subidos
          ? `${subidos} archivo${subidos === 1 ? "" : "s"} subido${subidos === 1 ? "" : "s"} y guardado${subidos === 1 ? "" : "s"} en «${categoria}»` +
            (totalImagenes ? ` (con ${totalImagenes} imagen${totalImagenes === 1 ? "" : "es"}).` : ".")
          : "";

        if (fallidos.length) mensaje += ` No se pudieron guardar: ${fallidos.join(", ")}.`;
        if (rechazados.length) mensaje += ` Omitidos por tipo no permitido: ${rechazados.join(", ")}.`;

        flash(req, subidos ? "ok" : "error", mensaje.trim());

        res.redirect(base);
      } catch (error) {
        console.error("Error subiendo archivos (" + base + "):", error.message);

        flash(req, "error", "No fue posible subir los archivos.");

        res.redirect(base);
      } finally {
        for (const f of req.files || []) {
          if (f.path) fs.promises.unlink(f.path).catch(() => {});
        }
      }
    }
  );

  // Hojas de cálculo: devuelve todas las hojas del Excel para dibujarlas como cuadrícula
  app.get(base + "/:id/hoja", requireLogin, async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: "Id inválido." });

      const { rows } = await pool.query(
        `SELECT archivo_tipo, archivo_datos FROM ${tabla} WHERE id = $1`,
        [req.params.id]
      );

      const row = rows[0];

      if (!row || !row.archivo_datos || !esExcel(row.archivo_tipo)) {
        return res.status(404).json({ error: "Esta nota no tiene una hoja de cálculo." });
      }

      res.setHeader("Cache-Control", "no-store");
      res.json({ hojas: leerLibro(row.archivo_datos, row.archivo_tipo) });
    } catch (error) {
      console.error("Error leyendo hoja de cálculo:", error.message);
      res.status(500).json({ error: "No fue posible leer la hoja de cálculo." });
    }
  });

  // Guardar cambios editados en una hoja de cálculo Excel (agrega columnas, filas o edita celdas)
  app.post(base + "/:id/guardar-hoja", requireLogin, express.json({ limit: "50mb" }), async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false, error: "Id inválido." });

      const { hojas } = req.body || {};
      if (!Array.isArray(hojas) || !hojas.length) {
        return res.status(400).json({ ok: false, error: "Estructura de hojas inválida o vacía." });
      }

      const { rows } = await pool.query(
        `SELECT archivo_tipo, archivo_nombre FROM ${tabla} WHERE id = $1`,
        [req.params.id]
      );
      const row = rows[0];
      if (!row || !esExcel(row.archivo_tipo)) {
        return res.status(404).json({ ok: false, error: "Esta nota no corresponde a una hoja de cálculo editable." });
      }

      const nuevoBuffer = guardarLibro(hojas, row.archivo_tipo);
      const nuevoTexto = hojasATexto(hojas);

      await pool.query(
        `UPDATE ${tabla} 
         SET archivo_datos = $1, contenido = $2, updated_at = NOW() 
         WHERE id = $3`,
        [nuevoBuffer, nuevoTexto, req.params.id]
      );

      memCache.del(`${tabla}:list`);

      res.json({ ok: true, mensaje: "Hoja de cálculo actualizada y guardada correctamente." });
    } catch (error) {
      console.error("Error guardando hoja de cálculo (" + base + "):", error.message);
      res.status(500).json({ ok: false, error: "No fue posible guardar la hoja de cálculo: " + error.message });
    }
  });

  // Servir PDF original inline para visor interactivo integrado con formato completo
  app.get(base + "/:id/pdf", requireLogin, async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).send("Id inválido.");

      const { rows } = await pool.query(
        `SELECT archivo_nombre, archivo_tipo, archivo_datos FROM ${tabla} WHERE id = $1`,
        [req.params.id]
      );

      const row = rows[0];

      if (!row || !row.archivo_datos || (row.archivo_tipo || "").toLowerCase() !== "pdf") {
        return res.status(404).send("Este apunte no tiene un documento PDF original disponible.");
      }

      const nombreLimpio = (row.archivo_nombre || "documento.pdf").replace(/[^\w.\- ]+/g, "_");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${nombreLimpio}"`);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.send(row.archivo_datos);
    } catch (error) {
      console.error("Error sirviendo PDF (" + base + "):", error.message);
      res.status(500).send("No fue posible cargar el documento PDF.");
    }
  });

  app.get(base + "/:id/imagen/:orden", requireLogin, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT mime, datos FROM ${tablaImg} WHERE nota_id = $1 AND orden = $2`,
        [req.params.id, req.params.orden]
      );

      const row = rows[0];

      if (!row) return res.status(404).send("Imagen no encontrada.");

      res.setHeader("Content-Type", MIMES_IMG_SERVIR[row.mime] || "application/octet-stream");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.send(row.datos);
    } catch (error) {
      console.error("Error sirviendo imagen:", error.message);
      res.status(500).send("No fue posible cargar la imagen.");
    }
  });
}

crearRutasDeSubida({ base: "/notas", tabla: "notas", tablaImg: "notas_imagenes" });
crearRutasDeSubida({ base: "/jaivana", tabla: "jaivana_notas", tablaImg: "jaivana_imagenes" });

app.get("/notas/:id/archivo", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT archivo_nombre, archivo_datos FROM notas WHERE id = $1",
      [req.params.id]
    );

    const row = rows[0];

    if (!row || !row.archivo_datos) {
      return res.status(404).send("Este apunte no tiene un archivo adjunto.");
    }

    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${encodeURIComponent(
        row.archivo_nombre || "archivo"
      )}"`
    );
    res.setHeader("Content-Type", "application/octet-stream");
    res.send(row.archivo_datos);
  } catch (error) {
    console.error("Error descargando archivo de nota:", error.message);

    res.status(500).send("No fue posible descargar el archivo.");
  }
});

app.post("/notas/:id/quitar-archivo", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE notas
       SET archivo_nombre = NULL, archivo_tipo = NULL, archivo_datos = NULL
       WHERE id = $1
       RETURNING titulo`,
      [req.params.id]
    );

    if (!rows[0]) {
      flash(req, "error", "Ese apunte ya no existe.");
    } else {
      flash(
        req,
        "ok",
        `Se quitó el archivo adjunto de «${rows[0].titulo}» (la nota se conserva).`
      );
    }

    res.redirect("/notas");
  } catch (error) {
    console.error("Error quitando archivo de nota:", error.message);

    flash(req, "error", "No fue posible quitar el archivo.");

    res.redirect("/notas");
  }
});

app.post("/notas/eliminar-todo", requireLogin, async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      "UPDATE notas SET eliminado_en = NOW() WHERE eliminado_en IS NULL"
    );

    invalidarPapeleraCache();

    flash(
      req,
      "ok",
      rowCount
        ? `Se movieron a la papelera las ${rowCount} notas de esta sección. Puedes restaurarlas cuando quieras.`
        : "No había notas para eliminar."
    );

    res.redirect("/notas");
  } catch (error) {
    console.error("Error eliminando todas las notas:", error.message);

    flash(req, "error", "No fue posible eliminar todas las notas.");

    res.redirect("/notas");
  }
});

app.post("/notas/agregar", requireLogin, async (req, res) => {
  try {
    const categoria = (req.body.categoria || "").trim();
    const titulo = (req.body.titulo || "").trim();
    const contenido = (req.body.contenido || "").trim();
    const formato = (req.body.formato || "sql").trim();
    const archivoTipo = formato === "texto" ? "txt" : "sql";

    if (!categoria || !titulo || !contenido) {
      flash(
        req,
        "error",
        "Apartado (categoría), título y contenido son obligatorios."
      );

      return res.redirect("/notas");
    }

    await pool.query(
      "INSERT INTO notas (categoria, titulo, contenido, archivo_tipo) VALUES ($1, $2, $3, $4)",
      [categoria, titulo, contenido, archivoTipo]
    );

    flash(req, "ok", `Nota «${titulo}» agregada en «${categoria}».`);

    res.redirect("/notas");
  } catch (error) {
    console.error("Error agregando nota:", error.message);

    flash(req, "error", "No fue posible agregar la nota.");

    res.redirect("/notas");
  }
});

app.post("/notas/:id/actualizar", requireLogin, async (req, res) => {
  try {
    const categoria = (req.body.categoria || "").trim();
    const titulo = (req.body.titulo || "").trim();
    const contenido = (req.body.contenido || "").trim();

    if (!categoria || !titulo || !contenido) {
      flash(
        req,
        "error",
        "Apartado (categoría), título y contenido son obligatorios."
      );

      return res.redirect("/notas");
    }

    const { rows } = await pool.query(
      "UPDATE notas SET categoria = $1, titulo = $2, contenido = $3, updated_at = NOW() WHERE id = $4 AND eliminado_en IS NULL RETURNING id",
      [categoria, titulo, contenido, req.params.id]
    );

    if (!rows[0]) {
      flash(req, "error", "Esa nota ya no existe.");

      return res.redirect("/notas");
    }

    flash(req, "ok", `Nota «${titulo}» actualizada.`);

    res.redirect("/notas");
  } catch (error) {
    console.error("Error actualizando nota:", error.message);

    flash(req, "error", "No fue posible actualizar la nota.");

    res.redirect("/notas");
  }
});

app.post("/notas/:id/eliminar", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "UPDATE notas SET eliminado_en = NOW() WHERE id = $1 AND eliminado_en IS NULL RETURNING titulo",
      [req.params.id]
    );

    invalidarPapeleraCache();

    if (rows[0]) {
      flash(req, "ok", `Nota «${rows[0].titulo}» movida a la papelera.`);
    }

    res.redirect("/notas");
  } catch (error) {
    console.error("Error eliminando nota:", error.message);

    flash(req, "error", "No fue posible eliminar la nota.");

    res.redirect("/notas");
  }
});

// ---------------------------------------------------------------------------
// Apuntes Jaivaná (sección aparte, independiente de "Notas")
// ---------------------------------------------------------------------------



app.get("/jaivana/:id/archivo", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT archivo_nombre, archivo_datos FROM jaivana_notas WHERE id = $1",
      [req.params.id]
    );

    const row = rows[0];

    if (!row || !row.archivo_datos) {
      return res.status(404).send("Este apunte no tiene un archivo adjunto.");
    }

    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${encodeURIComponent(
        row.archivo_nombre || "archivo"
      )}"`
    );
    res.setHeader("Content-Type", "application/octet-stream");
    res.send(row.archivo_datos);
  } catch (error) {
    console.error("Error descargando archivo de Jaivaná:", error.message);

    res.status(500).send("No fue posible descargar el archivo.");
  }
});

app.post("/jaivana/:id/quitar-archivo", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE jaivana_notas
       SET archivo_nombre = NULL, archivo_tipo = NULL, archivo_datos = NULL
       WHERE id = $1
       RETURNING titulo`,
      [req.params.id]
    );

    if (!rows[0]) {
      flash(req, "error", "Ese apunte ya no existe.");
    } else {
      flash(
        req,
        "ok",
        `Se quitó el archivo adjunto de «${rows[0].titulo}» (el apunte se conserva).`
      );
    }

    res.redirect("/jaivana");
  } catch (error) {
    console.error("Error quitando archivo de Jaivaná:", error.message);

    flash(req, "error", "No fue posible quitar el archivo.");

    res.redirect("/jaivana");
  }
});

app.post("/jaivana/eliminar-todo", requireLogin, async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      "UPDATE jaivana_notas SET eliminado_en = NOW() WHERE eliminado_en IS NULL"
    );

    invalidarPapeleraCache();

    flash(
      req,
      "ok",
      rowCount
        ? `Se movieron a la papelera los ${rowCount} apuntes de esta sección. Puedes restaurarlos cuando quieras.`
        : "No había apuntes para eliminar."
    );

    res.redirect("/jaivana");
  } catch (error) {
    console.error("Error eliminando todos los apuntes de Jaivaná:", error.message);

    flash(req, "error", "No fue posible eliminar todos los apuntes.");

    res.redirect("/jaivana");
  }
});

app.post("/jaivana/agregar", requireLogin, async (req, res) => {
  try {
    const categoria = (req.body.categoria || "").trim();
    const titulo = (req.body.titulo || "").trim();
    const contenido = (req.body.contenido || "").trim();
    const formato = (req.body.formato || "sql").trim();
    const archivoTipo = formato === "texto" ? "txt" : "sql";

    if (!categoria || !titulo || !contenido) {
      flash(
        req,
        "error",
        "Apartado (categoría), título y contenido son obligatorios."
      );

      return res.redirect("/jaivana");
    }

    await pool.query(
      "INSERT INTO jaivana_notas (categoria, titulo, contenido, archivo_tipo) VALUES ($1, $2, $3, $4)",
      [categoria, titulo, contenido, archivoTipo]
    );

    flash(req, "ok", `Apunte «${titulo}» agregado en «${categoria}».`);

    res.redirect("/jaivana");
  } catch (error) {
    console.error("Error agregando apunte Jaivaná:", error.message);

    flash(req, "error", "No fue posible agregar el apunte.");

    res.redirect("/jaivana");
  }
});

app.post("/jaivana/:id/actualizar", requireLogin, async (req, res) => {
  try {
    const categoria = (req.body.categoria || "").trim();
    const titulo = (req.body.titulo || "").trim();
    const contenido = (req.body.contenido || "").trim();

    if (!categoria || !titulo || !contenido) {
      flash(
        req,
        "error",
        "Apartado (categoría), título y contenido son obligatorios."
      );

      return res.redirect("/jaivana");
    }

    const { rows } = await pool.query(
      "UPDATE jaivana_notas SET categoria = $1, titulo = $2, contenido = $3, updated_at = NOW() WHERE id = $4 AND eliminado_en IS NULL RETURNING id",
      [categoria, titulo, contenido, req.params.id]
    );

    if (!rows[0]) {
      flash(req, "error", "Ese apunte ya no existe.");

      return res.redirect("/jaivana");
    }

    flash(req, "ok", `Apunte «${titulo}» actualizado.`);

    res.redirect("/jaivana");
  } catch (error) {
    console.error("Error actualizando apunte Jaivaná:", error.message);

    flash(req, "error", "No fue posible actualizar el apunte.");

    res.redirect("/jaivana");
  }
});

app.post("/jaivana/:id/eliminar", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "UPDATE jaivana_notas SET eliminado_en = NOW() WHERE id = $1 AND eliminado_en IS NULL RETURNING titulo",
      [req.params.id]
    );

    invalidarPapeleraCache();

    if (rows[0]) {
      flash(req, "ok", `Apunte «${rows[0].titulo}» movido a la papelera.`);
    }

    res.redirect("/jaivana");
  } catch (error) {
    console.error("Error eliminando apunte Jaivaná:", error.message);

    flash(req, "error", "No fue posible eliminar el apunte.");

    res.redirect("/jaivana");
  }
});

// ---------------------------------------------------------------------------
// Papelera (lo eliminado en Notas y Jaivaná queda aquí hasta borrarlo de verdad)
// ---------------------------------------------------------------------------

const TABLAS_PAPELERA = {
  notas: { tabla: "notas", nombre: "Notas" },
  jaivana: { tabla: "jaivana_notas", nombre: "Jaivaná" },
};

app.get("/papelera", requireLogin, async (req, res) => {
  const items = [];

  for (const [origen, cfg] of Object.entries(TABLAS_PAPELERA)) {
    const { rows } = await pool.query(
      `SELECT id, categoria, titulo, LEFT(contenido, 260) AS vista,
              LENGTH(contenido) AS largo, archivo_nombre, eliminado_en
       FROM ${cfg.tabla} WHERE eliminado_en IS NOT NULL`
    );
    rows.forEach((r) => {
      r.origen = origen;
      r.origenNombre = cfg.nombre;
      items.push(r);
    });
  }

  items.sort((a, b) => new Date(b.eliminado_en) - new Date(a.eliminado_en));

  res.render("papelera", { title: "Papelera", items });
});

app.post("/papelera/restaurar-todo", requireLogin, async (req, res) => {
  try {
    let total = 0;
    for (const cfg of Object.values(TABLAS_PAPELERA)) {
      const { rowCount } = await pool.query(
        `UPDATE ${cfg.tabla} SET eliminado_en = NULL WHERE eliminado_en IS NOT NULL`
      );
      total += rowCount;
    }
    invalidarPapeleraCache();
    flash(req, "ok", total ? `Se restauraron ${total} elementos.` : "La papelera ya estaba vacía.");
  } catch (error) {
    console.error("Error restaurando todo:", error.message);
    flash(req, "error", "No fue posible restaurar los elementos.");
  }
  res.redirect("/papelera");
});

app.post("/papelera/vaciar", requireLogin, async (req, res) => {
  try {
    let total = 0;
    for (const cfg of Object.values(TABLAS_PAPELERA)) {
      const { rowCount } = await pool.query(
        `DELETE FROM ${cfg.tabla} WHERE eliminado_en IS NOT NULL`
      );
      total += rowCount;
    }
    invalidarPapeleraCache();
    flash(req, "ok", total ? `Se eliminaron definitivamente ${total} elementos.` : "La papelera ya estaba vacía.");
  } catch (error) {
    console.error("Error vaciando papelera:", error.message);
    flash(req, "error", "No fue posible vaciar la papelera.");
  }
  res.redirect("/papelera");
});

app.post("/papelera/:origen/:id/restaurar", requireLogin, async (req, res) => {
  try {
    const cfg = TABLAS_PAPELERA[req.params.origen];
    if (!cfg) return res.redirect("/papelera");

    const { rows } = await pool.query(
      `UPDATE ${cfg.tabla} SET eliminado_en = NULL
       WHERE id = $1 AND eliminado_en IS NOT NULL RETURNING titulo`,
      [req.params.id]
    );

    invalidarPapeleraCache();

    if (rows[0]) {
      flash(req, "ok", `«${rows[0].titulo}» restaurado en ${cfg.nombre}.`);
    }
  } catch (error) {
    console.error("Error restaurando:", error.message);
    flash(req, "error", "No fue posible restaurar el elemento.");
  }
  res.redirect("/papelera");
});

app.post("/papelera/:origen/:id/eliminar", requireLogin, async (req, res) => {
  try {
    const cfg = TABLAS_PAPELERA[req.params.origen];
    if (!cfg) return res.redirect("/papelera");

    const { rows } = await pool.query(
      `DELETE FROM ${cfg.tabla}
       WHERE id = $1 AND eliminado_en IS NOT NULL RETURNING titulo`,
      [req.params.id]
    );

    invalidarPapeleraCache();

    if (rows[0]) {
      flash(req, "ok", `«${rows[0].titulo}» eliminado definitivamente.`);
    }
  } catch (error) {
    console.error("Error eliminando definitivamente:", error.message);
    flash(req, "error", "No fue posible eliminar el elemento.");
  }
  res.redirect("/papelera");
});

// ---------------------------------------------------------------------------
// Visor de XML / JSON (todo el formateo ocurre en el navegador)
// ---------------------------------------------------------------------------

app.get("/visor", requireLogin, (req, res) => {
  res.render("visor", { title: "Visor XML / JSON" });
});

// ---------------------------------------------------------------------------
// Módulo Jasper Studio: Visor, Descompilador y Editor de .jasper / .jrxml
// ---------------------------------------------------------------------------
const { execFile } = require("child_process");
const JASPER_LIB_DIR = path.join(__dirname, "tools", "jasper-lib");
const uploadJasper = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, os.tmpdir()),
    filename: (req, file, cb) =>
      cb(null, "jasper-up-" + Date.now() + "-" + crypto.randomBytes(6).toString("hex") + path.extname(file.originalname || "")),
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});

const JASPER_COMPAT_JAR = path.join(__dirname, "tools", "jasper-lib-compat", "jasperreports-6.7.0.jar");

function buildJasperClasspath(mode) {
  if (mode === "compat" && fs.existsSync(JASPER_COMPAT_JAR)) {
    const depJars = fs
      .readdirSync(JASPER_LIB_DIR)
      .filter((f) => f.endsWith(".jar") && !f.startsWith("jasperreports-"))
      .map((f) => path.join(JASPER_LIB_DIR, f));
    return [JASPER_LIB_DIR, JASPER_COMPAT_JAR, ...depJars].join(path.delimiter);
  }
  return JASPER_LIB_DIR + path.delimiter + path.join(JASPER_LIB_DIR, "*");
}

function normalizarJrxmlCompat67(jrxml) {
  let out = String(jrxml || "");
  out = out.replace(/<textField\b[^>]*>/g, (tag) => {
    let t = tag;
    if (/textAdjust\s*=\s*"StretchHeight"/i.test(t)) {
      t = t.replace(/\s*textAdjust\s*=\s*"[^"]*"/gi, "");
      if (!/isStretchWithOverflow\s*=/i.test(t)) {
        t = t.replace(/<textField\b/, '<textField isStretchWithOverflow="true"');
      }
    } else if (/textAdjust\s*=/i.test(t)) {
      t = t.replace(/\s*textAdjust\s*=\s*"[^"]*"/gi, "");
    }
    return t;
  });
  return out;
}

function runJasperTool(cmd, inFile, outFile, mode = "compat") {
  return new Promise((resolve, reject) => {
    const cp = buildJasperClasspath(mode);
    execFile(
      "java",
      ["-Dfile.encoding=UTF-8", "-cp", cp, "JasperTool", cmd, inFile, outFile],
      { timeout: 60000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || stdout || err.message || "Error al ejecutar JasperReports").trim();
          return reject(new Error(msg));
        }
        resolve((stdout || "").trim());
      }
    );
  });
}

app.get("/jasper", requireLogin, (req, res) => {
  res.render("jasper", { title: "Jasper Studio (.jasper / .jrxml)" });
});

app.post("/api/jasper/descompilar", requireLogin, uploadJasper.single("archivo"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: "No se recibió ningún archivo." });
  }
  const origName = nombreArchivoLimpio(req.file.originalname || "reporte.jasper");
  const ext = path.extname(origName).toLowerCase();
  const inPath = req.file.path;
  const outPath = path.join(os.tmpdir(), "jasper-out-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + ".jrxml");

  try {
    if (ext === ".jrxml" || ext === ".xml") {
      const jrxml = fs.readFileSync(inPath, "utf8");
      return res.json({ ok: true, nombre: origName, origen: "jrxml", jrxml });
    }
    try {
      await runJasperTool("decompile", inPath, outPath, "compat");
    } catch (_) {
      await runJasperTool("decompile", inPath, outPath, "modern");
    }
    const jrxml = fs.readFileSync(outPath, "utf8");
    return res.json({ ok: true, nombre: origName, origen: "jasper", jrxml });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: "No se pudo descompilar el archivo .jasper: " + (err.message || err),
    });
  } finally {
    try { fs.unlinkSync(inPath); } catch (_) {}
    try { fs.unlinkSync(outPath); } catch (_) {}
  }
});

app.post("/api/jasper/compilar", requireLogin, async (req, res) => {
  const jrxmlRaw = typeof req.body.jrxml === "string" ? req.body.jrxml : "";
  const rawName = String(req.body.nombre || "reporte").replace(/\.(jasper|jrxml|xml)$/i, "").replace(/[^a-zA-Z0-9_\-\.]/g, "_") || "reporte";
  if (!jrxmlRaw.trim()) {
    return res.status(400).json({ ok: false, error: "El contenido .jrxml está vacío." });
  }
  const jrxml = normalizarJrxmlCompat67(jrxmlRaw);
  const stamp = Date.now() + "-" + crypto.randomBytes(4).toString("hex");
  const inPath = path.join(os.tmpdir(), "jasper-in-" + stamp + ".jrxml");
  const outPath = path.join(os.tmpdir(), "jasper-bin-" + stamp + ".jasper");

  try {
    fs.writeFileSync(inPath, jrxml, "utf8");
    await runJasperTool("compile", inPath, outPath, "compat");
    const buf = fs.readFileSync(outPath);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", 'attachment; filename="' + rawName + '.jasper"');
    return res.send(buf);
  } catch (err) {
    return res.status(422).json({
      ok: false,
      error: "Error al compilar el .jrxml a .jasper:\n" + (err.message || err),
    });
  } finally {
    try { fs.unlinkSync(inPath); } catch (_) {}
    try { fs.unlinkSync(outPath); } catch (_) {}
  }
});

// ---------------------------------------------------------------------------
// Formateador de SQL (todo el formateo ocurre en el navegador, ver public/sql-formatter.js)
// ---------------------------------------------------------------------------

app.get("/sql", requireLogin, (req, res) => {
  res.render("sql", { title: "Formateador SQL" });
});

// ---------------------------------------------------------------------------
// Visor de Excel (.xlsx / .xls): el archivo se lee en el navegador con /xlsx.min.js,
// no se sube ni se guarda nada en el servidor.
// ---------------------------------------------------------------------------

app.get("/excel", requireLogin, (req, res) => {
  res.render("excel", { title: "Visor de Excel" });
});

// ---------------------------------------------------------------------------
// Listas: convierte datos pegados en ('a','b','c') (todo ocurre en el navegador)
// ---------------------------------------------------------------------------

app.get("/listas", requireLogin, (req, res) => {
  res.render("listas", { title: "Listas" });
});

// ---------------------------------------------------------------------------
// Aceptados: pegas la tabla del dashboard de Jaivaná y calcula los totales
// (todo ocurre en el navegador)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Revisor de logs (todo se procesa en el navegador)
// ---------------------------------------------------------------------------

app.get("/logs", requireLogin, (req, res) => {
  res.render("logs", { title: "Logs" });
});

// Enlaces guardados (nombre, ícono, color, grupo)
require("./enlaces-routes")(app, { pool, requireLogin });

// Vendedores (código + nombre) para el panel "Procesar query" de /sql
require("./vendedores-routes")(app, { pool, requireLogin });

// Asistente de IA (chat flotante con agente)
require("./asistente-routes")(app, { pool, requireLogin });

// Calendario: fechas especiales, reuniones y alertas a la hora del evento
require("./calendario-routes")(app, { pool, requireLogin });
require("./terminal-routes")(app, { pool, requireLogin });

// Manual desde video: capturas automáticas + PDF con membrete
require("./manual-video")(app, { requireLogin });

// ---------------------------------------------------------------------------
// Datos pequeños compartidos entre pestañas y navegadores
// ---------------------------------------------------------------------------

const KV_PERMITIDAS = new Set(["aceptados-resumen", "menu-personalizado", "informe-destinatarios"]);

async function guardarDestinatariosKv(to, cc) {
  try {
    const arrTo = Array.isArray(to) ? to : (to ? [String(to).trim()] : []);
    const arrCc = Array.isArray(cc) ? cc : (cc ? [String(cc).trim()] : []);
    if (!arrTo.length && !arrCc.length) return;

    const prevKv = await pool.query("SELECT v FROM kv_store WHERE k = 'informe-destinatarios'");
    let contactosPrev = [];
    if (prevKv.rows[0] && prevKv.rows[0].v && Array.isArray(prevKv.rows[0].v.contactos)) {
      contactosPrev = prevKv.rows[0].v.contactos;
    }
    const setEmails = new Set(contactosPrev.map(c => typeof c === "string" ? c.toLowerCase() : (c.email || "").toLowerCase()));
    [...arrTo, ...arrCc].forEach(em => {
      const clean = String(em || "").trim().toLowerCase();
      if (clean && clean.includes("@") && !setEmails.has(clean)) {
        const user = clean.split("@")[0] || "";
        const nombre = user.split(/[._-]/).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(" ");
        contactosPrev.push({ email: clean, nombre: nombre || clean });
        setEmails.add(clean);
      }
    });

    const dataGuardar = {
      to: arrTo,
      cc: arrCc,
      contactos: contactosPrev,
      updated_at: new Date().toISOString()
    };
    await pool.query(
      `INSERT INTO kv_store (k, v, updated_at) VALUES ('informe-destinatarios', $1::jsonb, NOW())
       ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()`,
      [JSON.stringify(dataGuardar)]
    );
  } catch (eKv) {
    console.warn("Aviso: no se pudo guardar informe-destinatarios en kv_store:", eKv.message);
  }
}

app.get("/api/kv/:k", requireLogin, async (req, res) => {
  if (!KV_PERMITIDAS.has(req.params.k)) return res.status(404).json({ v: null });
  try {
    const { rows } = await pool.query("SELECT v, updated_at FROM kv_store WHERE k = $1", [req.params.k]);
    res.json(rows[0] ? { v: rows[0].v, updated_at: rows[0].updated_at } : { v: null });
  } catch (error) {
    res.status(500).json({ v: null });
  }
});

app.put("/api/kv/:k", requireLogin, express.json({ limit: "64kb" }), async (req, res) => {
  if (!KV_PERMITIDAS.has(req.params.k)) return res.status(404).json({ ok: false });
  try {
    const v = req.body && req.body.v !== undefined ? req.body.v : null;
    if (v === null) {
      await pool.query("DELETE FROM kv_store WHERE k = $1", [req.params.k]);
    } else {
      await pool.query(
        `INSERT INTO kv_store (k, v, updated_at) VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()`,
        [req.params.k, JSON.stringify(v)]
      );
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ ok: false });
  }
});

app.get("/aceptados", requireLogin, (req, res) => {
  res.redirect("/informe?tab=aceptados");
});

// ---------------------------------------------------------------------------
// Informe diario de envío de documentos electrónicos (formulario + PDF)
// El PDF se arma en informe-pdf.js con el mismo formato del Word original.
// ---------------------------------------------------------------------------

// Nombres de la tabla de empresas (Claves). Nunca se envían las claves.
async function listarEmpresasInforme() {
  const { rows } = await pool.query('SELECT empresa FROM companies ORDER BY empresa COLLATE "C" ASC');
  const vistos = new Set();
  const empresas = [];
  for (const r of rows) {
    const nombre = String(r.empresa || "").trim();
    if (nombre && !vistos.has(nombre.toLowerCase())) {
      vistos.add(nombre.toLowerCase());
      empresas.push(nombre);
    }
  }
  return empresas;
}

app.get("/informe", requireLogin, async (req, res) => {
  let empresas = [];
  let empresasError = false;
  try {
    empresas = await listarEmpresasInforme();
  } catch (err) {
    console.error("No se pudo leer la tabla de empresas para el informe:", err.message);
    empresasError = true;
  }
  const defaultTab = req.query.tab === 'aceptados' ? 'aceptados' : 'informe';
  res.render("informe", { title: "Informe y Aceptados", empresas, empresasError, defaultTab });
});

// La pantalla del informe vuelve a pedir esta lista al abrir el desplegable y al
// volver a la pestaña, así una empresa recién agregada aparece sin recargar.
app.get("/informe/empresas", requireLogin, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ empresas: await listarEmpresasInforme() });
  } catch (err) {
    console.error("No se pudo leer la tabla de empresas:", err.message);
    res.status(500).json({ error: "No se pudo leer la tabla de empresas." });
  }
});

app.post("/informe/pdf", requireLogin, express.json({ limit: "20mb" }), async (req, res) => {
  try {
    const { generarInformePdf } = require("./informe-pdf");
    const { buffer, filename } = await generarInformePdf(req.body || {});
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `${req.query.descargar ? "attachment" : "inline"}; filename="${filename}"`,
      "Cache-Control": "no-store",
    });
    res.send(buffer);
  } catch (err) {
    console.error("Error generando el PDF del informe:", err);
    res.status(500).json({ error: "No se pudo generar el PDF." });
  }
});

app.post("/informe/probar-smtp", requireLogin, express.json(), async (req, res) => {
  try {
    const { host, port, user, pass } = req.body || {};
    const { verificarOutlookMapi } = require("./enviar-outlook");
    const estadoMapi = await verificarOutlookMapi();

    // Si no se proporcionó contraseña pero Outlook de escritorio está disponible
    if (!pass && !process.env.OUTLOOK_PASS) {
      if (estadoMapi.disponible) {
        return res.json({
          ok: true,
          mapiActivo: true,
          version: estadoMapi.version,
          mensaje: "Outlook de Escritorio detectado y activo (v" + estadoMapi.version + "). Tus informes se envían directamente a través de tu aplicación de Outlook sin necesidad de contraseña."
        });
      }
      return res.status(400).json({ error: "Ingresa tu contraseña para probar la conexión SMTP." });
    }

    const finalUser = user || process.env.OUTLOOK_USER || process.env.SMTP_USER || "jgrisales@jaivana.co";
    const finalPass = pass || process.env.OUTLOOK_PASS || process.env.SMTP_PASS;
    const finalHost = host || process.env.OUTLOOK_HOST || "smtp.office365.com";
    const finalPort = parseInt(port || process.env.OUTLOOK_PORT || 587, 10);

    const nodemailer = require("nodemailer");
    const transporter = nodemailer.createTransport({
      host: finalHost,
      port: finalPort,
      secure: finalPort === 465,
      auth: { user: finalUser, pass: finalPass },
      tls: { ciphers: "SSLv3", rejectUnauthorized: false }
    });

    try {
      await transporter.verify();
      return res.json({
        ok: true,
        smtpOk: true,
        mapiActivo: estadoMapi.disponible,
        version: estadoMapi.version,
        mensaje: "Conexión SMTP directa y Outlook de escritorio verificados exitosamente."
      });
    } catch (smtpErr) {
      const msg = smtpErr.message || "";
      // Caso estándar Microsoft 365: SmtpClientAuthentication disabled for Tenant (535 5.7.139)
      if (msg.includes("SmtpClientAuthentication is disabled for the Tenant") || msg.includes("535 5.7.139") || msg.includes("535")) {
        return res.json({
          ok: true,
          tenantPolicy: true,
          mapiActivo: estadoMapi.disponible,
          version: estadoMapi.version,
          advertencia: true,
          mensaje: estadoMapi.disponible
            ? "Outlook de Escritorio ACTIVO y FUNCIONAL (v" + estadoMapi.version + "). Nota de seguridad: Tu organización Microsoft 365 (jaivana.co) tiene bloqueada la autenticación por contraseña SMTP básica. ¡No te preocupes! El envío del informe funciona al 100% y de forma segura a través de tu Outlook de escritorio."
            : "Tu organización Microsoft 365 tiene deshabilitada la autenticación básica SMTP (SmtpClientAuthentication). Se requiere habilitar en Exchange Online o usar Outlook de escritorio."
        });
      }
      throw smtpErr;
    }
  } catch (err) {
    console.error("Error al probar SMTP de Outlook:", err.message);
    res.status(400).json({ error: err.message || "No se pudo conectar al servidor de correo." });
  }
});

app.post("/informe/enviar-email", requireLogin, express.json({ limit: "20mb" }), async (req, res) => {
  try {
    const { to, cc, asunto, mensaje, reporte, tecnico, cargo, smtp: clientSmtp } = req.body || {};

    if (!to || (!Array.isArray(to) && !String(to).trim()) || (Array.isArray(to) && to.length === 0)) {
      return res.status(400).json({ error: "Debes especificar al menos un destinatario en el campo 'Para'." });
    }

    // Persistir destinatarios en segundo plano para futuros informes
    guardarDestinatariosKv(to, cc);

    // Generar el PDF oficial del informe en memoria
    const { generarInformePdf } = require("./informe-pdf");
    const { buffer, filename } = await generarInformePdf(reporte || {});

    const cuerpoHtml = (mensaje || "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/\n/g, "<br>");

    const tecnicoNombre = tecnico || (reporte && reporte.tecnico) || "John James Grisales";
    const cargoNombre = cargo || "Analista de Soporte";

    // 1. Envío directo transparente a través de Outlook MAPI (Classic Outlook de 64-bit o 32-bit)
    const { enviarViaOutlookMapi } = require("./enviar-outlook");
    try {
      const resMapi = await enviarViaOutlookMapi({
        to,
        cc,
        asunto,
        mensajeHtml: cuerpoHtml,
        tecnico: tecnicoNombre,
        cargo: cargoNombre,
        pdfBuffer: buffer,
        pdfFilename: filename,
        abrirEnviados: req.body.abrirEnviados !== false
      });
      return res.json({
        ok: true,
        mensaje: resMapi.mensaje || "Informe enviado exitosamente desde tu cuenta de Outlook.",
        validadoEnviados: resMapi.validadoEnviados !== false,
        detalle: resMapi.detalle || {
          destinatario: Array.isArray(to) ? to.join("; ") : to,
          asunto: asunto,
          fechaEnvio: new Date().toLocaleTimeString("es-CO"),
          carpeta: "Elementos enviados"
        }
      });
    } catch (mapiErr) {
      console.error("Error al enviar directamente por Outlook MAPI:", mapiErr.message);
      const m = mapiErr.message || "";
      let explicacion = "";
      if (m.includes("80040154") || m.includes("REGDB_E_CLASSNOTREG") || m.includes("OUTLOOK_COM_NOT_AVAILABLE")) {
        explicacion = "Tienes activa la aplicación «Nuevo Outlook» (que no permite envíos externos automáticos). Solución en 10 segundos: abre «Outlook (clásico)» desde tu menú Inicio de Windows (o dale doble clic a «activar_outlook_clasico.bat» en la carpeta del proyecto), y vuelve a pulsar este botón.";
      } else {
        explicacion = "No se pudo enviar automáticamente desde Outlook (" + m + "). Por favor abre tu aplicación de Outlook de escritorio con tu cuenta institucional y vuelve a intentar.";
      }
      return res.status(500).json({ error: explicacion });
    }
  } catch (err) {
    console.error("Error al enviar informe por correo:", err);
    res.status(500).json({ error: err.message || "Error al enviar el correo." });
  }
});

app.post("/informe/abrir-enviados", requireLogin, (req, res) => {
  const { spawn } = require("child_process");
  const path = require("path");
  const fs = require("fs");

  const scriptCandidates = [
    path.join(__dirname, "abrir-enviados.ps1"),
    path.join(__dirname, "..", "abrir-enviados.ps1")
  ];
  const scriptPath = scriptCandidates.find(p => fs.existsSync(p));

  if (scriptPath) {
    try {
      const ps = spawn("powershell", [
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-File", scriptPath
      ], {
        detached: true,
        stdio: "ignore"
      });
      ps.unref();
    } catch (e) {
      console.error("Error ejecutando abrir-enviados.ps1:", e);
    }
  } else {
    try {
      const psCmd = `
        $exe = 'C:\\Program Files\\Microsoft Office\\root\\Office16\\OUTLOOK.EXE';
        if (Test-Path $exe) {
          Start-Process -FilePath $exe -ArgumentList '/recycle /select "outlook:Elementos enviados"';
        } else {
          Start-Process 'ms-outlook:';
        }
        Start-Sleep -Milliseconds 500;
        $w = New-Object -ComObject WScript.Shell;
        $w.AppActivate('Outlook');
      `;
      const ps = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psCmd], {
        detached: true,
        stdio: "ignore"
      });
      ps.unref();
    } catch (e) {
      console.error("Error abriendo Outlook:", e);
    }
  }

  return res.json({ ok: true, mensaje: "Abriendo Elementos Enviados en Outlook..." });
});

app.post("/informe/abrir-outlook", requireLogin, express.json({ limit: "20mb" }), async (req, res) => {
  try {
    const { to, cc, asunto, mensaje, reporte, tecnico, cargo } = req.body || {};
    // Persistir destinatarios en segundo plano para futuros informes
    guardarDestinatariosKv(to, cc);
    const { generarInformePdf } = require("./informe-pdf");
    const { buffer: pdfBuffer, filename } = await generarInformePdf(reporte || {});

    const MailComposer = require("nodemailer/lib/mail-composer");
    const cuerpoHtml = (mensaje || "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/\n/g, "<br>");

    const tecnicoNombre = tecnico || (reporte && reporte.tecnico) || "John James Grisales";
    const cargoNombre = cargo || "Analista de Soporte";
    const fs = require("fs");
    const logoPath = path.join(__dirname, "assets", "jaivana-signature.png");

    const attachments = [
      {
        filename: filename || `INFORME_DOCUMENTOS_ELECTRONICOS_${new Date().toISOString().slice(0,10)}.pdf`,
        content: pdfBuffer,
        contentType: "application/pdf"
      }
    ];

    let logoTag = "";
    if (fs.existsSync(logoPath)) {
      attachments.push({
        filename: "jaivana-logo.png",
        path: logoPath,
        cid: "jaivana_signature_img"
      });
      logoTag = `<div style="margin-top:12px; max-width:560px;"><img src="cid:jaivana_signature_img" alt="Jaivaná" width="560" style="width:100%; max-width:560px; height:auto; display:block; border:0;" /></div>`;
    } else {
      logoTag = `<div style="background:#2b2b2b; display:inline-block; padding:10px 24px; border-radius:8px; margin-top:12px; color:#ffffff; font-weight:bold; font-size:22px; font-family:sans-serif;">
        Jaivaná<span style="color:#e11d48; margin-left:4px;">▲</span>
      </div>`;
    }

    const htmlCompleto = `
      <div style="font-family: Calibri, 'Segoe UI', Arial, sans-serif; font-size: 14.5px; color: #1e293b; line-height: 1.6; max-width: 650px;">
        <div>${cuerpoHtml}</div>
        <br>
        <div style="margin-top: 20px; border-top: 1px solid #e2e8f0; padding-top: 14px; font-size: 13.5px; color: #334155;">
          <strong style="font-size: 15px; color: #0f172a;">${tecnicoNombre}</strong><br>
          <span style="color: #64748b;">${cargoNombre}</span><br>
          ${logoTag}
        </div>
      </div>
    `;

    const toList = Array.isArray(to) ? to.join("; ") : to;
    const ccList = cc ? (Array.isArray(cc) ? cc.join("; ") : cc) : undefined;

    const mail = new MailComposer({
      from: `"James Grisales" <jgrisales@jaivana.co>`,
      to: toList,
      cc: ccList,
      subject: asunto || `INFORME FACTURACION ELECTRONICA - ${new Date().toLocaleDateString("es-CO")}`,
      html: htmlCompleto,
      attachments
    });

    const emlBuffer = await mail.compile().build();

    // Guardar temporalmente en Windows y abrir con la aplicación de Outlook
    const os = require("os");
    const { exec } = require("child_process");
    const tempDir = os.tmpdir();
    const tempEmlPath = path.join(tempDir, `INFORME_${Date.now()}.eml`);
    fs.writeFileSync(tempEmlPath, emlBuffer);

    // Lanzar Outlook con el borrador y PDF adjunto
    exec(`start "" "${tempEmlPath}"`, (err) => {
      if (err) console.error("No se pudo invocar start en Windows:", err.message);
    });

    res.setHeader("Content-Type", "message/rfc822");
    res.setHeader("Content-Disposition", `attachment; filename="INFORME_OUTLOOK_${new Date().toISOString().slice(0,10)}.eml"`);
    res.send(emlBuffer);
  } catch (err) {
    console.error("Error al preparar correo Outlook:", err);
    res.status(500).json({ error: err.message || "Error al preparar el correo." });
  }
});

app.post("/informe/actualizar-banner", requireLogin, express.json({ limit: "50mb" }), async (req, res) => {
  try {
    const { imagenBase64, restaurar } = req.body || {};
    const fs = require("fs");
    const path = require("path");

    const pathsToUpdate = [
      path.join(__dirname, "assets", "jaivana-signature.png"),
      path.join(__dirname, "public", "img", "jaivana-signature.png"),
      path.join(__dirname, "..", "assets", "jaivana-signature.png"),
      path.join(__dirname, "..", "public", "img", "jaivana-signature.png"),
      path.join(__dirname, "boveda_node", "assets", "jaivana-signature.png"),
      path.join(__dirname, "boveda_node", "public", "img", "jaivana-signature.png")
    ];

    if (restaurar) {
      const defaultCandidates = [
        path.join(__dirname, "assets", "jaivana-signature-default.png"),
        path.join(__dirname, "public", "img", "jaivana-signature-default.png"),
        path.join(__dirname, "..", "assets", "jaivana-signature-default.png"),
        path.join(__dirname, "..", "public", "img", "jaivana-signature-default.png")
      ];
      let defaultBuf = null;
      for (const dc of defaultCandidates) {
        if (fs.existsSync(dc)) {
          defaultBuf = fs.readFileSync(dc);
          break;
        }
      }
      if (!defaultBuf) {
        return res.status(404).json({ error: "No se encontró el archivo de respaldo original del banner." });
      }
      for (const p of pathsToUpdate) {
        try {
          if (fs.existsSync(path.dirname(p))) {
            fs.writeFileSync(p, defaultBuf);
          }
        } catch (e) {}
      }
      return res.json({ ok: true, mensaje: "Banner oficial de Jaivaná restaurado con éxito." });
    }

    if (!imagenBase64) {
      return res.status(400).json({ error: "No se proporcionó imagen para el banner." });
    }

    const matches = imagenBase64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    const buffer = matches ? Buffer.from(matches[2], "base64") : Buffer.from(imagenBase64, "base64");

    for (const p of pathsToUpdate) {
      try {
        if (fs.existsSync(path.dirname(p))) {
          fs.writeFileSync(p, buffer);
        }
      } catch (e) {}
    }

    return res.json({ ok: true, mensaje: "Banner de firma actualizado exitosamente." });
  } catch (err) {
    console.error("Error al actualizar banner:", err);
    res.status(500).json({ error: err.message || "Error al actualizar banner." });
  }
});

// ---------------------------------------------------------------------------
// Viáticos: solicitud de anticipo y legalización de gastos de viaje (formulario + PDF)
// Los PDF se arman en viaticos-pdf.js con el mismo formato de los Excel originales.
// ---------------------------------------------------------------------------

app.get("/viaticos", requireLogin, (req, res) => {
  res.render("viaticos", { title: "Viáticos" });
});

function crearRutaPdfViaticos(ruta, nombreFuncion, etiqueta) {
  app.post(ruta, requireLogin, express.json({ limit: "10mb" }), async (req, res) => {
    try {
      const generador = require("./viaticos-pdf");
      const { buffer, filename } = await generador[nombreFuncion](req.body || {});
      res.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `${req.query.descargar ? "attachment" : "inline"}; filename="${filename}"`,
        "Cache-Control": "no-store",
      });
      res.send(buffer);
    } catch (err) {
      console.error(`Error generando el PDF de ${etiqueta}:`, err);
      res.status(500).json({ error: "No se pudo generar el PDF." });
    }
  });
}

crearRutaPdfViaticos("/viaticos/anticipo/pdf", "generarSolicitudPdf", "la solicitud de anticipo");
crearRutaPdfViaticos("/viaticos/legalizacion/pdf", "generarLegalizacionPdf", "la legalización de gastos");

// ---------------------------------------------------------------------------
// Soportes / Facturas de Viáticos (persistidos en PostgreSQL) + Paquete .ZIP
// ---------------------------------------------------------------------------

pool
  .query(`
    CREATE TABLE IF NOT EXISTS viaticos_soportes (
      id SERIAL PRIMARY KEY,
      categoria TEXT NOT NULL DEFAULT 'Otro',
      nombre_archivo TEXT NOT NULL,
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      tamano INTEGER NOT NULL DEFAULT 0,
      datos BYTEA NOT NULL,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  .catch((e) => console.error("Error creando tabla viaticos_soportes:", e.message));

const uploadViaticosSoporte = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 30 },
});

function analizarTextoFacturaViatico(textoRaw, nombreArchivo, catFallback) {
  const txt = String(textoRaw || "");
  const up = (txt + " " + String(nombreArchivo || ""))
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();

  // 1. Detectar concepto / categoría
  let concepto = catFallback || "Factura";
  if (/\b(GASOLINA|CORRIENTE|EXTRA|ACPM|DIESEL|COMBUSTIBLE|TERPEL|PRIMAX|BIOMAX|TEXACO|ESSO|MOBIL|PETROBRAS|ESTACION DE SERVICIO|EDS|GALON|GALONES|TANQUEO)\b/.test(up)) {
    concepto = "Gasolina";
  } else if (/\b(PEAJE|PEAJES|INVIAS|CONCESION|AUTOPISTA|FLYPASS|GOPASS|CATEGORIA\s*I|ESTACION DE PEAJE)\b/.test(up)) {
    concepto = "Peaje";
  } else if (/\b(HOTEL|HOSPEDAJE|ALOJAMIENTO|HABITACION|CHECK\s*IN|CHECK\s*OUT|HOSTAL|ESTADIA)\b/.test(up)) {
    concepto = "Hotel";
  } else if (/\b(PARQUEADERO|PARKING|ESTACIONAMIENTO)\b/.test(up)) {
    concepto = "Parqueadero";
  } else if (/\b(RESTAURANTE|ALMUERZO|DESAYUNO|CENA|COMIDA|CAFETERIA|CAFE|BEBIDAS|CREPES|FRISBY|CORRAL|PROPINA|MESERO|ALIMENTACION|PANADERIA|ASADERO|BANDEJA|PAISA|TERNERA|CARNE|POLLO|CERDO|SOPA|ARROZ|IMPOCONSUMO|HAMBURGUESA|PIZZA|SANDWICH|JUGO|GASEOSA)\b/.test(up)) {
    concepto = "Alimentación";
  } else if (/\b(TAXI|UBER|DIDI|CABIFY|TERMINAL|TIQUETE|PASAJE|EXPRESO|BOLIVARIANO|FLOTA|AEROLINEA|AVIANCA|LATAM|WINGO|TRANSPORTE|BUS)\b/.test(up)) {
    concepto = "Transporte";
  }

  // 2. Detectar fecha (YYYY-MM-DD), priorizando Fecha Emisión / Generación y evitando Resolución DIAN
  const pad2 = (n) => (n < 10 ? "0" + n : String(n));
  const MES_MAP = { ENE: 1, FEB: 2, MAR: 3, ABR: 4, MAY: 5, JUN: 6, JUL: 7, AGO: 8, SEP: 9, SET: 9, OCT: 10, NOV: 11, DIC: 12 };
  function extraerFechaDeLinea(s) {
    const mIso = s.match(/\b(20\d{2})[\-\/\.](0?[1-9]|1[0-2])[\-\/\.](0?[1-9]|[12]\d|3[01])\b/);
    if (mIso) return `${mIso[1]}-${pad2(+mIso[2])}-${pad2(+mIso[3])}`;
    const mDmy = s.match(/\b(0?[1-9]|[12]\d|3[01])[\-\/\.](0?[1-9]|1[0-2])[\-\/\.](20\d{2}|\d{2})\b/);
    if (mDmy) {
      const y = mDmy[3].length === 2 ? 2000 + parseInt(mDmy[3], 10) : parseInt(mDmy[3], 10);
      return `${y}-${pad2(+mDmy[2])}-${pad2(+mDmy[1])}`;
    }
    const su = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
    const mEsp = su.match(/\b(0?[1-9]|[12]\d|3[01])\s*(?:DE\s+)?(ENE|FEB|MAR|ABR|MAY|JUN|JUL|AGO|SEP|SET|OCT|NOV|DIC)[A-Z]*\s*(?:DE\s+|DEL\s+)?(20\d{2})\b/);
    if (mEsp && MES_MAP[mEsp[2]]) return `${mEsp[3]}-${pad2(MES_MAP[mEsp[2]])}-${pad2(+mEsp[1])}`;
    return "";
  }
  let fecha = "";
  const lineasAll = txt.split(/\r?\n/);
  for (let i = 0; i < lineasAll.length; i++) {
    const ln = lineasAll[i];
    if (/RESOLUCI[OÓ]N|AUTORIZADO|FORMALIZADO/i.test(ln)) continue;
    if (/FECHA\s*(?:DE\s*)?(?:EMISI[OÓ]N|FACTURA|GENERACI[OÓ]N|VALIDACI[OÓ]N|VENTA|COMPRA|EXPEDICI[OÓ]N)?/i.test(ln)) {
      const f = extraerFechaDeLinea(ln + " " + (lineasAll[i + 1] || ""));
      if (f) { fecha = f; break; }
    }
  }
  if (!fecha) {
    for (let i = 0; i < lineasAll.length; i++) {
      if (/RESOLUCI[OÓ]N|AUTORIZADO|FORMALIZADO/i.test(lineasAll[i])) continue;
      const f = extraerFechaDeLinea(lineasAll[i]);
      if (f) { fecha = f; break; }
    }
  }

  // 3. Detectar valor total (COP) y descontar PROPINA / SERVICIO VOLUNTARIO si existe
  function parseMontoCop(rawStr) {
    let s = String(rawStr || "").replace(/[^\d.,]/g, "").trim();
    if (!s) return 0;
    if (/[.,]\d{2}$/.test(s) && s.length > 4) {
      s = s.slice(0, -3);
    }
    const digits = s.replace(/[.,]/g, "");
    const n = parseInt(digits, 10);
    return isNaN(n) ? 0 : n;
  }

  let totalBruto = 0;
  let propina = 0;
  const reTotalLbl = /\b(TOTAL\s*A\s*PAGAR|VALOR\s*TOTAL|TOTAL\s*NETO|GRAN\s*TOTAL|TOTAL\s*FACTURA|TOTAL\s*GENERAL|NETO\s*A\s*PAGAR|TOTAL|PAGADO)\b/i;
  const rePropinaLbl = /\b(PROPINA(?:\s*\/\s*DOMICILIO)?|SERVICIO\s*VOLUNTARIO)\b/i;
  const reMonto = /\$?\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?|\d{4,8}(?:[.,]\d{2})?)/g;

  for (let i = 0; i < lineasAll.length; i++) {
    const ln = lineasAll[i];
    if (rePropinaLbl.test(ln)) {
      const bloqueP = ln + " " + (lineasAll[i + 1] || "");
      let mp;
      reMonto.lastIndex = 0;
      while ((mp = reMonto.exec(bloqueP)) !== null) {
        const cp = parseMontoCop(mp[1]);
        if (cp >= 500 && cp <= 5000000) {
          propina = cp;
          break;
        }
      }
    }
    if (!reTotalLbl.test(ln) || /\bSUBTOTAL\b/i.test(ln) || rePropinaLbl.test(ln)) continue;
    const bloque = ln + " " + (lineasAll[i + 1] || "");
    let m;
    reMonto.lastIndex = 0;
    while ((m = reMonto.exec(bloque)) !== null) {
      const cand = parseMontoCop(m[1]);
      if (cand >= 1000 && cand <= 50000000 && cand > totalBruto) {
        totalBruto = cand;
      }
    }
  }

  if (!totalBruto) {
    let m;
    reMonto.lastIndex = 0;
    while ((m = reMonto.exec(txt)) !== null) {
      const cand = parseMontoCop(m[1]);
      if (cand >= 1000 && cand <= 20000000 && !(cand >= 2020 && cand <= 2035)) {
        if (cand > totalBruto) totalBruto = cand;
      }
    }
  }

  // Descontar propina para viáticos (solo valor total sin propina)
  let valor = totalBruto;
  if (propina > 0 && totalBruto > propina) {
    valor = totalBruto - propina;
  }

  return {
    concepto,
    fecha,
    valor,
    propina,
    totalBruto,
    textoMuestra: txt.replace(/\s+/g, " ").trim().slice(0, 180),
  };
}

async function extraerTextoSoporteViatico(buffer, mime, nombre) {
  const m = String(mime || "").toLowerCase();
  const n = String(nombre || "").toLowerCase();
  if (m.includes("pdf") || n.endsWith(".pdf")) {
    try {
      const pp = require("pdf-parse");
      if (typeof pp === "function") {
        const data = await pp(buffer);
        return data && data.text ? data.text : "";
      }
      if (pp && typeof pp.PDFParse === "function") {
        const parser = new pp.PDFParse({ data: buffer });
        try {
          const data = await parser.getText();
          return data && data.text ? data.text : "";
        } finally {
          if (typeof parser.destroy === "function") await parser.destroy().catch(() => {});
        }
      }
      return "";
    } catch (e) {
      console.error("Error leyendo PDF soporte viático:", e.message);
      return "";
    }
  }
  if (m.startsWith("image/") || /\.(png|jpe?g|webp|bmp)$/i.test(n)) {
    const ext = (path.extname(n) || ".png").replace(/[^.a-z0-9]/gi, "") || ".png";
    const tmpImg = path.join(os.tmpdir(), "vt-ocr-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + ext);
    const psScript = path.join(__dirname, "tools", "ocr_imagen.ps1");
    try {
      fs.writeFileSync(tmpImg, buffer);
      const out = await new Promise((resolve, reject) => {
        execFile(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psScript, "-ImagePath", tmpImg],
          { timeout: 45000, maxBuffer: 5 * 1024 * 1024, windowsHide: true },
          (err, stdout) => {
            if (err) return reject(err);
            try {
              const idx = stdout.indexOf("{");
              const parsed = JSON.parse(idx >= 0 ? stdout.slice(idx) : stdout);
              const linesTxt = Array.isArray(parsed.lines) ? parsed.lines.map((l) => l.text).join("\n") : (parsed.text || "");
              resolve(linesTxt);
            } catch (_) {
              resolve("");
            }
          }
        );
      });
      return out || "";
    } catch (_) {
      return "";
    } finally {
      try { fs.unlinkSync(tmpImg); } catch (_) {}
    }
  }
  return "";
}

app.get("/api/viaticos/soportes", requireLogin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT id, categoria, nombre_archivo, mime, tamano, creado_en FROM viaticos_soportes ORDER BY id ASC"
    );
    res.json({ ok: true, soportes: rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/viaticos/soportes", requireLogin, uploadViaticosSoporte.array("archivos", 30), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ ok: false, error: "No se recibieron archivos." });
    const catDefault = String((req.body && req.body.categoria) || "Factura").trim().slice(0, 40) || "Factura";
    const autoAnalizar = String((req.body && req.body.autoAnalizar) || "1") !== "0";
    const insertados = [];
    for (const f of files) {
      const nombre = nombreArchivoLimpio(f.originalname || "soporte");
      let analisis = null;
      let catFinal = catDefault;
      if (autoAnalizar) {
        const texto = await extraerTextoSoporteViatico(f.buffer, f.mimetype, nombre);
        analisis = analizarTextoFacturaViatico(texto, nombre, catDefault);
        if (analisis.concepto && analisis.concepto !== "Factura") {
          catFinal = analisis.concepto;
        }
      }
      const { rows } = await pool.query(
        `INSERT INTO viaticos_soportes (categoria, nombre_archivo, mime, tamano, datos)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, categoria, nombre_archivo, mime, tamano, creado_en`,
        [catFinal, nombre, f.mimetype || "application/octet-stream", f.size || f.buffer.length, f.buffer]
      );
      insertados.push(Object.assign({}, rows[0], { analisis }));
    }
    res.json({ ok: true, insertados });
  } catch (err) {
    console.error("Error subiendo soportes de viáticos:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/viaticos/soportes/:id/analizar", requireLogin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ ok: false, error: "ID inválido" });
    const { rows } = await pool.query(
      "SELECT id, categoria, nombre_archivo, mime, datos FROM viaticos_soportes WHERE id = $1",
      [id]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: "Soporte no encontrado" });
    const s = rows[0];
    const texto = await extraerTextoSoporteViatico(s.datos, s.mime, s.nombre_archivo);
    const analisis = analizarTextoFacturaViatico(texto, s.nombre_archivo, s.categoria);
    if (analisis.concepto && analisis.concepto !== s.categoria) {
      await pool.query("UPDATE viaticos_soportes SET categoria = $1 WHERE id = $2", [analisis.concepto, id]);
    }
    res.json({ ok: true, analisis });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/viaticos/soportes/:id", requireLogin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).send("ID inválido");
    const { rows } = await pool.query(
      "SELECT nombre_archivo, mime, datos FROM viaticos_soportes WHERE id = $1",
      [id]
    );
    if (!rows.length) return res.status(404).send("No encontrado");
    res.set({
      "Content-Type": rows[0].mime || "application/octet-stream",
      "Content-Disposition": `inline; filename="${rows[0].nombre_archivo.replace(/"/g, "")}"`,
      "Cache-Control": "private, max-age=300",
    });
    res.send(rows[0].datos);
  } catch (err) {
    res.status(500).send("Error leyendo soporte");
  }
});

app.patch("/api/viaticos/soportes/:id", requireLogin, express.json({ limit: "32kb" }), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const cat = String((req.body && req.body.categoria) || "Otro").trim().slice(0, 40) || "Otro";
    if (!id) return res.status(400).json({ ok: false, error: "ID inválido" });
    await pool.query("UPDATE viaticos_soportes SET categoria = $1 WHERE id = $2", [cat, id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/viaticos/soportes/:id", requireLogin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ ok: false, error: "ID inválido" });
    await pool.query("DELETE FROM viaticos_soportes WHERE id = $1", [id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/viaticos/soportes", requireLogin, async (req, res) => {
  try {
    await pool.query("DELETE FROM viaticos_soportes");
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/viaticos/paquete-zip", requireLogin, express.json({ limit: "15mb" }), async (req, res) => {
  const stamp = Date.now() + "-" + crypto.randomBytes(4).toString("hex");
  const baseDir = path.join(os.tmpdir(), "viaticos-pkg-" + stamp);
  const sopDir = path.join(baseDir, "Soportes_y_Facturas");
  const zipPath = path.join(os.tmpdir(), "viaticos-pkg-" + stamp + ".zip");

  try {
    fs.mkdirSync(sopDir, { recursive: true });
    const body = req.body || {};
    const generador = require("./viaticos-pdf");

    if (body.incluirAnticipo !== false && body.anticipo) {
      const pdfA = await generador.generarSolicitudPdf(body.anticipo);
      fs.writeFileSync(path.join(baseDir, "01_Solicitud_Anticipo_Viaticos.pdf"), pdfA.buffer);
    }
    if (body.incluirLegalizacion !== false && body.legalizacion) {
      const pdfL = await generador.generarLegalizacionPdf(body.legalizacion);
      fs.writeFileSync(path.join(baseDir, "02_Legalizacion_Gastos.pdf"), pdfL.buffer);
    }

    const { rows: soportes } = await pool.query(
      "SELECT id, categoria, nombre_archivo, datos FROM viaticos_soportes ORDER BY id ASC"
    );
    soportes.forEach((s, idx) => {
      const num = String(idx + 1).padStart(2, "0");
      const catClean = String(s.categoria || "Soporte").replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ_-]+/g, "_");
      const nomClean = String(s.nombre_archivo || "archivo").replace(/[<>:"/\\|?*]+/g, "_");
      const finalName = `${num}_${catClean}_${nomClean}`;
      fs.writeFileSync(path.join(sopDir, finalName), s.datos);
    });

    await new Promise((resolve, reject) => {
      const psCmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${baseDir.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`;
      execFile(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psCmd],
        { timeout: 60000, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) return reject(new Error((stderr || stdout || err.message || "Error creando ZIP").trim()));
          resolve();
        }
      );
    });

    const hoy = new Date();
    const fechaTxt =
      hoy.getFullYear() +
      "-" +
      String(hoy.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(hoy.getDate()).padStart(2, "0");
    const zipBuf = fs.readFileSync(zipPath);
    res.set({
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="Paquete_Viaticos_${fechaTxt}.zip"`,
      "Cache-Control": "no-store",
    });
    res.send(zipBuf);
  } catch (err) {
    console.error("Error generando paquete ZIP de viáticos:", err);
    res.status(500).json({ ok: false, error: "No se pudo generar el paquete ZIP: " + err.message });
  } finally {
    try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch (_) {}
    try { fs.unlinkSync(zipPath); } catch (_) {}
  }
});

// ---------------------------------------------------------------------------
// Manejo de errores de subida de archivos (multer y validaciones propias)
// ---------------------------------------------------------------------------

app.use((err, req, res, next) => {
  if (!err) return next();

  if (err.type === "entity.too.large") {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes("json")) || req.path.startsWith("/api/") || req.path.startsWith("/informe/")) {
      return res.status(413).json({ error: "El archivo o imagen supera el tamaño máximo permitido." });
    }
    flash(req, "error", "El contenido es demasiado grande para enviarlo. Sube el texto como archivo (.txt/.sql) en vez de pegarlo.");
    const vuelta = req.originalUrl.startsWith("/jaivana") ? "/jaivana" : "/notas";
    return res.redirect(vuelta);
  }

  const esErrorDeArchivo =
    err instanceof multer.MulterError ||
    (err.message && err.message.toLowerCase().includes("archivo"));

  if (!esErrorDeArchivo) return next(err);

  console.error("Error de subida de archivo:", err.message);

  let mensaje = err.message || "No fue posible procesar el archivo.";
  if (err.code === "LIMIT_FILE_SIZE") {
    mensaje = `El archivo pesa más de ${MAX_UPLOAD_MB} MB (límite actual). Puedes subirlo cambiando MAX_UPLOAD_MB en el archivo .env.`;
  }
  if (err.code === "LIMIT_FILE_COUNT") {
    mensaje = "Máximo 20 archivos por vez.";
  }
  if (err.code === "LIMIT_UNEXPECTED_FILE") {
    mensaje = "La página está desactualizada: recárgala con Ctrl+F5 e inténtalo de nuevo.";
  }

  flash(req, "error", mensaje);

  const volverA = req.originalUrl.startsWith("/jaivana") ? "/jaivana" : "/notas";
  res.redirect(volverA);
});

// ---------------------------------------------------------------------------
// Inicialización
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Rutas de Actualización Automática desde GitHub
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// APIs Globales: Buscador Universal (Ctrl+K), Centro de Alertas y Backup 1-clic
// ---------------------------------------------------------------------------

app.get("/api/buscar-global", requireLogin, async (req, res) => {
  const q = String(req.query.q || "").trim();
  const like = "%" + q + "%";
  try {
    const [empRes, notRes, jaiRes] = await Promise.all([
      pool.query(
        q
          ? "SELECT id, empresa, updated_at FROM companies WHERE empresa ILIKE $1 ORDER BY empresa ASC LIMIT 12"
          : "SELECT id, empresa, updated_at FROM companies ORDER BY updated_at DESC LIMIT 8",
        q ? [like] : []
      ),
      pool.query(
        q
          ? "SELECT id, categoria, titulo FROM notas WHERE eliminado_en IS NULL AND (titulo ILIKE $1 OR categoria ILIKE $1) ORDER BY updated_at DESC LIMIT 8"
          : "SELECT id, categoria, titulo FROM notas WHERE eliminado_en IS NULL ORDER BY updated_at DESC LIMIT 5",
        q ? [like] : []
      ),
      pool.query(
        q
          ? "SELECT id, categoria, titulo FROM jaivana_notas WHERE eliminado_en IS NULL AND (titulo ILIKE $1 OR categoria ILIKE $1) ORDER BY updated_at DESC LIMIT 8"
          : "SELECT id, categoria, titulo FROM jaivana_notas WHERE eliminado_en IS NULL ORDER BY updated_at DESC LIMIT 5",
        q ? [like] : []
      ),
    ]);
    res.json({
      ok: true,
      empresas: empRes.rows,
      notas: notRes.rows,
      jaivana: jaiRes.rows,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/alertas-resumen", requireLogin, async (req, res) => {
  try {
    const [empRes, guardHoy, guardProx] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE updated_at IS NOT NULL AND (CURRENT_DATE - updated_at::date) > 30)::int AS vencidas,
          COUNT(*) FILTER (WHERE updated_at IS NOT NULL AND (CURRENT_DATE - updated_at::date) >= 25 AND (CURRENT_DATE - updated_at::date) <= 30)::int AS por_vencer,
          COUNT(*)::int AS total
        FROM companies
      `),
      pool.query(`
        SELECT usuario, celular, TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS inicio, TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fin
        FROM turnos_disponibilidad
        WHERE activo = TRUE AND CURRENT_DATE BETWEEN fecha_inicio AND fecha_fin
        ORDER BY fecha_inicio ASC LIMIT 1
      `).catch(() => ({ rows: [] })),
      pool.query(`
        SELECT usuario, celular, TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS inicio, TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fin
        FROM turnos_disponibilidad
        WHERE activo = TRUE AND fecha_inicio > CURRENT_DATE
        ORDER BY fecha_inicio ASC LIMIT 1
      `).catch(() => ({ rows: [] })),
    ]);
    const st = empRes.rows[0] || { vencidas: 0, por_vencer: 0, total: 0 };
    res.json({
      ok: true,
      vencidas: st.vencidas || 0,
      porVencer: st.por_vencer || 0,
      totalEmpresas: st.total || 0,
      guardiaHoy: guardHoy.rows[0] || null,
      guardiaProxima: guardProx.rows[0] || null,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/sistema/backup-bd", requireLogin, async (req, res) => {
  const candidates = [
    "C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe",
    "C:\\Program Files\\PostgreSQL\\17\\bin\\pg_dump.exe",
    "C:\\Program Files\\PostgreSQL\\16\\bin\\pg_dump.exe",
    "C:\\Program Files\\PostgreSQL\\15\\bin\\pg_dump.exe",
    "C:\\Program Files\\PostgreSQL\\14\\bin\\pg_dump.exe",
    "pg_dump",
  ];
  const pgDumpBin = candidates.find((p) => p === "pg_dump" || fs.existsSync(p));
  const now = new Date();
  const stamp =
    now.getFullYear() +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(now.getDate()).padStart(2, "0") +
    "_" +
    String(now.getHours()).padStart(2, "0") +
    String(now.getMinutes()).padStart(2, "0");
  const backupDir = path.join(__dirname, "backups");
  try { fs.mkdirSync(backupDir, { recursive: true }); } catch (_) {}
  const fileName = `boveda_jira_${stamp}.sql`;
  const outPath = path.join(backupDir, fileName);

  const env = Object.assign({}, process.env, {
    PGPASSWORD: process.env.PGPASSWORD || "1593",
  });
  execFile(
    pgDumpBin,
    [
      "-h", process.env.PGHOST || "127.0.0.1",
      "-p", String(process.env.PGPORT || 5432),
      "-U", process.env.PGUSER || "postgres",
      "-F", "p",
      "--encoding=UTF8",
      "--no-owner",
      "--no-privileges",
      "--clean",
      "--if-exists",
      "-f", outPath,
      process.env.PGDATABASE || "boveda_jira",
    ],
    { env, timeout: 120000, windowsHide: true },
    (err, stdout, stderr) => {
      if (err) {
        return res.status(500).json({ ok: false, error: "Error ejecutando pg_dump: " + (stderr || err.message) });
      }
      res.setHeader("Content-Type", "application/sql; charset=utf-8");
      res.download(outPath, fileName);
    }
  );
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true, version: getAppVersion(), commit: getGitCommit(), timestamp: Date.now() });
});

app.get("/api/sistema/verificar-actualizacion", requireLogin, (req, res) => {
  const { exec } = require("child_process");
  const path = require("path");
  const fs = require("fs");

  let gitDir = path.resolve(__dirname);
  if (fs.existsSync(path.resolve(__dirname, "..", ".git"))) {
    gitDir = path.resolve(__dirname, "..");
  } else if (!fs.existsSync(path.resolve(gitDir, ".git"))) {
    let cur = gitDir;
    for (let i = 0; i < 3; i++) {
      cur = path.dirname(cur);
      if (fs.existsSync(path.join(cur, ".git"))) {
        gitDir = cur;
        break;
      }
    }
  }

  exec("git fetch origin main", { cwd: gitDir, timeout: 25000 }, (errFetch) => {
    if (errFetch) {
      console.warn("Aviso al consultar GitHub:", errFetch.message);
      return res.json({
        ok: false,
        error: "No se pudo conectar con GitHub. Verifica que tengas conexión a internet o acceso al repositorio."
      });
    }

    exec("git rev-list HEAD..origin/main --count", { cwd: gitDir, timeout: 8000 }, (errCount, countOut) => {
      if (errCount) {
        return res.json({
          ok: false,
          error: "Error al comparar versiones con GitHub: " + errCount.message
        });
      }

      const count = parseInt((countOut || "").trim(), 10) || 0;
      const curVer = getAppVersion();
      const curCommit = getGitCommit();
      if (count === 0) {
        return res.json({
          ok: true,
          hayCambios: false,
          numCambios: 0,
          branch: "main",
          mensaje: "El sistema ya está actualizado con la última versión de GitHub (v" + curVer + (curCommit ? " · " + curCommit : "") + ").",
          version: curVer,
          commit: curCommit
        });
      }

      exec('git log -n 12 --pretty=format:"%s (%cr)" HEAD..origin/main', { cwd: gitDir, timeout: 8000 }, (errLog, logOut) => {
        const commits = (logOut || "")
          .split("\n")
          .map(l => l.trim())
          .filter(Boolean);

        return res.json({
          ok: true,
          hayCambios: true,
          numCambios: count,
          branch: "main",
          commits: commits,
          version: curVer,
          commit: curCommit
        });
      });
    });
  });
});

app.post("/api/sistema/ejecutar-actualizacion", requireLogin, (req, res) => {
  const { spawn } = require("child_process");
  const path = require("path");
  const fs = require("fs");

  let batPath = path.join(__dirname, "actualizar_y_reiniciar.bat");
  if (!fs.existsSync(batPath)) {
    batPath = path.join(__dirname, "..", "actualizar_y_reiniciar.bat");
  }

  if (!fs.existsSync(batPath)) {
    return res.status(500).json({
      ok: false,
      error: "No se encontró el script de actualización actualizar_y_reiniciar.bat."
    });
  }

  res.json({
    ok: true,
    mensaje: "Actualización iniciada en segundo plano. Descargando cambios de GitHub y reiniciando servidor..."
  });

  try {
    const batDir = path.dirname(batPath);
    const vbsRunner = path.join(batDir, "ejecutar_segundo_plano.vbs");

    // Ejecución 100% invisible en segundo plano usando wscript.exe (proceso GUI que jamás abre ventana de consola)
    let child;
    if (fs.existsSync(vbsRunner)) {
      child = spawn("wscript.exe", ["//B", "//Nologo", vbsRunner, batPath, "--oculto"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        cwd: batDir
      });
    } else {
      child = spawn(process.env.COMSPEC || "cmd.exe", ["/c", `"${batPath}"`, "--oculto"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        cwd: batDir
      });
    }
    child.unref();

    setTimeout(() => {
      console.log("Reiniciando servidor Node.js por actualización desde GitHub (en segundo plano)...");
      process.exit(0);
    }, 1500);
  } catch (err) {
    console.error("Error al disparar actualizador:", err);
  }
});

async function startServerWithRetry(maxAttempts = 30, delayMs = 2000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await initDb();
      const servidor = app.listen(PORT, "0.0.0.0", () => {
        console.log(
          `Bóveda de claves corriendo en http://localhost:${PORT}` +
            ` (archivos de hasta ${MAX_UPLOAD_MB} MB)`
        );
      });

      // Sin tiempo máximo para recibir/enviar archivos grandes (por defecto Node
      // corta cualquier petición que tarde más de 5 minutos).
      servidor.requestTimeout = 0;
      servidor.timeout = 0;
      return;
    } catch (err) {
      console.error(
        `[Intento ${attempt}/${maxAttempts}] PostgreSQL aún no responde:`,
        err.message
      );
      if (attempt === maxAttempts) {
        console.error("No se pudo conectar/inicializar PostgreSQL tras varios intentos.");
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

startServerWithRetry();

