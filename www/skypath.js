/* WorldRadio - sky card for the Weather section (skypath.js)
 *
 * Draws where the sun is RIGHT NOW along its arc, the same for the moon, plus
 * today's sunrise/sunset and the daylight length. Everything is computed here
 * from latitude/longitude and the clock (NOAA solar position + a reduced lunar
 * ephemeris), so it works with no internet and refreshes every minute.
 *
 * Fixed in this version:
 *   1. rise/set used to be anchored to the UTC DAY. For any place whose local day
 *      differs from the UTC day the figures - and the sun's position - could be a
 *      day out: east of UTC it parked the sun at sunrise, west of it at sunset.
 *      Rise/set is now found by sampling the real altitude curve inside the
 *      PLACE'S OWN local day (bisected to ~10 seconds).
 *   2. at night the sun was drawn sitting ON the horizon at the sunset point, so
 *      it looked frozen there all evening. It is now drawn just BELOW the
 *      horizon, dimmed, on the side it set (or will rise).
 *   3. the arc was always a full semicircle, so a low December sun floated as
 *      high as a June one. Arc height now follows the real peak altitude.
 *
 * ES5 only: the Fire TV and the old Note 3 run ancient WebViews.
 */
(function () {
  'use strict';
  var RAD = Math.PI / 180;
  var SUN_H = -0.833;      /* horizon: refraction + solar radius */
  var MOON_H = -0.3;

  /* ------------------------------------------------------------------ helpers */
  function jdOf(d) { return d.getTime() / 86400000 + 2440587.5; }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function hhmm(d) {
    if (!d) return '\u2014';
    var tz = window.wxTz || undefined;
    try {
      var f = new Intl.DateTimeFormat('en-US',
        { hour: 'numeric', minute: '2-digit', timeZone: tz });
      return f.format(d);
    } catch (e) { }
    return d.getHours() + ':' + pad2(d.getMinutes());
  }

  function dur(ms) {
    if (!isFinite(ms) || ms <= 0) return '\u2014';
    var m = Math.round(ms / 60000);
    return Math.floor(m / 60) + 'h ' + pad2(m % 60) + 'm';
  }

  /* minutes the place's clock is ahead of UTC at instant d (east = positive) */
  function tzOffsetMin(d, tz) {
    if (!tz) return -d.getTimezoneOffset();
    try {
      var arr = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hour12: false, year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
      }).formatToParts(d);
      var p = {};
      for (var i = 0; i < arr.length; i++) p[arr[i].type] = arr[i].value;
      var asUTC = Date.UTC(+p.year, +p.month - 1, +p.day,
        (+p.hour) % 24, +p.minute, +p.second);
      return Math.round((asUTC - d.getTime()) / 60000);
    } catch (e) { return -d.getTimezoneOffset(); }
  }

  /* the local calendar day that contains `now` AT THE PLACE, as UTC instants */
  function localDay(now, tz) {
    var off = tzOffsetMin(now, tz);
    var localMs = now.getTime() + off * 60000;
    var dayStartLocal = Math.floor(localMs / 86400000) * 86400000;
    var start = dayStartLocal - off * 60000;
    return { start: start, end: start + 86400000, off: off };
  }

  /* every time the altitude crosses `thresh` between t0 and t1 */
  function findCrossings(altFn, t0, t1, thresh) {
    var step = 4 * 60000, out = [];
    var prevT = t0, prevA = altFn(t0) - thresh;
    for (var t = t0 + step; t <= t1; t += step) {
      var a = altFn(t) - thresh;
      if ((prevA < 0 && a >= 0) || (prevA >= 0 && a < 0)) {
        var lo = prevT, hi = t;                      /* bisect to ~10 s */
        for (var k = 0; k < 22; k++) {
          var mid = (lo + hi) / 2;
          if (((altFn(mid) - thresh) < 0) === (prevA < 0)) lo = mid; else hi = mid;
        }
        out.push({ t: Math.round((lo + hi) / 2 / 60000) * 60000, up: a >= 0 });
      }
      prevT = t; prevA = a;
    }
    return out;
  }

  function maxAltOver(altFn, t0, t1) {
    var best = -90;
    for (var t = t0; t <= t1; t += 10 * 60000) {
      var a = altFn(t);
      if (a > best) best = a;
    }
    return best;
  }

  /* ------------------------------------------------------------- sun position */
  /* NOAA solar position: declination + equation of time for a given moment. */
  function sunEph(d) {
    var jd = jdOf(d), T = (jd - 2451545.0) / 36525.0;
    var L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360;
    if (L0 < 0) L0 += 360;
    var M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
    var e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
    var Mr = M * RAD;
    var C = Math.sin(Mr) * (1.914602 - T * (0.004817 + 0.000014 * T))
          + Math.sin(2 * Mr) * (0.019993 - 0.000101 * T)
          + Math.sin(3 * Mr) * 0.000289;
    var trueLong = L0 + C;
    var omega = 125.04 - 1934.136 * T;
    var lambda = trueLong - 0.00569 - 0.00478 * Math.sin(omega * RAD);
    var eps0 = 23 + (26 + ((21.448 - T * (46.815 + T * (0.00059 - T * 0.001813)))) / 60) / 60;
    var eps = eps0 + 0.00256 * Math.cos(omega * RAD);
    var dec = Math.asin(Math.sin(eps * RAD) * Math.sin(lambda * RAD)) / RAD;
    var y = Math.pow(Math.tan(eps * RAD / 2), 2);
    var L0r = L0 * RAD;
    var eqTime = 4 * (y * Math.sin(2 * L0r) - 2 * e * Math.sin(Mr)
      + 4 * e * y * Math.sin(Mr) * Math.cos(2 * L0r)
      - 0.5 * y * y * Math.sin(4 * L0r)
      - 1.25 * e * e * Math.sin(2 * Mr)) / RAD;       /* minutes */
    return { dec: dec, eqTime: eqTime };
  }

  function sunAltAz(d, lat, lon) {
    var eph = sunEph(d);
    var mins = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
    var tst = (mins + eph.eqTime + 4 * lon) % 1440;
    if (tst < 0) tst += 1440;
    var ha = (tst / 4 - 180) * RAD;
    var la = lat * RAD, de = eph.dec * RAD;
    var cosZ = Math.sin(la) * Math.sin(de) + Math.cos(la) * Math.cos(de) * Math.cos(ha);
    cosZ = clamp(cosZ, -1, 1);
    var alt = 90 - Math.acos(cosZ) / RAD;
    var az = Math.atan2(Math.sin(ha),
      Math.cos(ha) * Math.sin(la) - Math.tan(de) * Math.cos(la)) / RAD + 180;
    return { alt: alt, az: az, dec: eph.dec };
  }

  /* sunrise / sunset inside the PLACE'S local day, plus that day's peak height */
  function sunRiseSet(now, lat, lon) {
    var day = localDay(now, window.wxTz);
    var altFn = function (t) { return sunAltAz(new Date(t), lat, lon).alt; };
    var cs = findCrossings(altFn, day.start - 3 * 3600000, day.end + 3 * 3600000, SUN_H);
    var rise = null, set = null, i;
    for (i = 0; i < cs.length; i++) {
      if (cs[i].up && cs[i].t >= day.start && cs[i].t < day.end && rise === null) rise = cs[i].t;
      if (!cs[i].up && cs[i].t >= day.start && cs[i].t < day.end && set === null) set = cs[i].t;
    }
    var maxAlt = maxAltOver(altFn, day.start, day.end);
    if (rise === null && set === null) {
      return {
        rise: null, set: null, day: day, maxAlt: maxAlt,
        polar: maxAlt > SUN_H ? 'day' : 'night'
      };
    }
    return {
      rise: rise === null ? null : new Date(rise),
      set: set === null ? null : new Date(set),
      day: day, maxAlt: maxAlt
    };
  }

  /* ------------------------------------------------------------ moon position */
  function moonEph(d) {
    var jd = jdOf(d), T = (jd - 2451545.0) / 36525.0;
    var Lp = 218.3164477 + 481267.88123421 * T - 0.0015786 * T * T;
    var D = 297.8501921 + 445267.1114034 * T - 0.0018819 * T * T;
    var M = 357.5291092 + 35999.0502909 * T - 0.0001536 * T * T;
    var Mp = 134.9633964 + 477198.8675055 * T + 0.0087414 * T * T;
    var F = 93.2720950 + 483202.0175233 * T - 0.0036539 * T * T;
    var Dr = D * RAD, Mr = M * RAD, Mpr = Mp * RAD, Fr = F * RAD;

    var lonM = Lp
      + 6.289 * Math.sin(Mpr)
      + 1.274 * Math.sin(2 * Dr - Mpr)
      + 0.658 * Math.sin(2 * Dr)
      + 0.214 * Math.sin(2 * Mpr)
      - 0.186 * Math.sin(Mr)
      - 0.114 * Math.sin(2 * Fr)
      + 0.059 * Math.sin(2 * Dr - 2 * Mpr)
      + 0.057 * Math.sin(2 * Dr - Mr - Mpr)
      + 0.053 * Math.sin(2 * Dr + Mpr)
      + 0.046 * Math.sin(2 * Dr - Mr)
      + 0.041 * Math.sin(Mr - Mpr)
      - 0.035 * Math.sin(Dr)
      - 0.031 * Math.sin(Mr + Mpr);

    var latM = 5.128 * Math.sin(Fr)
      + 0.281 * Math.sin(Mpr + Fr)
      + 0.278 * Math.sin(Mpr - Fr)
      + 0.173 * Math.sin(2 * Dr - Fr)
      + 0.055 * Math.sin(2 * Dr - Mpr + Fr)
      + 0.046 * Math.sin(2 * Dr - Mpr - Fr)
      + 0.033 * Math.sin(2 * Dr + Fr)
      + 0.017 * Math.sin(2 * Mpr + Fr);

    var dist = 385001 - 20905 * Math.cos(Mpr) - 3699 * Math.cos(2 * Dr - Mpr)
      - 2956 * Math.cos(2 * Dr) - 570 * Math.cos(2 * Mpr) + 246 * Math.cos(2 * Mpr - 2 * Dr)
      - 205 * Math.cos(Mr - Mpr) - 171 * Math.cos(2 * Dr + Mpr);

    /* ecliptic -> equatorial */
    var eps = (23.439291 - 0.0130042 * T) * RAD;
    var lr = lonM * RAD, br = latM * RAD;
    var ra = Math.atan2(Math.sin(lr) * Math.cos(eps) - Math.tan(br) * Math.sin(eps), Math.cos(lr)) / RAD;
    var dec = Math.asin(Math.sin(br) * Math.cos(eps) + Math.cos(br) * Math.sin(eps) * Math.sin(lr)) / RAD;

    /* elongation from the sun -> illuminated fraction */
    var sunLon = (280.46646 + 36000.76983 * T) % 360;
    var elong = Math.acos(Math.cos((lonM - sunLon) * RAD) * Math.cos(latM * RAD)) / RAD;
    var illum = (1 - Math.cos(elong * RAD)) / 2;
    var waxing = (((lonM - sunLon) % 360) + 360) % 360 < 180;
    return { ra: ra, dec: dec, dist: dist, illum: illum, waxing: waxing };
  }

  function moonAltAz(d, lat, lon) {
    var m = moonEph(d);
    var jd = jdOf(d);
    var gmst = 280.46061837 + 360.98564736629 * (jd - 2451545.0);
    var lst = ((gmst + lon) % 360 + 360) % 360;
    var ha = (lst - m.ra) * RAD;
    var la = lat * RAD, de = m.dec * RAD;
    var cosZ = Math.sin(la) * Math.sin(de) + Math.cos(la) * Math.cos(de) * Math.cos(ha);
    cosZ = clamp(cosZ, -1, 1);
    var alt = 90 - Math.acos(cosZ) / RAD;
    var az = Math.atan2(Math.sin(ha),
      Math.cos(ha) * Math.sin(la) - Math.tan(de) * Math.cos(la)) / RAD + 180;
    return { alt: alt, az: az, illum: m.illum, waxing: m.waxing };
  }

  /* the moon's arc that brackets NOW (it can rise before midnight and set after).
     While it is DOWN we report the NEXT rise, so the card reads "rises 5:04 am"
     instead of naming a crossing that has already gone. */
  function moonRiseSet(now, lat, lon) {
    var altFn = function (t) { return moonAltAz(new Date(t), lat, lon).alt; };
    var nowMs = now.getTime();
    var cs = findCrossings(altFn, nowMs - 30 * 3600000, nowMs + 30 * 3600000, MOON_H);
    var rise = null, set = null, i;
    var up = altFn(nowMs) > MOON_H;
    if (up) {
      for (i = 0; i < cs.length; i++) {
        if (cs[i].up && cs[i].t <= nowMs) rise = cs[i].t;
        if (!cs[i].up && cs[i].t > nowMs && set === null) set = cs[i].t;
      }
    } else {
      for (i = 0; i < cs.length; i++) {
        if (cs[i].up && cs[i].t > nowMs) { rise = cs[i].t; break; }
      }
      var from = (rise === null) ? nowMs : rise;
      for (i = 0; i < cs.length; i++) {
        if (!cs[i].up && cs[i].t > from) { set = cs[i].t; break; }
      }
    }
    var maxAlt = (rise !== null && set !== null) ? maxAltOver(altFn, rise, set) : 45;
    return {
      rise: rise === null ? null : new Date(rise),
      set: set === null ? null : new Date(set),
      up: up, maxAlt: maxAlt
    };
  }

  function phaseName(illum, waxing) {
    var p = illum;
    if (p < 0.03) return 'new moon';
    if (p > 0.97) return 'full moon';
    if (p < 0.22) return waxing ? 'waxing crescent' : 'waning crescent';
    if (p < 0.45) return waxing ? 'first quarter' : 'last quarter';
    if (p < 0.55) return waxing ? 'waxing gibbous' : 'waning gibbous';
    return 'gibbous';
  }

  /* ------------------------------------------------------------------- canvas */
  function fit(c, h) {
    var w = c.clientWidth || 320;
    var dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    var g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    return { g: g, w: w, h: h };
  }

  function skyFor(alt) {
    if (alt > 12) return ['#123a63', '#2f74b5', '#79b6e6'];
    if (alt > 0) return ['#1a2740', '#7a4a5e', '#f2a05a'];
    if (alt > -6) return ['#0e1626', '#33334f', '#a8607a'];
    if (alt > -12) return ['#080d18', '#141a2c', '#232a44'];
    return ['#05070d', '#0a0f1a', '#131a2b'];
  }

  /* arc height from the peak altitude: a December sun rides low, June rides high */
  function arcScale(maxAlt) {
    var a = isFinite(maxAlt) ? clamp(maxAlt, 0, 90) : 45;
    return clamp(0.28 + 0.85 * Math.sin(a * RAD), 0.34, 1);
  }

  function arcPoint(w, h, frac, pad, horizonY, scale) {
    var a = Math.PI * (1 - clamp(frac, 0, 1));      /* pi (east) -> 0 (west) */
    var cx = w / 2, rx = (w - pad * 2) / 2;
    var ry = (horizonY - 12) * (scale === undefined ? 1 : scale);
    return { x: cx + rx * Math.cos(a), y: horizonY - ry * Math.sin(a) };
  }

  function drawSun(c, now, place) {
    var o = fit(c, 116), g = o.g, w = o.w, h = o.h;
    var lat = place.lat, lon = place.lon;
    var rs = sunRiseSet(now, lat, lon);
    var pos = sunAltAz(now, lat, lon);
    var sky = skyFor(pos.alt);
    var hz = h - 24, pad = 16;
    var scale = arcScale(rs.maxAlt);
    var up = pos.alt > SUN_H;

    /* sky */
    var grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, sky[0]);
    grad.addColorStop(0.62, sky[1]);
    grad.addColorStop(1, sky[2]);
    g.fillStyle = grad;
    g.fillRect(0, 0, w, hz);

    /* stars once it is properly dark */
    if (pos.alt < -6) {
      g.fillStyle = 'rgba(255,255,255,.55)';
      for (var i = 0; i < 26; i++) {
        g.fillRect((i * 71.3) % w, (i * 37.7) % (hz - 8), 1.2, 1.2);
      }
    }

    /* the whole path, faint */
    g.strokeStyle = 'rgba(255,255,255,.18)';
    g.lineWidth = 1;
    g.beginPath();
    for (var t = 0; t <= 60; t++) {
      var p0 = arcPoint(w, h, t / 60, pad, hz, scale);
      if (t === 0) g.moveTo(p0.x, p0.y); else g.lineTo(p0.x, p0.y);
    }
    g.stroke();

    /* progress through the daylight, by clock between the REAL rise and set */
    var frac = 0, dayLen = 0;
    if (rs.rise && rs.set) {
      dayLen = rs.set - rs.rise;
      frac = clamp((now.getTime() - rs.rise.getTime()) / dayLen, 0, 1);
    } else if (rs.polar === 'day') {
      frac = 0.5;
    }

    /* the travelled part, warm - only while the sun is actually up */
    if (up && frac > 0) {
      g.strokeStyle = 'rgba(255,198,92,.95)';
      g.lineWidth = 2.4;
      g.beginPath();
      var steps = Math.max(2, Math.round(60 * frac));
      for (var t2 = 0; t2 <= steps; t2++) {
        var p1 = arcPoint(w, h, frac * t2 / steps, pad, hz, scale);
        if (t2 === 0) g.moveTo(p1.x, p1.y); else g.lineTo(p1.x, p1.y);
      }
      g.stroke();
    }

    /* the sun: on the arc while it is up, just BELOW the horizon once it has set
       (or before it rises) - never parked ON the line all evening */
    var sx, sy, r;
    if (up) {
      var sp = arcPoint(w, h, frac, pad, hz, scale);
      sx = sp.x; sy = sp.y; r = 7;
    } else {
      var atWest = rs.set ? (now.getTime() > rs.set.getTime()) : (pos.az > 180);
      sx = atWest ? (w - pad - 4) : (pad + 4);
      sy = hz + 9;
      r = 5;
    }
    var glow = g.createRadialGradient(sx, sy, 1, sx, sy, up ? 22 : 11);
    glow.addColorStop(0, up ? 'rgba(255,236,150,.95)' : 'rgba(190,175,140,.45)');
    glow.addColorStop(1, 'rgba(255,200,80,0)');
    g.fillStyle = glow;
    g.beginPath(); g.arc(sx, sy, up ? 22 : 11, 0, 6.2832); g.fill();
    g.fillStyle = up ? '#ffe98a' : 'rgba(205,193,158,.70)';
    g.beginPath(); g.arc(sx, sy, r, 0, 6.2832); g.fill();

    /* horizon line + end labels */
    g.fillStyle = 'rgba(9,16,26,.95)';
    g.fillRect(0, hz, w, h - hz);
    g.fillStyle = 'rgba(140,200,235,.30)';
    g.fillRect(0, hz, w, 1);
    g.fillStyle = 'rgba(200,225,240,.85)';
    g.font = '600 9px ui-monospace, monospace';
    g.fillText('E', 5, h - 6);
    g.fillText('W', w - 13, h - 6);
    if (up) {
      g.strokeStyle = 'rgba(255,230,150,.45)';
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(sx, hz); g.lineTo(sx, hz + 4); g.stroke();
    }

    return { rs: rs, pos: pos, frac: frac, live: up, dayLen: dayLen, scale: scale };
  }

  function drawMoon(c, now, place) {
    var o = fit(c, 92), g = o.g, w = o.w, h = o.h;
    var pos = moonAltAz(now, place.lat, place.lon);
    var rs = moonRiseSet(now, place.lat, place.lon);
    var hz = h - 20, pad = 16;
    var scale = arcScale(rs.maxAlt);
    var up = pos.alt > MOON_H;

    g.fillStyle = 'rgba(8,14,24,.92)';
    g.fillRect(0, 0, w, hz);

    /* arc */
    g.strokeStyle = 'rgba(190,215,255,.22)';
    g.lineWidth = 1;
    g.beginPath();
    for (var t = 0; t <= 60; t++) {
      var p0 = arcPoint(w, h, t / 60, pad, hz, scale);
      if (t === 0) g.moveTo(p0.x, p0.y); else g.lineTo(p0.x, p0.y);
    }
    g.stroke();

    /* progress between its own rise and set */
    var frac = 0.5;
    if (rs.rise && rs.set && rs.set > rs.rise) {
      frac = clamp((now.getTime() - rs.rise.getTime()) / (rs.set - rs.rise), 0, 1);
    }

    if (up) {
      g.strokeStyle = 'rgba(190,215,255,.75)';
      g.lineWidth = 2;
      g.beginPath();
      var steps = Math.max(2, Math.round(60 * frac));
      for (var t2 = 0; t2 <= steps; t2++) {
        var p1 = arcPoint(w, h, frac * t2 / steps, pad, hz, scale);
        if (t2 === 0) g.moveTo(p1.x, p1.y); else g.lineTo(p1.x, p1.y);
      }
      g.stroke();
    }

    var mx, my;
    if (up) {
      var mp = arcPoint(w, h, frac, pad, hz, scale);
      mx = mp.x; my = mp.y;
    } else {
      var atWest = rs.set ? (now.getTime() > rs.set.getTime()) : false;
      mx = atWest ? (w - pad - 4) : (pad + 4);
      my = hz + 8;
    }
    var R = up ? 7 : 5;

    /* disc with the lit part drawn by clipping */
    g.save();
    g.beginPath(); g.arc(mx, my, R, 0, 6.2832); g.clip();
    g.fillStyle = up ? 'rgba(235,242,255,.95)' : 'rgba(150,165,190,.45)';
    g.fillRect(mx - R, my - R, R * 2, R * 2);
    var shadow = (1 - pos.illum) * R * 2;
    g.fillStyle = 'rgba(10,16,26,.92)';
    if (pos.waxing) g.fillRect(mx - R + (R * 2 - shadow), my - R, shadow, R * 2);
    else g.fillRect(mx - R, my - R, shadow, R * 2);
    g.restore();
    g.strokeStyle = up ? 'rgba(220,232,255,.85)' : 'rgba(140,160,190,.45)';
    g.lineWidth = 1;
    g.beginPath(); g.arc(mx, my, R, 0, 6.2832); g.stroke();

    /* horizon + end labels */
    g.fillStyle = 'rgba(9,16,26,.95)';
    g.fillRect(0, hz, w, h - hz);
    g.fillStyle = 'rgba(120,170,220,.22)';
    g.fillRect(0, hz, w, 1);
    g.fillStyle = 'rgba(190,215,255,.65)';
    g.font = '600 9px ui-monospace, monospace';
    g.fillText('E', 5, h - 5);
    g.fillText('W', w - 13, h - 5);

    return { rs: rs, pos: pos, live: up, frac: frac, scale: scale };
  }

  /* --------------------------------------------------------------------- card */
  function place() {
    var p = null;
    try { p = (typeof wxPlace !== 'undefined') ? wxPlace : window.wxPlace; } catch (e) { p = window.wxPlace; }
    if (!p || !isFinite(p.lat) || !isFinite(p.lon)) p = { name: 'Hartsville, SC', lat: 34.37, lon: -80.10 };
    return p;
  }

  function txt(id, v) {
    var e = document.getElementById(id);
    if (e) e.textContent = v;
  }

  function render() {
    var card = document.getElementById('wxSky');
    if (!card) return;
    var p = place();
    var now = new Date();

    var cSun = document.getElementById('skySun');
    var cMoon = document.getElementById('skyMoon');
    var sun = null, moon = null;
    if (cSun) sun = drawSun(cSun, now, p);
    if (cMoon) moon = drawMoon(cMoon, now, p);

    txt('skyPlace', p.name || '');
    try {
      txt('skyNow', new Intl.DateTimeFormat('en-US',
        { hour: 'numeric', minute: '2-digit', timeZone: window.wxTz || undefined }).format(now));
    } catch (e) { txt('skyNow', hhmm(now)); }

    if (sun) {
      txt('skyRise', hhmm(sun.rs.rise));
      txt('skySet', hhmm(sun.rs.set));
      if (sun.rs.polar === 'day') txt('skyDay', '24h 00m (polar day)');
      else if (sun.rs.polar === 'night') txt('skyDay', '0h 00m (polar night)');
      else if (sun.rs.rise && sun.rs.set) txt('skyDay', dur(sun.dayLen));
      var alt = Math.round(sun.pos.alt);
      txt('skySunState', sun.live
        ? ('sun ' + alt + '\u00b0 up \u00b7 ' + (sun.frac > 0.5 ? 'afternoon' : 'morning'))
        : (sun.rs.set && now > sun.rs.set
          ? ('set ' + hhmm(sun.rs.set) + ' \u00b7 night')
          : (sun.rs.rise ? ('rises ' + hhmm(sun.rs.rise)) : 'night')));
    }
    if (moon) {
      txt('skyMRise', hhmm(moon.rs.rise));
      txt('skyMSet', hhmm(moon.rs.set));
      txt('skyPhase', phaseName(moon.pos.illum, moon.pos.waxing) + ' \u00b7 ' +
        Math.round(moon.pos.illum * 100) + '% lit');
      txt('skyMoonState', moon.live
        ? ('moon ' + Math.round(moon.pos.alt) + '\u00b0 up \u00b7 ' +
           (moon.frac < 0.35 ? 'rising' : (moon.frac > 0.65 ? 'setting' : 'high')))
        : 'moon below the horizon');
    }
  }

  var timer = null;
  function start() {
    render();
    if (timer) clearInterval(timer);
    timer = setInterval(render, 60000);       /* every minute: the sun creeps along */
    window.addEventListener('resize', function () {
      clearTimeout(start._rz);
      start._rz = setTimeout(render, 250);
    });
  }

  window.wxSkyRender = render;
  window.wxSkyStart = start;
  window.wxSkyDebug = function (lat, lon, when) {   /* used by the test harness */
    var d = when || new Date();
    var rs = sunRiseSet(d, lat, lon);
    var alt = sunAltAz(d, lat, lon);
    return {
      sun: alt,
      riseSet: rs,
      frac: (rs.rise && rs.set) ? (d.getTime() - rs.rise.getTime()) / (rs.set - rs.rise) : null,
      up: alt.alt > SUN_H,
      arcScale: arcScale(rs.maxAlt),
      moon: moonAltAz(d, lat, lon),
      moonRiseSet: moonRiseSet(d, lat, lon),
      phase: phaseName(moonEph(d).illum, moonEph(d).waxing),
      illum: moonEph(d).illum
    };
  };

  function boot() {
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
      setTimeout(function () { if (document.getElementById('wxSky')) start(); }, 120);
    } else {
      document.addEventListener('DOMContentLoaded', function () {
        if (document.getElementById('wxSky')) start();
      });
    }
  }
  boot();
})();
