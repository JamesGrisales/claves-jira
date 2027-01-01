/* Bóveda Jira — Selector de Fecha Global Moderno (reemplaza el popup nativo de Chrome en todos los <input type="date">) */
(function () {
  if (window.__bovedaDatePickerInit) return;
  window.__bovedaDatePickerInit = true;

  var MESES = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
  ];
  var MESES_CORTO = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  var DIAS = ['LU', 'MA', 'MI', 'JU', 'VI', 'SÁ', 'DO'];

  var CSS = [
    'input[type="date"]{cursor:pointer;}',
    'input[type="date"]::-webkit-calendar-picker-indicator{cursor:pointer;opacity:0.78;transition:opacity .15s,transform .15s;}',
    'input[type="date"]::-webkit-calendar-picker-indicator:hover{opacity:1;transform:scale(1.1);}',
    '#bdpPopover{',
    '  position:fixed;z-index:2147483000;width:296px;padding:12px 13px 11px;border-radius:16px;',
    '  background:rgba(11,16,27,0.97);backdrop-filter:blur(22px);-webkit-backdrop-filter:blur(22px);',
    '  border:1px solid rgba(var(--accent-rgb,56,189,248),0.34);',
    '  box-shadow:0 22px 56px rgba(0,0,0,0.74),0 0 28px rgba(var(--accent-rgb,56,189,248),0.15);',
    '  color:#f1f5f9;font-family:var(--sans,Segoe UI,system-ui,sans-serif);',
    '  user-select:none;display:none;box-sizing:border-box;',
    '  animation:bdpPopIn .16s cubic-bezier(0.16,1,0.3,1);',
    '}',
    '#bdpPopover.open{display:block;}',
    '@keyframes bdpPopIn{from{opacity:0;transform:translateY(6px) scale(0.96);}to{opacity:1;transform:none;}}',
    '.bdp-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:10px;}',
    '.bdp-nav{',
    '  width:30px !important;height:30px !important;min-width:30px !important;min-height:30px !important;',
    '  padding:0 !important;border-radius:9px !important;border:1px solid rgba(148,163,184,0.22) !important;',
    '  background:rgba(255,255,255,0.04) !important;background-image:none !important;color:#cbd5e1 !important;',
    '  font-size:15px !important;font-weight:800 !important;cursor:pointer;box-shadow:none !important;',
    '  display:inline-flex !important;align-items:center;justify-content:center;transition:all .14s ease;',
    '}',
    '.bdp-nav:hover{',
    '  background:rgba(var(--accent-rgb,56,189,248),0.2) !important;',
    '  border-color:rgba(var(--accent-rgb,56,189,248),0.6) !important;color:#ffffff !important;transform:none !important;',
    '}',
    '.bdp-title-btn{',
    '  flex:1;height:30px !important;min-height:30px !important;padding:0 10px !important;',
    '  border-radius:9px !important;border:1px solid transparent !important;',
    '  background:rgba(255,255,255,0.03) !important;background-image:none !important;',
    '  color:#f8fafc !important;font-size:13px !important;font-weight:800 !important;letter-spacing:.01em;',
    '  cursor:pointer;box-shadow:none !important;display:inline-flex !important;align-items:center;justify-content:center;gap:5px;',
    '  transition:all .14s ease;',
    '}',
    '.bdp-title-btn:hover{',
    '  background:rgba(var(--accent-rgb,56,189,248),0.14) !important;',
    '  border-color:rgba(var(--accent-rgb,56,189,248),0.35) !important;transform:none !important;',
    '}',
    '.bdp-caret{font-size:10px;opacity:.75;}',
    '.bdp-dow{',
    '  display:grid;grid-template-columns:repeat(7,1fr);gap:3px;margin-bottom:5px;',
    '  text-align:center;font-size:10px;font-weight:800;color:#64748b;letter-spacing:.05em;',
    '}',
    '.bdp-dow span.wknd{color:rgba(var(--accent-rgb,56,189,248),0.75);}',
    '.bdp-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:3px;}',
    '.bdp-day{',
    '  position:relative;height:33px !important;min-height:33px !important;width:100% !important;padding:0 !important;',
    '  border-radius:9px !important;border:1px solid transparent !important;',
    '  background:transparent !important;background-image:none !important;color:#e2e8f0 !important;',
    '  font-family:var(--mono,Consolas,monospace) !important;font-size:12px !important;font-weight:700 !important;',
    '  cursor:pointer;box-shadow:none !important;display:inline-flex !important;align-items:center;justify-content:center;',
    '  transition:all .12s ease;',
    '}',
    '.bdp-day.other{color:#475569 !important;opacity:.48;}',
    '.bdp-day.wknd:not(.sel):not(.other){color:#94a3b8 !important;}',
    '.bdp-day:hover:not(:disabled){',
    '  background:rgba(var(--accent-rgb,56,189,248),0.18) !important;',
    '  border-color:rgba(var(--accent-rgb,56,189,248),0.48) !important;color:#ffffff !important;transform:none !important;',
    '}',
    '.bdp-day.today:not(.sel){',
    '  border-color:rgba(var(--accent-rgb,56,189,248),0.65) !important;color:var(--accent,#38bdf8) !important;',
    '}',
    '.bdp-day.today:not(.sel)::after{',
    '  content:"";position:absolute;bottom:3px;width:4px;height:4px;border-radius:50%;background:var(--accent,#38bdf8);',
    '}',
    '.bdp-day.sel{',
    '  background:linear-gradient(135deg,var(--p1,var(--accent,#0ea5e9)),var(--p2,#2563eb)) !important;',
    '  border-color:rgba(255,255,255,0.28) !important;color:#ffffff !important;',
    '  box-shadow:0 0 14px rgba(var(--accent-rgb,56,189,248),0.55) !important;',
    '}',
    '.bdp-day:disabled{opacity:.22;cursor:not-allowed;}',
    '.bdp-months{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;padding:4px 0 2px;}',
    '.bdp-mbtn{',
    '  height:36px !important;min-height:36px !important;padding:0 !important;border-radius:10px !important;',
    '  border:1px solid rgba(148,163,184,0.16) !important;background:rgba(255,255,255,0.03) !important;background-image:none !important;',
    '  color:#cbd5e1 !important;font-size:12.5px !important;font-weight:700 !important;cursor:pointer;box-shadow:none !important;',
    '  transition:all .14s ease;',
    '}',
    '.bdp-mbtn:hover{',
    '  background:rgba(var(--accent-rgb,56,189,248),0.18) !important;',
    '  border-color:rgba(var(--accent-rgb,56,189,248),0.5) !important;color:#fff !important;transform:none !important;',
    '}',
    '.bdp-mbtn.active{',
    '  background:linear-gradient(135deg,var(--p1,var(--accent,#0ea5e9)),var(--p2,#2563eb)) !important;',
    '  border-color:rgba(255,255,255,0.28) !important;color:#fff !important;',
    '}',
    '.bdp-foot{',
    '  display:flex;align-items:center;justify-content:space-between;gap:6px;',
    '  margin-top:10px;padding-top:9px;border-top:1px solid rgba(148,163,184,0.14);',
    '}',
    '.bdp-quick{display:flex;align-items:center;gap:5px;}',
    '.bdp-fbtn{',
    '  height:26px !important;min-height:26px !important;padding:0 9px !important;border-radius:8px !important;',
    '  border:1px solid rgba(148,163,184,0.22) !important;background:rgba(255,255,255,0.04) !important;background-image:none !important;',
    '  color:#cbd5e1 !important;font-size:11.5px !important;font-weight:700 !important;cursor:pointer;box-shadow:none !important;',
    '  transition:all .14s ease;',
    '}',
    '.bdp-fbtn:hover{',
    '  background:rgba(var(--accent-rgb,56,189,248),0.18) !important;',
    '  border-color:rgba(var(--accent-rgb,56,189,248),0.5) !important;color:#fff !important;transform:none !important;',
    '}',
    '.bdp-fbtn.primary{',
    '  border-color:rgba(var(--accent-rgb,56,189,248),0.45) !important;',
    '  color:var(--accent,#38bdf8) !important;',
    '}',
    '.bdp-fbtn.danger:hover{',
    '  background:rgba(239,68,68,0.18) !important;border-color:rgba(239,68,68,0.5) !important;color:#fca5a5 !important;',
    '}',
    /* Modo Claro */
    'html[data-theme="light"] #bdpPopover, html.light-mode #bdpPopover, body.light-mode #bdpPopover, [data-preset="swiss-light"] #bdpPopover{',
    '  background:rgba(255,255,255,0.98) !important;color:#0f172a !important;',
    '  border-color:rgba(148,163,184,0.4) !important;',
    '  box-shadow:0 18px 44px rgba(15,23,42,0.16),0 2px 10px rgba(15,23,42,0.08) !important;',
    '}',
    'html[data-theme="light"] .bdp-title-btn, html.light-mode .bdp-title-btn, body.light-mode .bdp-title-btn, [data-preset="swiss-light"] .bdp-title-btn{',
    '  color:#0f172a !important;background:#f8fafc !important;',
    '}',
    'html[data-theme="light"] .bdp-nav, html.light-mode .bdp-nav, body.light-mode .bdp-nav, [data-preset="swiss-light"] .bdp-nav{',
    '  background:#f8fafc !important;border-color:#cbd5e1 !important;color:#334155 !important;',
    '}',
    'html[data-theme="light"] .bdp-day, html.light-mode .bdp-day, body.light-mode .bdp-day, [data-preset="swiss-light"] .bdp-day{',
    '  color:#1e293b !important;',
    '}',
    'html[data-theme="light"] .bdp-day.other, html.light-mode .bdp-day.other, body.light-mode .bdp-day.other, [data-preset="swiss-light"] .bdp-day.other{',
    '  color:#94a3b8 !important;',
    '}',
    'html[data-theme="light"] .bdp-day:hover:not(:disabled), html.light-mode .bdp-day:hover:not(:disabled), body.light-mode .bdp-day:hover:not(:disabled), [data-preset="swiss-light"] .bdp-day:hover:not(:disabled){',
    '  color:#0f172a !important;',
    '}',
    'html[data-theme="light"] .bdp-day.sel, html.light-mode .bdp-day.sel, body.light-mode .bdp-day.sel, [data-preset="swiss-light"] .bdp-day.sel{',
    '  color:#ffffff !important;',
    '}',
    'html[data-theme="light"] .bdp-mbtn, html.light-mode .bdp-mbtn, body.light-mode .bdp-mbtn, [data-preset="swiss-light"] .bdp-mbtn{',
    '  background:#f8fafc !important;border-color:#e2e8f0 !important;color:#1e293b !important;',
    '}',
    'html[data-theme="light"] .bdp-fbtn, html.light-mode .bdp-fbtn, body.light-mode .bdp-fbtn, [data-preset="swiss-light"] .bdp-fbtn{',
    '  background:#f8fafc !important;border-color:#cbd5e1 !important;color:#334155 !important;',
    '}',
    'html[data-theme="light"] .bdp-foot, html.light-mode .bdp-foot, body.light-mode .bdp-foot, [data-preset="swiss-light"] .bdp-foot{',
    '  border-top-color:#e2e8f0 !important;',
    '}'
  ].join('\n');

  var styleEl = document.createElement('style');
  styleEl.id = 'boveda-datepicker-css';
  styleEl.textContent = CSS;
  document.head.appendChild(styleEl);

  var pop = null;
  var activeInput = null;
  var viewYear = new Date().getFullYear();
  var viewMonth = new Date().getMonth();
  var mode = 'days'; // 'days' | 'months'

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function toIso(y, m, d) { return y + '-' + pad2(m + 1) + '-' + pad2(d); }
  function todayObj() { var d = new Date(); return { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() }; }
  function parseIso(str) {
    if (!str || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
    var p = str.split('-');
    return { y: +p[0], m: +p[1] - 1, d: +p[2] };
  }

  function ensurePop() {
    if (pop) return pop;
    pop = document.createElement('div');
    pop.id = 'bdpPopover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Selector de fecha');
    pop.addEventListener('mousedown', function (e) {
      // Mantener foco sin cerrar por blur
      e.preventDefault();
    });
    document.body.appendChild(pop);
    return pop;
  }

  function applyValue(iso) {
    if (!activeInput) return;
    var target = activeInput;
    target.value = iso;
    try { target.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
    try { target.dispatchEvent(new Event('change', { bubbles: true })); } catch (_) {}
    closePop();
  }

  function positionPop() {
    if (!pop || !activeInput || !pop.classList.contains('open')) return;
    var r = activeInput.getBoundingClientRect();
    var pw = pop.offsetWidth || 296;
    var ph = pop.offsetHeight || 310;
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var margin = 10;

    var left = r.left;
    if (left + pw > vw - margin) left = vw - pw - margin;
    if (left < margin) left = margin;

    var top = r.bottom + 6;
    if (top + ph > vh - margin) {
      var above = r.top - ph - 6;
      top = above >= margin ? above : Math.max(margin, vh - ph - margin);
    }

    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function render() {
    var el = ensurePop();
    var t = todayObj();
    var todayIso = toIso(t.y, t.m, t.d);
    var selIso = activeInput ? (activeInput.value || '') : '';
    var minIso = activeInput && activeInput.min ? activeInput.min : '';
    var maxIso = activeInput && activeInput.max ? activeInput.max : '';

    el.innerHTML = '';

    // Cabecera
    var head = document.createElement('div');
    head.className = 'bdp-head';

    var btnPrev = document.createElement('button');
    btnPrev.type = 'button';
    btnPrev.className = 'bdp-nav';
    btnPrev.textContent = '‹';
    btnPrev.title = mode === 'months' ? 'Año anterior' : 'Mes anterior';
    btnPrev.addEventListener('click', function () {
      if (mode === 'months') {
        viewYear--;
      } else {
        viewMonth--;
        if (viewMonth < 0) { viewMonth = 11; viewYear--; }
      }
      render();
    });

    var btnTitle = document.createElement('button');
    btnTitle.type = 'button';
    btnTitle.className = 'bdp-title-btn';
    btnTitle.innerHTML = mode === 'months'
      ? ('<span>' + viewYear + '</span><span class="bdp-caret">▴</span>')
      : ('<span>' + MESES[viewMonth] + ' ' + viewYear + '</span><span class="bdp-caret">▾</span>');
    btnTitle.title = 'Cambiar mes o año rápidamente';
    btnTitle.addEventListener('click', function () {
      mode = (mode === 'days') ? 'months' : 'days';
      render();
    });

    var btnNext = document.createElement('button');
    btnNext.type = 'button';
    btnNext.className = 'bdp-nav';
    btnNext.textContent = '›';
    btnNext.title = mode === 'months' ? 'Año siguiente' : 'Mes siguiente';
    btnNext.addEventListener('click', function () {
      if (mode === 'months') {
        viewYear++;
      } else {
        viewMonth++;
        if (viewMonth > 11) { viewMonth = 0; viewYear++; }
      }
      render();
    });

    head.appendChild(btnPrev);
    head.appendChild(btnTitle);
    head.appendChild(btnNext);
    el.appendChild(head);

    if (mode === 'months') {
      var mGrid = document.createElement('div');
      mGrid.className = 'bdp-months';
      for (var mi = 0; mi < 12; mi++) {
        (function (mIdx) {
          var mb = document.createElement('button');
          mb.type = 'button';
          mb.className = 'bdp-mbtn' + (mIdx === viewMonth ? ' active' : '');
          mb.textContent = MESES_CORTO[mIdx];
          mb.addEventListener('click', function () {
            viewMonth = mIdx;
            mode = 'days';
            render();
          });
          mGrid.appendChild(mb);
        })(mi);
      }
      el.appendChild(mGrid);
    } else {
      var dow = document.createElement('div');
      dow.className = 'bdp-dow';
      for (var di = 0; di < 7; di++) {
        var sp = document.createElement('span');
        sp.textContent = DIAS[di];
        if (di >= 5) sp.className = 'wknd';
        dow.appendChild(sp);
      }
      el.appendChild(dow);

      var grid = document.createElement('div');
      grid.className = 'bdp-grid';

      var firstDow = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7; // Lunes = 0
      var daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
      var daysInPrev = new Date(viewYear, viewMonth, 0).getDate();

      for (var i = 0; i < 42; i++) {
        var cy = viewYear, cm = viewMonth, cd = 0, isOther = false;
        if (i < firstDow) {
          isOther = true;
          cm = viewMonth - 1;
          if (cm < 0) { cm = 11; cy--; }
          cd = daysInPrev - firstDow + i + 1;
        } else if (i >= firstDow + daysInMonth) {
          isOther = true;
          cm = viewMonth + 1;
          if (cm > 11) { cm = 0; cy++; }
          cd = i - (firstDow + daysInMonth) + 1;
        } else {
          cd = i - firstDow + 1;
        }

        var cellIso = toIso(cy, cm, cd);
        var col = i % 7;
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = String(cd);
        b.className = 'bdp-day'
          + (isOther ? ' other' : '')
          + (col >= 5 ? ' wknd' : '')
          + (cellIso === todayIso ? ' today' : '')
          + (cellIso === selIso ? ' sel' : '');
        if ((minIso && cellIso < minIso) || (maxIso && cellIso > maxIso)) {
          b.disabled = true;
        } else {
          (function (isoVal) {
            b.addEventListener('click', function () { applyValue(isoVal); });
          })(cellIso);
        }
        grid.appendChild(b);
      }
      el.appendChild(grid);
    }

    // Pie con accesos rápidos
    var foot = document.createElement('div');
    foot.className = 'bdp-foot';

    var quick = document.createElement('div');
    quick.className = 'bdp-quick';

    var btnHoy = document.createElement('button');
    btnHoy.type = 'button';
    btnHoy.className = 'bdp-fbtn primary';
    btnHoy.textContent = 'Hoy';
    btnHoy.addEventListener('click', function () { applyValue(todayIso); });

    var btnManana = document.createElement('button');
    btnManana.type = 'button';
    btnManana.className = 'bdp-fbtn';
    btnManana.textContent = 'Mañana';
    btnManana.addEventListener('click', function () {
      var d = new Date();
      d.setDate(d.getDate() + 1);
      applyValue(toIso(d.getFullYear(), d.getMonth(), d.getDate()));
    });

    quick.appendChild(btnHoy);
    quick.appendChild(btnManana);
    foot.appendChild(quick);

    var rightBtns = document.createElement('div');
    rightBtns.className = 'bdp-quick';

    if (activeInput && !activeInput.required) {
      var btnClr = document.createElement('button');
      btnClr.type = 'button';
      btnClr.className = 'bdp-fbtn danger';
      btnClr.textContent = 'Borrar';
      btnClr.addEventListener('click', function () { applyValue(''); });
      rightBtns.appendChild(btnClr);
    }
    foot.appendChild(rightBtns);
    el.appendChild(foot);

    positionPop();
  }

  function openPop(input) {
    if (!input || input.disabled || input.readOnly) return;
    activeInput = input;
    mode = 'days';
    var parsed = parseIso(input.value) || todayObj();
    viewYear = parsed.y;
    viewMonth = parsed.m;
    var el = ensurePop();
    el.classList.add('open');
    render();
  }

  function closePop() {
    if (pop) pop.classList.remove('open');
    activeInput = null;
  }

  // Interceptar click en cualquier <input type="date"> para bloquear el calendario nativo feo de Chrome
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (t && t.tagName === 'INPUT' && t.type === 'date' && !t.dataset.nativeDate) {
      e.preventDefault();
      if (activeInput === t && pop && pop.classList.contains('open')) {
        closePop();
      } else {
        openPop(t);
      }
      return;
    }
    if (pop && pop.classList.contains('open') && !pop.contains(t)) {
      closePop();
    }
  }, true);

  // Interceptar teclas que abrirían el popup nativo (Space / F4 / Alt+ArrowDown)
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && pop && pop.classList.contains('open')) {
      e.stopPropagation();
      closePop();
      return;
    }
    var t = e.target;
    if (t && t.tagName === 'INPUT' && t.type === 'date' && !t.dataset.nativeDate) {
      if (e.key === ' ' || e.key === 'F4' || (e.altKey && e.key === 'ArrowDown')) {
        e.preventDefault();
        openPop(t);
      }
    }
  }, true);

  // Sobrescribir showPicker() en inputs type="date" para que cualquier llamada programática también use el bonito
  try {
    var origShowPicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function () {
      if (this.type === 'date' && !this.dataset.nativeDate) {
        openPop(this);
        return;
      }
      if (origShowPicker) return origShowPicker.apply(this, arguments);
    };
  } catch (_) {}

  window.addEventListener('resize', positionPop, { passive: true });
  window.addEventListener('scroll', positionPop, true);
})();
