/* WorldRadio - native weather maps (wxmap.js)
 *
 * Replaces the three Windy iframes with our own Leaflet maps:
 *   radar  - RainViewer tiles, animated, with a time label and opacity slider
 *   temp   - Open-Meteo temperature drawn as a smooth colour field covering the
 *            whole visible area (Windy-style raster, not dots) + legend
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
  /* the temperature map uses a DARK basemap with place labels drawn ABOVE the
     colour field, the way Windy does it - over a white basemap the field turns
     to pastel and the place names disappear under it */
  /* CARTO's basemaps are now API-key gated (they answer with "API KEY REQUIRED"
     stamped over the tile), so labels come from Esri's ArcGIS reference layer,
     which is keyless, transparent and carries no watermark */
  var LABEL_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}';
  /* the same canvas without the place names - the temperature field sits on this */
  var CANVAS_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';
  var ESRI_ATTR = ' &copy; Esri';
  var GEO_STATES = 'https://raw.githubusercontent.com/PublicaMundi/MappingAPI/master/data/geojson/us-states.json';
  var GEO_WORLD = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_admin_0_countries.geojson';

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
    if (kind === 'temp') {
      /* no place names on the field: the grey canvas instead of the labelled
         street map, so the colours are the only thing on top */
      L.tileLayer(CANVAS_TILES, { maxZoom: 12, attribution: ATTR + ESRI_ATTR }).addTo(m);
      /* the field sits in the normal overlay pane; borders and place names need
         to sit ABOVE it, so they get their own panes */
      m.createPane('wxBorders'); m.getPane('wxBorders').style.zIndex = 420;
      m.getPane('wxBorders').style.pointerEvents = 'none';
      m.createPane('wxLabels'); m.getPane('wxLabels').style.zIndex = 450;
      m.getPane('wxLabels').style.pointerEvents = 'none';
      /* the reference labels are thin white text; over a bright field they vanish
         unless they get a dark halo (Windy's labels are white on black casing) */
      m.getPane('wxLabels').style.filter =
        'drop-shadow(0 0 1px #000) drop-shadow(0 0 1px #000) drop-shadow(0 1px 2px rgba(0,0,0,.95))';
      loadBorders(m);
      /* readout under the cursor: the temperature at the pointer, on the whole
         world as well as zoomed in. One point per move, cached, debounced. */
      (function () {
        var tip = document.createElement('div');
        tip.style.cssText = 'display:none;position:absolute;transform:translate(-50%,-100%);'
          + 'background:rgba(8,12,20,.92);color:#fff;padding:3px 7px;border-radius:5px;'
          + 'font:11px/1.35 system-ui,sans-serif;white-space:nowrap;pointer-events:none;'
          + 'border:1px solid rgba(255,255,255,.28);z-index:600';
        el.appendChild(tip);
        var hc = new Map(), ht = null, hcReq = null, tll = null;
        function ask(lat, lon, cb) {
          var k = lat.toFixed(1) + ',' + lon.toFixed(1);
          if (hc.has(k)) return cb(hc.get(k));
          if (hcReq) { try { hcReq.abort(); } catch (e) {} }
          hcReq = new AbortController();
          var u = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat.toFixed(3)
                + '&longitude=' + lon.toFixed(3) + '&current=temperature_2m&timezone=auto';
          fetch(u, { cache: 'no-store', signal: hcReq.signal }).then(function (r) { return r.json(); })
            .then(function (d) {
              var c = (d && d.current) || {};
              var t = c.temperature_2m;
              if (t === null || t === undefined || !isFinite(t)) return;
              hc.set(k, t);
              if (hc.size > 300) hc.delete(hc.keys().next().value);
              cb(t);
            }).catch(function () {});
        }
        m.on('mousemove', function (e) {
          tll = e.latlng;
          tll.lng = ((tll.lng + 540) % 360) - 180;
          tip.style.display = 'block';
          var w = m.getContainer().clientWidth;
          tip.style.left = Math.min(e.containerPoint.x + 14, w - 170) + 'px';
          tip.style.top = (e.containerPoint.y - 14) + 'px';
          tip.innerHTML = tll.lat.toFixed(1) + '\u00b0 ' + (tll.lng >= 0 ? 'E' : 'W')
            + Math.abs(tll.lng).toFixed(1) + '  \u00b7  <b>\u2026</b>';
          var lat = tll.lat, lon = tll.lng;
          if (ht) clearTimeout(ht);
          ht = setTimeout(function () {
            ask(lat, lon, function (t) {
              if (!tll || Math.abs(tll.lat - lat) > 0.05 || Math.abs(tll.lng - lon) > 0.05) return;
              tip.innerHTML = lat.toFixed(1) + '\u00b0 ' + (lon >= 0 ? 'E' : 'W') + Math.abs(lon).toFixed(1)
                + '  \u00b7  <b>' + fmtT(t) + '</b>';
            });
          }, 140);
        });
        m.on('mouseout', function () { tip.style.display = 'none'; tll = null; });
        m.on('dragstart', function () { tip.style.display = 'none'; });
      })();
    } else {
      L.tileLayer(TILES, { maxZoom: 12, attribution: ATTR }).addTo(m);
    }
    maps[kind] = m;
    if (kind === 'temp') {
      /* a raster has to be re-sampled for the new view, otherwise the field
         stays over the old area when the map is dragged or zoomed */
      m.on('moveend', function () {
        window.clearTimeout(m._wxT);
        m._wxT = window.setTimeout(function () {
          var box = $(divId);
          if (!box || box.style.display === 'none') return;
          syncTempLayers();
          loadTempRaster(false);
        }, 700);
      });
    }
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

  /* clouds layer from OpenWeatherMap tiles - same key, one call per tile */
  function owmClouds(m) {
    var k = owmKey();
    if (!k) return false;
    if (layers.clouds) { try { m.removeLayer(layers.clouds); } catch (e) {} layers.clouds = null; }
    if (!m.getPane('wxOwm')) {
      var cp = m.createPane('wxOwm');
      cp.style.zIndex = 410;
      cp.style.pointerEvents = 'none';
    }
    layers.clouds = L.tileLayer(
      'https://tile.openweathermap.org/map/clouds_new/{z}/{x}/{y}.png?appid=' + encodeURIComponent(k),
      { maxZoom: 12, opacity: 0.95, pane: 'wxOwm', attribution: ' &copy; OpenWeatherMap' }
    ).addTo(m);
    var lab = $('wxCloudsNow'); if (lab) lab.textContent = 'Cloud cover tiles \u00b7 ' + clock();
    legendClouds();
    return true;
  }

  function loadGrid(kind, force) {
    var m = maps[kind];
    if (!m) return;
    if (kind === 'clouds' && owmClouds(m)) return;      /* real tiles when a key exists */
    var g = gridPoints(m);
    var key = (kind === 'temp')
      ? ('temp:' + g.nx + 'x' + g.ny + ':' + Math.round(g.south) + ',' + Math.round(g.west) +
         ':' + Math.round(g.north) + ',' + Math.round(g.east))
      : (kind + ':' + g.lats[0].toFixed(0) + ',' + g.lons[0].toFixed(0) + ':' + g.lats[g.lats.length - 1].toFixed(0) + ':' + g.z);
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

  /* ------------------------------------------------------- borders (states)
     Windy draws dark state/country lines over the colour field - without them a
     smooth field is unreadable because you cannot see where you are looking.
     Both files are keyless with CORS open, and cached so they cost one download
     ever (89 KB for US states, 840 KB for world countries). */
  var bordersLoading = false;

  function cachedGeo(key, url, cb) {
    var t = null;
    try { t = localStorage.getItem(key); } catch (e) {}
    if (t) {
      try { cb(JSON.parse(t)); return; } catch (e) { try { localStorage.removeItem(key); } catch (e2) {} }
    }
    fetch(url, { cache: 'force-cache' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        try { localStorage.setItem(key, JSON.stringify(j)); } catch (e) {}
        cb(j);
      })
      .catch(function () { cb(null); });
  }

  function loadBorders(m) {
    if (!m || bordersLoading) return;
    bordersLoading = true;
    var style = { color: '#05121b', weight: 0.9, opacity: 0.34, fill: false, interactive: false };
    cachedGeo('wr_geo_states_v1', GEO_STATES, function (j) {
      if (j && m) { try { L.geoJSON(j, { style: style, pane: 'wxBorders' }).addTo(m); } catch (e) {} }
    });
    cachedGeo('wr_geo_world_v1', GEO_WORLD, function (j) {
      if (j && m) { try { L.geoJSON(j, { style: style, pane: 'wxBorders' }).addTo(m); } catch (e) {} }
    });
  }

  /* ------------------------------------------------------ temperature raster
     Windy-style: one continuous colour field over the whole map, never dots.

     TWO layers, because Open-Meteo bills one API "call" per grid point (free
     tier: 600/minute but only 5,000/hour) and a layer that re-samples on every
     pan burns that in seconds:
       base   - the whole world on a 20x10 grid, kept for 3 hours. It is always
                on the map, so the view is never blank and zooming out is instant.
       refine - a 12x8-ish grid of just the area you are looking at, drawn on top
                when it arrives (at most one new area every 90 s, kept an hour).
     Both are painted into a tiny canvas, then scaled up with bilinear smoothing
     so the result is a smooth field instead of squares. */
  var TEMP_TTL = 60 * 60000, WORLD_TTL = 8 * 3600000;   /* world: 8 h (daily cap) */
  /* world base grid: 16 columns per 90-degree chunk, 32 rows, 4 chunks */
  var WORLD_NX = 16, WORLD_NY = 32, WORLD_CHUNKS = 4;
  /* the world is ONE grid: the four chunks side by side make 64x32, so a
     chunk fetched as 16x32 drops straight into its slice (same cell size). */
  var WORLD_WX = WORLD_CHUNKS * WORLD_NX, WORLD_WY = WORLD_NY;

  /* hourly budget for the whole-world field: TEMP_HOURLY_CAP points per hour,
     so a page left open overnight cannot burn the API's hourly limit */
  var tempHourAt = 0, tempHourUsed = 0;
  function tempSpend(n) {
    var now = Date.now();
    if (!tempHourAt || (now - tempHourAt) >= 3600000) { tempHourAt = now; tempHourUsed = 0; }
    if (tempHourUsed + n > TEMP_HOURLY_CAP) return false;
    tempHourUsed += n;
    return true;
  }
  var TEMP_MIN_GAP = 8000, TEMP_COOLDOWN = 300000;
  var TEMP_HOURLY_CAP = 60;                 /* refined fetches per hour (60 x 160 = 9,600 points) */
  var tempLastAt = 0, tempTimer = null, tempBusy = false, tempWatch = null;
  var tempBaseInfo = null, tempRefBox = null, baseBusy = false, baseTimer = null, worldLastAt = 0;   /* what is on screen */
  var tempCache = {};
  try { tempCache = JSON.parse(localStorage.getItem('wr_wxtemp_cache') || '{}') || {}; } catch (e) { tempCache = {}; }

  function tempKey(g) {
    return g.nx + 'x' + g.ny + ':' + Math.round(g.south) + ',' + Math.round(g.west) +
      ':' + Math.round(g.north) + ',' + Math.round(g.east);
  }
  function tempSave() {
    try {
      var keys = Object.keys(tempCache);
      if (keys.length > 14) {
        keys.sort(function (x, y) { return tempCache[x].at - tempCache[y].at; });
        while (keys.length > 14) delete tempCache[keys.shift()];
      }
      localStorage.setItem('wr_wxtemp_cache', JSON.stringify(tempCache));
    } catch (e) {}
  }
  function tempLabel(t) { var el = $('wxTempNow'); if (el) el.textContent = t; }

  /* Two translucent rasters on top of each other double up into a paler, edge-
     visible rectangle, so exactly one is on the map: the fine field whenever it
     covers the view, otherwise the coarse world field. */
  function syncTempLayers() {
    var m = maps.temp;
    if (!m) return;
    var b = m.getBounds(), ok = false;
    if (tempRefBox) {
      ok = b.getSouth() >= tempRefBox.south - 0.01 && b.getNorth() <= tempRefBox.north + 0.01 &&
           b.getWest() >= tempRefBox.west - 0.01 && b.getEast() <= tempRefBox.east + 0.01;
    }
    if (layers.tempRef && !m.hasLayer(layers.tempRef)) { if (ok) layers.tempRef.addTo(m); }
    if (layers.tempRef && !ok && m.hasLayer(layers.tempRef)) m.removeLayer(layers.tempRef);
    /* the numbers are samples of the FINE grid - over the coarse background they
       point at values the picture does not show, which reads as "the colours are
       wrong". They only appear while that grid is the one on screen. */
    if (layers.tempNums) {
      if (ok) { if (!m.hasLayer(layers.tempNums)) layers.tempNums.addTo(m); }
      else if (m.hasLayer(layers.tempNums)) m.removeLayer(layers.tempNums);
    }
    if (layers.temp) {
      if (ok) { if (m.hasLayer(layers.temp)) m.removeLayer(layers.temp); }
      else if (!m.hasLayer(layers.temp)) layers.temp.addTo(m);
    }
  }

  /* a grid over an explicit box, used for the whole-world base layer */
  function boxGrid(south, north, west, east, nx, ny) {
    var dLat = (north - south) / ny, dLon = (east - west) / nx;
    var lats = [], lons = [];
    for (var i = 0; i < ny; i++) {
      var la = north - dLat * (i + 0.5);
      for (var j = 0; j < nx; j++) {
        lats.push(+la.toFixed(2));
        lons.push(+(west + dLon * (j + 0.5)).toFixed(2));
      }
    }
    return { lats: lats, lons: lons, nx: nx, ny: ny, dLat: dLat, dLon: dLon,
             south: south, north: north, west: west, east: east };
  }

  function tempGrid(m) {
    var b = m.getBounds();
    var south = Math.max(-85, Math.min(85, b.getSouth()));
    var north = Math.max(-85, Math.min(85, b.getNorth()));
    var west = b.getWest(), east = b.getEast();
    while (west < -180) { west += 360; east += 360; }        /* worldCopyJump */
    if (east - west > 360) { west = -180; east = 180; }
    west = Math.max(-180, west); east = Math.min(180, east);
    if (north - south < 2) { var ml = (north + south) / 2; south = ml - 1; north = ml + 1; }
    if (east - west < 2) { var mo = (east + west) / 2; west = mo - 1; east = mo + 1; }

    /* pad the sampled box ~12% each way: a small pan then stays inside the
       field we already have instead of dropping back to the coarse world layer */
    var padLat = (north - south) * 0.25, padLon = (east - west) * 0.25;
    south = Math.max(-85, south - padLat); north = Math.min(85, north + padLat);
    west = Math.max(-180, west - padLon); east = Math.min(180, east + padLon);

    var nx = 16;
    var ny = Math.max(5, Math.min(10, Math.round(nx * (north - south) / (east - west))));
    /* samples sit at cell centres, so the image spans exactly this box - padding
       it made neighbouring world copies overlap and show a double-drawn seam */
    return boxGrid(south, north, west, east, nx, ny);
  }

  function tempWorldView() {
    var m = maps.temp;
    if (!m) return false;
    var b = m.getBounds();
    return (b.getEast() - b.getWest()) > 120;
  }

  function fetchTemps(g, onOk, onFail) {
    var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + g.lats.join(',') +
      '&longitude=' + g.lons.join(',') + '&current=temperature_2m&timezone=auto';
    /* a hung request used to latch tempBusy and leave the tab on 'Loading…'
       forever - abort it so the failure path always runs */
    var ctrl = new AbortController();
    var watchdog = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 20000);
    fetch(url, { cache: 'no-store', signal: ctrl.signal })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, j: j }; }); })
      .then(function (res) {
        clearTimeout(watchdog);
        var arr = res.j;
        if (!res.ok || (arr && arr.error)) {
          onFail(String((arr && arr.reason) || ('HTTP ' + res.status)));
          return;
        }
        arr = Array.isArray(arr) ? arr : [arr];
        var vals = [];
        for (var k = 0; k < arr.length; k++) {
          var cur = (arr[k] && arr[k].current) || {};
          var t = cur.temperature_2m;
          vals.push((t === null || t === undefined || !isFinite(t)) ? null : +t);
        }
        onOk(vals);
      })
      .catch(function (e) {
        clearTimeout(watchdog);
        onFail((e && e.name === 'AbortError') ? 'timed out' : 'check the connection');
      });
  }

  /* paint one grid into a layer slot ('temp' = base, 'tempRef' = refined) */
  function paintTemp(vals, g, slot) {
    var m = maps.temp;
    if (!m) return null;
    if (layers[slot]) { try { m.removeLayer(layers[slot]); } catch (e) {} layers[slot] = null; }
    var nx = g.nx, ny = g.ny, n = nx * ny, i;
    var lo = null, hi = null, sum = 0, cnt = 0;
    for (i = 0; i < n; i++) {
      var t = vals[i];
      if (t === null || t === undefined || !isFinite(t)) continue;
      sum += t; cnt++;
      if (lo === null || t < lo) lo = t;
      if (hi === null || t > hi) hi = t;
    }
    if (!cnt) return null;
    var avg = sum / cnt;
    /* work on a copy: the cached grid keeps its nulls, otherwise a half-built
       world gets its missing chunks filled in with neighbours and shows
       temperatures that were never fetched */
    var filled = vals.slice();
    /* fill gaps from the nearest sample to the left/right, not with one flat
       colour - a partially built world field then still reads as weather */
    for (var r = 0; r < ny; r++) {
      var lastGood = null;
      for (var c = 0; c < nx; c++) {
        var idx = r * nx + c;
        if (vals[idx] === null || vals[idx] === undefined || !isFinite(vals[idx])) {
          if (lastGood !== null) filled[idx] = lastGood;
        } else lastGood = vals[idx];
      }
      lastGood = null;
      for (c = nx - 1; c >= 0; c--) {
        idx = r * nx + c;
        if (vals[idx] === null || vals[idx] === undefined || !isFinite(vals[idx])) {
          if (lastGood !== null) filled[idx] = lastGood;
        } else lastGood = vals[idx];
      }
    }

    var small = document.createElement('canvas');
    small.width = nx; small.height = ny;
    var sctx = small.getContext('2d');
    var img = sctx.createImageData(nx, ny);
    for (i = 0; i < n; i++) {
      var v = (filled[i] === null || filled[i] === undefined || !isFinite(filled[i])) ? avg : filled[i];
      var c = (typeof window.windyTempArr === 'function') ? window.windyTempArr(v) : [120, 160, 200];
      var o = i * 4;
      img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 255;
    }
    sctx.putImageData(img, 0, 0);

    var S = 18, big = document.createElement('canvas');
    big.width = nx * S; big.height = ny * S;
    var bctx = big.getContext('2d');
    bctx.imageSmoothingEnabled = true;
    try { bctx.imageSmoothingQuality = 'high'; } catch (e) {}
    /* a hair of blur to hide the cell edges, then saturation/contrast: Windy's
       field is vivid, and at low saturation a 20-degree range looks like one flat
       smear */
    try { bctx.filter = 'blur(1px) saturate(2.0) contrast(1.35)'; } catch (e) {}
    bctx.drawImage(small, 0, 0, big.width, big.height);

    var url;
    try { url = big.toDataURL('image/png'); } catch (e) { return null; }

    /* zoomed out, Leaflet repeats the world side by side - draw a copy of the
       field for each visible copy, or everything past the antimeridian is bare */
    var group = L.layerGroup();
    var raw = m.getBounds();
    var k0 = Math.floor((raw.getWest() + 180) / 360), k1 = Math.ceil((raw.getEast() - 180) / 360);
    if (k1 < k0) k1 = k0;
    if (k1 - k0 > 4) { k0 = -1; k1 = 1; }
    for (var kk = k0; kk <= k1; kk++) {
      var sh = kk * 360;
      L.imageOverlay(url, [[g.south, g.west + sh], [g.north, g.east + sh]],
                     { opacity: 1, interactive: false, zIndex: 3 }).addTo(group);
    }
    layers[slot] = group;
    group.addTo(m);
    syncTempLayers();
    return { lo: lo, hi: hi, vals: vals };
  }

  /* the always-present world layer */
  function owmKey() { try { return (localStorage.getItem('wr_owm_key') || '').trim(); } catch (e) { return ''; } }

  /* Optional real raster: OpenWeatherMap temperature tiles. One request per map
     tile, so a whole world view costs a couple of dozen calls instead of the
     hundreds of point-calls Open-Meteo bills - and it is as dense as Windy. Only
     used when the user pastes a (free) API key. */
  function owmLayer(m) {
    var k = owmKey();
    if (!k) return false;
    ['tempOwm', 'temp', 'tempRef', 'tempNums'].forEach(function (slot) {
      if (layers[slot]) { try { m.removeLayer(layers[slot]); } catch (e) {} layers[slot] = null; }
    });
    /* its own pane so the colour field can be boosted without tinting the
       borders and city labels drawn above it */
    if (!m.getPane('wxOwm')) {
      var op = m.createPane('wxOwm');
      op.style.zIndex = 410;                       /* base 200 < field 410 < borders 420 < labels 450 */
      op.style.pointerEvents = 'none';
    }
    var failed = 0, okTiles = 0;
    layers.tempOwm = L.tileLayer(
      'https://tile.openweathermap.org/map/temp_new/{z}/{x}/{y}.png?appid=' + encodeURIComponent(k),
      { maxZoom: 12, opacity: 1, pane: 'wxOwm', attribution: ' &copy; OpenWeatherMap' }
    );
    layers.tempOwm.on('tileload', function () {
      okTiles++;
      if (okTiles === 1) {
        tempLabel('OpenWeatherMap tiles \u00b7 ' + clock());
        var n = $('wxTempNote'); if (n) n.textContent = '';
      }
    });
    layers.tempOwm.on('tileerror', function () {
      failed++;
      if (failed !== 1) return;
      /* the tiles are the only thing that can tell us why it is blank */
      var n = $('wxTempNote');
      if (n) n.textContent = 'OpenWeatherMap tiles failed \u2014 checking the key\u2026';
      var probe = 'https://tile.openweathermap.org/map/temp_new/2/1/2.png?appid=' + encodeURIComponent(k);
      fetch(probe, { cache: 'no-store' }).then(function (r) {
        var msg;
        if (r.status === 401) msg = 'Key not active yet \u2014 new OpenWeatherMap keys can take up to an hour';
        else if (r.status === 429) msg = 'Key is over its minute limit \u2014 wait a minute';
        else if (r.status === 404) msg = 'No tiles for this layer on your plan';
        else if (r.ok) msg = 'Tiles reachable, but this area returned none \u2014 try zooming out';
        else msg = 'Tile server said HTTP ' + r.status;
        if (n) n.textContent = msg;
      }).catch(function () {
        if (n) n.textContent = 'Could not reach the tile server \u2014 check the connection';
      });
    });
    layers.tempOwm.addTo(m);
    tempLabel('OpenWeatherMap tiles \u00b7 ' + clock());
    legendTemp(-30, 40);
    return true;
  }

  function loadTempBase() {
    var g = boxGrid(-85, 85, -180, 180, WORLD_WX, WORLD_WY);
    var hit = tempCache.world;
    var worldLen = WORLD_WX * WORLD_WY;
    var have = hit && hit.v && hit.v.length === worldLen ? hit.v : null;
    var done = (have && hit.done && hit.done.length === WORLD_CHUNKS) ? hit.done.slice() : [false, false, false, false];
    var complete = done.every(function (d) { return d; });

    if (have && complete && Date.now() - hit.at < WORLD_TTL) {
      if (!tempBaseInfo) tempBaseInfo = paintTemp(have, g, 'temp');
      if (tempWorldView() && tempBaseInfo) tempLabel('Whole world \u00b7 ' + fmtT(tempBaseInfo.lo) + ' to ' + fmtT(tempBaseInfo.hi) + ' \u00b7 ' + clock());
      return;
    }
    if (baseBusy) return;
    /* the whole world is 2,048 points - one attempt every two minutes at most,
       otherwise a slow load would hammer the API and never finish */
    if (worldLastAt && Date.now() - worldLastAt < 120000 && !complete) return;

    var plon = 0;
    try { plon = +wxPlace.lon || 0; } catch (e) { plon = 0; }
    var mine = Math.max(0, Math.min(3, Math.floor((plon + 180) / 90)));
    var order = [];
    for (var i = 0; i < WORLD_CHUNKS; i++) if (!done[i]) order.push(i);
    if (!order.length) {
      /* older than the cache life - rebuild everything, user's chunk first */
      done = [false, false, false, false];
      order = [mine, (mine + 2) % 4, (mine + 1) % 4, (mine + 3) % 4];
    } else {
      /* own longitude first, so the part of the world he is on fills first */
      order.sort(function (a, b) {
        var da = Math.abs(((a - mine + 6) % 4) - 2), db = Math.abs(((b - mine + 6) % 4) - 2);
        return da - db;
      });
    }

    var out = have ? have.slice() : new Array(worldLen);
    var pending = order.length;

    function settle() {
      baseBusy = false;
      tempCache.world = { at: Date.now(), v: out, done: done.slice() };
      tempSave();
      tempBaseInfo = paintTemp(out, g, 'temp');
      if (tempWorldView() && tempBaseInfo) {
        tempLabel('Whole world \u00b7 ' + fmtT(tempBaseInfo.lo) + ' to ' + fmtT(tempBaseInfo.hi) + ' \u00b7 ' + clock());
      }
      if (!done.every(function (d) { return d; })) {
        window.clearTimeout(baseTimer);
        baseTimer = window.setTimeout(loadTempBase, 20000);
      }
    }

    baseBusy = true;
    worldLastAt = Date.now();
    order.forEach(function (next, idx) {
      window.setTimeout(function () {
        var west = -180 + next * 90, east = west + 90;
        fetchTemps(boxGrid(-85, 85, west, east, 16, WORLD_NY), function (vals) {
          for (var r = 0; r < WORLD_NY; r++) {
            for (var c = 0; c < 16; c++) out[r * WORLD_WX + next * 16 + c] = vals[r * 16 + c];
          }
          done[next] = true;
          if (--pending === 0) settle();
        }, function () {
          if (--pending === 0) {
            baseBusy = false;
            window.clearTimeout(baseTimer);
            baseTimer = window.setTimeout(loadTempBase, 45000);
          }
        });
      }, idx * 400);
    });
  }

  function loadTempRaster(force) {
    var m = maps.temp;
    if (!m) return;
    /* always our own field: the OWM tile layer has its own muted palette and
       was hiding this one (and the colours set here) when a key was saved */
    loadTempBase();                                     /* cheap: cached for 3 h */
    if (tempWorldView()) {
      /* the base field is the answer at this zoom; a 16x10 refined grid on top
         is blocky and hides how much of the world is actually loaded */
      if (layers.tempRef) { try { m.removeLayer(layers.tempRef); } catch (e) {} layers.tempRef = null; }
      tempRefBox = null;
      if (layers.tempNums) { try { m.removeLayer(layers.tempNums); } catch (e) {} layers.tempNums = null; }
      syncTempLayers();
      if (tempBaseInfo) tempLabel('Whole world \u00b7 ' + fmtT(tempBaseInfo.lo) + ' to ' + fmtT(tempBaseInfo.hi) + ' \u00b7 ' + clock());
      else tempLabel('Loading world\u2026');
      return;
    }
    if (tempBusy) return;
    var g = tempGrid(m), key = tempKey(g), hit = tempCache[key], now = Date.now();

    /* zoomed out past the area the refined field covers? take it off, otherwise a
       stale patch sits on top of the world background */
    if (tempRefBox && ((g.east - g.west) > (tempRefBox.east - tempRefBox.west) * 2.5 ||
                       (g.north - g.south) > (tempRefBox.north - tempRefBox.south) * 2.5)) {
      if (layers.tempRef) { try { m.removeLayer(layers.tempRef); } catch (e) {} layers.tempRef = null; }
      tempRefBox = null;
      syncTempLayers();
      if (tempBaseInfo) tempLabel('Whole world \u00b7 ' + fmtT(tempBaseInfo.lo) + ' to ' +
                                  fmtT(tempBaseInfo.hi) + ' \u00b7 ' + clock());
    }

    if (hit && !force && now - hit.at < TEMP_TTL) {
      var r0 = paintTemp(hit.v, g, 'tempRef');
      if (r0) tempLabel('This area \u00b7 ' + fmtT(r0.lo) + ' to ' + fmtT(r0.hi) + ' \u00b7 ' + clock());
      return;
    }
    /* spacing first, budget second - a deferred attempt must not burn a token */
    var wait = TEMP_MIN_GAP - (now - tempLastAt);
    if (wait > 0) {
      window.clearTimeout(tempTimer);
      tempTimer = window.setTimeout(function () { loadTempRaster(true); }, Math.max(1000, wait + 250));
      return;                                            /* coarse field still shown */
    }
    if (!tempBudgetTake()) {
      tempLabel('Hourly samples used \u2014 world field until the hour resets');
      window.clearTimeout(tempTimer);
      tempTimer = window.setTimeout(function () { loadTempRaster(true); }, TEMP_COOLDOWN);
      return;
    }

    tempBusy = true; tempLastAt = now;
    fetchTemps(g, function (vals) {
      tempBusy = false;
      tempCache[key] = { at: Date.now(), v: vals };
      tempSave();
      var r = paintTemp(vals, g, 'tempRef');
      if (r) {
        tempRefBox = g;
        syncTempLayers();                 /* now that the box is known, pick one */
        /* on-map numbers off - owner wants the map's own place labels showing */
        var whole = (g.east - g.west) > 340;
        tempLabel((whole ? 'Whole world' : 'This area') + ' \u00b7 ' +
                  fmtT(r.lo) + ' to ' + fmtT(r.hi) + ' \u00b7 ' + clock());
        legendTemp(r.lo, r.hi);
      }
    }, function (why) {
      tempBusy = false;
      var hourly = /hour/i.test(why);
      tempLabel(hourly ? 'Open-Meteo hourly limit \u2014 finer detail later'
                       : (/limit/i.test(why) ? 'Open-Meteo busy \u2014 finer detail in a minute' : 'Data unavailable'));
      window.clearTimeout(tempTimer);
      tempTimer = window.setTimeout(function () { loadTempRaster(true); },
                                    hourly ? TEMP_COOLDOWN : 61000);
    });
  }

  /* a scatter of readable values, like the numbers Windy prints over the map -
     only on the finer layer and only when zoomed in enough not to be a mess */
  function tempNumbers(vals, g) {
    var m = maps.temp;
    if (!m) return;
    if (layers.tempNums) { try { m.removeLayer(layers.tempNums); } catch (e) {} layers.tempNums = null; }
    if (m.getZoom() < 5) return;
    var stepX = g.nx > 8 ? 3 : 2, stepY = g.ny > 7 ? 3 : 2;
    var group = L.layerGroup().addTo(m), shown = 0;
    for (var i = 0; i < g.ny; i += stepY) {
      for (var j = 0; j < g.nx; j += stepX) {
        var k = i * g.nx + j, v = vals[k];
        if (v === null || v === undefined || !isFinite(v)) continue;
        var la = g.north - g.dLat * (i + 0.5), lo = g.west + g.dLon * (j + 0.5);
        L.marker([la, lo], {
          interactive: false, keyboard: false,
          icon: L.divIcon({ className: 'wxm-num2', html: fmtT(v, false) + '\u00b0', iconSize: [34, 15] })
        }).addTo(group);
        shown++;
      }
    }
    if (shown) layers.tempNums = group;
    else { try { m.removeLayer(group); } catch (e) {} }
  }

  /* how many fine samples were taken in the last hour (kept on the device) */
  function tempBudgetTake() {
    var now = Date.now(), arr = [];
    try { arr = JSON.parse(localStorage.getItem('wr_wxtemp_budget') || '[]') || []; } catch (e) { arr = []; }
    arr = arr.filter(function (t) { return now - t < 3600000; });
    var ok = arr.length < TEMP_HOURLY_CAP;
    if (ok) arr.push(now);
    try { localStorage.setItem('wr_wxtemp_budget', JSON.stringify(arr)); } catch (e) {}
    return ok;
  }

  function clock() {
    var d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  /* ---------------------------------------------------------------- legends */
  function legendTemp(lo, hi) {
    var el = $('wxTempLegend');
    if (!el) return;
    var stops = [-20, -10, 0, 10, 20, 30, 40], out = '';
    for (var i = 0; i < stops.length; i++) {
      /* the bar must show exactly the colours the field uses */
      var cc = (typeof window.windyTempArr === 'function') ? window.windyTempArr(stops[i]) : null;
      out += '<span class="wxm-sw" style="background:' +
             (cc ? ('rgb(' + cc[0] + ',' + cc[1] + ',' + cc[2] + ')') : col(stops[i])) + '"></span>';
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
    if (kind === 'temp') {
      if (!ensure('temp', 'wxTempMap', 6)) return;
      loadTempRaster(!done.temp);
      done.temp = true;
      /* watchdog: if the field has not arrived, stop claiming 'Loading…' and
         try again instead of leaving the tab stuck */
      if (!tempWatch) {
        tempWatch = setTimeout(function () {
          tempWatch = null;
          var lab = $('wxTempNow');
          if (lab && /loading/i.test(lab.textContent || '')) {
            if (tempWorldView()) tempLabel('Loading world\u2026');
            else tempLabel('Data unavailable \u2014 check connection');
            window.setTimeout(function () { loadTempRaster(true); }, 30000);
          }
        }, 15000);
      }
      return;
    }
    if (kind === 'clouds') {
      if (!ensure('clouds', 'wxCloudsMap', 6)) return;
      loadGrid('clouds', !done.clouds);
      done.clouds = true;
    }
  };

  /* refresh when the city changes while a map tab is open */
  WXM.placeChanged = function () {
    if (maps.radar && radar.frames.length) {
      var p = place();
      maps.radar.setView([p.lat, p.lon], maps.radar.getZoom(), { animate: false });
    }
    if (document.getElementById('wxTempTab') && document.getElementById('wxTempTab').style.display !== 'none') loadTempRaster(true);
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
    if (tr) tr.onclick = function () {
      var me = this;
      try { me.classList.add('on'); } catch (e) {}
      window.setTimeout(function () { try { me.classList.remove('on'); } catch (e) {} }, 600);
      tempLabel('Refreshing\u2026');
      loadTempRaster(true);
    };
    if (cr) cr.onclick = function () { loadGrid('clouds', true); };
    legendTemp(-20, 40);
    legendClouds();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
