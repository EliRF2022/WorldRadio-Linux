/* ---------------------------------------------------------------------
   Windy-style wind particles over the temperature map.

   Windy draws the wind as little white streaks that flow along the
   wind field, and that is the most recognisable thing about the
   Windy map.  The app had nothing like it.

   How it works:
   - the wind (u and v components) is fetched on a grid over the
     visible area, the same way the temperature field is
   - the particles live on a canvas over the map and are moved along
     the wind vector every frame
   - each particle keeps a short tail and the tail is drawn fading
     out, so the flow reads as a stream and not as dots
   - the particles are stored in MAP coordinates, so they follow the
     map when it is panned or zoomed

   The movement is worked out in PIXELS, not in degrees.  The real
   speed of the wind (km/h) is far too slow to see, so it is mapped
   onto a visual speed a streak can actually follow.

   The animation is stopped when the temperature tab is not open, so
   it never spins in the background.
   --------------------------------------------------------------------- */
(function () {
  'use strict';

  var wxWind = {
    map: null, canvas: null, ctx: null, raf: 0,
    parts: [], u: null, v: null, g: null,
    running: false, last: 0, busy: false,
    frames: 0, drawn: 0, err: null
  };
  window.wxWind = wxWind;

  /* the wind grid is finer than the temperature one - a coarse grid
     makes the particles move in visible blocks */
  var GX = 26, GY = 14;
  var MAX_PARTS = 900;   /* the cap - a phone cannot do more */
  var TAIL = 16;         /* points kept for the fading tail */
  /* leaflet draws the whole world (360 degrees) in 256 pixels at zoom 0,
     so one degree is 256 * 2^zoom / 360 pixels */
  var PX_PER_DEG = 256 / 360;

  /* the visual speed of the wind, in pixels a second, for a given
     wind speed in km/h.  A gentle breeze drifts, a gale streaks. */
  function visualSpeed(kmh) {
    return 70 + kmh * 7.5;
  }

  /* ------------------------------------------------------------- fetch */
  /* the servers that carry the weather data - the one serving the
     page first, then the companion servers */
  var WIND_HOSTS = ['', 'http://127.0.0.1:8771', 'http://127.0.0.1:8772'];

  function fetchWind(g, onOk, onFail) {
    var fields = 'wind_u_component_10m,wind_v_component_10m';

    function read(arr) {
      var U = [], V = [], any = false;
      for (var k = 0; k < arr.length; k++) {
        var cur = (arr[k] && arr[k].current) || {};
        var u = cur.wind_u_component_10m, v = cur.wind_v_component_10m;
        if (u === null || u === undefined || !isFinite(u)) { U.push(null); V.push(null); continue; }
        any = true;
        U.push(+u); V.push(+v);
      }
      return any ? { U: U, V: V } : null;
    }

    /* on a phone or the Fire TV the page is loaded from
       file:///android_asset, where a relative fetch cannot work -
       the native bridge asks Open-Meteo directly instead */
    if (typeof window.wxFetchGrid === 'function') {
      window.wxFetchGrid(g, fields, function (arr) {
        var r = read(arr);
        if (!r) { onFail('no wind'); return; }
        onOk(r.U, r.V);
      }, function () { onFail('no wind'); });
      return;
    }

    var q = '/api/tempgrid?lats=' + encodeURIComponent(g.lats.join(',')) +
      '&lons=' + encodeURIComponent(g.lons.join(',')) +
      '&fields=' + fields;
    var hostIx = 0;

    function tryNext(reason) {
      hostIx++;
      if (hostIx >= WIND_HOSTS.length) { onFail(reason || 'no wind'); return; }
      var url = WIND_HOSTS[hostIx] + q;
      var ctrl = new AbortController();
      var watchdog = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 25000);
      fetch(url, { cache: 'no-store', signal: ctrl.signal })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (res) {
          clearTimeout(watchdog);
          var arr = res.j;
          if (!res.ok || (arr && arr.error)) { tryNext('no wind'); return; }
          arr = Array.isArray(arr) ? arr : [arr];
          var r = read(arr);
          if (!r) { tryNext('no wind'); return; }
          onOk(r.U, r.V);
        })
        .catch(function (e) {
          clearTimeout(watchdog);
          tryNext((e && e.name === 'AbortError') ? 'timed out' : 'no wind');
        });
    }
    tryNext(null);
  }

  /* ------------------------------------------------------- the sample */
  /* The wind at a point is read out of the grid with a bilinear
     blend, so the particles flow smoothly instead of stepping from
     cell to cell. */
  function sampleWind(lat, lon) {
    var g = wxWind.g;
    if (!g || !wxWind.u || !wxWind.v) return null;
    var fi = (g.north - lat) / g.dLat - 0.5;
    var fj = (lon - g.west) / g.dLon - 0.5;
    if (fi < 0 || fj < 0 || fi > g.ny - 1 || fj > g.nx - 1) return null;
    var i0 = Math.floor(fi), j0 = Math.floor(fj);
    var i1 = Math.min(i0 + 1, g.ny - 1), j1 = Math.min(j0 + 1, g.nx - 1);
    var ti = fi - i0, tj = fj - j0;
    var U = wxWind.u, V = wxWind.v;
    function at(arr, i, j) {
      var v = arr[i * g.nx + j];
      return (v === null || v === undefined || !isFinite(v)) ? 0 : v;
    }
    var u = (at(U, i0, j0) * (1 - ti) + at(U, i1, j0) * ti) * (1 - tj) +
            (at(U, i0, j1) * (1 - ti) + at(U, i1, j1) * ti) * tj;
    var v = (at(V, i0, j0) * (1 - ti) + at(V, i1, j0) * ti) * (1 - tj) +
            (at(V, i0, j1) * (1 - ti) + at(V, i1, j1) * ti) * tj;
    return { u: u, v: v };
  }

  /* ------------------------------------------------------- the canvas */
  function ensureCanvas(m) {
    var el = m.getContainer();
    if (!el) return null;
    var cv = el.querySelector('canvas.wx-wind');
    if (!cv) {
      cv = document.createElement('canvas');
      cv.className = 'wx-wind';
      cv.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;z-index:430';
      el.appendChild(cv);
    }
    wxWind.canvas = cv;
    wxWind.ctx = cv.getContext('2d');
    wxWind.map = m;
    resize();
    return cv;
  }

  function resize() {
    var m = wxWind.map, cv = wxWind.canvas;
    if (!m || !cv) return;
    var sz = m.getSize();
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.max(1, Math.round(sz.x * dpr));
    cv.height = Math.max(1, Math.round(sz.y * dpr));
    cv.style.width = sz.x + 'px';
    cv.style.height = sz.y + 'px';
    wxWind.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /* ---------------------------------------------------------- seeding */
  /* A particle is placed at random over the visible area.  When the
     map is moved the particles that fell off are put back, but the
     ones that are still on the map keep their tail - wiping the
     tails would kill the streaks over and over. */
  function seed(force) {
    var m = wxWind.map, g = wxWind.g;
    if (!m) return;
    /* the grid bounds are the authority - a particle must always be
       inside the grid, or it has no wind to follow */
    var south, north, west, east;
    if (g) {
      south = g.south; north = g.north; west = g.west; east = g.east;
    } else {
      var b = m.getBounds();
      south = Math.max(-85, Math.min(85, b.getSouth()));
      north = Math.max(-85, Math.min(85, b.getNorth()));
      west = b.getWest(); east = b.getEast();
    }
    /* a roughly even spread over the visible area */
    var n = 20;
    var want = n * n;
    if (want > MAX_PARTS) want = MAX_PARTS;

    var parts = wxWind.parts;
    if (force || !parts.length) {
      parts = [];
      for (var i = 0; i < want; i++) {
        parts.push({
          lat: south + Math.random() * (north - south),
          lon: west + Math.random() * (east - west),
          tail: [],
          life: 90 + Math.random() * 220
        });
      }
      wxWind.parts = parts;
      return;
    }

    /* keep the count up, and rescue the ones that fell off */
    while (parts.length < want) {
      parts.push({
        lat: south + Math.random() * (north - south),
        lon: west + Math.random() * (east - west),
        tail: [],
        life: 90 + Math.random() * 220
      });
    }
    for (var k = 0; k < parts.length; k++) {
      var p = parts[k];
      if (p.lat < south || p.lat > north ||
          p.lon < west || p.lon > east) {
        p.lat = south + Math.random() * (north - south);
        p.lon = west + Math.random() * (east - west);
        p.tail.length = 0;
        p.life = 90 + Math.random() * 220;
      }
    }
  }

  /* ------------------------------------------------------------- frame */
  function step(ts) {
    var m = wxWind.map, ctx = wxWind.ctx;
    if (!m || !ctx) return;
    var g = wxWind.g;

    var dt = wxWind.last ? Math.min(0.05, (ts - wxWind.last) / 1000) : 0.016;
    wxWind.last = ts;

    /* nothing to draw until the wind has arrived - clearing now would
       wipe the canvas every frame */
    if (!wxWind.u || !wxWind.v || !g) return;

    var sz = m.getSize();
    if (wxWind.canvas.width !== Math.round(sz.x * Math.min(2, window.devicePixelRatio || 1))) resize();

    ctx.clearRect(0, 0, sz.x, sz.y);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    /* how many pixels one degree of longitude is at this zoom */
    var pxPerDeg = PX_PER_DEG * Math.pow(2, m.getZoom());
    /* the same for latitude - one degree is the same number of pixels
       the other way up */

    /* the particles live inside the grid - the grid bounds are what
       they are tested against */
    var bs = g.south, bn = g.north, bw = g.west, be = g.east;
    var parts = wxWind.parts, alive = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      var w = sampleWind(p.lat, p.lon);
      if (!w) {
        /* it fell outside the grid - put it back inside so it has
           wind to follow again */
        var gg = wxWind.g;
        if (gg) {
          p.lat = gg.south + Math.random() * (gg.north - gg.south);
          p.lon = gg.west + Math.random() * (gg.east - gg.west);
          p.tail.length = 0;
          p.life = 90 + Math.random() * 220;
        }
        alive.push(p);
        continue;
      }

      var spd = Math.sqrt(w.u * w.u + w.v * w.v);
      if (spd < 0.3) { alive.push(p); continue; }

      /* the wind direction, as a unit vector on the screen:
         u points east (+x), v points north (-y on screen) */
      var dx = w.u / spd, dy = -w.v / spd;
      var move = visualSpeed(spd) * dt;

      /* pixels -> degrees */
      var cosLat = Math.cos((p.lat * Math.PI) / 180);
      var dLon = (dx * move) / (pxPerDeg * (cosLat || 0.2));
      var dLat = (-dy * move) / pxPerDeg;

      p.lat += dLat; p.lon += dLon;
      p.life--;

      if (p.life <= 0 || p.lat < bs || p.lat > bn || p.lon < bw || p.lon > be) {
        /* it left the map or ran out of life - put it back somewhere
           new so the flow never thins out */
        p.lat = bs + Math.random() * (bn - bs);
        p.lon = bw + Math.random() * (be - bw);
        p.life = 90 + Math.random() * 220;
        p.tail.length = 0;
        alive.push(p);
        continue;
      }

      var now = m.latLngToContainerPoint([p.lat, p.lon]);
      p.tail.push([now.x, now.y]);
      while (p.tail.length > TAIL) p.tail.shift();

      /* the tail fades out - that is what makes it read as a stream */
      var n2 = p.tail.length;
      if (n2 > 1) {
        for (var k = 1; k < n2; k++) {
          var a = p.tail[k - 1], b = p.tail[k];
          ctx.strokeStyle = 'rgba(255,255,255,' + (0.12 + 0.78 * (k / n2)) + ')';
          ctx.lineWidth = 0.8 + 2.2 * (k / n2);
          ctx.beginPath();
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
          ctx.stroke();
        }
      }
      alive.push(p);
    }
    wxWind.parts = alive;
    wxWind.drawn = (wxWind.drawn || 0) + 1;
  }

  function frame(ts) {
    wxWind.raf = 0;
    if (!wxWind.running) return;
    try { step(ts); } catch (e) { wxWind.err = String((e && e.message) || e); }
    wxWind.frames = (wxWind.frames || 0) + 1;
    if (wxWind.running) wxWind.raf = requestAnimationFrame(frame);
  }

  function start() {
    var m = wxWind.map;
    if (!m) return;
    ensureCanvas(m);
    seed(true);
    wxWind.running = true;
    wxWind.last = 0;
    if (!wxWind.raf) wxWind.raf = requestAnimationFrame(frame);
  }

  function stop() {
    wxWind.running = false;
    if (wxWind.raf) { cancelAnimationFrame(wxWind.raf); wxWind.raf = 0; }
    if (wxWind.ctx && wxWind.canvas) {
      var sz = wxWind.map ? wxWind.map.getSize() : { x: 0, y: 0 };
      wxWind.ctx.clearRect(0, 0, sz.x, sz.y);
    }
  }

  /* ------------------------------------------------------- the wind grid */
  /* The grid is built over the area the map is showing, so the
     particles always have wind to follow. */
  function windGrid(m) {
    var b = m.getBounds();
    var south = Math.max(-85, Math.min(85, b.getSouth()));
    var north = Math.max(-85, Math.min(85, b.getNorth()));
    var west = b.getWest(), east = b.getEast();
    while (west < -180) { west += 360; east += 360; }
    if (east - west > 360) { west = -180; east = 180; }
    west = Math.max(-180, west); east = Math.min(180, east);
    if (north - south < 1) { var ml = (north + south) / 2; south = ml - 0.5; north = ml + 0.5; }
    if (east - west < 1) { var mo = (east + west) / 2; west = mo - 0.5; east = mo + 0.5; }
    /* pad a little so a small pan keeps the particles on wind */
    var padLat = (north - south) * 0.2, padLon = (east - west) * 0.2;
    south = Math.max(-85, south - padLat); north = Math.min(85, north + padLat);
    west = Math.max(-180, west - padLon); east = Math.min(180, east + padLon);

    var ny = Math.max(4, Math.min(GY, Math.round(GY * (north - south) / Math.max(1, (east - west) * 0.6))));
    var nx = GX;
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

  /* ------------------------------------------------------------ public */
  wxWind.load = function (m) {
    if (!m) return;
    wxWind.map = m;
    var g = windGrid(m);
    wxWind.g = g;
    wxWind.busy = true;
    fetchWind(g, function (U, V) {
      wxWind.busy = false;
      wxWind.u = U; wxWind.v = V;
      /* the wind is now good - the particles keep their tails, but
         any that fell outside the NEW grid are moved back into it */
      if (wxWind.running) seed(false);
    }, function () {
      wxWind.busy = false;
      /* a failed reload keeps the last good wind - the streaks carry
         on instead of stopping dead */
    });
  };

  wxWind.start = start;
  wxWind.stop = stop;
  wxWind.resize = resize;
  wxWind.isRunning = function () { return wxWind.running; };
  wxWind.partCount = function () { return wxWind.parts.length; };

  /* the map was panned or zoomed - the wind has to be fetched again
     for the new area and the particles have to follow */
  var moveTimer = 0;
  wxWind.onMove = function () {
    if (!wxWind.running) return;
    resize();
    seed(false);
    if (moveTimer) clearTimeout(moveTimer);
    moveTimer = setTimeout(function () { wxWind.load(wxWind.map); }, 700);
  };
})();
