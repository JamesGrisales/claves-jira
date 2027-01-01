// Calendario de fechas especiales y reuniones, con alerta a la hora del evento.
// Se conecta desde server.js con:
//   require("./calendario-routes")(app, { pool, requireLogin });
//
// Las fechas se guardan como hora "de pared" (sin zona horaria) en la zona
// configurada en .env con TZ_APP (por defecto America/Bogota).

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { sincronizarReunionesOutlook } = require("./sincronizar-outlook");

const TZ = process.env.TZ_APP || "America/Bogota";

module.exports = function (app, { pool, requireLogin }) {
  const json = express.json({ limit: "64kb" });

  pool
    .query(
      `CREATE TABLE IF NOT EXISTS turnos_disponibilidad (
         id SERIAL PRIMARY KEY,
         usuario TEXT NOT NULL DEFAULT 'James Grisales',
         fecha_inicio DATE NOT NULL,
         fecha_fin DATE NOT NULL,
         activo BOOLEAN NOT NULL DEFAULT TRUE,
         notas TEXT DEFAULT '',
         creado_en TIMESTAMPTZ DEFAULT NOW(),
         UNIQUE(usuario, fecha_inicio, fecha_fin)
       )`
    )
    .then(() => pool.query(`
      ALTER TABLE turnos_disponibilidad ADD COLUMN IF NOT EXISTS cedula TEXT DEFAULT '';
      ALTER TABLE turnos_disponibilidad ADD COLUMN IF NOT EXISTS celular TEXT DEFAULT '';
      ALTER TABLE turnos_disponibilidad ADD COLUMN IF NOT EXISTS mes TEXT DEFAULT 'OCTUBRE';
    `))
    .catch((e) => console.error("Error creando tabla turnos_disponibilidad:", e.message));


  // Crea la tabla si no existe (no hace falta tocar db.js)
  pool
    .query(
      `CREATE TABLE IF NOT EXISTS calendario_eventos (
         id          SERIAL PRIMARY KEY,
         titulo      TEXT NOT NULL,
         descripcion TEXT NOT NULL DEFAULT '',
         tipo        TEXT NOT NULL DEFAULT 'reunion',
         fecha_hora  TIMESTAMP NOT NULL,
         todo_el_dia BOOLEAN NOT NULL DEFAULT FALSE,
         avisar_min  INTEGER NOT NULL DEFAULT 0,
         avisado_en  TIMESTAMPTZ,
         creado_en   TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`
    )
    .then(() => pool.query("ALTER TABLE calendario_eventos ADD COLUMN IF NOT EXISTS serie_id TEXT"))
    .then(() => pool.query("ALTER TABLE calendario_eventos ADD COLUMN IF NOT EXISTS outlook_id TEXT"))
    .then(() => pool.query("ALTER TABLE calendario_eventos ADD COLUMN IF NOT EXISTS organizador TEXT"))
    .then(() =>
      pool.query(
        `CREATE TABLE IF NOT EXISTS calendario_rutinas (
           id                 SERIAL PRIMARY KEY,
           titulo             TEXT NOT NULL,
           hora               TEXT NOT NULL,
           dias               INTEGER[] NOT NULL DEFAULT '{1,2,3,4,5}',
           avisar_min         INTEGER NOT NULL DEFAULT 0,
           activo             BOOLEAN NOT NULL DEFAULT TRUE,
           ultimo_aviso_fecha TEXT,
           pospuesto_hasta    TIMESTAMP,
           creado_en          TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`
      )
    )
    .then(() => pool.query("CREATE UNIQUE INDEX IF NOT EXISTS calendario_outlook_idx ON calendario_eventos (outlook_id) WHERE outlook_id IS NOT NULL"))
    .then(() =>
      pool.query(
        "CREATE INDEX IF NOT EXISTS calendario_fecha_idx ON calendario_eventos (fecha_hora)"
      )
    )
    .catch((e) => console.error("No se pudo crear la tabla del calendario:", e.message));

  const TIPOS = new Set(["reunion", "especial", "recordatorio"]);

  function leerEvento(body) {
    const titulo = String(body.titulo || "").trim().slice(0, 200);
    const descripcion = String(body.descripcion || "").trim().slice(0, 2000);
    const tipo = TIPOS.has(body.tipo) ? body.tipo : "reunion";
    const todoElDia = body.todo_el_dia === true || body.todo_el_dia === "1" || body.todo_el_dia === "on";
    const fecha = String(body.fecha || "").trim(); // YYYY-MM-DD
    let hora = String(body.hora || "").trim(); // HH:MM
    let avisar = parseInt(body.avisar_min, 10);

    if (!Number.isFinite(avisar) || avisar < 0 || avisar > 10080) avisar = 0;

    if (!titulo) return { error: "El título es obligatorio." };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { error: "Elige una fecha válida." };

    if (todoElDia) {
      hora = "09:00"; // los eventos de todo el día avisan a las 9:00 a. m.
    } else if (!/^\d{2}:\d{2}$/.test(hora)) {
      return { error: "Elige una hora válida." };
    }

    return {
      valor: { titulo, descripcion, tipo, todoElDia, fecha, hora, fechaHora: `${fecha} ${hora}:00`, avisar },
    };
  }

  // Fechas de una serie repetida (solo matemática de calendario, sin zonas horarias)
  const MAX_SERIE = 400;

  function fechasSerie(fecha, hasta, modo, dias) {
    const [y, m, d] = fecha.split("-").map(Number);
    const [y2, m2, d2] = hasta.split("-").map(Number);
    const ini = Date.UTC(y, m - 1, d);
    const fin = Date.UTC(y2, m2 - 1, d2);
    const diaInicio = new Date(ini).getUTCDay();
    const elegidos = dias.length ? dias : [diaInicio];
    const out = [];

    for (let t = ini; t <= fin; t += 86400000) {
      const dt = new Date(t);
      const dow = dt.getUTCDay(); // 0 = domingo
      let ok = false;

      if (modo === "semanal") ok = elegidos.includes(dow);
      else if (modo === "diario") ok = true;
      else if (modo === "laborales") ok = dow >= 1 && dow <= 5;
      else if (modo === "mensual") ok = dt.getUTCDate() === d;

      if (ok) out.push(dt.toISOString().slice(0, 10));
      if (out.length > MAX_SERIE) break;
    }
    return out;
  }

  // Página del calendario
  app.get("/calendario", requireLogin, (req, res) => {
    res.render("calendario", { title: "Calendario" });
  });

  // Eventos de un rango (el calendario pide mes por mes)
  // Sincronizar reuniones asignadas desde Outlook Desktop
  app.post("/calendario/api/sincronizar-outlook", requireLogin, async (req, res) => {
    try {
      const resultado = await sincronizarReunionesOutlook(pool);
      res.json(resultado);
    } catch (err) {
      console.error("Error en sincronización Outlook:", err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  });


  // Consultar estado de turno de disponibilidad actual y turnos del año
  app.get("/api/disponibilidad/estado", requireLogin, async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT id, usuario, cedula, celular, mes,
               to_char(fecha_inicio, 'YYYY-MM-DD') as inicio,
               to_char(fecha_fin, 'YYYY-MM-DD') as fin,
               notas
        FROM turnos_disponibilidad
        WHERE activo = TRUE
          AND (CURRENT_DATE >= fecha_inicio AND CURRENT_DATE <= fecha_fin)
          AND (usuario ILIKE '%James%' OR usuario ILIKE '%Grisales%')
        ORDER BY fecha_inicio DESC
        LIMIT 1
      `);

      const { rows: todos } = await pool.query(`
        SELECT id, usuario, cedula, celular, mes,
               to_char(fecha_inicio, 'YYYY-MM-DD') as inicio,
               to_char(fecha_fin, 'YYYY-MM-DD') as fin,
               notas
        FROM turnos_disponibilidad
        WHERE activo = TRUE
        ORDER BY 
           CASE 
             WHEN CURRENT_DATE BETWEEN fecha_inicio AND fecha_fin THEN 0
             WHEN fecha_inicio >= CURRENT_DATE THEN 1
             ELSE 2
           END,
           fecha_inicio ASC
      `);

      res.json({
        ok: true,
        enDisponibilidad: rows.length > 0,
        turno: rows.length > 0 ? rows[0] : null,
        turnos: todos
      });
    } catch (err) {
      console.error("Error consultando disponibilidad:", err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  });


  const MESES_ES_MAP = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];

  function calcularMesNombre(fechaStr, fallback) {
    if (typeof fechaStr === 'string' && /^\d{4}-\d{2}-\d{2}/.test(fechaStr)) {
      const partes = fechaStr.split('-');
      const m = parseInt(partes[1], 10);
      if (m >= 1 && m <= 12) return MESES_ES_MAP[m - 1];
    }
    return fallback || 'NOVIEMBRE';
  }

  app.all("/api/disponibilidad/guardar-rol", requireLogin, json, async (req, res) => {
    try {
      const payload = req.body || req.query || {};
      let rol = payload.rol;
      if (!rol && (payload.usuario || payload.inicio)) {
        rol = [payload];
      }
      if (Array.isArray(rol)) {
        for (const t of rol) {
          if (!t.inicio || !t.fin || !t.usuario) continue;
          const mesFinal = (t.mes && t.mes !== 'OCTUBRE') ? t.mes : calcularMesNombre(t.inicio, t.mes || 'NOVIEMBRE');
          await pool.query(`
            INSERT INTO turnos_disponibilidad (cedula, celular, usuario, fecha_inicio, fecha_fin, mes, activo, notas)
            VALUES ($1, $2, $3, $4::date, $5::date, $6, TRUE, $7)
            ON CONFLICT (usuario, fecha_inicio, fecha_fin) 
            DO UPDATE SET 
              cedula = COALESCE(NULLIF(EXCLUDED.cedula, ''), turnos_disponibilidad.cedula),
              celular = COALESCE(NULLIF(EXCLUDED.celular, ''), turnos_disponibilidad.celular),
              activo = TRUE, 
              mes = EXCLUDED.mes,
              notas = EXCLUDED.notas
          `, [t.cedula || '', t.celular || '', t.usuario, t.inicio, t.fin, mesFinal, t.notas || 'Rol Oficial']);
        }
      }
      res.json({ ok: true, mensaje: "Turno guardado exitosamente." });
    } catch (err) {
      console.error("Error guardando rol disponibilidad:", err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  
  // Eliminar un turno de disponibilidad individual por ID (soporta POST, DELETE y GET)
  app.all(["/api/disponibilidad/:id/eliminar", "/api/disponibilidad/:id/delete"], requireLogin, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!id || isNaN(id)) return res.status(400).json({ ok: false, error: "ID inválido." });
      await pool.query("DELETE FROM turnos_disponibilidad WHERE id = $1", [id]);
      res.json({ ok: true, mensaje: "Turno eliminado correctamente." });
    } catch (err) {
      console.error("Error eliminando turno de disponibilidad:", err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/disponibilidad/:id", requireLogin, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!id || isNaN(id)) return res.status(400).json({ ok: false, error: "ID inválido." });
      await pool.query("DELETE FROM turnos_disponibilidad WHERE id = $1", [id]);
      res.json({ ok: true, mensaje: "Turno eliminado correctamente." });
    } catch (err) {
      console.error("Error eliminando turno de disponibilidad:", err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/disponibilidad/analizar-imagen", requireLogin, express.json({ limit: "15mb" }), async (req, res) => {
    const body = req.body || {};
    const imgData = String(body.imagenBase64 || "");
    const anioBase = parseInt(body.anio, 10) || new Date().getFullYear();

    const m = /^data:image\/(png|jpe?g|webp|bmp|gif);base64,(.+)$/i.exec(imgData.trim());
    if (!m) {
      return res.status(400).json({ ok: false, error: "Imagen inválida. Sube o pega una captura PNG/JPG." });
    }
    const ext = m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
    const tmpPath = path.join(os.tmpdir(), "disp-ocr-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + "." + ext);
    const psScript = path.join(__dirname, "tools", "ocr_imagen.ps1");

    try {
      fs.writeFileSync(tmpPath, Buffer.from(m[2], "base64"));

      const ocrJson = await new Promise((resolve, reject) => {
        execFile(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psScript, "-ImagePath", tmpPath],
          { timeout: 45000, maxBuffer: 5 * 1024 * 1024, windowsHide: true },
          (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || stdout || err.message || "Error OCR").trim()));
            try {
              const idx = stdout.indexOf("{");
              resolve(JSON.parse(idx >= 0 ? stdout.slice(idx) : stdout));
            } catch (e) {
              reject(new Error("Respuesta OCR inválida: " + stdout.slice(0, 200)));
            }
          }
        );
      });

      // Buscar cédulas ya registradas en BD para autocompletarlas por celular o nombre
      const { rows: conocidos } = await pool.query(
        "SELECT DISTINCT ON (COALESCE(NULLIF(celular,''), usuario)) usuario, cedula, celular FROM turnos_disponibilidad WHERE COALESCE(cedula,'') <> '' ORDER BY COALESCE(NULLIF(celular,''), usuario), id DESC"
      );

      const MES_ABR = {
        ENE: 1, FEB: 2, MAR: 3, ABR: 4, MAY: 5, JUN: 6,
        JUL: 7, AGO: 8, SEP: 9, SET: 9, OCT: 10, NOV: 11, DIC: 12
      };
      function mesNumero(tok) {
        if (!tok) return 0;
        const k = tok.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().slice(0, 3);
        return MES_ABR[k] || 0;
      }
      function pad2(n) { return n < 10 ? "0" + n : String(n); }
      function fmtYmd(y, mNum, d) { return y + "-" + pad2(mNum) + "-" + pad2(d); }
      function addDaysYmd(ymdStr, delta) {
        const p = ymdStr.split("-").map(Number);
        const dt = new Date(Date.UTC(p[0], p[1] - 1, p[2] + delta));
        return fmtYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
      }
      function toTitleCase(str) {
        return str.toLowerCase().replace(/(^|\s)([a-záéíóúñ])/g, (_, sp, ch) => sp + ch.toUpperCase());
      }
      function normTxt(s) {
        return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
      }

      const lines = Array.isArray(ocrJson.lines) ? ocrJson.lines : [];

      // Detectar mes general en columna MES (celda combinada)
      let mesDefaultNum = 0;
      let colValorX = 999999;
      let colMesX = 999999;
      for (const l of lines) {
        const up = (l.text || "").toUpperCase().trim();
        if (up === "VALOR" || up.startsWith("VALOR ")) colValorX = Math.min(colValorX, l.x - 90);
        if (up === "MES") colMesX = Math.min(colMesX, l.x - 80);
        if (/^(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SEPTIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)$/.test(up)) {
          mesDefaultNum = mesNumero(up);
        }
      }

      // Agrupar líneas OCR en filas horizontales por coordenada Y
      const sorted = lines.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
      const rowGroups = [];
      for (const l of sorted) {
        const txt = (l.text || "").trim();
        if (!txt) continue;
        // Ignorar celda suelta del mes combinado (si está en columna MES y no tiene otros datos)
        if (l.x >= colMesX && /^(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SEPTIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)$/i.test(txt)) {
          continue;
        }
        let g = rowGroups.find((rg) => Math.abs(rg.y - l.y) <= Math.max(14, (rg.h || 18) * 0.75));
        if (!g) {
          g = { y: l.y, h: l.h || 18, items: [] };
          rowGroups.push(g);
        }
        g.items.push(l);
      }

      const turnos = [];
      let prevFin = null;

      for (const rg of rowGroups) {
        rg.items.sort((a, b) => a.x - b.x);
        const filteredItems = rg.items.filter((it) => it.x < colValorX);
        const rowText = filteredItems.map((it) => it.text).join(" ").replace(/\s+/g, " ").trim();
        if (!rowText) continue;
        if (/^(CELULAR|TECNICO|TÉCNICO|FECHA|CEDULA|CÉDULA|VALOR|MES)\b/i.test(rowText) && /TECNICO|FECHA|CELULAR/i.test(rowText)) {
          continue;
        }

        // 1. Extraer celular (10 dígitos que empieza por 3)
        let celular = "";
        let cedula = "";
        let work = rowText;
        const mCel = work.match(/\b(3\d{9})\b/);
        if (mCel) {
          celular = mCel[1];
          work = work.replace(mCel[0], " ");
        }
        const mCed = work.match(/\b([1-9]\d{6,9})\b/);
        if (mCed && mCed[1] !== "115000") {
          cedula = mCed[1];
          work = work.replace(mCed[0], " ");
        }

        // 2. Extraer rango de fechas
        let inicio = "";
        let fin = "";
        let mesFinalNum = mesDefaultNum || (new Date().getMonth() + 1);
        let textoFecha = "";

        // Caso A: DD/MM/YYYY - DD/MM/YYYY
        const mNum = work.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})\s*(?:AL|A|-|–|→)\s*(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/i);
        // Caso B: 30 NOV AL 6 DIC (dos meses explícitos)
        const mDosMes = work.match(/(\d{1,2})\s*(?:DE\s+)?(ENE|FEB|MAR|ABR|MAY|JUN|JUL|AGO|SEP|SET|OCT|NOV|DIC)[A-ZÁÉÍÓÚÑ]*\s*(?:AL|A|-|–)\s*(\d{1,2})\s*(?:DE\s+)?(ENE|FEB|MAR|ABR|MAY|JUN|JUL|AGO|SEP|SET|OCT|NOV|DIC)[A-ZÁÉÍÓÚÑ]*/i);
        // Caso C: 30 AL 6 DE DIC | 7 AL13 DE DIC | 14 20 DE DIC | 28 AL 3 DE ENERO
        const mUnMes = work.match(/(?:DEL?\s+)?(\d{1,2})\s*(?:AL\s*|A\s+|-|–|\s+)\s*(\d{1,2})\s*(?:DE\s+)?(ENE|FEB|MAR|ABR|MAY|JUN|JUL|AGO|SEP|SET|OCT|NOV|DIC)[A-ZÁÉÍÓÚÑ]*/i);
        // Caso D: AL27 DE DIC (día inicial tapado por cursor -> inferir desde turno anterior + 1 día o fin - 6 días)
        const mSoloFin = work.match(/(?:AL|A)\s*(\d{1,2})\s*(?:DE\s+)?(ENE|FEB|MAR|ABR|MAY|JUN|JUL|AGO|SEP|SET|OCT|NOV|DIC)[A-ZÁÉÍÓÚÑ]*/i);

        if (mNum) {
          textoFecha = mNum[0];
          const y1 = mNum[3].length === 2 ? 2000 + parseInt(mNum[3], 10) : parseInt(mNum[3], 10);
          const y2 = mNum[6].length === 2 ? 2000 + parseInt(mNum[6], 10) : parseInt(mNum[6], 10);
          inicio = fmtYmd(y1, parseInt(mNum[2], 10), parseInt(mNum[1], 10));
          fin = fmtYmd(y2, parseInt(mNum[5], 10), parseInt(mNum[4], 10));
          mesFinalNum = parseInt(mNum[5], 10);
          work = work.replace(mNum[0], " ");
        } else if (mDosMes) {
          textoFecha = mDosMes[0];
          const d1 = parseInt(mDosMes[1], 10), m1 = mesNumero(mDosMes[2]);
          const d2 = parseInt(mDosMes[3], 10), m2 = mesNumero(mDosMes[4]);
          const y1 = anioBase;
          const y2 = m2 < m1 ? anioBase + 1 : anioBase;
          inicio = fmtYmd(y1, m1, d1);
          fin = fmtYmd(y2, m2, d2);
          mesFinalNum = m2;
          work = work.replace(mDosMes[0], " ");
        } else if (mUnMes) {
          textoFecha = mUnMes[0];
          const d1 = parseInt(mUnMes[1], 10);
          const d2 = parseInt(mUnMes[2], 10);
          const m2 = mesNumero(mUnMes[3]);
          let y1 = anioBase, m1 = m2, y2 = anioBase;
          if (d1 > d2) {
            if (m2 === 1) {
              // Ej: 28 AL 3 DE ENERO dentro de tabla de Diciembre
              m1 = 12;
              y1 = anioBase;
              y2 = anioBase + 1;
            } else {
              // Ej: 30 AL 6 DE DIC -> 30 Nov al 6 Dic
              m1 = m2 - 1;
            }
          }
          inicio = fmtYmd(y1, m1, d1);
          fin = fmtYmd(y2, m2, d2);
          mesFinalNum = mesDefaultNum && m2 === 1 && d1 > d2 ? mesDefaultNum : m2;
          work = work.replace(mUnMes[0], " ");
        } else if (mSoloFin) {
          textoFecha = mSoloFin[0];
          const d2 = parseInt(mSoloFin[1], 10);
          const m2 = mesNumero(mSoloFin[2]);
          fin = fmtYmd(anioBase, m2, d2);
          inicio = prevFin ? addDaysYmd(prevFin, 1) : addDaysYmd(fin, -6);
          mesFinalNum = m2;
          work = work.replace(mSoloFin[0], " ");
        }

        // 3. Limpiar nombre del técnico
        let usuario = work
          .replace(/\$[\s\d.,]+/g, " ")
          .replace(/\b\d{1,3}(?:\.\d{3})+\b/g, " ")
          .replace(/\b(?:ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SEPTIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)\b/gi, " ")
          .replace(/\s+/g, " ")
          .trim();

        if (!usuario && !inicio) continue;
        if (!inicio && !celular) continue;

        usuario = toTitleCase(usuario);

        // Autocompletar cédula desde registros existentes en BD si coincide celular o nombre
        if (!cedula) {
          const normU = normTxt(usuario);
          const matchDb = conocidos.find((c) => {
            if (celular && c.celular && c.celular.replace(/\D/g, "") === celular) return true;
            const normC = normTxt(c.usuario);
            return normU && normC && (normU === normC || normU.includes(normC) || normC.includes(normU));
          });
          if (matchDb) cedula = matchDb.cedula || "";
        }

        if (fin) prevFin = fin;

        turnos.push({
          cedula,
          celular,
          usuario,
          inicio,
          fin,
          mes: MESES_ES_MAP[(mesFinalNum - 1 + 12) % 12] || calcularMesNombre(fin || inicio, "DICIEMBRE"),
          textoFecha
        });
      }

      return res.json({
        ok: true,
        turnos,
        mesDetectado: mesDefaultNum ? MESES_ES_MAP[mesDefaultNum - 1] : "",
        textoCrudo: ocrJson.text || ""
      });
    } catch (err) {
      console.error("Error OCR disponibilidad:", err.message);
      return res.status(500).json({ ok: false, error: "No se pudo leer la imagen: " + err.message });
    } finally {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
  });

  // Limpiar turnos sin datos oficiales (antiguos o sin cédula/celular)
  app.all("/api/disponibilidad/limpiar-antiguos", requireLogin, async (req, res) => {
    try {
      const result = await pool.query("DELETE FROM turnos_disponibilidad WHERE cedula IS NULL AND celular IS NULL");
      res.json({ ok: true, eliminados: result.rowCount, mensaje: "Se limpiaron " + result.rowCount + " registros antiguos sin datos de contacto." });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/disponibilidad/guardar", requireLogin, json, async (req, res) => {
    try {
      const { inicio, fin, notas, usuario } = req.body || {};
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inicio) || !/^\d{4}-\d{2}-\d{2}$/.test(fin)) {
        return res.status(400).json({ ok: false, error: "Fechas inválidas." });
      }
      await pool.query(`
        INSERT INTO turnos_disponibilidad (usuario, fecha_inicio, fecha_fin, notas)
        VALUES ($1, $2::date, $3::date, $4)
        ON CONFLICT (usuario, fecha_inicio, fecha_fin) DO UPDATE SET activo = TRUE, notas = EXCLUDED.notas
      `, [usuario || "James Grisales", inicio, fin, notas || "Turno asignado de soporte"]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get("/calendario/api/eventos", requireLogin, async (req, res) => {
    try {
      const desde = String(req.query.desde || "");
      const hasta = String(req.query.hasta || "");

      if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
        return res.status(400).json({ error: "Rango inválido." });
      }

      const { rows } = await pool.query(
        `SELECT id, titulo, descripcion, tipo, todo_el_dia, avisar_min, serie_id,
                to_char(fecha_hora, 'YYYY-MM-DD') AS fecha,
                to_char(fecha_hora, 'HH24:MI')    AS hora
         FROM calendario_eventos
         WHERE fecha_hora >= $1::date AND fecha_hora < ($2::date + 1)
         ORDER BY fecha_hora ASC`,
        [desde, hasta]
      );

      res.set("Cache-Control", "no-store");
      res.json({ eventos: rows });
    } catch (error) {
      console.error("Error leyendo eventos:", error.message);
      res.status(500).json({ error: "No se pudieron leer los eventos." });
    }
  });

  // Próximos eventos (panel lateral de la página)
  app.get("/calendario/api/proximos", requireLogin, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, titulo, tipo, todo_el_dia,
                to_char(fecha_hora, 'YYYY-MM-DD') AS fecha,
                to_char(fecha_hora, 'HH24:MI')    AS hora
         FROM calendario_eventos
         WHERE fecha_hora >= date_trunc('day', NOW() AT TIME ZONE $1)
         ORDER BY fecha_hora ASC
         LIMIT 8`,
        [TZ]
      );
      res.set("Cache-Control", "no-store");
      res.json({ eventos: rows });
    } catch (error) {
      console.error("Error leyendo próximos eventos:", error.message);
      res.status(500).json({ error: "No se pudieron leer los eventos." });
    }
  });

  // Recordatorios que ya les llegó la hora de avisar (los consulta la alerta global)
  app.get("/calendario/api/pendientes", requireLogin, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, titulo, descripcion, tipo, todo_el_dia, avisar_min,
                to_char(fecha_hora, 'YYYY-MM-DD') AS fecha,
                to_char(fecha_hora, 'HH24:MI')    AS hora,
                CEIL(EXTRACT(EPOCH FROM (fecha_hora - (NOW() AT TIME ZONE $1))) / 60)::int AS faltan_min
         FROM calendario_eventos
         WHERE avisado_en IS NULL
           AND (fecha_hora - (avisar_min || ' minutes')::interval) <= (NOW() AT TIME ZONE $1)
           AND fecha_hora > (NOW() AT TIME ZONE $1) - interval '1 day'
         ORDER BY fecha_hora ASC
         LIMIT 10`,
        [TZ]
      );
      const rutinas = await consultarRutinasPendientes();
      res.set("Cache-Control", "no-store");
      res.json({ eventos: [...rows, ...rutinas] });
    } catch (error) {
      res.status(500).json({ eventos: [] });
    }
  });

  async function consultarRutinasPendientes() {
    try {
      const { rows } = await pool.query(
        `WITH ahora AS (
           SELECT (NOW() AT TIME ZONE $1) AS ts,
                  to_char(NOW() AT TIME ZONE $1, 'YYYY-MM-DD') AS hoy,
                  EXTRACT(DOW FROM NOW() AT TIME ZONE $1)::int AS dow
         ),
         cand AS (
           SELECT r.id, r.titulo, r.hora, r.avisar_min, a.hoy, a.ts,
                  COALESCE(
                    CASE WHEN r.pospuesto_hasta IS NOT NULL AND to_char(r.pospuesto_hasta, 'YYYY-MM-DD') = a.hoy
                         THEN r.pospuesto_hasta ELSE NULL END,
                    (a.hoy || ' ' || r.hora || ':00')::timestamp
                  ) AS objetivo,
                  CASE WHEN r.pospuesto_hasta IS NOT NULL AND to_char(r.pospuesto_hasta, 'YYYY-MM-DD') = a.hoy
                       THEN 0 ELSE r.avisar_min END AS eff_avisar
           FROM calendario_rutinas r, ahora a
           WHERE r.activo = TRUE
             AND a.dow = ANY(r.dias)
             AND (r.ultimo_aviso_fecha IS NULL OR r.ultimo_aviso_fecha <> a.hoy)
         )
         SELECT ('rut-' || id) AS id,
                id AS rutina_id,
                TRUE AS es_rutina,
                titulo,
                'Rutina diaria' AS descripcion,
                'recordatorio' AS tipo,
                FALSE AS todo_el_dia,
                eff_avisar AS avisar_min,
                hoy AS fecha,
                to_char(objetivo, 'HH24:MI') AS hora,
                CEIL(EXTRACT(EPOCH FROM (objetivo - ts)) / 60)::int AS faltan_min
         FROM cand
         WHERE (objetivo - (eff_avisar || ' minutes')::interval) <= ts
           AND objetivo > ts - interval '60 minutes'
         ORDER BY objetivo ASC
         LIMIT 10`,
        [TZ]
      );
      return rows;
    } catch (_) {
      return [];
    }
  }

  // Vigilante nativo de Windows: muestra popup siempre visible sobre cualquier ventana y suena
  const notificadosWin = new Map();
  const PS_NOTIF_SCRIPT = path.join(__dirname, "scripts", "notificar_recordatorio.ps1");

  function fmtHora12Win(hhmm) {
    if (!hhmm || !hhmm.includes(":")) return hhmm || "";
    const [hStr, mStr] = hhmm.split(":");
    const h = Number(hStr);
    return (h % 12 || 12) + ":" + mStr + " " + (h < 12 ? "a. m." : "p. m.");
  }

  function dispararAvisoWindows(ev) {
    if (process.platform !== "win32") return;
    if (!fs.existsSync(PS_NOTIF_SCRIPT)) return;
    const faltan = Number(ev.faltan_min || 0);
    const title = ev.todo_el_dia
      ? "Hoy: " + ev.titulo
      : (faltan > 1 ? "En " + faltan + " min: " + ev.titulo : "¡Es hora de: " + ev.titulo + "!");
    const meta = ev.todo_el_dia
      ? "Todo el día"
      : (faltan > 1 ? "Faltan " + faltan + " min" : "Es hora") + " · " + fmtHora12Win(ev.hora);
    const body = String(ev.descripcion || "").replace(/\s+/g, " ").trim().slice(0, 110);
    const kind = String(ev.tipo || "recordatorio");
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-WindowStyle", "Hidden",
        "-File", PS_NOTIF_SCRIPT,
        "-Title", title,
        "-Meta", meta,
        "-Body", body,
        "-Kind", kind
      ],
      { windowsHide: true, timeout: 25000 },
      () => {}
    );
  }

  if (process.platform === "win32") {
    const revisarYNotificarWindows = async () => {
      try {
        const [{ rows }, rutinas] = await Promise.all([
          pool.query(
            `SELECT id, titulo, descripcion, tipo, todo_el_dia, avisar_min,
                    to_char(fecha_hora, 'YYYY-MM-DD') AS fecha,
                    to_char(fecha_hora, 'HH24:MI')    AS hora,
                    CEIL(EXTRACT(EPOCH FROM (fecha_hora - (NOW() AT TIME ZONE $1))) / 60)::int AS faltan_min
             FROM calendario_eventos
             WHERE avisado_en IS NULL
               AND (fecha_hora - (avisar_min || ' minutes')::interval) <= (NOW() AT TIME ZONE $1)
               AND fecha_hora > (NOW() AT TIME ZONE $1) - interval '1 day'
             ORDER BY fecha_hora ASC
             LIMIT 5`,
            [TZ]
          ),
          consultarRutinasPendientes()
        ]);
        for (const ev of [...rows, ...rutinas]) {
          const clave = String(ev.id);
          const firma = ev.fecha + "|" + ev.hora + "|" + ev.avisar_min;
          if (notificadosWin.get(clave) === firma) continue;
          notificadosWin.set(clave, firma);
          dispararAvisoWindows(ev);
        }
      } catch (_) {}
    };
    setTimeout(revisarYNotificarWindows, 4000);
    setInterval(revisarYNotificarWindows, 15000);
  }

  // ==================== API DE RUTINAS / ALARMAS DIARIAS ====================
  function leerRutina(body) {
    const titulo = String((body && body.titulo) || "").trim().slice(0, 120);
    const hora = String((body && body.hora) || "").trim();
    let avisar = parseInt(body && body.avisar_min, 10);
    if (!Number.isFinite(avisar) || avisar < 0 || avisar > 180) avisar = 0;
    const rawDias = Array.isArray(body && body.dias) ? body.dias : [1, 2, 3, 4, 5];
    const dias = [...new Set(rawDias.map((d) => parseInt(d, 10)).filter((d) => d >= 0 && d <= 6))].sort((a, b) => a - b);
    const activo = body && body.activo === false ? false : true;
    if (!titulo) return { error: "Escribe un nombre para la rutina." };
    if (!/^\d{2}:\d{2}$/.test(hora)) return { error: "Elige una hora válida (HH:MM)." };
    if (!dias.length) return { error: "Selecciona al menos un día de la semana." };
    return { valor: { titulo, hora, dias, avisar, activo } };
  }

  app.get("/calendario/api/rutinas", requireLogin, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, titulo, hora, dias, avisar_min, activo, ultimo_aviso_fecha
         FROM calendario_rutinas
         ORDER BY hora ASC, id ASC`
      );
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, rutinas: rows });
    } catch (e) {
      res.status(500).json({ ok: false, rutinas: [], error: e.message });
    }
  });

  app.post("/calendario/api/rutinas", requireLogin, json, async (req, res) => {
    const r = leerRutina(req.body);
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    try {
      const v = r.valor;
      const { rows } = await pool.query(
        `INSERT INTO calendario_rutinas (titulo, hora, dias, avisar_min, activo)
         VALUES ($1, $2, $3::int[], $4, $5)
         RETURNING id, titulo, hora, dias, avisar_min, activo`,
        [v.titulo, v.hora, v.dias, v.avisar, v.activo]
      );
      res.json({ ok: true, rutina: rows[0] });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post("/calendario/api/rutinas/:id/editar", requireLogin, json, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
    const r = leerRutina(req.body);
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    try {
      const v = r.valor;
      const { rows } = await pool.query(
        `UPDATE calendario_rutinas
         SET titulo = $2, hora = $3, dias = $4::int[], avisar_min = $5,
             ultimo_aviso_fecha = NULL, pospuesto_hasta = NULL
         WHERE id = $1
         RETURNING id, titulo, hora, dias, avisar_min, activo`,
        [req.params.id, v.titulo, v.hora, v.dias, v.avisar]
      );
      notificadosWin.delete("rut-" + req.params.id);
      res.json({ ok: true, rutina: rows[0] });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post("/calendario/api/rutinas/:id/toggle", requireLogin, json, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
    try {
      const { rows } = await pool.query(
        `UPDATE calendario_rutinas
         SET activo = NOT activo,
             ultimo_aviso_fecha = CASE WHEN NOT activo THEN NULL ELSE ultimo_aviso_fecha END,
             pospuesto_hasta = NULL
         WHERE id = $1
         RETURNING id, activo`,
        [req.params.id]
      );
      notificadosWin.delete("rut-" + req.params.id);
      res.json({ ok: true, rutina: rows[0] });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post("/calendario/api/rutinas/:id/eliminar", requireLogin, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
    try {
      await pool.query("DELETE FROM calendario_rutinas WHERE id = $1", [req.params.id]);
      notificadosWin.delete("rut-" + req.params.id);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post("/calendario/api/rutinas/:id/avisado", requireLogin, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
    try {
      await pool.query(
        `UPDATE calendario_rutinas
         SET ultimo_aviso_fecha = to_char(NOW() AT TIME ZONE $2, 'YYYY-MM-DD'),
             pospuesto_hasta = NULL
         WHERE id = $1`,
        [req.params.id, TZ]
      );
      notificadosWin.delete("rut-" + req.params.id);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ ok: false });
    }
  });

  app.post("/calendario/api/rutinas/:id/posponer", requireLogin, json, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
    let min = parseInt(req.body && req.body.min, 10);
    if (!Number.isFinite(min) || min < 1 || min > 240) min = 5;
    try {
      await pool.query(
        `UPDATE calendario_rutinas
         SET pospuesto_hasta = (NOW() AT TIME ZONE $2) + ($3 || ' minutes')::interval,
             ultimo_aviso_fecha = NULL
         WHERE id = $1`,
        [req.params.id, TZ, String(min)]
      );
      notificadosWin.delete("rut-" + req.params.id);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ ok: false });
    }
  });

  // Marca un evento como ya avisado (para que la alerta no se repita)
  app.post("/calendario/api/:id/avisado", requireLogin, async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
      await pool.query(
        "UPDATE calendario_eventos SET avisado_en = NOW() WHERE id = $1 AND avisado_en IS NULL",
        [req.params.id]
      );
      notificadosWin.delete(Number(req.params.id));
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false });
    }
  });

  // Posponer una alerta N minutos (vuelve a sonar más tarde)
  app.post("/calendario/api/:id/posponer", requireLogin, json, async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
      let min = parseInt(req.body && req.body.min, 10);
      if (!Number.isFinite(min) || min < 1 || min > 1440) min = 5;

      // Se mueve la hora de aviso: fecha_hora pasa a ser ahora + min y se quita el aviso previo
      await pool.query(
        `UPDATE calendario_eventos
         SET fecha_hora = (NOW() AT TIME ZONE $2) + ($3 || ' minutes')::interval,
             avisar_min = 0,
             avisado_en = NULL
         WHERE id = $1`,
        [req.params.id, TZ, String(min)]
      );
      notificadosWin.delete(Number(req.params.id));
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false });
    }
  });

  app.post("/calendario/api/agregar", requireLogin, json, async (req, res) => {
    const body = req.body || {};
    const { valor, error } = leerEvento(body);
    if (error) return res.status(400).json({ error });

    try {
      const modo = ["semanal", "diario", "laborales", "mensual"].includes(body.repetir) ? body.repetir : "no";

      // Evento único
      if (modo === "no") {
        const { rows } = await pool.query(
          `INSERT INTO calendario_eventos (titulo, descripcion, tipo, fecha_hora, todo_el_dia, avisar_min)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [valor.titulo, valor.descripcion, valor.tipo, valor.fechaHora, valor.todoElDia, valor.avisar]
        );
        return res.json({ ok: true, id: rows[0].id, creados: 1 });
      }

      // Serie repetida
      const hasta = String(body.hasta || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
        return res.status(400).json({ error: "Elige hasta qué fecha se repite." });
      }
      if (hasta < valor.fecha) {
        return res.status(400).json({ error: "La fecha final debe ser igual o posterior a la fecha de inicio." });
      }

      const dias = (Array.isArray(body.dias) ? body.dias : [])
        .map((n) => parseInt(n, 10))
        .filter((n) => n >= 0 && n <= 6);

      const fechas = fechasSerie(valor.fecha, hasta, modo, dias);

      if (!fechas.length) {
        return res.status(400).json({ error: "Con esas opciones no cae ningún día en el rango elegido." });
      }
      if (fechas.length > MAX_SERIE) {
        return res.status(400).json({ error: `Son demasiados eventos (máximo ${MAX_SERIE}). Acorta la fecha final.` });
      }

      const serie = crypto.randomUUID();

      await pool.query(
        `INSERT INTO calendario_eventos (titulo, descripcion, tipo, fecha_hora, todo_el_dia, avisar_min, serie_id)
         SELECT $1::text, $2::text, $3::text, (f::date + $4::time), $5::boolean, $6::integer, $7::text
         FROM unnest($8::text[]) AS f`,
        [valor.titulo, valor.descripcion, valor.tipo, valor.hora, valor.todoElDia, valor.avisar, serie, fechas]
      );

      res.json({ ok: true, creados: fechas.length, serie });
    } catch (e) {
      console.error("Error agregando evento:", e.message);
      res.status(500).json({ error: "No se pudo guardar el evento." });
    }
  });

  app.post("/calendario/api/:id/actualizar", requireLogin, json, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: "Id inválido." });

    const { valor, error } = leerEvento(req.body || {});
    if (error) return res.status(400).json({ error });

    try {
      // avisado_en vuelve a NULL para que la alerta suene con la nueva fecha/hora
      const { rowCount } = await pool.query(
        `UPDATE calendario_eventos
         SET titulo = $2, descripcion = $3, tipo = $4, fecha_hora = $5,
             todo_el_dia = $6, avisar_min = $7, avisado_en = NULL
         WHERE id = $1`,
        [req.params.id, valor.titulo, valor.descripcion, valor.tipo, valor.fechaHora, valor.todoElDia, valor.avisar]
      );
      if (!rowCount) return res.status(404).json({ error: "Ese evento ya no existe." });
      res.json({ ok: true });
    } catch (e) {
      console.error("Error actualizando evento:", e.message);
      res.status(500).json({ error: "No se pudo actualizar el evento." });
    }
  });

  // Elimina todos los eventos de la misma serie (por ejemplo, todos los viernes)
  app.post("/calendario/api/:id/eliminar-serie", requireLogin, async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
      const { rowCount } = await pool.query(
        `WITH target AS (SELECT serie_id FROM calendario_eventos WHERE id = $1 AND serie_id IS NOT NULL)
         DELETE FROM calendario_eventos
         WHERE serie_id IN (SELECT serie_id FROM target)`,
        [req.params.id]
      );
      res.json({ ok: true, eliminados: rowCount });
    } catch (e) {
      console.error("Error eliminando serie:", e.message);
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // Elimina solo las ocurrencias de FINES DE SEMANA (Sábados y Domingos) de una serie específica
  app.post("/calendario/api/:id/eliminar-serie-fines-de-semana", requireLogin, async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
      const { rowCount } = await pool.query(
        `WITH target AS (SELECT serie_id FROM calendario_eventos WHERE id = $1 AND serie_id IS NOT NULL)
         DELETE FROM calendario_eventos
         WHERE serie_id IN (SELECT serie_id FROM target)
           AND EXTRACT(DOW FROM fecha_hora) IN (0, 6)`,
        [req.params.id]
      );
      res.json({ ok: true, eliminados: rowCount });
    } catch (e) {
      console.error("Error eliminando fines de semana de serie:", e.message);
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // Elimina masivamente eventos por lista de IDs
  app.post("/calendario/api/eliminar-masivo", requireLogin, json, async (req, res) => {
    try {
      const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : [])
        .map((x) => parseInt(x, 10))
        .filter((x) => Number.isInteger(x) && x > 0);

      if (!ids.length) {
        return res.status(400).json({ ok: false, error: "No se seleccionó ningún evento para eliminar." });
      }

      const { rowCount } = await pool.query(
        "DELETE FROM calendario_eventos WHERE id = ANY($1::int[])",
        [ids]
      );

      res.json({ ok: true, eliminados: rowCount });
    } catch (e) {
      console.error("Error en eliminación masiva de eventos:", e.message);
      res.status(500).json({ ok: false, error: "No se pudieron eliminar los eventos: " + e.message });
    }
  });

  // Estadísticas en vivo de fines de semana y total
  app.get("/calendario/api/stats-fines-de-semana", requireLogin, async (req, res) => {
    try {
      const r = await pool.query(`
        SELECT 
          COUNT(*)::int as total,
          COUNT(*) FILTER (WHERE EXTRACT(DOW FROM fecha_hora) IN (0, 6))::int as weekend,
          COUNT(*) FILTER (WHERE EXTRACT(DOW FROM fecha_hora) NOT IN (0, 6))::int as weekday
        FROM calendario_eventos
      `);
      res.json({ ok: true, stats: r.rows[0] });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // Elimina masivamente todos los eventos que caigan en FINES DE SEMANA (Sábado o Domingo)
  app.post("/calendario/api/eliminar-fines-de-semana", requireLogin, json, async (req, res) => {
    try {
      const { desde, hasta, tipo, todo, serie_id } = req.body || {};
      let sql = "DELETE FROM calendario_eventos WHERE EXTRACT(DOW FROM fecha_hora) IN (0, 6)";
      const params = [];

      if (serie_id && typeof serie_id === 'string') {
        params.push(serie_id);
        sql += ' AND serie_id = $' + params.length;
      }

      if (!todo && desde && hasta && /^\d{4}-\d{2}-\d{2}$/.test(desde) && /^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
        params.push(desde);
        params.push(hasta);
        sql += ' AND fecha_hora >= $' + (params.length - 1) + '::date AND fecha_hora < ($' + params.length + '::date + 1)';
      }

      if (tipo && TIPOS.has(tipo)) {
        params.push(tipo);
        sql += ' AND tipo = $' + params.length;
      }

      const { rowCount } = await pool.query(sql, params);
      res.json({ ok: true, eliminados: rowCount });
    } catch (e) {
      console.error("Error eliminando fines de semana:", e.message);
      res.status(500).json({ ok: false, error: "No se pudieron eliminar los eventos de fin de semana: " + e.message });
    }
  });

  app.post("/calendario/api/:id/eliminar", requireLogin, async (req, res) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ ok: false });
      await pool.query("DELETE FROM calendario_eventos WHERE id = $1", [req.params.id]);
      res.json({ ok: true });
    } catch (e) {
      console.error("Error eliminando evento:", e.message);
      res.status(500).json({ ok: false });
    }
  });
};
