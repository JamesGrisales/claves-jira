/* ============================================================================
   Resaltador de Sintaxis SQL Universal en Vivo (public/sql-highlight-live.js)
   Estilo idéntico al Formateador y Revisor SQL: fondo oscuro puro, columna de
   números de línea a la izquierda y paleta VS Code SQL (#569cd6, #ce9178,
   #b5cea8, #dcdcaa, #6a9955).
   ============================================================================ */
(function () {
  var STYLE_ID = 'sqlhl-global-style';
  var oldSt = document.getElementById(STYLE_ID);
  if (oldSt) oldSt.remove();
  var st = document.createElement('style');
  st.id = STYLE_ID;
  st.textContent =
    '.sqlhl-wrap{position:relative;display:flex!important;align-items:stretch;width:100%;min-width:0;box-sizing:border-box;border-radius:10px;overflow:hidden;background:#02040a!important;border:1px solid var(--panel-edge,rgba(148,163,184,0.22));}' +
    '.sqlhl-wrap:focus-within{border-color:var(--accent,#38bdf8)!important;box-shadow:0 0 0 2px rgba(var(--accent-rgb,56,189,248),0.18)!important;}' +
    '.sqlhl-gut{flex:0 0 42px;width:42px;background:rgba(8,12,24,0.92);border-right:1px solid rgba(148,163,184,0.14);color:#64748b;font-family:var(--mono),monospace;font-size:12px;line-height:1.5;padding:12px 6px 12px 0;text-align:right;user-select:none;overflow:hidden;box-sizing:border-box;}' +
    '.sqlhl-gut-in{will-change:transform;}' +
    '.sqlhl-code{position:relative;flex:1 1 0;min-width:0;height:100%;overflow:hidden;background:transparent;}' +
    '.sqlhl-layer{position:absolute;inset:0;margin:0;pointer-events:none;overflow:hidden;white-space:pre;word-wrap:normal;box-sizing:border-box;color:#d4d4d4;z-index:1;background:transparent!important;}' +
    '.sqlhl-ta{position:relative!important;z-index:2!important;display:block!important;width:100%!important;height:100%!important;margin:0!important;background:transparent!important;background-color:transparent!important;background-image:none!important;color:transparent!important;-webkit-text-fill-color:transparent!important;caret-color:#38bdf8!important;border:none!important;outline:none!important;box-shadow:none!important;resize:none!important;}' +
    '.sqlhl-ta::placeholder{-webkit-text-fill-color:#64748b!important;color:#64748b!important;opacity:0.75;}' +
    '.sqlhl-ta::selection{background:rgba(56,189,248,0.34)!important;color:transparent!important;-webkit-text-fill-color:transparent!important;}' +
    '.sqlhl-kw{color:#569cd6;font-weight:normal;}' +
    '.sqlhl-fn{color:#dcdcaa;font-weight:normal;}' +
    '.sqlhl-str{color:#ce9178;}' +
    '.sqlhl-num{color:#b5cea8;}' +
    '.sqlhl-com{color:#6a9955;font-style:normal;}' +
    '.sqlhl-var{color:#c586c0;font-weight:normal;}' +
    '.sqlhl-op{color:#9cdcfe;}' +
    ':root[data-theme="light"] .sqlhl-wrap{background:#ffffff!important;border-color:#cbd5e1!important;box-shadow:inset 0 1px 2px rgba(15,23,42,0.04);}' +
    ':root[data-theme="light"] .sqlhl-gut{background:#f8fafc!important;border-right-color:#e2e8f0!important;color:#94a3b8!important;}' +
    ':root[data-theme="light"] .sqlhl-layer{color:#0f172a!important;}' +
    ':root[data-theme="light"] .sqlhl-ta{caret-color:#2563eb!important;}' +
    ':root[data-theme="light"] .sqlhl-ta::placeholder{-webkit-text-fill-color:#94a3b8!important;color:#94a3b8!important;}' +
    ':root[data-theme="light"] .sqlhl-ta::selection{background:rgba(37,99,235,0.22)!important;}' +
    ':root[data-theme="light"] .sqlhl-kw{color:#1d4ed8!important;font-weight:600;}' +
    ':root[data-theme="light"] .sqlhl-fn{color:#a21caf!important;font-weight:600;}' +
    ':root[data-theme="light"] .sqlhl-str{color:#b91c1c!important;}' +
    ':root[data-theme="light"] .sqlhl-num{color:#047857!important;}' +
    ':root[data-theme="light"] .sqlhl-com{color:#15803d!important;font-style:italic;}' +
    ':root[data-theme="light"] .sqlhl-var{color:#7c3aed!important;font-weight:600;}' +
    ':root[data-theme="light"] .sqlhl-op{color:#0369a1!important;}';
  document.head.appendChild(st);

  var KW_SET = new Set([
    'SELECT','FROM','WHERE','INSERT','INTO','VALUES','UPDATE','SET','DELETE','JOIN','INNER','LEFT','RIGHT','FULL','OUTER','CROSS','ON',
    'GROUP','BY','ORDER','ASC','DESC','HAVING','LIMIT','OFFSET','AS','AND','OR','NOT','IN','IS','NULL','CASE','WHEN','THEN','ELSE','END',
    'CREATE','REPLACE','FUNCTION','TRIGGER','PROCEDURE','RETURNS','RETURN','BEGIN','DECLARE','IF','ELSIF','ELSEIF','LOOP','WHILE','FOR',
    'EACH','ROW','STATEMENT','EXECUTE','LANGUAGE','PLPGSQL','BEFORE','AFTER','INSTEAD','OF','ALTER','TABLE','ADD','COLUMN','DROP','INDEX',
    'VIEW','SCHEMA','DATABASE','CONSTRAINT','PRIMARY','FOREIGN','KEY','REFERENCES','UNIQUE','CHECK','DEFAULT','DISTINCT','UNION','ALL',
    'EXCEPT','INTERSECT','WITH','RECURSIVE','RETURNING','EXISTS','BETWEEN','LIKE','ILIKE','SIMILAR','TO','TRUE','FALSE','CAST','OVER',
    'PARTITION','RAISE','NOTICE','EXCEPTION','PERFORM','NEW','OLD','COMMIT','ROLLBACK','TRANSACTION','TRUNCATE','EXPLAIN','ANALYZE',
    'VARCHAR','INTEGER','INT','BIGINT','SMALLINT','NUMERIC','DECIMAL','TEXT','BOOLEAN','DATE','TIMESTAMP','TIMESTAMPTZ','JSON','JSONB','BYTEA','VOID'
  ]);

  var FN_SET = new Set([
    'COUNT','SUM','AVG','MIN','MAX','COALESCE','NULLIF','GREATEST','LEAST','CONCAT','CONCAT_WS','TRIM','LTRIM','RTRIM','UPPER','LOWER',
    'INITCAP','SUBSTRING','SUBSTR','REPLACE','REGEXP_REPLACE','LENGTH','CHAR_LENGTH','POSITION','STRPOS','SPLIT_PART','LPAD','RPAD',
    'NOW','CURRENT_DATE','CURRENT_TIMESTAMP','CLOCK_TIMESTAMP','TO_CHAR','TO_DATE','TO_TIMESTAMP','TO_NUMBER','EXTRACT','DATE_TRUNC',
    'DATE_PART','AGE','ROUND','FLOOR','CEIL','CEILING','ABS','MOD','POWER','SQRT','STRING_AGG','ARRAY_AGG','JSON_AGG','JSONB_BUILD_OBJECT',
    'ROW_NUMBER','RANK','DENSE_RANK','LAG','LEAD','FIRST_VALUE','LAST_VALUE'
  ]);

  function escHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function highlightSqlHtml(text) {
    if (!text) return '';
    var re = /(--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|\$[PFV]\{[^}]+\}|\$[A-Za-z0-9_]*\$|\$\d+|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|[()=<>!+\-*/,;]+)/g;
    var out = '';
    var last = 0;
    var m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out += escHtml(text.slice(last, m.index));
      var tok = m[0];
      last = m.index + tok.length;
      if (tok.startsWith('--') || tok.startsWith('/*')) {
        out += '<span class="sqlhl-com">' + escHtml(tok) + '</span>';
      } else if (tok.startsWith("'") || tok.startsWith('"')) {
        out += '<span class="sqlhl-str">' + escHtml(tok) + '</span>';
      } else if (tok.startsWith('$')) {
        out += '<span class="sqlhl-var">' + escHtml(tok) + '</span>';
      } else if (/^\d/.test(tok)) {
        out += '<span class="sqlhl-num">' + escHtml(tok) + '</span>';
      } else if (/^[A-Za-z_]/.test(tok)) {
        var up = tok.toUpperCase();
        if (KW_SET.has(up)) {
          out += '<span class="sqlhl-kw">' + escHtml(tok) + '</span>';
        } else if (FN_SET.has(up) && text[last] === '(') {
          out += '<span class="sqlhl-fn">' + escHtml(tok) + '</span>';
        } else {
          out += escHtml(tok);
        }
      } else {
        out += '<span class="sqlhl-op">' + escHtml(tok) + '</span>';
      }
    }
    if (last < text.length) out += escHtml(text.slice(last));
    if (text.endsWith('\n')) out += ' ';
    return out;
  }

  function attachSqlHighlight(ta, opts) {
    if (!ta || ta.tagName !== 'TEXTAREA' || ta.dataset.sqlhlAttached === '1') return;
    ta.dataset.sqlhlAttached = '1';
    opts = opts || {};

    var cs = window.getComputedStyle(ta);
    var wrap = document.createElement('div');
    wrap.className = 'sqlhl-wrap';

    var inlineH = ta.style.height || cs.height;
    var inlineMinH = ta.style.minHeight || cs.minHeight;
    var inlineMaxH = ta.style.maxHeight || cs.maxHeight;
    if (inlineH && inlineH !== 'auto' && inlineH !== '0px') wrap.style.height = inlineH;
    else wrap.style.height = opts.height || '320px';
    if (inlineMinH && inlineMinH !== '0px' && inlineMinH !== 'auto') wrap.style.minHeight = inlineMinH;
    if (inlineMaxH && inlineMaxH !== 'none') wrap.style.maxHeight = inlineMaxH;
    if (ta.style.flex) wrap.style.flex = ta.style.flex;
    if (opts.resize !== false) wrap.style.resize = 'vertical';

    var exactLh = Math.round(parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize || '13') * 1.5)) + 'px';
    var exactTab = cs.tabSize || '4';

    var gut = document.createElement('div');
    gut.className = 'sqlhl-gut';
    gut.setAttribute('aria-hidden', 'true');
    gut.style.fontSize = cs.fontSize || '13px';
    gut.style.lineHeight = exactLh;
    gut.style.paddingTop = cs.paddingTop || '12px';
    var gutIn = document.createElement('div');
    gutIn.className = 'sqlhl-gut-in';
    gut.appendChild(gutIn);

    var codeBox = document.createElement('div');
    codeBox.className = 'sqlhl-code';

    var layer = document.createElement('pre');
    layer.className = 'sqlhl-layer';
    layer.setAttribute('aria-hidden', 'true');
    layer.style.fontFamily = cs.fontFamily || 'var(--mono), monospace';
    layer.style.fontSize = cs.fontSize || '13px';
    layer.style.lineHeight = exactLh;
    layer.style.tabSize = exactTab;
    layer.style.paddingTop = cs.paddingTop || '12px';
    layer.style.paddingRight = '64px';
    layer.style.paddingBottom = '64px';
    layer.style.paddingLeft = cs.paddingLeft || '14px';

    ta.parentNode.insertBefore(wrap, ta);
    wrap.appendChild(gut);
    wrap.appendChild(codeBox);
    codeBox.appendChild(layer);
    codeBox.appendChild(ta);
    ta.classList.add('sqlhl-ta');

    ta.style.setProperty('background', 'transparent', 'important');
    ta.style.setProperty('background-color', 'transparent', 'important');
    ta.style.setProperty('background-image', 'none', 'important');
    ta.style.setProperty('color', 'transparent', 'important');
    ta.style.setProperty('-webkit-text-fill-color', 'transparent', 'important');
    ta.style.setProperty('caret-color', '#38bdf8', 'important');
    ta.style.setProperty('border', 'none', 'important');
    ta.style.setProperty('box-shadow', 'none', 'important');
    ta.style.setProperty('outline', 'none', 'important');
    ta.style.setProperty('padding', (cs.paddingTop || '12px') + ' ' + (cs.paddingRight || '14px') + ' ' + (cs.paddingBottom || '12px') + ' ' + (cs.paddingLeft || '14px'), 'important');
    ta.style.setProperty('font-family', cs.fontFamily || 'var(--mono), monospace', 'important');
    ta.style.setProperty('font-size', cs.fontSize || '13px', 'important');
    ta.style.setProperty('line-height', exactLh, 'important');
    ta.style.setProperty('tab-size', exactTab, 'important');
    ta.style.setProperty('white-space', 'pre', 'important');
    ta.style.setProperty('overflow', 'auto', 'important');

    var lastVal = null;
    var lastLines = 0;
    function syncText() {
      var v = ta.value || '';
      if (v === lastVal) return;
      lastVal = v;
      layer.innerHTML = highlightSqlHtml(v);
      var lineCnt = v ? v.split('\n').length : 1;
      if (lineCnt !== lastLines) {
        lastLines = lineCnt;
        var nums = [];
        for (var i = 1; i <= lineCnt; i++) nums.push(i);
        gutIn.innerHTML = nums.join('<br>');
      }
      syncScroll();
    }
    function syncScroll() {
      layer.scrollTop = ta.scrollTop;
      layer.scrollLeft = ta.scrollLeft;
      gutIn.style.transform = 'translateY(' + (-ta.scrollTop) + 'px)';
    }

    ta.addEventListener('input', syncText);
    ta.addEventListener('change', syncText);
    ta.addEventListener('scroll', syncScroll);
    ta.addEventListener('keyup', syncScroll);

    var iv = setInterval(function () {
      if (!document.body.contains(ta)) { clearInterval(iv); return; }
      if (ta.value !== lastVal) syncText();
    }, 220);

    syncText();
  }

  function attachSqlHighlightInPlace(ta, layer) {
    if (!ta || !layer || ta.dataset.sqlhlAttached === '1') return;
    ta.dataset.sqlhlAttached = '1';
    var cs = window.getComputedStyle(ta);
    layer.style.tabSize = cs.tabSize || '4';
    ta.style.tabSize = cs.tabSize || '4';
    layer.style.paddingBottom = '64px';
    layer.style.paddingRight = '64px';
    ta.classList.add('sqlhl-ta');
    ta.style.setProperty('background', 'transparent', 'important');
    ta.style.setProperty('background-color', 'transparent', 'important');
    ta.style.setProperty('color', 'transparent', 'important');
    ta.style.setProperty('-webkit-text-fill-color', 'transparent', 'important');
    ta.style.setProperty('caret-color', '#38bdf8', 'important');
    var lastVal = null;
    var cachedLines = [];
    var renStart = -1;
    var renEnd = -1;
    var VIRTUAL_THRESHOLD = 80000; // >80 KB usa resaltado virtualizado por ventana visible (<1ms)
    var MAX_LIMIT = 5000000; // Hasta 5 MB con sintaxis SQL completa

    function renderWindow(force) {
      var v = lastVal || '';
      if (v.length <= VIRTUAL_THRESHOLD) {
        if (force || !layer.innerHTML) {
          layer.innerHTML = highlightSqlHtml(v);
        }
        return;
      }
      var lh = parseFloat(window.getComputedStyle(ta).lineHeight) || 20.8;
      var viewH = ta.clientHeight || 520;
      var curFirst = Math.max(0, Math.floor(ta.scrollTop / lh));
      var curLast = Math.min(cachedLines.length, Math.ceil((ta.scrollTop + viewH) / lh) + 2);
      if (!force && renStart >= 0 && curFirst >= renStart + 8 && curLast <= renEnd - 8) {
        return;
      }
      var pad = 35;
      renStart = Math.max(0, curFirst - pad);
      renEnd = Math.min(cachedLines.length, curLast + pad);
      var prefix = renStart > 0 ? '\n'.repeat(renStart) : '';
      var suffix = renEnd < cachedLines.length ? '\n'.repeat(cachedLines.length - renEnd) : '';
      var sliceTxt = cachedLines.slice(renStart, renEnd).join('\n');
      layer.innerHTML = prefix + highlightSqlHtml(sliceTxt) + suffix;
    }

    function syncText() {
      var box = ta.closest('.nt-ed-box');
      if (box && box.classList.contains('plain')) {
        ta.style.setProperty('color', '#d4d4d4', 'important');
        ta.style.setProperty('-webkit-text-fill-color', '#d4d4d4', 'important');
        return;
      }
      var v = ta.value || '';
      if (v === lastVal && (!v || layer.innerHTML)) return;
      lastVal = v;
      renStart = -1;
      renEnd = -1;
      if (v.length > MAX_LIMIT) {
        layer.textContent = '';
        ta.style.setProperty('color', '#d4d4d4', 'important');
        ta.style.setProperty('-webkit-text-fill-color', '#d4d4d4', 'important');
      } else {
        ta.style.setProperty('color', 'transparent', 'important');
        ta.style.setProperty('-webkit-text-fill-color', 'transparent', 'important');
        if (v.length > VIRTUAL_THRESHOLD) {
          cachedLines = v.split('\n');
        } else {
          cachedLines = [];
        }
        renderWindow(true);
      }
      syncScroll();
    }
    function syncScroll() {
      if (lastVal && lastVal.length > VIRTUAL_THRESHOLD && lastVal.length <= MAX_LIMIT) {
        renderWindow(false);
      }
      layer.scrollTop = ta.scrollTop;
      layer.scrollLeft = ta.scrollLeft;
    }
    ta.addEventListener('input', syncText);
    ta.addEventListener('change', syncText);
    ta.addEventListener('scroll', syncScroll);
    ta.addEventListener('keyup', syncScroll);
    var iv = setInterval(function () {
      if (!document.body.contains(ta)) { clearInterval(iv); return; }
      if (ta.value !== lastVal) syncText();
    }, 260);
    syncText();
  }

  window.highlightSqlHtml = highlightSqlHtml;
  window.attachSqlHighlight = attachSqlHighlight;
  window.attachSqlHighlightInPlace = attachSqlHighlightInPlace;
})();
