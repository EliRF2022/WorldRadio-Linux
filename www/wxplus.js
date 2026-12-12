/* WorldRadio - weather extras (wxplus.js)
 *
 *  1. scrolling alert banner at the very top (NWS alerts + warnings derived from
 *     the forecast: thunderstorm, heavy snow, high wind, freeze, frost)
 *  2. next-24-hours strip and "rain starts in ~N min"
 *  3. wind gusts + a rotating direction arrow, and a 3-hour pressure trend
 *  4. a compact weather widget on the home page
 *  5. a local daily log (what the days actually did) - localStorage, no server
 *
 * ES5 only: the Fire TV and the old Note 3 run ancient WebViews.
 */
(function () {
  'use strict';
  var LOG_KEY = 'wr_wxlog', LOG_MAX = 400, HIDE_KEY = 'wr_wxhide';
  var lastSig = '';                       /* the warning set currently on screen */

  function $(id) { return document.getElementById(id); }
  function num(v) { return (v === null || v === undefined || v === '' || !isFinite(v)) ? null : +v; }

  /* every value is formatted by the app's own switches, so the log can never
     disagree with the rest of the screen */
  function fmtT(c, deg) {
    if (typeof window.fmtTemp === 'function') return window.fmtTemp(c, deg);
    return (c === null || c === undefined) ? '\u2014' : Math.round(c) + (deg === false ? '' : '\u00b0');
  }
  function fmtR(mm) {
    if (typeof window.fmtRain === 'function') return window.fmtRain(mm);
    return (mm === null || mm === undefined) ? '\u2014' : (+mm).toFixed(1) + ' mm';
  }
  function fmtP(hpa, noUnit) {
    if (typeof window.fmtPress === 'function') return window.fmtPress(hpa, noUnit ? false : true);
    return (hpa === null || hpa === undefined) ? '\u2014' : Math.round(hpa) + ' hPa';
  }
  function unitTxt() {
    try { return window.unitSym ? window.unitSym() : '\u00b0C'; } catch (e) { return '\u00b0C'; }
  }
  function unitRain() { try { return wrRain === 'in' ? 'in' : 'mm'; } catch (e) { return 'mm'; } }
  function unitPress() { try { return wrPress === 'inhg' ? 'inHg' : 'hPa'; } catch (e) { return 'hPa'; } }

  /* ------------------------------------------------------------- alert banner */
  var SEVERE = ['tornado', 'hurricane', 'typhoon', 'extreme wind', 'flash flood',
    'severe thunderstorm', 'ice storm', 'blizzard', 'tsunami'];
  var COLDISH = ['freeze', 'frost', 'cold weather', 'wind chill', 'hard freeze'];

  function bannerClass(text) {
    var t = String(text || '').toLowerCase();
    for (var i = 0; i < SEVERE.length; i++) if (t.indexOf(SEVERE[i]) >= 0) return '';
    for (var j = 0; j < COLDISH.length; j++) if (t.indexOf(COLDISH[j]) >= 0) return 'cold';
    return 'warn';
  }

  function bodyPad() {
    var bar = $('wxAlert');
    var on = bar && bar.style.display !== 'none';
    document.body.style.paddingTop = on ? (bar.offsetHeight || 34) + 'px' : '';
  }

  function hideBanner(sig) {
    try { localStorage.setItem(HIDE_KEY, sig || ''); } catch (e) {}
    var bar = $('wxAlert'), t = $('wxAlertTxt');
    if (t) { t.textContent = ''; t.className = ''; }
    if (bar) { bar.style.display = 'none'; bar.className = 'wx-alert'; }
    bodyPad();
  }

  function showBanner(text, sig) {
    var bar = $('wxAlert'), t = $('wxAlertTxt'), ico = $('wxAlertIco');
    if (!bar || !t) return;
    var remembered = '';
    try { remembered = localStorage.getItem(HIDE_KEY) || ''; } catch (e) {}
    if (sig && remembered === sig) { hideBanner(sig); return; }
    lastSig = sig || text;
    bar.className = 'wx-alert ' + bannerClass(text);
    if (ico) ico.textContent = /tornado|hurricane|typhoon/i.test(text) ? '\uD83C\uDF00'
      : /flood|rain/i.test(text) ? '\uD83C\uDF27'
      : /snow|ice|frost|freeze/i.test(text) ? '\u2744'
      : /wind/i.test(text) ? '\uD83D\uDCA8'
      : /thunder|storm/i.test(text) ? '\u26C8' : '\u26A0';
    t.textContent = text;
    t.className = text.length > 46 ? 'roll' : '';
    bar.style.display = 'flex';
    bodyPad();
    window.setTimeout(bodyPad, 60);
  }

  /* ------------------------------------------- warnings derived from the data */
  function derivedWarnings(d) {
    var out = [], day = d.daily || {}, now = new Date();
    var codes = day.weather_code || [], tmin = day.temperature_2m_min || [];
    var snow = day.precipitation_sum || [], gust = day.wind_gusts_10m_max || [];
    var isThunder = function (c) { return c === 95 || c === 96 || c === 99 || c === 17 || c === 29; };
    var isSnow = function (c) { return c === 71 || c === 73 || c === 75 || c === 77 || c === 85 || c === 86; };

    for (var i = 0; i < Math.min(2, codes.length); i++) {
      var when = i === 0 ? 'today' : 'tomorrow';
      if (isThunder(codes[i])) out.push({ k: 2, t: 'Thunderstorms ' + when });
      if (isSnow(codes[i])) out.push({ k: 2, t: 'Snow ' + when + ' (' + Math.round(snow[i] || 0) + ' mm)' });
      var g = num(gust[i]);
      if (g !== null && g >= 60) out.push({ k: 2, t: 'High wind ' + when + ' \u2014 gusts to ' + Math.round(g * 0.621371) + ' mph' });
      var lo = num(tmin[i]);
      if (lo !== null && lo <= 0) out.push({ k: 3, t: 'Freeze ' + (i === 0 ? 'tonight' : 'tomorrow night') + ' \u2014 low ' + fmtT(lo, false) + (window.unitSym ? window.unitSym() : '\u00b0C') });
      else if (lo !== null && lo <= 2) out.push({ k: 3, t: 'Frost possible ' + when + ' night \u2014 low ' + fmtT(lo, false) + (window.unitSym ? window.unitSym() : '\u00b0C') });
    }
    return out;
  }

  /* --------------------------------------------------------------- NWS alerts */
  function fetchAlerts(lat, lon, done) {
    var url = 'https://api.weather.gov/alerts/active?point=' + (+lat).toFixed(4) + ',' + (+lon).toFixed(4);
    var finished = false;
    function finish(list) { if (!finished) { finished = true; done(list || []); } }
    function viaProxy() {
      fetch('/api/proxy?u=' + encodeURIComponent(url), { cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(function (t) { finish(parseAlerts(t)); })
        .catch(function () { finish([]); });
    }
    try {
      fetch(url, { cache: 'no-store', headers: { 'Accept': 'application/geo+json' } })
        .then(function (r) {
          if (!r.ok) throw new Error('http ' + r.status);
          return r.text();
        })
        .then(function (t) { finish(parseAlerts(t)); })
        .catch(viaProxy);
    } catch (e) { viaProxy(); }
  }

  function parseAlerts(txt) {
    try {
      var j = JSON.parse(txt);
      var f = (j && j.features) || [], out = [];
      for (var i = 0; i < f.length; i++) {
        var p = f[i].properties || {};
        if (!p.event) continue;
        out.push({
          event: p.event,
          severity: p.severity || '',
          headline: p.headline || p.event,
          ends: p.ends || p.expires || ''
        });
      }
      return out;
    } catch (e) { return []; }
  }

  /* ----------------------------------------------------------- hourly strip */
  function renderHourly(d) {
    var host = $('wxHourly');
    if (!host) return;
    var h = d.hourly || {};
    if (!h.time || !h.time.length) { host.innerHTML = ''; return; }
    var now = Date.now(), start = 0;
    for (var i = 0; i < h.time.length; i++) {
      var tt = new Date(h.time[i]).getTime();
      if (tt >= now - 1800000) { start = i; break; }
    }
    /* WX_ICONS is declared with `const` in index.html, so it is a lexical global
       and NOT a property of window - reading window.WX_ICONS gave {} and every
       hour showed a dot instead of a weather icon */
    var icons = (typeof WX_ICONS !== 'undefined' ? WX_ICONS : (window.WX_ICONS || {}));
    var html = '';
    for (var k = start; k < Math.min(start + 24, h.time.length); k++) {
      var t = new Date(h.time[k]);
      var hh = t.getHours();
      var lbl = (k === start) ? 'now' : ((hh % 12 === 0 ? 12 : hh % 12) + (hh < 12 ? 'a' : 'p'));
      var code = (h.weather_code || [])[k];
      var temp = (h.temperature_2m || [])[k];
      var pp = (h.precipitation_probability || [])[k];
      var tv = (typeof window.fmtTemp === 'function') ? window.fmtTemp(temp, false) : Math.round(temp);
      html += '<div class="wx-hour' + (k === start ? ' now' : '') + '">'
        + '<div class="h-t">' + lbl + '</div>'
        + '<div class="h-i">' + (icons[code] || '\u00b7') + '</div>'
        + '<div class="h-d">' + tv + '</div>'
        + '<div class="h-p">' + (pp !== null && pp !== undefined ? pp + '%' : '') + '</div>'
        + '</div>';
    }
    host.innerHTML = html;
  }

  /* ---------------------------------------------------- rain in the next hours */
  function renderRainNow(d) {
    var box = $('wxRainNow');
    if (!box) return;
    var m = d.minutely_15 || {};
    var times = m.time || [], prec = m.precipitation || [];
    var msg = '', wet = false;
    if (times.length) {
      var now = Date.now(), startMin = -1, firstWet = -1;
      for (var i = 0; i < times.length; i++) {
        var tt = new Date(times[i]).getTime();
        if (tt + 900000 < now) continue;
        if (startMin < 0) startMin = i;
        if ((+prec[i] || 0) >= 0.05) { firstWet = i; break; }
      }
      if (firstWet >= 0) {
        var mins = Math.max(0, Math.round((new Date(times[firstWet]).getTime() - now) / 60000));
        msg = mins <= 15 ? 'Rain starting now' : ('Rain in about ' + mins + ' min');
        wet = true;
        var total = 0;
        for (var j = firstWet; j < times.length; j++) total += (+prec[j] || 0);
        if (total > 0) msg += ' \u00b7 ' + fmtR(total) + ' expected';
      } else {
        msg = 'No rain in the next couple of hours';
      }
    }
    if (!msg) { box.style.display = 'none'; return; }
    box.textContent = msg;
    box.className = 'wx-rainnow' + (wet ? ' wet' : '');
    box.style.display = '';
  }

  /* ------------------------------------------- pressure trend + wind arrow */
  function renderTrends(d) {
    var h = d.hourly || {}, cur = d.current || {};
    var el = $('wxPress');
    if (el) {
      var p = num(cur.pressure_msl), kind = '', diff = null;
      if (h.pressure_msl && h.time && h.time.length) {
        var now = Date.now(), idx = -1;
        for (var i = 0; i < h.time.length; i++) {
          if (new Date(h.time[i]).getTime() <= now) idx = i; else break;
        }
        if (idx >= 0) {
          var back = Math.max(0, idx - 3);                 /* three hours ago */
          var p0 = num(h.pressure_msl[back]);
          if (p !== null && p0 !== null) diff = p - p0;
        }
      }
      /* if the current block has no pressure, take it from the hourly series */
      if (p === null && h.pressure_msl && h.pressure_msl.length) {
        var nn = Date.now(), ix = -1;
        for (var q = 0; q < h.time.length; q++) { if (new Date(h.time[q]).getTime() <= nn) ix = q; else break; }
        if (ix >= 0) p = num(h.pressure_msl[ix]);
      }
      if (p !== null) {
        if (diff === null) kind = '';
        else if (diff > 1.2) kind = ' \u2191 rising';
        else if (diff < -1.2) kind = ' \u2193 falling';
        else kind = ' \u2192 steady';
        el.textContent = fmtP(p) + kind;
        el.title = 'Pressure now, and the change over the last 3 hours';
      } else {
        el.textContent = 'n/a';
      }
    }
    /* the wind arrow points the way the wind is GOING (meteorological +180) */
    var dir = num(cur.wind_direction_10m);
    var arrows = document.querySelectorAll('.wind-arrow');
    for (var k = 0; k < arrows.length; k++) {
      arrows[k].style.transform = 'rotate(' + (dir === null ? 0 : dir + 180) + 'deg)';
    }
  }

  /* ------------------------------------------------------------ daily log */
  function logLoad() {
    try { var a = JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function logSave(a) { try { localStorage.setItem(LOG_KEY, JSON.stringify(a.slice(-LOG_MAX))); } catch (e) {} }

  function logAppend(d) {
    var day = d.daily || {}, cur = d.current || {};
    var t = (day.time || [])[0];
    if (!t) return;
    var city = '';
    try { city = (typeof wxPlace !== 'undefined' && wxPlace && wxPlace.name) ? wxPlace.name : ''; } catch (e) {}
    var rec = {
      d: t,
      c: city,
      lo: Math.round(num(day.temperature_2m_min && day.temperature_2m_min[0]) || 0),
      hi: Math.round(num(day.temperature_2m_max && day.temperature_2m_max[0]) || 0),
      p: +((day.precipitation_sum && day.precipitation_sum[0]) || 0).toFixed(2),
      code: (day.weather_code || [])[0]
    };
    var a = logLoad(), hit = -1;
    for (var i = 0; i < a.length; i++) if (a[i].d === rec.d && a[i].c === rec.c) { hit = i; break; }
    if (hit >= 0) a[hit] = rec; else a.push(rec);
    logSave(a);
    renderLog(a);
  }

  function renderLog(a) {
    var box = $('wxLog');
    if (!box) return;
    a = a || logLoad();
    if (!a.length) { box.style.display = 'none'; return; }
    var last = a.slice(-7).reverse();
    var today = new Date().toISOString().slice(0, 10);
    var WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var html = '<h4>Recorded days · ' + a.length + ' kept</h4>'
      + '<div class="lg-row lg-head">'
      + '<span>Day</span><span>Place</span>'
      + '<span>High / Low</span><span>Rain</span></div>';
    for (var i = 0; i < last.length; i++) {
      var r = last[i];
      var lab = r.d;
      try {
        var dt = new Date(r.d + 'T12:00:00');
        lab = (r.d === today) ? 'Today' : WD[dt.getDay()] + ' ' + dt.getDate();
      } catch (e) {}
      var place = r.c ? r.c.split(',')[0] : '—';
      html += '<div class="lg-row">'
        + '<span>' + lab + '</span>'
        + '<span class="lg-place">' + place + '</span>'
        + '<b>' + fmtT(r.hi, false) + '° / ' + fmtT(r.lo, false) + '°</b>'
        + '<span>' + (r.p ? fmtR(r.p) : '—') + '</span></div>';
    }
    html += '<div class="lg-units">Units: ' + unitTxt() + ' · ' + unitRain()
      + ' · change them with the buttons under ⚙️</div>';
    box.innerHTML = html;
    box.style.display = '';
  }

  /* --------------------------------------------------------- home widget */
  function renderHome(d) {
    var cur = d.current || {}, day = d.daily || {};
    var t = num(cur.temperature_2m);
    var code = cur.weather_code;
    var icons = (typeof WX_ICONS !== 'undefined' ? WX_ICONS : (window.WX_ICONS || {}));
    var set = function (id, v) { var e = $(id); if (e) e.textContent = v; };
    if (t !== null) set('homeWxTemp', (typeof window.fmtTemp === 'function') ? window.fmtTemp(t, false) + '\u00b0' : Math.round(t) + '\u00b0');
    set('homeWxCond', (window.WX_CODES && window.WX_CODES[code]) ? window.WX_CODES[code] : 'Current conditions');
    set('homeWxIco', icons[code] || '\uD83C\uDF24\uFE0F');
    try {
      if (typeof wxPlace !== 'undefined' && wxPlace) set('homeWxCity', wxPlace.name || '');
    } catch (e) {}
    var hi = num(day.temperature_2m_max && day.temperature_2m_max[0]);
    var lo = num(day.temperature_2m_min && day.temperature_2m_min[0]);
    /* the high and low were printed as raw Celsius, so the card showed the
       current temperature in Fahrenheit and the day's range in Celsius */
    if (hi !== null && lo !== null && typeof window.fmtTemp === 'function') {
      set('homeWxHiLo', window.fmtTemp(hi, false) + '\u00b0 / ' + window.fmtTemp(lo, false) + '\u00b0');
    }
  }

  /* ---------------------------------------------------------------- wiring */
  function seen(d) {
    try {
      renderHourly(d);
      renderRainNow(d);
      renderTrends(d);
      logAppend(d);
      renderHome(d);
    } catch (e) { }

    /* 1. warnings we can work out from the forecast show IMMEDIATELY - no waiting
          for the network, so a freeze or a thunderstorm line appears at once */
    var der = derivedWarnings(d);
    function paint(extra) {
      var items = [], sig = [], seenKeys = {};
      var add = function (o, key) {
        if (seenKeys[key]) return;
        seenKeys[key] = 1;
        items.push(o);
        sig.push(key);
      };
      for (var i = 0; i < (extra || []).length; i++) {
        add({ k: /extreme|severe/i.test(extra[i].severity) ? 1 : 2, t: extra[i].event }, extra[i].event);
      }
      for (var j = 0; j < der.length; j++) add(der[j], der[j].t);
      if (!items.length) { hideBanner(''); return; }
      items.sort(function (a, b) { return a.k - b.k; });
      showBanner(items.map(function (x) { return x.t; }).join('  \u2022  '), sig.join('|'));
    }
    paint([]);

    /* the very first payload after an update can predate the new fields -
       refresh once so pressure / hourly are actually present */
    var stale = !d.hourly || !d.current || d.current.pressure_msl === undefined;
    if (stale && !seen._refreshed) {
      seen._refreshed = 1;
      try { wxLoaded = false; loadWeather(); } catch (e) {}
    }

    /* 2. then fold in the official NWS alerts when they arrive */
    var lat = null, lon = null;
    try { lat = wxPlace.lat; lon = wxPlace.lon; } catch (e) { }
    if (lat === null || lon === null) return;
    fetchAlerts(lat, lon, function (list) { paint(list); });
  }

  /* fold into the existing render pipeline */
  var prev = window.renderWeather;
  window.renderWeather = function (d) {
    if (typeof prev === 'function') prev(d);
    if (d) seen(d);
  };
  try { renderWeather = window.renderWeather; } catch (e) { }

  /* The weather view's key is 'wx'. Calling setView('weather') matched no panel,
     so every view was hidden and the screen went blank - that is what the
     banner's Details button did. */
  function openWeatherView() {
    try { setView('wx'); } catch (e) {}
    try { wxLoaded = false; loadWeather(); } catch (e) {}
    try {
      var v = document.getElementById('wxView');
      if (v && v.scrollTo) v.scrollTo(0, 0);
      window.scrollTo(0, 0);
    } catch (e) {}
  }
  window.openWeatherView = openWeatherView;

  /* banner buttons */
  function boot() {
    var x = $('wxAlertX'), go = $('wxAlertGo');
    if (x) x.onclick = function () {
      hideBanner(lastSig || 'hidden');
      try { toast('Alert hidden until the warning changes'); } catch (e) {}
    };
    if (go) go.onclick = function () {
      openWeatherView();
    };
    var home = $('homeWx');
    if (home) home.onclick = function () { openWeatherView(); };
    try { renderLog(); } catch (e) {}
    /* if a forecast is already in memory (warm start), use it */
    /* wxLast is declared with `let` in index.html, so it is NOT window.wxLast -
       reading window.wxLast always gave undefined */
    try { if (typeof wxLast !== 'undefined' && wxLast) seen(wxLast); } catch (e) {}
    /* the home widget used to sit on "Weather loading…" until the Weather tab had
       been opened once, because nothing fetched at startup. Fetch once, quietly. */
    try {
      var haveWx = false;
      try { haveWx = (typeof wxLast !== 'undefined' && !!wxLast); } catch (e) {}
      if (!haveWx && typeof Bridge !== 'undefined' && Bridge.fetchWeather) {
        window.setTimeout(function () { try { loadWeather(); } catch (e) {} }, 1200);
      }
    } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.wxPlusSeen = seen;
  window.wxPlusParseAlerts = parseAlerts;      /* test hook */
  window.wxPlusDerived = derivedWarnings;      /* test hook */
})();


/* optional OpenWeatherMap key: enables dense temperature tiles on the temp map */
(function () {
  function wire() {
    var inp = document.getElementById('owmKey'), btn = document.getElementById('owmSave');
    if (!inp || !btn || btn._wired) return;
    btn._wired = true;
    try { inp.value = localStorage.getItem('wr_owm_key') || ''; } catch (e) {}
    /* Colour strength of the temperature field.  The three buttons were
       not enough - "strong" was still not strong enough - so there is a
       SLIDER now that goes from clear to full strength, and the buttons
       are kept as quick presets that move the slider. */
    try {
      var tints = [['soft', 'Soft'], ['norm', 'Normal'], ['strong', 'Strong']];
      var PRESET = { soft: 42, norm: 68, strong: 92 };
      var row = document.createElement('div');
      row.className = 'wx-tint';

      var tlab = document.createElement('span');
      tlab.className = 'tlab';
      tlab.textContent = 'Colour strength';
      row.appendChild(tlab);

      var slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'wx-tint-slider';
      slider.min = '0'; slider.max = '100'; slider.step = '1';
      slider.title = 'drag for the colour strength';
      row.appendChild(slider);

      var val = document.createElement('span');
      val.className = 'wx-tint-val';
      row.appendChild(val);

      var btns = document.createElement('span');
      btns.className = 'wx-tint-btns';
      row.appendChild(btns);

      function paintVal(v) {
        val.textContent = Math.round(v) + '%';
      }
      function applyTint(mode) {
        document.body.classList.remove('wx-owm-soft', 'wx-owm-strong');
        if (mode === 'soft') document.body.classList.add('wx-owm-soft');
        if (mode === 'strong') document.body.classList.add('wx-owm-strong');
        Array.prototype.forEach.call(btns.children, function (c) {
          c.classList.toggle('on', c.getAttribute('data-tint') === mode);
        });
        localStorage.setItem('wr_owm_tint', mode);
      }
      /* the slider is the real control - it changes how strong the
         colour field is, and the OWM tiles follow it too */
      function applyStrength(v, fromButton) {
        v = Math.max(0, Math.min(100, Math.round(v)));
        slider.value = String(v);
        paintVal(v);
        localStorage.setItem('wr_wx_strength', String(v));
        document.body.classList.remove('wx-owm-soft', 'wx-owm-strong');
        if (v <= 45) document.body.classList.add('wx-owm-soft');
        else if (v >= 88) document.body.classList.add('wx-owm-strong');
        if (!fromButton) {
          Array.prototype.forEach.call(btns.children, function (c) {
            c.classList.remove('on');
          });
        }
        try {
          if (window.WXM && typeof WXM.applyTempTint === 'function') WXM.applyTempTint(v);
        } catch (e) {}
      }
      slider.addEventListener('input', function () { applyStrength(+slider.value, false); });
      slider.addEventListener('change', function () { applyStrength(+slider.value, false); });
      tints.forEach(function (pair) {
        var b2 = document.createElement('button');
        b2.type = 'button'; b2.textContent = pair[1]; b2.setAttribute('data-tint', pair[0]);
        b2.onclick = function () {
          applyTint(pair[0]);
          applyStrength(PRESET[pair[0]], true);
        };
        btns.appendChild(b2);
      });
      /* the buttons go on their OWN row under the key box - squeezed in
         next to it they were too small to read or tap */
      if (inp && inp.parentNode) {
        var holder = inp.parentNode.parentNode;
        if (holder) {
          var wrap = document.createElement('div');
          wrap.className = 'wx-tintrow';
          wrap.appendChild(row);
          holder.insertBefore(wrap, inp.parentNode.nextSibling);
        } else {
          inp.parentNode.insertBefore(row, inp.nextSibling);
        }
      }
      var startMode = localStorage.getItem('wr_owm_tint') || 'strong';
      applyTint(startMode);
      var startV = parseFloat(localStorage.getItem('wr_wx_strength'));
      if (isNaN(startV)) startV = PRESET[startMode] !== undefined ? PRESET[startMode] : 92;
      applyStrength(startV, true);
    } catch (e) {}

    btn.onclick = function () {
      var k = (inp.value || '').trim();
      try { k ? localStorage.setItem('wr_owm_key', k) : localStorage.removeItem('wr_owm_key'); } catch (e) {}
      if (!k) {
        btn.textContent = 'Cleared';
        window.setTimeout(function () { btn.textContent = 'Use tiles'; }, 1800);
        try { if (window.WXM) WXM.open('temp'); } catch (e) {}
        return;
      }
      /* test the key with ONE tile before claiming anything */
      btn.disabled = true; btn.textContent = 'Checking\u2026';
      var note = document.getElementById('wxTempNote');
      fetch('https://tile.openweathermap.org/map/temp_new/2/1/2.png?appid=' + encodeURIComponent(k),
            { cache: 'no-store' })
        .then(function (r) {
          if (r.ok) {
            btn.textContent = 'Saved \u2713'; btn.disabled = false;
            if (note) note.textContent = 'Key works \u2014 tiles loading';
            try { if (window.WXM) WXM.open('temp'); } catch (e) {}
            window.setTimeout(function () { btn.textContent = 'Use tiles'; }, 2500);
          } else {
            var why = r.status === 401 ? 'key not active yet (up to an hour)'
                    : r.status === 429 ? 'key over its minute limit'
                    : 'HTTP ' + r.status;
            btn.textContent = 'Key problem'; btn.disabled = false;
            if (note) note.textContent = 'OpenWeatherMap: ' + why;
            window.setTimeout(function () { btn.textContent = 'Use tiles'; }, 4000);
          }
        })
        .catch(function () {
          btn.textContent = 'No connection'; btn.disabled = false;
          if (note) note.textContent = 'Could not reach the tile server';
          window.setTimeout(function () { btn.textContent = 'Use tiles'; }, 3000);
        });
    };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
  window.setTimeout(wire, 2500);
})();
