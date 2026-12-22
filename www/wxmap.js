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
  /* the satellite photo - the weather maps sit on this, because a
     bright map underneath washes the colours out */
  var SAT_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  var SAT_ATTR = ' &copy; Esri';
  /* the temperature map uses a DARK basemap with place labels drawn ABOVE the
     colour field, the way Windy does it - over a white basemap the field turns
     to pastel and the place names disappear under it */
  /* CARTO's basemaps are now API-key gated (they answer with "API KEY REQUIRED"
     stamped over the tile), so labels come from Esri's ArcGIS reference layer,
     which is keyless, transparent and carries no watermark */
  var LABEL_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}';
  /* kept only as a fallback - the map now uses OpenStreetMap's own tiles
     for the place names, so the extra reference layer is not needed */
  /* the same canvas without the place names - the temperature field sits on this */
  var CANVAS_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';
  var ESRI_ATTR = ' &copy; Esri';
  /* The base layers the weather maps offer, the same list the main
     map has: satellite, streets, terrain, a dark canvas and plain
     OpenStreetMap.  The little layers button in the corner of the map
     switches between them. */
  var ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
  var WX_BASE = {
    'Satellite': { url: SAT_TILES, attr: ATTR + SAT_ATTR },
    'Streets':   { url: ESRI + 'World_Street_Map/MapServer/tile/{z}/{y}/{x}', attr: ATTR + SAT_ATTR },
    'Terrain':   { url: ESRI + 'World_Topo_Map/MapServer/tile/{z}/{y}/{x}', attr: ATTR + SAT_ATTR },
    'Dark':      { url: CANVAS_TILES, attr: ATTR + ESRI_ATTR },
    'OpenStreetMap': { url: TILES, attr: ATTR }
  };
  /* the bases that carry no place names of their own, so the name
     layer has to go on top of them */
  var WX_NEEDS_LABELS = ['Satellite', 'Dark'];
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
    /* the pane the colour field goes in - the place names go in this
       same pane so they can sit on top of the colours */
    if (kind === 'temp') {
      if (!m.getPane('wxField')) {
        var fp = m.createPane('wxField');
        fp.style.zIndex = 400;
        fp.style.pointerEvents = 'none';
      }
    } else if (kind === 'clouds') {
      if (!m.getPane('wxCloud')) {
        var cp = m.createPane('wxCloud');
        cp.style.zIndex = 390;
        cp.style.pointerEvents = 'none';
      }
    }
    /* the layers control comes FIRST: it builds the base layers and
       puts the default one (satellite) on the map, so the place names
       and the borders are added over it */
    try { addWxLayersControl(m, kind); } catch (e) {}
    if (kind === 'temp') {
      /* over OpenStreetMap's bright tiles the colour field went pastel
         and the names disappeared under it */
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
      /* the grey canvas has no place names. This reference layer carries the
         country and city labels, and it lives in its own pane above the colour
         field and the borders - that is the entire reason for the pane */
      /* the place names come from OpenStreetMap's own tiles, laid over
         the satellite photo as a label layer.  They go in the field's
         own pane so the screen blend can see the field underneath and
         the names stay on top of the colours. */
      addWxLabels(m, false);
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
          var one = { lats: [+lat.toFixed(3)], lons: [+lon.toFixed(3)], nx: 1, ny: 1,
                      dLat: 1, dLon: 1, south: lat, north: lat, west: lon, east: lon };
          wxFetchGrid(one, 'temperature_2m', function (arr) {
            var c = (arr[0] && arr[0].current) || {};
            var t = c.temperature_2m;
            if (t === null || t === undefined || !isFinite(t)) return;
            hc.set(k, t);
            if (hc.size > 300) hc.delete(hc.keys().next().value);
            cb(t);
          }, function () {});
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
      /* the radar and the clouds sit on the satellite photo as well -
         the base is added by the layers control below */
      /* with the names over the photo, so a place is still findable */
      addWxLabels(m, true);
      /* the radar sits on a photo with no borders on it - the state
         and country lines have to be drawn over it or there is no way
         to tell which state you are looking at */
      loadBorders(m);
    }
    m._wxKind = kind;
    maps[kind] = m;
    if (kind === 'temp') {
      /* the particles follow the map when it is panned or zoomed */
      m.on('moveend', function () {
        try { if (window.wxWind && window.wxWind.isRunning()) window.wxWind.onMove(); } catch (e) {}
      });
      m.on('resize', function () {
        try { if (window.wxWind) window.wxWind.resize(); } catch (e) {}
      });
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
      { maxZoom: 12, opacity: 0.95, pane: 'wxOwm', attribution: ' &copy; OpenWeatherMap', updateWhenIdle: true, updateInterval: 200, reuseTiles: true }
    ).addTo(m);
    var lab = $('wxCloudsNow'); if (lab) lab.textContent = 'Cloud cover tiles \u00b7 ' + clock();
    legendClouds();
    return true;
  }

  function loadGrid(kind, force) {
    var m = maps[kind];
    if (!m) return;
    if (kind === 'clouds' && owmClouds(m)) return;      /* real tiles when a key exists */
    var g = (kind === 'clouds') ? cloudGrid(m) : gridPoints(m);
    var key = (g.nx)
      ? (kind + ':' + g.nx + 'x' + g.ny + ':' + Math.round(g.south) + ',' + Math.round(g.west) +
         ':' + Math.round(g.north) + ',' + Math.round(g.east))
      : (kind + ':' + g.lats[0].toFixed(0) + ',' + g.lons[0].toFixed(0) + ':' + g.lats[g.lats.length - 1].toFixed(0) + ':' + g.z);
    var now = Date.now();
    if (!force && gridCache[key] && now - gridCache[key].at < 600000) {
      drawGrid(kind, gridCache[key].data, g);
      return;
    }
    var lab = $(kind === 'temp' ? 'wxTempNow' : 'wxCloudsNow');
    if (lab) lab.textContent = 'Loading\u2026';
    var url = '/api/tempgrid?lats=' + encodeURIComponent(g.lats.join(',')) +
      '&lons=' + encodeURIComponent(g.lons.join(',')) +
      '&fields=temperature_2m,cloud_cover';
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
    var clouds = [];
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
        /* the value is kept for the raster that is painted below */
        clouds.push(Math.max(0, Math.min(100, cc)));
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
      /* the cloud raster goes over the map */
      var hiC = paintClouds(clouds, g);
      var cl = $('wxCloudsNow');
      if (cl) {
        if (!clouds.length) cl.textContent = 'No cloud data for this area';
        else if (!hiC) cl.textContent = 'Clear sky over this area';
        else cl.textContent = 'Cloud cover up to ' + Math.round(hiC) + '%';
      }
      legendClouds();
    }
  }

  /* ------------------------------------------------------------ cloud raster
     The clouds used to be faint white circles, which vanished against
     the pale map - and a clear sky (0%) was nothing at all.  This
     paints them as one smooth field instead: transparent where the
     sky is clear, thin grey for thin cloud, solid white for overcast.
     The pane sits above the map tiles and below the place names. */
  function paintClouds(vals, g) {
    var m = maps.clouds;
    if (!m) return;
    if (layers.cloudField) { try { m.removeLayer(layers.cloudField); } catch (e) {} layers.cloudField = null; }
    if (!vals || !vals.length) return;

    /* the samples come back in the order the grid was asked for:
       row by row, north to south, west to east - the same order the
       canvas rows are painted in, so the value goes straight into the
       pixel */
    var nx = g.nx, ny = g.ny;
    if (!nx || !ny) return;

    var small = document.createElement('canvas');
    small.width = nx; small.height = ny;
    var sctx = small.getContext('2d');
    var img = sctx.createImageData(nx, ny);
    var maxC = 0;
    for (var i = 0; i < nx * ny; i++) {
      var v = vals[i];
      if (v === null || v === undefined || !isFinite(v)) v = 0;
      if (v > maxC) maxC = v;
      var o = i * 4;
      /* thin cloud is a cool grey, thick cloud is bright white */
      var t = Math.max(0, Math.min(1, v / 100));
      img.data[o]     = Math.round(198 + 57 * t);
      img.data[o + 1] = Math.round(212 + 43 * t);
      img.data[o + 2] = 255;
      /* The alpha is what makes it visible.  It was too thin to read
         over the photo - a low cover now still shows, and a high
         cover is nearly solid white.  There is also a base haze on
         every pixel, the way a real satellite photo is always veiled,
         so the place names read over the whole map. */
      img.data[o + 3] = Math.round(255 * Math.min(0.97, 0.16 + Math.pow(t, 0.42) * 0.84));
    }
    sctx.putImageData(img, 0, 0);

    var S = 18, big = document.createElement('canvas');
    big.width = nx * S; big.height = ny * S;
    var bctx = big.getContext('2d');
    bctx.imageSmoothingEnabled = true;
    try { bctx.imageSmoothingQuality = 'high'; } catch (e) {}
    try { bctx.filter = 'blur(2px)'; } catch (e) {}
    bctx.drawImage(small, 0, 0, big.width, big.height);

    var url;
    try { url = big.toDataURL('image/png'); } catch (e) { return; }

    if (!m.getPane('wxCloud')) {
      var cp = m.createPane('wxCloud');
      cp.style.zIndex = 390;
      cp.style.pointerEvents = 'none';
    }
    /* zoomed out, Leaflet repeats the world side by side - draw a copy
       for each visible copy, or everything past the antimeridian is bare */
    var group = L.layerGroup();
    var raw = m.getBounds();
    var k0 = Math.floor((raw.getWest() + 180) / 360), k1 = Math.ceil((raw.getEast() - 180) / 360);
    if (k1 < k0) k1 = k0;
    if (k1 - k0 > 4) { k0 = -1; k1 = 1; }
    for (var kk = k0; kk <= k1; kk++) {
      var sh = kk * 360;
      L.imageOverlay(url, [[g.south, g.west + sh], [g.north, g.east + sh]],
                     { opacity: 1, interactive: false, pane: 'wxCloud' }).addTo(group);
    }
    layers.cloudField = group;
    group.addTo(m);
    raiseWxLabels(m);
    return maxC;
  }

  /* ---------------------------------------------------- the layers menu
     The little button in the corner of the map - the same one
     OpenStreetMap has - that switches the map under the weather
     overlay between satellite, streets, terrain, a dark canvas and
     plain OpenStreetMap, and turns the place names and the borders
     on and off.

     Every weather map gets its own copy of the base layers: a
     Leaflet layer can only live on one map at a time. */
  function addWxLayersControl(m, kind) {
    if (!m || m._wxLayers) return;
    m._wxLayers = true;

    var bases = {};
    for (var k in WX_BASE) {
      var b = WX_BASE[k];
      bases[k] = L.tileLayer(b.url, { maxZoom: 12, attribution: b.attr });
    }
    m._wxBase = bases;

    /* the overlays are added as they appear - the label and border
       layers are built after this */
    var overlays = {};

    /* the base that is on the map NOW.  It has to be one of the
       control's own layers, or picking "Satellite" later would put a
       second satellite layer on top of the first. */
    var start = 'Satellite';
    try {
      var first = bases[start];
      if (first) first.addTo(m);
      m._wxBaseName = start;
    } catch (e) {}

    try {
      var ctl = L.control.layers(bases, overlays, { collapsed: true, position: 'topright' });
      ctl.addTo(m);
      m._wxLayersCtl = ctl;
    } catch (e) {}

    /* switching the base map has to keep the right layers on top:
       the photo has no place names of its own, so the name layer
       goes on top of it; the maps that carry their own names do not
       need it and would get them twice */
    m.on('baselayerchange', function (e) {
      var name = '';
      for (var k in bases) { if (bases[k] === e.layer) { name = k; break; } }
      m._wxBaseName = name;
      var l = m._wxLabelLayer;
      if (!l) return;
      try {
        if (WX_NEEDS_LABELS.indexOf(name) >= 0) {
          if (!m.hasLayer(l)) l.addTo(m);
          l.setZIndex(60);
          var tp = m.getPane('tilePane');
          if (tp && l._container) tp.appendChild(l._container);
        } else if (m.hasLayer(l)) {
          m.removeLayer(l);
        }
      } catch (e) {}
    });

    /* the layers button sits at the top right - on the phone the
       zoom buttons are at the top left, so they do not collide */
    try {
      var c = m.getContainer().querySelector('.leaflet-control-layers');
      if (c) { c.style.zIndex = 620; }
    } catch (e) {}
  }

  /* An overlay that is built after the layers control was made still
     has to be offered on it - this is how the place names and the
     borders become checkboxes in the little menu. */
  function wxAddOverlay(m, layer, name) {
    if (!m || !layer || !m._wxLayersCtl) return;
    try {
      if (m._wxLayersCtl._wxDone && m._wxLayersCtl._wxDone[name]) return;
      m._wxLayersCtl.addOverlay(layer, name);
      m._wxLayersCtl._wxDone = m._wxLayersCtl._wxDone || {};
      m._wxLayersCtl._wxDone[name] = true;
    } catch (e) {}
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

  /* The borders go in their own layer group so the layers control can
     turn them on and off with one checkbox - and so the two geojson
     files land in ONE object instead of two separate layers.

     The state and country lines are drawn DARK with a pale outline
     behind them, so they show over a bright temperature field and
     over a dark satellite photo alike. */
  function loadBorders(m) {
    if (!m) return;
    if (!m.getPane('wxBorders')) {
      var bp = m.createPane('wxBorders');
      bp.style.zIndex = 420;
      bp.style.pointerEvents = 'none';
    }
    var style = { color: '#e9f2fa', weight: 1.1, opacity: 0.5, fill: false, interactive: false };
    var grp = m._wxBorderLayer;
    if (!grp) {
      grp = L.layerGroup();
      m._wxBorderLayer = grp;
      grp.addTo(m);
      wxAddOverlay(m, grp, 'Borders');
    }
    function add(j) {
      if (!j || !grp) return;
      try {
        L.geoJSON(j, { style: style, pane: 'wxBorders' })
          .eachLayer(function (l) { grp.addLayer(l); });
      } catch (e) {}
    }
    cachedGeo('wr_geo_states_v1', GEO_STATES, add);
    cachedGeo('wr_geo_world_v1', GEO_WORLD, add);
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
  var TEMP_TTL = 60 * 60000;
  var WORLD_TTL = 30 * 60000;      /* world field: refreshed every 30 min */
  var WORLD_MANUAL_GAP = 120000;   /* manual refresh: at most one every 2 min */
  /* World base grid: 8 columns per 90-degree chunk, 16 rows, 4 chunks
     = 512 points in total.
     It used to be 16 x 32 (2,048 points).  Open-Meteo counts EVERY point
     against a per-hour limit, and the big request blew the budget, so
     the field sat on "Loading world..." forever.  The field is blurred
     heavily anyway, so a quarter of the points looks the same and costs
     a quarter of the budget. */
  var WORLD_NX = 8, WORLD_NY = 16, WORLD_CHUNKS = 4;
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
  var tempRefBusy = false;      /* a fine grid is on its way */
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
  /* How strong the temperature colours are.
     Soft / Normal / Strong come from the buttons at the bottom of the
     temperature panel.  The field itself is drawn at full colour - the
     softness comes from how opaque it is over the map, so the place
     names underneath still show through. */
  /* The colour strength is a slider now, 0 to 100.  It sets how strong
     the colour field is: 0 is nearly clear, 100 is the full strength.
     The old three buttons (soft / normal / strong) are still there as
     quick presets, but the slider goes past them - "strong" was not
     strong enough on its own. */
  /* the name layer for each weather map, keyed by map kind */
  var wxLabels = {};

  var FIELD_MIN = 0.22, FIELD_MAX = 0.62;
  function fieldStrength() {
    try {
      var v = parseFloat(localStorage.getItem('wr_wx_strength'));
      if (!isNaN(v)) return Math.max(0, Math.min(100, v));
      var t = localStorage.getItem('wr_owm_tint');
      return t === 'soft' ? 42 : t === 'norm' ? 68 : 92;
    } catch (e) { return 92; }
  }
  function fieldOpacity() {
    return FIELD_MIN + (fieldStrength() / 100) * (FIELD_MAX - FIELD_MIN);
  }
  /* how much the colours are pushed - the higher the slider, the more
     saturated the field is, so the map does not go flat */
  function fieldSaturation() {
    return 1.30 + (fieldStrength() / 100) * 2.20;
  }
  function fieldContrast() {
    return 1.10 + (fieldStrength() / 100) * 0.65;
  }
  /* repaint the field when the strength changes */
  function applyTempTint() {
    var m = maps.temp;
    if (!m) return;
    ['temp', 'tempRef'].forEach(function (slot) {
      if (layers[slot]) { try { m.removeLayer(layers[slot]); } catch (e) {} layers[slot] = null; }
    });
    tempBaseInfo = null;
    loadTempRaster(true);
  }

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

  /* the cloud grid - the same box as the temperature field, so the
     raster lands in the right place on the map and the samples come
     back in the order the canvas rows are painted in */
  function cloudGrid(m) {
    var b = m.getBounds();
    var south = Math.max(-85, Math.min(85, b.getSouth()));
    var north = Math.max(-85, Math.min(85, b.getNorth()));
    var west = b.getWest(), east = b.getEast();
    while (west < -180) { west += 360; east += 360; }
    if (east - west > 360) { west = -180; east = 180; }
    west = Math.max(-180, west); east = Math.min(180, east);
    if (north - south < 2) { var ml = (north + south) / 2; south = ml - 1; north = ml + 1; }
    if (east - west < 2) { var mo = (west + east) / 2; west = mo - 1; east = mo + 1; }
    var nx = 16;
    var ny = Math.max(5, Math.min(10, Math.round(nx * (north - south) / (east - west))));
    return boxGrid(south, north, west, east, nx, ny);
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

  function worldAge() {
    var at = (tempCache.world && tempCache.world.at) || 0;
    return Math.max(0, Math.round((Date.now() - at) / 60000));
  }

  function tempWorldView() {
    var m = maps.temp;
    if (!m) return false;
    var b = m.getBounds();
    return (b.getEast() - b.getWest()) > 120;
  }

  /* ---------------------------------------------------------------------
     The weather grid has to come from somewhere that works on every
     platform.  On the PC the page is served over http, so a relative
     /api/tempgrid is fine.  On a phone or the Fire TV the page is
     loaded from file:///android_asset, where a relative fetch fails
     with "URL scheme file is not supported" - there the native
     bridge asks Open-Meteo directly and hands the answer back.
     --------------------------------------------------------------------- */
  function wxGridUrl(g, fields) {
    return '/api/tempgrid?lats=' + encodeURIComponent(g.lats.join(',')) +
      '&lons=' + encodeURIComponent(g.lons.join(',')) + '&fields=' + fields;
  }

  /* the same grid straight from Open-Meteo - used by the native
     bridge, which cannot ask our own server */
  function wxOpenMeteoUrl(g, fields) {
    var lats = g.lats.join(','), lons = g.lons.join(',');
    return 'https://api.open-meteo.com/v1/forecast?latitude=' + lats +
      '&longitude=' + lons + '&current=' + fields + '&timezone=auto';
  }

  /* does this page run on a native bridge? */
  function wxHasBridge() {
    return !!(window.Bridge && window.Bridge.fetchWxGrid);
  }

  /* fetch the grid and hand back the parsed rows */
  var wxGridSeq = 0;
  function wxFetchGrid(g, fields, onOk, onFail) {
    if (wxHasBridge()) {
      try {
        var url = wxOpenMeteoUrl(g, fields);
        /* every request gets its own number - the world grid and the
           fine grid are fetched at the same time and one shared
           callback would lose one of them */
        var id = ++wxGridSeq;
        var fn = 'onWxGrid' + id;
        window[fn] = function (txt) {
          try { delete window[fn]; } catch (e) {}
          try {
            var arr = JSON.parse(txt);
            if (!arr) { onFail('bad grid'); return; }
            onOk(Array.isArray(arr) ? arr : [arr]);
          } catch (e) { onFail('bad grid'); }
        };
        window.Bridge.fetchWxGrid(url, fn);
        return;
      } catch (e) { /* fall through to the normal fetch */ }
    }
    var ctrl = new AbortController();
    var watchdog = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 25000);
    fetch(wxGridUrl(g, fields), { cache: 'no-store', signal: ctrl.signal })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        clearTimeout(watchdog);
        var arr = res.j;
        if (!res.ok || (arr && arr.error)) { onFail('no data'); return; }
        onOk(Array.isArray(arr) ? arr : [arr]);
      })
      .catch(function (e) {
        clearTimeout(watchdog);
        onFail((e && e.name === 'AbortError') ? 'timed out' : 'no data');
      });
  }

  /* the native side delivers the answer here - the callback name
     carries the request number, so two grids can arrive together */
  window.onWxGrid = function (txt) {
    var cb = window.__wxGridCb;
    if (cb) { window.__wxGridCb = null; cb(txt); }
  };

  /* the wind particles live in their own file and need the same
     grid fetch - so it is published on window */
  window.wxFetchGrid = wxFetchGrid;
  window.wxHasBridge = wxHasBridge;

  /* the whole-world grid, built the same way as the finer ones */
  function wxWorldGrid() {
    var nx = WORLD_WX, ny = WORLD_WY;
    var lats = [], lons = [];
    var dLat = 180 / ny, dLon = 360 / nx;
    for (var i = 0; i < ny; i++) {
      var la = 90 - dLat * (i + 0.5);
      for (var j = 0; j < nx; j++) {
        lats.push(+la.toFixed(2));
        lons.push(+(-180 + dLon * (j + 0.5)).toFixed(2));
      }
    }
    return { lats: lats, lons: lons, nx: nx, ny: ny, dLat: dLat, dLon: dLon,
             south: -90, north: 90, west: -180, east: 180 };
  }

  function fetchTemps(g, onOk, onFail) {
    /* a hung request used to latch tempBusy and leave the tab on 'Loading…'
       forever - the helper aborts it so the failure path always runs */
    wxFetchGrid(g, 'temperature_2m', function (arr) {
      var vals = [];
      for (var k = 0; k < arr.length; k++) {
        var cur = (arr[k] && arr[k].current) || {};
        var t = cur.temperature_2m;
        vals.push((t === null || t === undefined || !isFinite(t)) ? null : +t);
      }
      onOk(vals);
    }, function (why) { onFail(why || 'check the connection'); });
  }

  /* paint one grid into a layer slot ('temp' = base, 'tempRef' = refined) */
  function paintTemp(vals, g, slot) {
    var m = maps.temp;
    if (!m) return null;
    /* the field sits in its own pane so the Soft/Normal/Strong buttons
       can change how strong the colours are */
    if (!m.getPane('wxField')) {
      var fp = m.createPane('wxField');
      fp.style.zIndex = 400;
      fp.style.pointerEvents = 'none';
    }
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
    try {
      bctx.filter = 'blur(1px) saturate(' + fieldSaturation().toFixed(2) +
                    ') contrast(' + fieldContrast().toFixed(2) + ') brightness(1.04)';
    } catch (e) {}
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
      /* not fully opaque: the OpenStreetMap base underneath has to show
         through, and so do its place names */
      L.imageOverlay(url, [[g.south, g.west + sh], [g.north, g.east + sh]],
                     { opacity: fieldOpacity(), interactive: false,
                       pane: 'wxField' }).addTo(group);
    }
    layers[slot] = group;
    group.addTo(m);
    raiseWxLabels(m);
    syncTempLayers();
    return { lo: lo, hi: hi, vals: vals };
  }

  /* the always-present world layer */
  function owmKey() { try { return (localStorage.getItem('wr_owm_key') || '').trim(); } catch (e) { return ''; } }

  /* ---- the OpenWeatherMap key box ------------------------------------
     The box was on screen with CSS and HTML but nothing was ever wired
     to it, so a key could be typed and nothing happened.  Now it saves
     the key and rebuilds the temperature and cloud tiles with it. */
  function saveOwmKey() {
    var box = $('owmKey');
    if (!box) return;
    var k = (box.value || '').trim();
    try {
      if (k) localStorage.setItem('wr_owm_key', k);
      else localStorage.removeItem('wr_owm_key');
    } catch (e) {}
    var note = $('wxTempNote');
    if (note) note.textContent = k ? 'Using OpenWeatherMap tiles.' : 'Using the built-in temperature field.';
    /* rebuild the temperature map with the new key */
    var m = maps.temp;
    if (m) {
      if (k) {
        owmLayer(m);
      } else {
        ['tempOwm'].forEach(function (slot) {
          if (layers[slot]) { try { m.removeLayer(layers[slot]); } catch (e) {} layers[slot] = null; }
        });
        loadTempRaster(true);
      }
    }
    /* and the cloud map */
    var cm = maps.clouds;
    if (cm) {
      if (k) owmClouds(cm);
      else {
        if (layers.clouds) { try { cm.removeLayer(layers.clouds); } catch (e) {} layers.clouds = null; }
        loadGrid('clouds', true);
      }
    }
  }

  function fillOwmKeyBox() {
    var box = $('owmKey');
    if (box) box.value = owmKey();
  }

  /* ---- the map labels ------------------------------------------------
     The satellite photo has no place names in it.  OpenStreetMap's own
     tiles carry the names, so they go over the photo as a label layer:
     inverted they turn the dark text light and the map drawing dark,
     and the screen blend on the LAYER CONTAINER lets the dark parts
     drop out into the photograph so only the names are left showing.
     The blend has to be on the container - on the tile image it paints
     an opaque sheet over the photo and the map goes black. */
  function addWxLabels(m, halo) {
    try {
      /* the pane the names live in - above the colour field */
      if (!m.getPane('wxNames')) {
        var np = m.createPane('wxNames');
        np.style.zIndex = 460;
        np.style.pointerEvents = 'none';
        /* the blend goes on the PANE, not on the tiles: the pane is a
           child of the map pane, so it can reach the satellite and the
           colour field underneath it.  A blend on the tiles inside a
           pane can only ever reach that one pane.
           multiply, not screen: the OSM tile is white where the map
           drawing is and dark where the TEXT is, so multiplying paints
           the names onto the map and leaves everything else alone. */
        np.style.mixBlendMode = 'multiply';
        /* the clouds are a white sheet, so their names need a dark
           halo to be readable */
        if (halo) np.classList.add('halo');
      }
      var lbl = L.tileLayer(TILES, {
        maxZoom: 12, className: 'wx-name-layer', zIndex: 60, opacity: 1,
        pane: 'wxNames'
      });
      lbl.addTo(m);
      wxLabels[m._wxKind] = lbl;
      /* the layers control offers it as an overlay */
      m._wxLabelLayer = lbl;
      wxAddOverlay(m, lbl, 'Labels');
      return lbl;
    } catch (e) { return null; }
  }

  /* put the name tiles back on top of the field - the field is drawn
     again every time it is re-sampled, so the names have to be
     re-appended after it or they end up underneath */
  function raiseWxLabels(m) {
    try {
      var lbl = wxLabels[m && m._wxKind];
      if (!lbl || !lbl._container) return;
      var pane = m.getPane(lbl.options.pane || 'tilePane');
      if (pane) pane.appendChild(lbl._container);
    } catch (e) {}
  }

  /* ---- the map labels ------------------------------------------------
     The temperature map drew its own place names on a separate Esri
     reference layer.  The request is to use the labels that come with
     OpenStreetMap itself and drop the extra ones. */
  function osmLabels(m) {
    if (!m.getPane('wxOsmLabels')) {
      var op = m.createPane('wxOsmLabels');
      op.style.zIndex = 450;
      op.style.pointerEvents = 'none';
    }
    /* OpenStreetMap's own reference tiles - the place names that ship
       with the map, no watermark, no second label set of our own */
    if (!layers.osmLabels) {
      layers.osmLabels = L.tileLayer(
        'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        { maxZoom: 19, pane: 'wxOsmLabels', opacity: 0.0, attribution: '' });
    }
    return layers.osmLabels;
  }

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
      { maxZoom: 12, opacity: 1, pane: 'wxOwm', attribution: ' &copy; OpenWeatherMap', updateWhenIdle: true, updateInterval: 200, reuseTiles: true }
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

  function loadTempBase(force) {
    if (force && tempCache.world && Date.now() - tempCache.world.at < WORLD_MANUAL_GAP) return;
    if (force) tempCache.world = null;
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
    if (worldLastAt && Date.now() - worldLastAt < 20000 && !complete) return;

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
      if (tempBaseInfo) {
        tempLabel('Whole world · ' + fmtT(tempBaseInfo.lo) + ' to ' + fmtT(tempBaseInfo.hi) +
                  ' · ' + (worldAge() < 1 ? 'just updated' : 'updated ' + worldAge() + ' min ago') +
                  ' · ' + clock());
      }
      if (!done.every(function (d) { return d; })) {
        window.clearTimeout(baseTimer);
        baseTimer = window.setTimeout(loadTempBase, 20000);
      }
    }

    baseBusy = true;
    worldLastAt = Date.now();

    /* ONE request for the whole world.  It used to be four chunks in a
       row - Open-Meteo counts every grid point against a per-minute
       limit, and four chunks back to back tripped it, so the field
       never arrived and the tab stayed on "Loading world...". */
    fetchWorld(function (vals) {
      if (!vals || !vals.length) {
        baseBusy = false;
        window.clearTimeout(baseTimer);
        baseTimer = window.setTimeout(loadTempBase, 30000);
        return;
      }
      for (var i = 0; i < vals.length && i < out.length; i++) out[i] = vals[i];
      for (var d = 0; d < done.length; d++) done[d] = true;
      settle();
    });
  }

  /* the whole-world grid, one request */
  function fetchWorld(onOk) {
    /* the whole world in one request - on a native bridge the grid
       is built here instead, the same way as the finer grids */
    if (wxHasBridge()) {
      wxFetchGrid(wxWorldGrid(), 'temperature_2m', function (arr) {
        var vals = [];
        for (var k = 0; k < arr.length; k++) {
          var cur = (arr[k] && arr[k].current) || {};
          var t = cur.temperature_2m;
          vals.push((t === null || t === undefined || !isFinite(t)) ? null : +t);
        }
        onOk(vals);
      }, function () { onOk(null); });
      return;
    }
    var url = '/api/tempworld?nx=' + WORLD_WX + '&ny=' + WORLD_WY +
              '&fields=temperature_2m';
    var ctrl = new AbortController();
    var watchdog = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 60000);
    fetch(url, { cache: 'no-store', signal: ctrl.signal })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        clearTimeout(watchdog);
        var arr = res.j;
        if (!res.ok || !Array.isArray(arr) || (arr && arr.error)) { onOk(null); return; }
        var vals = [];
        for (var k = 0; k < arr.length; k++) {
          var cur = (arr[k] && arr[k].current) || {};
          var t = cur.temperature_2m;
          vals.push((t === null || t === undefined || !isFinite(t)) ? null : +t);
        }
        onOk(vals);
      })
      .catch(function () { clearTimeout(watchdog); onOk(null); });
  }

  /* the fine grid for the area on screen, drawn on top of the coarse
     world field.  It is what makes the colours change as you pan and
     zoom instead of staying one flat colour. */
  function loadTempRefine() {
    var m = maps.temp;
    if (!m) return;
    if (tempRefBusy) return;
    var b = m.getBounds();
    var south = Math.max(-85, Math.min(85, b.getSouth()));
    var north = Math.max(-85, Math.min(85, b.getNorth()));
    var west = b.getWest(), east = b.getEast();
    while (west < -180) { west += 360; east += 360; }
    if (east - west > 360) { west = -180; east = 180; }
    /* a very wide view is already covered by the world field */
    if (east - west > 120 || north - south > 90) {
      if (layers.tempRef) { try { m.removeLayer(layers.tempRef); } catch (e) {} layers.tempRef = null; }
      tempRefBox = null;
      return;
    }
    var nx = 16, ny = 12;
    var g = boxGrid(south, north, west, east, nx, ny);
    var key = 'ref:' + nx + 'x' + ny + ':' + Math.round(south) + ',' + Math.round(west) +
              ':' + Math.round(north) + ',' + Math.round(east);
    var now = Date.now();
    if (gridCache[key] && now - gridCache[key].at < 600000) {
      tempRefBox = g;
      paintTemp(gridCache[key].data, g, 'tempRef');
      syncTempLayers();
      return;
    }
    tempRefBusy = true;
    fetchTemps(g, function (vals) {
      tempRefBusy = false;
      gridCache[key] = { at: Date.now(), data: vals };
      tempRefBox = g;
      paintTemp(vals, g, 'tempRef');
      syncTempLayers();
    }, function () { tempRefBusy = false; });
  }

  function loadTempRaster(force) {
    var m = maps.temp;
    if (!m) return;
    /* the fine grid for what is on screen, on top of the world field */
    setTimeout(loadTempRefine, 600);
    /* The world grid is the field at every zoom. It is cached on this device
       (and across restarts) and refreshed on a timer, so panning and zooming
       never wait on the API and never show the previous area's colours. The
       old per-view refinement is gone on purpose - it was what produced the
       "busy" note and the colours jumping to another area while a request was
       in flight. */
    loadTempBase(!!force);
    if (layers.tempRef) { try { m.removeLayer(layers.tempRef); } catch (e) {} }
    tempRefBox = null;
    if (layers.tempNums) { try { m.removeLayer(layers.tempNums); } catch (e) {} layers.tempNums = null; }
    syncTempLayers();
    if (tempBaseInfo) {
      var at = (tempCache.world && tempCache.world.at) || 0;
      var age = Math.max(0, Math.round((Date.now() - at) / 60000));
      tempLabel('Whole world \u00b7 ' + fmtT(tempBaseInfo.lo) + ' to ' + fmtT(tempBaseInfo.hi) +
                ' \u00b7 ' + (age < 1 ? 'just updated' : 'updated ' + age + ' min ago') +
                ' \u00b7 ' + clock());
    } else {
      tempLabel('Loading world\u2026');
    }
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
  /* The strength slider under the temperature legend calls this with
     the 0-100 value, so the built-in field changes strength as well as
     the OpenWeatherMap tiles.  The old three button names are still
     accepted so nothing else breaks. */
  WXM.applyTempTint = function (v) {
    if (typeof v === 'number' && !isNaN(v)) {
      try { localStorage.setItem('wr_wx_strength', String(Math.round(v))); } catch (e) {}
    } else if (v) {
      try { localStorage.setItem('wr_owm_tint', v); } catch (e) {}
    }
    applyTempTint();
  };

  /* The page calls this when the user pastes an OpenWeatherMap key.
     It rebuilds the temperature and cloud maps with the real tiles. */
  WXM.applyOwmKey = function (k) {
    try {
      if (k) localStorage.setItem('wr_owm_key', k);
      else localStorage.removeItem('wr_owm_key');
    } catch (e) {}
    var m = maps.temp;
    if (m) {
      if (k) { owmLayer(m); }
      else {
        if (layers.tempOwm) { try { m.removeLayer(layers.tempOwm); } catch (e) {} layers.tempOwm = null; }
        loadTempRaster(true);
      }
    }
    var cm = maps.clouds;
    if (cm) {
      if (k) { owmClouds(cm); }
      else {
        if (layers.clouds) { try { cm.removeLayer(layers.clouds); } catch (e) {} layers.clouds = null; }
        loadGrid('clouds', true);
      }
    }
  };

  WXM.open = function (kind) {
    if (kind === 'radar') {
      if (!ensure('radar', 'wxRadarMap', 7)) return;
      radarLoad(maps.radar && !done.radar ? true : false);
      done.radar = true;
      radarPlay(radar.playing);
      stopWindParticles();
      return;
    }
    if (kind === 'temp') {
      if (!ensure('temp', 'wxTempMap', 6)) return;
      /* with an OpenWeatherMap key the real tiles are used */
      if (owmLayer(maps.temp)) { done.temp = true; return; }
      loadTempRaster(!done.temp);
      done.temp = true;
      /* the wind particles - the flowing streaks Windy draws over the
         temperature field */
      startWindParticles(maps.temp);
      /* watchdog: if the field has not arrived, stop claiming 'Loading…' and
         try again instead of leaving the tab stuck */
      if (!tempWatch) {
        tempWatch = setTimeout(function () {
          tempWatch = null;
          var lab = $('wxTempNow');
          if (lab && /loading/i.test(lab.textContent || '')) {
            tempLabel('Loading world…');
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
      /* the wind particles belong to the temperature map only */
      stopWindParticles();
    }
  };

  /* -------------------------------------------------------- wind particles
     Windy draws the wind as little streaks that flow along the wind
     field, and that is the most recognisable part of its map.  The
     wind is loaded on the same grid as the fine temperature grid and
     the animation lives in wxwind.js. */
  function startWindParticles(m) {
    if (!m || typeof window.wxWind === 'undefined') return;
    try {
      window.wxWind.load(m);
      window.wxWind.start();
    } catch (e) {}
  }
  function stopWindParticles() {
    if (typeof window.wxWind === 'undefined') return;
    try { window.wxWind.stop(); } catch (e) {}
  }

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
