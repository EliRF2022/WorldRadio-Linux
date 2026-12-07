/* WorldRadio - native weather maps (wxmap.js)
 *
 * Replaces the three Windy iframes with our own Leaflet maps:
 *   radar  - RainViewer tiles, animated, with a time label and opacity slider
 *   temp   - Open-Meteo temperature grid drawn as coloured dots + legend
 *   clouds - Open-Meteo cloud-cover grid drawn as soft white blobs
 *
 * Both feeds are keyless and CORS-open, so nothing is proxied. Leaflet and the
 * OSM tiles are already bundled/used by the app's own map view.
 * ES5 only - the Fire TV and the old Note 3 run ancient WebViews.
 */
(function () {
  'use strict';
  if (!window.L) return;

  var WXM = window.WXM = {};
  var maps = {}, done = {}, layers = {};   /* layers per map kind */

  function $(id) { return document.getElementById(id); }
  function place() {
    try {
      return { lat: +wxPlace.lat, lon: +wxPlace.lon, name: wxPlace.name || '' };
    } catch (e) { return { lat: 39.5, lon: -96, name: '' }; }
  }
  function unitTxt() { try { return window.unitSym ? window.unitSym() : '\u00b0C'; } catch (e) { return '\u00b0C'; } }
  function fmtT(c, deg) {
    if (typeof window.fmtTemp === 'function') return window.fmtTemp(c, deg);
    return (c === null || c === undefined) ? '\u2014' : Math.round(c) + (deg === false ? '' : '\u00b0');
  }
  function col(c) {
    if (typeof window.tempColor === 'function') return window.tempColor(c);
    return c > 25 ? '#e05555' : c > 10 ? '#e0a055' : c > 0 ? '#54a0d8' : '#7f7fe0';
  }

  var ATTR = '&copy; OpenStreetMap';
  var TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

  function ensure(kind, divId, zoom) {
    var m = maps[kind];
    if (m) {
      var p = place(), c = m.getCenter();
      if (Math.abs(c.lat - p.lat) > 0.02 || Math.abs(c.lng - p.lon) > 0.02) {
        m.setView([p.lat, p.lon], m.getZoom(), { animate: false });
      }
      m.invalidateSize();
      return m;
    }
    var el = $(divId);
    if (!el) return null;
    m = L.map(el, { zoomControl: true, worldCopyJump: true, preferCanvas: true })
      .setView([place().lat, place().lon], zoom || 7);
    L.tileLayer(TILES, { maxZoom: 12, attribution: ATTR }).addTo(m);
    maps[kind] = m;
    /* a map created while its panel is hidden measures 0x0 */
    window.setTimeout(function () { try { m.invalidateSize(); } catch (e) {} }, 180);
    window.setTimeout(function () { try { m.invalidateSize(); } catch (e) {} }, 600);
    return m;
  }

  /* ------------------------------------------------------------------ radar */
  var radar = { frames: [], idx: 0, timer: null, layer: null, opacity: 80, playing: true, busy: false };

  function radarTime(t) {
    var el = $('wxRadarTime');
    if (!el) return;
    var d = new Date(t * 1000);
    var hh = d.getHours(), mm = d.getMinutes();
    el.textContent = (hh % 12 === 0 ? 12 : hh % 12) + ':' + (mm < 10 ? '0' + mm : mm) + (hh < 12 ? 'a' : 'p');
    var age = Math.round((Date.now() / 1000 - t) / 60);
    el.textContent += age > 2 ? ('  \u00b7  ' + age + ' min ago') : '  \u00b7  now';
  }

  function radarShow(i) {
    var m = maps.radar;
    if (!m || !radar.frames.length) return;
    radar.idx = (i + radar.frames.length) % radar.frames.length;
    var f = radar.frames[radar.idx];
    if (radar.layer) { try { m.removeLayer(radar.layer); } catch (e) {} }
    radar.layer = L.tileLayer(f.url, { opacity: radar.opacity / 100, maxZoom: 12, zIndex: 5 })
      .addTo(m);
    radarTime(f.t);
  }

  function radarPlay(on) {
    radar.playing = !!on;
    if (radar.timer) { window.clearInterval(radar.timer); radar.timer = null; }
    var b = $('wxRadarPlay');
    if (b) {
      b.textContent = radar.playing ? '\u23f8 Pause' : '\u25b6 Play';
      b.classList.toggle('on', radar.playing);
    }
    if (!radar.playing) return;
    radar.timer = window.setInterval(function () {
      if (!radar.frames.length) return;
      radarShow(radar.idx + 1);
    }, 650);
  }

  function radarLoad(force) {
    if (radar.busy) return;
    if (radar.frames.length && !force) { radarShow(radar.frames.length - 1); radarPlay(true); return; }
    radar.busy = true;
    var t = $('wxRadarTime');
    if (t) t.textContent = 'Loading radar\u2026';
    function ok(j) {
      var host = j.host || 'https://tilecache.rainviewer.com';
      var r = j.radar || {};
      var list = (r.past || []).concat(r.nowcast || []);
      if (!list.length) throw new Error('no frames');
      radar.frames = list.slice(-13).map(function (f) {
        return { t: f.time, url: host + f.path + '/256/{z}/{x}/{y}/2/1_1.png' };
      });
      radar.busy = false;
      radarShow(radar.frames.length - 1);
      radarPlay(radar.playing);
    }
    function fail() {
      radar.busy = false;
      var e = $('wxRadarTime');
      if (e) e.textContent = 'Radar unavailable \u2014 check the connection';
    }
    try {
      fetch('https://api.rainviewer.com/public/weather-maps.json', { cache: 'no-store' })
        .then(function (r) { return r.json(); }).then(ok).catch(fail);
    } catch (e) { fail(); }
  }

  /* ------------------------------------------------------ temp / cloud grid */
  var gridCache = {};

  function gridPoints(m) {
    var c = m.getCenter(), z = m.getZoom();
    var span = z >= 8 ? 3.5 : (z >= 6 ? 7 : 14);        /* half-span in degrees lat */
    var spanLon = span * 1.4;
    var n = 15;
    var lats = [], lons = [];
    for (var i = 0; i < n; i++) {
      for (var j = 0; j < n; j++) {
        lats.push(+(c.lat - span + (2 * span) * i / (n - 1)).toFixed(2));
        lons.push(+(c.lng - spanLon + (2 * spanLon) * j / (n - 1)).toFixed(2));
      }
    }
    return { lats: lats, lons: lons, n: n, z: z };
  }

  function loadGrid(kind, force) {
    var m = maps[kind];
    if (!m) return;
    var g = gridPoints(m);
    var key = kind + ':' + g.lats[0].toFixed(0) + ',' + g.lons[0].toFixed(0) + ':' + g.lats[g.lats.length - 1].toFixed(0) + ':' + g.z;
    var now = Date.now();
    if (!force && gridCache[key] && now - gridCache[key].at < 600000) {
      drawGrid(kind, gridCache[key].data, g);
      return;
    }
    var lab = $(kind === 'temp' ? 'wxTempNow' : 'wxCloudsNow');
    if (lab) lab.textContent = 'Loading\u2026';
    var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + g.lats.join(',') +
      '&longitude=' + g.lons.join(',') + '&current=temperature_2m,cloud_cover&timezone=auto';
    fetch(url, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var arr = Array.isArray(d) ? d : [d];
        gridCache[key] = { at: Date.now(), data: arr };
        drawGrid(kind, arr, g);
      })
      .catch(function () {
        if (lab) lab.textContent = 'Data unavailable \u2014 check the connection';
      });
  }

  function drawGrid(kind, arr, g) {
    var m = maps[kind];
    if (!m) return;
    if (kind === 'temp' && layers.temp) { try { m.removeLayer(layers.temp); } catch (e) {} }
    if (kind === 'clouds' && layers.clouds) { try { m.removeLayer(layers.clouds); } catch (e) {} }
    var group = L.layerGroup().addTo(m);
    layers[kind] = group;

    var lo = null, hi = null, tempSum = 0, cnt = 0;
    for (var i = 0; i < arr.length; i++) {
      var cur = (arr[i] && arr[i].current) || {};
      var lat = +g.lats[i], lon = +g.lons[i];
      if (kind === 'temp') {
        var t = cur.temperature_2m;
        if (t === null || t === undefined) continue;
        tempSum += t; cnt++;
        if (lo === null || t < lo) lo = t;
        if (hi === null || t > hi) hi = t;
        var big = g.z >= 7;
        L.circleMarker([lat, lon], {
          radius: big ? 11 : 8, stroke: false, fillColor: col(t),
          fillOpacity: 0.82, interactive: true
        }).bindTooltip(fmtT(t, false) + ' ' + unitTxt(), { direction: 'top' }).addTo(group);
        /* numbers only where they can be read */
        if (big && (i % 2 === 0)) {
          L.marker([lat, lon], {
            interactive: false, keyboard: false,
            icon: L.divIcon({ className: 'wxm-num', html: fmtT(t, false), iconSize: [26, 12] })
          }).addTo(group);
        }
      } else {
        var cc = cur.cloud_cover;
        if (cc === null || cc === undefined) continue;
        L.circleMarker([lat, lon], {
          radius: g.z >= 7 ? 16 : 12, stroke: false,
          fillColor: '#eaf4ff', fillOpacity: 0.06 + (cc / 100) * 0.62, interactive: true
        }).bindTooltip(cc + '% cloud', { direction: 'top' }).addTo(group);
      }
    }

    if (kind === 'temp') {
      var lab = $('wxTempNow');
      if (lab) {
        lab.textContent = cnt
          ? ('from ' + fmtT(lo) + ' to ' + fmtT(hi) + ' \u00b7 ' + cnt + ' points')
          : 'No data for this area';
      }
      legendTemp(lo, hi);
    } else {
      var cl = $('wxCloudsNow');
      if (cl) cl.textContent = 'Cloud cover over this area';
      legendClouds();
    }
  }

  /* ---------------------------------------------------------------- legends */
  function legendTemp(lo, hi) {
    var el = $('wxTempLegend');
    if (!el) return;
    var stops = [-20, -10, 0, 10, 20, 30, 40], out = '';
    for (var i = 0; i < stops.length; i++) {
      out += '<span class="wxm-sw" style="background:' + col(stops[i]) + '"></span>';
    }
    el.innerHTML = '<div class="wxm-scale">' + out + '</div>'
      + '<div class="wxm-scale-t">' + stops.map(function (s) { return fmtT(s, false); }).join(' \u00b7 ')
      + ' ' + unitTxt() + '</div>';
  }
  function legendClouds() {
    var el = $('wxCloudsLegend');
    if (!el) return;
    el.innerHTML = '<div class="wxm-scale wxm-cloud"></div>'
      + '<div class="wxm-scale-t">clear &rarr; overcast (0\u2013100%)</div>';
  }

  /* ------------------------------------------------------------------- open */
  WXM.open = function (kind) {
    if (kind === 'radar') {
      if (!ensure('radar', 'wxRadarMap', 7)) return;
      radarLoad(maps.radar && !done.radar ? true : false);
      done.radar = true;
      radarPlay(radar.playing);
      return;
    }
    if (kind === 'temp' || kind === 'clouds') {
      var id = kind === 'temp' ? 'wxTempMap' : 'wxCloudsMap';
      if (!ensure(kind, id, 6)) return;
      loadGrid(kind, !done[kind]);
      done[kind] = true;
    }
  };

  /* refresh when the city changes while a map tab is open */
  WXM.placeChanged = function () {
    if (maps.radar && radar.frames.length) {
      var p = place();
      maps.radar.setView([p.lat, p.lon], maps.radar.getZoom(), { animate: false });
    }
    if (document.getElementById('wxTempTab') && document.getElementById('wxTempTab').style.display !== 'none') loadGrid('temp', true);
    if (document.getElementById('wxCloudsTab') && document.getElementById('wxCloudsTab').style.display !== 'none') loadGrid('clouds', true);
  };

  function boot() {
    var play = $('wxRadarPlay'), op = $('wxRadarOp'), rf = $('wxRadarRefresh');
    if (play) play.onclick = function () { radarPlay(!radar.playing); };
    if (op) op.oninput = function () {
      radar.opacity = +op.value;
      if (radar.layer) radar.layer.setOpacity(radar.opacity / 100);
    };
    if (rf) rf.onclick = function () { radarLoad(true); };
    var tr = $('wxTempRefresh'), cr = $('wxCloudsRefresh');
    if (tr) tr.onclick = function () { loadGrid('temp', true); };
    if (cr) cr.onclick = function () { loadGrid('clouds', true); };
    legendTemp(-20, 40);
    legendClouds();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
