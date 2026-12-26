/* =====================================================================
   SDR PAGE  —  a handset-style remote for OpenWebRX / OpenWebRX+ receivers
   ---------------------------------------------------------------------
   A STATIC page. It never opens the receiver's own web GUI: it speaks to the
   receiver over its websocket and draws the whole display itself, so the page
   stays put and the controls drive the radio.

   Protocol (read out of the receiver's own compiled/receiver.js):
     ws://host:port/ws/           <- NOTE the trailing slash
     on open :  "SERVER DE CLIENT client=openwebrx.js type=receiver"
     out     :  {"type":"setfrequency","params":{"frequency":Hz[,"key":...]}}
                {"type":"dspcontrol","params":{"mod":"usb"}}
                {"type":"selectprofile","params":{"profile":id}}
     in      :  JSON   config{center_freq,samp_rate,fft_size,...} | smeter{value}
                       modes{value} | profiles | features | dial_frequencies
                binary byte0 = 1 FFT (Float32, dB) | 2 audio (Int16 mono, 12 kHz)
                               3 secondary FFT | 4 HD audio | 6 HD stereo
   ===================================================================== */
(function () {
"use strict";

  function el(id) { return document.getElementById(id); }

  /* Android WebViews sometimes deliver WebSocket BINARY frames as a Blob instead
     of an ArrayBuffer (WebKit ignores binaryType='arraybuffer'). Reading those
     with new Uint8Array(data) yields an EMPTY array -> no spectrum, no audio,
     and the data watchdog thinks the radio is dead (connect/disconnect loop).
     This normalises a WS frame to a Uint8Array whether it arrives as ArrayBuffer,
     a typed array, or a Blob (async). cb(null) on failure / non-binary. */
  function wsBytes(ev, cb) {
    var d = ev && ev.data;
    if (typeof d === "string") { cb(null); return; }
    if (d == null) { cb(null); return; }
    if (d instanceof ArrayBuffer) { cb(new Uint8Array(d)); return; }
    if (ArrayBuffer.isView(d)) { cb(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)); return; }
    if (typeof Blob !== "undefined" && d instanceof Blob && d.arrayBuffer) {
      d.arrayBuffer().then(function (ab) { cb(new Uint8Array(ab)); }, function () { cb(null); });
      return;
    }
    cb(null);
  }

  /* ================================ stream data stats (bytes received)
     Tally EVERY binary frame that flows through wsBytes (audio + FFT) into:
       - a live session total + a smoothed bytes/sec readout
       - a per-day accumulator, persisted in localStorage, from which we roll up
         the current WEEK and current MONTH totals.
     The readout element (id "sdrStreamStats") is refreshed on the SDR page's
     tick. All numbers are raw received bytes, width-agnostic. */
  function sdrStats() {
    this.bytes = 0;            /* session byte counter */
    this.last = 0;             /* last tick for rate */
    this.rate = 0;             /* smoothed bytes/sec */
    this.day = 0;              /* current local day string YYYYMMDD */
    this.dayBytes = 0;         /* bytes accumulated this session-day */
    this.acc = {};             /* persisted { YYYYMMDD: bytes } map */
    try {
      this.acc = JSON.parse(window.localStorage.getItem("sdr_bytes_acc") || "{}") || {};
    } catch (e) { this.acc = {}; }
    this.day = sdrDayKey();
    this.dayBytes = this.acc[this.day] || 0;
  }
  function sdrDayKey() {
    var d = new Date();
    return "" + d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  }
  var SDRS = null;
  function sdrStatsEnsure() { if (!SDRS) SDRS = new sdrStats(); return SDRS; }
  function sdrStatsHit(bytes) {
    if (!bytes) return;
    var s = sdrStatsEnsure();
    s.bytes += bytes;
    s.dayBytes += bytes;
    var now = Date.now();
    if (!s.last) s.last = now;
    else {
      var el = (now - s.last) / 1000;
      if (el > 0.05) { s.rate = s.rate * 0.9 + (bytes / el) * 0.1; s.last = now; }
    }
  }
  function sdrStatsPersist() {
    if (!SDRS) return;
    var dk = sdrDayKey();
    if (dk !== SDRS.day) {                 /* crossed midnight: bank today, start fresh */
      SDRS.acc[SDRS.day] = SDRS.dayBytes;
      SDRS.day = dk; SDRS.dayBytes = 0;
    } else {
      SDRS.acc[dk] = SDRS.dayBytes;
    }
    /* prune anything older than ~400 days to stop the map growing forever */
    var cut = sdrDayKeyMinus(400);
    try {
      for (var k in SDRS.acc) if (SDRS.acc.hasOwnProperty(k) && k < cut) delete SDRS.acc[k];
      window.localStorage.setItem("sdr_bytes_acc", JSON.stringify(SDRS.acc));
    } catch (e) {}
  }
  function sdrDayKeyMinus(days) {
    var d = new Date(); d.setDate(d.getDate() - days);
    return "" + d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  }
  function sdrStatsRollup(days) {
    var s = sdrStatsEnsure(), tot = 0, i;
    for (i = 0; i < days; i++) {
      var key = sdrDayKeyMinus(i);
      tot += (s.acc[key] || 0);
    }
    return tot;
  }
  function sdrFmtBytes(n) {
    if (!isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return n + " B";
    var k = n / 1024;
    if (k < 1024) return k.toFixed(k < 10 ? 1 : 0) + " KB";
    var m = k / 1024;
    if (m < 1024) return m.toFixed(m < 10 ? 1 : 0) + " MB";
    var g = m / 1024;
    return g.toFixed(g < 10 ? 1 : 0) + " GB";
  }
  function sdrStatsDraw() {
    if (!SDRS) return;
    var el0 = document.getElementById("sdrStreamStats");
    if (el0) {
      el0.textContent = sdrFmtBytes(SDRS.bytes) + " session \u00b7 " +
        sdrFmtBytes(Math.round(SDRS.rate)) + "/s live \u00b7 " +
        sdrFmtBytes(sdrStatsRollup(1)) + " today \u00b7 " +
        sdrFmtBytes(sdrStatsRollup(7)) + " week \u00b7 " +
        sdrFmtBytes(sdrStatsRollup(30)) + " month";
    }
  }

  /* each S-unit is 6 dB; HF IARU S9 = -73 dBm, S0 = -127 dBm */
  var DB_S0 = -127, DB_PER_S = 6;

  var STEPS = [1, 10, 100, 1000, 5000, 9000, 10000, 12500, 25000, 100000, 1000000];
  var STEP_LBL = { 1: "1 Hz", 10: "10 Hz", 100: "100 Hz", 1000: "1 kHz", 5000: "5 kHz",
                   9000: "9 kHz", 10000: "10 kHz", 12500: "12.5 kHz", 25000: "25 kHz",
                   100000: "100 kHz", 1000000: "1 MHz" };
  var BANDS = [["160m", 1840000], ["80m", 3700000], ["60m", 5350000], ["40m", 7100000], ["30m", 10125000],
               ["20m", 14100000], ["17m", 18100000], ["15m", 21100000], ["12m", 24950000],
               ["10m", 28400000], ["CB 11m", 27065000], ["6m", 50125000], ["2m", 144200000],
               ["70cm", 432000000], ["23cm", 1296000000]];
  /* Propagation beacons you can tap: 11 m (27 MHz) plus the 10 m standby that
     actually measures the path, and the Chinese 27 MHz fishery channels that show
     the China path is open. [label, Hz, mode] */
  var BEACONS = [
    ["27.500 11m beacon cluster", 27500000, "cw"],
    ["27.4996 50KS00 Moscow", 27499600, "cw"],
    ["27.510 14RS000/B France", 27510000, "cw"],
    ["27.610 69BY Costa Rica", 27610000, "cw"],
    ["27.1416 14RS000 200mW", 27141600, "cw"],
    ["27.255 15BS061 Switzerland", 27255000, "cw"],
    ["27.175 153SD101 Thailand", 27175000, "cw"],
    ["26.965 155TW321 Taiwan", 26965000, "cw"],
    ["27.245 UK pip beacon", 27245000, "am"],
    ["27.405 Germany dot beacon", 27405000, "am"],
    ["27.185 Poland CW-in-FM", 27185000, "nfm"],
    ["27.205 Sweden repeater", 27205000, "nfm"],
    ["27.555 freeband calling", 27555000, "usb"],
    ["28.200 NCDXF network", 28200000, "cw"],
    ["28.290 VR2TEN Hong Kong", 28290000, "cw"],
    ["27.4705 China fishery CH1", 27470500, "nfm"],
    ["27.995 China fishery CH21", 27995000, "nfm"]
  ];
  /* [display name, modulation id]. The id is what the receiver wants, and it is
     NOT the display name: "FM" is really "nfm" on an OpenWebRX server, and
     sending "fm" is silently accepted but produces NO audio at all. */
  var FALLBACK_MODES = [["AM", "am"], ["LSB", "lsb"], ["USB", "usb"],
                        ["CW", "cw"], ["SAM", "sam"], ["FM", "nfm"], ["WFM", "wfm"]];
  /* These four are always visible as buttons; everything else the receiver
     offers (CW, SAM, WFM, ...) goes in the "more" dropdown beside them. */
  var PRIMARY_MODES = ["am", "nfm", "usb", "lsb"];
  var PRIMARY_ORDER = { am: 0, nfm: 1, usb: 2, lsb: 3 };
  var DB_MIN = -120, DB_MAX = -30;          /* fallback window if the server says nothing */
  var CENTRE_COLOUR = "#ff2b2b";            /* solid red centre marker on both canvases */
  var WF_LUT = null;                        /* 256-entry colour table from the server scheme */

  var S = {
    ws: null, connected: false, ready: false,
    radios: [], pick: -1,
    freq: 27065000, mode: "AM", step: 1000, tuneAt: null, zoom: 1, lastFft: null,    visCenter: null, dragLive: false,
    drawC: 0,                                 /* centre the DISPLAYED frame was captured at - updated only on new FFT, never by the receiver echo. Decouples the draw from S.center so a tuner confirmation cannot flash the picture back. */
    panHz: 0,                                 /* view-pan offset (Hz) added to frameHz(): slides the visible window across the buffered frame while zoomed in. Driven by dragging the TOP RULER. Clamped to the buffered pan room in clampPan(). */
    wfMin: -120, wfMax: -30, wfUser: false, centerKnown: 0,
    rateOf: { 2: 12000, 4: 48000, 6: 48000 }, estByType: {}, rulerLabels: [], rds: null,
    proto: "owrx", kiwi: null, kiwiTs: null, kiwiTimer: null, audioUnlocked: false,
    center: 0, bw: 0, fftSize: 0,
    smeterDb: DB_S0, smeterOffset: 0, modeBp: null,
    smAgc: "med", smDisp: null,      /* S-meter ballistics speed + smoothed level */
    audioCtx: null, nextPlay: 0, playing: false,
    audioComp: "adpcm", fftComp: "adpcm",
    rate: 12000,
    spec: null, sctx: null,
    water: null, wctx: null,
    hist: null, hctx: null, hRow: 0,
    keys: "", keyOpen: false
  };

  /* ---------------------------------------------------------- formatting */
  function pad3(hz) { return (hz / 1e6).toFixed(3).padStart(7, "0"); }
  function put(x) { return x.toFixed(1); }

  function fmtShort(hz) {
    if (hz >= 1e6) return (hz / 1e6).toFixed(4) + " MHz";
    return Math.round(hz / 1e3) + " kHz";
  }

  function bandName(hz) {
    var best = "", d = Infinity;
    BANDS.forEach(function (b) { var x = Math.abs(hz - b[1]); if (x < d) { d = x; best = b[0]; } });
    if (d < 1500000) return best;
    if (hz >= 87500000 && hz <= 108000000) return "FM broadcast";
    if (hz >= 530000 && hz <= 1710000) return "MW broadcast";
    if (hz >= 2300000 && hz <= 26100000) return "shortwave";
    if (hz >= 47000000 && hz <= 70000000) return "TV / 6m";
    return "";
  }

  function dbToS(db) { return Math.max(0, Math.min(15, (db - DB_S0) / DB_PER_S)); }

  function sLabel(s) {
    if (s < 9) return "S" + Math.round(s);
    var over = Math.round((s - 9) * DB_PER_S);
    return over > 0 ? "S9+" + over : "S9";
  }

  /* The reading beside the meter must use the SAME scale as the bar, which runs
     from -127 dBm (S0) to -13 dBm (S9+60 = full scale). dbToS() is clamped to the
     needle's 15 S-units, so feeding it to the text stopped the count at S9+36 -
     the bar kept climbing while the number froze. */
  function sLabelAt(dbm) {
    var s = (Number(dbm) - DB_S0) / DB_PER_S;
    if (!isFinite(s) || s < 0) s = 0;
    if (s < 9) return "S" + Math.round(s);
    var over = Math.round((s - 9) * DB_PER_S);
    return over > 0 ? "S9+" + over : "S9";
  }

  function status(msg, cls) {
    var t = el("sdrStatus");
    if (!t) return;
    t.textContent = msg || "";
    t.className = "sdr-status" + (cls ? " " + cls : "");
  }
  /* route to the on-screen connection log (see index.html 📋 Log / Logs view) */
  function logW(lvl, msg, src) { try { window.wrLog && window.wrLog(lvl, msg, src || "sdr"); } catch (e) {} }

  /* ------------------------------------------------------------- receivers */
  function sdrKeyFor(url, name) {
    /* The owner's receiver only accepts a tune (or a band change) when the request
       carries its magic key. The old test matched one LAN address and one public IP,
       so the day the address changed the receiver quietly ignored every tune - the
       dial moved, the radio did not, and the display ended up stale.
       A receiver with no key configured ignores a stray key, so sending it is safe. */
    return "memagic";
  }

  /* This page speaks ONE protocol: the OpenWebRX websocket. The bundled list is
     mostly KiwiSDR (1208 of 1820) and WebSDR/UberSDR, which can never answer that
     handshake - offering them here just produced "connecting... disconnected".
     Keep OpenWebRX entries (plus anything with no type at all, so a future list
     that drops the field still works); the others open from the map instead. */
  function isOpenWebrx(r) {
    var s = String((r && (r.src || r.s)) || "").toLowerCase();
    if (!s) return true;                       /* unknown -> give it a chance */
    return s.indexOf("openwebrx") >= 0;
  }
  function isOfflineRec(r) {
    var o = r && r.offline;
    return o === 1 || o === "1" || o === true || o === "true";
  }
  function goodList() {
    try {
      var a = JSON.parse(localStorage.getItem("sdr_good") || "[]");
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function markGood(url) {
    if (!url) return;
    var l = goodList().filter(function (u) { return u !== url; });
    l.unshift(url);
    try { localStorage.setItem("sdr_good", JSON.stringify(l.slice(0, 60))); } catch (e) {}
  }
  /* ======================================================= KiwiSDR protocol
     A SECOND protocol behind the same UI (1208 of the bundled 1820 receivers).
     Verified live against a real KiwiSDR:
       - two sockets, both with the same 62-bit session id:
             /ws/kiwi/<ts>/SND   audio (and spectrum), /ws/kiwi/<ts>/W/F  waterfall
       - "SET auth t=kiwi p=#" is sent TWICE; the second one is what makes the
         receiver send cfg_loaded
       - "SET AR OK in=12000 out=48000" must be a REPLY to the receiver's
         "audio_init=... audio_rate=..." message. Sent sooner the socket is closed
         with 1005 and nothing ever streams - that single ordering rule is the
         whole reason this protocol looked impossible at first.
       - SND frame: "SND" + flags + 4-byte seq + 2-byte S-meter, samples from
         byte 10 (mono) / 20 (stereo), 16-bit, endianness from flags bit0
       - any non-"SND" frame on that socket is the spectrum (values from byte 5)
       - W/F frame: 1040 bytes = 16-byte header + 1024 waterfall values, one line
         per frame; the newest line doubles as the spectrum
     Frequency is kHz (not Hz) and mode names differ slightly (FM, not WFM). */
  var KIWI_MODES = {
    am:   { mod: "am",   lo: -4000, hi: 4000 },
    sam:  { mod: "sam",  lo: -4000, hi: 4000 },
    lsb:  { mod: "lsb",  lo: -2700, hi: -300 },
    usb:  { mod: "usb",  lo: 300,   hi: 2700 },
    cw:   { mod: "cw",   lo: 400,   hi: 800  },
    cwn:  { mod: "cwn",  lo: 400,   hi: 800  },
    nfm:  { mod: "nfm",  lo: -5000, hi: 5000 },
    fm:   { mod: "fm",   lo: -5000, hi: 5000 },
    wfm:  { mod: "fm",   lo: -8000, hi: 8000 },
    dig:  { mod: "usb",  lo: 300,   hi: 2700 }
  };
  var KIWI_LIST = ["AM", "SAM", "LSB", "USB", "CW", "NFM", "FM"];
  function kiwiHost(url) {
    var h = String(url || "").replace(/^wss?:\/\//i, "").replace(/^https?:\/\//i, "");
    h = h.replace(/[#?].*$/, "").replace(/\/+$/, "");
    if (h.indexOf("/") > 0) h = h.substring(0, h.indexOf("/"));
    if (!/:\d+$/.test(h)) h += ":8073";
    return h;
  }
  function kiwiConnect(hz) {
    if (S.kiwi) kiwiDisconnect();
    var r = S.radios[S.pick];
    var host = kiwiHost(r && r.url);
    S.proto = "kiwi";
    S.userClosed = false;
    logW("info", "Connecting to KiwiSDR " + (r && (r.name || r.url) || host) + "…");
    S.kiwiTs = String(Math.floor(Math.random() * 4.6e18));   /* fresh session id per connect */
    S.kiwi = { host: host, snd: null, wf: null, ready: false, dbMin: -100, dbMax: 0,
               smeterRaw: 0, frames: 0, wfLines: 0 };
    S.rateOf = { 2: 12000, 4: 12000, 6: 12000 };       /* kiwi audio is 12 kHz */
    S.kiwi.adpcm = { stepIndex: 0, predictor: 0 };
    S.audioComp = "none";                              /* SET compression=0 below */
    S.wfMin = -100; S.wfMax = 0; wfShowLevels();
    var base = (String(r.url).indexOf("https://") === 0 ? "wss://" : "ws://") + host + "/ws/kiwi/" + S.kiwiTs;
    /* ---- audio socket */
    var s = new WebSocket(base + "/SND");
    S.kiwi.snd = s;
    s.binaryType = "arraybuffer";
    var stage = 0;
    s.onopen = function () {
      S.connected = true; setConnBtn(true);
      try { drawFreq(); } catch (e) {}
      status("Connecting to KiwiSDR " + (r.name || host) + " …");
      logW("info", "KiwiSDR socket opened — handshaking with " + (r.name || host) + "…");
      kiwiSay("SET auth t=kiwi p=#");
    };
    s.onmessage = function (ev) {
      wsBytes(ev, function (u8) {
      if (typeof ev.data === "string" || !u8) return;
      sdrStatsHit(u8.byteLength);                /* count Kiwi audio/FFT bytes too */
      var tag = String.fromCharCode(u8[0], u8[1], u8[2]);
      if (tag === "MSG") {
        var txt = "";
        for (var i = 4; i < u8.length; i++) txt += String.fromCharCode(u8[i]);
        if (stage === 0) {                       /* first burst -> send auth again */
          stage = 1; kiwiSay("SET auth t=kiwi p=#");
        } else if (stage === 1 && /(^| )cfg_loaded/.test(txt)) {
          stage = 2; kiwiSay("SET AR OK in=12000 out=48000");   /* the gate */
        } else if (stage === 2 && /audio_init/.test(txt)) {
          stage = 3;
          kiwiSay("SERVER DE CLIENT openwebrx.js SND");
          kiwiSay("SET dbug_v=0,0,0,0,0");
          kiwiSay("SET browser=WorldRadio");
          /* ready FIRST: kiwiTune() refuses to send until it is set, and a KiwiSDR
             does not stream audio until it has been told a mode and frequency */
          S.kiwi.ready = true;
          kiwiTune(true);
          kiwiSay("SET agc=1 hang=0 thresh=-100 slope=6 decay=1000 manGain=50");
          kiwiSay("SET compression=0");
          kiwiSay("SET ident_user=");
          kiwiSay("SET require_id=0");
          status("Connected \u00b7 " + (r.name || host) + " (KiwiSDR)", "ok");
          logW("ok", "Connected to KiwiSDR " + (r.name || host) + ".");
          setModes(KIWI_LIST);
          markGood(r.url);
          startAudio();
          kiwiStart();
          startDataWatchdog(r);
        }
        var ad = txt.match(/audio_adpcm_state=(-?\d+),(-?\d+)/);
        if (ad) { kiwiAdpcmReset(); S.kiwi.adpcm.stepIndex = Math.max(0, Math.min(88, +ad[1])); S.kiwi.adpcm.predictor = +ad[2]; }
        var cf = txt.match(/center_freq=(\d+)/), bw = txt.match(/bandwidth=(\d+)/);
        /* The receiver answering mid-drag used to set visCenter back to ITS centre, so the
       display jumped backwards and then forwards again on the next move - the owner saw
       it as a spring. Accept the receiver's centre only when the user is not actively
       tuning (and has not been for a moment); until then the DIAL owns the display. */
    if (cf) { S.center = +cf[1]; if (userTuneQuiet()) S.visCenter = S.center; }
        if (bw) S.bw = +bw[1];
        if (cf || bw) { drawScale(); redrawLast(); }
        return;
      }
      if (tag === "SND") { kiwiSnd(u8); return; }
      kiwiSpectrum(u8, 5);                       /* any other frame = spectrum */
      });
    };
    s.onclose = function (ev) { kiwiClosed(ev, r); };
    s.onerror = function () { S.lastError = "Cannot reach " + (r.name || host) + " (KiwiSDR)."; };
    /* ---- waterfall socket */
    var w = new WebSocket(base + "/W/F");
    S.kiwi.wf = w;
    w.binaryType = "arraybuffer";
    w.onopen = function () {
      kiwiWSay("SET auth t=kiwi p=#");
      kiwiWSay("SERVER DE CLIENT openwebrx.js W/F");
      kiwiWSay("SET send_dB=1"); kiwiWSay("SET zoom=0 start=0");
      kiwiWSay("SET maxdb=0 mindb=-100"); kiwiWSay("SET interp=13");
      kiwiWSay("SET window_func=2"); kiwiWSay("SET wf_speed=4");
    };
    w.onmessage = function (ev) {
      wsBytes(ev, function (u8) {
      if (!u8) return;
      sdrStatsHit(u8.byteLength);                  /* count Kiwi waterfall bytes too */
      if (String.fromCharCode(u8[0], u8[1], u8[2]) !== "W/F") return;
      S.kiwi.wfLines++;
      kiwiSpectrum(u8, 16);                      /* 16-byte header, then 1024 values */
      });
    };
    S.kiwiTimer = setInterval(function () { try { kiwiSay("SET keepalive"); kiwiWSay("SET keepalive"); } catch (e) {} }, 5000);
  }
  function kiwiSay(line) { try { if (S.kiwi && S.kiwi.snd && S.kiwi.snd.readyState === 1) S.kiwi.snd.send(line); } catch (e) {} }
  function kiwiWSay(line) { try { if (S.kiwi && S.kiwi.wf && S.kiwi.wf.readyState === 1) S.kiwi.wf.send(line); } catch (e) {} }
  function kiwiStart() { try { startAudio(); } catch (e) {} }
  function kiwiDisconnect() {
    if (S.kiwiTimer) { clearInterval(S.kiwiTimer); S.kiwiTimer = null; }
    if (S.kiwi) {
      try { if (S.kiwi.snd) S.kiwi.snd.close(); } catch (e) {}
      try { if (S.kiwi.wf) S.kiwi.wf.close(); } catch (e) {}
      S.kiwi = null;
    }
  }
  function kiwiClosed(ev, r) {
    var wasUp = S.connected, byUser = S.userClosed;
    if (S.lastError) { status(S.lastError, "bad"); logW("err", S.lastError); S.lastError = ""; }
    else if (!S.gotData) {
      status((r && (r.name || r.url) || "That KiwiSDR") + " refused the connection — it may be full or offline.", "bad");
      logW("err", ((r && (r.name || r.url)) || "That KiwiSDR") + " refused connection — full/offline?");
    } else { status("Disconnected.", ""); logW("warn", "KiwiSDR socket closed."); }
    S.connected = false; setConnBtn(false);
    updateStatus();
    /* auto-reconnect the Kiwi path too (it had none before) */
    if (wasUp && S.gotData && !byUser && S.radios && S.radios[S.pick]) {
      if (S._reTries === undefined) S._reTries = 0; else S._reTries++;
      var d2 = Math.min(300 * S._reTries, 4000);
      S._reTimer && clearTimeout(S._reTimer);
      S._reTimer = setTimeout(function () {
        if (S._reTries > 20) { status("Gave up reconnecting.", "bad"); logW("err", "Gave up reconnecting to KiwiSDR."); return; }
        logW("info", "Auto-reconnecting (KiwiSDR, " + S._reTries + ")…");
        kiwiConnect();
      }, d2);
    } else { S._reTries = 0; }
  }
  /* KiwiSDR sends IMA ADPCM. Its decoder (ImaAdpcmDecode) uses the TEXTBOOK order -
     take the step for the CURRENT index, apply the nibble, THEN advance the index -
     while the OpenWebRX codec in this same file advances first and uses the leftover
     step. They are genuinely different, so this file keeps both. Flag bits are the
     receiver's own: 0x08 stereo, 0x10 compressed, 0x40 squelch, 0x80 little-endian. */
  function kiwiAdpcmReset() { if (S.kiwi) S.kiwi.adpcm = { stepIndex: 0, predictor: 0 }; }
  function kiwiAdpcmNibble(n, st) {
    var step = IMA_STEP[st.stepIndex];
    var diff = step >> 3;
    if (n & 1) diff += step >> 2;
    if (n & 2) diff += step >> 1;
    if (n & 4) diff += step;
    if (n & 8) diff = -diff;
    st.predictor += diff;
    if (st.predictor > 32767) st.predictor = 32767;
    else if (st.predictor < -32768) st.predictor = -32768;
    st.stepIndex += IMA_IDX[n];
    if (st.stepIndex < 0) st.stepIndex = 0;
    else if (st.stepIndex > 88) st.stepIndex = 88;
    return st.predictor;
  }
  function kiwiSnd(u8) {
    if (u8.length < 12) return;
    S.gotData = true;
    var flags = u8[3];
    S.kiwi.smeterRaw = (u8[8] << 8) | u8[9];
    S.smeterDb = S.kiwi.smeterRaw / 10 - 127;   /* Kiwi client: dBm_biased = raw/10, dBm = biased - 127 */
    drawSmeter();
    var stereo = !!(flags & 0x08);
    var compressed = !!(flags & 0x10);
    var squelched = !!(flags & 0x40);
      S.squelched = squelched;   /* the scanner reads this */
    var little = !!(flags & 0x80);
    var off = stereo ? 20 : 10;
    if (u8.length - off < 8) return;
    var pcm;
    if (compressed) {
      if (!S.kiwi.adpcm) kiwiAdpcmReset();
      var bytes = u8.length - off;
      pcm = new Int16Array(bytes * 2);
      var st = S.kiwi.adpcm;
      for (var b = 0; b < bytes; b++) {
        var by = u8[off + b];
        pcm[b * 2] = kiwiAdpcmNibble(by & 0x0F, st);
        pcm[b * 2 + 1] = kiwiAdpcmNibble((by >> 4) & 0x0F, st);
      }
    } else {
      var n = (u8.length - off) >> 1;
      pcm = new Int16Array(n);
      var dv = new DataView(u8.buffer, u8.byteOffset + off, n * 2);
      for (var i = 0; i < n; i++) pcm[i] = dv.getInt16(i * 2, little);
    }
    if (squelched) pcm.fill(1);
    S.kiwi.frames++;
    S.kiwi.samples = (S.kiwi.samples || 0) + pcm.length;
    S.kiwi.comp = compressed; S.kiwi.flags = flags;
    if (!S.kiwi.t0) S.kiwi.t0 = performance.now();
    for (var q = 0; q < pcm.length; q += 8) {          /* cheap level stats for diagnosis */
      var v = pcm[q] < 0 ? -pcm[q] : pcm[q];
      if (v > (S.kiwi.peak || 0)) S.kiwi.peak = v;
      S.kiwi.pow = (S.kiwi.pow || 0) + (pcm[q] * pcm[q]) / 64;
      S.kiwi.cnt = (S.kiwi.cnt || 0) + 1;
    }
    dbg.audio = (dbg.audio || 0) + 1;
    dbg.pickRate = "kiwi:12000";
    if (audioReady()) pushAudio(pcm, 12000);
  }
  function kiwiSpectrum(u8, off) {
    var n = u8.length - off;
    if (n < 16) return;
    var f = new Float32Array(n);
    var lo = S.kiwi ? S.kiwi.dbMin : -100, hi = S.kiwi ? S.kiwi.dbMax : 0;
    for (var i = 0; i < n; i++) f[i] = lo + (u8[off + i] / 255) * (hi - lo);
    S.lastFft = f;
    dbg.fft = (dbg.fft || 0) + 1;
    try { nfFollow(f); } catch (e) {}
    try { var _pk2 = fftPeakDb(); if (_pk2 !== null && S.smSrc !== "rx") { S.smeterFft = _pk2; S.smeterDb = _pk2; drawSmeter(); } } catch (e) {}
    queueFft(f);
  }
  function kiwiTune(force) {
    if (S.proto !== "kiwi" || !S.kiwi) return;
    if (!S.kiwi.ready && !force) return;
    var m = KIWI_MODES[S.mode] || KIWI_MODES.am;
    var f = (S.freq / 1000).toFixed(3);
    kiwiSay("SET mod=" + m.mod + " low_cut=" + m.lo + " high_cut=" + m.hi + " freq=" + f);
  }

  /* which protocol does this receiver speak? The bundled list says so (`src`). */
  function protoOf(r) {
    var s = String((r && (r.src || r.s)) || "").toLowerCase();
    if (s.indexOf("kiwi") >= 0) return "kiwi";
    if (s.indexOf("openwebrx") >= 0 || !s) return "owrx";
    return "other";
  }

  function buildPick() {
    var sel = el("sdrPick");
    if (!sel) return;
    var list = [], skipped = 0, total = 0;

    try {
      var pub = (typeof sdrItems !== "undefined" && Array.isArray(sdrItems)) ? sdrItems : [];
      total = pub.length;
      var good = goodList();
      pub.forEach(function (r) {
        if (!r || !r.url) return;
        var pr = protoOf(r);
        if ((pr !== "owrx" && pr !== "kiwi") || isOfflineRec(r)) { skipped++; return; }
        list.push({ name: r.name || r.url, loc: r.loc || r.cs || "", url: r.url,
                    alt: r.alt || "",          /* LAN/public alternate, if the list has one */
                    src: r.src || r.s || "", proto: pr, wasGood: good.indexOf(r.url) >= 0 });
      });
      /* receivers that have worked before float to the top - with 400 of them,
         finding a live one again matters more than the list's original order */
      list.sort(function (a, b) { return (b.wasGood ? 1 : 0) - (a.wasGood ? 1 : 0); });
    } catch (e) {}

    /* the owner's own receiver goes on top */
    try {
      if (typeof MY_SDR_NAME !== "undefined" && typeof MY_SDR_URL !== "undefined") {
        list = list.filter(function (r) { return r.url !== MY_SDR_URL; });
        list.unshift({ name: MY_SDR_NAME, loc: "my receiver", url: MY_SDR_URL,
                   alt: (typeof MY_SDR_URL_ALT !== "undefined" ? MY_SDR_URL_ALT : ""),
                   src: "openwebrx", proto: "owrx", mine: true });
      }
    } catch (e2) {}

    S.radios = list;
    sel.innerHTML = "";
    var ph = document.createElement("option");
    ph.value = "-1";
    ph.textContent = (skipped
      ? "— pick a receiver (" + list.length + " of " + total + " usable) —"
      : "— pick a receiver (" + list.length + ") —") +
      (S.kwCount ? "" : "");
    sel.appendChild(ph);

    list.forEach(function (r, i) {
      var o = document.createElement("option");
      o.value = String(i);
      o.textContent = (r.wasGood ? "\u2713 " : "") + (r.name || "Unknown") + (r.loc ? "  ·  " + r.loc : "");
      sel.appendChild(o);
    });

    var saved = null;
    try { saved = localStorage.getItem("sdr_pick"); } catch (e3) {}
    if (saved !== null && +saved >= 0 && +saved < list.length) {
      sel.value = saved;
      S.pick = +saved;
    } else if (list.length > 0) {
      /* auto-select the first receiver (the owner's own) if nothing saved */
      sel.value = "0";
      S.pick = 0;
      try { localStorage.setItem("sdr_pick", "0"); } catch (e4) {}
    }
  }

  /* ---- quick access buttons (below the S-meter) ----------------------------
     Six slots for the frequencies he actually uses. Tap = tune (+ its mode).
     Pencil = edit: tap a slot and it stores whatever he is listening to now.
     Long-press a slot = clear it. Kept in localStorage so it survives updates. */
  var QK_MAX = 12, qkEdit = false;
  function qkLoad() { try { var a = JSON.parse(localStorage.getItem("sdr_quick") || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function qkSave(a) { try { localStorage.setItem("sdr_quick", JSON.stringify(a.slice(0, QK_MAX))); } catch (e) {} }
  function qkFmt(hz) { return (hz / 1e6).toFixed(3); }
  function qkModeShort(m) {
    m = String(m || "").toLowerCase();
    return m === "nfm" ? "FM" : (m === "wfm" || m === "fm") ? "WFM" : m.toUpperCase();
  }
  /* ---- device status in the SDR header: network-signal bars + battery ----
     Battery: web Battery API (live events) first; the Android bridge
     (Bridge.battery) as fallback; otherwise shown as full/plugged (PC).
     Signal: navigator.connection (effectiveType/downlink) mapped to 0-6
     bars; the Android bridge (Bridge.netSignal: WiFi RSSI / cell type)
     as fallback.  This is the DEVICE's internet signal, not the radio. */
  function sdrSigSet(n, label) {
    n = Math.max(0, Math.min(6, n | 0));
    var w = el("sdrSig");
    if (!w) return;
    var bars = w.children;
    for (var i = 0; i < bars.length; i++) bars[i].classList.toggle("on", i < n);
    if (label) w.title = label;
    var sigs = document.querySelectorAll(".devsig");
    for (var k = 0; k < sigs.length; k++) {
      var bb = sigs[k].children;
      for (var m = 0; m < bb.length; m++) bb[m].classList.toggle("on", m < n);
      if (label) sigs[k].title = label;
    }
  }
  function sdrBattSet(level, charging) {
    level = (typeof level === "number" && isFinite(level)) ? level : 1;
    var pct = Math.max(0, Math.min(100, Math.round(level * 100)));
    var f = el("sdrBattFill"), t = el("sdrBattPct"), w = el("sdrBatt");
    if (f) {
      f.style.width = pct + "%";
      f.style.background = pct < 20 ? "#ff4d4d" : (pct <= 50 ? "#ffb020" : "#28e07a");
    }
    if (t) t.textContent = pct + "%" + (charging ? " \u26a1" : "");
    if (w) w.title = "battery " + pct + "%" + (charging ? " (charging)" : "");
    var fills = document.querySelectorAll(".devfill");
    for (var i = 0; i < fills.length; i++) {
      fills[i].style.width = pct + "%";
      fills[i].style.background = pct < 20 ? "#ff4d4d" : (pct <= 50 ? "#ffb020" : "#28e07a");
    }
    var pcts = document.querySelectorAll(".devpct");
    for (var j = 0; j < pcts.length; j++) pcts[j].textContent = pct + "%" + (charging ? " \u26a1" : "");
  }
  function sdrNetBars(c) {
    if (!navigator.onLine) return 0;
    var t = c.effectiveType || "", dl = c.downlink || 0;
    if (t === "slow-2g") return 1;
    if (t === "2g") return 2;
    if (t === "3g") return dl >= 1 ? 4 : 3;
    if (dl >= 20) return 6;
    if (dl >= 8) return 5;
    if (dl >= 3) return 4;
    if (dl >= 1) return 3;
    return 2;
  }
  function sdrDevStatusInit() {
    if (!el("sdrDevStatus")) return;
    if (window.__sdrDevInitDone) return;
    window.__sdrDevInitDone = true;
    var battMode = "none";
    function battFromBridge() {
      try {
        if (window.Bridge && typeof window.Bridge.battery === "function") {
          var d = JSON.parse(window.Bridge.battery());
          if (d && typeof d.level === "number") { sdrBattSet(d.level / 100, !!d.charging); battMode = "bridge"; return true; }
        }
      } catch (e) {}
      return false;
    }
    function battApi() {
      if (!navigator.getBattery) return false;
      var settled = false;
      try {
        navigator.getBattery().then(function (b) {
          if (settled) return; settled = true; battMode = "api";
          sdrBattSet(b.level, b.charging);
          if (b.addEventListener) {
            b.addEventListener("levelchange", function () { sdrBattSet(b.level, b.charging); });
            b.addEventListener("chargingchange", function () { sdrBattSet(b.level, b.charging); });
          }
        }).catch(function () {
          if (!settled) { settled = true; if (!battFromBridge()) { battMode = "full"; sdrBattSet(1, true); } }
        });
      } catch (e) { return false; }
      setTimeout(function () {
        if (!settled) { settled = true; if (!battFromBridge()) { battMode = "full"; sdrBattSet(1, true); } }
      }, 2000);
      return true;
    }
    /* Native bridge first: on Android WebView the browser battery API can
       hang or report stub values, while Bridge.battery() reads the real
       BatteryManager. On PC (no bridge battery) the browser API is used. */
    if (!battFromBridge()) battApi();
    setInterval(function () { if (battMode === "bridge" || battMode === "none") battFromBridge(); }, 30000);
    var netMode = "none";
    function netFromBridge() {
      try {
        if (window.Bridge && typeof window.Bridge.netSignal === "function") {
          var d = JSON.parse(window.Bridge.netSignal());
          if (d && typeof d.bars === "number") { sdrSigSet(d.bars, "network " + (d.type || "") + " " + d.bars + "/6"); netMode = "bridge"; return true; }
        }
      } catch (e) {}
      return false;
    }
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    function netUpd() {
      if (netFromBridge()) return;
      if (conn) {
        var dl = conn.downlink || 0;
        sdrSigSet(sdrNetBars(conn), "network " + (conn.effectiveType || "?") + (dl ? " ~" + dl + " Mb/s" : ""));
        netMode = "api";
      } else {
        sdrSigSet(navigator.onLine ? 4 : 0, navigator.onLine ? "network connected" : "offline");
        netMode = "assume";
      }
    }
    netUpd();
    if (conn && conn.addEventListener) conn.addEventListener("change", netUpd);
    window.addEventListener("online", netUpd);
    window.addEventListener("offline", function () { sdrSigSet(0, "offline"); });
    setInterval(netUpd, 15000);
  }
    /* battery/signal clusters must start at app launch too (Home/Weather/
     Airport headers), not only when the SDR page wires up */
  function devStart() { try { sdrDevStatusInit(); } catch (e) {} }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", devStart);
  else devStart();
  setTimeout(devStart, 300);
  setTimeout(devStart, 1500);
  function qkBuild() {
    var host = el("sdrQuick");
    if (!host) return;
    var a = qkLoad();
    host.innerHTML = "";
    for (var i = 0; i < QK_MAX; i++) (function (i) {
      var e2 = a[i] || null;
      var b = document.createElement("button");
      b.className = "qk" + (e2 ? "" : " empty");
      b.textContent = e2 ? qkFmt(e2.hz) + (e2.mode ? " " + qkModeShort(e2.mode) : "") : "+";
      b.title = qkEdit
        ? (e2 ? "tap: store the frequency you are on now here" : "tap: store the current frequency here")
        : (e2 ? "tune to " + qkFmt(e2.hz) + " MHz" + (e2.mode ? " " + qkModeShort(e2.mode) : "") + "  (long-press clears)" : "empty - tap \u270e edit, then tap here");
      b.onclick = function (ev) {
        try { ev.stopPropagation(); } catch (e) {}
        if (qkEdit) {
          var cur = qkLoad();
          cur[i] = { hz: S.freq, mode: S.mode };
          qkSave(cur);
          qkBuild();
          try { status("Quick " + (i + 1) + " = " + qkFmt(S.freq) + " " + qkModeShort(S.mode)); } catch (e) {}
          return;
        }
        if (!e2) { qkEdit = true; qkBuild(); return; }
        try { if (e2.mode) setMode(e2.mode, true); } catch (e) {}
        S.visCenter = e2.hz;
        S.userTuneAt = Date.now();
        setFreq(e2.hz, true);
        scheduleDisplay();
        qkMark();
      };
      var hold = null;
      b.addEventListener("pointerdown", function () {
        hold = setTimeout(function () {
          var cur = qkLoad();
          if (cur[i]) { cur[i] = null; qkSave(cur); qkBuild(); try { status("Quick " + (i + 1) + " cleared"); } catch (e) {} }
        }, 700);
      });
      ["pointerup", "pointerleave", "pointercancel"].forEach(function (k) {
        b.addEventListener(k, function () { if (hold) { clearTimeout(hold); hold = null; } });
      });
      host.appendChild(b);
    })(i);
    var eb = document.createElement("button");
    eb.className = "qkedit" + (qkEdit ? " on" : "");
    eb.textContent = qkEdit ? "\u2713 done" : "\u270e edit";
    eb.title = "program the quick buttons: tap \u270e, then tap a slot to store the frequency you are on";
    eb.onclick = function (ev) { try { ev.stopPropagation(); } catch (e) {} qkEdit = !qkEdit; qkBuild(); };
    host.appendChild(eb);
    qkMark();
  }
  function qkMark() {
    var host = el("sdrQuick");
    if (!host) return;
    var a = qkLoad(), b = host.querySelectorAll(".qk");
    for (var i = 0; i < b.length; i++) {
      var e2 = a[i];
      try { b[i].classList.toggle("on", !!(e2 && Math.abs((e2.hz || 0) - S.freq) < 50)); } catch (e) {}
    }
  }

  /* ---- per-receiver S-meter calibration -----------------------------------
     The offset that turns a receiver's dBFS into dBm belongs to THAT box: his own
     Pi is calibrated by hand, someone else's receiver in another country is not -
     a different SDR, a different gain, several dB away. So the manual offset is
     stored PER RECEIVER (host:port). A receiver with no stored offset goes back to
     the automatic mode, which zeroes the meter on that receiver's own noise floor.
     Returning to his own receiver restores his hand setting. */
  function calRxKey() {
    var r = (S.radios && S.radios[S.pick]) || null;
    var u = r && (r.url || r.host);
    if (!u) return "";
    var m = String(u).match(/^[a-z]+:\/\/([^\/:]+)(?::(\d+))?/i);
    if (m) return m[1].toLowerCase() + ":" + (m[2] || "80");
    return String(u).replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
  }
  var _calCache = null;
  function calLoad() {
    if (_calCache) return _calCache;
    try { _calCache = JSON.parse(localStorage.getItem("sdr_cal_rx") || "{}") || {}; } catch (e) { _calCache = {}; }
    return _calCache;
  }
  function calGet(k) { var o = calLoad(); return (k && o[k]) ? o[k] : null; }
  function calPut(k, off) {
    if (!k || !isFinite(off)) return;
    var o = calLoad();
    o[k] = { off: Math.round(off * 10) / 10, t: Date.now() };
    try { localStorage.setItem("sdr_cal_rx", JSON.stringify(o)); } catch (e) {}
  }
  function calForget(k) {
    var o = calLoad();
    if (o[k]) { delete o[k]; try { localStorage.setItem("sdr_cal_rx", JSON.stringify(o)); } catch (e) {} }
  }
  /* called when a receiver is chosen: restore its own calibration, or fall back to
     the automatic noise-floor zero for that receiver */
  /* Ask an OpenWebRX receiver for ITS OWN published S-meter calibration
   (rig_skin offsets in its init.js). No manual cal -> use the radio's. */
function rxFetchText(url, cb) {
  var done = false;
  function fin(t) { if (!done) { done = true; cb(t || ""); } }
  try {
    if (window.Bridge && Bridge.fetchUrlH) {
      var cbn = "__rxcal_" + Math.floor(Math.random() * 1e9);
      window[cbn] = fin;
      Bridge.fetchUrlH(url, "", "", cbn);
      setTimeout(function () { fin(""); }, 8000);
      return;
    }
  } catch (e) {}
  try {
    var isPc = (window.chrome && window.chrome.webview) || location.port === "8770" || location.port === "8771";
    if (isPc) {
      fetch("http://127.0.0.1:8771/api/proxy?u=" + encodeURIComponent(url), { cache: "no-store" })
        .then(function (r) { return r.ok ? r.text() : ""; }).then(fin).catch(function () { fin(""); });
      setTimeout(function () { fin(""); }, 8000);
      return;
    }
  } catch (e) {}
  fetch(url, { cache: "no-store" }).then(function (r) { return r.ok ? r.text() : ""; }).then(fin).catch(function () { fin(""); });
  setTimeout(function () { fin(""); }, 8000);
}
function rxFetchCal(r) {
  if (!r) return;
  var u = r.url || r.host || "";
  if (!u) return;
  var m2 = String(u).split("#")[0].match(/^(https?:\/\/[^\/]+)/i);
  if (!m2) return;
  rxFetchText(m2[1] + "/static/plugins/receiver/init.js", function (txt) {
    if (!txt) return;
    var hf = txt.match(/offset_hf\s*:\s*(-?[\d.]+)/);
    var vhf = txt.match(/offset_vhf\s*:\s*(-?[\d.]+)/);
    if (!hf && !vhf) return;
    var cal = {};
    if (hf) cal.hf = parseFloat(hf[1]);
    if (vhf) cal.vhf = parseFloat(vhf[1]);
    S.smRxCal = cal;
    try { drawSmeter(); calShow(); } catch (e) {}
  });
}
function calApplyForRx() {
    var k = calRxKey();
    S.calKey = k;
    if (!k) return;
    var e = calGet(k);
    if (e && isFinite(e.off)) { S.smeterOffset = e.off; S.smCalManual = true; }
    else { S.smCalManual = false; S._nf = null; S.smeterFloor = null; }
    /* receiver-native meter + waterfall (see rxFetchCal) */
    var _r = (S.radios && S.radios[S.pick]) || null;
    S.smNative = false; S.smRxCal = null; S.wfFromRx = false;
    try { S.smNative = !!(_r && typeof protoOf === 'function' && protoOf(_r) === 'kiwi'); } catch (e) {}
    var _lk2 = wfLockGet(k);
    if (_lk2 && isFinite(_lk2.min) && isFinite(_lk2.max)) { S.wfMin = +_lk2.min; S.wfMax = +_lk2.max; S.wfUser = true; wfShowLevels(); } else { S.wfUser = false; }
    if (!S.smNative && !S.smCalManual) rxFetchCal(_r);
    S.smDisp = null;
    var o = el("sdrOffset");
    if (o && isFinite(S.smeterOffset)) o.value = String(Math.max(-120, Math.min(0, Math.round(S.smeterOffset))));
    try { drawSmeter(); } catch (e2) {}
    try { calShow(); } catch (e3) {}
  }
  function calRemember() {
    var k = S.calKey || calRxKey();
    calPut(k, S.smeterOffset);
    try { calShow(); } catch (e) {}
  }
  function calShow() {
    var r = el("sdrCalRead");
    if (!r) return;
    var cur = S.smeterOffset;
    var sp = (cur <= -73) ? "S" + Math.max(0, Math.round((cur + 127) / 6)) : "S9+" + Math.round(cur + 73);
    var mode = S.smCalManual ? "manual" : (S.smNative ? "kiwi native dBm" : (S.smRxCal ? "receiver cal" : "auto \u00b7 noise floor"));
    r.textContent = "S9 = " + cur.toFixed(0) + " dBm (" + sp + ")  \u00b7  " + mode;
    var sc = el("sdrCalRx");
    if (sc) sc.textContent = "cal for " + (S.calKey || "this receiver");
  }

  /* --------------------------------------------------------------- connect */
  function wsFor(url) {
    var base = String(url).replace(/[#?].*$/, "").replace(/\/+$/, "");
    var out = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    if (!/^wss?:/i.test(out)) out = "ws://" + out;
    return out + "/ws/";
  }

  /* ---- alternate address (LAN vs public) -----------------------------------
     The owner's own receiver answers on the LAN at home, but the router has no
     NAT hairpin so the PUBLIC address REFUSES from inside; away from home it is
     the other way round. Use whichever worked last time, and if the socket never
     opens, swap once and remember the winner. */
  const ALT_KEY = "sdr_alt_pref";
  function altPref() { try { return JSON.parse(localStorage.getItem(ALT_KEY) || "{}"); } catch (e) { return {}; } }
  function altSet(k, on) {
    if (!k) return;
    var o = altPref();
    if (on) o[k] = 1; else delete o[k];
    try { localStorage.setItem(ALT_KEY, JSON.stringify(o)); } catch (e) {}
  }
  function rxKeyOf(r) { return String((r && r.name) || ""); }

  function connect() {
    unlockAudio();                       /* the tap's activation is needed here, not later */
    var r = S.radios[S.pick];
    if (!r || !r.url) { status("Pick a receiver at the top first.", "bad"); return; }
    disconnect(true);
    /* A user-initiated disconnect leaves userClosed = true, and a connect that
       then FAILS would be mistaken for that manual close (its onclose returns
       early), so the alternate-address retry never ran. Reset it here. */
    S.userClosed = false;
    S.lastError = "";
    S._altTried = false;
    /* each receiver carries its own S-meter calibration (his own is manual,
       everyone else's falls back to auto zeroing on their noise floor) */
    try { calApplyForRx(); } catch (e0) {}

    /* start from the address that worked last time for this receiver */
    try {
      if (r.alt && !r._altNow && altPref()[rxKeyOf(r)]) {
        var _u = r.url; r.url = r.alt; r.alt = _u;
        r._altNow = true;
      }
    } catch (eAlt) {}

    if (protoOf(r) === "kiwi") { kiwiConnect(); return; }
    S.proto = "owrx";
    /* coming back from a KiwiSDR: its 12 kHz must not leak into the OpenWebRX hd
        stream, which really is 48 kHz (playing that at 12 kHz is the slow-motion bug) */
    S.rateOf = { 2: 12000, 4: 48000, 6: 48000 };
    S.audioComp = "adpcm";
    var url = wsFor(r.url);
    status("Connecting to " + (r.name || r.url) + " …");
    logW("info", "Connecting to " + (r.name || r.url) + "…");
    console.log("[SDR] Connecting to:", url); try { S.ws = new WebSocket(url); }
    catch (e) { status("That receiver's address looks wrong.", "bad"); return; }
    S.ws.binaryType = "arraybuffer";

    S.gotData = false;
    S.openedAt = performance.now();
    S.ws.onopen = function () { console.log("[SDR] Connected!");
      S.connected = true;
      try { drawFreq(); } catch (e) {}
      /* a remembered digimode never goes through setMode(), so start its feed here */
      try { spKick(); } catch (e) {}
      S.connectedLog = true;                   /* a later manual power-off should log */
      S.userClosed = false;                    /* this is not a manual disconnect path */
      S._reTries = 0;
      S._altTried = false;
      try { altSet(rxKeyOf(r), !!r._altNow); } catch (eAp) {}
      /* the handshake the receiver's own client sends - without it no stream */
      try { S.ws.send("SERVER DE CLIENT client=openwebrx.js type=receiver"); } catch (e) {}
      status("Connected · " + (r.name || ""), "ok");
      logW("ok", "Connected to " + (r.name || r.url) + ".");
      setConnBtn(true);
      startAudio();
      send({ type: "setfrequency", params: freqParams(S.freq) });
      send({ type: "dspcontrol", params: dspParams() });
      /* The demodulator does NOT run until the client sends this one. Without
         it the server streams FFT only - no audio, and no S-meter readings. */
      send({ type: "dspcontrol", action: "start" });
      /* re-apply the server-side DSP noise reduction when an OpenWebRX receiver
         connects (nr_enabled / nr_threshold ride on connectionproperties) */
      try { send({ type: "connectionproperties", params: { nr_enabled: !!S.nr, nr_threshold: (S.nrLevel === undefined ? -20 : S.nrLevel) } }); } catch (e) {}
      /* Keepalive: NATs / proxies / shared SDR hosts drop idle sockets with no
         warning. Send a tiny keepalive every ~20s so the receiver knows we are
         alive - this stops the "keeps disconnecting on other SDR radios" pattern. */
      if (S._kaTimer) clearInterval(S._kaTimer);
      S._kaTimer = setInterval(function () { send({ type: "keepalive" }); logW("info", "keepalive"); }, 20000);
      startDataWatchdog(r);
    };

    S.ws.onmessage = function (ev) {
      if (typeof ev.data === "string") { onJson(ev.data); return; }
      wsBytes(ev, function (u8) { if (u8) { sdrStatsHit(u8.byteLength); onBinary(u8); } });
    };

    S.ws.onclose = function () {
      var wasUp = S.connected, got = S.gotData;
      var byUser = S.userClosed;
      S.connected = false;
      S.connectedLog = false;
      setConnBtn(false);
      if (byUser) { logW("info", "Socket closed (by user/reset)."); return; }
      /* NEVER OPENED: try the receiver's OTHER address before calling it dead.
         A refused socket fires onerror first (which sets lastError), so this has
         to run ABOVE the lastError check or it never runs at all - which is
         exactly why the owner's own receiver looked "offline" at home.
         Home: the public IP refuses (no NAT hairpin). Away: the LAN IP does. */
      if (!got && r.alt && !S._altTried) {
        S._altTried = true;
        var _a = r.url; r.url = r.alt; r.alt = _a;
        r._altNow = !r._altNow;
        S.lastError = "";
        logW("info", "Trying " + (r.name || "receiver") + " at its other address…");
        status("Trying the other address for " + (r.name || "this receiver") + " …");
        setTimeout(function () { try { connect(); } catch (eR) {} }, 350);
        return;
      }
      if (S.lastError) { status(S.lastError, "bad"); logW("err", S.lastError); S.lastError = ""; return; }
      if (!got) {
        status((r.name || r.url) + " refused the connection — it may be full, offline, " +
               "or not an OpenWebRX receiver (KiwiSDR / WebSDR open from the Map view).", "bad");
        logW("err", (r.name || r.url) + " refused connection — full/offline/not OpenWebRX?");
      } else { status(wasUp ? "Disconnected." : "Disconnected.", ""); logW("warn", "Socket closed."); }
      /* Auto-reconnect: shared/public receivers (NAT, proxies, or their own idle
         timeout) drop the socket without warning. If we ever got data (so it truly
         is a working receiver) and this was NOT a deliberate user disconnect, bring
         it straight back with a short backoff instead of leaving the user staring
         at "Disconnected." indefinitely. */
      var userClosed = (S.userClosed === S.ws || S.userClosed);
      if (wasUp && got && !userClosed && S.radios && S.radios[S.pick]) {
        var rx = S.radios[S.pick];
        if (S._reTries === undefined) S._reTries = 0; else S._reTries++;
        var delay = Math.min(300 * S._reTries, 4000);
        S._reTimer && clearTimeout(S._reTimer);
        S._reTimer = setTimeout(function () { reconnectNow(rx); }, delay);
      } else { S._reTries = 0; }
    };

    S.ws.onerror = function (e) { console.log("[SDR] WebSocket error:", e);
      S.lastError = "Cannot reach " + (r.name || r.url) + " — it looks offline, or the network is blocking it.";
      logW("err", S.lastError);
    };
  }

  /* Reconnect in a way that respects whichever protocol we're on (Kiwi vs
     OpenWebRX), so both paths heal the same way. */
  function reconnectNow(r) {
    if (S._reTries === undefined) S._reTries = 0; else S._reTries++;
    if (S._reTries > 20) { status("Gave up reconnecting.", "bad"); logW("err", "Gave up reconnecting to " + (r && (r.name || r.url) || "receiver") + "."); return; }
    if (S.proto === "kiwi") { kiwiDisconnect(); logW("info", "Auto-reconnecting (KiwiSDR, " + S._reTries + ")…"); kiwiConnect(); }
    else { if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; } logW("info", "Auto-reconnecting (" + S._reTries + ")…"); connect(); }
  }
  /* Data-depth watchdog - catches SILENT drops (network stall, WebView hang,
     receiver stops streaming, NAT idle-kill) that NEVER fire onclose or onerror,
     which is exactly the "it disconnects but the log shows nothing" case. Check
     every 15s: if we think we're connected but no NEW audio/FFT bytes have
     arrived, log it in red and reconnect. Works for both Kiwi and OpenWebRX. */
  function startDataWatchdog(r) {
    if (S._wdTimer) clearInterval(S._wdTimer);
    S._wdLast = (dbg.fft || 0) + (dbg.audio || 0);
    S._wdQuiet = 0;
    S._wdTimer = setInterval(function () {
      var st = S.connected ? S.connected : false;
      if (!st || S.userClosed) return;
      var now = (dbg.fft || 0) + (dbg.audio || 0);
      if (now === S._wdLast) {
        S._wdQuiet = (S._wdQuiet || 0) + 1;
        if (S._wdQuiet >= 1) {                       /* ~21s of no new data */
          logW("err", "No data from " + (r && (r.name || r.url) || "radio") + " — reconnecting." + S._wdQuiet);
          status("No data from " + (r && (r.name || r.url) || "radio") + " — reconnecting…", "bad");
          S._wdQuiet = 0;
          if (S.proto === "kiwi") { kiwiDisconnect(); }
          else { if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; } }
          S.connected = false; setConnBtn(false);
          try { drawFreq(); } catch (e) {}
          S._reTries = 0;
          reconnectNow(r);
        }
      } else { S._wdLast = now; S._wdQuiet = 0; }
    }, 15000);
  }

  function disconnect(quiet) {
      kiwiDisconnect();
      S.userClosed = true;                       /* don't auto-reconnect after a manual disconnect */
      S._reTries = 0;
      if (S._reTimer) { clearTimeout(S._reTimer); S._reTimer = null; }
      if (S._kaTimer) { clearInterval(S._kaTimer); S._kaTimer = null; }
      if (S._wdTimer) { clearInterval(S._wdTimer); S._wdTimer = null; }
      if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; }
      S.connected = false;
      setConnBtn(false);
      try { drawFreq(); } catch (e) {}
      /* Keep last mode across power-off: don't reset to AM. The mode is
         persisted to localStorage by setMode() and restored on next connect(). */
      /* Only log "by user" on a GENUINE manual power-off while connected. connect()
         calls disconnect(true) as a state reset, which must NOT spam the log. */
      if (!quiet && S.connectedLog) logW("info", "Disconnected by user.");
      S.connectedLog = false;
      if (!quiet) status("Disconnected.", "");
    }

  function send(obj) {
    if (!S.ws || S.ws.readyState !== 1) return false;
    try { S.ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function freqParams(hz) {
    var p = { frequency: Math.round(hz) };
    var k = sdrKeyFor(S.radios[S.pick] && S.radios[S.pick].url, S.radios[S.pick] && S.radios[S.pick].name);
    if (k) p.key = k;
    return p;
  }

  /* ================================================================== ADPCM
     The receiver reports audio_compression AND fft_compression = "adpcm" - both
     streams are IMA-ADPCM. Handing those compressed bytes to an Int16Array is
     what made the audio chop and the waterfall pure noise. This is the same
     codec the receiver's own client uses. */
  var IMA_IDX  = [-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8];
  var IMA_STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,
    60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,
    449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,
    2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,
    9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];

  function Adpcm() { this.reset(); }
  Adpcm.prototype.reset = function () {
    this.stepIndex = 0; this.predictor = 0; this.step = 0;
    this.synchronized = 0; this.syncCounter = 0; this.phase = 0;
    this.syncBuffer = new Uint8Array(8); this.syncBufferIndex = 0;
  };
  Adpcm.prototype.nibble = function (n) {
    /* Decode order matters and this matches the receiver's own codec
       (ImaAdpcmCodec.decodeNibble) sample-for-sample: advance the index, use the
       step left over from the previous sample, then refresh the step. Do not
       "fix" this into the textbook order - measured against OpenWebRX's own
       decoder on the same stream it is 161,680/161,680 identical as written. */
    this.stepIndex += IMA_IDX[n];
    if (this.stepIndex < 0) this.stepIndex = 0; else if (this.stepIndex > 88) this.stepIndex = 88;
    var diff = this.step >> 3;
    if (n & 1) diff += this.step >> 2;
    if (n & 2) diff += this.step >> 1;
    if (n & 4) diff += this.step;
    if (n & 8) diff = -diff;
    this.predictor += diff;
    if (this.predictor < -32768) this.predictor = -32768;
    else if (this.predictor > 32767) this.predictor = 32767;
    this.step = IMA_STEP[this.stepIndex];
    return this.predictor;
  };
  Adpcm.prototype.decode = function (b) {           /* FFT: reset per frame */
    var out = new Int16Array(b.length * 2), i;
    for (i = 0; i < b.length; i++) {
      out[i * 2] = this.nibble(b[i] & 0x0F);
      out[i * 2 + 1] = this.nibble((b[i] >> 4) & 0x0F);
    }
    return out;
  };
  /* ---- stereo (websocket type 6, "hd stereo"). Ported from the receiver's own
     ImaAdpcmCodec.decodeStereoWithSync: after the sync word come EIGHT bytes of
     runtime data (stepIndex+predictor for each of the two channels), then each
     byte carries two nibbles for channel 1 followed by two bytes for channel 2.
     The mono nibble() above is verified sample-for-sample against the receiver,
     so it is left untouched and this uses its own state machine. */
  Adpcm.prototype.resetStereo = function () {
    this.st1 = { stepIndex: 0, predictor: 0, step: 0 };
    this.st2 = { stepIndex: 0, predictor: 0, step: 0 };
    this.sphase = 0; this.ssync = 0; this.ssyncCount = 0;
    this.ssyncBuf = new Uint8Array(8); this.ssyncIdx = 0;
  };
  Adpcm.prototype.nibbleSt = function (n, st) {
    st.stepIndex += IMA_IDX[n];
    if (st.stepIndex < 0) st.stepIndex = 0; else if (st.stepIndex > 88) st.stepIndex = 88;
    var diff = st.step >> 3;
    if (n & 1) diff += st.step >> 2;
    if (n & 2) diff += st.step >> 1;
    if (n & 4) diff += st.step;
    if (n & 8) diff = -diff;
    st.predictor += diff;
    if (st.predictor < -32768) st.predictor = -32768;
    else if (st.predictor > 32767) st.predictor = 32767;
    st.step = IMA_STEP[st.stepIndex];
    return st.predictor;
  };
  Adpcm.prototype.decodeStereo = function (b) {
    if (!this.st1) this.resetStereo();
    var o0 = new Int16Array(b.length * 2), o1 = new Int16Array(b.length * 2), oi = 0, i;
    for (i = 0; i < b.length; i++) {
      if (this.sphase === 0) {
        if (b[i] !== ("SYNC".charCodeAt(this.ssync++))) this.ssync = 0;
        if (this.ssync === 4) { this.ssyncIdx = 0; this.sphase = 1; }
      } else if (this.sphase === 1) {
        this.ssyncBuf[this.ssyncIdx++] = b[i];
        if (this.ssyncIdx === 8) {
          var sd = new Int16Array(this.ssyncBuf.buffer, 0, 4);
          this.st1.stepIndex = sd[0]; this.st1.predictor = sd[1];
          this.st2.stepIndex = sd[2]; this.st2.predictor = sd[3];
          this.ssyncCount = 1000; this.sphase = 2;
        }
      } else {
        o0[oi] = this.nibbleSt(b[i] & 0x0F, this.st1);
        o0[oi + 1] = this.nibbleSt((b[i] >> 4) & 0x0F, this.st1);
        i += 1;
        o1[oi] = this.nibbleSt(b[i] & 0x0F, this.st2);
        o1[oi + 1] = this.nibbleSt((b[i] >> 4) & 0x0F, this.st2);
        oi += 2;
        if (this.ssyncCount-- === 0) { this.ssync = 0; this.sphase = 0; }
      }
    }
    return [o0.slice(0, oi), o1.slice(0, oi)];
  };

  Adpcm.prototype.decodeSync = function (b) {       /* audio: carries "SYNC" */
    var out = new Int16Array(b.length * 2), oi = 0, i;
    for (i = 0; i < b.length; i++) {
      if (this.phase === 0) {
        if (b[i] !== ("SYNC".charCodeAt(this.synchronized++))) this.synchronized = 0;
        if (this.synchronized === 4) { this.syncBufferIndex = 0; this.phase = 1; }
      } else if (this.phase === 1) {
        this.syncBuffer[this.syncBufferIndex++] = b[i];
        if (this.syncBufferIndex === 4) {
          var sd = new Int16Array(this.syncBuffer.buffer, 0, 2);
          this.stepIndex = sd[0]; this.predictor = sd[1];
          this.syncCounter = 1000; this.phase = 2;
        }
      } else {
        out[oi++] = this.nibble(b[i] & 0x0F);
        out[oi++] = this.nibble((b[i] >> 4) & 0x0F);
        if (this.syncCounter-- === 0) { this.synchronized = 0; this.phase = 0; }
      }
    }
    return oi ? out.subarray(0, oi) : out.subarray(0, 0);
  };

  var audioCodec = new Adpcm();
  var fftCodec = new Adpcm();
  var FFT_PAD = 10;                 /* same as COMPRESS_FFT_PAD_N in csdr.c */

  /* The stream rate is MEASURED, never assumed: this receiver sends 16 kHz, and
     playing 16 kHz data at 12 kHz is exactly why the audio dragged and chopped. */
  function snapRate(hz) {
    var C = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 36000, 44100, 48000];
    var best = 0, d = 1e9;
    C.forEach(function (c) { var x = Math.abs(c - hz); if (x < d) { d = x; best = c; } });
    if (best && d / best < 0.06) return best;
    return hz > 6000 ? Math.round(hz) : 0;
  }
  /* Is a measured rate believable for this stream type? Guards against a stalled
     or gap-ridden window producing a nonsense rate. Exposed through
     sdrPage.testing so the harness can assert it directly. */
  function rateAcceptable(type, hz) {
    var expect = (type === 2) ? 12000 : 48000;   /* the receiver resamples every stream to its client rate */
    if (!isFinite(hz) || hz <= 0) return false;
    return Math.abs(hz - expect) / expect <= 0.25;
  }

  /* ============================================== PASSBAND / BANDWIDTH HANDLES
     The receiver takes low_cut / high_cut (Hz either side of the dial) and the app
     already sends them per mode. These are light-grey edges drawn on the spectrum
     that can be dragged to widen or narrow the mode, the way OpenWebRX does it.
     The handles sit at true frequency offsets from the CENTRE, so they stay put
     while signals slide underneath during a tune. */
  /* Not every receiver publishes low_cut/high_cut for every mode (the owner's does
     not), which left the handles with nothing to grab. These are the conventional
     passbands for the modes that have an adjustable one; a receiver's own values
     always win. Channelised modes (nfm/wfm) are deliberately absent - their
     bandwidth belongs to the channel, not to a sliding window. */
  var DEFAULT_BP = [
    [/^sam/, -5000, 5000],
    [/^am/,  -4500, 4500],
    [/^lsb/, -2700, -100],
    [/^usb/,  100,  2700],
    [/^cw/,   -400,   400],
    [/^dig|^rtty|^psk/, -1500, 1500]
  ];
  /* The app holds the friendly uppercase id ("AM") while receivers and these tables
     use lowercase ("am"); look the passband up case-insensitively or nothing matches. */
  function bpKey(mode) {
    if (!S.modeBp || !mode) return null;
    if (S.modeBp[mode]) return mode;
    var lc = String(mode).toLowerCase();
    if (S.modeBp[lc]) return lc;
    var ks = Object.keys(S.modeBp);
    for (var i = 0; i < ks.length; i++) if (ks[i].toLowerCase() === lc) return ks[i];
    return null;
  }
  /* The ANALOG mode whose passband a given mode is filtered with. A digimode (Speech,
     FT8, ...) rides on an analog modulator, and that analog mode is the one with a
     real passband - looking up the digimode's own id found nothing, which is why
     selecting Speech made the bandwidth marker disappear. */
  function bandMode(mode) {
    if (!isDigiLike(mode)) return mode;
    try {
      var b = primaryFor(mode);
      if (b && b !== "empty") return b;
    } catch (e) {}
    return mode;
  }
  function bpFor(mode) {
    if (!mode) return null;
    var bm = bandMode(mode);
    var k = bpKey(bm) || bpKey(mode);
    var fromRx = k ? S.modeBp[k] : null;
    if (fromRx) {
      var lo = +fromRx.low_cut, hi = +fromRx.high_cut;
      if (isFinite(lo) && isFinite(hi) && hi - lo >= 50) return { lo: lo, hi: hi, from: "receiver" };
    }
    var lc = String(bm).toLowerCase();
    for (var i = 0; i < DEFAULT_BP.length; i++)
      if (DEFAULT_BP[i][0].test(lc)) return { lo: DEFAULT_BP[i][1], hi: DEFAULT_BP[i][2], from: "default" };
    /* Last resort: still give him something to drag, rather than no marker at all. */
    return { lo: -3000, hi: 3000, from: "fallback" };
  }
  function bandCuts() {
    var bp = bpFor(S.mode);
    if (!bp) return null;
    /* bpFor() normalises to {lo,hi}; reading .low_cut/.high_cut here silently
       produced undefined and the handles never appeared. */
    var lo = +bp.lo, hi = +bp.hi;
    if (!isFinite(lo) || !isFinite(hi) || hi - lo < 50) return null;
    return { lo: lo, hi: hi, from: bp.from };
  }
  /* Map a frequency to its pixel column in the CURRENT view. The picture is
     anchored at frameHz() (receiver centre + pan); a frequency f sits at
     W/2 + (f - viewCentre)/span*W. cutToPx's old absolute form ((hz+span/2)/span*W)
     pretended the view was centred on 0 Hz, so the passband marker sat still
     instead of riding the dial. */
  function cutToPx(hz, W, span) {
    var vc = frameHz() || 0;
    return W / 2 + ((hz - vc) / (span || 1)) * W;
  }
  /* Inverse of cutToPx used while DRAGGING a bandwidth handle: given a pixel,
     return the cut OFFSET relative to the dial. Matches drawBand (which draws
     the marker at dialF + cut mapped against frameHz). Without the dial term the
     handle jumps on the first grab whenever the dial isn't the view centre. */
  function pxToCut(x, W, span) {
    var vc = frameHz() || 0, dialF = visCenterHz() || (S.freq || 0);
    return (vc - dialF) + (x / W - 0.5) * (span || 1);
  }
  function drawBand(g, W, H) {
    var cuts = bandCuts();
    if (!cuts) { dbg.bandWhy = "no passband for mode " + S.mode +
                   " (modeBp keys: " + (S.modeBp ? Object.keys(S.modeBp).join(",") : "null") + ")"; return; }
    var span = visSpan();
    if (!span) { dbg.bandWhy = "visSpan 0 (bw " + S.bw + ")"; return; }
    dbg.bandWhy = "drawn";
    /* cuts are offsets relative to the demodulator (they follow the dial, which is
       why the passband marker has to ride the needle). Add the dial so they become
       absolute frequencies, then map them into the view. */
    var dialF = visCenterHz() || (S.freq || 0);
    var x1 = cutToPx(dialF + cuts.lo, W, span), x2 = cutToPx(dialF + cuts.hi, W, span);
    if (x2 < x1) { var q = x1; x1 = x2; x2 = q; }
    dbg.band = { lo: Math.round(cuts.lo), hi: Math.round(cuts.hi), from: cuts.from,
                 xLo: Math.round(x1), xHi: Math.round(x2),
                 width: Math.round(cuts.hi - cuts.lo), dragging: S.bwDrag ? S.bwDrag.which : null };
    g.save();
    /* a subtle shade BETWEEN the edges only (the owner asked for this one back after the
       one outside them - the fill under the curve - was removed) */
    g.fillStyle = "rgba(120,190,255,.10)";
    g.fillRect(x1, 0, Math.max(1, x2 - x1), H);
    g.strokeStyle = "rgba(190,205,220,.75)";
    g.lineWidth = 1.5;
    [x1, x2].forEach(function (x) {
      g.beginPath(); g.moveTo(x + 0.25, 0); g.lineTo(x + 0.25, H); g.stroke();
      g.fillStyle = "rgba(210,222,235,.9)";                 /* grip */
      g.fillRect(x - 3.5, 0, 7, 4);
    });
    g.restore();
  }
  function bwLabel(text) {
    var b = el("sdrBwRead");
    if (!b) {
      b = document.createElement("span");
      b.id = "sdrBwRead";
      b.setAttribute("style", "position:absolute;z-index:6;background:rgba(8,14,22,.92);" +
        "border:1px solid #3a4a5e;border-radius:4px;padding:1px 6px;font:11px/1.35 monospace;" +
        "color:#dbe6f2;pointer-events:none;display:none");
      var host = document.querySelector("#sdrView .sdr-scale") || document.querySelector("#sdrView");
      if (host) { host.style.position = host.style.position || "relative"; host.appendChild(b); }
    }
    if (!b) return;
    if (!text) { b.style.display = "none"; return; }
    b.textContent = text;
    b.style.display = "block";
    b.style.left = "50%";
    b.style.transform = "translateX(-50%)";
    b.style.top = "16px";
  }
  function sendBand() {
    /* a dragged passband is the user's, so remember it per mode - it must survive a
       mode switch and a reconnect */
    if (!S.modeBp) S.modeBp = {};
    var c = bandCuts();
    if (c) S.modeBp[bpKey(S.mode) || String(S.mode).toLowerCase()] = { low_cut: c.lo, high_cut: c.hi };
    if (S.proto === "kiwi") { try { kiwiTune(); } catch (e) {} return; }
    /* Apply the new passband WITHOUT resetting the demodulator to 0. dspParams()
       zeroes offset_freq = the tuner centre, so if the owner was tuned away from
       centre (per-client offset) the audio would SNAP back to the old station -
       that's the jump. dspAtOffset() carries the current dial offset and updates
       the cut. low_cut/high_cut ride along in dspAtOffset() from S.modeBp. */
    var cHz = (S.center || S.freq || 0);
    var offHzb = Math.round((S.freq || 0) - cHz);
    try { send({ type: "dspcontrol", params: dspAtOffset(offHzb) }); } catch (e) {}
    try { updateStatus(); } catch (e) {}
}
  function wireBand() {
    var sp = el("sdrSpectrum");
    if (!sp || sp.dataset.bwired) return;
    sp.dataset.bwired = "1";
    function canvasX(ev) {
      var r = sp.getBoundingClientRect();
      if (!(r.width > 0)) return null;
      return (ev.clientX - r.left) * (sp.width / r.width);
    }
    function hit(ev) {
      var cuts = bandCuts();
      var span = visSpan();
      if (!cuts || !span || !sp.width) return null;
      var x = canvasX(ev);
      if (x === null) return null;
      /* same dial-anchored mapping as drawBand: cuts are OFFSETS relative to the
         dial, so add it before mapping into the view - otherwise the handles sit
         (dial)/span*W pixels away from the drawn marker and can't be grabbed */
      var dialF = visCenterHz() || (S.freq || 0);
      var xl = cutToPx(dialF + cuts.lo, sp.width, span), xh = cutToPx(dialF + cuts.hi, sp.width, span);
      /* nearest handle wins: when the span is wide the two edges can sit only a few
         pixels apart, so "lo first" would make the right edge unreachable */
      var near = Math.max(12, sp.width * 0.04);
      var dl = Math.abs(x - xl), dh = Math.abs(x - xh);
      if (dl <= near || dh <= near) return dl <= dh ? "lo" : "hi";
      return null;
    }
    /* capture phase + stopPropagation, so grabbing an edge never falls through to
       the tune handler (a bandwidth drag must never retune the radio) */
    sp.addEventListener("pointerdown", function (ev) {
      var which = hit(ev);
      if (!which) return;
      S.bwDrag = { which: which, span: visSpan() };
      try { sp.setPointerCapture(ev.pointerId); } catch (e) {}
      ev.stopPropagation(); ev.preventDefault();
      var c = bandCuts();
      bwLabel((c.hi - c.lo).toFixed(0) + " Hz");
      scheduleDisplay();
    }, true);
    sp.addEventListener("pointermove", function (ev) {
      if (!S.bwDrag) return;
      ev.stopPropagation();
      try { ev.preventDefault(); } catch (e) {}
      var x = canvasX(ev);
      if (x === null) return;
      var span = S.bwDrag.span || visSpan();
      var want = Math.round(pxToCut(x, sp.width, span) / 50) * 50;      /* 50 Hz grid */
      var c = bandCuts();
      if (!c) return;
      if (S.bwDrag.which === "lo") c.lo = Math.min(want, c.hi - 100);
      else c.hi = Math.max(want, c.lo + 100);
      var lim = Math.min(span / 2, 20000);
      c.lo = Math.max(-lim, Math.min(lim, c.lo));
      c.hi = Math.max(-lim, Math.min(lim, c.hi));
      /* cap the WINDOW, not just each edge - otherwise both edges could sit at their
         own limit and the window would be 40 kHz, which is nonsense for voice modes */
      var MAXW = 20000;
      if (c.hi - c.lo > MAXW) {
        if (S.bwDrag.which === "lo") c.lo = c.hi - MAXW; else c.hi = c.lo + MAXW;
      }
      if (c.hi - c.lo < 100) {                  /* keep a usable minimum window */
        if (S.bwDrag.which === "lo") c.lo = c.hi - 100; else c.hi = c.lo + 100;
      }
      var _bm = bandMode(S.mode);
      S.modeBp[bpKey(_bm) || String(_bm).toLowerCase()] = { low_cut: c.lo, high_cut: c.hi };
      dbg.bandSet = { lo: c.lo, hi: c.hi, which: S.bwDrag.which };
      bwLabel((c.hi - c.lo).toFixed(0) + " Hz   (" + (c.lo / 1000).toFixed(1) + " / " +
              (c.hi / 1000).toFixed(1) + " k)");
      var now = Date.now();
      if (now - (S.bwDrag.last || 0) >= 150) { S.bwDrag.last = now; sendBand(); }
      scheduleDisplay();
    }, true);
    function end(ev) {
      if (!S.bwDrag) return;
      ev.stopPropagation();
      try { sp.releasePointerCapture(ev.pointerId); } catch (e) {}
      S.bwDrag = null;
      sendBand();
      setTimeout(function () { bwLabel(null); }, 900);
      scheduleDisplay();
    }
    sp.addEventListener("pointerup", end, true);
    sp.addEventListener("pointercancel", end, true);
  }

  /* Rate per stream type.
     These are PROTOCOL CONSTANTS: the receiver streams 12 kHz for type 2 and 48 kHz
     for the hd stream. Do NOT replace them with a measurement.
     Measured over a real 150s listen against a live receiver the arrival jitter read
     9,101 / 9,475 / 9,582 / 10,138 / 11,025 / 14,375 around a true 12,000 and the old
     code ADOPTED those numbers, so the playback rate moved 19 times in 150 seconds -
     each move an audible pitch/tempo step ("sounds like it keeps changing filters").
     The receiver's own audio never changed: tone (zcr 2862->2888) and level
     (rms 9430->9570) were flat the whole time. Fixed rates, always. */
  /* What rate is each incoming audio stream, really?
     OpenWebRX resamples EVERY demodulator chain to its client rate before
     sending: 12000 for a normal type-2 stream, 48000 for hd type 4/6
     (owrx/dsp.py: output_rate=12000, and csdr's ClientAudioChain inserts an
     AudioResampler whenever the chain's own rate differs).  That is why PMR
     and the digital-voice modes arrive at 12000 even though the digiham chain
     itself declares a fixed 8000.  Assuming 8000 here played DMR at 2/3 speed -
     the slow "demon" voice.

     So: default to the client rate, MEASURE continuously, and adopt a
     different snapped rate only when three 2-second windows in a row agree
     to within 1%.  That keeps a receiver that streams digital voice at its
     native 8 kHz (no resampler) correct too, after a few seconds, without
     ever flipping a working stream on a single glitch. */
  function rateForType(type, count) {
    var FIXED = { 2: 12000, 4: 48000, 6: 48000 };
    if (!S.rateOf) S.rateOf = { 2: 12000, 4: 48000, 6: 48000 };
    if (S.rateOf[type] === undefined) S.rateOf[type] = FIXED[type] || 12000;
    if (!count) return S.rateOf[type];
    if (!S.estByType) S.estByType = {};
    var e = S.estByType[type];
    var now = performance.now();
    if (!e) { S.estByType[type] = { n: count, t0: now, last: 0, agree: 0 }; return S.rateOf[type]; }
    e.n += count;
    var el = (now - e.t0) / 1000;
    if (el < 2.0) return S.rateOf[type];
    var hz = e.n / el;
    dbg["meas" + type] = Math.round(hz);
    var snapped = snapRate(hz);
    if (snapped && snapped !== S.rateOf[type]) {
      if (e.last && Math.abs(snapped - e.last) / Math.max(1, e.last) < 0.01) e.agree = (e.agree || 0) + 1;
      else e.agree = 0;
      e.last = snapped;
      if (e.agree >= 3) {
        S.rateOf[type] = snapped;
        S.nextPlay = 0;
        dbg["rateFix" + type] = snapped;
      }
    } else {
      e.agree = 0;
      e.last = snapped;
    }
    e.n = 0; e.t0 = now;
    return S.rateOf[type];
  }

  /* Playback is ready as soon as we are connected and have an audio context.
     There used to be a wait here for a one-shot rate measurement to finish; the
     rates are now per stream type with correct defaults (12 kHz normal / 48 kHz
     hd) and are re-measured continuously, so waiting is pointless - and the flag
     it waited on was gone, which muted EVERY mode. */
  function audioReady() {
    return !!(S.playing && S.audioCtx);
  }

  /* ----------------------------------------------------------- incoming */
  function cfgApply(c) {
    if (!c) return;
    /* A config message reports where the receiver is - it must NEVER move the dial.
       (Snapping the dial to the receiver's start_freq here is what made the app
       "go back to a default frequency" the moment you let go.) The only thing that
       moves the dial is you: a swipe, the keypad, or deliberately picking a band. */
    var bandMoved = !!(c.center_freq && S.center && +c.center_freq !== S.center);
    if (c.center_freq) {
      /* Ignore the stale echo: when we just told the receiver to move to
         S.expectCenter, it first echoes back its OLD centre while the move is
         in flight, then confirms the new one. Applying that old echo briefly
         re-drew the waterfall at the last position - the "jumps back to where
         it was, then snaps forward" flash on release. Only accept a centre that
         matches what we asked for while a tune is still settling (~800ms); after
         that, accept the receiver's report (band changes, other clients). */
      var echoHz = +c.center_freq;
      var settling = (Date.now() - (S.userTuneAt || 0)) < 800;
      if (!settling || Math.abs(echoHz - (S.expectCenter || 0)) < 500) {
        S.center = echoHz;
        S.panHz = 0;                          /* receiver moved: snap the view back to the fresh frame */
        if (userTuneQuiet()) S.visCenter = S.center;
      }
    }
    if (c.waterfall_colors) buildLut(c.waterfall_colors);
    packLut();
    if (c.waterfall_levels) {
      if (c.waterfall_levels.min !== undefined) S.wfRxMin = +c.waterfall_levels.min;
      if (c.waterfall_levels.max !== undefined) S.wfRxMax = +c.waterfall_levels.max;
      var _lk = wfLockGet(calRxKey());
      if (_lk && isFinite(_lk.min) && isFinite(_lk.max)) {
        S.wfMin = +_lk.min; S.wfMax = +_lk.max; S.wfUser = true; S.wfFromRx = false;
      } else {
        if (S.wfRxMin !== undefined) S.wfMin = S.wfRxMin;
        if (S.wfRxMax !== undefined) S.wfMax = S.wfRxMax;
        S.wfUser = false; S.wfFromRx = true;
      }
      wfShowLevels();
    }
    if (c.samp_rate) S.bw = +c.samp_rate;
    if (c.fft_size) { S.fftSize = +c.fft_size; resetWaterfall(); }
    if (c.audio_compression) S.audioComp = c.audio_compression;
    if (c.fft_compression) S.fftComp = c.fft_compression;
    if (c.initial_squelch_level !== undefined) {
      var sq = el("sdrSquelch");
      if (sq) sq.value = String(c.initial_squelch_level);
    }
    layoutCanvases();
    drawScale();
    drawMismatch();
  }

  /* Some receivers only move their centre once a client is actually listening,
     so the scale can show one band while the dial shows yours. Say so instead
     of quietly showing two different frequencies. */
  function drawMismatch() {
    if (!S.center || !S.bw || !S.connected) return;
    if (Math.abs(S.freq - S.center) > S.bw / 2) {
      status("Radio is parked on " + put((S.center - S.bw / 2) / 1e6) + "-" +
             put((S.center + S.bw / 2) / 1e6) + " MHz — choose that band in \u2630 Menu.",
             "bad");
    } else if (S.connected) {
      status("Connected.", "ok");
    }
  }

  function onJson(txt) {
    var j;
    try { j = JSON.parse(txt); } catch (e) { return; }
    if (!j || !j.type) return;

    switch (j.type) {
      case "config":
        /* the entire config object arrives under json.value, NOT at the top */
        S.gotData = true;                     /* proof this receiver really streams */
        try { var rcv = S.radios[S.pick]; if (rcv) markGood(rcv.url); } catch (e) {}
        cfgApply(j.value || j);
        break;

      case "secondary_demod":
        /* RDS / service text arrives as {type:"secondary_demod", value:{...}}.
           Digital decode messages (FT8/FT4 wsjt spots, APRS/AIS packets, CW
           text, pager, sonde, ACARS, ADS-B ...) arrive the SAME way, carrying
           per-mode fields. Forward RDS to the RDS strip and surface all other
           digimode decodes in the decoder panel. */
        rdsUpdate(j.value || j);
        if (!aviationMsg(j.value || j)) decHandle(j.value || j);
        break;

      case "metadata":
        /* Digital voice sends the CALLER here: DMR {slot,source,target,type,
           talkeralias,additional:{callsign,fname}}, YSF {source,up,down},
           D-STAR {ourcall,yourcall,departure,destination,message}, NXDN/M17
           {source,destination}. Only RDS was being read from this message, so
           the decoder box stayed empty while the voice played. */
        if (dvMeta(j.value || j)) break;
        /* RDS from the receiver's WFM/BCFM demods arrives as this message type
           (OpenWebRX sends {\"type\":\"metadata\",\"value\":{ps,pi,prog_type,
           radiotext,radiotext_plus,...}} for the client's metadata panels). The
           app was only listening for secondary_demod, so RDS never surfaced -
           the FM info card sat on \"waiting for station info\" forever even
           while redsea was decoding. Feed it to the same RDS updater. */
        rdsUpdate(j.value || j);
        break;

      case "error":
        S.lastError = "Receiver said: " + (j.value || "error");
        status(S.lastError, "bad");
        logW("err", S.lastError);
        break;

      case "smeter":
        /* the value is a LINEAR POWER RATIO, not dB - using it raw is why the
           meter read nonsense like "0.0 dBm".
           NOTE: this number is measured on the demodulated audio, after the
           receiver's AGC, so loud signals are held back and read low. The RF peak
           from the FFT (see fftPeakDb) is used instead unless S.smSrc = "rx". */
        if (j.value !== undefined && j.value !== null && +j.value > 0) {
          if (S.smSrc === "rx") { S.smeterDb = 10 * Math.log10(+j.value); drawSmeter(); }
          else { S.smeterRx = 10 * Math.log10(+j.value); }
        }
        /* Track last smeter message time; reset to S0 if no update for 3s
           (radio turned off / no signal). */
        S._lastSmeterTs = Date.now();
        if (S._smeterResetTimer) clearTimeout(S._smeterResetTimer);
        S._smeterResetTimer = setTimeout(function () {
          if (Date.now() - (S._lastSmeterTs || 0) >= 2500) {
            S.smeterDb = DB_S0; S.smeterRx = null; drawSmeter();
          }
        }, 3000);
        break;

      case "modes":
        setModes(j.value);
        try { syncDecPanel(); } catch (e) {}
        break;

      case "profiles":
        if (Array.isArray(j.value)) fillProfiles(j.value);
        break;

      case "receiver_details":
        if (j.value && j.value.name) {
          var b = el("sdrRcvName");
          if (b) b.textContent = j.value.name;
        }
        break;

      case "dial_frequencies":
        drawScale();
        break;
    }
  }

  /* Diagnostics + robustness. A frame whose payload is not a whole number of
     samples used to throw RangeError out of the socket handler, which silently
     killed EVERY FFT frame - the waterfall stayed blank while audio worked,
     because audio frames happen to be even-length. Trim instead of throwing. */
  var dbg = { fft: 0, audio: 0, lastLen: 0, bins: 0, err: "",
              fmin: 1e9, fmax: -1e9, measured: 0, rateFix: 0 };
  window.sdrDebug = dbg;

  function onBinary(buf) {
    try {
      var u8 = new Uint8Array(buf);
      if (u8.length < 2) return;
      var type = u8[0];
      var body = buf.slice(1);
      var n = body.byteLength;

      if (type === 1) {                        /* FFT */
        dbg.fft++; dbg.lastLen = n; S.gotData = true;
        var f, k;
        if (S.fftComp === "adpcm") {
          fftCodec.reset();
          var raw = fftCodec.decode(u8.subarray(1));
          var m = raw.length - FFT_PAD;
          if (m < 8) return;
          f = new Float32Array(m);
          for (k = 0; k < m; k++) f[k] = raw[k + FFT_PAD] / 100;   /* -> dB */
        } else {
          var n4 = n - (n % 4);
          if (n4 < 4) return;
          f = new Float32Array(body, 0, n4 / 4);
        }
        dbg.bins = f.length;
        if (!S.fftSize) S.fftSize = f.length;
      S.lastFft = f;
        /* anchor the plot to the live noise floor: an empty band (no antenna) then
           draws its trace at the bottom of the spectrum instead of mid-scale */
        try { nfFollow(f); } catch (e) {}
        /* ...and drive the meter from the RF peak, not the AGC'd audio */
        try {
          var _pk = fftPeakDb();
          if (_pk !== null) {
            S.smeterFft = _pk;
            if (S.smSrc !== "rx") { S.smeterDb = _pk; drawSmeter(); }
          }
        } catch (e) {}
        /* The waterfall history rows are stored in the frame captured at S.drawC.
         Drop them only on a real BAND jump (centre moved by more than a quarter
         of the received frame). Do NOT reset on every small tuning move: each
         setfrequency on release/recentre shifts S.center by a little, and a tight
         500 Hz threshold was wiping and replaying the whole waterfall every time
         the finger came up - the display should stay continuous through normal
         tuning. A true band change still clears so old-band history can't smear. */
        if (S.drawC && S.center && Math.abs((S.center||0) - (S.drawC||0)) > (S.bw || 200000) * 0.25) {
          resetWaterfall();
        }
        S.drawC = S.center || S.freq;        /* the centre THIS frame was captured at */
        for (k = 0; k < f.length; k++) {
          if (f[k] < dbg.fmin) dbg.fmin = f[k];
          if (f[k] > dbg.fmax) dbg.fmax = f[k];
        }
    queueFft(f);
      } else if (type === 2 || type === 4 || type === 6) {   /* audio */
        /* type 2 = normal audio (~12 kHz), type 4 = "hd audio", type 6 = hd stereo.
           The reference client (compiled/receiver.js: case 4/6) feeds all three
           through the SAME ImaAdpcmCodec and only changes the RESAMPLER, because
           hd audio runs at 36-48 kHz. Playing the hd stream at 12 kHz is what
           made WFM sound like slow-motion demons. */
        dbg.audio++;
        dbg.lastType = type;
        var pcm;
        if (S.audioComp === "adpcm") {
          if (type === 6) {
            var lr = audioCodec.decodeStereo(u8.subarray(1));
            var L = lr[0], R = lr[1], mm = Math.min(L.length, R.length);
            pcm = new Int16Array(mm);
            for (var q = 0; q < mm; q++) pcm[q] = ((L[q] + R[q]) / 2) | 0;   /* downmix */
            dbg.stereo = true; dbg.stereoSamples = mm;
          } else {
            pcm = audioCodec.decodeSync(u8.subarray(1));
          }
        } else {
          var n2 = n - (n % 2);
          if (n2 < 2) return;
          if (type === 6) {                       /* uncompressed stereo: deinterleave */
            var all = new Int16Array(body, 0, n2 / 2), hl = all.length >> 1;
            pcm = new Int16Array(hl);
            for (var w = 0; w < hl; w++) pcm[w] = ((all[w * 2] + all[w * 2 + 1]) / 2) | 0;
          } else {
            pcm = new Int16Array(body, 0, n2 / 2);
          }
        }
        if (!pcm.length) return;
        var rr = rateForType(type, pcm.length);
        dbg.pickRate = type + ":" + rr;         /* which rate this stream is played at */
        if (audioReady()) pushAudio(pcm, rr);
      }
    } catch (e) {
      dbg.err = String((e && e.message) || e);
    }
  }

  /* ------------------------------------------------------------- audio */
  /* Browsers and WebViews only trust an AudioContext that was created or resumed
     INSIDE a user gesture. This page used to create it in the websocket onopen
     callback, so on a slow first connect the activation had expired by then: the
     context stayed suspended and every frame was dropped - "no audio until I open
     something else first". unlockAudio() is called straight from the tap. */
  function unlockAudio() {
    try {
      if (!S.audioCtx) {
        S.audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
        S.nextPlay = 0;
      }
      if (S.audioCtx.state !== "running") {
        var pr = S.audioCtx.resume();
        if (pr && pr.then) pr.then(function () { audioHint(); }, function () { audioHint(); });
      }
      audioHint();
      return S.audioCtx;
    } catch (e) { return null; }
  }
  /* Show a tap-to-enable button whenever the context is not actually running, so a
     blocked context is visible instead of silent. */
  function audioHint() {
    var b = el("sdrAudioHint");
    if (!b) return;
    var bad = !S.audioCtx || S.audioCtx.state !== "running";
    b.classList.toggle("hide", !bad);
    if (bad) b.textContent = "\ud83d\udd07 Tap for audio";
  }
  function wireAudioUnlock() {
    /* Inside the Android app mediaPlaybackRequiresUserGesture is false, so the context can start
       with no tap - no "Tap for audio" prompt needed there. Keep the prompt for the mobile web,
       where the gesture really is required. */
    try {
      if (window.Bridge && typeof unlockAudio === "function") {
        unlockAudio();
        if (S.audioCtx && S.audioCtx.state === "running") { audioHint(); return; }
      }
    } catch (e) {}
    if (S.audioUnlocked) { audioHint(); return; }
    S.audioUnlocked = true;
    /* any tap inside the SDR view unlocks, plus the explicit hint button */
    var view = document.querySelector("#sdrView") || document.body;
    var once = function () { unlockAudio(); };
    view.addEventListener("pointerdown", once, { passive: true });
    view.addEventListener("touchstart", once, { passive: true });
    view.addEventListener("click", once);
    var b = el("sdrAudioHint");
    if (b) b.onclick = function (ev) { try { ev.stopPropagation(); } catch (e) {} unlockAudio(); };
    audioHint();
  }
  function startAudio() {
    try {
      unlockAudio();                       /* no-op when already running */
      if (!S.audioCtx) return;
      S.playing = true;
      audioCodec.reset();
      S.estByType = {}; S.nextPlay = 0;
      var v = el("sdrVol");
      setGain(v ? +v.value / 100 : 0.8);
    } catch (e) {}
  }

  var gainNode = null;
  var _limiter = null;
  function setGain(g) {
    if (!S.audioCtx) return;
    if (!gainNode) {
      gainNode = S.audioCtx.createGain();
      /* A soft limiter between the volume control and the speaker. Volume runs to
         200%, and a very strong signal already arrives near full scale - multiply
         that by two and the DAC clips, which is the crunchy distortion on loud
         stations. The limiter pulls the peaks down smoothly instead of squaring
         them off. */
      try {
        _limiter = S.audioCtx.createDynamicsCompressor();
        _limiter.threshold.value = -3;
        _limiter.knee.value = 3;
        _limiter.ratio.value = 20;
        _limiter.attack.value = 0.002;
        _limiter.release.value = 0.12;
        gainNode.connect(_limiter);
        _limiter.connect(S.audioCtx.destination);
      } catch (e) {
        gainNode.connect(S.audioCtx.destination);   /* no compressor support: plain path */
      }
    }
    gainNode.gain.value = Math.max(0, Math.min(2, g));
  }

  /* Impulse noise blanker: catches the short, loud CRACKLE spikes (ignition,
     electrical pops) that ride on top of the wanted signal. It keys on a sample
     that jumps far above the running level and mutes it (plus a short guard), so
     real speech/music - whose level is sustained - passes untouched. S.nb=1 on,
     S.nbLevel = sensitivity 0..100 (higher = blanks LOUDER crackles only). */
  /* Impulse noise blanker - Hampel (median) detector, 9-sample window.
     For each sample: take the median of the 9 samples around it, and see how far
     the sample sits from that median compared with how much the rest of the window
     scatters around it (mean absolute deviation). A crash is a huge outlier on that
     scale; band-limited voice is not, because a smooth signal and its own median
     differ only slightly locally.
     Window size matters: with 5 samples a 2-sample crash was INSIDE the window and
     inflated the scatter estimate enough to hide itself (measured: dev 761 for a
     crash vs 140 for clean noise, so a 3x crash scored under the limit and was
     never caught). With 9 samples the two spike samples are diluted across the
     window and the crash stands out by ~10x.
     Caught outliers are replaced by the median - a local interpolation - never
     zeroed, so the blanker cannot add clicks of its own. */
  function applyNb(i16, rate) {
    if (!S.nb || !i16 || !i16.length) return i16;
    var n = i16.length;
    if (n < 12) return i16;
    var st = S._nbs || (S._nbs = { kAdj: 1, duty: 0, rate: rate || 12000 });
    var L = (S.nbLvl === undefined) ? 60 : S.nbLvl;
    /* slider 0..100 -> 4.5 (gentle) .. 1.4 (hard). Measured against real crash
       levels this is the useful range: 2-5x the band noise. The old curve needed
       a crash ~8x the noise before it did anything, which is why turning it on
       made no audible difference. */
    var k = (S.nbAuto ? 2.6 : (4.5 - (L / 100) * 3.1)) * st.kAdj;

    var H = 4;                       /* half width -> 9-sample window */
    var win = new Int32Array(9), tmp;
    var blanked = 0;
    for (var i = H; i < n - H; i++) {
      var j, jj;
      for (j = 0; j < 9; j++) win[j] = i16[i - H + j];
      /* insertion sort of 9 values - far cheaper than Array.sort in this loop */
      for (j = 1; j < 9; j++) {
        var v = win[j];
        for (jj = j - 1; jj >= 0 && win[jj] > v; jj--) win[jj + 1] = win[jj];
        win[jj + 1] = v;
      }
      var med = win[4];
      var x = i16[i];
      var d = x - med; if (d < 0) d = -d;
      if (d < 50) continue;                        /* already close: nothing to do */
      var dev = (Math.abs(win[0] - med) + Math.abs(win[1] - med) + Math.abs(win[2] - med) +
                 Math.abs(win[3] - med) + Math.abs(win[4] - med) + Math.abs(win[5] - med) +
                 Math.abs(win[6] - med) + Math.abs(win[7] - med) + Math.abs(win[8] - med)) / 9;
      if (d > k * (dev + 25)) {
        i16[i] = med;                              /* interpolate, never zero */
        blanked++;
      }
    }

    /* heavy QRN tripping a big share of the audio means this setting is too hard */
    var duty = blanked / n;
    st.duty += (duty - st.duty) * 0.1;
    if (st.duty > 0.15) st.kAdj = Math.min(5.0, st.kAdj * 1.03);
    else if (st.duty < 0.004) st.kAdj = Math.max(0.5, st.kAdj * 0.99);
    return i16;
  }

  /* CW bandpass: an RBJ biquad locked to the auto-tuned tone. Unity gain AT the
     tone (so the dits/dahs play at full strength - the old Web-Audio node had a
     Q-shaped response and could sit off the real tone, which is why it sounded
     like the audio cut out), and steeply attenuating on either side so band noise
     is removed. Coefficients are recomputed only when the tone or bandwidth
     changes. S.cwFilt=1 on, S.cwBw = -3 dB bandwidth in Hz (default 120). */
  function applyCwFilt(i16, rate) {
    if (!i16 || !i16.length) return i16;
    var r = rate || S.rate || 12000;
    var n = i16.length;
    var bw = S.cwBw === undefined ? 120 : S.cwBw; if (bw < 20) bw = 20; if (bw > 500) bw = 500;
    var f = 650;
    try { if (CW_DEC && CW_DEC.tone) { var _t = CW_DEC.tone(); if (_t && _t > 200 && _t < 3000) f = _t; } } catch (e) {}
    if (!S._cwFilt || S._cwFilt.f !== f || S._cwFilt.bw !== bw) {
      var w0 = 2 * Math.PI * f / r;
      var alpha = Math.sin(w0) / (2 * (f / bw));      /* Q = f/bw */
      var b0 =  alpha, b1 = 0, b2 = -alpha;
      var a0 =  1 + alpha, a1 = -2 * Math.cos(w0), a2 = 1 - alpha;
      S._cwFilt = { f: f, bw: bw,
        b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0,
        x1: 0, x2: 0, y1: 0, y2: 0 };
    }
    var fz = S._cwFilt;
    var x1 = fz.x1, x2 = fz.x2, y1 = fz.y1, y2 = fz.y2;
    for (var i = 0; i < n; i++) {
      var x0 = i16[i];
      var y0 = fz.b0 * x0 + fz.b1 * x1 + fz.b2 * x2 - fz.a1 * y1 - fz.a2 * y2;
      i16[i] = y0 > 32767 ? 32767 : (y0 < -32768 ? -32768 : y0);
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    }
    fz.x1 = x1; fz.x2 = x2; fz.y1 = y1; fz.y2 = y2;
    return i16;
  }

  /* Notch filter: a narrow band-stop that eats ONE offending tone (a heterodyne,
     whistling carrier, hum) in a slice around a chosen centre frequency while
     leaving all the audio around it untouched - the classic "kill that whistle".
     Works on any mode (not just CW). S.notch=1 on, S.notchHz = centre in Hz,
     S.notchW = -3 dB width in Hz (narrow by default so it takes out only the tone). */
  function applyNotch(i16, rate) {
    if (!i16 || !i16.length) return i16;
    var r = rate || S.rate || 12000;
    var n = i16.length;
    var hz = S.notchHz === undefined ? 1000 : S.notchHz; if (hz < 250) hz = 250; if (hz > 5000) hz = 5000;
    var wh = S.notchW === undefined ? 40 : S.notchW; if (wh < 8) wh = 8; if (wh > 400) wh = 400;
    if (!S._notch || S._notch.hz !== hz || S._notch.wh !== wh) {
      var w0 = 2 * Math.PI * hz / r;
      var alpha = Math.sin(w0) / (2 * (hz / wh));      /* Q = f/width */
      var b0 = 1, b1 = -2 * Math.cos(w0), b2 = 1;
      var a0 = 1 + alpha, a1 = -2 * Math.cos(w0), a2 = 1 - alpha;
      S._notch = { hz: hz, wh: wh,
        b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0,
        x1: 0, x2: 0, y1: 0, y2: 0 };
    }
    var fz = S._notch;
    var x1 = fz.x1, x2 = fz.x2, y1 = fz.y1, y2 = fz.y2;
    for (var i = 0; i < n; i++) {
      var x0 = i16[i];
      var y0 = fz.b0 * x0 + fz.b1 * x1 + fz.b2 * x2 - fz.a1 * y1 - fz.a2 * y2;
      i16[i] = y0 > 32767 ? 32767 : (y0 < -32768 ? -32768 : y0);
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    }
    fz.x1 = x1; fz.x2 = x2; fz.y1 = y1; fz.y2 = y2;
    return i16;
  }

  /* RNNoise neural denoiser stage. The stream arrives at 12 kHz (type 2) or
     48 kHz (type 4/6); RNNoise needs fixed 48 kHz / 480-sample frames. We
     upsample to 48 k, accumulate, process each 480-frame, and return clean
     48 kHz Int16 PCM. Maintains its own buffering so arbitrary-sized chunks
     (including partial frames across socket messages) are handled. */
  var _rnState = { acc: new Float32Array(0), inRate: 0, last: 0, haveLast: false, frames: 0 };
  function applyRN(i16, rate) {
    if (!window.RNNoise || !RNNoise.ready) return null;      /* not loaded yet */
    var r = rate || S.rate || 12000;
    var ns = _rnState;
    /* upsample int16 -> float32 @ 48k (linear, stateful across chunks) */
    var ratio = 48000 / r;
    var out = new Float32Array(Math.round(i16.length * ratio) + 8), oi = 0;
    for (var i = 0; i < i16.length; i++) {
      var v = i16[i] / 32768;
      if (!ns.haveLast) { ns.last = v; ns.haveLast = true; }
      /* emit `ratio` interpolated samples between last and v */
      for (var k = 0; k < ratio; k++) {
        var f = k / ratio;
        if (oi < out.length) out[oi++] = ns.last + (v - ns.last) * f;
      }
      ns.last = v;
    }
    /* append to accumulator */
    var nAcc = ns.acc.length + oi;
    var na = new Float32Array(nAcc);
    na.set(ns.acc, 0); na.set(out.subarray(0, oi), ns.acc.length);
    ns.acc = na;
    /* process full 480-sample frames */
    var full = Math.floor(ns.acc.length / 480);
    if (!full) return null;
    var den = new Int16Array(full * 480), di = 0;
    var MIX = (S.rnMix === undefined) ? 100 : S.rnMix;
    ns.frames += full;
    if (S.rn) { try { var _st = el("sdrRnStat"); if (_st) _st.textContent = "● live · " + ns.frames + " frames"; } catch (e) {} }
    var frBuf = new Float32Array(480);
    for (var f2 = 0; f2 < full; f2++) {
      var frame = ns.acc.subarray(f2 * 480, f2 * 480 + 480);
      /* RNNoise's API works in int16 units (about +/-32768), NOT normalised +/-1.
         Feeding +/-1 made its voice detector decide the band was silent and it
         returned pure zeros - which is why the slider did nothing at all. */
      for (var q = 0; q < 480; q++) frBuf[q] = frame[q] * 32768;
      var clean = RNNoise.process(frBuf);
      if (!clean) { ns.acc = new Float32Array(0); return null; }
      for (var m = 0; m < 480; m++) {
        var wet = clean[m] / 32768;                 /* back to +/-1 */
        /* wet/dry mix: rnMix=100 = pure clean voice, lower = more original audio */
        var x = (MIX < 100) ? (wet * (MIX / 100) + frame[m] * (1 - MIX / 100)) : wet;
        den[di++] = x > 1 ? 32767 : (x < -1 ? -32768 : (x * 32768) | 0);
      }
    }
    /* keep the partial tail for the next chunk */
    var tail = ns.acc.length % 480;
    if (tail > 0) ns.acc = ns.acc.slice(ns.acc.length - tail); else ns.acc = new Float32Array(0);
    return { pcm: den, rate: 48000 };
  }
  /* flush any residual <480 samples as zero-padded tail so audio never stalls */
  function flushRN() {
    if (!window.RNNoise || !RNNoise.ready) return null;
    var ns = _rnState;
    if (!ns.acc.length) return null;
    var need = 480 - (ns.acc.length % 480); if (need >= 480) need = 0;
    if (!need) return null;
    var pad = new Float32Array(need);
    for (var i = 0; i < need; i++) pad[i] = 0;
    var joined = new Float32Array(ns.acc.length + need);
    joined.set(ns.acc, 0); joined.set(pad, ns.acc.length);
    ns.acc = joined;
    var full = Math.floor(ns.acc.length / 480);
    var den = new Int16Array(full * 480), di = 0;
    var fb = new Float32Array(480);
    for (var f3 = 0; f3 < full; f3++) {
      var raw3 = ns.acc.subarray(f3 * 480, f3 * 480 + 480);
      for (var q3 = 0; q3 < 480; q3++) fb[q3] = raw3[q3] * 32768;
      var cl = RNNoise.process(fb);
      if (!cl) { ns.acc = new Float32Array(0); return null; }
      for (var mm = 0; mm < 480; mm++) { var xx = cl[mm] / 32768; den[di++] = xx > 1 ? 32767 : (xx < -1 ? -32768 : (xx * 32768) | 0); }
    }
    ns.acc = new Float32Array(0);
    return { pcm: den, rate: 48000 };
  }
  /* Controls when the RNNoise stage is active. */
  function rnActive() { return !!(S.rn && window.RNNoise && RNNoise.ready); }

  /* --- Recorder -------------------------------------------------------------
     Records the PCM the page is ABOUT to play, i.e. exactly what he hears (all the
     blanker / notch / filter / denoise stages already applied). The decoder hands
     over one buffer per chunk and reuses it, so every chunk is COPIED. On stop the
     chunks are wrapped in a WAV header: Play plays it back from memory, Save asks
     where to put the file (native dialog on the PC, document picker on Android). */
  var REC = { on: false, chunks: [], n: 0, rate: 0, t0: 0, url: null, audio: null,
              src: null, savedGain: null, file: null, fileBuf: null,
              playStart: 0, playDur: 0, playBuf: null, playOffset: 0,
              playing: false, paused: false, playingLabel: "" };
  var REC_MAX_SEC = 30 * 60;
  function recSecs() { return REC.rate ? REC.n / REC.rate : 0; }
  function recFmt(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    var m = Math.floor(sec / 60), s2 = sec % 60;
    return m + ":" + (s2 < 10 ? "0" : "") + s2;
  }
  /* Bake the card INTO the audio strip (the volume / squelch box) exactly once.
     No moving it around the DOM afterwards - that is what previously parked it
     beside the noise blanker and stretched it over the page. */
  function recAttach() {
    var card = el("sdrRecCard"), live = el("sdrLive");
    if (!card || !live || !live.parentNode) return false;
    /* SIBLING, right after the strip - never INSIDE it: the strip is a flex row
       (squelch | volume) and a card dropped in there becomes a third column that
       stretches over the page. */
    if (card.parentNode === live.parentNode && card.previousElementSibling === live) return true;
    live.parentNode.insertBefore(card, live.nextSibling);
    return true;
  }
  function ledFlash(id) {
    var b = el(id);
    if (!b) return;
    b.classList.add("on");
    setTimeout(function () { try { b.classList.remove("on"); } catch (e) {} }, 550);
  }
  var _recPlayTick = null;
  function recPlayClockStop() {
    if (_recPlayTick) { clearInterval(_recPlayTick); _recPlayTick = null; }
  }
  function recPlayClock() {
    recPlayClockStop();
    _recPlayTick = setInterval(function () {
      if (!REC.playDur) { recPlayClockStop(); return; }
      var done = recElapsed();
      var pf = el("sdrRecProgFill");
      if (pf) pf.style.width = ((done / REC.playDur) * 100).toFixed(1) + "%";
      var t = el("sdrRecTime");
      if (t) {
        t.style.display = "";
        t.textContent = recFmt(done) + " / " + recFmt(REC.playDur) + "   \u2212" + recFmt(REC.playDur - done);
      }
    }, 100);
  }
  function recPaint() {
    var b = el("sdrRecBtn"), inf = el("sdrRecInfo"), card = el("sdrRecCard");
    if (b) {
      b.textContent = REC.on ? "\u25a0" : "\u25cf";
      b.classList.toggle("rec", !!REC.on);
    }
    if (card) card.classList.toggle("rec", !!REC.on);
    if (inf) {
      if (REC.playing || REC.paused) inf.textContent =
          (REC.paused ? "paused \u00b7 " : "playing \u00b7 ") + String(REC.playingLabel || "").slice(0, 24);
      else if (REC.on) inf.textContent = "recording  " + recFmt(recSecs()) + "   " + (REC.n * 2 / 1048576).toFixed(1) + " MB";
      else if (REC.fileBuf && !REC.n) inf.textContent = "opened \u00b7 " + String(REC.file || "file").slice(0, 26) +
                                              "  " + recFmt(REC.fileBuf.duration);
      else if (REC.n) inf.textContent = recFmt(recSecs()) + " recorded \u00b7 " + (REC.n * 2 / 1048576).toFixed(1) + " MB";
      else inf.textContent = "idle \u00b7 tap \u25cf to record";
    }
    if (!REC.on) recLevel(0);
  }
  /* live level so it is obvious the recorder is actually capturing audio */
  function recLevel(pct) {
    var bar = el("sdrRecLevel");
    if (!bar) return;
    if (pct < 0) pct = 0; if (pct > 100) pct = 100;
    bar.style.width = pct.toFixed(0) + "%";
  }
  function recAppend(i16, rate) {
    if (!REC.on || !i16 || !i16.length) return;
    if (!REC.rate) REC.rate = rate || S.rate || 12000;
    REC.chunks.push(new Int16Array(i16));      /* copy - the decoder reuses its buffer */
    REC.n += i16.length;
    /* peak of this chunk -> level bar (RMS-ish so it moves with speech) */
    try {
      var pk = 0, sum = 0;
      for (var q = 0; q < i16.length; q += 4) { var av = i16[q] < 0 ? -i16[q] : i16[q]; sum += av; if (av > pk) pk = av; }
      var rms = (sum / Math.max(1, (i16.length / 4)));
      recLevel(Math.min(100, (rms / 4200) * 100));
    } catch (e) {}
    if (recSecs() > REC_MAX_SEC) { recStop(); return; }
    recPaint();
  }
  function recWavBlob() {
    var rate = REC.rate || 12000, n = REC.n;
    var buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    var wr = function (o, str) { for (var i = 0; i < str.length; i++) dv.setUint8(o + i, str.charCodeAt(i)); };
    wr(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); wr(8, "WAVE");
    wr(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    wr(36, "data"); dv.setUint32(40, n * 2, true);
    var out = new Int16Array(buf, 44), off = 0;
    for (var c = 0; c < REC.chunks.length; c++) { out.set(REC.chunks[c], off); off += REC.chunks[c].length; }
    return new Blob([buf], { type: "audio/wav" });
  }
  var _recTick = null;
  function recStart() {
    try { recStopPlay(); } catch (e) {}
    /* clear whatever was opened, so the recorder is about the RADIO again */
    REC.fileBuf = null; REC.file = null; REC.playBuf = null;
    try { recTxtHide(); } catch (e) {}
    try { trimReset(); } catch (e) {}
    REC.on = true;
    if (_recTick) clearInterval(_recTick);
    _recTick = setInterval(function () { if (REC.on) recPaint(); else { clearInterval(_recTick); _recTick = null; } }, 500); REC.chunks = []; REC.n = 0; REC.rate = 0; REC.t0 = Date.now();
    if (REC.audio) { try { REC.audio.pause(); } catch (e) {} REC.audio = null; }
    try { status("Recording\u2026"); } catch (e) {}
    recPaint();
  }
  function recStop() {
    if (!REC.on) return;
    REC.on = false;
    /* show the waveform straight away so the quiet stretches are visible */
    try { trimSnapshot(); trimAnalyse(); trimDraw(); } catch (e) {}
    try { status("Recorded " + recFmt(recSecs())); } catch (e) {}
    recPaint();
  }
  function recCtx() {
    if (S.audioCtx) return S.audioCtx;
    var A = window.AudioContext || window.webkitAudioContext;
    if (!A) return null;
    try { S.audioCtx = new A(); } catch (e) { return null; }
    return S.audioCtx;
  }
  /* ---- playback with transport controls -----------------------------------
     Plays through the app's OWN audio graph (a detached <audio> element never
     started in the WebView2 shell). Seek/pause work by keeping the decoded buffer
     and starting a fresh source at an offset, so nothing has to pre-split audio. */
  function recRestoreGain() {
    try { if (gainNode && REC.savedGain !== null) { gainNode.gain.value = REC.savedGain; REC.savedGain = null; } } catch (e) {}
  }
  function recStopSrc() {
    try { if (REC.src) { REC.src.onended = null; REC.src.stop(); } } catch (e) {}
    REC.src = null;
  }
  function recElapsed() {
    var base = REC.playOffset || 0;
    if (!REC.playing) return base;
    var ctx = S.audioCtx;
    var d = base + (ctx ? (ctx.currentTime - REC.playStart) : 0);
    var dur = REC.playDur || 0;
    return Math.max(0, Math.min(dur || d, d));
  }
  function recUi() {
    var pl = el("sdrRecPlay"), pa = el("sdrRecPause"), st = el("sdrRecStop");
    if (pl) pl.classList.toggle("on", !!REC.playing);
    if (pa) {
      pa.classList.toggle("on", !!REC.paused);
      pa.textContent = REC.paused ? "\u25b6 Resume" : "\u23f8 Pause";
    }
    if (st) st.classList.toggle("on", !!REC.playing || !!REC.paused);
    if (!REC.playing && !REC.paused) {
      var pf = el("sdrRecProgFill"); if (pf) pf.style.width = "0%";
      var t = el("sdrRecTime"); if (t) { t.style.display = "none"; t.textContent = ""; }
    }
  }
  function recPlayAt(off) {
    var ctx = recCtx();
    if (!ctx || !REC.playBuf) return;
    try { if (ctx.state === "suspended") ctx.resume(); } catch (e) {}
    recStopSrc();
    var dur = REC.playBuf.duration || 0;
    if (dur > 0.05) off = Math.max(0, Math.min(dur - 0.05, off || 0)); else off = 0;
    var src = ctx.createBufferSource();
    src.buffer = REC.playBuf;
    var g = ctx.createGain(); g.gain.value = 1;
    src.connect(g); g.connect(ctx.destination);
    if (gainNode && REC.savedGain === null) { REC.savedGain = gainNode.gain.value; gainNode.gain.value = 0; }
    REC.playOffset = off;
    REC.playStart = ctx.currentTime;
    REC.playDur = dur;
    REC.playing = true;
    REC.paused = false;
    src.onended = function () {           /* only fires when it plays to the end */
      REC.src = null;
      REC.playing = false; REC.paused = false; REC.playOffset = 0; REC.playDur = 0;
      recRestoreGain(); recPlayClockStop(); recUi(); recPaint();
      try { status("Playback finished"); } catch (e) {}
    };
    src.start(0, off);
    REC.src = src;
    recPlayClock(); recUi(); recPaint();
    try { status("Playing " + (REC.playingLabel || "recording") + " \u2026"); } catch (e) {}
  }
  function recPauseToggle() {
    if (REC.playing) {
      var at = recElapsed();
      recStopSrc();
      REC.playing = false; REC.paused = true; REC.playOffset = at;
      recPlayClockStop(); recUi(); recPaint();
      try { status("Paused at " + recFmt(at)); } catch (e) {}
    } else if (REC.paused) {
      recPlayAt(REC.playOffset || 0);
    } else {
      recPlay();
    }
  }
  function recSeek(delta) {
    if (!REC.playBuf) { recPlay(); return; }
    if (!REC.playing && !REC.paused) { recPlayAt(0); return; }
    recPlayAt(recElapsed() + delta);
  }
  /* ---- silence / noise-only trim -----------------------------------------
     Radio never has digital silence: an empty channel is static on the floor. So
     this does not look for silence, it looks for SPEECH - a 50 ms RMS envelope
     compared against the clip's OWN noise floor (20th percentile). Anything barely
     above the floor is "nobody talking" and gets cut, with 200 ms of padding kept
     around every voiced stretch so no word is clipped. The original is snapshotted,
     so Undo puts everything back, and clicking a shaded gap on the waveform
     restores just that piece. */
  var TRIM = { orig: null, cuts: [], rms: null, hop: 0, rate: 0 };

  function trimSnapshot() {
    if (TRIM.orig || !REC.n) return;
    TRIM.orig = { chunks: REC.chunks.slice(0), n: REC.n, rate: REC.rate || 12000, flat: null };
    TRIM.cuts = [];
    TRIM.rms = null;
  }
  function trimFlat() {
    if (!TRIM.orig) return new Int16Array(0);
    if (TRIM.orig.flat) return TRIM.orig.flat;
    var f = new Int16Array(TRIM.orig.n), o = 0;
    for (var i = 0; i < TRIM.orig.chunks.length; i++) { f.set(TRIM.orig.chunks[i], o); o += TRIM.orig.chunks[i].length; }
    TRIM.orig.flat = f;
    return f;
  }
  function trimMerge() {
    var c = TRIM.cuts.slice(0).sort(function (a, b) { return a.a - b.a; }), out = [];
    for (var i = 0; i < c.length; i++) {
      var cur = c[i];
      if (!out.length || cur.a > out[out.length - 1].b) out.push({ a: cur.a, b: cur.b });
      else out[out.length - 1].b = Math.max(out[out.length - 1].b, cur.b);
    }
    TRIM.cuts = out;
  }
  function trimRender() {
    if (!TRIM.orig) return;
    trimMerge();
    var flat = trimFlat(), total = TRIM.orig.n, keep = [], pos = 0;
    TRIM.cuts.forEach(function (c) {
      if (c.a > pos) keep.push([pos, Math.min(c.a, total)]);
      pos = Math.max(pos, Math.min(c.b, total));
    });
    if (pos < total) keep.push([pos, total]);
    var outN = 0;
    keep.forEach(function (k) { outN += Math.max(0, k[1] - k[0]); });
    var out = new Int16Array(outN), o = 0;
    keep.forEach(function (k) {
      if (k[1] > k[0]) { out.set(flat.subarray(k[0], k[1]), o); o += k[1] - k[0]; }
    });
    REC.chunks = outN ? [out] : [];
    REC.n = outN;
    REC.rate = TRIM.orig.rate;
    REC.playBuf = null;
    try { recPaint(); } catch (e) {}
    try { trimDraw(); } catch (e) {}
  }
  function trimAnalyse() {
    var flat = trimFlat(), rate = TRIM.orig.rate || 12000;
    var hop = Math.max(1, Math.round(rate * 0.05)), n = TRIM.orig.n, m = Math.ceil(n / hop);
    var rms = new Float32Array(m);
    for (var i = 0; i < m; i++) {
      var s0 = i * hop, e0 = Math.min(n, s0 + hop), sum = 0;
      for (var j = s0; j < e0; j++) { var v = flat[j]; sum += v * v; }
      rms[i] = Math.sqrt(sum / Math.max(1, e0 - s0));
    }
    TRIM.rms = rms; TRIM.hop = hop; TRIM.rate = rate;
    return rms;
  }
  function trimAuto() {
    trimSnapshot();
    if (!TRIM.orig) { try { status("Record something first"); } catch (e) {} return; }
    var rms = TRIM.rms || trimAnalyse();
    var sorted = Array.prototype.slice.call(rms).sort(function (a, b) { return a - b; });
    var floor = sorted[Math.max(0, Math.floor(sorted.length * 0.20))] || 0;
    var thr = Math.max(floor * 2.0, 150);
    var sp = new Uint8Array(rms.length);
    for (var i = 0; i < rms.length; i++) sp[i] = rms[i] > thr ? 1 : 0;
    /* bridge dips shorter than 250 ms so a word is not split in two */
    var closeN = Math.round(0.25 / 0.05);
    for (var i2 = 1; i2 < sp.length - 1; i2++) {
      if (!sp[i2] && sp[i2 - 1] && sp[i2 + 1]) {
        for (var k = i2; k < Math.min(i2 + closeN, sp.length); k++) sp[k] = 1;
      }
    }
    /* 200 ms pad around every voiced stretch */
    var pad = Math.round(0.20 / 0.05), keep = [];
    for (var i3 = 0; i3 < sp.length; i3++) {
      if (!sp[i3]) continue;
      var a = Math.max(0, i3 - pad), b = Math.min(sp.length, i3 + pad + 1);
      if (keep.length && a <= keep[keep.length - 1][1]) keep[keep.length - 1][1] = Math.max(keep[keep.length - 1][1], b);
      else keep.push([a, b]);
    }
    if (!keep.length) { try { status("No talking found - nothing trimmed"); } catch (e) {} return; }
    var cuts = [], pos = 0;
    keep.forEach(function (k) {
      if (k[0] > pos) cuts.push({ a: pos * TRIM.hop, b: Math.min(k[0] * TRIM.hop, TRIM.orig.n) });
      pos = Math.max(pos, k[1]);
    });
    if (pos * TRIM.hop < TRIM.orig.n) cuts.push({ a: pos * TRIM.hop, b: TRIM.orig.n });
    var before = TRIM.orig.n;
    TRIM.cuts = cuts;
    trimRender();
    var removed = (before - REC.n) / (TRIM.orig.rate || 12000);
    try { status("Trimmed " + recFmt(removed) + " of radio-only audio \u2014 " + recFmt(REC.n / (TRIM.orig.rate || 12000)) + " left"); } catch (e) {}
  }
  function trimUndo() {
    if (!TRIM.orig) { try { status("Nothing to undo"); } catch (e) {} return; }
    TRIM.cuts = [];
    TRIMSEL.a = null; TRIMSEL.b = null; try { trimSelUpdate(); } catch (e) {}
    trimRender();
    try { status("Trim undone \u2014 everything restored"); } catch (e) {}
  }
  function trimReset() {
    TRIM.orig = null; TRIM.cuts = []; TRIM.rms = null;
    TRIMSEL.a = null; TRIMSEL.b = null;
    try { trimSelUpdate(); } catch (e) {}
    var c = el("sdrRecWave");
    if (c) c.style.display = "none";
  }
  function trimDraw() {
    var c = el("sdrRecWave");
    if (!c) return;
    if (!TRIM.rms || !TRIM.orig) { c.style.display = "none"; return; }
    c.style.display = "";
    var w = c.clientWidth || 300, h = 34, dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    }
    var g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    var rms = TRIM.rms, m = rms.length, peak = 1;
    for (var i = 0; i < m; i++) if (rms[i] > peak) peak = rms[i];
    var total = TRIM.orig.n || 1, rate = TRIM.orig.rate || 12000;
    for (var x = 0; x < w; x++) {
      var f0 = x / w, f1 = (x + 1) / w;
      var s0 = Math.floor(f0 * total), s1 = Math.max(s0 + 1, Math.floor(f1 * total));
      var cutHere = false;
      for (var ci = 0; ci < TRIM.cuts.length; ci++) {
        var cc = TRIM.cuts[ci];
        if (s0 < cc.b && s1 > cc.a) { cutHere = true; break; }
      }
      var a = Math.floor(f0 * m), b = Math.max(a + 1, Math.floor(f1 * m));
      var v = 0;
      for (var k = a; k < b && k < m; k++) if (rms[k] > v) v = rms[k];
      var bh = Math.max(1, Math.min(h - 2, (v / peak) * (h - 4)));
      g.fillStyle = cutHere ? "rgba(255,95,95,.35)" : "rgba(53,224,255,.75)";
      g.fillRect(x, (h - bh) / 2, 1, bh);
    }
    /* baseline */
    g.fillStyle = "rgba(255,255,255,.10)";
    g.fillRect(0, h / 2, w, 1);
    /* the drag selection */
    if (TRIMSEL.a !== null && TRIMSEL.b !== null && TRIMSEL.a !== TRIMSEL.b) {
      var ta = Math.min(TRIMSEL.a, TRIMSEL.b) / total, tb = Math.max(TRIMSEL.a, TRIMSEL.b) / total;
      var x0 = Math.max(0, ta * w), x1 = Math.min(w, tb * w);
      g.fillStyle = "rgba(255,207,107,.28)";
      g.fillRect(x0, 0, Math.max(1, x1 - x0), h);
      g.fillStyle = "rgba(255,207,107,.95)";
      g.fillRect(x0, 0, 1, h);
      g.fillRect(Math.max(0, x1 - 1), 0, 1, h);
    }
  }
  /* ---- manual trim editing -------------------------------------------------
     Drag across the waveform to mark a range, then Restore it (put audio back that
     the auto pass removed) or Cut it (take a piece out by hand). A simple tap still
     restores the whole shaded gap under your finger. All ranges are kept in
     ORIGINAL-clip coordinates, so restoring half of a gap is exact. */
  var TRIMSEL = { a: null, b: null, drag: false, x0: 0, moved: false };

  function trimPosAt(ev) {
    var c = el("sdrRecWave");
    if (!c || !TRIM.orig) return 0;
    var r = c.getBoundingClientRect();
    var frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / (r.width || 1)));
    return Math.round(frac * TRIM.orig.n);
  }
  function trimSelUpdate() {
    var lbl = el("sdrRecSel");
    if (!lbl) return;
    if (TRIMSEL.a === null || TRIMSEL.b === null || TRIMSEL.a === TRIMSEL.b) {
      lbl.style.display = "none";
      lbl.textContent = "";
      return;
    }
    var rate = (TRIM.orig && TRIM.orig.rate) || 12000;
    var a = Math.min(TRIMSEL.a, TRIMSEL.b), b = Math.max(TRIMSEL.a, TRIMSEL.b);
    lbl.style.display = "";
    lbl.textContent = "selected " + recFmt((b - a) / rate) +
      "  \u00b7  " + recFmt(a / rate) + " \u2192 " + recFmt(b / rate) +
      "   (Restore puts it back \u00b7 Cut removes it)";
  }
  function trimRestoreRange(a, b) {
    if (!TRIM.cuts.length) return false;
    var before = TRIM.cuts.length, out = [];
    TRIM.cuts.forEach(function (c) {
      if (c.b <= a || c.a >= b) { out.push(c); return; }          /* untouched */
      if (c.a < a) out.push({ a: c.a, b: a });                     /* left remains */
      if (c.b > b) out.push({ a: b, b: c.b });                     /* right remains */
    });
    TRIM.cuts = out;
    return TRIM.cuts.length !== before || true;
  }
  function trimCutRange(a, b) {
    if (b - a < 30) return false;
    TRIM.cuts.push({ a: a, b: b });
    return true;
  }
  function trimSelection(dir) {
    if (!TRIM.orig) { try { status("Nothing to edit yet"); } catch (e) {} return; }
    if (TRIMSEL.a === null || TRIMSEL.b === null) {
      try { status("Drag across the waveform first, then press this"); } catch (e) {}
      return;
    }
    var a = Math.min(TRIMSEL.a, TRIMSEL.b), b = Math.max(TRIMSEL.a, TRIMSEL.b);
    var rate = (TRIM.orig && TRIM.orig.rate) || 12000;
    if (b - a < 30) { try { status("That selection is too small"); } catch (e) {} return; }
    if (dir > 0) {
      trimRestoreRange(a, b);
      trimRender();
      try { status("Restored " + recFmt((b - a) / rate) + " of audio"); } catch (e) {}
    } else {
      trimCutRange(a, b);
      trimRender();
      try { status("Cut " + recFmt((b - a) / rate) + " out"); } catch (e) {}
    }
    TRIMSEL.a = null; TRIMSEL.b = null;
    trimSelUpdate();
    trimDraw();
  }
  function trimTapAt(sample) {
    for (var i = 0; i < TRIM.cuts.length; i++) {
      var cc = TRIM.cuts[i];
      if (sample >= cc.a && sample <= cc.b) {
        TRIM.cuts.splice(i, 1);
        trimRender();
        var rate = (TRIM.orig && TRIM.orig.rate) || 12000;
        try { status("Restored a " + recFmt((cc.b - cc.a) / rate) + " gap \u2014 drag to restore only part of it"); } catch (e) {}
        return;
      }
    }
    try { status("Drag across the waveform to select, then Restore or Cut"); } catch (e) {}
  }
  function trimPointerDown(ev) {
    if (!TRIM.orig) return;
    TRIMSEL.drag = true; TRIMSEL.moved = false;
    TRIMSEL.a = trimPosAt(ev); TRIMSEL.b = TRIMSEL.a; TRIMSEL.x0 = ev.clientX;
    try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch (e) {}
    ev.preventDefault();
  }
  function trimPointerMove(ev) {
    if (!TRIMSEL.drag) return;
    if (Math.abs(ev.clientX - TRIMSEL.x0) > 3) TRIMSEL.moved = true;
    TRIMSEL.b = trimPosAt(ev);
    trimDraw();
    trimSelUpdate();
  }
  function trimPointerUp(ev) {
    if (!TRIMSEL.drag) return;
    TRIMSEL.drag = false;
    if (!TRIMSEL.moved) {
      var at = trimPosAt(ev);
      TRIMSEL.a = null; TRIMSEL.b = null;
      trimSelUpdate();
      trimTapAt(at);
      trimDraw();
      return;
    }
    trimDraw();
    trimSelUpdate();
  }

  function trimClick(ev) {
    if (!TRIM.orig || !TRIM.cuts.length) return;
    var c = el("sdrRecWave");
    var r = c.getBoundingClientRect();
    var frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / (r.width || 1)));
    var at = frac * TRIM.orig.n;
    for (var i = 0; i < TRIM.cuts.length; i++) {
      var cc = TRIM.cuts[i];
      if (at >= cc.a && at <= cc.b) {          /* tap a gap -> put that piece back */
        TRIM.cuts.splice(i, 1);
        trimRender();
        try { status("Restored a " + recFmt((cc.b - cc.a) / (TRIM.orig.rate || 12000)) + " gap"); } catch (e) {}
        return;
      }
    }
    try { status("Tap a shaded gap to put it back"); } catch (e) {}
  }

  /* Drop the opened file (and, if there is no file, the recording) so the recorder
     goes back to listening to the radio. */
  function recClear() {
    try { recStopPlay(); } catch (e) {}
    var had = REC.fileBuf ? String(REC.file || "opened file") : (REC.n ? "the recording" : "");
    REC.fileBuf = null; REC.file = null; REC.playBuf = null;
    REC.chunks = []; REC.n = 0; REC.rate = 0;
    REC.playingLabel = "";
    try { recTxtHide(); } catch (e) {}
    try { trimReset(); } catch (e) {}
    try { recLevel(0); } catch (e) {}
    recPaint();
    try { status(had ? ("Cleared " + had + " - ready to record the radio") : "Recorder already empty"); } catch (e) {}
  }
  function recStopPlay() {
    recStopSrc();
    REC.playing = false; REC.paused = false; REC.playOffset = 0;
    recRestoreGain(); recPlayClockStop(); recUi(); recPaint();
    try { status("Stopped"); } catch (e) {}
  }
  function recPlay() {
    /* resume inside the click: after a promise the browser no longer counts this as
       a user gesture and the context can refuse to start */
    try { var _c0 = recCtx(); if (_c0 && _c0.state === "suspended") _c0.resume(); } catch (e) {}
    /* a NEW recording always wins over a file you opened earlier - otherwise the
       opened file stays stuck in the player and the radio takes you back to it */
    if (!REC.n && REC.fileBuf) { REC.playBuf = REC.fileBuf; REC.playingLabel = REC.file || "file"; recPlayAt(0); return; }
    if (!REC.n) { try { status("Nothing recorded yet"); } catch (e) {} return; }
    var ctx = recCtx();
    if (!ctx) { try { status("No audio engine available"); } catch (e) {} return; }
    recWavBlob().arrayBuffer().then(function (ab) {
      return new Promise(function (res, rej) {
        try { ctx.decodeAudioData(ab, res, rej); } catch (e) { rej(e); }
      });
    }).then(function (buf) {
      REC.playBuf = buf; REC.playingLabel = "recording";
      recPlayAt(0);
    }).catch(function (e) { try { status("Playback failed: " + ((e && e.message) || e)); } catch (e2) {} });
  }
  /* Open a WAV/MP3 from disk and play it right here. */
  function recOpen() {
    try { ledFlash("sdrRecOpen"); } catch (e) {}
    var inp = document.createElement("input");
    inp.type = "file";
    inp.accept = "audio/*,.wav,.mp3,.ogg,.m4a";
    inp.style.display = "none";
    inp.onchange = function () {
      try { var _c1 = recCtx(); if (_c1 && _c1.state === "suspended") _c1.resume(); } catch (e) {}
      var f = (inp.files && inp.files[0]);
      if (!f) return;
      var ctx = recCtx();
      if (!ctx) { try { status("No audio engine available"); } catch (e) {} return; }
      f.arrayBuffer().then(function (ab) {
        return new Promise(function (res, rej) {
          try { ctx.decodeAudioData(ab, res, rej); } catch (e) { rej(e); }
        });
      }).then(function (buf) {
        REC.fileBuf = buf; REC.file = f.name; REC.playBuf = buf; REC.playingLabel = f.name;
        recPaint();
        recPlayAt(0);
      }).catch(function (e) {
        try { status("Could not open that file: " + ((e && e.message) || e)); } catch (e2) {}
      });
    };
    document.body.appendChild(inp);
    inp.click();
  }
  function recStamp() {
    var d = new Date(), p2 = function (x) { return (x < 10 ? "0" : "") + x; };
    return d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + "-" +
           p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  }
  /* ---- recorder -> text ---------------------------------------------------
     The recorder already holds a WAV (or an opened file). Whisper runs on the
     house server; the page cannot call it directly (no CORS), so the bytes go to
     the PC data service which does the multipart POST. Multilingual. */
  function recBufToWav(buf) {
    var data = buf.getChannelData(0), rate = Math.round(buf.sampleRate), n = data.length;
    var ab = new ArrayBuffer(44 + n * 2), dv = new DataView(ab);
    var wr = function (o, str) { for (var i = 0; i < str.length; i++) dv.setUint8(o + i, str.charCodeAt(i)); };
    wr(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); wr(8, "WAVE"); wr(12, "fmt ");
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    wr(36, "data"); dv.setUint32(40, n * 2, true);
    var out = new Int16Array(ab, 44);
    for (var i = 0; i < n; i++) { var v = data[i]; v = v < -1 ? -1 : (v > 1 ? 1 : v); out[i] = v < 0 ? v * 32768 : v * 32767; }
    return new Blob([ab], { type: "audio/wav" });
  }
  /* ---- transcript tools: copy / share / clear ----------------------------- */
  function recTxtSet(txt) {
    var w = el("sdrRecTxtWrap"), t = el("sdrRecTxt"), note = el("sdrTxtNote");
    if (w) w.style.display = "";
    if (t) t.textContent = txt || "";
    if (note) note.textContent = "";
  }
  function recTxtHide() {
    var w = el("sdrRecTxtWrap"), t = el("sdrRecTxt"), note = el("sdrTxtNote");
    if (t) t.textContent = "";
    if (w) w.style.display = "none";
    if (note) note.textContent = "";
  }
  function recTxtNoteMsg(msg) {
    var note = el("sdrTxtNote");
    if (!note) return;
    note.textContent = msg;
    setTimeout(function () { try { if (note.textContent === msg) note.textContent = ""; } catch (e) {} }, 2500);
  }
  function recTxtFallbackCopy(txt) {
    try {
      var ta = document.createElement("textarea");
      ta.value = txt;
      ta.setAttribute("style", "position:fixed;left:-9999px;top:0");
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      recTxtNoteMsg("copied \u2713");
    } catch (e) { recTxtNoteMsg("copy failed"); }
  }
  function recTxtCopy() {
    var t = el("sdrRecTxt");
    var txt = t ? t.textContent : "";
    if (!txt || !txt.length) { recTxtNoteMsg("nothing to copy"); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { recTxtNoteMsg("copied \u2713"); },
        function () { recTxtFallbackCopy(txt); });
    } else recTxtFallbackCopy(txt);
  }
  function recTxtShare() {
    var t = el("sdrRecTxt");
    var txt = t ? t.textContent : "";
    if (!txt || !txt.length) { recTxtNoteMsg("nothing to share"); return; }
    if (navigator.share) {
      navigator.share({ title: "WorldRadio transcript", text: txt })
        .then(function () { recTxtNoteMsg("shared \u2713"); },
              function () { /* dismissed - say nothing */ });
      return;
    }
    /* no share sheet on this platform: offer a Save-As for a .txt file */
    var name = "WorldRadio-transcript-" + recStamp() + ".txt";
    recTxtNoteMsg("saving\u2026");
    fetch("http://127.0.0.1:8771/api/text/save", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name, text: txt, ask: true })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) recTxtNoteMsg("saved: " + j.path);
      else if (j && j.cancelled) recTxtNoteMsg("cancelled");
      else recTxtNoteMsg("save failed: " + ((j && j.error) || "unknown"));
    }).catch(function (e) { recTxtNoteMsg("save failed: " + e.message); });
  }

  function recTranscribe() {
    var blob = null;
    if (REC.n) blob = recWavBlob();
    else if (REC.fileBuf) blob = recBufToWav(REC.fileBuf);
    if (!blob) { recTxtSet("Record something (or open a file) first, then press Text."); return; }
    recTxtSet("Transcribing \u2026 (a few seconds)");
    blob.arrayBuffer().then(function (ab) {
      var bytes = new Uint8Array(ab), bin = "";
      for (var i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return fetch("http://127.0.0.1:8771/api/transcribe", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ b64: btoa(bin) })
      });
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) recTxtSet((j.text && j.text.length) ? j.text : "(no speech recognised)");
      else recTxtSet("Transcription failed: " + ((j && j.error) || "unknown") +
        "  \u2014 the transcriber is on 192.168.1.135:9000");
    }).catch(function (e) {
      recTxtSet("Transcription failed: " + e.message +
        "  \u2014 is the PC data service (port 8771) running?");
    });
  }

  function recSave() {
    try { ledFlash("sdrRecSave"); } catch (e) {}
    if (!REC.n) {
      try { status(REC.fileBuf ? "That is an opened file - Save writes your own recording"
                               : "Nothing recorded yet"); } catch (e) {}
      return;
    }
    var name = "WorldRadio-" + recStamp() + ".wav";
    var fr = new FileReader();
    fr.onload = function () {
      var b64 = String(fr.result || "");
      b64 = b64.indexOf(",") >= 0 ? b64.split(",")[1] : b64;
      if (window.Bridge && Bridge.saveFileB64) { try { Bridge.saveFileB64(name, b64); return; } catch (e) {} }
      fetch("http://127.0.0.1:8771/api/rec/save", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name, b64: b64, ask: true })
      }).then(function (r) { return r.json(); }).then(function (j) {
        try {
          if (j && j.ok) status("Saved: " + j.path);
          else if (j && j.cancelled) status("Save cancelled");
          else status("Save failed: " + ((j && j.error) || "unknown"));
        } catch (e) {}
      }).catch(function (e) { try { status("Save failed: " + e.message); } catch (e2) {} });
    };
    fr.readAsDataURL(recWavBlob());
  }

  /* Decoded PCM, scheduled back-to-back at the MEASURED stream rate. */
  function pushAudio(i16, rate) {
    /* Impulse noise blanker first, so it cleans everything downstream (sound + CW) */
    if (S.nb) { try { applyNb(i16, rate || S.rate || 12000); } catch (e) {} }
    /* CW audio filter: a narrow time-domain bandpass locked to the LIVE auto-tuned
       tone. Runs before both the speaker and the Morse decoder so it clears band
       noise on both. It follows the tone the decoder actually locked onto (not a
       fixed 650 Hz guess), which is what makes it audible instead of cutting out. */
    var _isCw = !!S.cwAuto || /cw/i.test(S.mode || "");
    if (S.cwFilt && _isCw) { try { applyCwFilt(i16, rate || S.rate || 12000); } catch (e) {} }
    /* Notch filter - kills one offending tone on any mode, after bandpass/blanker */
    if (S.notch) { try { applyNotch(i16, rate || S.rate || 12000); } catch (e) {} }
    /* CW is analog: feed the client-side Morse decoder the same demodulated PCM */
    if (i16 && i16.length && S.cwAuto) {
      try { CW_DEC.feed(i16, rate || S.rate || 12000); } catch (e) {}
    }
    /* Deep neural denoiser (RNNoise). Runs AFTER the light blanker/filters so it
       cleans whatever remains; its output is 48 kHz PCM. When active we replace
       i16/rate with the denoised stream before scheduling. */
    if (rnActive()) {
      try {
        var _rn = applyRN(i16, rate || S.rate || 12000);
        if (_rn) { i16 = _rn.pcm; rate = _rn.rate; }
      } catch (e) { /* RNNoise fault - fall through to raw audio */ }
    }
    /* recorder taps the finished audio - what he hears is what gets saved */
    if (REC.on && i16 && i16.length) { try { recAppend(i16, rate || S.rate || 12000); } catch (e) {} }
    if (!S.playing || !S.audioCtx || !i16.length) return;
    if (S.audioCtx.state !== "running") {      /* blocked: say so instead of silently dropping */
      dbg.blocked = (dbg.blocked || 0) + 1;
      audioHint();
      return;
    }
    var ctx = S.audioCtx;
    var n = i16.length;
    var useRate = rate || S.rate || 12000;
    var b = ctx.createBuffer(1, n, useRate);
    var ch = b.getChannelData(0);
    for (var i = 0; i < n; i++) ch[i] = (i16[i] + 0.5) / 32768;
    var src = ctx.createBufferSource();
    src.buffer = b;
    if (gainNode) src.connect(gainNode); else src.connect(ctx.destination);

    var now = ctx.currentTime;
    /* Only re-prime when the queue has genuinely run dry. The old test fired
       whenever the lead fell under 50 ms and every re-prime jumped the clock
       150 ms forward - a hole in the audio 20+ times a second. That WAS the
       chop. A 220 ms lead absorbs normal network jitter. */
    if (S.nextPlay < now) S.nextPlay = now + 0.22;
    src.start(S.nextPlay);
    dbg.pushed = (dbg.pushed || 0) + 1;        /* buffers actually scheduled to play */
    dbg.pushedSamples = (dbg.pushedSamples || 0) + n;
    /* tone + level tracking: zero-crossing rate is a cheap bandwidth proxy, so a
       mid-listen change of "filter" (tone) shows up here as a step */
    var zc = 0, sq = 0, prev = 0;
    for (var z = 0; z < n; z++) { var v2 = ch[z]; sq += v2 * v2; if ((v2 >= 0) !== (prev >= 0)) zc++; prev = v2; }
    dbg.zc = (dbg.zc || 0) + zc; dbg.zcN = (dbg.zcN || 0) + n;
    dbg.pcmPow = (dbg.pcmPow || 0) + sq; dbg.pcmN = (dbg.pcmN || 0) + n;
    S.nextPlay += b.duration;
    if (S.nextPlay - now > 1.5) S.nextPlay = now + 0.22;
  }

  /* -------------------------------------------------------- tune / mode */
  function setFreq(hz, fromUser) {
    if (!isFinite(hz) || hz < 1000 || hz > 20000000000) return;
    var _oldF = S.freq;
    S.freq = Math.round(hz);
    /* activity: log genuine tune events (throttled so a drag doesn't spam) */
    if (fromUser && (Math.abs(_oldF - S.freq) > 1)) {
      var _now = Date.now();
      if (!S._logLastFreq || _now - S._logLastFreq > 2500) {
        S._logLastFreq = _now;
        try { logW("info", "Tuned → " + (S.freq / 1000).toFixed(3) + " kHz" + (S.mode ? " (" + S.mode + ")" : ""), "tune"); } catch (e) {}
      }
    }
    /* the display window follows the finger instantly: the band data is already here,
       so scrolling inside it costs nothing and never waits for the radio. This must
       update on EVERY move - gate the radio message, not the display, or the picture
       only advances at the throttle rate and feels laggy/jumpy. */
    if (fromUser) { S.userTuneAt = Date.now(); }
    S.visCenter = S.freq;      /* always track the dial, even off-throttle moves */
    drawFreq();
    drawScale();
    try { updateBandLabel(); } catch (e) {}
    scheduleDisplay();
    try { localStorage.setItem("sdr_freq", S.freq); } catch (e) {}
    if (fromUser) {
      if (S.proto === "kiwi") kiwiTune();
      else {
        /* INSTANT inside the delivered frame. drawC stays the receiver's real centre
           (where the FFT data physically is - it advances when the receiver confirms).
           The visible slice is centred on the DIAL, so as your finger slides within
           the delivered bandwidth the line pans across data that is ALREADY there -
           it follows the finger with zero radio round-trip, no lag. On release a
           deferred setfrequency flushes so the tuner recentres and the frame follows.
           Do NOT optimistically move drawC to the dial: that collapses the pan
           offset to zero and the line only advances when new FFTs arrive = the lag. */
        S.expectCenter = S.freq;
        /* NOTE: S.center is NOT overwritten here - it stays the receiver's REAL
           centre so sliceOffsetBins() can pan the visible window across the
           received frame while the finger moves. Setting S.center = S.freq made
           the pan offset always zero and the picture only jumped when the real
           tuner confirmed on release. visCenterHz() follows the finger; the
           received frame (S.lastFft) is centred on S.center; the offset between
           the two slides the window live. The radio itself is moved either by
           the per-step dspcontrol (per-client, instant) or by the deferred
           setfrequency flush on pointer-up. */
        /* DURING A DRAG: tune this client's demodulator by offset (instant, private,
           per-client) to carry the audio - so within the delivered band every
           listener keeps their OWN frequency and their needle does NOT move. BUT
           when the dial reaches the edge of the delivered frame (there is no more
           data / audio left there), a throttled setfrequency rolls the whole band
           forward to the dial so the waterfall stays CONTINUOUS - hit the edge and
           it keeps going into the next chunk, instead of stopping dead at the
           frame wall. In-band tuning never yanks a neighbour; only leaving the
           delivered band moves the shared tuner. */
        var centreHz = (S.center || S.freq || 0);
        var offHz = Math.round(S.freq - centreHz);
        send({ type: "dspcontrol", params: dspAtOffset(offHz) });
        /* roll the band at the delivered-frame edge (throttled, ~ whole half-frame
           before it fires so in-band tuning stays quiet) */
        var bwHz = (S.bw || 0);
        if (bwHz && Math.abs(offHz) >= (bwHz / 2) * 0.94) {
          var tNow = Date.now();
          if ((tNow - (S.lastEdgeRollAt || 0) > 200) && (S.lastEdgeRollFreq === null || S.freq !== S.lastEdgeRollFreq)) {
            S.lastEdgeRollAt = tNow; S.lastEdgeRollFreq = S.freq;
            send({ type: "setfrequency", params: freqParams(S.freq) });
            send({ type: "dspcontrol", params: dspParams(S.freq) });
          }
        }
        S.dragLive = true;
      }
    }
  }

  function nudge(dir) { setFreq(S.freq + dir * S.step, true); }

  /* modes are identified by the ID the receiver uses (nfm, wfm, lsb...), while
     the button shows the friendly name. */
  var RDS_MODES = { wfm: 1, nfm: 1 };      /* demods that carry RDS/service text. AM has NO RDS in practice (it's an FM subcarrier) - showing a forever-"waiting" card on AM just confused things, so AM is deliberately excluded. */
  /* Build a per-client dspcontrol payload tuned to a given offset from the current
     tuner centre, preserving the active mode/filter/secondary decoder. Used by the
     LIVE drag path (offset = dial - centre, so the audio follows the finger) and by
     in-frame release (same offset, so it does NOT snap back to the old station).
     dspParams() is the "land the demod at 0" twin for when the tuner itself moves. */
  /* Resolve the primary modulator for a digimode. OpenWebRX sends a digimode as
     `secondary_mod` riding on an analog `mod`. Digimodes whose underlying is
     "empty" (cwskimmer, rttyskimmer) ride on the receiver's built-in EmptyMode
     demodulator - its official client sends mod:"empty", and sending "am" here
     is exactly why the skimmer read as plain AM on the mode display. Verified
     live against the receiver: mod:"empty" + secondary_mod:"cwskimmer" is
     accepted and streams decode output. */
  /* Is this mode a SECONDARY decoder rather than a modulator? The receiver raises
     "unsupported demodulator: <id>" and drops the whole demod chain if a digimode is
     sent as `mod` - which is exactly what killed the transcriber. Never guess from
     the mode list being loaded: an id we do not recognise as analog is a decoder. */
  var ANALOG_IDS = /^(am|sam|nfm|fm|wfm|lsb|usb|cw|rtty|dig|empty|am-sync|ssb)$/i;
  function isDigiLike(mode) {
    var dm = S.allModes && S.allModes[mode];
    if (dm) return dm.type === "digimode";
    return !ANALOG_IDS.test(String(mode || ""));
  }
  function primaryFor(mode) {
    if (!mode) return "usb";
    var m = String(mode).toLowerCase();
    if (m === "wfm") return "wfm";
    /* =====================================================================
   SDR PAGE  —  a handset-style remote for OpenWebRX / OpenWebRX+ receivers
   ---------------------------------------------------------------------
   A STATIC page. It never opens the receiver's own web GUI: it speaks to the
   receiver over its websocket and draws the whole display itself, so the page
   stays put and the controls drive the radio.

   Protocol (read out of the receiver's own compiled/receiver.js):
     ws://host:port/ws/           <- NOTE the trailing slash
     on open :  "SERVER DE CLIENT client=openwebrx.js type=receiver"
     out     :  {"type":"setfrequency","params":{"frequency":Hz[,"key":...]}}
                {"type":"dspcontrol","params":{"mod":"usb"}}
                {"type":"selectprofile","params":{"profile":id}}
     in      :  JSON   config{center_freq,samp_rate,fft_size,...} | smeter{value}
                       modes{value} | profiles | features | dial_frequencies
                binary byte0 = 1 FFT (Float32, dB) | 2 audio (Int16 mono, 12 kHz)
                               3 secondary FFT | 4 HD audio | 6 HD stereo
   ===================================================================== */
(function () {
"use strict";

  function el(id) { return document.getElementById(id); }

  /* Android WebViews sometimes deliver WebSocket BINARY frames as a Blob instead
     of an ArrayBuffer (WebKit ignores binaryType='arraybuffer'). Reading those
     with new Uint8Array(data) yields an EMPTY array -> no spectrum, no audio,
     and the data watchdog thinks the radio is dead (connect/disconnect loop).
     This normalises a WS frame to a Uint8Array whether it arrives as ArrayBuffer,
     a typed array, or a Blob (async). cb(null) on failure / non-binary. */
  function wsBytes(ev, cb) {
    var d = ev && ev.data;
    if (typeof d === "string") { cb(null); return; }
    if (d == null) { cb(null); return; }
    if (d instanceof ArrayBuffer) { cb(new Uint8Array(d)); return; }
    if (ArrayBuffer.isView(d)) { cb(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)); return; }
    if (typeof Blob !== "undefined" && d instanceof Blob && d.arrayBuffer) {
      d.arrayBuffer().then(function (ab) { cb(new Uint8Array(ab)); }, function () { cb(null); });
      return;
    }
    cb(null);
  }

  /* ================================ stream data stats (bytes received)
     Tally EVERY binary frame that flows through wsBytes (audio + FFT) into:
       - a live session total + a smoothed bytes/sec readout
       - a per-day accumulator, persisted in localStorage, from which we roll up
         the current WEEK and current MONTH totals.
     The readout element (id "sdrStreamStats") is refreshed on the SDR page's
     tick. All numbers are raw received bytes, width-agnostic. */
  function sdrStats() {
    this.bytes = 0;            /* session byte counter */
    this.last = 0;             /* last tick for rate */
    this.rate = 0;             /* smoothed bytes/sec */
    this.day = 0;              /* current local day string YYYYMMDD */
    this.dayBytes = 0;         /* bytes accumulated this session-day */
    this.acc = {};             /* persisted { YYYYMMDD: bytes } map */
    try {
      this.acc = JSON.parse(window.localStorage.getItem("sdr_bytes_acc") || "{}") || {};
    } catch (e) { this.acc = {}; }
    this.day = sdrDayKey();
    this.dayBytes = this.acc[this.day] || 0;
  }
  function sdrDayKey() {
    var d = new Date();
    return "" + d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  }
  var SDRS = null;
  function sdrStatsEnsure() { if (!SDRS) SDRS = new sdrStats(); return SDRS; }
  function sdrStatsHit(bytes) {
    if (!bytes) return;
    var s = sdrStatsEnsure();
    s.bytes += bytes;
    s.dayBytes += bytes;
    var now = Date.now();
    if (!s.last) s.last = now;
    else {
      var el = (now - s.last) / 1000;
      if (el > 0.05) { s.rate = s.rate * 0.9 + (bytes / el) * 0.1; s.last = now; }
    }
  }
  function sdrStatsPersist() {
    if (!SDRS) return;
    var dk = sdrDayKey();
    if (dk !== SDRS.day) {                 /* crossed midnight: bank today, start fresh */
      SDRS.acc[SDRS.day] = SDRS.dayBytes;
      SDRS.day = dk; SDRS.dayBytes = 0;
    } else {
      SDRS.acc[dk] = SDRS.dayBytes;
    }
    /* prune anything older than ~400 days to stop the map growing forever */
    var cut = sdrDayKeyMinus(400);
    try {
      for (var k in SDRS.acc) if (SDRS.acc.hasOwnProperty(k) && k < cut) delete SDRS.acc[k];
      window.localStorage.setItem("sdr_bytes_acc", JSON.stringify(SDRS.acc));
    } catch (e) {}
  }
  function sdrDayKeyMinus(days) {
    var d = new Date(); d.setDate(d.getDate() - days);
    return "" + d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  }
  function sdrStatsRollup(days) {
    var s = sdrStatsEnsure(), tot = 0, i;
    for (i = 0; i < days; i++) {
      var key = sdrDayKeyMinus(i);
      tot += (s.acc[key] || 0);
    }
    return tot;
  }
  function sdrFmtBytes(n) {
    if (!isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return n + " B";
    var k = n / 1024;
    if (k < 1024) return k.toFixed(k < 10 ? 1 : 0) + " KB";
    var m = k / 1024;
    if (m < 1024) return m.toFixed(m < 10 ? 1 : 0) + " MB";
    var g = m / 1024;
    return g.toFixed(g < 10 ? 1 : 0) + " GB";
  }
  function sdrStatsDraw() {
    if (!SDRS) return;
    var el0 = document.getElementById("sdrStreamStats");
    if (el0) {
      el0.textContent = sdrFmtBytes(SDRS.bytes) + " session \u00b7 " +
        sdrFmtBytes(Math.round(SDRS.rate)) + "/s live \u00b7 " +
        sdrFmtBytes(sdrStatsRollup(1)) + " today \u00b7 " +
        sdrFmtBytes(sdrStatsRollup(7)) + " week \u00b7 " +
        sdrFmtBytes(sdrStatsRollup(30)) + " month";
    }
  }

  /* each S-unit is 6 dB; HF IARU S9 = -73 dBm, S0 = -127 dBm */
  var DB_S0 = -127, DB_PER_S = 6;

  var STEPS = [1, 10, 100, 1000, 5000, 9000, 10000, 12500, 25000, 100000, 1000000];
  var STEP_LBL = { 1: "1 Hz", 10: "10 Hz", 100: "100 Hz", 1000: "1 kHz", 5000: "5 kHz",
                   9000: "9 kHz", 10000: "10 kHz", 12500: "12.5 kHz", 25000: "25 kHz",
                   100000: "100 kHz", 1000000: "1 MHz" };
  var BANDS = [["160m", 1840000], ["80m", 3700000], ["60m", 5350000], ["40m", 7100000], ["30m", 10125000],
               ["20m", 14100000], ["17m", 18100000], ["15m", 21100000], ["12m", 24950000],
               ["10m", 28400000], ["CB 11m", 27065000], ["6m", 50125000], ["2m", 144200000],
               ["70cm", 432000000], ["23cm", 1296000000]];
  /* Propagation beacons you can tap: 11 m (27 MHz) plus the 10 m standby that
     actually measures the path, and the Chinese 27 MHz fishery channels that show
     the China path is open. [label, Hz, mode] */
  var BEACONS = [
    ["27.500 11m beacon cluster", 27500000, "cw"],
    ["27.4996 50KS00 Moscow", 27499600, "cw"],
    ["27.510 14RS000/B France", 27510000, "cw"],
    ["27.610 69BY Costa Rica", 27610000, "cw"],
    ["27.1416 14RS000 200mW", 27141600, "cw"],
    ["27.255 15BS061 Switzerland", 27255000, "cw"],
    ["27.175 153SD101 Thailand", 27175000, "cw"],
    ["26.965 155TW321 Taiwan", 26965000, "cw"],
    ["27.245 UK pip beacon", 27245000, "am"],
    ["27.405 Germany dot beacon", 27405000, "am"],
    ["27.185 Poland CW-in-FM", 27185000, "nfm"],
    ["27.205 Sweden repeater", 27205000, "nfm"],
    ["27.555 freeband calling", 27555000, "usb"],
    ["28.200 NCDXF network", 28200000, "cw"],
    ["28.290 VR2TEN Hong Kong", 28290000, "cw"],
    ["27.4705 China fishery CH1", 27470500, "nfm"],
    ["27.995 China fishery CH21", 27995000, "nfm"]
  ];
  /* [display name, modulation id]. The id is what the receiver wants, and it is
     NOT the display name: "FM" is really "nfm" on an OpenWebRX server, and
     sending "fm" is silently accepted but produces NO audio at all. */
  var FALLBACK_MODES = [["AM", "am"], ["LSB", "lsb"], ["USB", "usb"],
                        ["CW", "cw"], ["SAM", "sam"], ["FM", "nfm"], ["WFM", "wfm"]];
  /* These four are always visible as buttons; everything else the receiver
     offers (CW, SAM, WFM, ...) goes in the "more" dropdown beside them. */
  var PRIMARY_MODES = ["am", "nfm", "usb", "lsb"];
  var PRIMARY_ORDER = { am: 0, nfm: 1, usb: 2, lsb: 3 };
  var DB_MIN = -120, DB_MAX = -30;          /* fallback window if the server says nothing */
  var CENTRE_COLOUR = "#ff2b2b";            /* solid red centre marker on both canvases */
  var WF_LUT = null;                        /* 256-entry colour table from the server scheme */

  var S = {
    ws: null, connected: false, ready: false,
    radios: [], pick: -1,
    freq: 27065000, mode: "AM", step: 1000, tuneAt: null, zoom: 1, lastFft: null,    visCenter: null, dragLive: false,
    drawC: 0,                                 /* centre the DISPLAYED frame was captured at - updated only on new FFT, never by the receiver echo. Decouples the draw from S.center so a tuner confirmation cannot flash the picture back. */
    panHz: 0,                                 /* view-pan offset (Hz) added to frameHz(): slides the visible window across the buffered frame while zoomed in. Driven by dragging the TOP RULER. Clamped to the buffered pan room in clampPan(). */
    wfMin: -120, wfMax: -30, wfUser: false, centerKnown: 0,
    rateOf: { 2: 12000, 4: 48000, 6: 48000 }, estByType: {}, rulerLabels: [], rds: null,
    proto: "owrx", kiwi: null, kiwiTs: null, kiwiTimer: null, audioUnlocked: false,
    center: 0, bw: 0, fftSize: 0,
    smeterDb: DB_S0, smeterOffset: 0, modeBp: null,
    smAgc: "med", smDisp: null,      /* S-meter ballistics speed + smoothed level */
    audioCtx: null, nextPlay: 0, playing: false,
    audioComp: "adpcm", fftComp: "adpcm",
    rate: 12000,
    spec: null, sctx: null,
    water: null, wctx: null,
    hist: null, hctx: null, hRow: 0,
    keys: "", keyOpen: false
  };

  /* ---------------------------------------------------------- formatting */
  function pad3(hz) { return (hz / 1e6).toFixed(3).padStart(7, "0"); }
  function put(x) { return x.toFixed(1); }

  function fmtShort(hz) {
    if (hz >= 1e6) return (hz / 1e6).toFixed(4) + " MHz";
    return Math.round(hz / 1e3) + " kHz";
  }

  function bandName(hz) {
    var best = "", d = Infinity;
    BANDS.forEach(function (b) { var x = Math.abs(hz - b[1]); if (x < d) { d = x; best = b[0]; } });
    if (d < 1500000) return best;
    if (hz >= 87500000 && hz <= 108000000) return "FM broadcast";
    if (hz >= 530000 && hz <= 1710000) return "MW broadcast";
    if (hz >= 2300000 && hz <= 26100000) return "shortwave";
    if (hz >= 47000000 && hz <= 70000000) return "TV / 6m";
    return "";
  }

  function dbToS(db) { return Math.max(0, Math.min(15, (db - DB_S0) / DB_PER_S)); }

  function sLabel(s) {
    if (s < 9) return "S" + Math.round(s);
    var over = Math.round((s - 9) * DB_PER_S);
    return over > 0 ? "S9+" + over : "S9";
  }

  /* The reading beside the meter must use the SAME scale as the bar, which runs
     from -127 dBm (S0) to -13 dBm (S9+60 = full scale). dbToS() is clamped to the
     needle's 15 S-units, so feeding it to the text stopped the count at S9+36 -
     the bar kept climbing while the number froze. */
  function sLabelAt(dbm) {
    var s = (Number(dbm) - DB_S0) / DB_PER_S;
    if (!isFinite(s) || s < 0) s = 0;
    if (s < 9) return "S" + Math.round(s);
    var over = Math.round((s - 9) * DB_PER_S);
    return over > 0 ? "S9+" + over : "S9";
  }

  function status(msg, cls) {
    var t = el("sdrStatus");
    if (!t) return;
    t.textContent = msg || "";
    t.className = "sdr-status" + (cls ? " " + cls : "");
  }
  /* route to the on-screen connection log (see index.html 📋 Log / Logs view) */
  function logW(lvl, msg, src) { try { window.wrLog && window.wrLog(lvl, msg, src || "sdr"); } catch (e) {} }

  /* ------------------------------------------------------------- receivers */
  function sdrKeyFor(url, name) {
    /* The owner's receiver only accepts a tune (or a band change) when the request
       carries its magic key. The old test matched one LAN address and one public IP,
       so the day the address changed the receiver quietly ignored every tune - the
       dial moved, the radio did not, and the display ended up stale.
       A receiver with no key configured ignores a stray key, so sending it is safe. */
    return "memagic";
  }

  /* This page speaks ONE protocol: the OpenWebRX websocket. The bundled list is
     mostly KiwiSDR (1208 of 1820) and WebSDR/UberSDR, which can never answer that
     handshake - offering them here just produced "connecting... disconnected".
     Keep OpenWebRX entries (plus anything with no type at all, so a future list
     that drops the field still works); the others open from the map instead. */
  function isOpenWebrx(r) {
    var s = String((r && (r.src || r.s)) || "").toLowerCase();
    if (!s) return true;                       /* unknown -> give it a chance */
    return s.indexOf("openwebrx") >= 0;
  }
  function isOfflineRec(r) {
    var o = r && r.offline;
    return o === 1 || o === "1" || o === true || o === "true";
  }
  function goodList() {
    try {
      var a = JSON.parse(localStorage.getItem("sdr_good") || "[]");
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function markGood(url) {
    if (!url) return;
    var l = goodList().filter(function (u) { return u !== url; });
    l.unshift(url);
    try { localStorage.setItem("sdr_good", JSON.stringify(l.slice(0, 60))); } catch (e) {}
  }
  /* ======================================================= KiwiSDR protocol
     A SECOND protocol behind the same UI (1208 of the bundled 1820 receivers).
     Verified live against a real KiwiSDR:
       - two sockets, both with the same 62-bit session id:
             /ws/kiwi/<ts>/SND   audio (and spectrum), /ws/kiwi/<ts>/W/F  waterfall
       - "SET auth t=kiwi p=#" is sent TWICE; the second one is what makes the
         receiver send cfg_loaded
       - "SET AR OK in=12000 out=48000" must be a REPLY to the receiver's
         "audio_init=... audio_rate=..." message. Sent sooner the socket is closed
         with 1005 and nothing ever streams - that single ordering rule is the
         whole reason this protocol looked impossible at first.
       - SND frame: "SND" + flags + 4-byte seq + 2-byte S-meter, samples from
         byte 10 (mono) / 20 (stereo), 16-bit, endianness from flags bit0
       - any non-"SND" frame on that socket is the spectrum (values from byte 5)
       - W/F frame: 1040 bytes = 16-byte header + 1024 waterfall values, one line
         per frame; the newest line doubles as the spectrum
     Frequency is kHz (not Hz) and mode names differ slightly (FM, not WFM). */
  var KIWI_MODES = {
    am:   { mod: "am",   lo: -4000, hi: 4000 },
    sam:  { mod: "sam",  lo: -4000, hi: 4000 },
    lsb:  { mod: "lsb",  lo: -2700, hi: -300 },
    usb:  { mod: "usb",  lo: 300,   hi: 2700 },
    cw:   { mod: "cw",   lo: 400,   hi: 800  },
    cwn:  { mod: "cwn",  lo: 400,   hi: 800  },
    nfm:  { mod: "nfm",  lo: -5000, hi: 5000 },
    fm:   { mod: "fm",   lo: -5000, hi: 5000 },
    wfm:  { mod: "fm",   lo: -8000, hi: 8000 },
    dig:  { mod: "usb",  lo: 300,   hi: 2700 }
  };
  var KIWI_LIST = ["AM", "SAM", "LSB", "USB", "CW", "NFM", "FM"];
  function kiwiHost(url) {
    var h = String(url || "").replace(/^wss?:\/\//i, "").replace(/^https?:\/\//i, "");
    h = h.replace(/[#?].*$/, "").replace(/\/+$/, "");
    if (h.indexOf("/") > 0) h = h.substring(0, h.indexOf("/"));
    if (!/:\d+$/.test(h)) h += ":8073";
    return h;
  }
  function kiwiConnect(hz) {
    if (S.kiwi) kiwiDisconnect();
    var r = S.radios[S.pick];
    var host = kiwiHost(r && r.url);
    S.proto = "kiwi";
    S.userClosed = false;
    logW("info", "Connecting to KiwiSDR " + (r && (r.name || r.url) || host) + "…");
    S.kiwiTs = String(Math.floor(Math.random() * 4.6e18));   /* fresh session id per connect */
    S.kiwi = { host: host, snd: null, wf: null, ready: false, dbMin: -100, dbMax: 0,
               smeterRaw: 0, frames: 0, wfLines: 0 };
    S.rateOf = { 2: 12000, 4: 12000, 6: 12000 };       /* kiwi audio is 12 kHz */
    S.kiwi.adpcm = { stepIndex: 0, predictor: 0 };
    S.audioComp = "none";                              /* SET compression=0 below */
    S.wfMin = -100; S.wfMax = 0; wfShowLevels();
    var base = (String(r.url).indexOf("https://") === 0 ? "wss://" : "ws://") + host + "/ws/kiwi/" + S.kiwiTs;
    /* ---- audio socket */
    var s = new WebSocket(base + "/SND");
    S.kiwi.snd = s;
    s.binaryType = "arraybuffer";
    var stage = 0;
    s.onopen = function () {
      S.connected = true; setConnBtn(true);
      try { drawFreq(); } catch (e) {}
      status("Connecting to KiwiSDR " + (r.name || host) + " …");
      logW("info", "KiwiSDR socket opened — handshaking with " + (r.name || host) + "…");
      kiwiSay("SET auth t=kiwi p=#");
    };
    s.onmessage = function (ev) {
      wsBytes(ev, function (u8) {
      if (typeof ev.data === "string" || !u8) return;
      sdrStatsHit(u8.byteLength);                /* count Kiwi audio/FFT bytes too */
      var tag = String.fromCharCode(u8[0], u8[1], u8[2]);
      if (tag === "MSG") {
        var txt = "";
        for (var i = 4; i < u8.length; i++) txt += String.fromCharCode(u8[i]);
        if (stage === 0) {                       /* first burst -> send auth again */
          stage = 1; kiwiSay("SET auth t=kiwi p=#");
        } else if (stage === 1 && /(^| )cfg_loaded/.test(txt)) {
          stage = 2; kiwiSay("SET AR OK in=12000 out=48000");   /* the gate */
        } else if (stage === 2 && /audio_init/.test(txt)) {
          stage = 3;
          kiwiSay("SERVER DE CLIENT openwebrx.js SND");
          kiwiSay("SET dbug_v=0,0,0,0,0");
          kiwiSay("SET browser=WorldRadio");
          /* ready FIRST: kiwiTune() refuses to send until it is set, and a KiwiSDR
             does not stream audio until it has been told a mode and frequency */
          S.kiwi.ready = true;
          kiwiTune(true);
          kiwiSay("SET agc=1 hang=0 thresh=-100 slope=6 decay=1000 manGain=50");
          kiwiSay("SET compression=0");
          kiwiSay("SET ident_user=");
          kiwiSay("SET require_id=0");
          status("Connected \u00b7 " + (r.name || host) + " (KiwiSDR)", "ok");
          logW("ok", "Connected to KiwiSDR " + (r.name || host) + ".");
          setModes(KIWI_LIST);
          markGood(r.url);
          startAudio();
          kiwiStart();
          startDataWatchdog(r);
        }
        var ad = txt.match(/audio_adpcm_state=(-?\d+),(-?\d+)/);
        if (ad) { kiwiAdpcmReset(); S.kiwi.adpcm.stepIndex = Math.max(0, Math.min(88, +ad[1])); S.kiwi.adpcm.predictor = +ad[2]; }
        var cf = txt.match(/center_freq=(\d+)/), bw = txt.match(/bandwidth=(\d+)/);
        /* The receiver answering mid-drag used to set visCenter back to ITS centre, so the
       display jumped backwards and then forwards again on the next move - the owner saw
       it as a spring. Accept the receiver's centre only when the user is not actively
       tuning (and has not been for a moment); until then the DIAL owns the display. */
    if (cf) { S.center = +cf[1]; if (userTuneQuiet()) S.visCenter = S.center; }
        if (bw) S.bw = +bw[1];
        if (cf || bw) { drawScale(); redrawLast(); }
        return;
      }
      if (tag === "SND") { kiwiSnd(u8); return; }
      kiwiSpectrum(u8, 5);                       /* any other frame = spectrum */
      });
    };
    s.onclose = function (ev) { kiwiClosed(ev, r); };
    s.onerror = function () { S.lastError = "Cannot reach " + (r.name || host) + " (KiwiSDR)."; };
    /* ---- waterfall socket */
    var w = new WebSocket(base + "/W/F");
    S.kiwi.wf = w;
    w.binaryType = "arraybuffer";
    w.onopen = function () {
      kiwiWSay("SET auth t=kiwi p=#");
      kiwiWSay("SERVER DE CLIENT openwebrx.js W/F");
      kiwiWSay("SET send_dB=1"); kiwiWSay("SET zoom=0 start=0");
      kiwiWSay("SET maxdb=0 mindb=-100"); kiwiWSay("SET interp=13");
      kiwiWSay("SET window_func=2"); kiwiWSay("SET wf_speed=4");
    };
    w.onmessage = function (ev) {
      wsBytes(ev, function (u8) {
      if (!u8) return;
      sdrStatsHit(u8.byteLength);                  /* count Kiwi waterfall bytes too */
      if (String.fromCharCode(u8[0], u8[1], u8[2]) !== "W/F") return;
      S.kiwi.wfLines++;
      kiwiSpectrum(u8, 16);                      /* 16-byte header, then 1024 values */
      });
    };
    S.kiwiTimer = setInterval(function () { try { kiwiSay("SET keepalive"); kiwiWSay("SET keepalive"); } catch (e) {} }, 5000);
  }
  function kiwiSay(line) { try { if (S.kiwi && S.kiwi.snd && S.kiwi.snd.readyState === 1) S.kiwi.snd.send(line); } catch (e) {} }
  function kiwiWSay(line) { try { if (S.kiwi && S.kiwi.wf && S.kiwi.wf.readyState === 1) S.kiwi.wf.send(line); } catch (e) {} }
  function kiwiStart() { try { startAudio(); } catch (e) {} }
  function kiwiDisconnect() {
    if (S.kiwiTimer) { clearInterval(S.kiwiTimer); S.kiwiTimer = null; }
    if (S.kiwi) {
      try { if (S.kiwi.snd) S.kiwi.snd.close(); } catch (e) {}
      try { if (S.kiwi.wf) S.kiwi.wf.close(); } catch (e) {}
      S.kiwi = null;
    }
  }
  function kiwiClosed(ev, r) {
    var wasUp = S.connected, byUser = S.userClosed;
    if (S.lastError) { status(S.lastError, "bad"); logW("err", S.lastError); S.lastError = ""; }
    else if (!S.gotData) {
      status((r && (r.name || r.url) || "That KiwiSDR") + " refused the connection — it may be full or offline.", "bad");
      logW("err", ((r && (r.name || r.url)) || "That KiwiSDR") + " refused connection — full/offline?");
    } else { status("Disconnected.", ""); logW("warn", "KiwiSDR socket closed."); }
    S.connected = false; setConnBtn(false);
    updateStatus();
    /* auto-reconnect the Kiwi path too (it had none before) */
    if (wasUp && S.gotData && !byUser && S.radios && S.radios[S.pick]) {
      if (S._reTries === undefined) S._reTries = 0; else S._reTries++;
      var d2 = Math.min(300 * S._reTries, 4000);
      S._reTimer && clearTimeout(S._reTimer);
      S._reTimer = setTimeout(function () {
        if (S._reTries > 20) { status("Gave up reconnecting.", "bad"); logW("err", "Gave up reconnecting to KiwiSDR."); return; }
        logW("info", "Auto-reconnecting (KiwiSDR, " + S._reTries + ")…");
        kiwiConnect();
      }, d2);
    } else { S._reTries = 0; }
  }
  /* KiwiSDR sends IMA ADPCM. Its decoder (ImaAdpcmDecode) uses the TEXTBOOK order -
     take the step for the CURRENT index, apply the nibble, THEN advance the index -
     while the OpenWebRX codec in this same file advances first and uses the leftover
     step. They are genuinely different, so this file keeps both. Flag bits are the
     receiver's own: 0x08 stereo, 0x10 compressed, 0x40 squelch, 0x80 little-endian. */
  function kiwiAdpcmReset() { if (S.kiwi) S.kiwi.adpcm = { stepIndex: 0, predictor: 0 }; }
  function kiwiAdpcmNibble(n, st) {
    var step = IMA_STEP[st.stepIndex];
    var diff = step >> 3;
    if (n & 1) diff += step >> 2;
    if (n & 2) diff += step >> 1;
    if (n & 4) diff += step;
    if (n & 8) diff = -diff;
    st.predictor += diff;
    if (st.predictor > 32767) st.predictor = 32767;
    else if (st.predictor < -32768) st.predictor = -32768;
    st.stepIndex += IMA_IDX[n];
    if (st.stepIndex < 0) st.stepIndex = 0;
    else if (st.stepIndex > 88) st.stepIndex = 88;
    return st.predictor;
  }
  function kiwiSnd(u8) {
    if (u8.length < 12) return;
    S.gotData = true;
    var flags = u8[3];
    S.kiwi.smeterRaw = (u8[8] << 8) | u8[9];
    S.smeterDb = S.kiwi.smeterRaw / 10 - 127;   /* Kiwi client: dBm_biased = raw/10, dBm = biased - 127 */
    drawSmeter();
    var stereo = !!(flags & 0x08);
    var compressed = !!(flags & 0x10);
    var squelched = !!(flags & 0x40);
      S.squelched = squelched;   /* the scanner reads this */
    var little = !!(flags & 0x80);
    var off = stereo ? 20 : 10;
    if (u8.length - off < 8) return;
    var pcm;
    if (compressed) {
      if (!S.kiwi.adpcm) kiwiAdpcmReset();
      var bytes = u8.length - off;
      pcm = new Int16Array(bytes * 2);
      var st = S.kiwi.adpcm;
      for (var b = 0; b < bytes; b++) {
        var by = u8[off + b];
        pcm[b * 2] = kiwiAdpcmNibble(by & 0x0F, st);
        pcm[b * 2 + 1] = kiwiAdpcmNibble((by >> 4) & 0x0F, st);
      }
    } else {
      var n = (u8.length - off) >> 1;
      pcm = new Int16Array(n);
      var dv = new DataView(u8.buffer, u8.byteOffset + off, n * 2);
      for (var i = 0; i < n; i++) pcm[i] = dv.getInt16(i * 2, little);
    }
    if (squelched) pcm.fill(1);
    S.kiwi.frames++;
    S.kiwi.samples = (S.kiwi.samples || 0) + pcm.length;
    S.kiwi.comp = compressed; S.kiwi.flags = flags;
    if (!S.kiwi.t0) S.kiwi.t0 = performance.now();
    for (var q = 0; q < pcm.length; q += 8) {          /* cheap level stats for diagnosis */
      var v = pcm[q] < 0 ? -pcm[q] : pcm[q];
      if (v > (S.kiwi.peak || 0)) S.kiwi.peak = v;
      S.kiwi.pow = (S.kiwi.pow || 0) + (pcm[q] * pcm[q]) / 64;
      S.kiwi.cnt = (S.kiwi.cnt || 0) + 1;
    }
    dbg.audio = (dbg.audio || 0) + 1;
    dbg.pickRate = "kiwi:12000";
    if (audioReady()) pushAudio(pcm, 12000);
  }
  function kiwiSpectrum(u8, off) {
    var n = u8.length - off;
    if (n < 16) return;
    var f = new Float32Array(n);
    var lo = S.kiwi ? S.kiwi.dbMin : -100, hi = S.kiwi ? S.kiwi.dbMax : 0;
    for (var i = 0; i < n; i++) f[i] = lo + (u8[off + i] / 255) * (hi - lo);
    S.lastFft = f;
    dbg.fft = (dbg.fft || 0) + 1;
    try { nfFollow(f); } catch (e) {}
    try { var _pk2 = fftPeakDb(); if (_pk2 !== null && S.smSrc !== "rx") { S.smeterFft = _pk2; S.smeterDb = _pk2; drawSmeter(); } } catch (e) {}
    queueFft(f);
  }
  function kiwiTune(force) {
    if (S.proto !== "kiwi" || !S.kiwi) return;
    if (!S.kiwi.ready && !force) return;
    var m = KIWI_MODES[S.mode] || KIWI_MODES.am;
    var f = (S.freq / 1000).toFixed(3);
    kiwiSay("SET mod=" + m.mod + " low_cut=" + m.lo + " high_cut=" + m.hi + " freq=" + f);
  }

  /* which protocol does this receiver speak? The bundled list says so (`src`). */
  function protoOf(r) {
    var s = String((r && (r.src || r.s)) || "").toLowerCase();
    if (s.indexOf("kiwi") >= 0) return "kiwi";
    if (s.indexOf("openwebrx") >= 0 || !s) return "owrx";
    return "other";
  }

  function buildPick() {
    var sel = el("sdrPick");
    if (!sel) return;
    var list = [], skipped = 0, total = 0;

    try {
      var pub = (typeof sdrItems !== "undefined" && Array.isArray(sdrItems)) ? sdrItems : [];
      total = pub.length;
      var good = goodList();
      pub.forEach(function (r) {
        if (!r || !r.url) return;
        var pr = protoOf(r);
        if ((pr !== "owrx" && pr !== "kiwi") || isOfflineRec(r)) { skipped++; return; }
        list.push({ name: r.name || r.url, loc: r.loc || r.cs || "", url: r.url,
                    alt: r.alt || "",          /* LAN/public alternate, if the list has one */
                    src: r.src || r.s || "", proto: pr, wasGood: good.indexOf(r.url) >= 0 });
      });
      /* receivers that have worked before float to the top - with 400 of them,
         finding a live one again matters more than the list's original order */
      list.sort(function (a, b) { return (b.wasGood ? 1 : 0) - (a.wasGood ? 1 : 0); });
    } catch (e) {}

    /* the owner's own receiver goes on top */
    try {
      if (typeof MY_SDR_NAME !== "undefined" && typeof MY_SDR_URL !== "undefined") {
        list = list.filter(function (r) { return r.url !== MY_SDR_URL; });
        list.unshift({ name: MY_SDR_NAME, loc: "my receiver", url: MY_SDR_URL,
                   alt: (typeof MY_SDR_URL_ALT !== "undefined" ? MY_SDR_URL_ALT : ""),
                   src: "openwebrx", proto: "owrx", mine: true });
      }
    } catch (e2) {}

    S.radios = list;
    sel.innerHTML = "";
    var ph = document.createElement("option");
    ph.value = "-1";
    ph.textContent = (skipped
      ? "— pick a receiver (" + list.length + " of " + total + " usable) —"
      : "— pick a receiver (" + list.length + ") —") +
      (S.kwCount ? "" : "");
    sel.appendChild(ph);

    list.forEach(function (r, i) {
      var o = document.createElement("option");
      o.value = String(i);
      o.textContent = (r.wasGood ? "\u2713 " : "") + (r.name || "Unknown") + (r.loc ? "  ·  " + r.loc : "");
      sel.appendChild(o);
    });

    var saved = null;
    try { saved = localStorage.getItem("sdr_pick"); } catch (e3) {}
    if (saved !== null && +saved >= 0 && +saved < list.length) {
      sel.value = saved;
      S.pick = +saved;
    } else if (list.length > 0) {
      /* auto-select the first receiver (the owner's own) if nothing saved */
      sel.value = "0";
      S.pick = 0;
      try { localStorage.setItem("sdr_pick", "0"); } catch (e4) {}
    }
  }

  /* ---- quick access buttons (below the S-meter) ----------------------------
     Six slots for the frequencies he actually uses. Tap = tune (+ its mode).
     Pencil = edit: tap a slot and it stores whatever he is listening to now.
     Long-press a slot = clear it. Kept in localStorage so it survives updates. */
  var QK_MAX = 12, qkEdit = false;
  function qkLoad() { try { var a = JSON.parse(localStorage.getItem("sdr_quick") || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function qkSave(a) { try { localStorage.setItem("sdr_quick", JSON.stringify(a.slice(0, QK_MAX))); } catch (e) {} }
  function qkFmt(hz) { return (hz / 1e6).toFixed(3); }
  function qkModeShort(m) {
    m = String(m || "").toLowerCase();
    return m === "nfm" ? "FM" : (m === "wfm" || m === "fm") ? "WFM" : m.toUpperCase();
  }
  /* ---- device status in the SDR header: network-signal bars + battery ----
     Battery: web Battery API (live events) first; the Android bridge
     (Bridge.battery) as fallback; otherwise shown as full/plugged (PC).
     Signal: navigator.connection (effectiveType/downlink) mapped to 0-6
     bars; the Android bridge (Bridge.netSignal: WiFi RSSI / cell type)
     as fallback.  This is the DEVICE's internet signal, not the radio. */
  function sdrSigSet(n, label) {
    n = Math.max(0, Math.min(6, n | 0));
    var w = el("sdrSig");
    if (!w) return;
    var bars = w.children;
    for (var i = 0; i < bars.length; i++) bars[i].classList.toggle("on", i < n);
    if (label) w.title = label;
    var sigs = document.querySelectorAll(".devsig");
    for (var k = 0; k < sigs.length; k++) {
      var bb = sigs[k].children;
      for (var m = 0; m < bb.length; m++) bb[m].classList.toggle("on", m < n);
      if (label) sigs[k].title = label;
    }
  }
  function sdrBattSet(level, charging) {
    level = (typeof level === "number" && isFinite(level)) ? level : 1;
    var pct = Math.max(0, Math.min(100, Math.round(level * 100)));
    var f = el("sdrBattFill"), t = el("sdrBattPct"), w = el("sdrBatt");
    if (f) {
      f.style.width = pct + "%";
      f.style.background = pct < 20 ? "#ff4d4d" : (pct <= 50 ? "#ffb020" : "#28e07a");
    }
    if (t) t.textContent = pct + "%" + (charging ? " \u26a1" : "");
    if (w) w.title = "battery " + pct + "%" + (charging ? " (charging)" : "");
    var fills = document.querySelectorAll(".devfill");
    for (var i = 0; i < fills.length; i++) {
      fills[i].style.width = pct + "%";
      fills[i].style.background = pct < 20 ? "#ff4d4d" : (pct <= 50 ? "#ffb020" : "#28e07a");
    }
    var pcts = document.querySelectorAll(".devpct");
    for (var j = 0; j < pcts.length; j++) pcts[j].textContent = pct + "%" + (charging ? " \u26a1" : "");
  }
  function sdrNetBars(c) {
    if (!navigator.onLine) return 0;
    var t = c.effectiveType || "", dl = c.downlink || 0;
    if (t === "slow-2g") return 1;
    if (t === "2g") return 2;
    if (t === "3g") return dl >= 1 ? 4 : 3;
    if (dl >= 20) return 6;
    if (dl >= 8) return 5;
    if (dl >= 3) return 4;
    if (dl >= 1) return 3;
    return 2;
  }
  function sdrDevStatusInit() {
    if (!el("sdrDevStatus")) return;
    if (window.__sdrDevInitDone) return;
    window.__sdrDevInitDone = true;
    var battMode = "none";
    function battFromBridge() {
      try {
        if (window.Bridge && typeof window.Bridge.battery === "function") {
          var d = JSON.parse(window.Bridge.battery());
          if (d && typeof d.level === "number") { sdrBattSet(d.level / 100, !!d.charging); battMode = "bridge"; return true; }
        }
      } catch (e) {}
      return false;
    }
    function battApi() {
      if (!navigator.getBattery) return false;
      var settled = false;
      try {
        navigator.getBattery().then(function (b) {
          if (settled) return; settled = true; battMode = "api";
          sdrBattSet(b.level, b.charging);
          if (b.addEventListener) {
            b.addEventListener("levelchange", function () { sdrBattSet(b.level, b.charging); });
            b.addEventListener("chargingchange", function () { sdrBattSet(b.level, b.charging); });
          }
        }).catch(function () {
          if (!settled) { settled = true; if (!battFromBridge()) { battMode = "full"; sdrBattSet(1, true); } }
        });
      } catch (e) { return false; }
      setTimeout(function () {
        if (!settled) { settled = true; if (!battFromBridge()) { battMode = "full"; sdrBattSet(1, true); } }
      }, 2000);
      return true;
    }
    /* Native bridge first: on Android WebView the browser battery API can
       hang or report stub values, while Bridge.battery() reads the real
       BatteryManager. On PC (no bridge battery) the browser API is used. */
    if (!battFromBridge()) battApi();
    setInterval(function () { if (battMode === "bridge" || battMode === "none") battFromBridge(); }, 30000);
    var netMode = "none";
    function netFromBridge() {
      try {
        if (window.Bridge && typeof window.Bridge.netSignal === "function") {
          var d = JSON.parse(window.Bridge.netSignal());
          if (d && typeof d.bars === "number") { sdrSigSet(d.bars, "network " + (d.type || "") + " " + d.bars + "/6"); netMode = "bridge"; return true; }
        }
      } catch (e) {}
      return false;
    }
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    function netUpd() {
      if (netFromBridge()) return;
      if (conn) {
        var dl = conn.downlink || 0;
        sdrSigSet(sdrNetBars(conn), "network " + (conn.effectiveType || "?") + (dl ? " ~" + dl + " Mb/s" : ""));
        netMode = "api";
      } else {
        sdrSigSet(navigator.onLine ? 4 : 0, navigator.onLine ? "network connected" : "offline");
        netMode = "assume";
      }
    }
    netUpd();
    if (conn && conn.addEventListener) conn.addEventListener("change", netUpd);
    window.addEventListener("online", netUpd);
    window.addEventListener("offline", function () { sdrSigSet(0, "offline"); });
    setInterval(netUpd, 15000);
  }
    /* battery/signal clusters must start at app launch too (Home/Weather/
     Airport headers), not only when the SDR page wires up */
  function devStart() { try { sdrDevStatusInit(); } catch (e) {} }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", devStart);
  else devStart();
  setTimeout(devStart, 300);
  setTimeout(devStart, 1500);
  function qkBuild() {
    var host = el("sdrQuick");
    if (!host) return;
    var a = qkLoad();
    host.innerHTML = "";
    for (var i = 0; i < QK_MAX; i++) (function (i) {
      var e2 = a[i] || null;
      var b = document.createElement("button");
      b.className = "qk" + (e2 ? "" : " empty");
      b.textContent = e2 ? qkFmt(e2.hz) + (e2.mode ? " " + qkModeShort(e2.mode) : "") : "+";
      b.title = qkEdit
        ? (e2 ? "tap: store the frequency you are on now here" : "tap: store the current frequency here")
        : (e2 ? "tune to " + qkFmt(e2.hz) + " MHz" + (e2.mode ? " " + qkModeShort(e2.mode) : "") + "  (long-press clears)" : "empty - tap \u270e edit, then tap here");
      b.onclick = function (ev) {
        try { ev.stopPropagation(); } catch (e) {}
        if (qkEdit) {
          var cur = qkLoad();
          cur[i] = { hz: S.freq, mode: S.mode };
          qkSave(cur);
          qkBuild();
          try { status("Quick " + (i + 1) + " = " + qkFmt(S.freq) + " " + qkModeShort(S.mode)); } catch (e) {}
          return;
        }
        if (!e2) { qkEdit = true; qkBuild(); return; }
        try { if (e2.mode) setMode(e2.mode, true); } catch (e) {}
        S.visCenter = e2.hz;
        S.userTuneAt = Date.now();
        setFreq(e2.hz, true);
        scheduleDisplay();
        qkMark();
      };
      var hold = null;
      b.addEventListener("pointerdown", function () {
        hold = setTimeout(function () {
          var cur = qkLoad();
          if (cur[i]) { cur[i] = null; qkSave(cur); qkBuild(); try { status("Quick " + (i + 1) + " cleared"); } catch (e) {} }
        }, 700);
      });
      ["pointerup", "pointerleave", "pointercancel"].forEach(function (k) {
        b.addEventListener(k, function () { if (hold) { clearTimeout(hold); hold = null; } });
      });
      host.appendChild(b);
    })(i);
    var eb = document.createElement("button");
    eb.className = "qkedit" + (qkEdit ? " on" : "");
    eb.textContent = qkEdit ? "\u2713 done" : "\u270e edit";
    eb.title = "program the quick buttons: tap \u270e, then tap a slot to store the frequency you are on";
    eb.onclick = function (ev) { try { ev.stopPropagation(); } catch (e) {} qkEdit = !qkEdit; qkBuild(); };
    host.appendChild(eb);
    qkMark();
  }
  function qkMark() {
    var host = el("sdrQuick");
    if (!host) return;
    var a = qkLoad(), b = host.querySelectorAll(".qk");
    for (var i = 0; i < b.length; i++) {
      var e2 = a[i];
      try { b[i].classList.toggle("on", !!(e2 && Math.abs((e2.hz || 0) - S.freq) < 50)); } catch (e) {}
    }
  }

  /* ---- per-receiver S-meter calibration -----------------------------------
     The offset that turns a receiver's dBFS into dBm belongs to THAT box: his own
     Pi is calibrated by hand, someone else's receiver in another country is not -
     a different SDR, a different gain, several dB away. So the manual offset is
     stored PER RECEIVER (host:port). A receiver with no stored offset goes back to
     the automatic mode, which zeroes the meter on that receiver's own noise floor.
     Returning to his own receiver restores his hand setting. */
  function calRxKey() {
    var r = (S.radios && S.radios[S.pick]) || null;
    var u = r && (r.url || r.host);
    if (!u) return "";
    var m = String(u).match(/^[a-z]+:\/\/([^\/:]+)(?::(\d+))?/i);
    if (m) return m[1].toLowerCase() + ":" + (m[2] || "80");
    return String(u).replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
  }
  var _calCache = null;
  function calLoad() {
    if (_calCache) return _calCache;
    try { _calCache = JSON.parse(localStorage.getItem("sdr_cal_rx") || "{}") || {}; } catch (e) { _calCache = {}; }
    return _calCache;
  }
  function calGet(k) { var o = calLoad(); return (k && o[k]) ? o[k] : null; }
  function calPut(k, off) {
    if (!k || !isFinite(off)) return;
    var o = calLoad();
    o[k] = { off: Math.round(off * 10) / 10, t: Date.now() };
    try { localStorage.setItem("sdr_cal_rx", JSON.stringify(o)); } catch (e) {}
  }
  function calForget(k) {
    var o = calLoad();
    if (o[k]) { delete o[k]; try { localStorage.setItem("sdr_cal_rx", JSON.stringify(o)); } catch (e) {} }
  }
  /* called when a receiver is chosen: restore its own calibration, or fall back to
     the automatic noise-floor zero for that receiver */
  /* Ask an OpenWebRX receiver for ITS OWN published S-meter calibration
   (rig_skin offsets in its init.js). No manual cal -> use the radio's. */
function rxFetchText(url, cb) {
  var done = false;
  function fin(t) { if (!done) { done = true; cb(t || ""); } }
  try {
    if (window.Bridge && Bridge.fetchUrlH) {
      var cbn = "__rxcal_" + Math.floor(Math.random() * 1e9);
      window[cbn] = fin;
      Bridge.fetchUrlH(url, "", "", cbn);
      setTimeout(function () { fin(""); }, 8000);
      return;
    }
  } catch (e) {}
  try {
    var isPc = (window.chrome && window.chrome.webview) || location.port === "8770" || location.port === "8771";
    if (isPc) {
      fetch("http://127.0.0.1:8771/api/proxy?u=" + encodeURIComponent(url), { cache: "no-store" })
        .then(function (r) { return r.ok ? r.text() : ""; }).then(fin).catch(function () { fin(""); });
      setTimeout(function () { fin(""); }, 8000);
      return;
    }
  } catch (e) {}
  fetch(url, { cache: "no-store" }).then(function (r) { return r.ok ? r.text() : ""; }).then(fin).catch(function () { fin(""); });
  setTimeout(function () { fin(""); }, 8000);
}
function rxFetchCal(r) {
  if (!r) return;
  var u = r.url || r.host || "";
  if (!u) return;
  var m2 = String(u).split("#")[0].match(/^(https?:\/\/[^\/]+)/i);
  if (!m2) return;
  rxFetchText(m2[1] + "/static/plugins/receiver/init.js", function (txt) {
    if (!txt) return;
    var hf = txt.match(/offset_hf\s*:\s*(-?[\d.]+)/);
    var vhf = txt.match(/offset_vhf\s*:\s*(-?[\d.]+)/);
    if (!hf && !vhf) return;
    var cal = {};
    if (hf) cal.hf = parseFloat(hf[1]);
    if (vhf) cal.vhf = parseFloat(vhf[1]);
    S.smRxCal = cal;
    try { drawSmeter(); calShow(); } catch (e) {}
  });
}
function calApplyForRx() {
    var k = calRxKey();
    S.calKey = k;
    if (!k) return;
    var e = calGet(k);
    if (e && isFinite(e.off)) { S.smeterOffset = e.off; S.smCalManual = true; }
    else { S.smCalManual = false; S._nf = null; S.smeterFloor = null; }
    /* receiver-native meter + waterfall (see rxFetchCal) */
    var _r = (S.radios && S.radios[S.pick]) || null;
    S.smNative = false; S.smRxCal = null; S.wfFromRx = false;
    try { S.smNative = !!(_r && typeof protoOf === 'function' && protoOf(_r) === 'kiwi'); } catch (e) {}
    var _lk2 = wfLockGet(k);
    if (_lk2 && isFinite(_lk2.min) && isFinite(_lk2.max)) { S.wfMin = +_lk2.min; S.wfMax = +_lk2.max; S.wfUser = true; wfShowLevels(); } else { S.wfUser = false; }
    if (!S.smNative && !S.smCalManual) rxFetchCal(_r);
    S.smDisp = null;
    var o = el("sdrOffset");
    if (o && isFinite(S.smeterOffset)) o.value = String(Math.max(-120, Math.min(0, Math.round(S.smeterOffset))));
    try { drawSmeter(); } catch (e2) {}
    try { calShow(); } catch (e3) {}
  }
  function calRemember() {
    var k = S.calKey || calRxKey();
    calPut(k, S.smeterOffset);
    try { calShow(); } catch (e) {}
  }
  function calShow() {
    var r = el("sdrCalRead");
    if (!r) return;
    var cur = S.smeterOffset;
    var sp = (cur <= -73) ? "S" + Math.max(0, Math.round((cur + 127) / 6)) : "S9+" + Math.round(cur + 73);
    var mode = S.smCalManual ? "manual" : (S.smNative ? "kiwi native dBm" : (S.smRxCal ? "receiver cal" : "auto \u00b7 noise floor"));
    r.textContent = "S9 = " + cur.toFixed(0) + " dBm (" + sp + ")  \u00b7  " + mode;
    var sc = el("sdrCalRx");
    if (sc) sc.textContent = "cal for " + (S.calKey || "this receiver");
  }

  /* --------------------------------------------------------------- connect */
  function wsFor(url) {
    var base = String(url).replace(/[#?].*$/, "").replace(/\/+$/, "");
    var out = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    if (!/^wss?:/i.test(out)) out = "ws://" + out;
    return out + "/ws/";
  }

  /* ---- alternate address (LAN vs public) -----------------------------------
     The owner's own receiver answers on the LAN at home, but the router has no
     NAT hairpin so the PUBLIC address REFUSES from inside; away from home it is
     the other way round. Use whichever worked last time, and if the socket never
     opens, swap once and remember the winner. */
  const ALT_KEY = "sdr_alt_pref";
  function altPref() { try { return JSON.parse(localStorage.getItem(ALT_KEY) || "{}"); } catch (e) { return {}; } }
  function altSet(k, on) {
    if (!k) return;
    var o = altPref();
    if (on) o[k] = 1; else delete o[k];
    try { localStorage.setItem(ALT_KEY, JSON.stringify(o)); } catch (e) {}
  }
  function rxKeyOf(r) { return String((r && r.name) || ""); }

  function connect() {
    unlockAudio();                       /* the tap's activation is needed here, not later */
    var r = S.radios[S.pick];
    if (!r || !r.url) { status("Pick a receiver at the top first.", "bad"); return; }
    disconnect(true);
    /* A user-initiated disconnect leaves userClosed = true, and a connect that
       then FAILS would be mistaken for that manual close (its onclose returns
       early), so the alternate-address retry never ran. Reset it here. */
    S.userClosed = false;
    S.lastError = "";
    S._altTried = false;
    /* each receiver carries its own S-meter calibration (his own is manual,
       everyone else's falls back to auto zeroing on their noise floor) */
    try { calApplyForRx(); } catch (e0) {}

    /* start from the address that worked last time for this receiver */
    try {
      if (r.alt && !r._altNow && altPref()[rxKeyOf(r)]) {
        var _u = r.url; r.url = r.alt; r.alt = _u;
        r._altNow = true;
      }
    } catch (eAlt) {}

    if (protoOf(r) === "kiwi") { kiwiConnect(); return; }
    S.proto = "owrx";
    /* coming back from a KiwiSDR: its 12 kHz must not leak into the OpenWebRX hd
        stream, which really is 48 kHz (playing that at 12 kHz is the slow-motion bug) */
    S.rateOf = { 2: 12000, 4: 48000, 6: 48000 };
    S.audioComp = "adpcm";
    var url = wsFor(r.url);
    status("Connecting to " + (r.name || r.url) + " …");
    logW("info", "Connecting to " + (r.name || r.url) + "…");
    console.log("[SDR] Connecting to:", url); try { S.ws = new WebSocket(url); }
    catch (e) { status("That receiver's address looks wrong.", "bad"); return; }
    S.ws.binaryType = "arraybuffer";

    S.gotData = false;
    S.openedAt = performance.now();
    S.ws.onopen = function () { console.log("[SDR] Connected!");
      S.connected = true;
      try { drawFreq(); } catch (e) {}
      /* a remembered digimode never goes through setMode(), so start its feed here */
      try { spKick(); } catch (e) {}
      S.connectedLog = true;                   /* a later manual power-off should log */
      S.userClosed = false;                    /* this is not a manual disconnect path */
      S._reTries = 0;
      S._altTried = false;
      try { altSet(rxKeyOf(r), !!r._altNow); } catch (eAp) {}
      /* the handshake the receiver's own client sends - without it no stream */
      try { S.ws.send("SERVER DE CLIENT client=openwebrx.js type=receiver"); } catch (e) {}
      status("Connected · " + (r.name || ""), "ok");
      logW("ok", "Connected to " + (r.name || r.url) + ".");
      setConnBtn(true);
      startAudio();
      send({ type: "setfrequency", params: freqParams(S.freq) });
      send({ type: "dspcontrol", params: dspParams() });
      /* The demodulator does NOT run until the client sends this one. Without
         it the server streams FFT only - no audio, and no S-meter readings. */
      send({ type: "dspcontrol", action: "start" });
      /* re-apply the server-side DSP noise reduction when an OpenWebRX receiver
         connects (nr_enabled / nr_threshold ride on connectionproperties) */
      try { send({ type: "connectionproperties", params: { nr_enabled: !!S.nr, nr_threshold: (S.nrLevel === undefined ? -20 : S.nrLevel) } }); } catch (e) {}
      /* Keepalive: NATs / proxies / shared SDR hosts drop idle sockets with no
         warning. Send a tiny keepalive every ~20s so the receiver knows we are
         alive - this stops the "keeps disconnecting on other SDR radios" pattern. */
      if (S._kaTimer) clearInterval(S._kaTimer);
      S._kaTimer = setInterval(function () { send({ type: "keepalive" }); logW("info", "keepalive"); }, 20000);
      startDataWatchdog(r);
    };

    S.ws.onmessage = function (ev) {
      if (typeof ev.data === "string") { onJson(ev.data); return; }
      wsBytes(ev, function (u8) { if (u8) { sdrStatsHit(u8.byteLength); onBinary(u8); } });
    };

    S.ws.onclose = function () {
      var wasUp = S.connected, got = S.gotData;
      var byUser = S.userClosed;
      S.connected = false;
      S.connectedLog = false;
      setConnBtn(false);
      if (byUser) { logW("info", "Socket closed (by user/reset)."); return; }
      /* NEVER OPENED: try the receiver's OTHER address before calling it dead.
         A refused socket fires onerror first (which sets lastError), so this has
         to run ABOVE the lastError check or it never runs at all - which is
         exactly why the owner's own receiver looked "offline" at home.
         Home: the public IP refuses (no NAT hairpin). Away: the LAN IP does. */
      if (!got && r.alt && !S._altTried) {
        S._altTried = true;
        var _a = r.url; r.url = r.alt; r.alt = _a;
        r._altNow = !r._altNow;
        S.lastError = "";
        logW("info", "Trying " + (r.name || "receiver") + " at its other address…");
        status("Trying the other address for " + (r.name || "this receiver") + " …");
        setTimeout(function () { try { connect(); } catch (eR) {} }, 350);
        return;
      }
      if (S.lastError) { status(S.lastError, "bad"); logW("err", S.lastError); S.lastError = ""; return; }
      if (!got) {
        status((r.name || r.url) + " refused the connection — it may be full, offline, " +
               "or not an OpenWebRX receiver (KiwiSDR / WebSDR open from the Map view).", "bad");
        logW("err", (r.name || r.url) + " refused connection — full/offline/not OpenWebRX?");
      } else { status(wasUp ? "Disconnected." : "Disconnected.", ""); logW("warn", "Socket closed."); }
      /* Auto-reconnect: shared/public receivers (NAT, proxies, or their own idle
         timeout) drop the socket without warning. If we ever got data (so it truly
         is a working receiver) and this was NOT a deliberate user disconnect, bring
         it straight back with a short backoff instead of leaving the user staring
         at "Disconnected." indefinitely. */
      var userClosed = (S.userClosed === S.ws || S.userClosed);
      if (wasUp && got && !userClosed && S.radios && S.radios[S.pick]) {
        var rx = S.radios[S.pick];
        if (S._reTries === undefined) S._reTries = 0; else S._reTries++;
        var delay = Math.min(300 * S._reTries, 4000);
        S._reTimer && clearTimeout(S._reTimer);
        S._reTimer = setTimeout(function () { reconnectNow(rx); }, delay);
      } else { S._reTries = 0; }
    };

    S.ws.onerror = function (e) { console.log("[SDR] WebSocket error:", e);
      S.lastError = "Cannot reach " + (r.name || r.url) + " — it looks offline, or the network is blocking it.";
      logW("err", S.lastError);
    };
  }

  /* Reconnect in a way that respects whichever protocol we're on (Kiwi vs
     OpenWebRX), so both paths heal the same way. */
  function reconnectNow(r) {
    if (S._reTries === undefined) S._reTries = 0; else S._reTries++;
    if (S._reTries > 20) { status("Gave up reconnecting.", "bad"); logW("err", "Gave up reconnecting to " + (r && (r.name || r.url) || "receiver") + "."); return; }
    if (S.proto === "kiwi") { kiwiDisconnect(); logW("info", "Auto-reconnecting (KiwiSDR, " + S._reTries + ")…"); kiwiConnect(); }
    else { if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; } logW("info", "Auto-reconnecting (" + S._reTries + ")…"); connect(); }
  }
  /* Data-depth watchdog - catches SILENT drops (network stall, WebView hang,
     receiver stops streaming, NAT idle-kill) that NEVER fire onclose or onerror,
     which is exactly the "it disconnects but the log shows nothing" case. Check
     every 15s: if we think we're connected but no NEW audio/FFT bytes have
     arrived, log it in red and reconnect. Works for both Kiwi and OpenWebRX. */
  function startDataWatchdog(r) {
    if (S._wdTimer) clearInterval(S._wdTimer);
    S._wdLast = (dbg.fft || 0) + (dbg.audio || 0);
    S._wdQuiet = 0;
    S._wdTimer = setInterval(function () {
      var st = S.connected ? S.connected : false;
      if (!st || S.userClosed) return;
      var now = (dbg.fft || 0) + (dbg.audio || 0);
      if (now === S._wdLast) {
        S._wdQuiet = (S._wdQuiet || 0) + 1;
        if (S._wdQuiet >= 1) {                       /* ~21s of no new data */
          logW("err", "No data from " + (r && (r.name || r.url) || "radio") + " — reconnecting." + S._wdQuiet);
          status("No data from " + (r && (r.name || r.url) || "radio") + " — reconnecting…", "bad");
          S._wdQuiet = 0;
          if (S.proto === "kiwi") { kiwiDisconnect(); }
          else { if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; } }
          S.connected = false; setConnBtn(false);
          try { drawFreq(); } catch (e) {}
          S._reTries = 0;
          reconnectNow(r);
        }
      } else { S._wdLast = now; S._wdQuiet = 0; }
    }, 15000);
  }

  function disconnect(quiet) {
      kiwiDisconnect();
      S.userClosed = true;                       /* don't auto-reconnect after a manual disconnect */
      S._reTries = 0;
      if (S._reTimer) { clearTimeout(S._reTimer); S._reTimer = null; }
      if (S._kaTimer) { clearInterval(S._kaTimer); S._kaTimer = null; }
      if (S._wdTimer) { clearInterval(S._wdTimer); S._wdTimer = null; }
      if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; }
      S.connected = false;
      setConnBtn(false);
      try { drawFreq(); } catch (e) {}
      /* Keep last mode across power-off: don't reset to AM. The mode is
         persisted to localStorage by setMode() and restored on next connect(). */
      /* Only log "by user" on a GENUINE manual power-off while connected. connect()
         calls disconnect(true) as a state reset, which must NOT spam the log. */
      if (!quiet && S.connectedLog) logW("info", "Disconnected by user.");
      S.connectedLog = false;
      if (!quiet) status("Disconnected.", "");
    }

  function send(obj) {
    if (!S.ws || S.ws.readyState !== 1) return false;
    try { S.ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function freqParams(hz) {
    var p = { frequency: Math.round(hz) };
    var k = sdrKeyFor(S.radios[S.pick] && S.radios[S.pick].url, S.radios[S.pick] && S.radios[S.pick].name);
    if (k) p.key = k;
    return p;
  }

  /* ================================================================== ADPCM
     The receiver reports audio_compression AND fft_compression = "adpcm" - both
     streams are IMA-ADPCM. Handing those compressed bytes to an Int16Array is
     what made the audio chop and the waterfall pure noise. This is the same
     codec the receiver's own client uses. */
  var IMA_IDX  = [-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8];
  var IMA_STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,
    60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,
    449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,
    2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,
    9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];

  function Adpcm() { this.reset(); }
  Adpcm.prototype.reset = function () {
    this.stepIndex = 0; this.predictor = 0; this.step = 0;
    this.synchronized = 0; this.syncCounter = 0; this.phase = 0;
    this.syncBuffer = new Uint8Array(8); this.syncBufferIndex = 0;
  };
  Adpcm.prototype.nibble = function (n) {
    /* Decode order matters and this matches the receiver's own codec
       (ImaAdpcmCodec.decodeNibble) sample-for-sample: advance the index, use the
       step left over from the previous sample, then refresh the step. Do not
       "fix" this into the textbook order - measured against OpenWebRX's own
       decoder on the same stream it is 161,680/161,680 identical as written. */
    this.stepIndex += IMA_IDX[n];
    if (this.stepIndex < 0) this.stepIndex = 0; else if (this.stepIndex > 88) this.stepIndex = 88;
    var diff = this.step >> 3;
    if (n & 1) diff += this.step >> 2;
    if (n & 2) diff += this.step >> 1;
    if (n & 4) diff += this.step;
    if (n & 8) diff = -diff;
    this.predictor += diff;
    if (this.predictor < -32768) this.predictor = -32768;
    else if (this.predictor > 32767) this.predictor = 32767;
    this.step = IMA_STEP[this.stepIndex];
    return this.predictor;
  };
  Adpcm.prototype.decode = function (b) {           /* FFT: reset per frame */
    var out = new Int16Array(b.length * 2), i;
    for (i = 0; i < b.length; i++) {
      out[i * 2] = this.nibble(b[i] & 0x0F);
      out[i * 2 + 1] = this.nibble((b[i] >> 4) & 0x0F);
    }
    return out;
  };
  /* ---- stereo (websocket type 6, "hd stereo"). Ported from the receiver's own
     ImaAdpcmCodec.decodeStereoWithSync: after the sync word come EIGHT bytes of
     runtime data (stepIndex+predictor for each of the two channels), then each
     byte carries two nibbles for channel 1 followed by two bytes for channel 2.
     The mono nibble() above is verified sample-for-sample against the receiver,
     so it is left untouched and this uses its own state machine. */
  Adpcm.prototype.resetStereo = function () {
    this.st1 = { stepIndex: 0, predictor: 0, step: 0 };
    this.st2 = { stepIndex: 0, predictor: 0, step: 0 };
    this.sphase = 0; this.ssync = 0; this.ssyncCount = 0;
    this.ssyncBuf = new Uint8Array(8); this.ssyncIdx = 0;
  };
  Adpcm.prototype.nibbleSt = function (n, st) {
    st.stepIndex += IMA_IDX[n];
    if (st.stepIndex < 0) st.stepIndex = 0; else if (st.stepIndex > 88) st.stepIndex = 88;
    var diff = st.step >> 3;
    if (n & 1) diff += st.step >> 2;
    if (n & 2) diff += st.step >> 1;
    if (n & 4) diff += st.step;
    if (n & 8) diff = -diff;
    st.predictor += diff;
    if (st.predictor < -32768) st.predictor = -32768;
    else if (st.predictor > 32767) st.predictor = 32767;
    st.step = IMA_STEP[st.stepIndex];
    return st.predictor;
  };
  Adpcm.prototype.decodeStereo = function (b) {
    if (!this.st1) this.resetStereo();
    var o0 = new Int16Array(b.length * 2), o1 = new Int16Array(b.length * 2), oi = 0, i;
    for (i = 0; i < b.length; i++) {
      if (this.sphase === 0) {
        if (b[i] !== ("SYNC".charCodeAt(this.ssync++))) this.ssync = 0;
        if (this.ssync === 4) { this.ssyncIdx = 0; this.sphase = 1; }
      } else if (this.sphase === 1) {
        this.ssyncBuf[this.ssyncIdx++] = b[i];
        if (this.ssyncIdx === 8) {
          var sd = new Int16Array(this.ssyncBuf.buffer, 0, 4);
          this.st1.stepIndex = sd[0]; this.st1.predictor = sd[1];
          this.st2.stepIndex = sd[2]; this.st2.predictor = sd[3];
          this.ssyncCount = 1000; this.sphase = 2;
        }
      } else {
        o0[oi] = this.nibbleSt(b[i] & 0x0F, this.st1);
        o0[oi + 1] = this.nibbleSt((b[i] >> 4) & 0x0F, this.st1);
        i += 1;
        o1[oi] = this.nibbleSt(b[i] & 0x0F, this.st2);
        o1[oi + 1] = this.nibbleSt((b[i] >> 4) & 0x0F, this.st2);
        oi += 2;
        if (this.ssyncCount-- === 0) { this.ssync = 0; this.sphase = 0; }
      }
    }
    return [o0.slice(0, oi), o1.slice(0, oi)];
  };

  Adpcm.prototype.decodeSync = function (b) {       /* audio: carries "SYNC" */
    var out = new Int16Array(b.length * 2), oi = 0, i;
    for (i = 0; i < b.length; i++) {
      if (this.phase === 0) {
        if (b[i] !== ("SYNC".charCodeAt(this.synchronized++))) this.synchronized = 0;
        if (this.synchronized === 4) { this.syncBufferIndex = 0; this.phase = 1; }
      } else if (this.phase === 1) {
        this.syncBuffer[this.syncBufferIndex++] = b[i];
        if (this.syncBufferIndex === 4) {
          var sd = new Int16Array(this.syncBuffer.buffer, 0, 2);
          this.stepIndex = sd[0]; this.predictor = sd[1];
          this.syncCounter = 1000; this.phase = 2;
        }
      } else {
        out[oi++] = this.nibble(b[i] & 0x0F);
        out[oi++] = this.nibble((b[i] >> 4) & 0x0F);
        if (this.syncCounter-- === 0) { this.synchronized = 0; this.phase = 0; }
      }
    }
    return oi ? out.subarray(0, oi) : out.subarray(0, 0);
  };

  var audioCodec = new Adpcm();
  var fftCodec = new Adpcm();
  var FFT_PAD = 10;                 /* same as COMPRESS_FFT_PAD_N in csdr.c */

  /* The stream rate is MEASURED, never assumed: this receiver sends 16 kHz, and
     playing 16 kHz data at 12 kHz is exactly why the audio dragged and chopped. */
  function snapRate(hz) {
    var C = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 36000, 44100, 48000];
    var best = 0, d = 1e9;
    C.forEach(function (c) { var x = Math.abs(c - hz); if (x < d) { d = x; best = c; } });
    if (best && d / best < 0.06) return best;
    return hz > 6000 ? Math.round(hz) : 0;
  }
  /* Is a measured rate believable for this stream type? Guards against a stalled
     or gap-ridden window producing a nonsense rate. Exposed through
     sdrPage.testing so the harness can assert it directly. */
  function rateAcceptable(type, hz) {
    var expect = (type === 2) ? 12000 : 48000;   /* the receiver resamples every stream to its client rate */
    if (!isFinite(hz) || hz <= 0) return false;
    return Math.abs(hz - expect) / expect <= 0.25;
  }

  /* ============================================== PASSBAND / BANDWIDTH HANDLES
     The receiver takes low_cut / high_cut (Hz either side of the dial) and the app
     already sends them per mode. These are light-grey edges drawn on the spectrum
     that can be dragged to widen or narrow the mode, the way OpenWebRX does it.
     The handles sit at true frequency offsets from the CENTRE, so they stay put
     while signals slide underneath during a tune. */
  /* Not every receiver publishes low_cut/high_cut for every mode (the owner's does
     not), which left the handles with nothing to grab. These are the conventional
     passbands for the modes that have an adjustable one; a receiver's own values
     always win. Channelised modes (nfm/wfm) are deliberately absent - their
     bandwidth belongs to the channel, not to a sliding window. */
  var DEFAULT_BP = [
    [/^sam/, -5000, 5000],
    [/^am/,  -4500, 4500],
    [/^lsb/, -2700, -100],
    [/^usb/,  100,  2700],
    [/^cw/,   -400,   400],
    [/^dig|^rtty|^psk/, -1500, 1500]
  ];
  /* The app holds the friendly uppercase id ("AM") while receivers and these tables
     use lowercase ("am"); look the passband up case-insensitively or nothing matches. */
  function bpKey(mode) {
    if (!S.modeBp || !mode) return null;
    if (S.modeBp[mode]) return mode;
    var lc = String(mode).toLowerCase();
    if (S.modeBp[lc]) return lc;
    var ks = Object.keys(S.modeBp);
    for (var i = 0; i < ks.length; i++) if (ks[i].toLowerCase() === lc) return ks[i];
    return null;
  }
  /* The ANALOG mode whose passband a given mode is filtered with. A digimode (Speech,
     FT8, ...) rides on an analog modulator, and that analog mode is the one with a
     real passband - looking up the digimode's own id found nothing, which is why
     selecting Speech made the bandwidth marker disappear. */
  function bandMode(mode) {
    if (!isDigiLike(mode)) return mode;
    try {
      var b = primaryFor(mode);
      if (b && b !== "empty") return b;
    } catch (e) {}
    return mode;
  }
  function bpFor(mode) {
    if (!mode) return null;
    var bm = bandMode(mode);
    var k = bpKey(bm) || bpKey(mode);
    var fromRx = k ? S.modeBp[k] : null;
    if (fromRx) {
      var lo = +fromRx.low_cut, hi = +fromRx.high_cut;
      if (isFinite(lo) && isFinite(hi) && hi - lo >= 50) return { lo: lo, hi: hi, from: "receiver" };
    }
    var lc = String(bm).toLowerCase();
    for (var i = 0; i < DEFAULT_BP.length; i++)
      if (DEFAULT_BP[i][0].test(lc)) return { lo: DEFAULT_BP[i][1], hi: DEFAULT_BP[i][2], from: "default" };
    /* Last resort: still give him something to drag, rather than no marker at all. */
    return { lo: -3000, hi: 3000, from: "fallback" };
  }
  function bandCuts() {
    var bp = bpFor(S.mode);
    if (!bp) return null;
    /* bpFor() normalises to {lo,hi}; reading .low_cut/.high_cut here silently
       produced undefined and the handles never appeared. */
    var lo = +bp.lo, hi = +bp.hi;
    if (!isFinite(lo) || !isFinite(hi) || hi - lo < 50) return null;
    return { lo: lo, hi: hi, from: bp.from };
  }
  /* Map a frequency to its pixel column in the CURRENT view. The picture is
     anchored at frameHz() (receiver centre + pan); a frequency f sits at
     W/2 + (f - viewCentre)/span*W. cutToPx's old absolute form ((hz+span/2)/span*W)
     pretended the view was centred on 0 Hz, so the passband marker sat still
     instead of riding the dial. */
  function cutToPx(hz, W, span) {
    var vc = frameHz() || 0;
    return W / 2 + ((hz - vc) / (span || 1)) * W;
  }
  /* Inverse of cutToPx used while DRAGGING a bandwidth handle: given a pixel,
     return the cut OFFSET relative to the dial. Matches drawBand (which draws
     the marker at dialF + cut mapped against frameHz). Without the dial term the
     handle jumps on the first grab whenever the dial isn't the view centre. */
  function pxToCut(x, W, span) {
    var vc = frameHz() || 0, dialF = visCenterHz() || (S.freq || 0);
    return (vc - dialF) + (x / W - 0.5) * (span || 1);
  }
  function drawBand(g, W, H) {
    var cuts = bandCuts();
    if (!cuts) { dbg.bandWhy = "no passband for mode " + S.mode +
                   " (modeBp keys: " + (S.modeBp ? Object.keys(S.modeBp).join(",") : "null") + ")"; return; }
    var span = visSpan();
    if (!span) { dbg.bandWhy = "visSpan 0 (bw " + S.bw + ")"; return; }
    dbg.bandWhy = "drawn";
    /* cuts are offsets relative to the demodulator (they follow the dial, which is
       why the passband marker has to ride the needle). Add the dial so they become
       absolute frequencies, then map them into the view. */
    var dialF = visCenterHz() || (S.freq || 0);
    var x1 = cutToPx(dialF + cuts.lo, W, span), x2 = cutToPx(dialF + cuts.hi, W, span);
    if (x2 < x1) { var q = x1; x1 = x2; x2 = q; }
    dbg.band = { lo: Math.round(cuts.lo), hi: Math.round(cuts.hi), from: cuts.from,
                 xLo: Math.round(x1), xHi: Math.round(x2),
                 width: Math.round(cuts.hi - cuts.lo), dragging: S.bwDrag ? S.bwDrag.which : null };
    g.save();
    /* a subtle shade BETWEEN the edges only (the owner asked for this one back after the
       one outside them - the fill under the curve - was removed) */
    g.fillStyle = "rgba(120,190,255,.10)";
    g.fillRect(x1, 0, Math.max(1, x2 - x1), H);
    g.strokeStyle = "rgba(190,205,220,.75)";
    g.lineWidth = 1.5;
    [x1, x2].forEach(function (x) {
      g.beginPath(); g.moveTo(x + 0.25, 0); g.lineTo(x + 0.25, H); g.stroke();
      g.fillStyle = "rgba(210,222,235,.9)";                 /* grip */
      g.fillRect(x - 3.5, 0, 7, 4);
    });
    g.restore();
  }
  function bwLabel(text) {
    var b = el("sdrBwRead");
    if (!b) {
      b = document.createElement("span");
      b.id = "sdrBwRead";
      b.setAttribute("style", "position:absolute;z-index:6;background:rgba(8,14,22,.92);" +
        "border:1px solid #3a4a5e;border-radius:4px;padding:1px 6px;font:11px/1.35 monospace;" +
        "color:#dbe6f2;pointer-events:none;display:none");
      var host = document.querySelector("#sdrView .sdr-scale") || document.querySelector("#sdrView");
      if (host) { host.style.position = host.style.position || "relative"; host.appendChild(b); }
    }
    if (!b) return;
    if (!text) { b.style.display = "none"; return; }
    b.textContent = text;
    b.style.display = "block";
    b.style.left = "50%";
    b.style.transform = "translateX(-50%)";
    b.style.top = "16px";
  }
  function sendBand() {
    /* a dragged passband is the user's, so remember it per mode - it must survive a
       mode switch and a reconnect */
    if (!S.modeBp) S.modeBp = {};
    var c = bandCuts();
    if (c) S.modeBp[bpKey(S.mode) || String(S.mode).toLowerCase()] = { low_cut: c.lo, high_cut: c.hi };
    if (S.proto === "kiwi") { try { kiwiTune(); } catch (e) {} return; }
    /* Apply the new passband WITHOUT resetting the demodulator to 0. dspParams()
       zeroes offset_freq = the tuner centre, so if the owner was tuned away from
       centre (per-client offset) the audio would SNAP back to the old station -
       that's the jump. dspAtOffset() carries the current dial offset and updates
       the cut. low_cut/high_cut ride along in dspAtOffset() from S.modeBp. */
    var cHz = (S.center || S.freq || 0);
    var offHzb = Math.round((S.freq || 0) - cHz);
    try { send({ type: "dspcontrol", params: dspAtOffset(offHzb) }); } catch (e) {}
    try { updateStatus(); } catch (e) {}
}
  function wireBand() {
    var sp = el("sdrSpectrum");
    if (!sp || sp.dataset.bwired) return;
    sp.dataset.bwired = "1";
    function canvasX(ev) {
      var r = sp.getBoundingClientRect();
      if (!(r.width > 0)) return null;
      return (ev.clientX - r.left) * (sp.width / r.width);
    }
    function hit(ev) {
      var cuts = bandCuts();
      var span = visSpan();
      if (!cuts || !span || !sp.width) return null;
      var x = canvasX(ev);
      if (x === null) return null;
      /* same dial-anchored mapping as drawBand: cuts are OFFSETS relative to the
         dial, so add it before mapping into the view - otherwise the handles sit
         (dial)/span*W pixels away from the drawn marker and can't be grabbed */
      var dialF = visCenterHz() || (S.freq || 0);
      var xl = cutToPx(dialF + cuts.lo, sp.width, span), xh = cutToPx(dialF + cuts.hi, sp.width, span);
      /* nearest handle wins: when the span is wide the two edges can sit only a few
         pixels apart, so "lo first" would make the right edge unreachable */
      var near = Math.max(12, sp.width * 0.04);
      var dl = Math.abs(x - xl), dh = Math.abs(x - xh);
      if (dl <= near || dh <= near) return dl <= dh ? "lo" : "hi";
      return null;
    }
    /* capture phase + stopPropagation, so grabbing an edge never falls through to
       the tune handler (a bandwidth drag must never retune the radio) */
    sp.addEventListener("pointerdown", function (ev) {
      var which = hit(ev);
      if (!which) return;
      S.bwDrag = { which: which, span: visSpan() };
      try { sp.setPointerCapture(ev.pointerId); } catch (e) {}
      ev.stopPropagation(); ev.preventDefault();
      var c = bandCuts();
      bwLabel((c.hi - c.lo).toFixed(0) + " Hz");
      scheduleDisplay();
    }, true);
    sp.addEventListener("pointermove", function (ev) {
      if (!S.bwDrag) return;
      ev.stopPropagation();
      try { ev.preventDefault(); } catch (e) {}
      var x = canvasX(ev);
      if (x === null) return;
      var span = S.bwDrag.span || visSpan();
      var want = Math.round(pxToCut(x, sp.width, span) / 50) * 50;      /* 50 Hz grid */
      var c = bandCuts();
      if (!c) return;
      if (S.bwDrag.which === "lo") c.lo = Math.min(want, c.hi - 100);
      else c.hi = Math.max(want, c.lo + 100);
      var lim = Math.min(span / 2, 20000);
      c.lo = Math.max(-lim, Math.min(lim, c.lo));
      c.hi = Math.max(-lim, Math.min(lim, c.hi));
      /* cap the WINDOW, not just each edge - otherwise both edges could sit at their
         own limit and the window would be 40 kHz, which is nonsense for voice modes */
      var MAXW = 20000;
      if (c.hi - c.lo > MAXW) {
        if (S.bwDrag.which === "lo") c.lo = c.hi - MAXW; else c.hi = c.lo + MAXW;
      }
      if (c.hi - c.lo < 100) {                  /* keep a usable minimum window */
        if (S.bwDrag.which === "lo") c.lo = c.hi - 100; else c.hi = c.lo + 100;
      }
      var _bm = bandMode(S.mode);
      S.modeBp[bpKey(_bm) || String(_bm).toLowerCase()] = { low_cut: c.lo, high_cut: c.hi };
      dbg.bandSet = { lo: c.lo, hi: c.hi, which: S.bwDrag.which };
      bwLabel((c.hi - c.lo).toFixed(0) + " Hz   (" + (c.lo / 1000).toFixed(1) + " / " +
              (c.hi / 1000).toFixed(1) + " k)");
      var now = Date.now();
      if (now - (S.bwDrag.last || 0) >= 150) { S.bwDrag.last = now; sendBand(); }
      scheduleDisplay();
    }, true);
    function end(ev) {
      if (!S.bwDrag) return;
      ev.stopPropagation();
      try { sp.releasePointerCapture(ev.pointerId); } catch (e) {}
      S.bwDrag = null;
      sendBand();
      setTimeout(function () { bwLabel(null); }, 900);
      scheduleDisplay();
    }
    sp.addEventListener("pointerup", end, true);
    sp.addEventListener("pointercancel", end, true);
  }

  /* Rate per stream type.
     These are PROTOCOL CONSTANTS: the receiver streams 12 kHz for type 2 and 48 kHz
     for the hd stream. Do NOT replace them with a measurement.
     Measured over a real 150s listen against a live receiver the arrival jitter read
     9,101 / 9,475 / 9,582 / 10,138 / 11,025 / 14,375 around a true 12,000 and the old
     code ADOPTED those numbers, so the playback rate moved 19 times in 150 seconds -
     each move an audible pitch/tempo step ("sounds like it keeps changing filters").
     The receiver's own audio never changed: tone (zcr 2862->2888) and level
     (rms 9430->9570) were flat the whole time. Fixed rates, always. */
  /* What rate is each incoming audio stream, really?
     OpenWebRX resamples EVERY demodulator chain to its client rate before
     sending: 12000 for a normal type-2 stream, 48000 for hd type 4/6
     (owrx/dsp.py: output_rate=12000, and csdr's ClientAudioChain inserts an
     AudioResampler whenever the chain's own rate differs).  That is why PMR
     and the digital-voice modes arrive at 12000 even though the digiham chain
     itself declares a fixed 8000.  Assuming 8000 here played DMR at 2/3 speed -
     the slow "demon" voice.

     So: default to the client rate, MEASURE continuously, and adopt a
     different snapped rate only when three 2-second windows in a row agree
     to within 1%.  That keeps a receiver that streams digital voice at its
     native 8 kHz (no resampler) correct too, after a few seconds, without
     ever flipping a working stream on a single glitch. */
  function rateForType(type, count) {
    var FIXED = { 2: 12000, 4: 48000, 6: 48000 };
    if (!S.rateOf) S.rateOf = { 2: 12000, 4: 48000, 6: 48000 };
    if (S.rateOf[type] === undefined) S.rateOf[type] = FIXED[type] || 12000;
    if (!count) return S.rateOf[type];
    if (!S.estByType) S.estByType = {};
    var e = S.estByType[type];
    var now = performance.now();
    if (!e) { S.estByType[type] = { n: count, t0: now, last: 0, agree: 0 }; return S.rateOf[type]; }
    e.n += count;
    var el = (now - e.t0) / 1000;
    if (el < 2.0) return S.rateOf[type];
    var hz = e.n / el;
    dbg["meas" + type] = Math.round(hz);
    var snapped = snapRate(hz);
    if (snapped && snapped !== S.rateOf[type]) {
      if (e.last && Math.abs(snapped - e.last) / Math.max(1, e.last) < 0.01) e.agree = (e.agree || 0) + 1;
      else e.agree = 0;
      e.last = snapped;
      if (e.agree >= 3) {
        S.rateOf[type] = snapped;
        S.nextPlay = 0;
        dbg["rateFix" + type] = snapped;
      }
    } else {
      e.agree = 0;
      e.last = snapped;
    }
    e.n = 0; e.t0 = now;
    return S.rateOf[type];
  }

  /* Playback is ready as soon as we are connected and have an audio context.
     There used to be a wait here for a one-shot rate measurement to finish; the
     rates are now per stream type with correct defaults (12 kHz normal / 48 kHz
     hd) and are re-measured continuously, so waiting is pointless - and the flag
     it waited on was gone, which muted EVERY mode. */
  function audioReady() {
    return !!(S.playing && S.audioCtx);
  }

  /* ----------------------------------------------------------- incoming */
  function cfgApply(c) {
    if (!c) return;
    /* A config message reports where the receiver is - it must NEVER move the dial.
       (Snapping the dial to the receiver's start_freq here is what made the app
       "go back to a default frequency" the moment you let go.) The only thing that
       moves the dial is you: a swipe, the keypad, or deliberately picking a band. */
    var bandMoved = !!(c.center_freq && S.center && +c.center_freq !== S.center);
    if (c.center_freq) {
      /* Ignore the stale echo: when we just told the receiver to move to
         S.expectCenter, it first echoes back its OLD centre while the move is
         in flight, then confirms the new one. Applying that old echo briefly
         re-drew the waterfall at the last position - the "jumps back to where
         it was, then snaps forward" flash on release. Only accept a centre that
         matches what we asked for while a tune is still settling (~800ms); after
         that, accept the receiver's report (band changes, other clients). */
      var echoHz = +c.center_freq;
      var settling = (Date.now() - (S.userTuneAt || 0)) < 800;
      if (!settling || Math.abs(echoHz - (S.expectCenter || 0)) < 500) {
        S.center = echoHz;
        S.panHz = 0;                          /* receiver moved: snap the view back to the fresh frame */
        if (userTuneQuiet()) S.visCenter = S.center;
      }
    }
    if (c.waterfall_colors) buildLut(c.waterfall_colors);
    packLut();
    if (c.waterfall_levels) {
      if (c.waterfall_levels.min !== undefined) S.wfRxMin = +c.waterfall_levels.min;
      if (c.waterfall_levels.max !== undefined) S.wfRxMax = +c.waterfall_levels.max;
      var _lk = wfLockGet(calRxKey());
      if (_lk && isFinite(_lk.min) && isFinite(_lk.max)) {
        S.wfMin = +_lk.min; S.wfMax = +_lk.max; S.wfUser = true; S.wfFromRx = false;
      } else {
        if (S.wfRxMin !== undefined) S.wfMin = S.wfRxMin;
        if (S.wfRxMax !== undefined) S.wfMax = S.wfRxMax;
        S.wfUser = false; S.wfFromRx = true;
      }
      wfShowLevels();
    }
    if (c.samp_rate) S.bw = +c.samp_rate;
    if (c.fft_size) { S.fftSize = +c.fft_size; resetWaterfall(); }
    if (c.audio_compression) S.audioComp = c.audio_compression;
    if (c.fft_compression) S.fftComp = c.fft_compression;
    if (c.initial_squelch_level !== undefined) {
      var sq = el("sdrSquelch");
      if (sq) sq.value = String(c.initial_squelch_level);
    }
    layoutCanvases();
    drawScale();
    drawMismatch();
  }

  /* Some receivers only move their centre once a client is actually listening,
     so the scale can show one band while the dial shows yours. Say so instead
     of quietly showing two different frequencies. */
  function drawMismatch() {
    if (!S.center || !S.bw || !S.connected) return;
    if (Math.abs(S.freq - S.center) > S.bw / 2) {
      status("Radio is parked on " + put((S.center - S.bw / 2) / 1e6) + "-" +
             put((S.center + S.bw / 2) / 1e6) + " MHz — choose that band in \u2630 Menu.",
             "bad");
    } else if (S.connected) {
      status("Connected.", "ok");
    }
  }

  function onJson(txt) {
    var j;
    try { j = JSON.parse(txt); } catch (e) { return; }
    if (!j || !j.type) return;

    switch (j.type) {
      case "config":
        /* the entire config object arrives under json.value, NOT at the top */
        S.gotData = true;                     /* proof this receiver really streams */
        try { var rcv = S.radios[S.pick]; if (rcv) markGood(rcv.url); } catch (e) {}
        cfgApply(j.value || j);
        break;

      case "secondary_demod":
        /* RDS / service text arrives as {type:"secondary_demod", value:{...}}.
           Digital decode messages (FT8/FT4 wsjt spots, APRS/AIS packets, CW
           text, pager, sonde, ACARS, ADS-B ...) arrive the SAME way, carrying
           per-mode fields. Forward RDS to the RDS strip and surface all other
           digimode decodes in the decoder panel. */
        rdsUpdate(j.value || j);
        if (!aviationMsg(j.value || j)) decHandle(j.value || j);
        break;

      case "metadata":
        /* Digital voice sends the CALLER here: DMR {slot,source,target,type,
           talkeralias,additional:{callsign,fname}}, YSF {source,up,down},
           D-STAR {ourcall,yourcall,departure,destination,message}, NXDN/M17
           {source,destination}. Only RDS was being read from this message, so
           the decoder box stayed empty while the voice played. */
        if (dvMeta(j.value || j)) break;
        /* RDS from the receiver's WFM/BCFM demods arrives as this message type
           (OpenWebRX sends {\"type\":\"metadata\",\"value\":{ps,pi,prog_type,
           radiotext,radiotext_plus,...}} for the client's metadata panels). The
           app was only listening for secondary_demod, so RDS never surfaced -
           the FM info card sat on \"waiting for station info\" forever even
           while redsea was decoding. Feed it to the same RDS updater. */
        rdsUpdate(j.value || j);
        break;

      case "error":
        S.lastError = "Receiver said: " + (j.value || "error");
        status(S.lastError, "bad");
        logW("err", S.lastError);
        break;

      case "smeter":
        /* the value is a LINEAR POWER RATIO, not dB - using it raw is why the
           meter read nonsense like "0.0 dBm".
           NOTE: this number is measured on the demodulated audio, after the
           receiver's AGC, so loud signals are held back and read low. The RF peak
           from the FFT (see fftPeakDb) is used instead unless S.smSrc = "rx". */
        if (j.value !== undefined && j.value !== null && +j.value > 0) {
          if (S.smSrc === "rx") { S.smeterDb = 10 * Math.log10(+j.value); drawSmeter(); }
          else { S.smeterRx = 10 * Math.log10(+j.value); }
        }
        /* Track last smeter message time; reset to S0 if no update for 3s
           (radio turned off / no signal). */
        S._lastSmeterTs = Date.now();
        if (S._smeterResetTimer) clearTimeout(S._smeterResetTimer);
        S._smeterResetTimer = setTimeout(function () {
          if (Date.now() - (S._lastSmeterTs || 0) >= 2500) {
            S.smeterDb = DB_S0; S.smeterRx = null; drawSmeter();
          }
        }, 3000);
        break;

      case "modes":
        setModes(j.value);
        try { syncDecPanel(); } catch (e) {}
        break;

      case "profiles":
        if (Array.isArray(j.value)) fillProfiles(j.value);
        break;

      case "receiver_details":
        if (j.value && j.value.name) {
          var b = el("sdrRcvName");
          if (b) b.textContent = j.value.name;
        }
        break;

      case "dial_frequencies":
        drawScale();
        break;
    }
  }

  /* Diagnostics + robustness. A frame whose payload is not a whole number of
     samples used to throw RangeError out of the socket handler, which silently
     killed EVERY FFT frame - the waterfall stayed blank while audio worked,
     because audio frames happen to be even-length. Trim instead of throwing. */
  var dbg = { fft: 0, audio: 0, lastLen: 0, bins: 0, err: "",
              fmin: 1e9, fmax: -1e9, measured: 0, rateFix: 0 };
  window.sdrDebug = dbg;

  function onBinary(buf) {
    try {
      var u8 = new Uint8Array(buf);
      if (u8.length < 2) return;
      var type = u8[0];
      var body = buf.slice(1);
      var n = body.byteLength;

      if (type === 1) {                        /* FFT */
        dbg.fft++; dbg.lastLen = n; S.gotData = true;
        var f, k;
        if (S.fftComp === "adpcm") {
          fftCodec.reset();
          var raw = fftCodec.decode(u8.subarray(1));
          var m = raw.length - FFT_PAD;
          if (m < 8) return;
          f = new Float32Array(m);
          for (k = 0; k < m; k++) f[k] = raw[k + FFT_PAD] / 100;   /* -> dB */
        } else {
          var n4 = n - (n % 4);
          if (n4 < 4) return;
          f = new Float32Array(body, 0, n4 / 4);
        }
        dbg.bins = f.length;
        if (!S.fftSize) S.fftSize = f.length;
      S.lastFft = f;
        /* anchor the plot to the live noise floor: an empty band (no antenna) then
           draws its trace at the bottom of the spectrum instead of mid-scale */
        try { nfFollow(f); } catch (e) {}
        /* ...and drive the meter from the RF peak, not the AGC'd audio */
        try {
          var _pk = fftPeakDb();
          if (_pk !== null) {
            S.smeterFft = _pk;
            if (S.smSrc !== "rx") { S.smeterDb = _pk; drawSmeter(); }
          }
        } catch (e) {}
        /* The waterfall history rows are stored in the frame captured at S.drawC.
         Drop them only on a real BAND jump (centre moved by more than a quarter
         of the received frame). Do NOT reset on every small tuning move: each
         setfrequency on release/recentre shifts S.center by a little, and a tight
         500 Hz threshold was wiping and replaying the whole waterfall every time
         the finger came up - the display should stay continuous through normal
         tuning. A true band change still clears so old-band history can't smear. */
        if (S.drawC && S.center && Math.abs((S.center||0) - (S.drawC||0)) > (S.bw || 200000) * 0.25) {
          resetWaterfall();
        }
        S.drawC = S.center || S.freq;        /* the centre THIS frame was captured at */
        for (k = 0; k < f.length; k++) {
          if (f[k] < dbg.fmin) dbg.fmin = f[k];
          if (f[k] > dbg.fmax) dbg.fmax = f[k];
        }
    queueFft(f);
      } else if (type === 2 || type === 4 || type === 6) {   /* audio */
        /* type 2 = normal audio (~12 kHz), type 4 = "hd audio", type 6 = hd stereo.
           The reference client (compiled/receiver.js: case 4/6) feeds all three
           through the SAME ImaAdpcmCodec and only changes the RESAMPLER, because
           hd audio runs at 36-48 kHz. Playing the hd stream at 12 kHz is what
           made WFM sound like slow-motion demons. */
        dbg.audio++;
        dbg.lastType = type;
        var pcm;
        if (S.audioComp === "adpcm") {
          if (type === 6) {
            var lr = audioCodec.decodeStereo(u8.subarray(1));
            var L = lr[0], R = lr[1], mm = Math.min(L.length, R.length);
            pcm = new Int16Array(mm);
            for (var q = 0; q < mm; q++) pcm[q] = ((L[q] + R[q]) / 2) | 0;   /* downmix */
            dbg.stereo = true; dbg.stereoSamples = mm;
          } else {
            pcm = audioCodec.decodeSync(u8.subarray(1));
          }
        } else {
          var n2 = n - (n % 2);
          if (n2 < 2) return;
          if (type === 6) {                       /* uncompressed stereo: deinterleave */
            var all = new Int16Array(body, 0, n2 / 2), hl = all.length >> 1;
            pcm = new Int16Array(hl);
            for (var w = 0; w < hl; w++) pcm[w] = ((all[w * 2] + all[w * 2 + 1]) / 2) | 0;
          } else {
            pcm = new Int16Array(body, 0, n2 / 2);
          }
        }
        if (!pcm.length) return;
        var rr = rateForType(type, pcm.length);
        dbg.pickRate = type + ":" + rr;         /* which rate this stream is played at */
        if (audioReady()) pushAudio(pcm, rr);
      }
    } catch (e) {
      dbg.err = String((e && e.message) || e);
    }
  }

  /* ------------------------------------------------------------- audio */
  /* Browsers and WebViews only trust an AudioContext that was created or resumed
     INSIDE a user gesture. This page used to create it in the websocket onopen
     callback, so on a slow first connect the activation had expired by then: the
     context stayed suspended and every frame was dropped - "no audio until I open
     something else first". unlockAudio() is called straight from the tap. */
  function unlockAudio() {
    try {
      if (!S.audioCtx) {
        S.audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
        S.nextPlay = 0;
      }
      if (S.audioCtx.state !== "running") {
        var pr = S.audioCtx.resume();
        if (pr && pr.then) pr.then(function () { audioHint(); }, function () { audioHint(); });
      }
      audioHint();
      return S.audioCtx;
    } catch (e) { return null; }
  }
  /* Show a tap-to-enable button whenever the context is not actually running, so a
     blocked context is visible instead of silent. */
  function audioHint() {
    var b = el("sdrAudioHint");
    if (!b) return;
    var bad = !S.audioCtx || S.audioCtx.state !== "running";
    b.classList.toggle("hide", !bad);
    if (bad) b.textContent = "\ud83d\udd07 Tap for audio";
  }
  function wireAudioUnlock() {
    /* Inside the Android app mediaPlaybackRequiresUserGesture is false, so the context can start
       with no tap - no "Tap for audio" prompt needed there. Keep the prompt for the mobile web,
       where the gesture really is required. */
    try {
      if (window.Bridge && typeof unlockAudio === "function") {
        unlockAudio();
        if (S.audioCtx && S.audioCtx.state === "running") { audioHint(); return; }
      }
    } catch (e) {}
    if (S.audioUnlocked) { audioHint(); return; }
    S.audioUnlocked = true;
    /* any tap inside the SDR view unlocks, plus the explicit hint button */
    var view = document.querySelector("#sdrView") || document.body;
    var once = function () { unlockAudio(); };
    view.addEventListener("pointerdown", once, { passive: true });
    view.addEventListener("touchstart", once, { passive: true });
    view.addEventListener("click", once);
    var b = el("sdrAudioHint");
    if (b) b.onclick = function (ev) { try { ev.stopPropagation(); } catch (e) {} unlockAudio(); };
    audioHint();
  }
  function startAudio() {
    try {
      unlockAudio();                       /* no-op when already running */
      if (!S.audioCtx) return;
      S.playing = true;
      audioCodec.reset();
      S.estByType = {}; S.nextPlay = 0;
      var v = el("sdrVol");
      setGain(v ? +v.value / 100 : 0.8);
    } catch (e) {}
  }

  var gainNode = null;
  var _limiter = null;
  function setGain(g) {
    if (!S.audioCtx) return;
    if (!gainNode) {
      gainNode = S.audioCtx.createGain();
      /* A soft limiter between the volume control and the speaker. Volume runs to
         200%, and a very strong signal already arrives near full scale - multiply
         that by two and the DAC clips, which is the crunchy distortion on loud
         stations. The limiter pulls the peaks down smoothly instead of squaring
         them off. */
      try {
        _limiter = S.audioCtx.createDynamicsCompressor();
        _limiter.threshold.value = -3;
        _limiter.knee.value = 3;
        _limiter.ratio.value = 20;
        _limiter.attack.value = 0.002;
        _limiter.release.value = 0.12;
        gainNode.connect(_limiter);
        _limiter.connect(S.audioCtx.destination);
      } catch (e) {
        gainNode.connect(S.audioCtx.destination);   /* no compressor support: plain path */
      }
    }
    gainNode.gain.value = Math.max(0, Math.min(2, g));
  }

  /* Impulse noise blanker: catches the short, loud CRACKLE spikes (ignition,
     electrical pops) that ride on top of the wanted signal. It keys on a sample
     that jumps far above the running level and mutes it (plus a short guard), so
     real speech/music - whose level is sustained - passes untouched. S.nb=1 on,
     S.nbLevel = sensitivity 0..100 (higher = blanks LOUDER crackles only). */
  /* Impulse noise blanker - Hampel (median) detector, 9-sample window.
     For each sample: take the median of the 9 samples around it, and see how far
     the sample sits from that median compared with how much the rest of the window
     scatters around it (mean absolute deviation). A crash is a huge outlier on that
     scale; band-limited voice is not, because a smooth signal and its own median
     differ only slightly locally.
     Window size matters: with 5 samples a 2-sample crash was INSIDE the window and
     inflated the scatter estimate enough to hide itself (measured: dev 761 for a
     crash vs 140 for clean noise, so a 3x crash scored under the limit and was
     never caught). With 9 samples the two spike samples are diluted across the
     window and the crash stands out by ~10x.
     Caught outliers are replaced by the median - a local interpolation - never
     zeroed, so the blanker cannot add clicks of its own. */
  function applyNb(i16, rate) {
    if (!S.nb || !i16 || !i16.length) return i16;
    var n = i16.length;
    if (n < 12) return i16;
    var st = S._nbs || (S._nbs = { kAdj: 1, duty: 0, rate: rate || 12000 });
    var L = (S.nbLvl === undefined) ? 60 : S.nbLvl;
    /* slider 0..100 -> 4.5 (gentle) .. 1.4 (hard). Measured against real crash
       levels this is the useful range: 2-5x the band noise. The old curve needed
       a crash ~8x the noise before it did anything, which is why turning it on
       made no audible difference. */
    var k = (S.nbAuto ? 2.6 : (4.5 - (L / 100) * 3.1)) * st.kAdj;

    var H = 4;                       /* half width -> 9-sample window */
    var win = new Int32Array(9), tmp;
    var blanked = 0;
    for (var i = H; i < n - H; i++) {
      var j, jj;
      for (j = 0; j < 9; j++) win[j] = i16[i - H + j];
      /* insertion sort of 9 values - far cheaper than Array.sort in this loop */
      for (j = 1; j < 9; j++) {
        var v = win[j];
        for (jj = j - 1; jj >= 0 && win[jj] > v; jj--) win[jj + 1] = win[jj];
        win[jj + 1] = v;
      }
      var med = win[4];
      var x = i16[i];
      var d = x - med; if (d < 0) d = -d;
      if (d < 50) continue;                        /* already close: nothing to do */
      var dev = (Math.abs(win[0] - med) + Math.abs(win[1] - med) + Math.abs(win[2] - med) +
                 Math.abs(win[3] - med) + Math.abs(win[4] - med) + Math.abs(win[5] - med) +
                 Math.abs(win[6] - med) + Math.abs(win[7] - med) + Math.abs(win[8] - med)) / 9;
      if (d > k * (dev + 25)) {
        i16[i] = med;                              /* interpolate, never zero */
        blanked++;
      }
    }

    /* heavy QRN tripping a big share of the audio means this setting is too hard */
    var duty = blanked / n;
    st.duty += (duty - st.duty) * 0.1;
    if (st.duty > 0.15) st.kAdj = Math.min(5.0, st.kAdj * 1.03);
    else if (st.duty < 0.004) st.kAdj = Math.max(0.5, st.kAdj * 0.99);
    return i16;
  }

  /* CW bandpass: an RBJ biquad locked to the auto-tuned tone. Unity gain AT the
     tone (so the dits/dahs play at full strength - the old Web-Audio node had a
     Q-shaped response and could sit off the real tone, which is why it sounded
     like the audio cut out), and steeply attenuating on either side so band noise
     is removed. Coefficients are recomputed only when the tone or bandwidth
     changes. S.cwFilt=1 on, S.cwBw = -3 dB bandwidth in Hz (default 120). */
  function applyCwFilt(i16, rate) {
    if (!i16 || !i16.length) return i16;
    var r = rate || S.rate || 12000;
    var n = i16.length;
    var bw = S.cwBw === undefined ? 120 : S.cwBw; if (bw < 20) bw = 20; if (bw > 500) bw = 500;
    var f = 650;
    try { if (CW_DEC && CW_DEC.tone) { var _t = CW_DEC.tone(); if (_t && _t > 200 && _t < 3000) f = _t; } } catch (e) {}
    if (!S._cwFilt || S._cwFilt.f !== f || S._cwFilt.bw !== bw) {
      var w0 = 2 * Math.PI * f / r;
      var alpha = Math.sin(w0) / (2 * (f / bw));      /* Q = f/bw */
      var b0 =  alpha, b1 = 0, b2 = -alpha;
      var a0 =  1 + alpha, a1 = -2 * Math.cos(w0), a2 = 1 - alpha;
      S._cwFilt = { f: f, bw: bw,
        b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0,
        x1: 0, x2: 0, y1: 0, y2: 0 };
    }
    var fz = S._cwFilt;
    var x1 = fz.x1, x2 = fz.x2, y1 = fz.y1, y2 = fz.y2;
    for (var i = 0; i < n; i++) {
      var x0 = i16[i];
      var y0 = fz.b0 * x0 + fz.b1 * x1 + fz.b2 * x2 - fz.a1 * y1 - fz.a2 * y2;
      i16[i] = y0 > 32767 ? 32767 : (y0 < -32768 ? -32768 : y0);
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    }
    fz.x1 = x1; fz.x2 = x2; fz.y1 = y1; fz.y2 = y2;
    return i16;
  }

  /* Notch filter: a narrow band-stop that eats ONE offending tone (a heterodyne,
     whistling carrier, hum) in a slice around a chosen centre frequency while
     leaving all the audio around it untouched - the classic "kill that whistle".
     Works on any mode (not just CW). S.notch=1 on, S.notchHz = centre in Hz,
     S.notchW = -3 dB width in Hz (narrow by default so it takes out only the tone). */
  function applyNotch(i16, rate) {
    if (!i16 || !i16.length) return i16;
    var r = rate || S.rate || 12000;
    var n = i16.length;
    var hz = S.notchHz === undefined ? 1000 : S.notchHz; if (hz < 250) hz = 250; if (hz > 5000) hz = 5000;
    var wh = S.notchW === undefined ? 40 : S.notchW; if (wh < 8) wh = 8; if (wh > 400) wh = 400;
    if (!S._notch || S._notch.hz !== hz || S._notch.wh !== wh) {
      var w0 = 2 * Math.PI * hz / r;
      var alpha = Math.sin(w0) / (2 * (hz / wh));      /* Q = f/width */
      var b0 = 1, b1 = -2 * Math.cos(w0), b2 = 1;
      var a0 = 1 + alpha, a1 = -2 * Math.cos(w0), a2 = 1 - alpha;
      S._notch = { hz: hz, wh: wh,
        b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0,
        x1: 0, x2: 0, y1: 0, y2: 0 };
    }
    var fz = S._notch;
    var x1 = fz.x1, x2 = fz.x2, y1 = fz.y1, y2 = fz.y2;
    for (var i = 0; i < n; i++) {
      var x0 = i16[i];
      var y0 = fz.b0 * x0 + fz.b1 * x1 + fz.b2 * x2 - fz.a1 * y1 - fz.a2 * y2;
      i16[i] = y0 > 32767 ? 32767 : (y0 < -32768 ? -32768 : y0);
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    }
    fz.x1 = x1; fz.x2 = x2; fz.y1 = y1; fz.y2 = y2;
    return i16;
  }

  /* RNNoise neural denoiser stage. The stream arrives at 12 kHz (type 2) or
     48 kHz (type 4/6); RNNoise needs fixed 48 kHz / 480-sample frames. We
     upsample to 48 k, accumulate, process each 480-frame, and return clean
     48 kHz Int16 PCM. Maintains its own buffering so arbitrary-sized chunks
     (including partial frames across socket messages) are handled. */
  var _rnState = { acc: new Float32Array(0), inRate: 0, last: 0, haveLast: false, frames: 0 };
  function applyRN(i16, rate) {
    if (!window.RNNoise || !RNNoise.ready) return null;      /* not loaded yet */
    var r = rate || S.rate || 12000;
    var ns = _rnState;
    /* upsample int16 -> float32 @ 48k (linear, stateful across chunks) */
    var ratio = 48000 / r;
    var out = new Float32Array(Math.round(i16.length * ratio) + 8), oi = 0;
    for (var i = 0; i < i16.length; i++) {
      var v = i16[i] / 32768;
      if (!ns.haveLast) { ns.last = v; ns.haveLast = true; }
      /* emit `ratio` interpolated samples between last and v */
      for (var k = 0; k < ratio; k++) {
        var f = k / ratio;
        if (oi < out.length) out[oi++] = ns.last + (v - ns.last) * f;
      }
      ns.last = v;
    }
    /* append to accumulator */
    var nAcc = ns.acc.length + oi;
    var na = new Float32Array(nAcc);
    na.set(ns.acc, 0); na.set(out.subarray(0, oi), ns.acc.length);
    ns.acc = na;
    /* process full 480-sample frames */
    var full = Math.floor(ns.acc.length / 480);
    if (!full) return null;
    var den = new Int16Array(full * 480), di = 0;
    var MIX = (S.rnMix === undefined) ? 100 : S.rnMix;
    ns.frames += full;
    if (S.rn) { try { var _st = el("sdrRnStat"); if (_st) _st.textContent = "● live · " + ns.frames + " frames"; } catch (e) {} }
    var frBuf = new Float32Array(480);
    for (var f2 = 0; f2 < full; f2++) {
      var frame = ns.acc.subarray(f2 * 480, f2 * 480 + 480);
      /* RNNoise's API works in int16 units (about +/-32768), NOT normalised +/-1.
         Feeding +/-1 made its voice detector decide the band was silent and it
         returned pure zeros - which is why the slider did nothing at all. */
      for (var q = 0; q < 480; q++) frBuf[q] = frame[q] * 32768;
      var clean = RNNoise.process(frBuf);
      if (!clean) { ns.acc = new Float32Array(0); return null; }
      for (var m = 0; m < 480; m++) {
        var wet = clean[m] / 32768;                 /* back to +/-1 */
        /* wet/dry mix: rnMix=100 = pure clean voice, lower = more original audio */
        var x = (MIX < 100) ? (wet * (MIX / 100) + frame[m] * (1 - MIX / 100)) : wet;
        den[di++] = x > 1 ? 32767 : (x < -1 ? -32768 : (x * 32768) | 0);
      }
    }
    /* keep the partial tail for the next chunk */
    var tail = ns.acc.length % 480;
    if (tail > 0) ns.acc = ns.acc.slice(ns.acc.length - tail); else ns.acc = new Float32Array(0);
    return { pcm: den, rate: 48000 };
  }
  /* flush any residual <480 samples as zero-padded tail so audio never stalls */
  function flushRN() {
    if (!window.RNNoise || !RNNoise.ready) return null;
    var ns = _rnState;
    if (!ns.acc.length) return null;
    var need = 480 - (ns.acc.length % 480); if (need >= 480) need = 0;
    if (!need) return null;
    var pad = new Float32Array(need);
    for (var i = 0; i < need; i++) pad[i] = 0;
    var joined = new Float32Array(ns.acc.length + need);
    joined.set(ns.acc, 0); joined.set(pad, ns.acc.length);
    ns.acc = joined;
    var full = Math.floor(ns.acc.length / 480);
    var den = new Int16Array(full * 480), di = 0;
    var fb = new Float32Array(480);
    for (var f3 = 0; f3 < full; f3++) {
      var raw3 = ns.acc.subarray(f3 * 480, f3 * 480 + 480);
      for (var q3 = 0; q3 < 480; q3++) fb[q3] = raw3[q3] * 32768;
      var cl = RNNoise.process(fb);
      if (!cl) { ns.acc = new Float32Array(0); return null; }
      for (var mm = 0; mm < 480; mm++) { var xx = cl[mm] / 32768; den[di++] = xx > 1 ? 32767 : (xx < -1 ? -32768 : (xx * 32768) | 0); }
    }
    ns.acc = new Float32Array(0);
    return { pcm: den, rate: 48000 };
  }
  /* Controls when the RNNoise stage is active. */
  function rnActive() { return !!(S.rn && window.RNNoise && RNNoise.ready); }

  /* --- Recorder -------------------------------------------------------------
     Records the PCM the page is ABOUT to play, i.e. exactly what he hears (all the
     blanker / notch / filter / denoise stages already applied). The decoder hands
     over one buffer per chunk and reuses it, so every chunk is COPIED. On stop the
     chunks are wrapped in a WAV header: Play plays it back from memory, Save asks
     where to put the file (native dialog on the PC, document picker on Android). */
  var REC = { on: false, chunks: [], n: 0, rate: 0, t0: 0, url: null, audio: null,
              src: null, savedGain: null, file: null, fileBuf: null,
              playStart: 0, playDur: 0, playBuf: null, playOffset: 0,
              playing: false, paused: false, playingLabel: "" };
  var REC_MAX_SEC = 30 * 60;
  function recSecs() { return REC.rate ? REC.n / REC.rate : 0; }
  function recFmt(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    var m = Math.floor(sec / 60), s2 = sec % 60;
    return m + ":" + (s2 < 10 ? "0" : "") + s2;
  }
  /* Bake the card INTO the audio strip (the volume / squelch box) exactly once.
     No moving it around the DOM afterwards - that is what previously parked it
     beside the noise blanker and stretched it over the page. */
  function recAttach() {
    var card = el("sdrRecCard"), live = el("sdrLive");
    if (!card || !live || !live.parentNode) return false;
    /* SIBLING, right after the strip - never INSIDE it: the strip is a flex row
       (squelch | volume) and a card dropped in there becomes a third column that
       stretches over the page. */
    if (card.parentNode === live.parentNode && card.previousElementSibling === live) return true;
    live.parentNode.insertBefore(card, live.nextSibling);
    return true;
  }
  function ledFlash(id) {
    var b = el(id);
    if (!b) return;
    b.classList.add("on");
    setTimeout(function () { try { b.classList.remove("on"); } catch (e) {} }, 550);
  }
  var _recPlayTick = null;
  function recPlayClockStop() {
    if (_recPlayTick) { clearInterval(_recPlayTick); _recPlayTick = null; }
  }
  function recPlayClock() {
    recPlayClockStop();
    _recPlayTick = setInterval(function () {
      if (!REC.playDur) { recPlayClockStop(); return; }
      var done = recElapsed();
      var pf = el("sdrRecProgFill");
      if (pf) pf.style.width = ((done / REC.playDur) * 100).toFixed(1) + "%";
      var t = el("sdrRecTime");
      if (t) {
        t.style.display = "";
        t.textContent = recFmt(done) + " / " + recFmt(REC.playDur) + "   \u2212" + recFmt(REC.playDur - done);
      }
    }, 100);
  }
  function recPaint() {
    var b = el("sdrRecBtn"), inf = el("sdrRecInfo"), card = el("sdrRecCard");
    if (b) {
      b.textContent = REC.on ? "\u25a0" : "\u25cf";
      b.classList.toggle("rec", !!REC.on);
    }
    if (card) card.classList.toggle("rec", !!REC.on);
    if (inf) {
      if (REC.playing || REC.paused) inf.textContent =
          (REC.paused ? "paused \u00b7 " : "playing \u00b7 ") + String(REC.playingLabel || "").slice(0, 24);
      else if (REC.on) inf.textContent = "recording  " + recFmt(recSecs()) + "   " + (REC.n * 2 / 1048576).toFixed(1) + " MB";
      else if (REC.fileBuf && !REC.n) inf.textContent = "opened \u00b7 " + String(REC.file || "file").slice(0, 26) +
                                              "  " + recFmt(REC.fileBuf.duration);
      else if (REC.n) inf.textContent = recFmt(recSecs()) + " recorded \u00b7 " + (REC.n * 2 / 1048576).toFixed(1) + " MB";
      else inf.textContent = "idle \u00b7 tap \u25cf to record";
    }
    if (!REC.on) recLevel(0);
  }
  /* live level so it is obvious the recorder is actually capturing audio */
  function recLevel(pct) {
    var bar = el("sdrRecLevel");
    if (!bar) return;
    if (pct < 0) pct = 0; if (pct > 100) pct = 100;
    bar.style.width = pct.toFixed(0) + "%";
  }
  function recAppend(i16, rate) {
    if (!REC.on || !i16 || !i16.length) return;
    if (!REC.rate) REC.rate = rate || S.rate || 12000;
    REC.chunks.push(new Int16Array(i16));      /* copy - the decoder reuses its buffer */
    REC.n += i16.length;
    /* peak of this chunk -> level bar (RMS-ish so it moves with speech) */
    try {
      var pk = 0, sum = 0;
      for (var q = 0; q < i16.length; q += 4) { var av = i16[q] < 0 ? -i16[q] : i16[q]; sum += av; if (av > pk) pk = av; }
      var rms = (sum / Math.max(1, (i16.length / 4)));
      recLevel(Math.min(100, (rms / 4200) * 100));
    } catch (e) {}
    if (recSecs() > REC_MAX_SEC) { recStop(); return; }
    recPaint();
  }
  function recWavBlob() {
    var rate = REC.rate || 12000, n = REC.n;
    var buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    var wr = function (o, str) { for (var i = 0; i < str.length; i++) dv.setUint8(o + i, str.charCodeAt(i)); };
    wr(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); wr(8, "WAVE");
    wr(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    wr(36, "data"); dv.setUint32(40, n * 2, true);
    var out = new Int16Array(buf, 44), off = 0;
    for (var c = 0; c < REC.chunks.length; c++) { out.set(REC.chunks[c], off); off += REC.chunks[c].length; }
    return new Blob([buf], { type: "audio/wav" });
  }
  var _recTick = null;
  function recStart() {
    try { recStopPlay(); } catch (e) {}
    /* clear whatever was opened, so the recorder is about the RADIO again */
    REC.fileBuf = null; REC.file = null; REC.playBuf = null;
    try { recTxtHide(); } catch (e) {}
    try { trimReset(); } catch (e) {}
    REC.on = true;
    if (_recTick) clearInterval(_recTick);
    _recTick = setInterval(function () { if (REC.on) recPaint(); else { clearInterval(_recTick); _recTick = null; } }, 500); REC.chunks = []; REC.n = 0; REC.rate = 0; REC.t0 = Date.now();
    if (REC.audio) { try { REC.audio.pause(); } catch (e) {} REC.audio = null; }
    try { status("Recording\u2026"); } catch (e) {}
    recPaint();
  }
  function recStop() {
    if (!REC.on) return;
    REC.on = false;
    /* show the waveform straight away so the quiet stretches are visible */
    try { trimSnapshot(); trimAnalyse(); trimDraw(); } catch (e) {}
    try { status("Recorded " + recFmt(recSecs())); } catch (e) {}
    recPaint();
  }
  function recCtx() {
    if (S.audioCtx) return S.audioCtx;
    var A = window.AudioContext || window.webkitAudioContext;
    if (!A) return null;
    try { S.audioCtx = new A(); } catch (e) { return null; }
    return S.audioCtx;
  }
  /* ---- playback with transport controls -----------------------------------
     Plays through the app's OWN audio graph (a detached <audio> element never
     started in the WebView2 shell). Seek/pause work by keeping the decoded buffer
     and starting a fresh source at an offset, so nothing has to pre-split audio. */
  function recRestoreGain() {
    try { if (gainNode && REC.savedGain !== null) { gainNode.gain.value = REC.savedGain; REC.savedGain = null; } } catch (e) {}
  }
  function recStopSrc() {
    try { if (REC.src) { REC.src.onended = null; REC.src.stop(); } } catch (e) {}
    REC.src = null;
  }
  function recElapsed() {
    var base = REC.playOffset || 0;
    if (!REC.playing) return base;
    var ctx = S.audioCtx;
    var d = base + (ctx ? (ctx.currentTime - REC.playStart) : 0);
    var dur = REC.playDur || 0;
    return Math.max(0, Math.min(dur || d, d));
  }
  function recUi() {
    var pl = el("sdrRecPlay"), pa = el("sdrRecPause"), st = el("sdrRecStop");
    if (pl) pl.classList.toggle("on", !!REC.playing);
    if (pa) {
      pa.classList.toggle("on", !!REC.paused);
      pa.textContent = REC.paused ? "\u25b6 Resume" : "\u23f8 Pause";
    }
    if (st) st.classList.toggle("on", !!REC.playing || !!REC.paused);
    if (!REC.playing && !REC.paused) {
      var pf = el("sdrRecProgFill"); if (pf) pf.style.width = "0%";
      var t = el("sdrRecTime"); if (t) { t.style.display = "none"; t.textContent = ""; }
    }
  }
  function recPlayAt(off) {
    var ctx = recCtx();
    if (!ctx || !REC.playBuf) return;
    try { if (ctx.state === "suspended") ctx.resume(); } catch (e) {}
    recStopSrc();
    var dur = REC.playBuf.duration || 0;
    if (dur > 0.05) off = Math.max(0, Math.min(dur - 0.05, off || 0)); else off = 0;
    var src = ctx.createBufferSource();
    src.buffer = REC.playBuf;
    var g = ctx.createGain(); g.gain.value = 1;
    src.connect(g); g.connect(ctx.destination);
    if (gainNode && REC.savedGain === null) { REC.savedGain = gainNode.gain.value; gainNode.gain.value = 0; }
    REC.playOffset = off;
    REC.playStart = ctx.currentTime;
    REC.playDur = dur;
    REC.playing = true;
    REC.paused = false;
    src.onended = function () {           /* only fires when it plays to the end */
      REC.src = null;
      REC.playing = false; REC.paused = false; REC.playOffset = 0; REC.playDur = 0;
      recRestoreGain(); recPlayClockStop(); recUi(); recPaint();
      try { status("Playback finished"); } catch (e) {}
    };
    src.start(0, off);
    REC.src = src;
    recPlayClock(); recUi(); recPaint();
    try { status("Playing " + (REC.playingLabel || "recording") + " \u2026"); } catch (e) {}
  }
  function recPauseToggle() {
    if (REC.playing) {
      var at = recElapsed();
      recStopSrc();
      REC.playing = false; REC.paused = true; REC.playOffset = at;
      recPlayClockStop(); recUi(); recPaint();
      try { status("Paused at " + recFmt(at)); } catch (e) {}
    } else if (REC.paused) {
      recPlayAt(REC.playOffset || 0);
    } else {
      recPlay();
    }
  }
  function recSeek(delta) {
    if (!REC.playBuf) { recPlay(); return; }
    if (!REC.playing && !REC.paused) { recPlayAt(0); return; }
    recPlayAt(recElapsed() + delta);
  }
  /* ---- silence / noise-only trim -----------------------------------------
     Radio never has digital silence: an empty channel is static on the floor. So
     this does not look for silence, it looks for SPEECH - a 50 ms RMS envelope
     compared against the clip's OWN noise floor (20th percentile). Anything barely
     above the floor is "nobody talking" and gets cut, with 200 ms of padding kept
     around every voiced stretch so no word is clipped. The original is snapshotted,
     so Undo puts everything back, and clicking a shaded gap on the waveform
     restores just that piece. */
  var TRIM = { orig: null, cuts: [], rms: null, hop: 0, rate: 0 };

  function trimSnapshot() {
    if (TRIM.orig || !REC.n) return;
    TRIM.orig = { chunks: REC.chunks.slice(0), n: REC.n, rate: REC.rate || 12000, flat: null };
    TRIM.cuts = [];
    TRIM.rms = null;
  }
  function trimFlat() {
    if (!TRIM.orig) return new Int16Array(0);
    if (TRIM.orig.flat) return TRIM.orig.flat;
    var f = new Int16Array(TRIM.orig.n), o = 0;
    for (var i = 0; i < TRIM.orig.chunks.length; i++) { f.set(TRIM.orig.chunks[i], o); o += TRIM.orig.chunks[i].length; }
    TRIM.orig.flat = f;
    return f;
  }
  function trimMerge() {
    var c = TRIM.cuts.slice(0).sort(function (a, b) { return a.a - b.a; }), out = [];
    for (var i = 0; i < c.length; i++) {
      var cur = c[i];
      if (!out.length || cur.a > out[out.length - 1].b) out.push({ a: cur.a, b: cur.b });
      else out[out.length - 1].b = Math.max(out[out.length - 1].b, cur.b);
    }
    TRIM.cuts = out;
  }
  function trimRender() {
    if (!TRIM.orig) return;
    trimMerge();
    var flat = trimFlat(), total = TRIM.orig.n, keep = [], pos = 0;
    TRIM.cuts.forEach(function (c) {
      if (c.a > pos) keep.push([pos, Math.min(c.a, total)]);
      pos = Math.max(pos, Math.min(c.b, total));
    });
    if (pos < total) keep.push([pos, total]);
    var outN = 0;
    keep.forEach(function (k) { outN += Math.max(0, k[1] - k[0]); });
    var out = new Int16Array(outN), o = 0;
    keep.forEach(function (k) {
      if (k[1] > k[0]) { out.set(flat.subarray(k[0], k[1]), o); o += k[1] - k[0]; }
    });
    REC.chunks = outN ? [out] : [];
    REC.n = outN;
    REC.rate = TRIM.orig.rate;
    REC.playBuf = null;
    try { recPaint(); } catch (e) {}
    try { trimDraw(); } catch (e) {}
  }
  function trimAnalyse() {
    var flat = trimFlat(), rate = TRIM.orig.rate || 12000;
    var hop = Math.max(1, Math.round(rate * 0.05)), n = TRIM.orig.n, m = Math.ceil(n / hop);
    var rms = new Float32Array(m);
    for (var i = 0; i < m; i++) {
      var s0 = i * hop, e0 = Math.min(n, s0 + hop), sum = 0;
      for (var j = s0; j < e0; j++) { var v = flat[j]; sum += v * v; }
      rms[i] = Math.sqrt(sum / Math.max(1, e0 - s0));
    }
    TRIM.rms = rms; TRIM.hop = hop; TRIM.rate = rate;
    return rms;
  }
  function trimAuto() {
    trimSnapshot();
    if (!TRIM.orig) { try { status("Record something first"); } catch (e) {} return; }
    var rms = TRIM.rms || trimAnalyse();
    var sorted = Array.prototype.slice.call(rms).sort(function (a, b) { return a - b; });
    var floor = sorted[Math.max(0, Math.floor(sorted.length * 0.20))] || 0;
    var thr = Math.max(floor * 2.0, 150);
    var sp = new Uint8Array(rms.length);
    for (var i = 0; i < rms.length; i++) sp[i] = rms[i] > thr ? 1 : 0;
    /* bridge dips shorter than 250 ms so a word is not split in two */
    var closeN = Math.round(0.25 / 0.05);
    for (var i2 = 1; i2 < sp.length - 1; i2++) {
      if (!sp[i2] && sp[i2 - 1] && sp[i2 + 1]) {
        for (var k = i2; k < Math.min(i2 + closeN, sp.length); k++) sp[k] = 1;
      }
    }
    /* 200 ms pad around every voiced stretch */
    var pad = Math.round(0.20 / 0.05), keep = [];
    for (var i3 = 0; i3 < sp.length; i3++) {
      if (!sp[i3]) continue;
      var a = Math.max(0, i3 - pad), b = Math.min(sp.length, i3 + pad + 1);
      if (keep.length && a <= keep[keep.length - 1][1]) keep[keep.length - 1][1] = Math.max(keep[keep.length - 1][1], b);
      else keep.push([a, b]);
    }
    if (!keep.length) { try { status("No talking found - nothing trimmed"); } catch (e) {} return; }
    var cuts = [], pos = 0;
    keep.forEach(function (k) {
      if (k[0] > pos) cuts.push({ a: pos * TRIM.hop, b: Math.min(k[0] * TRIM.hop, TRIM.orig.n) });
      pos = Math.max(pos, k[1]);
    });
    if (pos * TRIM.hop < TRIM.orig.n) cuts.push({ a: pos * TRIM.hop, b: TRIM.orig.n });
    var before = TRIM.orig.n;
    TRIM.cuts = cuts;
    trimRender();
    var removed = (before - REC.n) / (TRIM.orig.rate || 12000);
    try { status("Trimmed " + recFmt(removed) + " of radio-only audio \u2014 " + recFmt(REC.n / (TRIM.orig.rate || 12000)) + " left"); } catch (e) {}
  }
  function trimUndo() {
    if (!TRIM.orig) { try { status("Nothing to undo"); } catch (e) {} return; }
    TRIM.cuts = [];
    TRIMSEL.a = null; TRIMSEL.b = null; try { trimSelUpdate(); } catch (e) {}
    trimRender();
    try { status("Trim undone \u2014 everything restored"); } catch (e) {}
  }
  function trimReset() {
    TRIM.orig = null; TRIM.cuts = []; TRIM.rms = null;
    TRIMSEL.a = null; TRIMSEL.b = null;
    try { trimSelUpdate(); } catch (e) {}
    var c = el("sdrRecWave");
    if (c) c.style.display = "none";
  }
  function trimDraw() {
    var c = el("sdrRecWave");
    if (!c) return;
    if (!TRIM.rms || !TRIM.orig) { c.style.display = "none"; return; }
    c.style.display = "";
    var w = c.clientWidth || 300, h = 34, dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    }
    var g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    var rms = TRIM.rms, m = rms.length, peak = 1;
    for (var i = 0; i < m; i++) if (rms[i] > peak) peak = rms[i];
    var total = TRIM.orig.n || 1, rate = TRIM.orig.rate || 12000;
    for (var x = 0; x < w; x++) {
      var f0 = x / w, f1 = (x + 1) / w;
      var s0 = Math.floor(f0 * total), s1 = Math.max(s0 + 1, Math.floor(f1 * total));
      var cutHere = false;
      for (var ci = 0; ci < TRIM.cuts.length; ci++) {
        var cc = TRIM.cuts[ci];
        if (s0 < cc.b && s1 > cc.a) { cutHere = true; break; }
      }
      var a = Math.floor(f0 * m), b = Math.max(a + 1, Math.floor(f1 * m));
      var v = 0;
      for (var k = a; k < b && k < m; k++) if (rms[k] > v) v = rms[k];
      var bh = Math.max(1, Math.min(h - 2, (v / peak) * (h - 4)));
      g.fillStyle = cutHere ? "rgba(255,95,95,.35)" : "rgba(53,224,255,.75)";
      g.fillRect(x, (h - bh) / 2, 1, bh);
    }
    /* baseline */
    g.fillStyle = "rgba(255,255,255,.10)";
    g.fillRect(0, h / 2, w, 1);
    /* the drag selection */
    if (TRIMSEL.a !== null && TRIMSEL.b !== null && TRIMSEL.a !== TRIMSEL.b) {
      var ta = Math.min(TRIMSEL.a, TRIMSEL.b) / total, tb = Math.max(TRIMSEL.a, TRIMSEL.b) / total;
      var x0 = Math.max(0, ta * w), x1 = Math.min(w, tb * w);
      g.fillStyle = "rgba(255,207,107,.28)";
      g.fillRect(x0, 0, Math.max(1, x1 - x0), h);
      g.fillStyle = "rgba(255,207,107,.95)";
      g.fillRect(x0, 0, 1, h);
      g.fillRect(Math.max(0, x1 - 1), 0, 1, h);
    }
  }
  /* ---- manual trim editing -------------------------------------------------
     Drag across the waveform to mark a range, then Restore it (put audio back that
     the auto pass removed) or Cut it (take a piece out by hand). A simple tap still
     restores the whole shaded gap under your finger. All ranges are kept in
     ORIGINAL-clip coordinates, so restoring half of a gap is exact. */
  var TRIMSEL = { a: null, b: null, drag: false, x0: 0, moved: false };

  function trimPosAt(ev) {
    var c = el("sdrRecWave");
    if (!c || !TRIM.orig) return 0;
    var r = c.getBoundingClientRect();
    var frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / (r.width || 1)));
    return Math.round(frac * TRIM.orig.n);
  }
  function trimSelUpdate() {
    var lbl = el("sdrRecSel");
    if (!lbl) return;
    if (TRIMSEL.a === null || TRIMSEL.b === null || TRIMSEL.a === TRIMSEL.b) {
      lbl.style.display = "none";
      lbl.textContent = "";
      return;
    }
    var rate = (TRIM.orig && TRIM.orig.rate) || 12000;
    var a = Math.min(TRIMSEL.a, TRIMSEL.b), b = Math.max(TRIMSEL.a, TRIMSEL.b);
    lbl.style.display = "";
    lbl.textContent = "selected " + recFmt((b - a) / rate) +
      "  \u00b7  " + recFmt(a / rate) + " \u2192 " + recFmt(b / rate) +
      "   (Restore puts it back \u00b7 Cut removes it)";
  }
  function trimRestoreRange(a, b) {
    if (!TRIM.cuts.length) return false;
    var before = TRIM.cuts.length, out = [];
    TRIM.cuts.forEach(function (c) {
      if (c.b <= a || c.a >= b) { out.push(c); return; }          /* untouched */
      if (c.a < a) out.push({ a: c.a, b: a });                     /* left remains */
      if (c.b > b) out.push({ a: b, b: c.b });                     /* right remains */
    });
    TRIM.cuts = out;
    return TRIM.cuts.length !== before || true;
  }
  function trimCutRange(a, b) {
    if (b - a < 30) return false;
    TRIM.cuts.push({ a: a, b: b });
    return true;
  }
  function trimSelection(dir) {
    if (!TRIM.orig) { try { status("Nothing to edit yet"); } catch (e) {} return; }
    if (TRIMSEL.a === null || TRIMSEL.b === null) {
      try { status("Drag across the waveform first, then press this"); } catch (e) {}
      return;
    }
    var a = Math.min(TRIMSEL.a, TRIMSEL.b), b = Math.max(TRIMSEL.a, TRIMSEL.b);
    var rate = (TRIM.orig && TRIM.orig.rate) || 12000;
    if (b - a < 30) { try { status("That selection is too small"); } catch (e) {} return; }
    if (dir > 0) {
      trimRestoreRange(a, b);
      trimRender();
      try { status("Restored " + recFmt((b - a) / rate) + " of audio"); } catch (e) {}
    } else {
      trimCutRange(a, b);
      trimRender();
      try { status("Cut " + recFmt((b - a) / rate) + " out"); } catch (e) {}
    }
    TRIMSEL.a = null; TRIMSEL.b = null;
    trimSelUpdate();
    trimDraw();
  }
  function trimTapAt(sample) {
    for (var i = 0; i < TRIM.cuts.length; i++) {
      var cc = TRIM.cuts[i];
      if (sample >= cc.a && sample <= cc.b) {
        TRIM.cuts.splice(i, 1);
        trimRender();
        var rate = (TRIM.orig && TRIM.orig.rate) || 12000;
        try { status("Restored a " + recFmt((cc.b - cc.a) / rate) + " gap \u2014 drag to restore only part of it"); } catch (e) {}
        return;
      }
    }
    try { status("Drag across the waveform to select, then Restore or Cut"); } catch (e) {}
  }
  function trimPointerDown(ev) {
    if (!TRIM.orig) return;
    TRIMSEL.drag = true; TRIMSEL.moved = false;
    TRIMSEL.a = trimPosAt(ev); TRIMSEL.b = TRIMSEL.a; TRIMSEL.x0 = ev.clientX;
    try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch (e) {}
    ev.preventDefault();
  }
  function trimPointerMove(ev) {
    if (!TRIMSEL.drag) return;
    if (Math.abs(ev.clientX - TRIMSEL.x0) > 3) TRIMSEL.moved = true;
    TRIMSEL.b = trimPosAt(ev);
    trimDraw();
    trimSelUpdate();
  }
  function trimPointerUp(ev) {
    if (!TRIMSEL.drag) return;
    TRIMSEL.drag = false;
    if (!TRIMSEL.moved) {
      var at = trimPosAt(ev);
      TRIMSEL.a = null; TRIMSEL.b = null;
      trimSelUpdate();
      trimTapAt(at);
      trimDraw();
      return;
    }
    trimDraw();
    trimSelUpdate();
  }

  function trimClick(ev) {
    if (!TRIM.orig || !TRIM.cuts.length) return;
    var c = el("sdrRecWave");
    var r = c.getBoundingClientRect();
    var frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / (r.width || 1)));
    var at = frac * TRIM.orig.n;
    for (var i = 0; i < TRIM.cuts.length; i++) {
      var cc = TRIM.cuts[i];
      if (at >= cc.a && at <= cc.b) {          /* tap a gap -> put that piece back */
        TRIM.cuts.splice(i, 1);
        trimRender();
        try { status("Restored a " + recFmt((cc.b - cc.a) / (TRIM.orig.rate || 12000)) + " gap"); } catch (e) {}
        return;
      }
    }
    try { status("Tap a shaded gap to put it back"); } catch (e) {}
  }

  /* Drop the opened file (and, if there is no file, the recording) so the recorder
     goes back to listening to the radio. */
  function recClear() {
    try { recStopPlay(); } catch (e) {}
    var had = REC.fileBuf ? String(REC.file || "opened file") : (REC.n ? "the recording" : "");
    REC.fileBuf = null; REC.file = null; REC.playBuf = null;
    REC.chunks = []; REC.n = 0; REC.rate = 0;
    REC.playingLabel = "";
    try { recTxtHide(); } catch (e) {}
    try { trimReset(); } catch (e) {}
    try { recLevel(0); } catch (e) {}
    recPaint();
    try { status(had ? ("Cleared " + had + " - ready to record the radio") : "Recorder already empty"); } catch (e) {}
  }
  function recStopPlay() {
    recStopSrc();
    REC.playing = false; REC.paused = false; REC.playOffset = 0;
    recRestoreGain(); recPlayClockStop(); recUi(); recPaint();
    try { status("Stopped"); } catch (e) {}
  }
  function recPlay() {
    /* resume inside the click: after a promise the browser no longer counts this as
       a user gesture and the context can refuse to start */
    try { var _c0 = recCtx(); if (_c0 && _c0.state === "suspended") _c0.resume(); } catch (e) {}
    /* a NEW recording always wins over a file you opened earlier - otherwise the
       opened file stays stuck in the player and the radio takes you back to it */
    if (!REC.n && REC.fileBuf) { REC.playBuf = REC.fileBuf; REC.playingLabel = REC.file || "file"; recPlayAt(0); return; }
    if (!REC.n) { try { status("Nothing recorded yet"); } catch (e) {} return; }
    var ctx = recCtx();
    if (!ctx) { try { status("No audio engine available"); } catch (e) {} return; }
    recWavBlob().arrayBuffer().then(function (ab) {
      return new Promise(function (res, rej) {
        try { ctx.decodeAudioData(ab, res, rej); } catch (e) { rej(e); }
      });
    }).then(function (buf) {
      REC.playBuf = buf; REC.playingLabel = "recording";
      recPlayAt(0);
    }).catch(function (e) { try { status("Playback failed: " + ((e && e.message) || e)); } catch (e2) {} });
  }
  /* Open a WAV/MP3 from disk and play it right here. */
  function recOpen() {
    try { ledFlash("sdrRecOpen"); } catch (e) {}
    var inp = document.createElement("input");
    inp.type = "file";
    inp.accept = "audio/*,.wav,.mp3,.ogg,.m4a";
    inp.style.display = "none";
    inp.onchange = function () {
      try { var _c1 = recCtx(); if (_c1 && _c1.state === "suspended") _c1.resume(); } catch (e) {}
      var f = (inp.files && inp.files[0]);
      if (!f) return;
      var ctx = recCtx();
      if (!ctx) { try { status("No audio engine available"); } catch (e) {} return; }
      f.arrayBuffer().then(function (ab) {
        return new Promise(function (res, rej) {
          try { ctx.decodeAudioData(ab, res, rej); } catch (e) { rej(e); }
        });
      }).then(function (buf) {
        REC.fileBuf = buf; REC.file = f.name; REC.playBuf = buf; REC.playingLabel = f.name;
        recPaint();
        recPlayAt(0);
      }).catch(function (e) {
        try { status("Could not open that file: " + ((e && e.message) || e)); } catch (e2) {}
      });
    };
    document.body.appendChild(inp);
    inp.click();
  }
  function recStamp() {
    var d = new Date(), p2 = function (x) { return (x < 10 ? "0" : "") + x; };
    return d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + "-" +
           p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  }
  /* ---- recorder -> text ---------------------------------------------------
     The recorder already holds a WAV (or an opened file). Whisper runs on the
     house server; the page cannot call it directly (no CORS), so the bytes go to
     the PC data service which does the multipart POST. Multilingual. */
  function recBufToWav(buf) {
    var data = buf.getChannelData(0), rate = Math.round(buf.sampleRate), n = data.length;
    var ab = new ArrayBuffer(44 + n * 2), dv = new DataView(ab);
    var wr = function (o, str) { for (var i = 0; i < str.length; i++) dv.setUint8(o + i, str.charCodeAt(i)); };
    wr(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); wr(8, "WAVE"); wr(12, "fmt ");
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    wr(36, "data"); dv.setUint32(40, n * 2, true);
    var out = new Int16Array(ab, 44);
    for (var i = 0; i < n; i++) { var v = data[i]; v = v < -1 ? -1 : (v > 1 ? 1 : v); out[i] = v < 0 ? v * 32768 : v * 32767; }
    return new Blob([ab], { type: "audio/wav" });
  }
  /* ---- transcript tools: copy / share / clear ----------------------------- */
  function recTxtSet(txt) {
    var w = el("sdrRecTxtWrap"), t = el("sdrRecTxt"), note = el("sdrTxtNote");
    if (w) w.style.display = "";
    if (t) t.textContent = txt || "";
    if (note) note.textContent = "";
  }
  function recTxtHide() {
    var w = el("sdrRecTxtWrap"), t = el("sdrRecTxt"), note = el("sdrTxtNote");
    if (t) t.textContent = "";
    if (w) w.style.display = "none";
    if (note) note.textContent = "";
  }
  function recTxtNoteMsg(msg) {
    var note = el("sdrTxtNote");
    if (!note) return;
    note.textContent = msg;
    setTimeout(function () { try { if (note.textContent === msg) note.textContent = ""; } catch (e) {} }, 2500);
  }
  function recTxtFallbackCopy(txt) {
    try {
      var ta = document.createElement("textarea");
      ta.value = txt;
      ta.setAttribute("style", "position:fixed;left:-9999px;top:0");
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      recTxtNoteMsg("copied \u2713");
    } catch (e) { recTxtNoteMsg("copy failed"); }
  }
  function recTxtCopy() {
    var t = el("sdrRecTxt");
    var txt = t ? t.textContent : "";
    if (!txt || !txt.length) { recTxtNoteMsg("nothing to copy"); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { recTxtNoteMsg("copied \u2713"); },
        function () { recTxtFallbackCopy(txt); });
    } else recTxtFallbackCopy(txt);
  }
  function recTxtShare() {
    var t = el("sdrRecTxt");
    var txt = t ? t.textContent : "";
    if (!txt || !txt.length) { recTxtNoteMsg("nothing to share"); return; }
    if (navigator.share) {
      navigator.share({ title: "WorldRadio transcript", text: txt })
        .then(function () { recTxtNoteMsg("shared \u2713"); },
              function () { /* dismissed - say nothing */ });
      return;
    }
    /* no share sheet on this platform: offer a Save-As for a .txt file */
    var name = "WorldRadio-transcript-" + recStamp() + ".txt";
    recTxtNoteMsg("saving\u2026");
    fetch("http://127.0.0.1:8771/api/text/save", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name, text: txt, ask: true })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) recTxtNoteMsg("saved: " + j.path);
      else if (j && j.cancelled) recTxtNoteMsg("cancelled");
      else recTxtNoteMsg("save failed: " + ((j && j.error) || "unknown"));
    }).catch(function (e) { recTxtNoteMsg("save failed: " + e.message); });
  }

  function recTranscribe() {
    var blob = null;
    if (REC.n) blob = recWavBlob();
    else if (REC.fileBuf) blob = recBufToWav(REC.fileBuf);
    if (!blob) { recTxtSet("Record something (or open a file) first, then press Text."); return; }
    recTxtSet("Transcribing \u2026 (a few seconds)");
    blob.arrayBuffer().then(function (ab) {
      var bytes = new Uint8Array(ab), bin = "";
      for (var i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return fetch("http://127.0.0.1:8771/api/transcribe", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ b64: btoa(bin) })
      });
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) recTxtSet((j.text && j.text.length) ? j.text : "(no speech recognised)");
      else recTxtSet("Transcription failed: " + ((j && j.error) || "unknown") +
        "  \u2014 the transcriber is on 192.168.1.135:9000");
    }).catch(function (e) {
      recTxtSet("Transcription failed: " + e.message +
        "  \u2014 is the PC data service (port 8771) running?");
    });
  }

  function recSave() {
    try { ledFlash("sdrRecSave"); } catch (e) {}
    if (!REC.n) {
      try { status(REC.fileBuf ? "That is an opened file - Save writes your own recording"
                               : "Nothing recorded yet"); } catch (e) {}
      return;
    }
    var name = "WorldRadio-" + recStamp() + ".wav";
    var fr = new FileReader();
    fr.onload = function () {
      var b64 = String(fr.result || "");
      b64 = b64.indexOf(",") >= 0 ? b64.split(",")[1] : b64;
      if (window.Bridge && Bridge.saveFileB64) { try { Bridge.saveFileB64(name, b64); return; } catch (e) {} }
      fetch("http://127.0.0.1:8771/api/rec/save", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name, b64: b64, ask: true })
      }).then(function (r) { return r.json(); }).then(function (j) {
        try {
          if (j && j.ok) status("Saved: " + j.path);
          else if (j && j.cancelled) status("Save cancelled");
          else status("Save failed: " + ((j && j.error) || "unknown"));
        } catch (e) {}
      }).catch(function (e) { try { status("Save failed: " + e.message); } catch (e2) {} });
    };
    fr.readAsDataURL(recWavBlob());
  }

  /* Decoded PCM, scheduled back-to-back at the MEASURED stream rate. */
  function pushAudio(i16, rate) {
    /* Impulse noise blanker first, so it cleans everything downstream (sound + CW) */
    if (S.nb) { try { applyNb(i16, rate || S.rate || 12000); } catch (e) {} }
    /* CW audio filter: a narrow time-domain bandpass locked to the LIVE auto-tuned
       tone. Runs before both the speaker and the Morse decoder so it clears band
       noise on both. It follows the tone the decoder actually locked onto (not a
       fixed 650 Hz guess), which is what makes it audible instead of cutting out. */
    var _isCw = !!S.cwAuto || /cw/i.test(S.mode || "");
    if (S.cwFilt && _isCw) { try { applyCwFilt(i16, rate || S.rate || 12000); } catch (e) {} }
    /* Notch filter - kills one offending tone on any mode, after bandpass/blanker */
    if (S.notch) { try { applyNotch(i16, rate || S.rate || 12000); } catch (e) {} }
    /* CW is analog: feed the client-side Morse decoder the same demodulated PCM */
    if (i16 && i16.length && S.cwAuto) {
      try { CW_DEC.feed(i16, rate || S.rate || 12000); } catch (e) {}
    }
    /* Deep neural denoiser (RNNoise). Runs AFTER the light blanker/filters so it
       cleans whatever remains; its output is 48 kHz PCM. When active we replace
       i16/rate with the denoised stream before scheduling. */
    if (rnActive()) {
      try {
        var _rn = applyRN(i16, rate || S.rate || 12000);
        if (_rn) { i16 = _rn.pcm; rate = _rn.rate; }
      } catch (e) { /* RNNoise fault - fall through to raw audio */ }
    }
    /* recorder taps the finished audio - what he hears is what gets saved */
    if (REC.on && i16 && i16.length) { try { recAppend(i16, rate || S.rate || 12000); } catch (e) {} }
    if (!S.playing || !S.audioCtx || !i16.length) return;
    if (S.audioCtx.state !== "running") {      /* blocked: say so instead of silently dropping */
      dbg.blocked = (dbg.blocked || 0) + 1;
      audioHint();
      return;
    }
    var ctx = S.audioCtx;
    var n = i16.length;
    var useRate = rate || S.rate || 12000;
    var b = ctx.createBuffer(1, n, useRate);
    var ch = b.getChannelData(0);
    for (var i = 0; i < n; i++) ch[i] = (i16[i] + 0.5) / 32768;
    var src = ctx.createBufferSource();
    src.buffer = b;
    if (gainNode) src.connect(gainNode); else src.connect(ctx.destination);

    var now = ctx.currentTime;
    /* Only re-prime when the queue has genuinely run dry. The old test fired
       whenever the lead fell under 50 ms and every re-prime jumped the clock
       150 ms forward - a hole in the audio 20+ times a second. That WAS the
       chop. A 220 ms lead absorbs normal network jitter. */
    if (S.nextPlay < now) S.nextPlay = now + 0.22;
    src.start(S.nextPlay);
    dbg.pushed = (dbg.pushed || 0) + 1;        /* buffers actually scheduled to play */
    dbg.pushedSamples = (dbg.pushedSamples || 0) + n;
    /* tone + level tracking: zero-crossing rate is a cheap bandwidth proxy, so a
       mid-listen change of "filter" (tone) shows up here as a step */
    var zc = 0, sq = 0, prev = 0;
    for (var z = 0; z < n; z++) { var v2 = ch[z]; sq += v2 * v2; if ((v2 >= 0) !== (prev >= 0)) zc++; prev = v2; }
    dbg.zc = (dbg.zc || 0) + zc; dbg.zcN = (dbg.zcN || 0) + n;
    dbg.pcmPow = (dbg.pcmPow || 0) + sq; dbg.pcmN = (dbg.pcmN || 0) + n;
    S.nextPlay += b.duration;
    if (S.nextPlay - now > 1.5) S.nextPlay = now + 0.22;
  }

  /* -------------------------------------------------------- tune / mode */
  function setFreq(hz, fromUser) {
    if (!isFinite(hz) || hz < 1000 || hz > 20000000000) return;
    var _oldF = S.freq;
    S.freq = Math.round(hz);
    /* activity: log genuine tune events (throttled so a drag doesn't spam) */
    if (fromUser && (Math.abs(_oldF - S.freq) > 1)) {
      var _now = Date.now();
      if (!S._logLastFreq || _now - S._logLastFreq > 2500) {
        S._logLastFreq = _now;
        try { logW("info", "Tuned → " + (S.freq / 1000).toFixed(3) + " kHz" + (S.mode ? " (" + S.mode + ")" : ""), "tune"); } catch (e) {}
      }
    }
    /* the display window follows the finger instantly: the band data is already here,
       so scrolling inside it costs nothing and never waits for the radio. This must
       update on EVERY move - gate the radio message, not the display, or the picture
       only advances at the throttle rate and feels laggy/jumpy. */
    if (fromUser) { S.userTuneAt = Date.now(); }
    S.visCenter = S.freq;      /* always track the dial, even off-throttle moves */
    drawFreq();
    drawScale();
    try { updateBandLabel(); } catch (e) {}
    scheduleDisplay();
    try { localStorage.setItem("sdr_freq", S.freq); } catch (e) {}
    if (fromUser) {
      if (S.proto === "kiwi") kiwiTune();
      else {
        /* INSTANT inside the delivered frame. drawC stays the receiver's real centre
           (where the FFT data physically is - it advances when the receiver confirms).
           The visible slice is centred on the DIAL, so as your finger slides within
           the delivered bandwidth the line pans across data that is ALREADY there -
           it follows the finger with zero radio round-trip, no lag. On release a
           deferred setfrequency flushes so the tuner recentres and the frame follows.
           Do NOT optimistically move drawC to the dial: that collapses the pan
           offset to zero and the line only advances when new FFTs arrive = the lag. */
        S.expectCenter = S.freq;
        /* NOTE: S.center is NOT overwritten here - it stays the receiver's REAL
           centre so sliceOffsetBins() can pan the visible window across the
           received frame while the finger moves. Setting S.center = S.freq made
           the pan offset always zero and the picture only jumped when the real
           tuner confirmed on release. visCenterHz() follows the finger; the
           received frame (S.lastFft) is centred on S.center; the offset between
           the two slides the window live. The radio itself is moved either by
           the per-step dspcontrol (per-client, instant) or by the deferred
           setfrequency flush on pointer-up. */
        /* DURING A DRAG: tune this client's demodulator by offset (instant, private,
           per-client) to carry the audio - so within the delivered band every
           listener keeps their OWN frequency and their needle does NOT move. BUT
           when the dial reaches the edge of the delivered frame (there is no more
           data / audio left there), a throttled setfrequency rolls the whole band
           forward to the dial so the waterfall stays CONTINUOUS - hit the edge and
           it keeps going into the next chunk, instead of stopping dead at the
           frame wall. In-band tuning never yanks a neighbour; only leaving the
           delivered band moves the shared tuner. */
        var centreHz = (S.center || S.freq || 0);
        var offHz = Math.round(S.freq - centreHz);
        send({ type: "dspcontrol", params: dspAtOffset(offHz) });
        /* roll the band at the delivered-frame edge (throttled, ~ whole half-frame
           before it fires so in-band tuning stays quiet) */
        var bwHz = (S.bw || 0);
        if (bwHz && Math.abs(offHz) >= (bwHz / 2) * 0.94) {
          var tNow = Date.now();
          if ((tNow - (S.lastEdgeRollAt || 0) > 200) && (S.lastEdgeRollFreq === null || S.freq !== S.lastEdgeRollFreq)) {
            S.lastEdgeRollAt = tNow; S.lastEdgeRollFreq = S.freq;
            send({ type: "setfrequency", params: freqParams(S.freq) });
            send({ type: "dspcontrol", params: dspParams(S.freq) });
          }
        }
        S.dragLive = true;
      }
    }
  }

  function nudge(dir) { setFreq(S.freq + dir * S.step, true); }

  /* modes are identified by the ID the receiver uses (nfm, wfm, lsb...), while
     the button shows the friendly name. */
  var RDS_MODES = { wfm: 1, nfm: 1 };      /* demods that carry RDS/service text. AM has NO RDS in practice (it's an FM subcarrier) - showing a forever-"waiting" card on AM just confused things, so AM is deliberately excluded. */
  /* Build a per-client dspcontrol payload tuned to a given offset from the current
     tuner centre, preserving the active mode/filter/secondary decoder. Used by the
     LIVE drag path (offset = dial - centre, so the audio follows the finger) and by
     in-frame release (same offset, so it does NOT snap back to the old station).
     dspParams() is the "land the demod at 0" twin for when the tuner itself moves. */
  /* Resolve the primary modulator for a digimode. OpenWebRX sends a digimode as
     `secondary_mod` riding on an analog `mod`. Digimodes whose underlying is
     "empty" (cwskimmer, rttyskimmer) ride on the receiver's built-in EmptyMode
     demodulator - its official client sends mod:"empty", and sending "am" here
     is exactly why the skimmer read as plain AM on the mode display. Verified
     live against the receiver: mod:"empty" + secondary_mod:"cwskimmer" is
     accepted and streams decode output. */
  /* Is this mode a SECONDARY decoder rather than a modulator? The receiver raises
     "unsupported demodulator: <id>" and drops the whole demod chain if a digimode is
     sent as `mod` - which is exactly what killed the transcriber. Never guess from
     the mode list being loaded: an id we do not recognise as analog is a decoder. */
  var ANALOG_IDS = /^(am|sam|nfm|fm|wfm|lsb|usb|cw|rtty|dig|empty|am-sync|ssb)$/i;
  function isDigiLike(mode) {
    var dm = S.allModes && S.allModes[mode];
    if (dm) return dm.type === "digimode";
    return !ANALOG_IDS.test(String(mode || ""));
  }
  function primaryFor(mode) {
    if (!mode) return "usb";
    var m = String(mode).toLowerCase();
    if (m === "wfm") return "wfm";
    if (m === "fm") {
      /* Honor the SERVER's own id: some receivers report FM as "fm" and want it
         sent as "fm"; OpenWebRX reports "nfm" and wants that. Only fall back to
         "nfm" when the server does not offer "fm". This is why FM stayed on AM
         against remote servers that list "fm". */
      var hasF = S.allModes && S.allModes["fm"];
      if (hasF && hasF.type !== "digimode") return "fm";
      return "nfm";
    }
    if (!isDigiLike(m)) return m;
    var dm = S.allModes && S.allModes[m];
    if (dm) { var p = digiPrimary(dm); if (p) return p; }
    if (S.lastAnalog && !isDigiLike(S.lastAnalog)) return S.lastAnalog;
    return "usb";
  }
  function digiPrimary(dm) {
    /* A digimode runs as secondary_mod on top of an ANALOG modulator. Some of them
       accept several (Speech: am, sam, nfm, wfm, lsb, usb) - and taking the first
       entry unconditionally is why picking Speech while listening on USB or LSB
       snapped the receiver to AM. Keep the mode he is already on whenever the
       digimode supports it, otherwise fall back to its first choice. */
    var list = (dm && dm.underList && dm.underList.length) ? dm.underList
             : (dm && dm.under ? [dm.under] : []);
    if (!list.length) return "empty";
    if (list.length === 1) return list[0] === "empty" ? "empty" : list[0];
    var cur = S.lastAnalog;
    if (cur && list.indexOf(cur) >= 0) return cur;      /* stay put */
    var pick = list[0];
    return (pick && pick !== "empty") ? pick : "empty";
  }
  function dspAtOffset(offHz) {
    var isDigi = isDigiLike(S.mode);
    var primary = primaryFor(S.mode) || "usb";
    var p = { mod: primary, offset_freq: (offHz === 0) ? 0 : Math.round(offHz || 0) };
    if (isDigi) p.secondary_mod = S.mode;   /* run the decoder on the analog base */
    else if (RDS_MODES[S.mode]) p.secondary_mod = "rds";
    var bpk = bpKey(primary);
    if (bpk && S.modeBp[bpk]) { p.low_cut = S.modeBp[bpk].low_cut; p.high_cut = S.modeBp[bpk].high_cut; }
    else { var bd = bpFor(primary); if (bd) { p.low_cut = bd.lo; p.high_cut = bd.hi; } }
    return p;
  }
  function dspParams(targetTo, prevMode) {    /* offset_freq is where the DEMODULATOR sits inside the passband, and the
       receiver keeps its last value if you never send one. Leave it out and the
       demod can sit off to the side: the spectrum and waterfall still show the
       signal (they are drawn around the centre frequency) while the audio is
       nothing but noise. A receiver whose profile happens to hold offset 0 works
       fine, which is why this only bites on some servers. The app always
       re-centres on tune, so the demod belongs at 0.
       `targetTo` = the frequency the receiver is ABOUT to centre on (a tuner move
       in flight). Compute the offset against that so the demod lands exactly on
       the dial instead of carrying the old centre's offset. */
    /* digital modes are secondary: we keep the underlying analog modulator and
       ask the receiver to run the digital decoder on top of it (same as its own
       client does via secondary_mod). */
    var isDigi = isDigiLike(S.mode);
    var primary = primaryFor(S.mode);
    if (!primary) primary = "usb";
    /* where the demodulator sits: ALWAYS at the tuner centre (offset 0). The radio
       is steered to the dial with setfrequency (the magic key moves the real
       tuner), so the demod belongs at centre = exactly on the dial. Sending a live
       per-client offset AT THE SAME TIME as setfrequency is what made it land
       off-frequency: when the tuner moved but the offset was computed against the
       old centre, the demod sat on dial + residual - jumpy, and you had to tap the
       waterfall to bring it back on centre. One steering signal only. */
    var p = { mod: primary, offset_freq: 0 };
    if (isDigi) p.secondary_mod = S.mode;  /* run the digital decoder on the analog base */
    /* Only clear a stale decoder when coming FROM a digimode. When switching
       between ANALOG modes (AM <-> FM <-> WFM etc.) the server may reject the
       whole dspcontrol if it contains secondary_mod:"", and FM/WFM would never
       take effect — the audio stays on the old demodulator (AM). */
    else if (prevMode && isDigiLike(prevMode)) p.secondary_mod = "";
    /* A decoder is not an ear. Each decoded mode declares the passband it needs
       (VDL2 -12.5..+12.5 kHz, ACARS -6..+6 kHz, FT8 0..3 kHz) and ADSB declares a
       2.4 MHz IF. Sending the ANALOG base's filter instead hands the decoder a
       narrow sliver of the signal, so it hears nothing and reports nothing - which
       is why VDL2/ACARS looked dead while FT8 (already ~3 kHz) worked. */
    var digiDesc = isDigi ? (S.allModes && S.allModes[S.mode]) : null;
    var bpk = bpKey(isDigi ? S.mode : S.mode);
    if (isDigi && !(bpk && S.modeBp[bpk])) bpk = bpKey(primary);   /* fall back to the analog base */
    var bpsrc = isDigi ? S.mode : S.mode;
    if (bpk && S.modeBp[bpk]) { p.low_cut = S.modeBp[bpk].low_cut; p.high_cut = S.modeBp[bpk].high_cut; }
    else if (!bpk || !S.modeBp[bpk]) { var bd = bpFor(isDigi ? primary : bpsrc); if (bd) { p.low_cut = bd.lo; p.high_cut = bd.hi; } }
    /* NOTE: do not send if_rate or squelch here. dspcontrol only accepts a fixed
       set of property names (offset_freq, center_freq, low_cut, high_cut, mod,
       secondary_mod, squelch_level, ...); an unknown key makes the receiver throw
       KeyError and drop the whole request. These decoders force their own IF rate
       anyway (dumpvdl2 105 kHz, dump1090 2.4 MHz) and do not support squelch. */
    return p;
  }

  /* keep the "more" dropdown showing the active mode when it lives in there */
  function setModeSel() {
    /* When the active mode is one of the "more" entries, the dropdown must SHOW it
       (selected option text) and look active, so you can see what you picked;
       back on a primary mode it falls back to the "more\u2026" placeholder. */
    var sel = el("sdrModeMore");
    if (sel && sel.options) {
      var inList = false;
      for (var i = 0; i < sel.options.length; i++) if (sel.options[i].value === S.mode) inList = true;
      sel.value = inList ? S.mode : "";
      if (inList) sel.classList.add("on"); else sel.classList.remove("on");
    }
    /* the DIG dropdown: show the active digimode (and look active), otherwise
       fall back to the DIG placeholder */
    var dig = el("sdrDIG");
    if (dig && dig.options) {
      var inDig = false;
      for (var i = 0; i < dig.options.length; i++) if (dig.options[i].value === S.mode) inDig = true;
      dig.value = inDig ? S.mode : "";
      if (inDig) dig.classList.add("on"); else dig.classList.remove("on");
    }
  }


  /* ---- status strip: NB / NR / DNR / notch / mode / bandwidth above the frequency numbers ---- */
  function updateStatus() {
    var on = !!S.connected;
    var nb = !!S.nb;
    var nr = !!S.nr;
    var mode = String(S.mode || "").toUpperCase() || "—";
    var bc = bandCuts();
    var bw = bc ? (Math.round(bc.lo / 100) / 10) + " / " + (Math.round(bc.hi / 100) / 10) + " kHz" : "— / — kHz";
    function pill(id, lit, active) {
      var e = el(id);
      if (!e) return;
      e.textContent = lit;
      e.className = "st-pill" + (active ? " on" : "");
    }
    pill("stNb", "NB", on && nb);
    pill("stNr", "NR", on && nr);
    /* Deep noise reduction (RNNoise) is a local DSP flag - show it whenever it is on, independent of the receiver's NR */
    pill("stDNR", "DNR", on && !!S.rn);
    /* Notch - show it when on */
    pill("stNt", "NT", on && !!S.notch);
    pill("stMode", mode, on);
    pill("stBw", bw, on);
  }

  function setMode(m, fromUser) {
    m = String(m || "").toLowerCase();
    if (!m) return;
    /* remember the analog mode, so a digimode picked afterwards can ride on it */
    try {
      var _dmNow = S.allModes && S.allModes[m];
      if (!_dmNow || _dmNow.type !== "digimode") S.lastAnalog = m;
    } catch (e) {}    /* Speech runs as a service on the receiver: follow its transcript feed only
       while it is the selected mode. */
    try { if (/speech|transcri/i.test(m)) spStart(); else spStop(); } catch (e) {}
    var _oldM = S.mode;
    S.mode = m;
    /* The client-side Morse decoder drives the ANALOG "cw" mode (a keyed beat tone
       in the audio stream). CW-variant DIGIMODES - cwskimmer, cwdecoder, rttyskimmer -
       are server decoders: their text arrives as secondary_demod messages, and
       arming the local tone decoder on them just shows a stuck "CW · tuning…" and
       double-decodes. Only plain analog cw (and nothing else) arms the client
       decoder. */
    var dm0 = S.allModes && S.allModes[m];
    var isDigi = !!(dm0 && dm0.type === "digimode");
    var isCW = (m === "cw" || /^cw-/.test(m)) && !isDigi;
    S.cwAuto = isCW;
    if (CW_DEC) {
      if (isCW) { CW_DEC.reset(); try { var _t=el("sdrDecTitle"); if(_t) _t.textContent = "CW · tuning…"; } catch(e){} }
    }
    syncDecPanel();   /* hides on voice modes, shows on CW/digi */
    if (fromUser && _oldM && _oldM !== m) { try { logW("info", "Mode → " + m.toUpperCase(), "mode"); } catch (e) {} }
    var box = el("sdrModes");
    if (box) {
      box.querySelectorAll(".smode").forEach(function (b) {
        b.classList.toggle("on", b.dataset.m === m);
        b.classList.toggle("off", !S.connected);
      });
    }
    /* also sync the in-frame mode buttons (analog + digital) */
    var inFrame = document.querySelectorAll(".sdr-modebtn");
    for (var _i = 0; _i < inFrame.length; _i++) {
      inFrame[_i].classList.toggle("on", inFrame[_i].dataset.mode === m.toUpperCase() || inFrame[_i].dataset.mode === m);
      inFrame[_i].classList.toggle("off", !S.connected);
    }
    var digBox = el("sdrDigBtns");
    if (digBox) {
      var digSel = digBox.querySelector("#sdrDigSel");
      if (digSel) digSel.value = (digSel.querySelector('option[value="' + m + '"]') ? m : "");
    }
    setModeSel();
    try { localStorage.setItem("sdr_mode", m); } catch (e) {}
    if (fromUser) {
      if (S.proto === "kiwi") { kiwiTune(); }
      else send({ type: "dspcontrol", params: dspParams(undefined, _oldM) });
    }
    updateStatus();
  }
  /* expose setMode globally so the in-frame mode buttons can call it */
  try { window.setMode = setMode; } catch (e) {}

  function setModes(list) {
    var box = el("sdrModes");
    var norm = [];
    (Array.isArray(list) ? list : []).forEach(function (x) {
      if (typeof x === "string") {
        norm.push({ id: x.toLowerCase(), name: x.toUpperCase(), bp: null, type: "analog", under: null });
      } else if (x && (x.modulation || x.mod)) {
        /* keep every mode - analog ones drive as the primary demodulator,
           digital ones are sent as secondary_mod on their underlying analog */
        var id = String(x.modulation || x.mod).toLowerCase();
        /* The server's own type decides the driving model, exactly like its own
           client: type "analog" -> sent as the primary modulator (this includes
           the digital-VOICE modes dmr/dstar/ysf/nxdn/p25/m17/freedv, which the
           server reports as analog because the demodulator itself is analog),
           type "digimode" -> sent as secondary_mod on an underlying analog. */
        var type = x.type || "analog";
        var underList = (Array.isArray(x.underlying) && x.underlying.length) ? x.underlying.slice() : [];
        var under = underList.length ? underList[0] : null;
        norm.push({ id: id, name: String(x.name || id).toUpperCase(), bp: x.bandpass || null, type: type, under: under, underList: underList, req: x.requirements || [],
                    ifr: x.ifRate || 0, sq: x.squelch !== false });
      }
    });
    if (!norm.length) norm = FALLBACK_MODES.map(function (p) { return { id: p[1], name: p[0], bp: null, type: "analog", under: null }; });

    S.modeBp = {};
    norm.forEach(function (m) { if (m.bp) S.modeBp[m.id] = m.bp; });
    S.allModes = {};                                   /* mode id -> {name,type,under} */
    S.modeIf = {};                                     /* mode id -> declared IF rate (ADSB 2.4 MHz) */
    norm.forEach(function (m) {
      S.allModes[m.id] = { name: m.name, type: m.type, under: m.under, underList: m.underList || [], ifr: m.ifr || 0, sq: m.sq !== false };
      if (m.ifr) S.modeIf[m.id] = m.ifr;
    });

    var prim = [], more = [], digi = [];
    /* Mode IDs the server reports as analog but are really digital decoders
       (digital voice runs on an analog demodulator). Treat them as digimodes
       so they show in the DIG section alongside FT8/CW/etc. We also match on
       the mode NAME because some servers send "DMR" / "D-Star" / etc. as the
       name while the ID is something else. */
    var DIGI_IDS = { dmr:1,dstar:1,nxdn:1,p25:1,m17:1,freedv:1,pocsag:1,ysf:1,
                     ft8:1,ft4:1,jt65:1,rtty:1,psk31:1,sstv:1,aprs:1,
                     cwskimmer:1,cwdecoder:1,rttyskimmer:1,fsq:1,olivia:1,
                     contestia:1,dominoex:1,mfsk16:1,mfsk32:1,mfsq:1 };
    var DIGI_NAME = /^(dmr|d.?star|nxdn|p25|m17|freedv|pocsag|ysf|ft8|ft4|jt65|rtty|psk31|sstv|aprs|cwskimmer|cwdecoder|rttyskimmer|fsq|olivia|contestia|dominoex|mfsk)/i;
    norm.forEach(function (m) {
      var isDigi = (m.type === "digimode") || DIGI_IDS[m.id] || DIGI_NAME.test(m.name || "");
      if (isDigi) digi.push(m);
      else (PRIMARY_MODES.indexOf(m.id) >= 0 ? prim : more).push(m);
    });
    function ord(m) {                     /* \"|| 9\" would turn AM's 0 into 9 */
      var v = PRIMARY_ORDER[m.id];
      return v === undefined ? 9 : v;
    }
    prim.sort(function (a, b) {
      var d = ord(a) - ord(b);
      return d || a.name.localeCompare(b.name);
    });

     var avail = {}; norm.forEach(function (m) { avail[m.id] = m; });
     var assumeAll = norm.length === 0;
     var h = PRIMARY_MODES.map(function (id) {
      return '<button type="button" class="smode' + (avail[id] ? "" : assumeAll ? "" : " na") +
             (avail[id] && avail[id].id === S.mode ? " on" : "") +
             (S.connected ? "" : " off") + '" data-m="' + id + '"' + (avail[id] ? "" : assumeAll ? "" : " disabled") + '>' + (avail[id] ? avail[id].name : id.toUpperCase()) + "</button>";
     }).join("");
    if (more.length) {
      h += '<select id="sdrModeMore" class="sdr-more" title="more modes">' +
           '<option value="">more\u2026</option>' +
           more.map(function (m) {
             return '<option value="' + m.id + '"' + (m.id === S.mode ? " selected" : "") +
                    ">" + m.name + "</option>";
           }).join("") + "</select>";
    }
    if (digi.length) {
      h += '<select id="sdrDIG" class="sdr-more dig" title="digital decoders">' +
           '<option value="">DIG…</option>' +
           digi.map(function (m) {
             return '<option value="' + m.id + '"' + (m.id === S.mode ? " selected" : "") +
                    ">" + m.name + "</option>";
           }).join("") + '</select>';
    }
    /* digital modes live in ONE dropdown in the frequency frame - not a row
       of buttons, which crowds the bar */
    var digBox2 = el("sdrDigBtns");
    if (digBox2) {
      digBox2.innerHTML = '<select id="sdrDigSel" class="sdr-more dig" title="digital decoders">' +
           '<option value="">DIG…</option>' +
           digi.map(function (m) {
             return '<option value="' + m.id + '"' + (m.id === S.mode ? " selected" : "") +
                    ">" + m.name + "</option>";
           }).join("") + '</select>';
      var digSel = digBox2.querySelector("#sdrDigSel");
      if (digSel) {
        digSel.onchange = function () {
          if (this.value) setMode(this.value, true);
        };
      }
    }
    try { dbg("modes -> buttons: " + prim.map(function (m) { return m.id; }).join(",") +
              " | dropdown: " + more.map(function (m) { return m.id; }).join(",")); } catch (e) {}
    if (box) box.innerHTML = h;
    if (box) box.querySelectorAll(".smode").forEach(function (b) {
      b.onclick = function () { setMode(b.dataset.m, true); };
    });
    if (box) {
      var sel = box.querySelector(".sdr-more");
      if (sel) {
        sel.onchange = function () {
          if (this.value) setMode(this.value, true);
        };
      }
      var dig = box.querySelector(".sdr-more.dig");
      if (dig) {
        dig.onchange = function () {
          if (this.value) setMode(this.value, true);
        };
      }
    }
    setModeSel();
  }

  /* OpenWebRX's own client sends selectprofile with just the id, and its profile
     id already carries "sdr|profile". We send the id verbatim. When the server
     omits center_freq, derive a dial centre from the band name so the display
     still moves the moment you pick it. */
  /* Ham bands by nominal wavelength -> a dial frequency INSIDE the band.
     The old code read the number in a label like "40m" as MEGAHERTZ, so picking
     the 40 m profile put the dial on 40 MHz (a band that does not exist) instead
     of 7.1 MHz. Metres are a wavelength, not a frequency: 40 m = 300/40 = 7.5 MHz.
     An explicit frequency ("7.200 MHz", "7200 kHz") is now used as typed instead
     of being snapped to the band edge. */
  var M_BAND = {
    160: 1900000, 80: 3700000, 60: 5357000, 40: 7100000, 30: 10125000,
    20: 14100000, 17: 18100000, 15: 21100000, 12: 24950000, 10: 28400000,
    6: 50125000, 2: 144200000, 1.25: 223500000
  };
  var CM_BAND = { 70: 432000000, 33: 915000000, 13: 2300000000, 23: 1296000000,
                  9: 3400000000, 6: 5760000000, 3: 10368000000 };
  /* a bare band label ("40m", "2m") lands here; keep the dial inside the band */
  function bandHzFromName(nm) {
    try {
      var s = String(nm || "").toLowerCase().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
      if (!s) return 0;

      /* 1) an explicit frequency with a unit: 7.2 mhz / 7200 khz / 145500 khz */
      var f = s.match(/(\d+(?:\.\d+)?)\s*(g|m|k)?\s*hz\b/);
      if (f) {
        var v = parseFloat(f[1]), u = (f[2] || "").toLowerCase();
        var hz = u === "g" ? v * 1e9 : u === "m" ? v * 1e6 : u === "k" ? v * 1e3 : v;
        return isFinite(hz) && hz > 0 ? Math.round(hz) : 0;
      }

      /* 2) a wavelength in centimetres: 70cm, 23 cm */
      var cm = s.match(/(\d+(?:\.\d+)?)\s*cm\b/);
      if (cm) {
        var c = parseFloat(cm[1]);
        if (CM_BAND[c]) return CM_BAND[c];
        return Math.round(299792458 / (c / 100));           /* physical, rough */
      }

      /* 3) a wavelength in metres: "40m", "20 meters", "2m band" */
      var mt = s.match(/(\d+(?:\.\d+)?)\s*(?:m|mt|mtr|meter|meters|metre|metres)\b/);
      if (mt) {
        var m = parseFloat(mt[1]);
        if (M_BAND[m]) return M_BAND[m];
        var wl = 299792458 / m;                              /* wavelength -> Hz */
        return Math.round(wl);
      }

      /* 4) no unit at all: "7200" is kHz, "40" is metres */
      var bare = s.match(/(\d+(?:\.\d+)?)/);
      if (bare) {
        var b = parseFloat(bare[1]);
        if (M_BAND[b]) return M_BAND[b];
        return Math.round(b >= 30 ? b * 1e3 : 299792458 / b);
      }
      return 0;
    } catch (e) { return 0; }
  }

  function fillProfiles(list) {
    var sel = el("sdrProfiles");
    if (!sel) return;
    S.profs = {};                               /* profile id -> its own centre + span */
    sel.innerHTML = '<option value="">— band / profile —</option>' + list.map(function (p) {
      var id = p.id || p.profile || p.name || "";
      var nm = p.name || id;
      S.profs[id] = { center: +(p.center_freq || 0), bw: +(p.samp_rate || 0), name: nm };
      return '<option value="' + id + '">' + nm + "</option>";
    }).join("");
    sel.onchange = function () {
      if (!sel.value) return;
      var p = S.profs[sel.value];
      /* A profile named "40m" is the 40 METRE band. If the centre that came with
         it is exactly the metre number in MHz (40 MHz), that is the old
         metres-as-megahertz mistake - trust the band table instead of the wire. */
      if (p) {
        var byName = bandHzFromName(p.name);
        var mName = String(p.name || "").toLowerCase().match(/^(\d+(?:\.\d+)?)\s*m$/);
        if (mName && byName) {
          var asMHz = parseFloat(mName[1]);
          if (!p.center || Math.abs(p.center / 1e6 - asMHz) < 0.05) p.center = byName;
        }
      }
      if (p && (p.center || bandHzFromName(p.name))) {
        p.center = p.center || bandHzFromName(p.name);
        /* the receiver is about to move there: move the dial and the scale now,
           so the display changes the instant you pick the band instead of after
           the round trip (and never shows the old band as "parked"). */
        S.center = p.center;
        if (p.bw) S.bw = p.bw;
        S.freq = Math.round(p.center);
        S.visCenter = p.center;
        S.expectCenter = p.center;
        S.drawC = p.center;                    /* re-anchor the frame at once (zoom-out) */
        S.panHz = 0;                           /* fresh band: clear the view-pan */
        resetWaterfall();
        S.lastFft = null;
        try { localStorage.setItem("sdr_freq", S.freq); } catch (e) {}
        drawFreq(); drawScale(); drawMismatch();
        status("Switching to " + p.name + " …");
      } else {
        status("Switching to " + sel.value + " …");
      }
      send({ type: "selectprofile", params: { profile: sel.value } });
    };
  }

  function setConnBtn(on) {
      var b = el("sdrConnBtn");
      if (b) {
        /* it behaves as the radio's power switch, so it is labelled that way regardless
           of state; the state reads from the colour (grey = off, glowing cyan = on) and the
           status line, not from a second label. */
        b.textContent = "Power";
        b.classList.toggle("on", !!on);
        b.setAttribute("title", on ? "power off" : "power on");
      }
      var d = el("sdrDot");
      if (d) d.classList.toggle("live", !!on);
      /* gray out mode buttons when radio is off, same as display */
      var modes = el("sdrModes");
      if (modes) {
        modes.classList.toggle("off", !on);
        if (!on) modes.querySelectorAll(".smode").forEach(function(btn) { btn.classList.remove("on"); });
      }
      var digBtns = el("sdrDigBtns");
      if (digBtns) {
          digBtns.classList.toggle("off", !on);
          var digSel2 = digBtns.querySelector("#sdrDigSel");
          if (digSel2 && !on) digSel2.value = "";
        }
        var more = el("sdrModeMore");
        if (more) more.classList.toggle("off", !on);
        var dig = el("sdrDIG");
        if (dig) dig.classList.toggle("off", !on);
        /* also gray out in-frame mode buttons */
        var inFrame = document.querySelectorAll(".sdr-modebtn");
        for (var _i = 0; _i < inFrame.length; _i++) {
          inFrame[_i].classList.toggle("off", !on);
          if (!on) inFrame[_i].classList.remove("on");
        }
        /* when the radio powers on, light the buttons and restore the DIG dropdown */
        if (on) {
          var _digSel = el("sdrDigSel");
          if (_digSel && _digSel.querySelector('option[value="' + S.mode + '"]')) _digSel.value = S.mode;
          var _all = document.querySelectorAll(".smode, .sdr-modebtn");
          for (var _ci = 0; _ci < _all.length; _ci++) {
            var _btn = _all[_ci];
            var _bm = _btn.dataset.m || _btn.dataset.mode;
            _btn.classList.toggle("on", _bm === S.mode || (_bm && _bm.toUpperCase() === String(S.mode).toUpperCase()));
            _btn.classList.toggle("off", false);
          }
        }
      updateStatus();
      }

  /* ===================================================================
     DISPLAY  —  big frequency, mode row, spectrum, waterfall, S-meter
     =================================================================== */

  /* Per-digit frequency readout. Each digit is its own span carrying its weight
     (`data-step`), which is what lets the mouse wheel over the readout change the
     MHz / kHz / Hz digit the pointer is actually on. Rebuilt only when the text
     changes, and listeners live on the container so they survive a rebuild. */
  function freqDigits() {
    var f = el("sdrFreq");
    if (!f) return;
    /* full precision readout: MHz.kHz.Hz (e.g. 14.035.000), so the Hz digits
       are visible and each digit has its own tuning step. */
    var mhz = Math.floor(S.freq / 1e6);
    var khz = Math.floor((S.freq % 1e6) / 1e3);
    var hz  = S.freq % 1e3;
    var s = mhz + "." + String(khz).padStart(3, "0") + "." + String(hz).padStart(3, "0");
    if (S.freqStr === s && f.firstChild) return;
    S.freqStr = s;
    var _statusStrip = f.querySelector(".sdr-statusbar");
    f.textContent = "";
    if (_statusStrip) f.appendChild(_statusStrip);
    for (var i = 0; i < s.length; i++) {
      if (s.charAt(i) === ".") { f.appendChild(document.createTextNode(".")); continue; }
      var k = 0;                                    /* digits still to the right */
      for (var j = i + 1; j < s.length; j++) if (s.charAt(j) !== ".") k++;
      var sp = document.createElement("span");
      sp.textContent = s.charAt(i);
      sp.className = "sdr-dig";
      sp.setAttribute("data-k", String(k));
      /* place value in Hz: rightmost digit is 1 Hz */
      var hzStep = Math.pow(10, k);
      if (k === 1 && S.step && S.step < 10) hzStep = S.step;   /* fine step on Hz */
      sp.setAttribute("data-step", String(hzStep));
      f.appendChild(sp);
    }
  }

  function freqDigitWheel(ev) {
    var sp = ev.target && ev.target.dataset ? ev.target : null;
    if (!sp || sp.dataset.step === undefined) return;
    var step = +sp.dataset.step;
    if (!step) return;
    try { ev.preventDefault(); } catch (e) {}
    var dir = ev.deltaY < 0 ? 1 : -1;
    var hz = S.freq + dir * step;
    if (hz < 10000) hz = 10000;
    setFreq(hz, true);
    S.tuneAt = 0.5;
    try { dbg("wheel " + (dir > 0 ? "+" : "-") + (step >= 1000 ? (step / 1000) + " kHz" : step + " Hz")); } catch (e) {}
  }
  function wireFreqDigits() {
    var f = el("sdrFreq");
    if (!f || f.dataset.wheeled) { if (f) freqDigits(); return; }
    f.dataset.wheeled = "1";
    f.addEventListener("wheel", freqDigitWheel, { passive: false });
    /* show which digit the wheel will move */
    f.addEventListener("mouseover", function (ev) { ev.target.classList.add("hot"); });
    f.addEventListener("mouseout", function (ev) { ev.target.classList.remove("hot"); });
    var st = document.getElementById("sdrDigStyle");
    if (!st) {
      st = document.createElement("style");
      st.id = "sdrDigStyle";
      st.textContent = "#sdrScaleL,#sdrScaleR{font-size:12.5px;font-weight:600;color:#cfd8e3}" +
                       ".sdr-scale .sdr-axis{font-size:11px}" +
                       ".sdr-dig{display:inline-block;padding:0 1px;border-radius:3px;cursor:ns-resize}" +
                       ".sdr-dig.hot{background:rgba(255,43,43,.30);color:#fff}" +
                       "#sdrFreq{user-select:none}";
      document.head.appendChild(st);
    }
    freqDigits();
  }

  function drawFreq() {
    var f = el("sdrFreq");
    if (f) {
      freqDigits();
      f.classList.toggle("off", !S.connected);
    }
    /* gray out mode buttons when radio is disconnected, just like the frequency */
    try {
      var _mb = document.querySelectorAll(".smode, .sdr-modebtn");
      for (var _mi = 0; _mi < _mb.length; _mi++) {
        _mb[_mi].classList.toggle("off", !S.connected);
      }
    } catch (e) {}
    try { favBadge(); } catch (e) {}
    var b = el("sdrBand");
    if (b) b.textContent = bandName(S.freq);
    var st = el("sdrStepLbl");
    if (st) st.textContent = STEP_LBL[S.step] || (S.step + " Hz");
    var u = el("sdrFreqUnit");
    if (u) u.textContent = "MHz";
      try { qkMark(); } catch (e) {}
  }

  function drawScale() {
    var l = el("sdrScaleL"), r = el("sdrScaleR");
    if (!l || !r) return;
    if (!S.center || !S.bw) { l.textContent = "—"; r.textContent = "—"; return; }
    var c = visCenterHz() || S.center;    /* the DIAL, not the shared tuner centre - so the corner MHz march with the finger exactly like the ruler strip */
    var half = visSpan() / 2;
    l.textContent = ((c - half) / 1e6).toFixed(3);
    r.textContent = ((c + half) / 1e6).toFixed(3);
    var sp = el("sdrSpanLbl");
    if (sp && S.bw) sp.textContent = (visSpan() / 1000).toFixed(visSpan() < 10000 ? 1 : 0) + " kHz";
  }


  /* ============================================== tuning: tap = jump, slide = fine
     The visible span is S.center +/- visSpan()/2 - the same numbers the scale
     labels show - so any x maps straight to a frequency.

       tap   (press and release without moving): jump to that spot
       slide (press and drag left/right): fine tune, dial-style - sliding right
              raises the frequency. The jump only happens on release as a tap, so
              starting a slide no longer yanks the frequency first.
       pinch (two fingers): zoom the display in/out.

     Tuning re-centres the receiver (this client demodulates at the centre of the
     span), which is why the signal stays in the middle while you slide. */
  /* The centre the DISPLAY is drawn at. Everything used to be drawn against the
     receiver's reported centre, so while a tune was in flight the trace, the ruler
     and the new waterfall rows all stayed put until the receiver answered - the
     spectrum visibly lagged the finger and then raced to catch up. Drawing against
     the DIAL makes the whole display follow the finger instantly; when the receiver
     confirms, its centre equals the dial and the shift goes to zero by itself, so
     there is no jump back. */
  /* has the user stopped moving the dial for long enough that the receiver's own centre
     can take over the display again? */
  function userTuneQuiet() { return !(S.bwDrag || tuneDrag.on) && (Date.now() - (S.userTuneAt || 0) > 700); }
  function visCenterHz() {
    var v = (S.visCenter === null || S.visCenter === undefined) ? (S.freq || S.drawC || 0) : S.visCenter;
    /* ONE source of truth - the dial (S.freq). No clamping to the received frame
       centre. With per-client tuning the dial is wherever THIS operator listens,
       and the ruler, the needle and the frequency display must all read the same
       number. Clamping visCenterHz to S.drawC (the frame centre) was what made
       the ruler sit on one fixed frequency (~5 MHz in the report) while the
       display showed the true dial (12 MHz) - "nothing is matching". The visible
       window now always centres on the dial; the spectrum/waterfall slice still
       only shows real received data (blank past the frame edge), but the numbers
       above it are always accurate for where you are listening. */
    return v;
  }
  /* pixel shift that maps a bin drawn around S.center onto the visible centre */
  function centreShiftPx(W) {
    /* Always zero now. The picture no longer SHIFTS the drawing towards the finger -
       shifting it left part of the width with no data under it, which showed up as a
       flat half-line. Instead the window is a SLICE taken out of the frame (see z0 / w0
       below), so every column still has real data in it. */
    return 0;
  }
  /* where the visible window starts inside the frame's bins */
  function sliceOffsetBins(bins, n) {
    if (!S.drawC || !S.bw || !n) return 0;
    var off = ((visCenterHz() - S.drawC) / S.bw) * n;
    if (!isFinite(off)) return 0;
    return off;
  }
  function visSpan() {
    if (!S.bw || S.bw <= 0) return 12000; /* default 12 kHz span so bandwidth
       handles are drawable/draggable even before the receiver reports bw */
    return S.bw / (S.zoom > 1 ? S.zoom : 1);
  }
  /* Where the dial sits across the PICTURE, in display pixels. The picture is
     anchored to the receiver's frame centre (S.drawC) with the FIXED frame;
     the dial is drawn as a moving needle on top. x = W/2 when the dial is at
     the frame centre, marches to the edges as it leaves. Returns negative or
     >W when the dial is outside the visible window (the caller draws an edge
     arrow there so the owner always sees which way the band is). */
  function dialNeedleX(W, span) {
    var f = S.freq || (S.drawC || 0), c = frameHz() || (S.drawC || S.center || f), sp = span || visSpan() || (S.bw || 1);
    if (!sp) return W / 2;
    return W / 2 + ((f - c) / sp) * W;
  }
  /* The frequency the PICTURE is anchored to. The received FFT frame physically
     sits centred on the receiver's real centre (S.drawC). Everything drawn -
     spectrum, waterfall, ruler labels, favourite markers - layers against this
     FIXED frame so the picture never slides under the finger; only the dial
     needle moves across it. The old behaviour anchored the picture to the DIAL
     (visCenterHz) so the whole view panned while dragging.
     When zoomed in (span < bw) the buffered frame extends beyond the visible
     window: S.panHz slides that window left/right (driven by dragging the TOP
     RULER) so you can browse into the adjacent band and park the needle exactly,
     while the receiver only follows via the normal edge-roll. Clamped in
     clampPan() to the buffered pan room so the crop never runs out of data. */
  function frameHz() { return ((S.drawC || S.center || visCenterHz() || 0) + (S.panHz || 0)); }
  /* Keep the view-pan inside the BUFFERED frame: you can only slide the visible
     window across data the receiver has already delivered, which is (bw - span)/2
     each way around the receiver centre. At full zoom (span == bw) the room is 0
     so any leftover pan is dropped (self-resets on zoom-out). Returns the clamped
     value. */
  function clampPan() {
    var bw = S.bw || 0, span = visSpan() || bw || 1;
    var room = Math.max(0, (bw - span) / 2);
    if (S.panHz > room) S.panHz = room;
    else if (S.panHz < -room) S.panHz = -room;
    return S.panHz || 0;
  }
  var ZOOM_STEPS = [1, 2, 4, 8, 16, 32, 64, 128];
  function setZoom(z, quiet) {
    z = +z || 1;
    if (z < ZOOM_STEPS[0]) z = ZOOM_STEPS[0];
    if (z > ZOOM_STEPS[ZOOM_STEPS.length - 1]) z = ZOOM_STEPS[ZOOM_STEPS.length - 1];
    S.zoom = z;
    try { localStorage.setItem("sdr_zoom", String(z)); } catch (e) {}
    var rd = el("sdrZoomVal");
    if (rd) rd.textContent = "\u00d7" + (z < 1 ? 1 : z);
    clampPan();                               /* widen/narrow the allowed pan room to match the new span */
    drawScale();
    if (!quiet) redrawLast();
  }
  function zoomNudge(dir) {
    var i = ZOOM_STEPS.indexOf(S.zoom);
    if (i < 0) i = 0;
    /* Zoom OUT at the floor: pull the WIDEST profile covering the dial instead of
       stopping at this profile's own bandwidth (that was the "can't zoom out past
       500 kHz" wall - the received frame only spans the selected profile). */
    if (dir < 0 && i <= 0) {
      if (widenProfile()) return;
    }
    setZoom(ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, i + dir))]);
  }
  /* Pick the profile whose band contains `hz` (widest wins) and SELECT it - send
     selectprofile + setfrequency centred on hz so the receiver actually moves to a
     different band when the dial jumps there. Returns true if it switched. */
  function profileFor(hz) {
    var profs = S.profs, best = null;
    if (!profs) return false;
    for (var id in profs) {
      var p = profs[id];
      if (!p || !p.center || !p.bw) continue;
      if (hz < p.center - p.bw / 2 || hz > p.center + p.bw / 2) continue;
      if (!best || p.bw > best.bw) best = { id: id, bw: p.bw, center: p.center, name: p.name };
    }
    if (!best) return false;
    if (best.center === (S.center || 0) && (S.bw || 0) === best.bw) return false;   /* already on it */
    try { dbg("band-> " + best.name + " @ " + (best.center / 1e6).toFixed(3) + "MHz"); } catch (e) {}
    send({ type: "setfrequency", params: freqParams(hz) });
    send({ type: "selectprofile", params: { profile: best.id } });
    S.expectCenter = hz; S.visCenter = hz; S.center = hz; S.drawC = hz;
    S.panHz = 0;                              /* fresh band: clear the view-pan */
    if (best.bw > (S.bw || 0)) S.bw = best.bw;
    resetWaterfall();
    drawFreq(); drawScale(); drawMismatch();
    return true;
  }
  /* Pick the widest profile whose coverage contains the current dial and switch to
     it, so zooming out shows more of the band. Returns true if it switched. */
  function widenProfile() {
    var profs = S.profs, cur = S.freq, best = null;
    if (!profs) return false;
    for (var id in profs) {
      var p = profs[id];
      if (!p || !p.center || !p.bw) continue;
      if (cur < p.center - p.bw / 2 || cur > p.center + p.bw / 2) continue;
      if (!best || p.bw > best.bw) best = { id: id, bw: p.bw, center: p.center, name: p.name };
    }
    if (!best || best.bw <= (S.bw || 0)) return false;
    try { dbg("widen-> " + best.name + " " + (best.bw / 1000) + "kHz"); } catch (e) {}
    /* Centre the WIDER frame on the DIAL, not the profile's own centre - this runs
       while the finger is sweeping (auto-widen at the frame edge), so the display
       must follow the dial, never yank it off the channel the user is on. */
    send({ type: "setfrequency", params: freqParams(cur) });
    send({ type: "selectprofile", params: { profile: best.id } });
    S.expectCenter = cur;
    S.visCenter = cur;
    S.panHz = 0;                              /* auto-widen re-centres on the dial: clear the pan */
    if (best.bw > (S.bw || 0)) S.bw = best.bw;   /* widen the visible span right away */
    drawFreq(); drawScale(); drawMismatch();
    status("Widened to " + (best.name || best.id) + " …");
    return true;
  }
  /* keep the newest FFT frame so a zoom/scale change redraws instantly instead of
     waiting for the next one (which looks like the control did nothing) */
  function redrawLast() {
    if (!S.lastFft) return;
    try { drawSpectrum(S.lastFft); } catch (e) {}
    try { drawWaterfall(S.lastFft, true); } catch (e) {}
  }

  function tuneFromX(cv, clientX) {
    if (!S.center || !S.bw || !cv) return null;
    var r = cv.getBoundingClientRect();
    if (!r.width) return null;
    var frac = (clientX - r.left) / r.width;
    frac = frac < 0 ? 0 : (frac > 1 ? 1 : frac);
    var hz = frameHz() + (frac - 0.5) * visSpan();
    if (S.step) hz = Math.round(hz / S.step) * S.step;      /* land on the step grid */
    return { hz: Math.round(hz), frac: frac };
  }

  /* --- Centre button ---------------------------------------------------------
     Sliding the waterfall past the frame edge, or a tap the receiver did not
     follow, leaves the dial outside the delivered frame: the signal walks off the
     screen, the trace goes flat and there is nothing to tune against. This puts the
     receiver back on the dial and re-anchors the view + waterfall history. */
  function recentreDial() {
    var f = Math.round(S.freq || 0);
    if (!f) return;
    try { send({ type: "setfrequency", params: freqParams(f) }); } catch (e) {}
    try { send({ type: "dspcontrol", params: dspParams(f) }); } catch (e) {}
    S.expectCenter = f;
    S.center = f; S.visCenter = f; S.drawC = f;
    S.panHz = 0;
    S.userTuneAt = Date.now();
    try { resetWaterfall(); } catch (e) {}
    try { drawFreq(); drawScale(); } catch (e) {}
    try { scheduleDisplay(); } catch (e) {}
    try { status("Centred on " + fmtShort(f)); } catch (e) {}
    try { dbg("centre " + (f / 1e6).toFixed(4) + " MHz"); } catch (e) {}
  }

  /* --- Hover frequency readout ----------------------------------------------
     A fixed pill that follows the cursor over the spectrum and the waterfall and
     says which frequency is under the pointer. It is a DOM element, not canvas
     text, because both canvases redraw many times a second and painted text would
     flicker and get wiped by the next frame. */
  var _freqTip = null;
  function freqTipEl() {
    if (_freqTip) return _freqTip;
    var d = document.createElement("div");
    d.id = "sdrFreqTip";
    d.style.cssText = "position:fixed;z-index:9999;pointer-events:none;display:none;" +
      "background:rgba(6,10,18,.94);border:1px solid rgba(53,224,255,.5);" +
      "color:#c9ecff;font:700 12px ui-monospace,Menlo,Consolas,monospace;" +
      "padding:3px 8px;border-radius:8px;white-space:nowrap;" +
      "box-shadow:0 6px 18px rgba(0,0,0,.55)";
    document.body.appendChild(d);
    _freqTip = d;
    return d;
  }
  function showFreqTip(ev, cv) {
    var t = null;
    try { t = tuneFromX(cv, ev.clientX); } catch (e) { t = null; }
    if (!t || !isFinite(t.hz)) return;
    var d = freqTipEl();
    var hz = t.hz;
    d.textContent = (hz >= 1e6 ? (hz / 1e6).toFixed(5) + " MHz" : (hz / 1e3).toFixed(1) + " kHz")
                  + "  \u00b7  " + Math.round(hz / 1000) + " kHz";
    d.style.display = "block";
    var w = d.offsetWidth || 150;
    var x = ev.clientX + 14;
    if (x + w > window.innerWidth - 8) x = ev.clientX - w - 14;   /* flip at the edge */
    d.style.left = Math.round(x) + "px";
    d.style.top = Math.round(ev.clientY - 30) + "px";
  }
  function hideFreqTip() { if (_freqTip) _freqTip.style.display = "none"; }

  /* --- Speech / transcribe feed ---------------------------------------------
     The receiver's Speech digimode is a SERVICE mode: it never streams the text.
     It writes it to /static/speech.json as {"seq":N,"lines":[[n,"text"],...]} and
     the receiver sends no CORS header, so the page cannot read it directly. That is
     why the receiver transcribed happily while the app showed nothing. Poll the feed
     while that mode is selected and drop the new lines into the decoder panel. */
  var _spTimer = null, _spSeq = -1, _spCb = 0;
  var _spStats = { poll: 0, ok: 0, fail: 0, seq: null, host: null, said: false };
  function spActive() {
    var m = String(S.mode || "");
    var dm = S.allModes && S.allModes[m];
    var nm = (dm && dm.name) ? String(dm.name) : "";
    return /speech|transcri/i.test(m) || /speech|transcri/i.test(nm);
  }
  function spBase() {
    var r = (S.radios && S.radios[S.pick]) || null;
    var u = (r && r.url) ? String(r.url) : "";
    var m = u.match(/^(https?):\/\/([^\/:]+)(?::(\d+))?/i);
    if (!m) return null;
    return { proto: m[1], host: m[2], port: m[3] || (m[1] === "https" ? "443" : "80") };
  }
  function spApply(txt) {
    var d = null;
    try { d = JSON.parse(txt); } catch (e) { return; }
    if (!d || !d.lines || !d.lines.length) return;
    var seq = +d.seq || 0;
    if (seq < _spSeq) _spSeq = -1;
    var added = 0;
    for (var i = 0; i < d.lines.length; i++) {
      var num = +d.lines[i][0], line = String(d.lines[i][1] || "").trim();
      if (!line || !(num > _spSeq)) continue;
      _spSeq = num;
      try { decAdd({ mode: "SPEECH", text: line }); } catch (e) {}
      added++;
    }
    if (added) { try { decShow(true); } catch (e) {} }
  }
  function spTick() {
    if (!spActive()) { spStop(); return; }
    var b = spBase();
    if (!b) return;
    if (window.Bridge && Bridge.fetchUrlH) {
      var cb = "__wrSp" + (++_spCb);
      window[cb] = function (body) {
        try { spApply(body); } catch (e) {}
        try { delete window[cb]; } catch (e) {}
      };
      try { Bridge.fetchUrlH(b.proto + "://" + b.host + ":" + b.port + "/static/speech.json", "", "", cb); } catch (e) {}
      return;
    }
    var q = "?host=" + encodeURIComponent(b.host) + "&port=" + encodeURIComponent(b.port);
    var tries = ["/api/speechfeed" + q, "http://127.0.0.1:8771/api/speechfeed" + q];
    _spStats.host = b.host + ":" + b.port;
    (function next(i) {
      if (i >= tries.length) { _spStats.fail++; return; }
      _spStats.poll++;
      fetch(tries[i], { cache: "no-store" })
        .then(function (r) { return r.text(); })
        .then(function (txt) {
          var d = null;
          try { d = JSON.parse(txt); } catch (e) { return next(i + 1); }   /* not JSON: try the next route */
          if (!d || !d.lines) return next(i + 1);
          _spStats.ok++;
          _spStats.seq = d.seq;
          spApply(txt);
        })
        .catch(function () { next(i + 1); });
    })(0);
  }
  function spStart() {
    if (_spTimer) return;
    _spStats.said = false;
    try { decShow(true); } catch (e) {}
    /* one visible line straight away: an empty panel looked like "nothing works" */
    try {
      var b0 = spBase();
      decAdd({ mode: "SPEECH", text: "waiting for the receiver's transcript" +
               (b0 ? " (" + b0.host + ":" + b0.port + ")" : " (no receiver selected)") + " \u2026" });
    } catch (e) {}
    try { spTick(); } catch (e) {}
    _spTimer = setInterval(spTick, 3000);
  }
  function spStop() { if (_spTimer) { clearInterval(_spTimer); _spTimer = null; } }
  function spKick() { try { if (spActive()) spStart(); else spStop(); } catch (e) {} }

  var tuneDrag = { on: false, last: 0 };
  var pinch = null, pointers = {};
  function wireTuneCanvas(cv) {
    if (!cv || cv.dataset.tuned) return;
    cv.dataset.tuned = "1";
    cv.style.cursor = "crosshair";
    cv.style.touchAction = "none";        /* let us own the gestures */

    function down(ev) {
      pointers[ev.pointerId] = ev.clientX;
      try { cv.setPointerCapture(ev.pointerId); } catch (e) {}
      try { ev.preventDefault(); } catch (e) {}
      var ids = Object.keys(pointers);
      if (ids.length === 2) {             /* two fingers = zoom, not tuning */
        pinch = { d0: Math.abs(pointers[ids[0]] - pointers[ids[1]]), z0: S.zoom || 1 };
        tuneDrag.on = false;
        return;
      }
      var r = cv.getBoundingClientRect();
      /* a zero-width canvas (panel hidden mid-layout) divides by zero and would
         compute a nonsense frequency - refuse the gesture instead */
      if (!(r.width > 8)) { tuneDrag = { on: false, last: 0 }; return; }
      tuneDrag = { on: true, last: 0, x0: ev.clientX, f0: S.freq, w: r.width, moved: false };
    }

    function move(ev) {
      if (pointers[ev.pointerId] !== undefined) pointers[ev.pointerId] = ev.clientX;
      var ids = Object.keys(pointers);
      if (ids.length >= 2 && pinch) {     /* pinch: scale the zoom by the spread */
        var d = Math.abs(pointers[ids[0]] - pointers[ids[1]]);
        if (pinch.d0 > 8) {
          var z = pinch.z0 * (d / pinch.d0);
          var snapped = ZOOM_STEPS[ZOO()];
          function ZOO() {                 /* nearest tabulated zoom */
            var best = 0;
            for (var i = 1; i < ZOOM_STEPS.length; i++)
              if (Math.abs(ZOOM_STEPS[i] - z) < Math.abs(ZOOM_STEPS[best] - z)) best = i;
            return best;
          }
          /* Pinching OUT to the very floor (or below) widens the receiver profile
             instead of stopping at this profile's own bandwidth. */
          if (z < ZOOM_STEPS[0] && z < pinch.z0) {
            if (widenProfile()) { pinch.z0 = z; return; }
          }
          if (snapped !== S.zoom) setZoom(snapped);
        }
        try { ev.preventDefault(); } catch (e) {}
        return;
      }
      if (!tuneDrag.on) return;
      var dx = ev.clientX - tuneDrag.x0;
      if (!tuneDrag.moved && Math.abs(dx) < 6) return;      /* still a tap */
      tuneDrag.moved = true;
      var span = visSpan() || 1;
      /* dragginng right RAISES the dial so the needle moves right with the finger
         (fixed-picture model: the picture stays put, the needle follows the finger) */
      var hz = tuneDrag.f0 + (dx / (tuneDrag.w || 1)) * span;
      if (!isFinite(hz) || hz < 1000 || hz > 20000000000) return;   /* never tune to garbage */
      if (S.step) hz = Math.round(hz / S.step) * S.step;
      S.tuneAt = 0.5;
      /* Update the display on EVERY move so the spectrum tracks the finger; only
         the message to the radio is throttled. Throttling the display itself was
         what made the slide feel like it lagged behind the waterfall. */
      /* Update the display on EVERY move so the spectrum tracks the finger; the
         message to the radio is throttled inside setFreq (it carries its own
         throttle on setfrequency), so pass fromUser=true on every move - the radio
         retunes in REAL TIME with the finger instead of only on release. Passing
         the `due` bool made fromUser=false on most moves, which skipped the whole
         radio-retune block - the display slid but the receiver stayed put until
         finger-up. */
      setFreq(hz, true);                  /* radio follows live; retune throttled inside */
      /* The display is centred on the BAND this receiver is streaming, because that
         is where the FFT data comes from. So a swipe must not drag the display
         centre - it moves our own marker inside the band and stops at the edges.
         (Dragging the display centre here while the tune code snapped it back to
         the band made the two fight on every move: flat trace, wild jumps.)
         Sweeping out of the band used to yank the whole receiver and everyone
         else with it - use the band/profile list for that instead. */
      /* Continuous: the finger keeps going and the radio comes with it, so the
         spectrum and waterfall always show what you are listening to. No stopping
         at band edges. (Note: this moves the shared tuner, so anyone else on the
         same receiver follows your dial - that is the price of the picture
         tracking your finger.) */
      S.userTuneAt = Date.now();
      S.dragLive = true;                 /* per-client demod follows until we lift */
      scheduleDisplay();
      try { dbg("slide " + (hz / 1e6).toFixed(4) + " MHz"); } catch (e) {}
      try { ev.preventDefault(); } catch (e) {}
    }

    function up(ev, fromLeave) {
    if (pointers[ev.pointerId] !== undefined) delete pointers[ev.pointerId];
    if (Object.keys(pointers).length < 2) pinch = null;
    if (!tuneDrag.on) return;
    /* a slide that wanders off the canvas is a cancel, not a tap - otherwise
       releasing outside the waterfall jumps the frequency */
    var wasTap = !tuneDrag.moved && !fromLeave;
    tuneDrag.on = false;
    S.dragLive = false;
    if (!wasTap && S.proto !== "kiwi") {
      /* finger up: stay put on THIS client's frequency while INSIDE the delivered
         band (per-client offset - neighbours don't move). But if the dial is at /
         past the delivered-frame edge, roll the band so the waterfall keeps going
         (same edge-roll as during the drag) - release past the edge must continue,
         not clamp. */
      var centreHz = (S.center || S.freq || 0);
      var offHz2 = Math.round((S.freq||0) - centreHz);
      var atEdge = S.bw && Math.abs(offHz2) >= (S.bw / 2) * 0.94;
      if (atEdge) {
        try { send({ type: "setfrequency", params: freqParams(S.freq) }); } catch (e) {}
        try { send({ type: "dspcontrol", params: dspParams(S.freq) }); } catch (e) {}
      } else {
        /* per-client: keep the SAME offset (dspParams() would zero it = old station) */
        try { send({ type: "dspcontrol", params: dspAtOffset(offHz2) }); } catch (e) {}
      }
      S.lastFollowFreq = S.freq; S.lastFollowAt = Date.now();
    }
      if (wasTap) {                        /* a tap still jumps to that spot */
        var fav = favHitTest(cv, ev.clientX);      /* ...unless it is on a saved station */
        if (fav) {
          setMode(fav.mode || S.mode, true);
          setFreq(fav.hz, true);
          /* same reasoning as a plain tap: a saved station must actually switch the
             receiver, not just move this client's marker */
          try { send({ type: "setfrequency", params: freqParams(fav.hz) }); } catch (e) {}
          try { send({ type: "dspcontrol", params: dspParams(fav.hz) }); } catch (e) {}
          S.expectCenter = fav.hz;
          S.tuneAt = 0.5;
          try { dbg("favourite " + fav.name + " " + fmtShort(fav.hz)); } catch (e2) {}
          return;
        }
        var t = tuneFromX(cv, ev.clientX);
        if (t) {
          S.tuneAt = 0.5;
          setFreq(t.hz, true);
          /* A TAP is a deliberate "put me on THIS station", so move the receiver's
             own tuner there as well. Sending only the per-client dspcontrol offset
             left the audio on the old station until a digit was nudged (the owner's
             report) - the offset alone does not re-centre the demod on some
             receivers. Tap is a single act, not a drag, so moving the tuner is
             exactly what is wanted here: the radio switches and the frame follows. */
          try { send({ type: "setfrequency", params: freqParams(t.hz) }); } catch (e) {}
          try { send({ type: "dspcontrol", params: dspParams(t.hz) }); } catch (e) {}
          S.expectCenter = t.hz;
          try { dbg("tap " + (t.hz / 1e6).toFixed(4) + " MHz"); } catch (e) {}
          /* The station you just tapped can appear to VANISH: if the receiver rounds
             or ignores the move, the app keeps drawing the old frame anchor while
             the dial has moved, so the signal slides out of the window. Check shortly
             afterwards and force the re-anchor when it did not follow. */
          (function (want) {
            setTimeout(function () {
              if (!S.connected) return;
              var c = S.center || 0;
              if (c && Math.abs(c - want) > Math.max(1500, (S.bw || 0) * 0.30)) recentreDial();
            }, 1300);
          })(t.hz);
        }
      }
      setTimeout(function () { if (!tuneDrag.on) S.tuneAt = null; }, 1200);
    }

    cv.addEventListener("pointerdown", down);
    cv.addEventListener("pointermove", move);
    cv.addEventListener("pointerup", function (ev) { up(ev, false); });
    cv.addEventListener("pointercancel", function (ev) { up(ev, true); });
    /* hover readout: which frequency is under the mouse */
    cv.addEventListener("pointermove", function (ev) {
      if (tuneDrag.on) { hideFreqTip(); return; }
      showFreqTip(ev, cv);
    }, { passive: true });
    cv.addEventListener("pointerleave", hideFreqTip);
    cv.addEventListener("pointerdown", hideFreqTip);
    cv.addEventListener("pointerleave", function (ev) { up(ev, true); });
    cv.addEventListener("wheel", function (ev) {              /* desktop: wheel = zoom */
      try { ev.preventDefault(); } catch (e) {}
      zoomNudge(ev.deltaY < 0 ? 1 : -1);
    }, { passive: false });
  }
  function wireTune() {
    wireTuneCanvas(el("sdrWater"));
    wireTuneCanvas(el("sdrSpectrum"));
    var cbtn = el("sdrCentre");
    if (cbtn) cbtn.onclick = function () { recentreDial(); };    var rb = el("sdrRecBtn"), rp = el("sdrRecPlay"), rs2 = el("sdrRecSave"), ro = el("sdrRecOpen");
    if (ro) ro.onclick = recOpen;
    var rt = el("sdrRecTxtBtn");
    if (rt) rt.onclick = function () { try { ledFlash("sdrRecTxtBtn"); } catch (e) {} recTranscribe(); };
    try { qkBuild(); } catch (e) {}
    try { sdrDevStatusInit(); } catch (e) {}
    try { applyTopClearance(); } catch (e) {}
    if (rb) rb.onclick = function () { REC.on ? recStop() : recStart(); };
    var tb2 = el("sdrRecTrim"), ub = el("sdrRecUndo"), wv = el("sdrRecWave");
    if (tb2) tb2.onclick = function () { try { ledFlash("sdrRecTrim"); } catch (e) {} trimAuto(); };
    var rs3 = el("sdrRecRestore"), ct3 = el("sdrRecCut");
    if (rs3) rs3.onclick = function () { try { ledFlash("sdrRecRestore"); } catch (e) {} trimSelection(+1); };
    if (ct3) ct3.onclick = function () { try { ledFlash("sdrRecCut"); } catch (e) {} trimSelection(-1); };
    if (ub) ub.onclick = function () { try { ledFlash("sdrRecUndo"); } catch (e) {} trimUndo(); };
    if (wv) {
      wv.style.touchAction = "none";
      wv.addEventListener("pointerdown", trimPointerDown);
      wv.addEventListener("pointermove", trimPointerMove);
      wv.addEventListener("pointerup", trimPointerUp);
      wv.addEventListener("pointercancel", function () { TRIMSEL.drag = false; });
      window.addEventListener("resize", function () { try { trimDraw(); } catch (e) {} });
    }
    if (rp) rp.onclick = recPlay;
    var pp = el("sdrRecPause"), bk = el("sdrRecBack"), fw = el("sdrRecFwd"), sp2 = el("sdrRecStop");
    if (pp) pp.onclick = recPauseToggle;
    if (bk) bk.onclick = function () { recSeek(-5); };
    if (fw) fw.onclick = function () { recSeek(5); };
    if (sp2) sp2.onclick = function () { recStopPlay(); try { ledFlash("sdrRecStop"); } catch (e) {} };
    var tc = el("sdrTxtCopy"), ts = el("sdrTxtShare"), tx = el("sdrTxtClear");
    if (tc) tc.onclick = recTxtCopy;
    if (ts) ts.onclick = recTxtShare;
    if (tx) tx.onclick = function () { try { ledFlash("sdrTxtClear"); } catch (e) {} recTxtHide(); };
    var cl = el("sdrRecClear");
    if (cl) cl.onclick = function () { try { ledFlash("sdrRecClear"); } catch (e) {} recClear(); };
    if (rs2) rs2.onclick = recSave;
    try { recPaint(); } catch (e) {}
    if (!recAttach()) { setTimeout(recAttach, 400); setTimeout(recAttach, 1500); }
    window.addEventListener("scroll", hideFreqTip, true);
    wireZoomUI();
    wireWfUI();
    wireRds();
    wireFavs();
    wireAudioHintUI();
    try { setConnBtn(!!S.connected); } catch (e) {}   /* "Power" from the first paint */
    buildSmeterScale();
    wireBand();
    buildBandPicker();
    moveMenuButton();
    setTimeout(buildSmeterScale, 400);
    wireAudioUnlock();
    wireFit();
  }

  /* zoom buttons, injected next to the scale so no markup has to change */
  function wireZoomUI() {
    if (el("sdrZoomRow")) { setZoom(S.zoom, true); return; }
    var scale = null;
    ["sdrScaleR", "sdrScaleL"].some(function (id) {
      var e2 = el(id);
      if (e2 && e2.parentNode) { scale = e2.parentNode; return true; }
      return false;
    });
    if (!scale) return;
    var row = document.createElement("div");
    row.id = "sdrZoomRow";
    row.setAttribute("style", "display:flex;align-items:center;gap:6px;margin:2px 0 4px;" +
                              "justify-content:center;font-size:11px;color:#8b98a8;");
    row.innerHTML = '<button type="button" class="mini" id="sdrZoomOut" title="zoom out">\u2212</button>' +
                    '<span id="sdrSpanLbl" style="min-width:62px;text-align:center;color:#8b98a8">span</span>' +
                    '<span id="sdrZoomVal" style="min-width:28px;text-align:center;color:#00e5ff;font-weight:700">\u00d71</span>' +
                    '<button type="button" class="mini" id="sdrZoomIn" title="zoom in">+</button>' +
                    '<button type="button" class="mini" id="sdrZoomRst" title="zoom out fully">\u27f2</button>' +
                    '<span style="opacity:.75">tap = jump &middot; slide = fine tune</span>';
    scale.parentNode.insertBefore(row, scale.nextSibling);
    var zo = el("sdrZoomOut"), zi = el("sdrZoomIn"), zr = el("sdrZoomRst");
    if (zo) zo.onclick = function () { zoomNudge(-1); };
    if (zi) zi.onclick = function () { zoomNudge(1); };
    if (zr) zr.onclick = function () { setZoom(1); };
    setZoom(S.zoom, true);
  }

  /* ============================================== waterfall level / colour controls
     Injected into the menu sheet at runtime so no markup has to change. The window
     is shared by the spectrum and the waterfall (same dB scale). */
  function wfShowLevels() {
    var rd = el("sdrWfVal");
    if (rd) rd.textContent = Math.round(S.wfMin) + " \u2192 " + Math.round(S.wfMax) + " dB";
  }
  function wfLockGet(key) { try { var o = JSON.parse(localStorage.getItem("sdr_wfuser_rx") || "{}"); return (key && o[key]) ? o[key] : null; } catch (e) { return null; } }
  function wfLockPut(key, on, min, max) { try { var o = JSON.parse(localStorage.getItem("sdr_wfuser_rx") || "{}") || {}; if (on) o[key] = { min: +min, max: +max }; else delete o[key]; localStorage.setItem("sdr_wfuser_rx", JSON.stringify(o)); } catch (e) {} }
  function wfSet(min, max, byUser) {
    if (min !== undefined && min !== null) S.wfMin = +min;
    if (max !== undefined && max !== null) S.wfMax = +max;
    if (S.wfMax - S.wfMin < 6) S.wfMax = S.wfMin + 6;      /* never collapse the window */
    if (byUser) {
      S.wfUser = true;
      S.wfAuto = false;             /* a hand-set window wins over the follower */
      try { var _ac = el("sdrWfAutoLvl"); if (_ac) _ac.checked = false; } catch (e) {}
      S.wfTouchAt = Date.now();      /* hands off the auto-refit while he is adjusting */
      try { wfLockPut(calRxKey(), true, S.wfMin, S.wfMax); } catch (e) {}   /* lock THIS receiver only */
    }
    /* (global wfmin/wfmax persistence retired: windows are per-receiver now) */
    var a = el("sdrWfMin"), b = el("sdrWfMax");
    if (a) a.value = String(Math.round(S.wfMin));
    if (b) b.value = String(Math.round(S.wfMax));
    wfShowLevels();
    redrawLast();
  }
  /* fit the window to what is actually arriving (5th-95th percentile of the frame) */
  /* Coarse 3 dB histogram -> 20th percentile = the band noise floor. A percentile is
     used instead of the mean so signals (a few bins) cannot drag the floor up. */
  function nfEstimate(f) {
    if (!f || !f.length) return null;
    var lo = -160, step = 3, hist = new Int32Array(64), tot = 0, i, v, b;
    for (i = 0; i < f.length; i++) {
      v = f[i];
      if (!isFinite(v)) continue;
      b = Math.floor((v - lo) / step);
      if (b < 0) b = 0; if (b > 63) b = 63;
      hist[b]++; tot++;
    }
    if (tot < 8) return null;
    var want = tot * 0.20, acc = 0;
    for (b = 0; b < 64; b++) { acc += hist[b]; if (acc >= want) return lo + (b + 0.5) * step; }
    return lo + 32 * step;
  }
  /* Keep the spectrum window anchored to the live noise floor, so an empty band
     draws its trace at the BOTTOM of the plot (S0-S1) instead of floating mid-screen
     like an S7 signal. 60 dB of span above the floor covers S0 -> S9+6. */
  /* Peak level of the tuned signal taken from the FFT itself.
     The receiver's own "smeter" message is measured on the DEMODULATED AUDIO, i.e.
     AFTER its AGC. AGC does exactly what it is for - it holds loud signals back -
     so a station 60 dB above the noise floor arrives at the meter as maybe 30 dB.
     That is why the spectrum (a true RF measurement) showed a big signal while the
     needle sat at +30. Reading the peak bin around the dial gives a level that does
     not depend on the audio AGC, so the needle and the plot finally agree. */
  function fftPeakDb() {
    var f = S.lastFft;
    if (!f || !f.length) return null;
    var n = f.length;
    var c = S.drawC || S.center || 0;
    var bw = S.bw || 0;
    var dial = S.freq || 0;
    if (!c || !bw || !dial) return null;
    var halfWin = 3000;                       /* +/-3 kHz around the dial */
    var base = c - bw / 2;
    var lo = Math.round((dial - halfWin - base) / bw * n);
    var hi = Math.round((dial + halfWin - base) / bw * n);
    if (lo < 0) lo = 0;
    if (hi > n - 1) hi = n - 1;
    if (hi < lo) return null;
    var mx = -Infinity;
    for (var i = lo; i <= hi; i++) { var v = f[i]; if (isFinite(v) && v > mx) mx = v; }
    return isFinite(mx) ? mx : null;
  }
  function nfFollow(f) {
    if (S.wfAuto === false) return;
    var nf = nfEstimate(f);
    if (nf === null) return;
    if (S._nf === undefined || S._nf === null) S._nf = nf;
    else S._nf += (nf - S._nf) * 0.12;                 /* slow: no pumping */
    /* Until he calibrates by hand, the noise floor defines S0. The receiver only
       reports RELATIVE dBFS, so without this the meter has no true zero: an empty
       band was showing S6-S7 and a strong signal showed S9+48. The floor is measured
       here anyway, so use it as the reference. Pressing Set S0 or moving the cal
       slider sets smCalManual and this stops touching his setting. */
    if (!S.smNative && !S.smRxCal && !S.smCalManual && !calGet(S.calKey || calRxKey())) {
      var wantOff = Math.round(DB_S0 - S._nf);
      if (wantOff > -120 && wantOff < 0 && wantOff !== S.smeterOffset) {
        S.smeterOffset = wantOff;
        try { var _o = el("sdrOffset"); if (_o) _o.value = String(wantOff); } catch (e) {}
      }
    }
    var lo = Math.round(S._nf - 4), hi = lo + 60;
    /* only re-fit when the floor really moved, so the plot does not twitch */
    if (!S.wfFromRx && (Math.abs(lo - S.wfMin) > 3 || Math.abs(hi - S.wfMax) > 6)) wfSet(lo, hi, false);
  }
  function wfAuto() {
    var f = S.lastFft;
    if (!f || !f.length) { status("Auto needs a live signal first."); return; }
    var arr = [];
    for (var i = 0; i < f.length; i++) if (isFinite(f[i])) arr.push(f[i]);
    if (arr.length < 8) { status("Auto needs a live signal first."); return; }
    arr.sort(function (a2, b2) { return a2 - b2; });
    var clamp = function (v) { return v < -150 ? -150 : (v > 0 ? 0 : v); };
    var lo = clamp(arr[Math.floor(arr.length * 0.05)] - 3);
    var hi = clamp(arr[Math.floor(arr.length * 0.95)] + 6);
    if (hi - lo < 10) hi = lo + 10;                 /* keep the window usable */
    wfSet(lo, hi, true);
  }
  function wireWfUI() {
    if (el("sdrWfRow")) { wfShowLevels(); return; }
    var sheet = el("sdrSheet");
    /* build into the front SDR page (moved up above the squelch slider) */
    var hostHost = el("sdrView");
    if (!sheet && !hostHost) return;
    var host = document.createElement("div");
    host.id = "sdrWfRow";
    host.innerHTML = '<div class="sdr-row"><label>Waterfall floor</label>' +
                     '<input id="sdrWfMin" type="range" min="-140" max="-40" value="-88"></div>' +
                     '<div class="sdr-row"><label>Waterfall top</label>' +
                     '<input id="sdrWfMax" type="range" min="-80" max="0" value="-20"></div>' +
                     '<div class="sdr-row"><label id="sdrWfVal" style="font-weight:600;color:#00e5ff">\u2014</label>' +
                     '<span style="display:flex;gap:6px">' +
                     '<label style="display:flex;align-items:center;gap:3px;font-size:11px;white-space:nowrap"><input id="sdrWfAutoLvl" type="checkbox" style="width:16px;height:16px">Auto level</label>' +
                     '<button type="button" class="mini" id="sdrWfAuto">Auto</button>' +
                     '<button type="button" class="mini" id="sdrWfRst">Reset</button></span></div>';
    var bands = el("sdrBands");
    /* put the waterfall block on the FRONT SDR page; the scan-anchor logic below
       (in sdrLiveAlways) will tuck it between the scan bar and the squelch row. */
    if (hostHost) hostHost.appendChild(host);
    else if (bands && bands.parentNode === sheet) sheet.insertBefore(host, bands);
    else sheet.appendChild(host);
    var a = el("sdrWfMin"), b = el("sdrWfMax");
    if (a) a.oninput = function () { wfSet(a.value, undefined, true); };
    if (b) b.oninput = function () { wfSet(undefined, b.value, true); };
    var au = el("sdrWfAuto"); if (au) au.onclick = wfAuto;
    /* Auto level: keep the window glued to the noise floor (default ON, because a
       floating floor is what made an empty antenna look like S6-S7). */
    var auLvl = el("sdrWfAutoLvl");
    if (S.wfAuto === undefined) {
      try { S.wfAuto = (localStorage.getItem("sdr_wfautolvl") !== "0"); } catch (e) { S.wfAuto = true; }
    }
    if (auLvl) {
      auLvl.checked = (S.wfAuto !== false);
      auLvl.onchange = function () {
        S.wfAuto = !!auLvl.checked;
        try { localStorage.setItem("sdr_wfautolvl", S.wfAuto ? "1" : "0"); } catch (e) {}
        if (S.wfAuto) { S._nf = null; if (S.lastFft) nfFollow(S.lastFft); }
        logW("info", "Spectrum auto level " + (S.wfAuto ? "ON (follows the noise floor)" : "OFF"), "sdr");
      };
    }
    var rs = el("sdrWfRst"); if (rs) rs.onclick = function () { S.wfUser = false;
      try { localStorage.removeItem("sdr_wfuser"); } catch (e) {}
      wfSet(S.wfRxMin !== undefined ? S.wfRxMin : -110, S.wfRxMax !== undefined ? S.wfRxMax : -32, false); if (S.wfRxMin !== undefined) S.wfFromRx = true; try { wfLockPut(calRxKey(), false); } catch (e) {}
      /* Reset also returns the S-meter calibration to the universal S9 = -73 dBm
         reference (the value that matches other hams' meters). The owner picked the
         waterfall floor -110 / top -32; -73 is used instead of -32 for the S-meter
         because -32 dBm would read S9 far too hot (S9+41) and move the meter away
         from the standard. Change to -32 here if a device-specific calibration is wanted. */
      S.smCalManual = false; try { calForget(S.calKey || calRxKey()); } catch (e) {}
      var off = el("sdrOffset"); if (off) off.value = String(S.smeterOffset);
      try { drawSmeter(); } catch (e) {}
      try { drawCalRule(); } catch (e) {}
    };
    wfSet(S.wfMin, S.wfMax, S.wfUser);
  }

  /* ============================================== BAND PICKER (inside the spectrum box)
     A small drop-down in the spectrum's top-left corner that jumps straight to a band.
     It reuses the app's own BANDS table and bandName() helper - no second list to
     keep in sync. Short labels ("11m"), no descriptions, exactly like the reference. */
  function shortBand(hz) {
    var n = "";
    try { n = bandName(hz) || ""; } catch (e) { n = ""; }
    if (!n) return "band";
    var m = n.match(/(\d+\s*m|\d+\s*cm)/i);
    return m ? m[1].replace(/\s+/g, "") : n;
  }
  function bandPickerHost() {
    var sp = el("sdrSpectrum");
    if (!sp || !sp.parentNode) return null;
    var wrap = el("sdrSpecWrap");
    if (!wrap) {                                  /* wrap the canvas so the popup can hang off it */
      wrap = document.createElement("div");
      wrap.id = "sdrSpecWrap";
      wrap.setAttribute("style", "position:relative;width:100%;line-height:0");
      sp.parentNode.insertBefore(wrap, sp);
      wrap.appendChild(sp);
    }
    /* The button used to FLOAT on top of the canvas. A swipe that started near the
       top-left landed on it, opened the band list, and then the very same swipe
       picked whichever band was under your finger - which is exactly how the app
       "threw you back to 12 metres" and then refused to move any further.
       It now lives in its own little row ABOVE the canvas, where a swipe over the
       spectrum can never reach it. */
    var bar = el("sdrBandBar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "sdrBandBar";
      bar.setAttribute("style", "position:relative;width:100%;line-height:0;height:17px;text-align:left");
      sp.parentNode.insertBefore(bar, sp);         /* directly above the spectrum */
    }
    return bar;
  }
  function buildBandPicker() {
    var wrap = bandPickerHost();
    if (!wrap || el("sdrBandBtn")) return;
    var btn = document.createElement("button");
    btn.id = "sdrBandBtn";
    btn.type = "button";
    btn.setAttribute("style", "position:absolute;left:0;top:1px;z-index:1;margin:0;" +
      "padding:0 7px;border:1px solid #2ee6d6;border-radius:4px;background:rgba(8,38,45,.92);" +
      "color:#7ff5ea;font:600 11px/1.5 monospace;cursor:pointer;line-height:1.4");
    btn.textContent = shortBand(S.freq);
    btn.title = "switch band";
    var list = document.createElement("div");
    list.id = "sdrBandList";
    list.setAttribute("style", "position:absolute;left:0;top:17px;z-index:6;display:none;" +
      "background:rgba(6,18,24,.97);border:1px solid #2ee6d6;border-radius:6px;padding:4px;" +
      "max-height:300px;min-width:190px;overflow:auto;box-shadow:0 6px 18px rgba(0,0,0,.5)");
    BANDS.forEach(function (b) {
      var it = document.createElement("button");
      it.type = "button";
      it.setAttribute("style", "display:block;width:100%;margin:1px 0;padding:2px 10px;text-align:left;" +
        "border:0;border-radius:4px;background:transparent;color:#cfe9ee;font:600 11px/1.6 monospace;" +
        "cursor:pointer");
      it.textContent = b[0];
      it.dataset.hz = String(b[1]);
      it.onclick = function (ev) {
        try { ev.stopPropagation(); } catch (e) {}
        var f = +it.dataset.hz;
        if (isFinite(f)) {
          S.visCenter = f;                 /* the display follows the band immediately */
          S.userTuneAt = Date.now();
          setFreq(f, true);
          scheduleDisplay();
        }
        list.style.display = "none";
        dbg.bandPick = { chose: it.textContent, hz: f };
      };
      list.appendChild(it);
    });
    /* ---- beacons (same list, own heading, tuned in their native mode) ---- */
    (function () {
      function mk(txt, style, fn) {
        var b = document.createElement("button");
        b.type = "button";
        b.setAttribute("style", "display:block;width:100%;margin:1px 0;padding:2px 10px;text-align:left;" +
          "border:0;border-radius:4px;background:transparent;cursor:pointer;" + style);
        b.textContent = txt;
        if (fn) b.onclick = fn;
        list.appendChild(b);
        return b;
      }
      mk("\u26a1 beacons 11m / 10m", "color:#ffcf6b;font:700 10px/1.9 monospace;letter-spacing:.6px;opacity:.9", null);
      BEACONS.forEach(function (bz) {
        var it = mk(bz[0], "color:#ffe0a3;font:600 11px/1.6 monospace", null);
        it.dataset.hz = String(bz[1]);
        it.dataset.mode = bz[2];
        it.onclick = function (ev) {
          try { ev.stopPropagation(); } catch (e) {}
          var f = +it.dataset.hz, m = it.dataset.mode;
          try { if (typeof setMode === "function") setMode(m, true); } catch (e) {}
          if (isFinite(f)) {
            S.visCenter = f;
            S.userTuneAt = Date.now();
            setFreq(f, true);
            scheduleDisplay();
          }
          list.style.display = "none";
          dbg.bandPick = { beacon: it.textContent, hz: f, mode: m };
        };
      });
    })();
    function closeList() { list.style.display = "none"; }
    function openList() { list.style.display = "block"; dbg.bandListOpen = true; }
    /* the button must never start a tune drag on the spectrum underneath */
    btn.addEventListener("pointerdown", function (ev) {
      ev.stopPropagation(); ev.preventDefault();
    }, true);
    btn.onclick = function (ev) {
      try { ev.stopPropagation(); } catch (e) {}
      if (list.style.display === "block") closeList(); else openList();
    };
    list.addEventListener("pointerdown", function (ev) { ev.stopPropagation(); }, true);
    /* Swipe-over-dismiss used to fire on ANY touch move with pointerType "touch",
       so on Android the instant you moved a finger to SCROLL the list (to reach the
       bands below the 180px cutoff) it closed underneath you - that is why the band
       menu on a phone looked truncated around 17m and a tap never registered. Only
       dismiss on a drag OUTSIDE the list; a gesture over the list itself scrolls/taps
       normally. The button now lives in its own row above the canvas, so a spectrum
       swipe can't wander into the list anyway. */
    wrap.addEventListener("pointermove", function (ev) {
      if (list.style.display !== "block") return;
      if (list.contains(ev.target) || btn.contains(ev.target)) return;
      if (ev.buttons !== 0) closeList();
    }, true);
    /* a capture-phase document handler runs BEFORE the list's own handler, so without
       this test it closed the list on the very tap that was choosing a band */
    document.addEventListener("pointerdown", function (ev) {
      if (btn.contains(ev.target) || list.contains(ev.target)) return;
      closeList();
    }, true);
    wrap.appendChild(btn);
    wrap.appendChild(list);
    dbg.bandPicker = { bands: BANDS.length, label: btn.textContent };
  }
  function updateBandLabel() {
    var b = el("sdrBandBtn");
    if (b) { b.textContent = shortBand(S.freq); dbg.bandPicker = { bands: BANDS.length, label: b.textContent }; }
  }

  /* ============================================== frequency ruler
     Ticks + labels across the visible span, so you can read where a signal is
     instead of only seeing the two end values in the corners. */
  function niceStepFor(spanHz, want) {
    var raw = spanHz / Math.max(1, want);
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var cands = [1 * pow, 2 * pow, 5 * pow, 10 * pow];
    for (var i = 0; i < cands.length; i++) if (cands[i] >= raw) return cands[i];
    return cands[cands.length - 1];
  }
  /* ============================================== frequency favourites
     Save whatever station you are listening to, keep it marked on the spectrum and
     waterfall, and tap the marker to jump back. Device-local; a separate key from
     the app's own station favourites (wr_favs) so the two never collide. */
  var FAV_KEY = "sdr_favs";
  /* Saved favourites can rot: an entry written while no frequency was known
     stores hz = null, and a null frequency can never be matched again - so the
     row showed as a bare star and its delete/tick/rename buttons did nothing.
     Repair on every read: drop what has no usable frequency, give nameless
     entries a real label, and collapse duplicates. */
  function favSanitise(raw) {
    var out = [], seen = {}, changed = false;
    for (var i = 0; i < raw.length; i++) {
      var f = raw[i] || {};
      var hz = Number(f.hz);
      if (!isFinite(hz) || hz <= 0) { hz = Number(f.f) || Number(f.freq) || 0; }
      if (!isFinite(hz) || hz <= 0) { changed = true; continue; }      /* unusable */
      var name = String(f.name == null ? "" : f.name).replace(/\s+/g, " ").trim();
      if (!name || /^NaN/i.test(name) || name === "undefined") {
        name = fmtShort(hz); changed = true;
      }
      var mode = String(f.mode || "AM").toLowerCase();
      var key = Math.round(hz) + "|" + mode;
      if (seen[key]) { changed = true; continue; }                      /* duplicate */
      seen[key] = 1;
      var o = { hz: Math.round(hz), name: name, mode: mode, t: f.t || Date.now() };
      if (f.scan === false) o.scan = false;
      if (f.grp) o.grp = f.grp;
      out.push(o);
    }
    return { list: out, changed: changed };
  }
  /* One-time repair for a name clash: the receiver-favourites code further down
     used to redeclare FAV_KEY/favList, so every frequency saved since then was
     written into "sdr_fav_recv" and the frequency list read receiver records -
     rows with no frequency, whose delete/rename buttons could never match.
     Move the frequency records back where they belong. */
  var _favMigrated = false;
  function migrateRecvMix() {
    if (_favMigrated) return;
    _favMigrated = true;
    try {
      var raw = JSON.parse(localStorage.getItem("sdr_fav_recv") || "[]");
      if (!Array.isArray(raw) || !raw.length) return;
      var keep = [], moved = [];
      raw.forEach(function (e) {
        if (!e) return;
        if (e.u) keep.push(e);                                    /* real receiver favourite */
        else if (e.hz || e.f || e.name || e.mode) moved.push(e);   /* frequency favourite, wrong key */
      });
      if (!moved.length) return;
      var cur = [];
      try { cur = JSON.parse(localStorage.getItem("sdr_favs") || "[]"); } catch (e) {}
      if (!Array.isArray(cur)) cur = [];
      var fixed = favSanitise(cur.concat(moved));
      try { localStorage.setItem("sdr_favs", JSON.stringify(fixed.list.slice(0, 60))); } catch (e) {}
      try { localStorage.setItem("sdr_fav_recv", JSON.stringify(keep.slice(0, 60))); } catch (e) {}
    } catch (e) {}
  }
  function favList() {
    migrateRecvMix();
    var raw = [];
    try {
      var a = JSON.parse(localStorage.getItem(FAV_KEY) || "[]");
      raw = Array.isArray(a) ? a : [];
    } catch (e) { raw = []; }
    var fixed = favSanitise(raw);
    if (fixed.changed) {
      try { localStorage.setItem(FAV_KEY, JSON.stringify(fixed.list.slice(0, 60))); } catch (e) {}
    }
    return fixed.list;
  }
  function favStore(l) {
    try { localStorage.setItem(FAV_KEY, JSON.stringify(l.slice(0, 60))); } catch (e) {}
    favBadge();
    redrawLast();
  }
  function favFind(hz, mode) {
    var l = favList(), m = String(mode || S.mode).toLowerCase();   /* modes must compare case-insensitively */
    for (var i = 0; i < l.length; i++)
      if (Math.abs(l[i].hz - hz) < 500 && String(l[i].mode || "").toLowerCase() === m) return { i: i, f: l[i] };
    return null;
  }
  function favAdd(hz, name, mode) {
    var l = favList(), m = String(mode || S.mode).toLowerCase();
    var n = Math.round(Number(hz));
    if (!isFinite(n) || n <= 0) {
      /* fall back to whatever the receiver is actually showing */
      n = Math.round(Number(S.freq) || Number(frameHz()) || 0);
    }
    if (!isFinite(n) || n <= 0) {
      try { if (window.toast) window.toast("No frequency to save yet"); } catch (e) {}
      return false;
    }
    var hit = favFind(n, m);
    if (hit) { if (name) hit.f.name = name; }
    else {
      var clean = String(name == null ? "" : name).trim();
      if (!clean || /^NaN/i.test(clean)) clean = fmtShort(n);
      l.push({ hz: n, name: clean, mode: m, t: Date.now() });
    }
    favStore(l);
    return true;
  }
  function favRemove(hz, mode) {
    var l = favList();
    var hit = favFind(hz, mode);
    if (hit) { l.splice(hit.i, 1); favStore(l); return; }
    /* unmatched: remove the first entry carrying that raw value, so a broken
       row can still be cleared by its ✕ button */
    var want = Number(hz);
    for (var i = 0; i < l.length; i++) {
      if (Number(l[i].hz) === want) { l.splice(i, 1); favStore(l); return; }
    }
  }
  function favBadge() { try { buildFavStar(); favStarSync(); } catch (e) {}
    var l = favList(), here = favFind(S.freq, S.mode);
    var b = el("sdrFavBtn"), o = el("sdrFavOpen");
    if (b) {
      b.textContent = here ? "\u2605 Saved" : "\u2606 Save";
      b.classList.toggle("on", !!here);
    }
    if (o) {
      o.textContent = "\u2605 " + l.length;
      o.classList.toggle("on", l.length > 0);
    }
  }
  /* markers: a gold line at each saved frequency, named on the spectrum */
  function favX(hz, W) {
    var span = visSpan();
    /* map from the VISIBLE centre (not S.center): the trace follows the finger, so a marker
       pinned to the receiver's centre visibly chased the drag and then snapped forward */
    var c = frameHz();
    if (!span || !c) return null;
    var lo = c - span / 2;
    if (hz < lo || hz > lo + span) return null;
    return ((hz - lo) / span) * W;
  }
  function drawFavs(g, W, H, named) {
    var l = favList();
    if (!l.length || !g) return;
    g.save();
    g.font = "700 10px ui-monospace, Menlo, Consolas, monospace";
    g.textAlign = "left";
    g.textBaseline = "top";
    for (var i = 0; i < l.length; i++) {
      var x = favX(l[i].hz, W);
      if (x === null || x < 3 || x > W - 3) continue;
      g.strokeStyle = "#ffd166";
      g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, H); g.stroke();
      if (named) {
        var lbl = "\u2605 " + String(l[i].name || "").slice(0, 14);
        var tw = g.measureText(lbl).width;
        var bx = Math.max(2, Math.min(W - tw - 4, x + 3));
        g.fillStyle = "rgba(0,0,0,.6)";
        g.fillRect(bx - 1, 1, tw + 4, 11);
        g.fillStyle = "#ffd166";
        g.fillText(lbl, bx + 1, 1.5);
      } else {
        g.fillStyle = "#ffd166";
        g.fillRect(x - 2, 0, 5, 3);
      }
    }
    g.restore();
  }
  /* tapping near a marker beats the normal tune-to-tap */
  function favHitTest(cv, clientX) {
    var l = favList();
    if (!l.length) return null;
    var r = cv.getBoundingClientRect();
    if (!r.width) return null;
    var best = null, bd = 15;
    for (var i = 0; i < l.length; i++) {
      var x = favX(l[i].hz, r.width);
      if (x === null) continue;
      var d = Math.abs(x - (clientX - r.left));
      if (d < bd) { bd = d; best = l[i]; }
    }
    return best;
  }
  function favRender() {
    var box = el("sdrFavList");
    if (!box) return;
    var l = favList();
    /* materialise the default bank on favourites that never had one, so renaming that bank
       carries them with it (otherwise they silently follow "whatever bank is first") */
    var _mig = false;
    l.forEach(function (f) { if (!f.grp) { f.grp = favGroupName(f); _mig = true; } });
    if (_mig) favStore(l);
    var body = el("sdrFavBody");
    if (!body) {
      box.innerHTML = '<div class="fav-head"></div><div id="sdrFavBody"></div>';
      body = el("sdrFavBody");
    }
    var head = box.querySelector(".fav-head");
    if (head) {
      var scanN = l.filter(function (x) { return x.scan !== false; }).length;
      head.innerHTML = '<b>\u2605 Favourites</b><small>' + l.length + ' saved \u00b7 ' + scanN + ' scanning</small>' +
        '<button type="button" class="mini" id="sdrFavAll">ALL</button>' +
        '<button type="button" class="mini" id="sdrFavNone">NONE</button>' +
        '<button type="button" class="mini" id="sdrFavClose2">\u2715</button>';
      var ba = el("sdrFavAll"), bn = el("sdrFavNone"), bc = el("sdrFavClose2");
      if (ba) ba.onclick = function (ev) { ev.stopPropagation(); favAll(true); };
      if (bn) bn.onclick = function (ev) { ev.stopPropagation(); favAll(false); };
      if (bc) bc.onclick = function (ev) { ev.stopPropagation(); favClose(); };
    }
    if (!l.length) body.innerHTML = '<div class="fav-empty">No saved stations yet. Tune something, then tap \u2606 Save (bottom row).</div>';
    else body.innerHTML = l.slice().sort(function (a, b) { return a.hz - b.hz; }).map(function (f, i) {
      return '<div class="fav-row" data-hz="' + f.hz + '" data-mode="' + (f.mode || "") + '">' +
             '<span class="fav-name">\u2605 ' + String(f.name || "").replace(/</g, "&lt;") + '</span>' +
             '<span class="fav-freq">' + fmtShort(f.hz) + " " + String(f.mode || "").toUpperCase() + '</span>' +
             '<button type="button" class="fav-check' + ((f.scan === false) ? "" : " on") + '" ' +
                    'data-hz="' + f.hz + '" data-mode="' + String(f.mode || "") + '" ' +
                    'title="tick to include in the scanner">' + ((f.scan === false) ? "\u2610" : "\u2611") + '</button>' +
             '<button type="button" class="fav-edit" data-hz="' + f.hz + '" data-mode="' + String(f.mode || "") + '" title="rename">\u270e</button>' +
             '<button type="button" class="fav-grp" data-hz="' + f.hz + '" data-mode="' + String(f.mode || "") + '" title="bank">' + favGroupName(f).replace(/</g, "&lt;") + '</button>' +
             '<button type="button" class="mini fav-x" data-hz="' + f.hz + '" data-mode="' + String(f.mode || "") + '">\u2715</button></div>';
    }).join("");
    try { fitFavList(); } catch (e) {}
    box.querySelectorAll(".fav-row").forEach(function (row) {
      row.onclick = function (ev) {
        if (ev.target.classList.contains("fav-x") || ev.target.classList.contains("fav-check") ||
            ev.target.classList.contains("fav-edit") || ev.target.classList.contains("fav-grp")) return;
        setMode(row.dataset.mode || S.mode, true);
        setFreq(+row.dataset.hz, true);
        favClose();
      };
    });
    box.querySelectorAll(".fav-edit").forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        var hit = favFind(+b.dataset.hz, b.dataset.mode);
        if (!hit) return;
        var cur = (favList()[hit.i] || {}).name || fmtShort(hit.f.hz);
        var n = window.prompt("Name for " + fmtShort(hit.f.hz) + " " + String(hit.f.mode || "").toUpperCase(), cur);
        if (n === null) return;
        renameFav(+b.dataset.hz, b.dataset.mode, n);
      };
    });
    box.querySelectorAll(".fav-grp").forEach(function (b) {
      b.onclick = function (ev) { ev.stopPropagation(); grpSheetOpen("assign", +b.dataset.hz, b.dataset.mode); };
    });
    box.querySelectorAll(".fav-check").forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        var l2 = favList();
        var hit = favFind(+b.dataset.hz, b.dataset.mode);   /* match by freq+mode, never by index */
        if (!hit) return;
        l2[hit.i].scan = (l2[hit.i].scan === false);        /* toggle: missing means "scan" */
        favStore(l2);
        var was = SCAN.on;
        if (was) scanStop();
        favRender();
        if (was) scanStart();
      };
    });
    box.querySelectorAll(".fav-x").forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        /* identify the favourite by FREQUENCY+mode. The rows are displayed sorted by frequency, so
           a list index points at a DIFFERENT favourite than the row tapped - which is why deleting
           asked for confirmation, said yes, and then appeared to do nothing (splice at NaN). */
        var hit = favFind(+b.dataset.hz, b.dataset.mode);
        if (!hit) return;
        var l2 = favList();
        var name = (l2[hit.i] || {}).name || fmtShort(+b.dataset.hz);
        if (window.confirm("Delete " + name + " from favourites?")) {
          l2.splice(hit.i, 1);
          favStore(l2);
          var was = SCAN.on; if (was) scanStop();
          favRender();
          if (was) scanStart();
        }
      };
    });
  }
  function favAll(on) {
    var l = favList();
    l.forEach(function (f) { if (on) delete f.scan; else f.scan = false; });
    favStore(l);
    var was = SCAN.on; if (was) scanStop();
    favRender();
    if (was) scanStart();
  }
  function favOpen() {
    var box = el("sdrFavList");
    if (!box) return;
    favRender();
    box.classList.toggle("hide");
    try { fitFavList(); } catch (e) {}
  }
  function favClose() { var b = el("sdrFavList"); if (b) b.classList.add("hide"); }
  function favSaveRow(show) {
    var row = el("sdrFavRow");
    if (!row) return;
    if (!show) { row.classList.add("hide"); return; }
    var inp = el("sdrFavName");
    if (inp) {
      var hint = (S.rds && S.rds.ps ? S.rds.ps + " " : "") + fmtShort(S.freq) + " " + String(S.mode).toUpperCase();
      inp.value = hint;
    }
    row.classList.remove("hide");
    if (inp) { try { inp.focus(); inp.select(); } catch (e) {} }
  }
  /* ================================================= fit the page to the screen
     #sdrView is a flex column that scrolls internally and whose children never
     shrink (`#sdrView > *{flex:0 0 auto}`), so it ALWAYS scrolled. The two canvases
     now absorb whatever height is left after the fixed rows, so frequency, modes,
     spectrum, waterfall, S-meter and status are all on screen at once - and nobody
     has to reach past the waterfall to scroll, which is how people re-tune by accident. */
  function sdrSpace() {
    var view = document.querySelector("#sdrView");
    if (!view) return null;
    var r = view.getBoundingClientRect();
    var cs = getComputedStyle(view);
    var pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    var room = (r.height > 150) ? r.height : ((window.innerHeight || 600) - r.top);
    return room - pad - 2;      /* the panel's own height is the area we must fill */
  }
  /* How tall is the app's own top bar on THIS device? The panel used a hard-coded 55px
     spacer, which left the receiver row jammed against the header on phones (the buttons
     nearly touching the clock) and squeezed the receiver list. Measure the real chrome:
     the tallest fixed/sticky element pinned to the top of the viewport that is not ours. */
  function topChromeBottom() {
    /* Chrome height = the LOWEST bottom edge of anything pinned to the top:
       the #top bar (minus its search overlay when open) or a fixed banner
       such as the weather alert. Measure bottoms, not heights, and never
       short-circuit on #top alone - on phones the bar can sit below a
       safe-area inset and grow after the first measure. */
    var chrome = 0;
    var el2 = document.getElementById("top");
    if (el2 && el2.offsetHeight > 0) {
      var hb = el2.getBoundingClientRect().bottom;
      var res = document.getElementById("results");
      if (res && res.offsetHeight > 0) hb -= res.getBoundingClientRect().height;
      if (hb > chrome) chrome = hb;
    }
    var all;
    try { all = document.querySelectorAll("body *"); } catch (e) { return Math.min(320, chrome); }
    for (var i = 0; i < all.length; i++) {
      var e = all[i];
      if (e.id === "sdrView" || (e.closest && e.closest("#sdrView"))) continue;
      var cs;
      try { cs = getComputedStyle(e); } catch (e2) { continue; }
      if (cs.position !== "fixed" && cs.position !== "sticky") continue;
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      if (!e.offsetHeight || e.offsetHeight > 320) continue;
      var r = e.getBoundingClientRect();
      if (r.height > 0 && r.top < 10 && r.bottom > chrome) chrome = r.bottom;
    }
    return Math.min(320, chrome);
  }
  function applyTopClearance() {
    /* Install the watcher on first run, whatever the current measure is: the
       top bar can grow after this (weather banner lands, safe-area settles,
       webfonts swap). On phones the first measure often happens too early,
       leaving the pad too small and the bar painting over the header row -
       which hides the short battery/signal cluster. Re-pad whenever the
       bar's height changes, and re-check a few times after showing. */
    if (!applyTopClearance._w) {
      applyTopClearance._w = true;
      try {
        var topEl = document.getElementById("top");
        if (topEl && window.ResizeObserver) {
          new ResizeObserver(function () { try { applyTopClearance(); } catch (e) {} }).observe(topEl);
        }
      } catch (e) {}
      [600, 1800, 3500].forEach(function (ms) {
        setTimeout(function () { try { applyTopClearance(); } catch (e) {} }, ms);
      });
    }
    var head = document.querySelector("#sdrView .sdr-head");
    if (!head) return;
    var view = document.getElementById("sdrView");
    if (view && view.scrollTop > 0) view.scrollTop = 0;
    var chrome = topChromeBottom();
    /* Never shrink below the current padding (the CSS floor): a stale
       small measure must not pull the header back under the top bar. */
    var floor = parseFloat(getComputedStyle(head).paddingTop) || 0;
    var pad = Math.max(chrome ? Math.round(chrome) + 8 : 0, Math.round(floor));
    if (!pad) return;      /* a real gap under the header */
    try { head.style.setProperty("padding-top", pad + "px", "important"); }
    catch (e) { head.style.paddingTop = pad + "px"; }
    dbg.topClearance = { chrome: Math.round(chrome), pad: pad };
  }
  function fitSdr(attempt) {
    attempt = attempt || 0;
    var view = document.querySelector("#sdrView");
    if (!view) { dbg.fitWhy = "no #sdrView"; return; }
    var spec = el("sdrSpectrum"), water = el("sdrWater");
    if (!spec || !water) { dbg.fitWhy = "no canvases"; return; }
    try { applyTopClearance(); } catch (e) {}
    var space = sdrSpace();
    /* NOTE: offsetParent is null for this panel even when it is plainly on screen
       (the app positions its panels absolutely), so visibility is judged from real
       geometry - that bug silently skipped the fit entirely. */
    if (view.getBoundingClientRect().height < 120 || !space || space < 200) {
      /* not laid out yet (view hidden, or the tab was just tapped): retry shortly */
      if (attempt < 8) setTimeout(function () { fitSdr(attempt + 1); }, 50 + attempt * 70);
      dbg.fitWhy = "not laid out (attempt " + attempt + ", space " + (space ? Math.round(space) : "null") + ")";
      return;
    }
    var fixed = 0, kids = view.children, i, c, cs, mt, mb;
    for (i = 0; i < kids.length; i++) {
      c = kids[i];
      /* The canvases sit inside a wrapper, so skipping only the canvases still counted their
         height in "fixed" - which made room = space - others - previous canvas height, i.e. the
         canvases could never fill more than half the free space and the rest stayed empty. */
      if (c === spec || c === water) continue;
      if (c.querySelector && c.querySelector("canvas")) continue;   /* canvas wrapper */
      if (!c.offsetHeight) continue;                          /* hidden row */
      cs = getComputedStyle(c);
      if (cs.position === "fixed") continue;                  /* keypad / sheet / favourites */
      mt = parseFloat(cs.marginTop) || 0; mb = parseFloat(cs.marginBottom) || 0;
      fixed += c.offsetHeight + mt + mb;
    }
    var room = space - fixed;
    var specH, waterH;
    /* on very short screens the canvases give up a few pixels so the squelch/volume sliders
       stay on screen without scrolling */
    var shortView = window.innerHeight <= 700;
    var phoneView = view.getBoundingClientRect().width <= 480;
    if (room < 150) {                                         /* very tight: minimum viable */
      /* the owner asked for a LONGER spectrum, and this tight branch used to give it
         only 44px (34 on short screens) - raised so the trace is readable even when
         the panel has little room. The panel scrolls internally, so nothing is lost. */
      specH = shortView ? 62 : 74; waterH = shortView ? 44 : 60;
    } else {
      /* The spectrum window on top of the waterfall is the part the owner actually
         reads, and it was cramped - it started at 92px, was raised to a 170px cap,
         and is still too small on a phone. Give it a bigger share of the free
         height and a higher cap; the waterfall keeps the remainder plus its own
         boost, and the panel scrolls internally so nothing is pushed off screen. */
      var share = phoneView ? 0.55 : 0.48;                 /* was 0.42 for both */
      var cap = phoneView ? 200 : 230;                     /* was 170 */
      specH = Math.round(Math.min(cap, Math.max(phoneView ? 118 : 96, room * share)));
      waterH = Math.round(Math.max(shortView ? 44 : 58, room - specH));
      if (specH + waterH > room) waterH = Math.max(shortView ? 44 : 58, room - specH);
    }
    /* The spectrum on top of the waterfall is the part being read, so give it a
       fixed extra drop (phones more than desktop). Previously an 82px panel of
       controls left so little "room" that the tight branch won every time and the
       spectrum stayed ~58-74px tall no matter what. The panel scrolls internally,
       so this simply pushes the trace taller - nothing is lost off-screen. */
    specH = Math.round(specH + (phoneView ? 46 : 28));

    /* Whatever is left over ALWAYS goes to the waterfall - on a 9:16 phone an unused strip used
       to sit empty under the volume slider because the tight branch used fixed minimums and the
       estimate can round down. The waterfall is the panel worth the pixels. */
    if (room > specH + waterH + 4) { waterH += Math.round(room - specH - waterH); }
    /* USER WANTS A LONGER WATERFALL: give it a fixed extra drop so it reads like a bigger
       display instead of a thin strip. The panel scrolls internally, so everything below the
       waterfall (S-meter, sliders, scan/favourites bar) simply sits lower - exactly the
       "push it all down" look. No clamps: this intentionally overflows and scrolls. */
    /* Phones: the spectrum just got ~45px taller, which pushed the S-meter below the
       fold. Take that back out of the waterfall's bonus so the meter stays visible;
       the waterfall is still far longer than the raw fit would give it. */
    var WFB = phoneView ? 152 : 140;
    waterH = Math.round(waterH + WFB);
    spec.style.height = specH + "px";
    water.style.height = waterH + "px";
    spec.style.display = "block";
    water.style.display = "block";
    layoutCanvases();
    redrawLast();
    try { drawSpecRulerStrip(); } catch (e) {}
    dbg.fitWhy = "ok";
    dbg.fit = { space: Math.round(space), fixed: Math.round(fixed), room: Math.round(room),
                specH: specH, waterH: waterH, attempt: attempt,
                viewScroll: view.scrollHeight - view.clientHeight };
  }
  /* A dedicated stylesheet, appended LAST and with !important: several sheets are
     injected after #sdrDigStyle, so equal-specificity rules there were winning and
     the trims silently did nothing. index.html itself is untouched. */
  function sdrFitCss() {
    var id = "sdrFitStyle", st = document.getElementById(id);
    if (!st) { st = document.createElement("style"); st.id = id; document.head.appendChild(st); }
    /* ALWAYS applied, outside every media query: the menu icon is SVG now, but the button's
       size and its centring must hold on any screen (a 1080-tall Fire TV never matched the
       old max-height:900px block, which is exactly why the icon was invisible there). */
    var always =
      "#sdrMenuBtn{display:inline-flex!important;align-items:center!important;justify-content:center!important;" +
      "width:32px!important;min-width:32px!important;height:28px!important;padding:0!important;font-size:0!important}" +
      "#sdrMenuBtn .sdr-bars2{display:block!important;width:18px!important;height:13px!important;visibility:visible!important;" +
      "opacity:1!important;background:none!important}" +
      "#sdrMenuBtn .sdr-bars2 rect{fill:#eaf2ff!important}";
    st.textContent = always +
      "@media (max-height:1200px){" +
      "#sdrView{padding:0 8px 8px!important}" +
      "#sdrView .sdr-head{padding:55px 0 2px!important;min-height:0!important}" +
      "#sdrView .sdr-head *{line-height:1.15!important}" +
      "#sdrView .sdr-top{margin:5px 0 0!important;gap:8px!important;min-height:0!important;align-items:center!important;" +
      "flex-wrap:nowrap!important}" +
      "#sdrPick{flex:1 1 auto!important;min-width:0!important;max-width:none!important;font-size:12.5px!important}" +
      /* the clock belongs INLINE beside the list (own-line looked like a second header);
         compact so the list keeps most of the row */
      "#sdrClock{margin:0 0 0 auto!important;flex:0 0 auto!important;order:0!important;font-size:10.5px!important;" +
      "padding:0 5px!important;height:24px!important;line-height:24px!important;opacity:.9!important}" +
      "#sdrView .sdr-top select,#sdrView .sdr-top .sdr-pill{height:26px!important;font-size:12px!important;line-height:1.1!important}" +
      "#sdrPick{flex:1 1 auto!important;min-width:0!important}" +
      "#sdrMenuBtn{width:32px!important;min-width:32px!important;height:28px!important;padding:0!important;" +
      "display:inline-flex!important;align-items:center!important;justify-content:center!important;font-size:0!important}" +
      "" +
      "#sdrSScale i{letter-spacing:0!important;text-shadow:none!important}" +
      "#sdrView .sdr-head .sdr-menu,#sdrMenuBtn2{display:none!important}" +
      "#sdrView .sdr-freqrow{margin:0!important;min-height:0!important}" +
      "#sdrFreq{font-size:clamp(120px, 17vw, 220px)!important;width:100%!important;line-height:1.0!important;margin:0px 0 0!important;letter-spacing:.5px!important}" +
      "#sdrView .sdr-sub{display:none!important}" +
      "#sdrView .sdr-modes{margin:2px 0 0!important;gap:4px!important}" +
      "#sdrView .sdr-modes button{padding:3px 6px!important;font-size:11.5px!important;line-height:1.1!important}" +
      "#sdrView .sdr-scale{margin:0!important;font-size:11px!important;line-height:1.1!important;min-height:0!important}" +
      "#sdrZoomRow{margin:2px 0!important;font-size:11px!important;min-height:0!important}" +
      "#sdrZoomRow *{line-height:1.1!important}" +
      "#sdrView .sdr-meter{margin:2px 0 0!important;padding:2px 0!important;gap:6px!important;min-height:0!important}" +
      "#sdrView .sdr-track{height:27px!important}" +
      ".sdr-sval{font-size:14px!important}#sdrDbm{font-size:10.5px!important}" +
      "#sdrView .sdr-status{margin:1px 0 0!important;padding:1px 0!important;font-size:11.5px!important;line-height:1.15!important;min-height:0!important}" +
      "#sdrAudioHint{margin:2px 0!important;padding:2px 8px!important;font-size:11.5px!important}" +
      "#sdrView .sdr-bottom{margin:9px 0 2px!important;padding:0!important;position:relative!important;" +
      "min-height:44px!important;display:flex!important;align-items:center!important;" +
      "justify-content:space-between!important;gap:10px!important}" +
      /* The power switch used to be absolutely centred in the bottom bar with !important.
         That pinned it over the middle of the waterfall, and it silently overrode every
         attempt to move the button somewhere sensible. It is an ordinary item in the row
         with the clock now. */
      /* The power switch: big, green, glued to the right-hand end of the row with the
         clock, and never hidden by any width rule. It was previously a 19px sliver that
         was easy to miss entirely. */
      /* Small power button, tucked immediately to the RIGHT of the clock in the row that
         holds the receiver list. The list takes the spare width, then the clock, then this.
         (It used to be order:99 + margin-left:auto, which shoved it to the far end.) */
      /* Power switch: the very top-right corner of the page, immediately right of the
         menu button, small. This is where the owner has been pointing all along. */
      "#sdrDot{flex:0 0 auto!important;margin:0 0 0 6px!important;display:inline-block!important;}" +
      "#sdrConnBtn{position:static!important;left:auto!important;top:auto!important;transform:none!important;" +
      "order:0!important;flex:0 0 auto!important;margin:0 0 0 6px!important;display:inline-flex!important;" +
      "align-items:center!important;justify-content:center!important;visibility:visible!important;" +
      "height:24px!important;min-width:0!important;padding:0 9px!important;font-size:10.5px!important;" +
      "font-weight:800!important;letter-spacing:.2px!important;border-radius:12px!important;white-space:nowrap!important}" +
      "#sdrPick{order:1!important;flex:1 1 auto!important;min-width:0!important}" +
      "#sdrClock{order:0!important}" +
      "#sdrView .sdr-top{flex-wrap:nowrap!important}" +
      "@media (max-width:440px){#sdrConnBtn{display:inline-flex!important}}" +
      "#sdrView .sdr-bottom>*{flex:0 0 auto!important}" +
      "#sdrView .sdr-status{margin-top:10px!important;padding:2px 0 1px!important;line-height:1.4!important}" +
      "#sdrAudioHint{margin:5px 0!important;padding:3px 9px!important}" +
      "#sdrView .sdr-scale{margin:2px 0 1px!important}" +
      "#sdrView .sdr-rds{margin:2px 0 0!important;padding:2px 6px!important;font-size:10.5px!important;line-height:1.15!important}" +
      "}" +
      /* very short panels (old phones, small landscape): give up the panel title and
         the step line - the app's own header already names the page - so the Connect
         button and the S-meter stay reachable without scrolling. */
      "@media (max-height:760px){" +
            "#sdrView .sdr-head{padding:55px 0 0!important}" +
      "#sdrFreq{font-size:clamp(90px, 15vw, 200px)!important}" +
      "#sdrZoomRow{margin:1px 0!important}" +
      "#sdrView .sdr-modes button{padding:2px 5px!important;font-size:11px!important}" +
            "}" +
      "@media (max-height:600px){" +
      "#sdrFreq{font-size:clamp(70px, 13vw, 160px)!important}" +
      "#sdrView .sdr-top{margin:2px 0 0!important}" +
      "#sdrView .sdr-modes button{padding:2px 5px!important;font-size:11px!important}" +
      "#sdrView .sdr-scale{margin:0!important}" +
      "#sdrView .sdr-meter{margin:2px 0 0!important;padding:1px 0!important}" +
      "#sdrView .sdr-status{margin-top:4px!important;padding:0!important;font-size:11px!important}" +
      "#sdrView .sdr-bottom{margin-top:4px!important;min-height:34px!important}" +
      "#sdrConnBtn{height:28px!important;font-size:12px!important}" +
      "#sdrSpecRuler{height:15px!important}" +
      "@media (max-height:800px){#sdrLive{flex-direction:row!important;gap:6px!important;padding:3px 6px!important}" +
      ".sdr-live .lv{flex:1 1 0;min-width:0;min-height:20px}" +
      ".sdr-live label{width:auto!important;font-size:10px!important}" +
      ".sdr-live b{min-width:34px!important;font-size:10.5px!important}" +
      ".sdr-live input[type=range]{height:18px!important}}" +
      "}" +
      /* ---- S-meter as a discrete LED bar (31 segments, blue on dark) ---- */
      "#sdrView .sdr-track{height:27px!important;border-radius:5px!important;background:#141a21!important;" +
      "border:1px solid #232c36!important;overflow:hidden!important}" +
      "#sdrSmeterBar{opacity:0!important}" +
      "#sdrLeds{position:absolute;inset:0;display:flex;gap:1px;padding:1px;pointer-events:none;z-index:2}" +
      "#sdrLeds i{flex:1 1 0;min-width:0;background:#1c232b;border-radius:1px}" +
      "#sdrLeds i.on{background:#00aef0;box-shadow:0 0 5px rgba(0,174,240,.6)}" +
      "#sdrLeds i.on.hi{background:#ff3b3b;box-shadow:0 0 5px rgba(255,59,59,.65)}" +
      /* ---- auto-scale by ratio: the frequency always fits, whatever the screen ---- */
      "#sdrFreq{white-space:nowrap!important;max-width:100%!important}" +
      /* ---- favourites-only scanner + a readable receiver picker ---- */
      ".sdr-scan{display:flex;align-items:center;gap:8px;margin:12px 0 0;padding:6px 8px;" +
      "background:#101722;border:1px solid #2a2f3a;border-radius:10px}" +
      "#sdrScanBtn{flex:0 0 auto;height:30px;padding:0 12px;border-radius:8px;border:1px solid #2a3648;" +
      "background:#16202c;color:#9fe8ff;font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap}" +
      "#sdrScanBtn.on{background:#0f2a1a;border-color:#1f6b3f;color:#5ef2a0}" +
      "#sdrMeterBarBtn.on,#sdrMeterAnaBtn.on{background:#0f2a1a;border-color:#1f6b3f;color:#5ef2a0}" +
      "#sdrView .sdr-meter{margin-bottom:18px!important}" +
      "#sdrView .sdr-meter.analog-on #sdrLeds,#sdrView .sdr-meter.analog-on .sdr-track,#sdrView .sdr-meter.analog-on .sdr-lbl,#sdrView .sdr-meter.analog-on i,#sdrView .sdr-meter.analog-on b,#sdrView .sdr-meter.analog-on #sdrSScaleMark{display:none!important}" +
      "#sdrFavOpenScan{flex:0 0 auto;height:30px;padding:0 12px;border-radius:8px;border:1px solid #2a3648;background:#16202c;color:#9fe8ff;font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap}" +
      "#sdrScanInfo{flex:1 1 auto;min-width:0;font:11.5px/1.25 ui-monospace,Consolas,monospace;color:#8a94a6;" +
      "white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "#sdrScanInfo.hot{color:#ffcc55}" +
      "#sdrPickBtn{flex:1 1 auto!important;min-width:0!important;height:32px!important;display:flex;" +
      "align-items:center;gap:6px;padding:0 10px!important;border-radius:8px!important;border:1px solid #2a3648;" +
      "background:#141c27;color:#e8f1fa;font-size:14px!important;cursor:pointer;text-align:left}" +
      "#sdrPickBtn span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      "#sdrPick.sdr-pick-native{position:absolute!important;width:1px!important;height:1px!important;opacity:0!important;pointer-events:none!important}" +
      "#sdrPickBtn i{flex:0 0 auto;font-style:normal;color:#7c8798}" +
      ".sdr-picksheet{position:fixed;inset:0;z-index:60;background:rgba(4,7,12,.97);display:flex;" +
      "flex-direction:column;padding:calc(var(--safe-t,0px) + 10px) 12px 12px}" +
      ".sdr-picksheet.hide{display:none!important}" +
      ".sdr-pickhead{display:flex;gap:8px;align-items:center;margin-bottom:8px}" +
      "#sdrPickSearch{flex:1 1 auto;min-width:0;height:36px;border-radius:9px;border:1px solid #2a3648;" +
      "background:#0d141d;color:#e8f1fa;font-size:14px;padding:0 10px}" +
      "#sdrPickClose{flex:0 0 auto;width:36px;height:36px;border-radius:9px;border:1px solid #2a3648;" +
      "background:#16202c;color:#e8f1fa;font-size:16px;cursor:pointer}" +
      "#sdrPickList{flex:1 1 auto;overflow:auto;-webkit-overflow-scrolling:touch}" +
      ".sdr-pickrow{display:flex;align-items:center;gap:8px;padding:11px 10px;border-bottom:1px solid #1b2430;" +
      "color:#e8f1fa;font-size:14.5px;cursor:pointer}" +
      ".sdr-pickrow:active{background:#16202c}" +
      ".sdr-pickrow.cur{background:#12212e;color:#9fe8ff}" +
      ".sdr-pickrow b{flex:0 0 auto;font-size:10.5px;font-weight:700;color:#0b1218;background:#7fd0ff;" +
      "border-radius:5px;padding:2px 5px}" +
      ".sdr-pickrow span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      /* star that pins a receiver to the top of the picker */
      ".sdr-pickrow span.fav{flex:0 0 auto;width:26px;text-align:center;font-size:16px;" +
      "color:#5c6a7d;overflow:visible}" +
      ".sdr-pickrow span.fav.on{color:#ffd24a;text-shadow:0 0 8px rgba(255,210,74,.55)}" +
      ".sdr-favhead{position:sticky;top:0;z-index:2;padding:7px 10px;font-size:11px;" +
      "font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#8fd8ea;" +
      "background:#0d1620;border-bottom:1px solid #1b2430}" +
      /* ---- receiver list gets its width back; a favourite star beside the frequency ---- */
      "#sdrView .sdr-top{gap:6px!important}" +
      "#sdrMenuBtn{flex:0 0 auto!important;min-width:26px!important;padding:0 5px!important}" +
      "#sdrPick{flex:1 1 auto!important;min-width:0!important;max-width:none!important;" +
      "font-size:12.5px!important;text-overflow:ellipsis!important}" +
      /* the clock stays visible at every width - the power switch sits beside it */
      ".sdr-favstar{flex:0 0 auto;width:36px;height:36px;border-radius:10px;background:#1a2230;" +
      "border:1px solid #2a3648;color:#7c8798;font-size:20px;line-height:1;cursor:pointer;" +
      "padding:0;display:flex;align-items:center;justify-content:center;transition:all .12s}" +
      ".sdr-favstar:active{transform:scale(.94)}" +
      ".sdr-favstar.on{color:#ffd166;border-color:#6b5a24;background:#241f10;" +
      "box-shadow:0 0 10px rgba(255,209,102,.28)}" +
      "@media (max-height:800px){#sdrLive{flex-direction:row!important;gap:6px!important;padding:3px 6px!important}" +
      ".sdr-live .lv{flex:1 1 0;min-width:0;min-height:20px}" +
      ".sdr-live label{width:auto!important;font-size:10px!important}" +
      ".sdr-live b{min-width:34px!important;font-size:10.5px!important}" +
      ".sdr-live input[type=range]{height:18px!important}" +
      "#sdrScan{margin:2px 0 0!important;padding:4px 6px!important}}" +
      "";
  }
  /* The ☰ sat at the far right of the top row with margin-left:auto, which wrapped it
     onto its own line on a phone (the owner read that as "the menu at the bottom").
     Put it immediately beside the receiver picker and draw it as two bars. */
  function moveMenuButton() {
    var old = el("sdrMenuBtn2");
    if (old && old.parentNode) old.parentNode.removeChild(old);   /* the bottom "☰ Menu" */
    var sel = el("sdrPick"), mb = el("sdrMenuBtn");
    if (!sel || !mb) return;
    if (!mb.dataset.beside) {
      mb.dataset.beside = "1";
      mb.style.marginLeft = "4px";
      mb.style.flex = "0 0 auto";
      mb.setAttribute("title", "settings");
      mb.setAttribute("aria-label", "settings");
      /* Two real boxes, not a gradient: a CSS-gradient glyph rendered blank on the
         owner's device (font-size:0 on the button also made any glyph vanish). */
      /* Inline SVG with solid rects: immune to font-size:0, to button styling, and to any
         stylesheet that fails to apply. Measured rects in the verification. */
      mb.innerHTML = '<svg class="sdr-bars2" width="18" height="13" viewBox="0 0 18 13" ' +
        'aria-hidden="true" focusable="false" style="display:block">' +
        '<rect x="0" y="0" width="18" height="3" fill="#eaf2ff"></rect>' +
        '<rect x="0" y="5" width="18" height="3" fill="#eaf2ff"></rect>' +
        '<rect x="0" y="10" width="18" height="3" fill="#eaf2ff"></rect></svg>';
      /* LEFT of the receiver picker */
      if (sel.parentNode) sel.parentNode.insertBefore(mb, sel);
    }
  }
  function wireFit() {
    var run = function () { requestAnimationFrame(function () { fitSdr(0); try { alignSmeterScale(); } catch (e) {} }); };
    window.addEventListener("resize", function () { setTimeout(function () { try { applyTopClearance(); fitSdr(0); } catch (e) {} }, 60); });
    if (S.fitWired) { run(); return; }
    S.fitWired = true;
    /* the view is shown by toggling its class - that is the moment to measure */
    var view = document.querySelector("#sdrView");
    if (view && window.MutationObserver) {
      new MutationObserver(function () { if (!view.classList.contains("hide")) run(); })
        .observe(view, { attributes: true, attributeFilter: ["class", "style"] });
    }
    var tab = el("viewSdr");
    if (tab) tab.addEventListener("click", function () { setTimeout(run, 30); });
    window.addEventListener("resize", function () { setTimeout(run, 40); });
    window.addEventListener("orientationchange", function () { setTimeout(run, 120); });
    if (window.visualViewport) window.visualViewport.addEventListener("resize", function () { setTimeout(run, 40); });
    var st = document.getElementById("sdrDigStyle");
    if (st && st.textContent.indexOf("/* fit-compact2 */") < 0) { st.textContent += "/* fit-compact2 */"; }
    sdrFitCss();
        /* BIG frequency + clean status strip. The fit sheets shrink #sdrFreq to 46/40/34px
           and leave the status pills INSIDE it at that same size, which is what makes
           the top bar spill over the digits. This is appended last (sdrFitCss runs only
           once) with !important, so it wins on every screen: digits are vw-scaled and
           big, the status strip drops to a small font and stays on its own line above
           them. */
        if (st && st.textContent.indexOf("/* big-freq-status */") < 0) {
          st.textContent += "/* big-freq-status */" +
            "#sdrFreq{font-size:clamp(90px,18vw,320px)!important;line-height:1.05!important;" +
            "letter-spacing:.5px!important;white-space:nowrap!important;max-width:100%!important;" +
            "overflow-x:auto!important;scrollbar-width:none!important;-ms-overflow-style:none!important}" +
            "#sdrFreq::-webkit-scrollbar{display:none!important}" +
            "#sdrFreq .sdr-statusbar{font-size:10.5px!important;line-height:1.15!important;margin:0 0 3px!important;" +
            "flex-wrap:nowrap!important;gap:4px!important}" +
            "#sdrFreq .sdr-statusbar .st-pill{font-size:10.5px!important;line-height:1.2!important;" +
            "padding:1px 5px!important}";
        }
        run();
  }
  /* S-meter scale. The bar spans -127..-13 dBm linearly, which is exactly
     S0..S9 (6 dB per unit) plus +10..+60 over S9 - so ticks placed by the same
     formula line up with the bar for any calibration offset. */
  var S_TICKS = [["S0",0],["1",1],["3",3],["5",5],["7",7],["9",9],
                 ["+10",10],["+20",20],["+30",30],["+40",40],["+50",50],["+60",60]];
  function tickPct(n) {
    var dbm = (n <= 9) ? (-127 + 6 * n) : (-73 + n);
    return (dbm + 127) / 114 * 100;
  }
  /* S-meter scale: its own full-width row BELOW the meter. It was put inside the
     meter row, which is a flex row, so it never showed on the owner's device. */
  var S_TICKS = [["S0",0],["1",1],["3",3],["5",5],["7",7],["9",9],
                 ["+10",10],["+20",20],["+30",30],["+40",40],["+50",50],["+60",60]];
  function tickPct(n) {
    var dbm = (n <= 9) ? (-127 + 6 * n) : (-73 + n);
    return (dbm + 127) / 114 * 100;
  }
  /* S-meter scale, pinned to the METER BAR's own box. It was full width, so its
     numbers could not line up with a bar that only occupies part of the row (the
     S-value and dBm text sit beside it) - the owner saw the scale "going across the
     screen" instead of under the meter reading. */
  var S_TICKS = [["S0",0],["1",1],["3",3],["5",5],["7",7],["9",9],
                 ["+10",10],["+20",20],["+30",30],["+40",40],["+50",50],["+60",60]];
  function tickPct(n) {
    var dbm = (n <= 9) ? (-127 + 6 * n) : (-73 + n);
    return (dbm + 127) / 114 * 100;
  }
  var S_SCALE_INSET = 14;      /* the strip is WIDER than the bar so the end numbers fit inside */
  function alignSmeterScale() {
    var meter = document.querySelector("#sdrView .sdr-meter");
    var track = document.querySelector("#sdrView .sdr-track");
    var wrap = el("sdrSScale");
    if (!meter || !track || !wrap) return;
    var tw = track.offsetWidth || 0;
    if (!tw) return;
    /* The strip extends past the bar at both ends - but never past the METER'S own box, or the
       numbers would sit outside the frame (which is exactly what the owner kept seeing). */
    var mcs = getComputedStyle(meter);
    var padL = parseFloat(mcs.paddingLeft) || 0, padR = parseFloat(mcs.paddingRight) || 0;
    var contentW = Math.max(40, (meter.clientWidth || tw) - padL - padR);
    var wantLeft = track.offsetLeft - S_SCALE_INSET;
    var left = Math.max(0, Math.min(wantLeft, contentW - 40));
    var width = Math.min(contentW - left, tw + S_SCALE_INSET * 2);
    var insetUsed = Math.max(0, track.offsetLeft - left);      /* real inset, may be small */
    var stripW = width;
    wrap.style.left = left + "px";
    wrap.style.width = width + "px";
    wrap.style.top = (track.offsetTop + track.offsetHeight + 3) + "px";
    var ticks = wrap.querySelectorAll("b"), labs = wrap.querySelectorAll("i");
    S_TICKS.forEach(function (tk, i2) {
      var x = insetUsed + (tickPct(tk[1]) / 100) * tw;
      var lab = labs[i2];
      if (ticks[i2]) ticks[i2].style.left = x.toFixed(1) + "px";
      if (!lab) return;
      /* keep the label inside the strip by its own width, so no number can hang outside */
      var w = lab.offsetWidth || 14, half = w / 2;
      var lx = x;
      if (lx - half < 1) lx = 1 + half;
      if (lx + half > stripW - 1) lx = stripW - 1 - half;
      lab.style.left = lx.toFixed(1) + "px";
    });
    dbg.sscaleAlign = { left: left, width: Math.round(width), top: wrap.style.top,
                        trackLeft: track.offsetLeft, trackW: tw, insetUsed: Math.round(insetUsed),
                        meterContentW: Math.round(contentW) };
  }
  
  /* ---------- S-meter LED bar: 31 discrete segments, blue on dark ----------
     The reference is a segmented LED bargraph: 31 tall thin segments, lit ones bright blue
     (#00aef0), unlit near-black, with white S labels and red +dB labels. The app's own
     #sdrSmeterBar still receives the real value from the radio, so the LEDs are driven from ITS
     width - the app's telemetry path is left completely alone. */
  var LED_COUNT = 31, LED_TARGET_W = 10;
  function ledCountFor(track) {
    var tw = track.clientWidth || 0;
    var n = Math.round(tw / LED_TARGET_W);
    return Math.max(18, Math.min(80, n));      /* ~31 on a phone, more on a wide screen */
  }
  function buildLeds(n) {
    var track = document.querySelector("#sdrView .sdr-track");
    if (!track) return;
    var old = track.querySelector("#sdrLeds");
    if (old) old.parentNode.removeChild(old);
    var box = document.createElement("div");
    box.id = "sdrLeds";
    var h = "";
    for (var i = 0; i < n; i++) h += "<i></i>";
    box.innerHTML = h;
    track.appendChild(box);
    LED_COUNT = n;
  }
  function setLeds(pct) {
    var box = document.querySelector("#sdrLeds");
    if (!box) return;
    pct = pct < 0 ? 0 : (pct > 100 ? 100 : pct);
    var n = Math.round(pct / 100 * LED_COUNT);
    /* the +dB region reads RED, exactly like a real S-meter: a segment is hot when its centre
       sits at or past the +10 tick (tickPct(10) = 56.14% of the span). Below that it is blue. */
    var hot = tickPct(10);
    var kids = box.children;
    for (var i = 0; i < kids.length; i++) {
      var want = "", cls;
      if (i < n) {
        var centre = (i + 0.5) / LED_COUNT * 100;
        want = (centre >= hot) ? "on hi" : "on";
      }
      cls = kids[i].className;
      if (cls !== want) kids[i].className = want;
    }
    dbg.leds = { pct: Math.round(pct), lit: n, of: LED_COUNT,
                 hotFrom: Math.round(hot), red: [...kids].filter(function (k) { return k.className === "on hi"; }).length };
    dbg.ledTest = setLeds;   /* test hook */
  }
  function syncLeds() {
    var bar = el("sdrSmeterBar"), track = document.querySelector("#sdrView .sdr-track");
    if (!bar || !track) return;
    var tw = track.clientWidth || 0;
    if (!tw) return;
    if (ledCountFor(track) !== LED_COUNT && track.querySelector("#sdrLeds")) buildLeds(ledCountFor(track));
    var bw = bar.getBoundingClientRect().width || 0;   /* the app keeps this width live */
    setLeds((bw / tw) * 100);
    dbg.leds.w = Math.round(tw);
  }
  function startLeds() {
    buildLeds(ledCountFor(document.querySelector("#sdrView .sdr-track")));
    syncLeds();
    if (!window.__ledTimer) window.__ledTimer = setInterval(function () { syncLeds(); try { pickerTick(); } catch (e) {} }, 100);
  }
  function buildSmeterScale() {
    var meter = document.querySelector("#sdrView .sdr-meter");
    var track = document.querySelector("#sdrView .sdr-track");
    if (!meter || !track) return;
    var old = el("sdrSScale");
    if (old && old.parentNode) old.parentNode.removeChild(old);
    meter.style.position = "relative";
    var pad = parseFloat(getComputedStyle(meter).paddingBottom) || 0;
    if (pad < 24) meter.style.paddingBottom = (pad + 24) + "px";
    var wrap = document.createElement("div");
    wrap.id = "sdrSScale";
    wrap.setAttribute("style", "position:absolute;height:16px;display:block;" +
      "font:10px/1 monospace;color:rgba(214,230,246,.82);user-select:none;z-index:3");
    S_TICKS.forEach(function (tk) {
      var pct = tickPct(tk[1]);
      var tick = document.createElement("b");
      tick.setAttribute("style", "position:absolute;top:0;left:0;width:1px;" +
        "height:" + (tk[1] === 0 || tk[1] === 9 || tk[1] === 60 ? "4" : "2") + "px;" +
        "background:" + (tk[1] >= 10 ? "rgba(255,90,90,.85)" : "rgba(214,230,246,.6)") +
        ";transform:translateX(-50%)");
      var lab = document.createElement("i");
      /* "S0" at 0% and "+60" at 100% were half outside the meter box (the owner circled
         them spilling out of the frame): the outermost labels anchor to the edges instead
         of being centred on their tick. */
      /* positions are set in px by alignSmeterScale (against the bar, inside the wider strip) */
      lab.setAttribute("style", "position:absolute;top:5px;transform:translateX(-50%);" +
        "font-style:normal;white-space:nowrap;font-weight:700;" +
        "color:" + (tk[1] >= 10 ? "#ff5a5a" : "rgba(232,240,248,.95)"));
      lab.textContent = tk[0];
      wrap.appendChild(tick);
      wrap.appendChild(lab);
    });
    var mark = document.createElement("span");
    mark.id = "sdrSScaleMark";
    mark.setAttribute("style", "position:absolute;top:0;width:1px;height:5px;background:#ffd166;left:0%");
    wrap.appendChild(mark);
    meter.appendChild(wrap);
    alignSmeterScale();
    if (!el("sdrLeds")) startLeds(); else syncLeds();
    dbg.sscale = { count: wrap.querySelectorAll("i").length, pct: S_TICKS.map(function (x) {
      return [x[0], +tickPct(x[1]).toFixed(1)]; }) };
  }
  function wireAudioHintUI() {
    if (el("sdrAudioHint")) return;
    var st = document.querySelector("#sdrView .sdr-status") || document.querySelector(".sdr-status");
    if (!st || !st.parentNode) return;
    var b = document.createElement("button");
    b.id = "sdrAudioHint";
    b.type = "button";
    b.className = "mini hide";
    b.setAttribute("style", "margin:4px 0 2px;color:#ffd166;border-color:#ffd166");
    b.textContent = "\ud83d\udd07 Tap for audio";
    st.parentNode.insertBefore(b, st.nextSibling);
    var ds = document.getElementById("sdrDigStyle");
    if (ds && ds.textContent.indexOf("#sdrAudioHint") < 0) {
      ds.textContent += "#sdrAudioHint.hide{display:none!important}#sdrAudioHint{font-weight:700}";
    }
  }
  function wireFavs() {
    if (el("sdrFavBtn")) { favBadge(); return; }
    var bottom = document.querySelector("#sdrView .sdr-bottom") || document.querySelector(".sdr-bottom");
    if (!bottom) return;
    var wrap = document.createElement("span");
    wrap.id = "sdrFavWrap";
    wrap.setAttribute("style", "display:inline-flex;gap:6px;align-items:center");
    /* The two star buttons that sat beside the power switch are gone at the owner's
       request: saving is one tap on the star beside the frequency, and the saved list
       opens from the menu. The wrapper stays - the menu row hangs off it. */
    wrap.innerHTML = '';
    bottom.appendChild(wrap);
    var row = document.createElement("div");
    row.id = "sdrFavRow";
    row.className = "sdr-favrow hide";
    row.innerHTML = '<input id="sdrFavName" type="text" placeholder="station name" autocomplete="off">' +
                    '<button id="sdrFavOk" type="button" class="mini">Save</button>' +
                    '<button id="sdrFavCancel" type="button" class="mini">Cancel</button>';
    var anchor = el("sdrRds") || document.querySelector(".sdr-meter");
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(row, anchor.nextSibling);
    else bottom.parentNode.insertBefore(row, bottom);
    var list = document.createElement("div");
    list.id = "sdrFavList";
    list.className = "sdr-favlist hide";
    list.innerHTML = '<div class="fav-head"><span>\u2605 Saved stations</span>' +
                     '<button id="sdrFavClose" type="button" class="mini">\u2715</button></div><div id="sdrFavBody"></div>';
    var host = document.querySelector("#sdrView") || bottom.parentNode;
    host.appendChild(list);
    var st = document.getElementById("sdrDigStyle");
    if (st && st.textContent.indexOf(".sdr-favlist{") < 0) {
      st.textContent += ".sdr-favrow{display:flex;gap:6px;align-items:center;margin:6px 0 2px}" +
        ".sdr-favrow.hide{display:none!important}" +
        "#sdrFavName{flex:1;min-width:90px;background:#0b1622;color:#cfd8e3;border:1px solid #1d3a52;" +
        "border-radius:6px;padding:5px 7px;font-size:13px}" +
        ".sdr-favlist{position:fixed;left:0;right:0;bottom:0;max-height:64vh;overflow:auto;z-index:60;" +
        "background:#0a1220;border-top:1px solid #1d3a52;padding:8px 10px 14px}" +
        ".sdr-favlist.hide{display:none!important}" +
        ".fav-head{display:flex;justify-content:space-between;align-items:center;font-weight:700;color:#ffd166;margin-bottom:6px}" +
        ".fav-row{display:flex;gap:8px;align-items:center;padding:7px 4px;border-bottom:1px solid #142331}" +
        ".fav-name{flex:1;color:#e8eef5;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
        ".fav-freq{color:#00e5ff;font-size:12px;white-space:nowrap}" +
        ".fav-empty{opacity:.75;padding:8px 2px}" +
      /* ---- favourites sheet: full height, check marks, ALL/NONE ---- */
      ".sdr-favlist{max-height:84vh!important;border-radius:14px 14px 0 0!important;" +
      "border:1px solid #2a3648;border-bottom:0;background:#0c131c}" +
      ".fav-head{display:flex;gap:8px;align-items:center;position:sticky;top:0;background:#0c131c;" +
      "padding:8px 4px;z-index:2}" +
      ".fav-head b{flex:1 1 auto;color:#ffd166;font-size:14px;font-weight:700}" +
      ".fav-head small{color:#7c8798;font-weight:600;font-size:11px}" +
      ".fav-head button{flex:0 0 auto;font-size:11px!important;padding:5px 9px!important}" +
      "#sdrFavBody{padding-bottom:14px}" +
      ".fav-check{flex:0 0 auto;width:30px;height:30px;border-radius:8px;border:1px solid #33404f;" +
      "background:#141c27;color:#6f7a8a;font-size:16px;line-height:1;cursor:pointer;padding:0}" +
      ".fav-check.on{border-color:#6b5a24;background:#241f10;color:#ffd166}" +
      ".fav-row{padding:8px 4px!important}" +
      /* ---- favourites list: real scrolling + buttons that hold their text ---- */
      ".sdr-favlist{display:flex!important;flex-direction:column!important;" +
      "max-height:min(84vh,660px)!important;overflow:hidden!important}" +
      ".fav-head{position:static!important;flex:0 0 auto!important;flex-wrap:wrap;row-gap:6px}" +
      ".fav-head b{flex:1 1 auto;min-width:120px}" +
      "#sdrFavBody{flex:1 1 auto!important;min-height:0!important;overflow-y:auto!important;" +
      "overflow-x:hidden!important;-webkit-overflow-scrolling:touch!important;" +
      "overscroll-behavior:contain!important;touch-action:pan-y!important;padding-bottom:22px!important}" +
      ".fav-head button{flex:0 0 auto!important;height:30px!important;min-width:50px!important;width:auto!important;max-width:none!important;display:inline-flex!important;" +
      "align-items:center!important;justify-content:center!important;font-size:11px!important;" +
      "line-height:1!important;white-space:nowrap!important;overflow:hidden!important;padding:0 8px!important}" +
      ".fav-check{display:inline-flex!important;align-items:center!important;justify-content:center!important;" +
      "font-size:15px!important;line-height:1!important;overflow:hidden!important;padding:0!important}" +
      ".fav-x{display:inline-flex!important;align-items:center!important;justify-content:center!important;" +
      "font-size:13px!important;line-height:1!important;min-width:34px!important;height:30px!important;" +
      "overflow:hidden!important;padding:0!important}" +
      ".fav-row{gap:6px!important}" +
      ".fav-scan,.fav-check,.fav-x{flex:0 0 auto!important}" +
      /* ---- squelch + volume live on the front page, under the scanner row ---- */
      ".sdr-live{display:flex;flex-direction:column;gap:3px;margin:5px 0 0;padding:4px 8px;" +
      "background:#101722;border:1px solid #2a2f3a;border-radius:10px}" +
      ".sdr-live .lv{display:flex;align-items:center;gap:7px;min-height:22px}" +
      /* squelch on its own line, volume below it - each slider spans the full width of the page */
      ".sdr-live{display:flex!important;flex-direction:column!important;gap:7px!important}" +
      ".sdr-live .lv{flex:0 0 auto!important;width:100%!important}" +
      ".sdr-live .lv label{flex:0 0 auto!important;min-width:62px!important}" +
      ".sdr-live .lv input[type=range]{flex:1 1 auto!important;width:100%!important;min-width:0!important;display:block!important}" +
      ".sdr-live .lv b{flex:0 0 auto!important;min-width:34px!important;text-align:right!important}" +
      ".sdr-live label{flex:0 0 auto;width:52px;font-size:10.5px;font-weight:700;color:#8a94a6;" +
      "text-transform:uppercase;letter-spacing:.6px}" +
      ".sdr-live input[type=range]{flex:1 1 auto;min-width:0;height:20px;accent-color:#00e5ff}" +
      ".sdr-live b{flex:0 0 auto;min-width:44px;text-align:right;font:11px/1 ui-monospace,Consolas,monospace;" +
      "color:#9fe8ff}" +

      /* ---- favourite: rename + group chips, and a group picker sheet ---- */
      ".fav-grp{flex:0 0 auto;max-width:96px;font-size:10.5px!important;font-weight:700;padding:4px 7px!important;" +
      "border-radius:6px!important;border:1px solid #2f4a63!important;background:#12212e!important;" +
      "color:#9fe8ff!important;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".fav-edit{flex:0 0 auto;width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;" +
      "font-size:14px!important;line-height:1!important;padding:0!important;border-radius:8px!important;" +
      "border:1px solid #33404f!important;background:#141c27!important;color:#8fa2b8!important;cursor:pointer}" +
      "#sdrScanGrp{flex:0 0 auto;height:30px;padding:0 9px!important;border-radius:8px!important;" +
      "border:1px solid #2f4a63!important;background:#12212e!important;color:#9fe8ff!important;" +
      "font-size:11.5px!important;font-weight:700;cursor:pointer;white-space:nowrap;max-width:110px;" +
      "overflow:hidden;text-overflow:ellipsis}" +
      ".grp-row{display:flex;gap:8px;align-items:center;padding:10px;border-bottom:1px solid #1b2430;color:#e8f1fa}" +
      ".grp-row span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".grp-row small{color:#8a94a6;font-size:11px}" +
      ".grp-row.cur{background:#12212e;color:#9fe8ff}" +
      "#sdrGrpSheet .sdr-pickhead b{flex:1 1 auto;color:#ffd166}" +

      /* ---- our own draggable scrollbar (Android ignores ::-webkit-scrollbar) ---- */
      "#sdrFavBar{position:absolute;right:3px;width:13px;display:none;z-index:6;touch-action:none;" +
      "border-radius:7px;background:#0d141d}" +
      "#sdrFavThumb{position:absolute;left:2px;right:2px;top:0;height:40px;border-radius:6px;" +
      "background:#4d5f75;cursor:grab}" +
      "#sdrFavThumb.drag{background:#63799a;cursor:grabbing}" +
      "#sdrFavBody{padding-right:16px!important}" +

      /* ---- fixed-height favourites box (~5 rows) with a real, draggable scrollbar ---- */
      ".sdr-favlist{height:auto!important;max-height:none!important;overflow:hidden!important}" +
      "#sdrFavBody{overflow-y:auto!important;scrollbar-width:thin!important;" +
      "scrollbar-color:#4d5f75 #0d141d!important}" +
      "#sdrFavBody::-webkit-scrollbar{width:12px}" +
      "#sdrFavBody::-webkit-scrollbar-track{background:#0d141d;border-radius:7px}" +
      "#sdrFavBody::-webkit-scrollbar-thumb{background:#4d5f75;border-radius:7px;" +
      "border:3px solid #0d141d;min-height:36px}" +
      "#sdrFavBody::-webkit-scrollbar-thumb:hover{background:#63799a}" +



      ".fav-scan{flex:0 0 auto;font-size:10.5px;font-weight:700;padding:3px 7px!important;border-radius:6px!important;" +
      "border:1px solid #33404f!important;background:#141c27!important;color:#6f7a8a!important;cursor:pointer}" +
      ".fav-scan.on{border-color:#6b5a24!important;background:#241f10!important;color:#ffd166!important}" +

        ".mini.on{color:#ffd166;border-color:#ffd166}";
    }
    var b = el("sdrFavBtn"), o = el("sdrFavOpen");
    if (b) b.onclick = function () {
      var here = favFind(S.freq, S.mode);
      if (here) { favRemove(S.freq, S.mode); favSaveRow(false); }
      else favSaveRow(!(el("sdrFavRow") && !el("sdrFavRow").classList.contains("hide")));
    };
    if (o) o.onclick = favOpen;
    var ok = el("sdrFavOk"), cx = el("sdrFavCancel"), inp = el("sdrFavName"), cl = el("sdrFavClose");
    if (ok) ok.onclick = function () {
      favAdd(S.freq, (inp && inp.value.trim()) || fmtShort(S.freq), S.mode);
      favSaveRow(false);
    };
    if (inp) inp.onkeydown = function (ev) { if (ev.key === "Enter" && ok) ok.onclick(); };
    if (cx) cx.onclick = function () { favSaveRow(false); };
    if (cl) cl.onclick = favClose;
    favBadge();
  }

  function drawRuler(g, W, H, place) {
    if (!g || !S.center || !S.bw) return;
    var span = visSpan();
    if (!span) return;
    var step = niceStepFor(span, W < 420 ? 3 : 5);
    var c = frameHz();                        /* ruler labels glued to the FIXED frame */
    var lo = c - span / 2, hi = c + span / 2;
    var first = Math.ceil(lo / step) * step;
    var bottom = (place === "bottom");
    var y = bottom ? H - 13 : 1;
    var labels = [];
    dbg.rulerTicks = [];
    g.save();
    /* The scale sits in its own inset panel, like the VFO window moulded into the
       front of a real radio: a slightly blue-grey band, a shadow line where it
       drops away from the spectrum and a soft highlight along its inside edge. */
    var stripH = 20;
    var stripY = bottom ? (H - stripH) : 0;
    var grd = g.createLinearGradient(0, stripY, 0, stripY + stripH);
    grd.addColorStop(0, "#13212e");
    grd.addColorStop(0.55, "#0d1823");
    grd.addColorStop(1, "#091119");
    g.fillStyle = grd;
    g.fillRect(0, stripY, W, stripH);
    /* inner highlight (top) + recessed shadow (bottom) = looks cut into the panel */
    var edgeTop = bottom ? stripY : 0;
    var edgeBot = bottom ? stripY + stripH : stripH;
    g.strokeStyle = "rgba(255,255,255,.10)";
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, edgeTop + 0.5); g.lineTo(W, edgeTop + 0.5); g.stroke();
    g.strokeStyle = "rgba(0,0,0,.55)";
    g.beginPath(); g.moveTo(0, edgeBot - 0.5); g.lineTo(W, edgeBot - 0.5); g.stroke();
    g.strokeStyle = "rgba(110,165,200,.28)";
    g.beginPath(); g.moveTo(0, edgeBot + 0.5); g.lineTo(W, edgeBot + 0.5); g.stroke();
    g.font = "600 12.5px ui-monospace, Menlo, Consolas, monospace";
    g.textAlign = "center";
    g.textBaseline = "top";
    for (var f = first; f <= hi; f += step) {
      var x = ((f - lo) / span) * W;
      if (x < 12 || x > W - 12) continue;
      dbg.rulerTicks.push({ f: f, x: Math.round(x), centre: false });
      /* major tick under each number - was rgba(255,255,255,.14), too faint to see.
         Now a clearly visible white bar. */
      g.strokeStyle = bottom ? "rgba(255,255,255,.55)" : "rgba(255,255,255,.60)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(x + 0.5, bottom ? H - 13 : 0);
      g.lineTo(x + 0.5, (bottom ? H - 13 : 0) + 5);
      g.stroke();
      var lbl = span < 120000 ? (f / 1000).toFixed(0) + " kHz"
              : span < 3000000 ? (f / 1e6).toFixed(3)
              : (f / 1e6).toFixed(2);
      labels.push(lbl);
      /* every grid tick is a plain, equal label - NO special bold/cyan treatment
         for the frequency that happens to sit under the centre marker. The old
         "centre" branch snapped that one tick to the exact middle and rounded it
         to the dial, which made it stand out, read inaccurately and crowd the
         ruler. The dial itself is still marked by the drawn centre line/marker. */
      g.font = "600 12.5px ui-monospace, Menlo, Consolas, monospace";
      /* dimmer than before - the owner said it was too bright against the panel */
      g.fillStyle = "rgba(168,199,216,.92)";
      g.fillText(lbl, x, y + 3);
    }
    /* Minor subdivision ticks between the labelled marks - like a VFO ruler.
       Each labelled step is split into 4 equal parts so you get a small bar at
       25/50/75 between the major numbers, giving a real ruler feel.
       USER REQUEST (visible): these were rgba(160,185,210,.35) - a faint grey-blue
       no one could see. Now bright white so the quarter/three-quarter marks read
       clearly against the dark spectrum. */
    var mStep = step / 4;                 /* 4 subdivisions per major cell */
    var majorH = 5;                       /* length of a major tick on the top strip */
    g.lineWidth = 1;
    for (var mf = first; mf <= hi; mf += mStep) {
      var rem = ((mf - first) % step) / step;      /* 0..1 within a major cell */
      if (rem < 0.000001 || rem > 0.999999) continue;  /* that IS the major tick */
      var tart = rem * (majorH - 1);               /* longer toward the major mark */
      if (tart < 0) tart = 0;
      var mx = ((mf - lo) / span) * W;
      if (mx < 1 || mx > W - 1) continue;
      /* 25/50/75 marks: white and clearly visible; the half (rem~0.5) ticks slightly
         longer for a bit of hierarchy, the quarters a touch shorter */
      var isHalf = Math.abs(rem - 0.5) < 0.02;
      g.strokeStyle = isHalf ? "rgba(255,255,255,.95)" : "rgba(255,255,255,.72)";
      g.beginPath();
      g.moveTo(mx + 0.5, 0);
      g.lineTo(mx + 0.5, (isHalf ? 1.0 : 0.6) + tart);
      g.stroke();
    }
    g.restore();
    S.rulerLabels = labels;
  }

  /* ============================================== station text (RDS)
     WFM carries RDS: station name (PS), programme type, "now playing" from RadioText
     Plus (artist/title) and scrolling RadioText - the IDs and titles stations send.
     The receiver delivers it as JSON: {type:"secondary_demod", value:{...}}. */
  function rdsTags(v) {
    var out = {};
    try {
      var arr = v && v.radiotext_plus && v.radiotext_plus.tags;
      if (Array.isArray(arr)) arr.forEach(function (o) {
        if (!o) return;
        if (o.name !== undefined && o.value !== undefined) out[String(o.name)] = String(o.value);
        else Object.keys(o).forEach(function (k) { out[k] = o[k]; });
      });
      else if (arr && typeof arr === "object") Object.keys(arr).forEach(function (k) { out[k] = arr[k]; });
    } catch (e) {}
    return out;
  }
  /* ---- digital decoder output panel ------------------------------------
     digimode decodes (FT8/FT4 wsjt spots, APRS/AIS, CW, pager, sonde, ACARS,
     ADS-B, ...) arrive as {"type":"secondary_demod","value":{...}} with
     per-mode fields. We turn whichever fields arrive into a readable line and
     log it, so the driver can SEE what the decoder is producing. */
  function decText(v) {
    if (!v || typeof v !== "object") return "";
    try {
      /* WSJT-X family decodes from the RECEIVER'S OWN decoder (FT8/FT4/JT65/JT9/
         WSPR/Q65). OpenWebRX parses jt9's output into
         {timestamp, db, dt, freq, msg, callsign?, locator?} and ships it as a
         secondary_demod message - so this is the radio decoding the air, not a
         web lookup. Show the numbers that matter: signal report, time delta,
         absolute audio frequency and the message itself. */
      if (typeof v.msg === "string" && v.msg) {
        var p = [];
        if (v.db !== undefined && v.db !== null && isFinite(v.db)) p.push((v.db > 0 ? "+" : "") + v.db + " dB");
        if (v.dt !== undefined && v.dt !== null && isFinite(v.dt)) p.push("dt " + v.dt);
        if (v.freq) p.push((v.freq / 1000).toFixed(3) + " kHz");
        p.push(v.msg);
        return p.join("   ");
      }
      if (typeof v.message === "string" && v.message) return v.message;
      if (typeof v.text === "string" && v.text) return v.text;
      if (typeof v.data === "string" && v.data) return v.data;
      if (typeof v.call === "string" || typeof v.callsign === "string") {
        var bits = [];
        var call = v.call || v.callsign;
        if (call) bits.push(call);
        if (v.mode) bits.push(v.mode);
        if (v.snr !== undefined && v.snr !== null) bits.push(v.snr + " dB");
        if (v.dt) bits.push(v.dt + "s");
        if (v.freq) bits.push("F=" + v.freq);
        if (typeof v.message === "string") bits.push(v.message);
        return bits.join("  ");
      }
      if (typeof v.sender === "string" && v.sender) {
        var b2 = [];
        if (v.sender) b2.push(v.sender);
        if (v.addressee) b2.push(">" + v.addressee);
        if (v.path && v.path.length) b2.push("via " + v.path.join(","));
        if (v.symbol) b2.push(v.symbol);
        if (v.comment) b2.push(v.comment);
        if (b2.length) return b2.join("  ");
      }
      var arr = [];
      for (var k in v) {
        if (k === "type" || k === "mode") continue;
        var val = v[k];
        if (val === null || val === undefined) continue;
        if (typeof val === "boolean" || typeof val === "number") arr.push(k + "=" + val);
        else if (typeof val === "string" && val) arr.push(val);
      }
      return arr.slice(0, 8).join("  ");
    } catch (e) { return ""; }
  }
  /* Determines whether the current mode needs the decoder window open, and
     shows/hides it accordingly. Plain voice modes (AM/FM/SSB) hide it completely. */
  function syncDecPanel() {
    var m = S.mode;
    var dm = S.allModes && S.allModes[m];
    var isDigi = !!(dm && dm.type === "digimode");
    /* only plain analog cw arms the CLIENT tone decoder; cwskimmer etc are server decoders */
    var isCW = (m === "cw" || /^cw-/.test(m)) && !isDigi;
    var needs = !!(isCW || isDigi);
    S.cwAuto = isCW;          /* CW decoder only runs on the analog CW mode */
    try { decShow(needs); } catch (e) {}
    try { syncRdsPanel(); } catch (e) {}   /* FM/AM broadcast info card */
    try { if (S._cwSync) S._cwSync(); } catch (e) {}
  }

  /* Show/hide the FM broadcast info (RDS) card to match the mode. It is a real
     card, not a "spawn only when a station happens to send RDS" gadget: in a
     broadcast FM mode it is VISIBLE with a waiting state (the receiver is
     normally sending RDS/service text for these), then rdsUpdate() fills the
     station / now-playing / radio-text lines live. AM has no RDS, so it is
     excluded (RDS_MODES). Off FM modes it hides. */
  function syncRdsPanel() {
    var box = el("sdrRds");
    if (!box) return;
    var want = !!RDS_MODES[S.mode];
    box.classList.toggle("hide", !want);
    if (!want) return;
    var a = el("rdsPs"), b = el("rdsNow"), c = el("rdsRt"), d = el("rdsMeta");
    /* only stamp the waiting state if there is no live data yet (don't clobber
       a station that is actively sending RDS) */
    if (a && !a.getAttribute("data-live")) { a.textContent = S.rds && S.rds.ps ? S.rds.ps : "FM · " + (S.mode || "").toUpperCase(); }
    if (d) { d.textContent = (S.rds && S.rds.meta) ? S.rds.meta : "waiting for station info…"; d.style.display = (S.rds && S.rds.meta) ? "" : "none"; }
    if (b) b.style.display = (b.textContent = (S.rds && S.rds.now) ? S.rds.now : "") ? "" : "none";
    if (c) c.style.display = (c.textContent = (S.rds && S.rds.rt) ? S.rds.rt : "") ? "" : "none";
  }

  /* ============================================ DIGITAL VOICE CALLER ID
     Who is talking on DMR / YSF / D-STAR / NXDN / M17. The receiver's own
     decoder (dsdcc + codecserver) knows the IDs and the RadioID/talker-alias
     lookup adds the callsign, and OpenWebRX ships all of it as a "metadata"
     message. Nothing displayed it, so the panel sat blank. */
  function dvModeOf(v) {
    if (!v || typeof v !== "object") return "";
    var m = String(v.mode || v.modulation || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (m === "DSTAR") return "D-STAR";
    if (m === "DMR" || m === "YSF" || m === "NXDN" || m === "M17" || m === "P25") return m;
    /* some builds omit mode - recognise by the fields present */
    if (v.ourcall || v.yourcall || v.departure || v.destination && v.message) return "D-STAR";
    if (v.talkeralias || v.additional) return "DMR";
    if (v.up !== undefined && v.down !== undefined) return "YSF";
    return "";
  }
  function dvWho(call, name) {
    call = String(call == null ? "" : call).trim();
    name = String(name == null ? "" : name).trim();
    if (!call) return name;
    return name ? call + " (" + name + ")" : call;
  }
  function dvLabel(v) {
    var mode = dvModeOf(v);
    if (!mode) return "";
    var sync = String(v.sync || "");
    if (sync && sync !== "voice") return "";        /* data burst, not a talker */
    var call = "", name = "", dest = "", ts = "";
    if (mode === "DMR") {
      var a = v.additional || {};
      call = a.callsign || "";
      name = (((a.fname || "") + " " + (a.surname || "")).trim()) || a.name || "";
      var al = String(v.talkeralias || "");
      if (al) {
        var mm = /^([A-Z0-9]{3,})[\s,]+(.*)$/i.exec(al);
        if (mm) { if (!call) call = mm[1]; if (!name) name = mm[2]; }
        else if (!call) call = al;
      }
      if (!call && v.source) call = String(v.source);
      if (v.target && String(v.target) !== "0") {
        dest = (String(v.type || "group").toLowerCase() === "direct" ? "ID " : "TG ") + v.target;
      }
      if (v.slot === 0 || v.slot === 1) ts = " TS" + (v.slot + 1);
      /* RadioID record (enriched server-side): where they are */
      var locParts = [];
      var locKeys = ["city", "state", "country"];
      for (var li = 0; li < locKeys.length; li++) {
        var lv = a[locKeys[li]] ? String(a[locKeys[li]]).trim() : "";
        if (lv) locParts.push(lv);
      }
      var loc = locParts.join(", ");
      var who = dvWho(call, name);
      if (!who) return "";
      return "DMR" + ts + " \u00b7 " + who + (loc ? " \u00b7 " + loc : "") + (dest ? " \u2192 " + dest : "");
    }
    if (mode === "YSF") {
      call = String(v.source || "");
      dest = String(v.down || v.up || "");
      if (!call) return "";
      return "YSF \u00b7 " + dvWho(call) + (dest && dest !== "ALL" ? " \u2192 " + dest : "");
    }
    if (mode === "D-STAR") {
      call = String(v.ourcall || "");
      dest = String(v.yourcall || "");
      var dvDest = String(v.destination || "");
      if (!call) return "";
      return "D-STAR \u00b7 " + dvWho(call) + (dest ? " \u2192 " + dest : "") +
             (dvDest ? " \u00b7 " + dvDest : "");
    }
    if (mode === "NXDN") {
      call = String(v.source || "");
      if (!call) return "";
      return "NXDN \u00b7 " + dvWho(call, v.name) + (v.destination ? " \u2192 " + v.destination : "");
    }
    if (mode === "M17" || mode === "P25") {
      call = String(v.source || "");
      if (!call) return "";
      return mode + " \u00b7 " + dvWho(call, v.name) + (v.destination ? " \u2192 " + v.destination : "");
    }
    return "";
  }
  var _dvLast = "";
  function dvMeta(v) {
    var lbl = dvLabel(v);
    if (!lbl) return false;
    var t = el("sdrDecTitle");
    if (t) t.textContent = lbl;                  /* stays put while they talk */
    try { decShow(true); } catch (e) {}
    if (lbl !== _dvLast) {                        /* one log line per new talker */
      _dvLast = lbl;
      var box = el("sdrDecLog");
      if (box) {
        var d = new Date();
        var p2 = function (n) { return (n < 10 ? "0" : "") + n; };
        var row = document.createElement("div");
        row.className = "dmsg";
        var l2 = document.createElement("span");
        l2.className = "dlbl";
        l2.textContent = p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds()) + "  ";
        var b2 = document.createElement("span");
        b2.className = "dbody";
        b2.textContent = lbl;
        row.appendChild(l2); row.appendChild(b2);
        box.insertBefore(row, box.firstChild);
        while (box.children.length > 80) box.removeChild(box.lastChild);
      }
    }
    return true;
  }

  function decShow(show) {
    var p = el("sdrDec");
    if (p) (show ? p.classList.remove("hide") : p.classList.add("hide"));
  }
  function decAdd(v) {
    if (!v || typeof v !== "object") return;
    var txt = decText(v);
    if (!txt) return;
    var mode = v.mode || S.mode || "DIG";
    var box = el("sdrDecLog");
    if (!box) return;
    /* only auto-open the panel when the current mode needs a decoder (a stale
       digimode message arriving while in AM/FM/SSB must not yank it open) */
    var dm3 = S.allModes && S.allModes[S.mode];
    var needNow = S.cwAuto || (dm3 && dm3.type === "digimode") || /^cw/i.test(S.mode) || /dig/i.test(String(v.type||""));
    if (needNow) decShow(true);
    var t = el("sdrDecTitle");
    if (t) t.textContent = "DIG \u00b7 " + String(mode).toUpperCase();
    var row = document.createElement("div");
    row.className = "dmsg";
    var lbl = document.createElement("span");
    lbl.className = "dlbl";
    var d = new Date();
    lbl.textContent = (d.getHours() < 10 ? "0" : "") + d.getHours() + ":" +
      (d.getMinutes() < 10 ? "0" : "") + d.getMinutes() + ":" +
      (d.getSeconds() < 10 ? "0" : "") + d.getSeconds() + "  ";
    var body = document.createElement("span");
    body.className = "dbody";
    body.textContent = txt;
    row.appendChild(lbl); row.appendChild(body);
    box.insertBefore(row, box.firstChild);
    while (box.children.length > 80) box.removeChild(box.lastChild);
  }
  /* ================================================= SSTV
     OpenWebRX delivers received SSTV pictures as `secondary_demod` messages:
       header   { mode:"SSTV", timestamp, width, height, sstvMode, frequency, filename }
                (width>0, no `line`)  -> create a fresh canvas for a new image
       scanline { width, height, line, pixels }  (has `line` + base64 `pixels`)
                -> decode one BGR row and draw it at y=line
     The app previously dropped these (decAdd only renders text), so pictures
     never appeared. We keep a small canvas inside the decoder window and paint
     rows as they land; when a header starts a new image the canvas resets. */
  var SSTV = { canvas: null, ctx: null, width: 0, height: 0, last: 0 };
  function sstvOpen() { try { decShow(true); } catch (e) {} }
  function sstvReset() {
    try { SSTV.canvas = null; SSTV.ctx = null; SSTV.width = 0; SSTV.height = 0; } catch (e) {}
  }
  function sstvMsg(v) {
    try {
      var hasPix = v && typeof v === "object" && v.width > 0 && v.height > 0 && v.line >= 0 && typeof v.pixels === "string";
    } catch (e) { hasPix = false; }
    if (hasPix || (v && v.width > 0 && v.height > 0 && String(v.mode || "").toLowerCase() === "sstv")) return true;
    return false;
  }
  function sstvPush(v) {
    if (!v || typeof v !== "object") return;
    try { sstvOpen(); } catch (e) {}
    var host = el("sdrSstv");
    if (!host) { sstvReset(); return; }
    /* header: a brand-new image starts */
    if (v.width > 0 && v.height > 0 && v.line === undefined) {
      var cvs = document.createElement("canvas");
      cvs.width = Math.max(1, Math.floor(v.width));
      cvs.height = Math.max(1, Math.floor(v.height));
      cvs.style.width = "100%";
      cvs.style.height = "auto";
      cvs.style.maxHeight = "420px";
      cvs.style.objectFit = "contain";
      cvs.style.imageRendering = "pixelated";
      host.innerHTML = "";
      host.style.display = "";
      host.appendChild(cvs);
      SSTV.canvas = cvs; SSTV.ctx = cvs.getContext("2d");
      SSTV.width = cvs.width; SSTV.height = cvs.height;
      var t = el("sdrDecTitle");
      if (t && S.mode) t.textContent = "SSTV · " + (v.sstvMode && String(v.sstvMode).toUpperCase() || "RX");
      /* a header that carries its own baseline too (some builds send a full row) */
      if (typeof v.pixels === "string") _sstvRow(v.pixels, v.width, 0);
      return;
    }
    /* scanline: one decoded row */
    if (v.width > 0 && v.height > 0 && v.line >= 0 && typeof v.pixels === "string") {
      /* if no canvas yet (missed the header), make one */
      if (!SSTV.canvas || SSTV.width !== Math.floor(v.width)) {
        var cv2 = document.createElement("canvas");
        cv2.width = Math.max(1, Math.floor(v.width));
        cv2.height = Math.max(1, Math.floor(v.height));
        cv2.style.width = "100%"; cv2.style.height = "auto"; cv2.style.maxHeight = "420px";
        cv2.style.imageRendering = "pixelated";
        host.innerHTML = ""; host.style.display = "";
        host.appendChild(cv2);
        SSTV.canvas = cv2; SSTV.ctx = cv2.getContext("2d");
        SSTV.width = cv2.width; SSTV.height = cv2.height;
      }
      _sstvRow(v.pixels, Math.floor(v.width), Math.floor(v.line));
      return;
    }
  }
  function _sstvRow(b64, w, y) {
    if (!b64 || !SSTV.ctx || w < 1) return;
    try {
      var raw = atob(b64);
      var row = SSTV.ctx.createImageData(w, 1);
      var A = row.data;
      /* BMP rows are 3 bytes/pixel BGR (rle=false), or 1 byte/pixel greyscale if "depth"==8.
         OpenWebRX's SSTV server uses the BGR,24-bit form. */
      var bypx = (raw.length >= w * 3) ? 3 : (raw.length >= w ? 1 : 0);
      if (bypx === 0) return;
      var x = 0, o = 0;
      if (bypx === 3) {
        for (x = 0; x < w; x++) {
          A[o++] = raw.charCodeAt(x * 3 + 2);   /* R */
          A[o++] = raw.charCodeAt(x * 3 + 1);   /* G */
          A[o++] = raw.charCodeAt(x * 3 + 0);   /* B */
          A[o++] = 0xFF;
        }
      } else {
        for (x = 0; x < w; x++) {
          var g = raw.charCodeAt(x);
          A[o++] = g; A[o++] = g; A[o++] = g; A[o++] = 0xFF;
        }
      }
      try { SSTV.ctx.putImageData(row, 0, Math.max(0, Math.min(SSTV.height - 1, y))); } catch (e) {}
    } catch (e) {}
  }
  function decHandle(v) {
    /* only surface non-RDS decode messages - RDS (ps/radiotext/service fields)
       is handled by rdsUpdate and would just clutter the decoder log */
    if (!v || typeof v !== "object") return;
    if (v.prog_type && v.radiotext) return;
    if (v.pi && (v.ps || v.radiotext)) return;
    /* SSTV pictures are routed to the canvas viewer, everything else to text */
    if (sstvMsg(v)) { sstvPush(v); return; }
    decAdd(v);
  }

  /* ================================================ AVIATION (ADS-B / ACARS)
     OpenWebRX+ decodes these itself (dump1090 for ADSB, acarsdec for ACARS, plus
     VDL2/HFDL/UAT) and delivers the results as ordinary secondary_demod messages
     - the SAME wrapper as FT8/APRS - with an UPPERCASE mode and two shapes:

       position update: {mode:"ADSB", callsign, lastseen,
                         location:{type:"latlon", lat, lon, altitude, aircraft,
                                   flight, icao, vspeed, squawk, origin,
                                   destination, route, rssi, comment, ...}}
       data message:    {mode:"ACARS"|"VDL2"|"HFDL", flight, aircraft, type,
                         timestamp, ...}

     The app used to push all of these into the text decoder, which shows nothing
     for them (a position update has no .text), so aeronautical decoding looked
     dead in the app even while the receiver's own page showed planes and text. */
  var AVIATION = { ADSB: 1, ACARS: 1, VDL2: 1, HFDL: 1, UAT: 1 };
  var AIRX = { list: {}, log: [], n: 0 };

  function aviationMsg(v) {
    if (!v || typeof v !== "object") return false;
    var mode = String(v.mode || "").toUpperCase();
    if (!AVIATION[mode]) return false;
    var loc = v.location || null;
    var cs = String(v.callsign || (loc && loc.flight) || (loc && loc.icao) || "").trim();
    var now = Date.now();

    if (loc && typeof loc.lat === "number" && typeof loc.lon === "number") {
      var key = cs || (loc.icao || "") || ("?" + Math.round(loc.lat * 100));
      AIRX.list[key] = {
        cs: key, mode: mode, lat: loc.lat, lon: loc.lon,
        alt: (typeof loc.altitude === "number" ? loc.altitude : null),
        vs: (typeof loc.vspeed === "number" ? loc.vspeed : null),
        type: loc.aircraft || "", flight: loc.flight || "",
        icao: loc.icao || "", route: loc.route || "",
        from: loc.origin || "", to: loc.destination || "",
        squawk: loc.squawk || "", rssi: (typeof loc.rssi === "number" ? loc.rssi : null),
        seen: now
      };
    }
    var data = v.text || v.type || v.message || "";
    if (!loc || !(typeof loc.lat === "number")) {
      AIRX.log.unshift({ t: now, mode: mode,
        flight: String(v.flight || (loc && loc.flight) || cs || ""),
        aircraft: String(v.aircraft || (loc && loc.aircraft) || ""),
        data: String(data).slice(0, 300) });
      if (AIRX.log.length > 220) AIRX.log.length = 220;
    }
    AIRX.n++;
    airRender();
    return true;
  }

  function airRender() {
    var box = el("sdrAir");
    if (!box) return;
    var now = Date.now();
    var planes = [];
    for (var k in AIRX.list) {
      var a = AIRX.list[k];
      if (now - a.seen > 5 * 60 * 1000) { delete AIRX.list[k]; continue; }   /* stale */
      planes.push(a);
    }
    planes.sort(function (x, y) { return (y.alt || 0) - (x.alt || 0); });
    var head = el("sdrAirHead");
    if (head) head.textContent = "Aircraft " + planes.length + " \u00b7 msgs " + AIRX.log.length;
    var lb = el("sdrAirList");
    if (lb) {
      lb.innerHTML = planes.slice(0, 40).map(function (a) {
        var bits = [];
        if (a.alt !== null) bits.push(Math.round(a.alt) + "ft");
        if (a.vs) bits.push((a.vs > 0 ? "\u2191" : "\u2193") + Math.abs(Math.round(a.vs)) + "fpm");
        if (a.type) bits.push(a.type);
        if (a.from || a.to) bits.push((a.from || "?") + "\u2192" + (a.to || "?"));
        else if (a.route) bits.push(a.route);
        return '<div class="airow"><b>' + airEsc(a.cs || a.icao || "?") + '</b> ' +
               '<i>' + airEsc(a.mode) + '</i> ' + airEsc(bits.join(" \u00b7 ")) + '</div>';
      }).join("") || '<div class="airow dim">waiting for aircraft\u2026</div>';
    }
    var lg = el("sdrAirLog");
    if (lg) {
      lg.innerHTML = AIRX.log.slice(0, 60).map(function (m) {
        var hh = new Date(m.t).toTimeString().slice(0, 8);
        return '<div class="airow"><b>' + airEsc(m.flight || m.aircraft || "?") + '</b> ' +
               '<i>' + airEsc(m.mode) + '</i> ' + hh + ' ' + airEsc(m.data) + '</div>';
      }).join("") || '<div class="airow dim">waiting for ACARS text\u2026</div>';
    }
    if (box.classList.contains("hide") && (planes.length || AIRX.log.length)) box.classList.remove("hide");
  }
  function airEsc(x) {
    return String(x === undefined || x === null ? "" : x)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  /* ================================================= CLIENT-SIDE CW/MORSE DECODER
     CW is an ANALOG demod: the receiver gives us the keyed beat tone in the audio
     stream but never sends decoded text (that only happens for digimodes). The
     decoder window used to stay empty on CW. This reads the demodulated PCM via
     cwDec.input() (called from pushAudio), finds the beat tone (auto-tune) and
     decodes dits/dahs locally into the same sdrDecLog panel. */
  var MORSE = { ".-":"A","-...":"B","-.-.":"C","-..":"D",".":"E","..-.":"F",
    "--.":"G","....":"H","..":"I",".---":"J","-.-":"K",".-..":"L","--":"M","-.":"N",
    "---":"O",".--.":"P","--.-":"Q",".-.":"R","...":"S","-":"T","..-":"U","...-":"V",
    ".--":"W","-..-":"X","-.--":"Y","--..":"Z","-----":"0",".----":"1","..---":"2",
    "...--":"3","....-":"4",".....":"5","-....":"6","--...":"7","---..":"8","----.":"9",
    ".-.-.-":".","--..--":",","..--..":"?","-.-.--":"!","-....-":"-","-..-.":"/",
    ".-..-.":"\"","...-..-":"$","-.--.":"(","-.--.-":")","..--.-":"_",".-...":"&",
    "-...-":"=","...---...":"SOS" };
  var CW_DEC = (function () {
    var tone = 650, unit = 1.3 / 18;                      /* adaptive dit length (s) */
    var w2 = Math.cos(4 * Math.PI * tone / 12000);        /* Goertzel 2*cos(2πf/rate) */
    var s1 = 0, s2 = 0;
    function setTone(f) {
      tone = f;
      w2 = Math.cos(2 * Math.PI * f / 12000) * 2;
    }
    setTone(tone);
    var dBuf = [], running = true, autoTune = true;
    var level = false, deb = 0, inMark = false;
    var clk = 0;                        /* running time (s) for mark/space timing */
    var markStart = 0, markEnd = 0, spaceDur = 0;
    var els = [], marks = [];           /* element list + recent mark durations */
    var settle = 30, floor = 0.0, env = 0, peak = 0, lastCharOut = "", lastScan = 0;
    var anyChar = false;                /* set once a real character has been decoded */
    function feed(i16, r) {
      if (!running) return;
      r = r || 12000; var n = i16.length;
      for (var i = 0; i < n; i++) {
        var x = i16[i] / 32768;
        dBuf.push(x); if (dBuf.length > 1200) dBuf.shift();
        var s0 = w2 * s1 - s2 + x; s2 = s1; s1 = s0;
        if ((i & 127) === 127) {          /* 128-sample block (~10.7 ms) - stable Goertzel magnitude; keep this size (64 made the tone estimate noisy -> garbage) */
          var gg = s1 * s1 + s2 * s2 - w2 * s1 * s2;
          var g = gg > 0 ? Math.sqrt(gg) : 0;
          s1 = 0; s2 = 0; block(g, 128 / r);
        }
      }
    }
    function scanTone() {
      var d = dBuf, N = d.length; if (N < 400) return;
      /* find the loudest steady tone, but only recompute this a few times per
         second - re-locking on every block makes the decoder chase the noise */
      var best = tone, be = 1e-9;
      for (var f = 350; f <= 1100; f += 20) {
        var w = Math.cos(2 * Math.PI * f / 12000) * 2, a = 0, b = 0, x;
        for (var j = 0; j < N; j++) { x = d[j]; var q = w * a - b + x; b = a; a = q; }
        var gg = a * a + b * b - w * a * b;
        if (gg > be) { be = gg; best = f; }
      }
      /* only move if the found tone is actually strong relative to noise */
      if (be > floor * floor * 40) setTone(best);
    }
    function block(m, dt) {
      /* envelope + noise floor (floor only on quiet) */
      if (m > env) env += (m - env) * 0.3; else env += (m - env) * 0.03;
      floor = floor * 0.9998 + (Math.min(m, env * 0.5)) * 0.0002;
      if (m > peak) peak = m; else peak *= 0.9996;    /* slow-decaying max */
      if (settle > 0) { settle--; peak = m; return; }
      var now = Date.now();
      if (autoTune && now - lastScan > 1500) { lastScan = now; try { scanTone(); } catch (e) {} }
      /* gate relative to the keyed-tone peak so band noise can't trigger marks:
         a real dit/dah is a big fraction of the peak, noise is well below it */
      var thr = Math.max(floor*0.0, peak * 0.35, 0.006);
      var on = m > thr;
      /* hysteresis on the level: require TWO blocks of agreement to flip.
         A single noise/crackle spike above the threshold lasts ~1 block; two
         blocks of agreement reject it. (A 2-block minimum also caps the fastest
         resolvable keying near ~56 wpm, which is well above any practical hand-sent
         CW - keeping the decode clean matters far more than chasing the readout.) */
      if (on !== level) { if (++deb >= 2) { edgeFlip(on); level = on; deb = 0; } }
      else deb = 0;
      clk += dt;
      /* trailing silence - flush a half-finished character ONLY after a genuine
         long STOP that is clearly beyond a word gap (>8u), never inside a word gap,
         and never reset markEnd here. Resetting markEnd mid-gap made the next
         key-down re-measure a short spaceDur and drop the word break. With the
         word test above (spaceDur > 5u) applied independently, word spacing now
         survives on whatever gap the sender actually sends. */
      if (!on && !level && !inMark && els.length &&
          (clk - markEnd) > 8.0 * unit) {
        emitChar();                             /* stop-of-transmission: last character */
      }
    }
    function edgeFlip(on) {
      if (on) {                                /* key-down: a mark begins */
        spaceDur = clk - markEnd;              /* gap since the previous mark ended */
        /* CW gaps: intra-char = 1u, inter-char = 3u, inter-word = 7u. Split on the
           gap itself (NOT gated by pending chars): >2u ends the char, >5u ALSO emits
           a word break. Keeping the word test independent of els.length is what lets
           words separate even after a flush has already consumed the character. */
        if (spaceDur > 2.0 * unit && els.length) emitChar();
        if (spaceDur > 5.0 * unit && anyChar) put(" ");
        markStart = clk;
        inMark = true;
      } else {                                 /* key-up: the mark ends */
        var md = clk - markStart;
        if (inMark && md >= 0.010) {
          els.push(md);                         /* raw duration; dit/dah decided at char */
          marks.push(md); if (marks.length > 14) marks.shift();
          recomputeUnit();
        }
        markEnd = clk;
        inMark = false;
      }
    }
    function recomputeUnit() {
      /* Self-clustering unit estimate that works at any speed: the SHORTEST marks
         in a run are the dits, so take the median of the low ~45% cluster and SNAP
         hard toward it (small smoothing) so the char/word gap thresholds follow
         the actual speed within the first couple of characters. */
      if (marks.length < 4) return;
      var s = marks.slice().sort(function (a, b) { return a - b; });
      var k = Math.max(2, Math.round(s.length * 0.45));
      var lo = [];
      for (var i = 0; i < k; i++) lo.push(s[i]);
      var mid = lo[Math.floor(lo.length / 2)];
      if (mid < 0.008 || mid > 0.40) return;
      unit = unit * 0.12 + mid * 0.88;
    }
    function emitChar() {
      if (!els.length) { return; }
      /* classify dit/dah against the SHORTEST mark in THIS character (dit:dah ~ 1:3),
         not the global unit - so the very first character decodes correctly no
         matter what speed was set going in */
      var lo = Infinity;
      for (var j = 0; j < els.length; j++) if (els[j] < lo) lo = els[j];
      var cut = lo * 1.6;                 /* halfway in log-space between 1x and 3x */
      var seq = "";
      for (var i = 0; i < els.length; i++) seq += (els[i] > cut ? "-" : ".");
      els.length = 0;
      var c = MORSE[seq];
      if (seq === "...---...") put("SOS");
      else if (c) put(c);
    }
    function put(txt) {
      /* collapse runs of spaces so timing overlaps never double-space the output */
      var box = el("sdrDecLog"); if (!box) return;
      if (txt === " ") { if (lastCharOut === " ") return; lastCharOut = " "; }
      else { lastCharOut = txt; anyChar = true; }
      var title = el("sdrDecTitle");
      if (title) title.textContent = "CW \u00b7 " + Math.round(tone) + " Hz \u00b7 " + Math.round(1.2 / unit) + " wpm";
      /* only re-open the panel if we are genuinely in a CW mode */
      if (S.cwAuto) { var pr = box.parentElement; if (pr) pr.classList.remove("hide"); }
      /* append the characters to ONE running line so it reads horizontally like
         normal text, wrapping naturally by width - no timestamp per letter */
      var live = box.querySelector(".cwlive");
      if (!live) {
        live = document.createElement("div");
        live.className = "dmsg cwlive";
        var bd = document.createElement("span"); bd.className = "dbody cwbody"; bd.textContent = "";
        live.appendChild(bd);
        box.appendChild(live);
      }
      var bd = live.querySelector(".cwbody");
      if (bd) bd.textContent = (bd.textContent || "") + txt;
      while (box.children.length > 80) box.removeChild(box.firstChild);
    }
    return {
      feed: feed, reset: function () { settle = 30; els.length = 0; marks = []; level = false; inMark = false; deb = 0; unit = 1.3 / 18; },
      running: function (b) { if (b !== undefined) running = !!b; return running; },
      autoTune: function (b) { if (b !== undefined) autoTune = !!b; return autoTune; },
      tone: function (f) { if (f) setTone(f); return Math.round(tone); },
      status: function () { return { tone: Math.round(tone), wpm: Math.round(1.2 / unit) }; }
    };
  })();

  function rdsUpdate(v) {
    if (!v || typeof v !== "object") return;
    var g = rdsTags(v);
    var ps = g["stationname.short"] || g["stationname.long"] || v.ps || "";
    var artist = g["item.artist"] || "", title = g["item.title"] || "";
    var now = artist && title ? (artist + " \u2013 " + title) : (artist || title || "");
    var rt = v.radiotext || "";
    /* The meta line should show useful info, not diagnostics. Drop the raw PI
       hex (0xD1F3... - cryptic). KEEP the program type ("Sports", "News", "Rock")
       and "now playing" tag text - on many stations those are the ONLY RDS
       fields they transmit, so showing them is what fills the card. */
    var parts = [];
    if (v.prog_type) parts.push(v.prog_type);
    if (g["programme.now"]) parts.push(g["programme.now"]);
    if (!ps && !now && !rt && !parts.length) return;      /* nothing worth showing */
    S.rds = { ps: ps, now: now, rt: rt, meta: parts.join(" \u00b7 ") };
    var box = el("sdrRds");
    if (!box) return;
    box.classList.remove("hide");
    var a = el("rdsPs"), b = el("rdsNow"), c = el("rdsRt"), d = el("rdsMeta");
    if (a) { a.setAttribute("data-live", "1"); a.textContent = ps || "RDS"; }
    if (b) { b.textContent = now; b.style.display = now ? "" : "none"; }
    if (c) { c.textContent = rt; c.style.display = rt ? "" : "none"; }
    if (d) { d.textContent = S.rds.meta; d.style.display = S.rds.meta ? "" : "none"; }
  }
  function wireRds() {
    if (el("sdrRds")) return;
    /* sits right BELOW the mode buttons (the owner wanted the FM info next to the
       modes, not buried under the S-meter - and the strip vanished out of sight) */
    var anchor = el("sdrModes") || el("sdrDec") ||
                 document.querySelector("#sdrView .sdr-modes") ||
                 document.querySelector(".sdr-meter") || el("sdrModes");
    if (!anchor || !anchor.parentNode) return;
    var box = document.createElement("div");
    box.id = "sdrRds";
    box.className = "sdr-rds hide";
    box.innerHTML = '<div class="rds-line1"><span id="rdsPs">RDS</span>' +
                    '<span id="rdsMeta" class="rds-meta"></span></div>' +
                    '<div id="rdsNow" class="rds-now"></div>' +
                    '<div id="rdsRt" class="rds-rt"></div>';
    /* insert immediately after the mode row */
    if (anchor.nextSibling) anchor.parentNode.insertBefore(box, anchor.nextSibling);
    else anchor.parentNode.appendChild(box);
    var st = document.getElementById("sdrDigStyle");
    if (st && st.textContent.indexOf(".sdr-rds{") < 0) {
      st.textContent += ".sdr-rds{margin:6px 0 2px;padding:5px 8px;border:1px solid #1d3a52;" +
        "border-radius:7px;background:rgba(10,30,45,.55);font-size:12px;line-height:1.35}" +
        ".sdr-rds.hide{display:none!important}" +
        ".rds-line1{display:flex;gap:8px;align-items:baseline}" +
        "#rdsPs{font-weight:800;color:#00e5ff;letter-spacing:.4px}" +
        ".rds-meta{opacity:.75;font-size:11px}" +
        ".rds-now{font-weight:700;color:#ffd166;margin-top:2px}" +
        ".rds-rt{opacity:.88;margin-top:1px}";
    }
  }

  function drawTuneCursor(g, W, H) {
    if (S.tuneAt === null || S.tuneAt === undefined || !g) return;
    var x = Math.round(S.tuneAt * W) + 0.5;
    g.save();
    g.strokeStyle = "#ffb020";
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
    g.restore();
  }


  function layoutCanvases() {
    var sp = el("sdrSpectrum"), wt = el("sdrWater");
    if (!sp || !wt) return;

    var w = Math.max(240, sp.clientWidth || 0);
    var sh = Math.max(50, sp.clientHeight || 90);
    if (sp.width !== w || sp.height !== sh) { sp.width = w; sp.height = sh; }
    S.spec = sp; S.sctx = sp.getContext("2d");

    var wh = Math.max(80, wt.clientHeight || 220);
    if (wt.width !== w || wt.height !== wh) { wt.width = w; wt.height = wh; }
    S.water = wt; S.wctx = wt.getContext("2d");

    var bins = S.fftSize || 512;
    if (!S.hist || S.hist.width !== bins || S.hist.height !== wh) {
      S.hist = document.createElement("canvas");
      S.hist.width = bins; S.hist.height = wh;
      S.hctx = S.hist.getContext("2d");
      S.hctx.fillStyle = "#04070c";
      S.hctx.fillRect(0, 0, bins, wh);
    }
  }

  function resetWaterfall() {
    if (!S.hctx || !S.hist) return;
    S.hctx.fillStyle = "#04070c";
    S.hctx.fillRect(0, 0, S.hist.width, S.hist.height);
  }

  /* Build a 256-entry table by interpolating the receiver's own colour stops
     (config.waterfall_colors, e.g. ZoranWaterfall: black-blue-cyan-green-yellow-red).
     Falls back to the built-in ramp when the server does not send one. */
  function buildLut(stops) {
    if (!stops || stops.length < 2) { WF_LUT = null; return; }
    var lut = new Array(256);
    for (var i = 0; i < 256; i++) {
      var v = i / 255 * (stops.length - 1);
      var a = Math.floor(v), b = Math.min(stops.length - 1, a + 1), f = v - a;
      var ca = +stops[a] || 0, cb = +stops[b] || 0;
      var r = ((ca >> 16) & 255) * (1 - f) + ((cb >> 16) & 255) * f;
      var g = ((ca >> 8) & 255) * (1 - f) + ((cb >> 8) & 255) * f;
      var bl = (ca & 255) * (1 - f) + (cb & 255) * f;
      lut[i] = "rgb(" + Math.round(r) + "," + Math.round(g) + "," + Math.round(bl) + ")";
    }
    WF_LUT = lut;
  }  packLut();


  /* Packed copies of the colour table. vToColour() hands back an "rgb(r,g,b)"
     STRING and drawWaterfall used to slice+split+coerce it PER BIN PER FRAME -
     ~1000 string operations every frame, which is what made the spectrum fall
     behind and "back up" while dragging. A Uint32 write per bin replaces it. */
  var WF_LUT32 = null, WF_LE = true;
  (function () {                              /* endianness, once */
    var b = new Uint8Array(4); new Uint32Array(b.buffer)[0] = 0x01020304;
    WF_LE = (b[0] === 4);
  })();
  function packLut() {
    if (!WF_LUT) { WF_LUT32 = null; return; }
    var p = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var q = WF_LUT[i].slice(4, -1).split(",");
      var r = +q[0] & 255, g = +q[1] & 255, bl = +q[2] & 255;
      p[i] = WF_LE ? ((255 << 24) | (bl << 16) | (g << 8) | r) | 0
                   : ((r << 24) | (g << 16) | (bl << 8) | 255) | 0;
    }
    WF_LUT32 = p;
  }
  /* fallback ramp in the same packed form, used when the receiver sent no scheme */
  function packedFallback(v) {
    var r, g, bl;
    if (v < 0.33) { var t1 = v / 0.33; r = 0; g = (t1 * 40) | 0; bl = (t1 * 150) | 0; }
    else if (v < 0.66) { var t2 = (v - 0.33) / 0.33; r = 0; g = (40 + t2 * 180) | 0; bl = (150 + t2 * 105) | 0; }
    else { var t3 = (v - 0.66) / 0.34; r = (t3 * 255) | 0; g = 255; bl = 255; }
    return WF_LE ? ((255 << 24) | (bl << 16) | (g << 8) | r) | 0
                 : ((r << 24) | (g << 16) | (bl << 8) | 255) | 0;
  }
  function vToColour(v) {                     /* 0..1 -> black-blue-cyan-white */
    v = v < 0 ? 0 : (v > 1 ? 1 : v);
    if (WF_LUT) return WF_LUT[(v * 255) | 0];
    var r, g, b;
    if (v < 0.33) { var t = v / 0.33; r = 0; g = Math.round(t * 40); b = Math.round(t * 150); }
    else if (v < 0.66) { var t2 = (v - 0.33) / 0.33; r = 0; g = Math.round(40 + t2 * 180); b = Math.round(150 + t2 * 105); }
    else { var t3 = (v - 0.66) / 0.34; r = Math.round(t3 * 255); g = 255; b = 255; }
    return "rgb(" + r + "," + g + "," + b + ")";
  }

  function drawSpectrum(f) {
    if (!S.sctx || !S.spec) return;
    var W = S.spec.width, H = S.spec.height, n = f.length;
    var g = S.sctx;
    g.clearRect(0, 0, W, H);
    g.fillStyle = "#04070c";
    g.fillRect(0, 0, W, H);

    /* faint dB gridlines */
    g.strokeStyle = "rgba(120,160,200,.13)";
    g.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach(function (frac) {
      var y = Math.round((1 - frac) * H) + 0.5;
      if (y > 0 && y < H) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    });

        /* SAME window geometry as the waterfall, so line + picture can never disagree.
       The picture is anchored to the receiver's real centre (S.drawC) - a FIXED
       frame. The dial is drawn as a moving needle on top (dialNeedleX). Tuning
       sweeps the needle across a still picture; when the needle reaches the frame
       edge the throttled setfrequency / widenProfile roll brings the next band in,
       so it stays continuous. */
var spanHz = visSpan() || (S.bw || 1) || 1;
    /* Anchor the visible slice to the receiver's real centre (frameHz = S.drawC),
       NOT the dial. The received FFT frame physically sits centred on S.drawC, so
       the picture stays fixed while the finger tunes; the dial needle moves over
       it. Offset pans across the delivered frame only when a band change re-anchors
       S.drawC. This is the same anchor the waterfall uses, so line + picture stay
       in lock-step and can never disagree. */
    var c = frameHz() || visCenterHz() || (S.drawC || 0);
    var bw = (S.bw || spanHz) || 1;
    var fLo = 0.5 + (c - spanHz / 2 - (S.drawC || 0)) / bw;   /* frame-lhs as 0..1 */
    var fW  = spanHz / bw;
    var sx = Math.max(0, Math.round(fLo * n));
    var sw = Math.max(1, Math.round(fW * n));
    if (sx + sw > n) sx = Math.max(0, n - sw);

    drawBand(g, W, H);
    /* interpolate the bin value at float frame-index 'pos' - at deep zoom the FFT
       only carries a few real bins in the window, so nearest-bin sampling shows up
       as a blocky staircase. Blending the neighbour bins turns that into a smooth,
       sharp trace instead. */
    function binVal(pos) {
      var i0 = Math.floor(pos), i1 = i0 + 1;
      if (i0 < 0) i0 = 0; if (i1 > n - 1) i1 = n - 1; if (i0 > n - 1) i0 = n - 1;
      var fr = pos - i0;
      return f[i0] * (1 - fr) + f[i1] * fr;
    }
    for (var x = 0; x < W; x++) {
      var pos = sx + (x / Math.max(1, W)) * sw;
      var v = (binVal(pos) - S.wfMin) / ((S.wfMax - S.wfMin) || 1);
      if (v < 0) v = 0; if (v > 1) v = 1;
      var y = H - v * (H - 2);
      if (x === 0) g.lineTo(0, y); else g.lineTo(x, y);
    }
    g.lineTo(W, H);
    g.closePath();
    /* The gradient wash under the curve was the "pale blue shadow that goes below the
       spectrum line" the owner circled: it is gone. The curve itself is still drawn
       (the brighter pass below), so the spectrum reads as a line, not a filled shape. */

    g.beginPath();
    for (var x2 = 0; x2 < W; x2++) {
      var pos2 = sx + (x2 / Math.max(1, W)) * sw;
      var v2 = (binVal(pos2) - S.wfMin) / ((S.wfMax - S.wfMin) || 1);
      if (v2 < 0) v2 = 0; if (v2 > 1) v2 = 1;
      var y2 = H - v2 * (H - 2);
      if (x2 === 0) g.moveTo(0, y2); else g.lineTo(x2, y2);
    }
    g.strokeStyle = "#00e5ff";
    g.lineWidth = 1.4;
    g.stroke();

    /* the moving dial needle over the FIXED frame - sits at the dial's position
       (W/2 only when the dial equals the frame centre), so tuning sweeps the
       needle across a still picture while the waterfall stays put */
    g.save();
    g.strokeStyle = CENTRE_COLOUR;
    g.lineWidth = 2;
    var nx2 = dialNeedleX(W, spanHz);
    g.beginPath(); g.moveTo(Math.max(0, Math.min(W, nx2)), 0); g.lineTo(Math.max(0, Math.min(W, nx2)), H); g.stroke();
    g.restore();
    drawFavs(g, W, H, true);
    /* dB scale down both edges: the numbers are the receiver's REAL level window
       (S.wfMin..S.wfMax), so a peak's height can be read off directly. */
    try { drawDbScale(g, W, H); } catch (e) {}
    /* no separate tuning cursor: the dial IS the needle above (it used to be
       fixed at screen centre when the picture panned under the finger - not
       anymore: the picture is fixed and the needle moves) */
  }

  /* Signal scale down both edges of the spectrum, labelled in S-UNITS.
     The labels are a FIXED ladder - S1, S3, S5, S7, S9, then +10, +20, +40, +60 -
     NOT a value derived from the visible dB window. Deriving them printed odd
     readings like S9+16 / S9+36 and filled the edge with numbers that crowded each
     other (the owner's complaint), and it also stopped at whatever the window
     happened to hold instead of running up to +60. Each rung is a real level
     (S9 = 54 dB above S0, +60 = 114 dB above S0 in 6 dB S-units), so a peak still
     reads correctly; only the LABELS are the tidy set. Rungs outside the current
     window are skipped, and when the box is short, rungs that would overlap are
     dropped rather than squeezed. */
  var S_LADDER = [
    [0,   "S1"], [12, "S3"], [24, "S5"], [36, "S7"], [54, "S9"],
    [64,  "+10"], [74, "+20"], [94, "+40"], [114, "+60"]
  ];
  /* fallback rungs used only when the window is too narrow for the tidy ladder -
     a scale showing two numbers looks broken, so fill in the gaps */
  var S_LADDER_FINE = [
    [0, "S1"], [6, "S2"], [12, "S3"], [18, "S4"], [24, "S5"], [30, "S6"],
    [36, "S7"], [42, "S8"], [48, "S9-"], [54, "S9"], [59, "+5"], [64, "+10"],
    [69, "+15"], [74, "+20"], [84, "+30"], [94, "+40"], [104, "+50"], [114, "+60"]
  ];
  function drawDbScale(g, W, H) {
    var lo = S.wfMin, hi = S.wfMax;
    if (!isFinite(lo) || !isFinite(hi) || (hi - lo) < 1) return;
    var fsz = H < 80 ? 9 : 10;
    var minGap = fsz + 7;                    /* stop labels colliding */

    /* pick the rungs: the tidy ladder normally, the fine one only if the window
       holds fewer than three of them */
    function rungsIn(ladder) {
      var out = [];
      /* The axis is dBFS but the ladder is in dBm: convert with the SAME offset the
         meter uses (dBFS = dBm - offset), or the labels sit at the wrong height and
         an empty band shows its noise floor as "S7". */
      var _off = (S.smeterOffset === undefined ? -73 : S.smeterOffset);
      for (var k = ladder.length - 1; k >= 0; k--) {
        var db = DB_S0 + ladder[k][0] - _off;
        if (db < lo || db > hi) continue;
        var fr = (db - lo) / (hi - lo);
        out.push({ lbl: ladder[k][1], db: db, y: Math.round((1 - fr) * (H - 2)) + 1 });
      }
      return out;
    }
    var rungs = rungsIn(S_LADDER);
    if (rungs.length < 3) rungs = rungsIn(S_LADDER_FINE);
    if (!rungs.length) return;

    g.save();
    g.font = "700 " + fsz + "px ui-monospace,Menlo,Consolas,monospace";
    g.textBaseline = "middle";
    var lastY = -1e9;
    for (var i = 0; i < rungs.length; i++) {           /* top (strongest) first */
      var lbl = rungs[i].lbl;
      var y = rungs[i].y;
      if (y < fsz / 2) y = Math.ceil(fsz / 2);
      if (y > H - fsz / 2) y = Math.floor(H - fsz / 2);
      if (y - lastY < minGap) continue;                 /* too close to the one above */
      lastY = y;
      var tw = g.measureText(lbl).width;
      var th = fsz + 3;
      g.strokeStyle = "rgba(150,190,225,.30)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, y + 0.5); g.lineTo(5, y + 0.5);
      g.moveTo(W - 5, y + 0.5); g.lineTo(W, y + 0.5);
      g.stroke();
      /* left label */
      g.fillStyle = "rgba(4,7,12,.74)";
      g.fillRect(5, y - th / 2, tw + 6, th);
      g.fillStyle = "#9fd3e8";
      g.textAlign = "left";
      g.fillText(lbl, 8, y);
      /* right label */
      g.fillStyle = "rgba(4,7,12,.74)";
      g.fillRect(W - 5 - (tw + 6), y - th / 2, tw + 6, th);
      g.fillStyle = "#9fd3e8";
      g.textAlign = "right";
      g.fillText(lbl, W - 8, y);
    }
    /* unit marker so the numbers are not bare */
    g.fillStyle = "rgba(159,211,232,.85)";
    g.textAlign = "left";
    g.font = "700 " + (fsz - 1) + "px ui-monospace,Menlo,Consolas,monospace";
    g.fillText("S", 8, Math.ceil(fsz / 2) + 1);
    g.textAlign = "right";
    g.fillText("S", W - 8, Math.ceil(fsz / 2) + 1);
    g.restore();
  }

  /* Only the NEWEST fft is drawn, at most once per animation frame. Frames used to
     be drawn as they arrived; when each one costs more than the gap between them a
     backlog builds and the spectrum visibly "backs up" and then races to catch up.
     Dropping superseded frames bounds the work at one draw per frame. */
  var pendingFft = null, fftRaf = 0;
  function queueFft(f) {
    if (!f || !f.length) return;
    /* If the levels arriving are completely outside the window we are drawing with, the
       display looks dead - flat trace, black waterfall - even though the audio is fine.
       Re-fit the window automatically instead of leaving a dead screen. */
    try {
      var mn = 1e9, mx = -1e9, ok = 0;
      for (var q = 0; q < f.length; q += 8) {
        var v = f[q];
        if (isFinite(v)) { ok++; if (v < mn) mn = v; if (v > mx) mx = v; }
      }
      /* Only when the data is CLEARLY off the scale, and never within 8 seconds of the
         owner touching the sliders - otherwise this fought him and reset his floor every
         time he tried to move the top. */
      var quiet = (Date.now() - (S.wfTouchAt || 0)) > 8000;
      if (ok > 4 && quiet && ((mn > S.wfMax + 15) || (mx < S.wfMin - 15))) { S.lastFft = f; wfAuto(); }
    } catch (e) {}
    if (fftRaf) { pendingFft = f; dbg.fftDropped = (dbg.fftDropped || 0) + 1; return; }
    pendingFft = f;
    fftRaf = requestAnimationFrame(function () {
      fftRaf = 0;
      var g2 = pendingFft; pendingFft = null;
      if (!g2) return;
      var t0 = performance.now();
      try { drawSpectrum(g2); } catch (e) { window.__drawErr = "spectrum: " + (e && e.stack ? e.stack : e); }
      try { drawWaterfall(g2); } catch (e) { window.__drawErr2 = "waterfall: " + (e && e.stack ? e.stack : e); }
      try { drawSpecRulerStrip(); } catch (e) {}
      var ms = performance.now() - t0;
      dbg.fftDrawn = (dbg.fftDrawn || 0) + 1;
      dbg.fftMs = Math.round(ms);
      if (ms > (dbg.fftMsMax || 0)) dbg.fftMsMax = Math.round(ms);
    });
  }
  /* Frequency ruler drawn ON TOP of the spectrum (it was only on the waterfall, so the
     spectrum was "blind" while sliding). Rendered once per span into an offscreen strip
     and blitted, so it costs one drawImage per frame. It uses the same visCenterHz() as
     everything else, so it travels with the finger. */
  function spRuler(W) {
    /* Key the cached ruler on the SPAN alone, not the centre. During a drag the
       centre changes every pointer step; rebuilding here was what made the
       "numbers on top" redraw every frame and hold the slide back. The ruler
       is drawn at a fixed reference centre (S.rulerBase) and re-positioned by
       offset in drawSpecRulerStrip() - so it only rebuilds when you zoom. */
    var spanNow = Math.round(visSpan() || 0);
    /* Key on the FRAME ANCHOR too (not just span). S.drawC only changes on a real
       re-anchor - band/profile change, preset jump, or the receiver confirming a
       move after release - never on a per-finger-step drag (that stays a pan of
       the existing ruler, which is why it slides smoothly). Without drawC in the
       key the ruler was drawn ONCE at the first centre and never rebuilt, so after
       switching bands it kept labelling the OLD band's frequencies no matter how
       you scrolled. Including it forces a rebuild exactly when the centre moves. */
    var sig = W + "|" + spanNow + "|" + Math.round(S.drawC || visCenterHz() || 0);
    if (!S.spRulerCv || S.spRulerSig !== sig) {
      if (!S.spRulerCv) S.spRulerCv = document.createElement("canvas");
      S.rulerBase = visCenterHz();            /* freeze the centre the labels were drawn at */
      var hh = 16;
      S.spRulerCv.width = W; S.spRulerCv.height = hh;
      var oc = S.spRulerCv.getContext("2d");
      oc.clearRect(0, 0, W, hh);
      try { drawRuler(oc, W, hh, "top"); } catch (e) {}
      S.spRulerSig = sig;
    }
    return S.spRulerCv;
  }
  /* The frequency ruler as its own STRIP above the spectrum box - the owner asked for a
     ruler on top of the spectrum, not numbers inside it. Same geometry and the same
     visCenterHz(), so it travels with the finger exactly like the spectrum does. */
  function specRulerCanvas() {
    var cv = el("sdrSpecRuler");
    if (cv) return cv;
    var sp = el("sdrSpectrum");
    if (!sp || !sp.parentNode) return null;
    cv = document.createElement("canvas");
    cv.id = "sdrSpecRuler";
    cv.setAttribute("style", "display:block;width:100%;height:17px;box-sizing:border-box");
    /* keep it ABOVE the spectrum box, i.e. before the wrapper if there is one */
    var wrap = el("sdrSpecWrap");
    var before = (wrap && wrap.parentNode === sp.parentNode) ? wrap : sp;
    sp.parentNode.insertBefore(cv, before);
    return cv;
  }
  function drawSpecRulerStrip() {
    var cv = specRulerCanvas(), sp = el("sdrSpectrum");
    if (!cv || !sp || !S.center || !S.bw) return;
    var W = Math.max(120, sp.width || sp.clientWidth || 0);
    if (!W) return;
    if (cv.width !== W) cv.width = W;
    var H = 17;
    if (cv.height !== H) cv.height = H;
    var g = cv.getContext("2d");
    g.clearRect(0, 0, W, H);
    g.fillStyle = "#04070c";
    g.fillRect(0, 0, W, H);
    /* Draw the labels DIRECTLY from the dial every frame (drawRuler uses
       visCenterHz() = the dial) - NO cached strip, NO modulo-wrap blit. The old
       approach cached one strip and shifted it by (base - cur) % W, which WRAPPED
       when the dial travelled more than one span: once past one ruler-width the
       labels repeated back onto the same band and the ruler looked stuck / looping
       while the frequency display kept counting. A handful of fillText calls per
       frame is cheaper than the bug; it always shows the true frequency under the
       dial, and when the dial leaves the received frame the numbers just march
       (the waterfall blanks past the data edge, the ruler never lies). */
    try { drawRuler(g, W, H, "top"); } catch (e) {}
    /* the moving dial needle ON the ruler - it sits at the dial's position across
       the fixed frame (W/2 only when the dial is exactly on the frame centre) */
    var spanHz = visSpan() || (S.bw || 1) || 1;
    var nx = dialNeedleX(W, spanHz);
    g.strokeStyle = CENTRE_COLOUR;
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(Math.max(0.5, Math.min(W - 0.5, nx)), 0);
    g.lineTo(Math.max(0.5, Math.min(W - 0.5, nx)), H);
    g.stroke();
    dbg.specRuler = { w: W, h: H, present: true, dx: 0 };

    /* ---- PAN by dragging the ruler ---- */
    /* While zoomed in, the buffered frame is wider than the visible window. Dragging
       the ruler slides that window across the buffered data (S.panHz) so you can
       browse into the adjacent band and park the needle without the receiver moving.
       At full zoom the pan room is 0 so this is a no-op - the dial drag tunes as
       usual. Points are attributed directly to "self" / "other touchers . */
    if (!cv.dataset.panWired) {
      cv.dataset.panWired = "1";
      var pd = { on: false, x0: 0, p0: 0, moved: false };
      cv.addEventListener("pointerdown", function (ev) {
        try { cv.setPointerCapture(ev.pointerId); } catch (e) {}
        try { ev.preventDefault(); } catch (e) {}
        pd = { on: true, x0: ev.clientX, p0: S.panHz || 0, moved: false };
      });
      cv.addEventListener("pointermove", function (ev) {
        if (!pd.on) return;
        var dx = ev.clientX - pd.x0;
        if (!pd.moved && Math.abs(dx) < 5) return;    /* ignore taps / jitter */
        pd.moved = true;
        var wpx = cv.width || cv.clientWidth || W;
        var sp = visSpan() || (S.bw || 1) || 1;
        /* drag right = the picture slides right beneath the needle (grab the
           waterfall and pull it) - so the view window moves to LOWER frequency,
           matching the finger's direction */
        var pan = pd.p0 - (dx / (wpx || 1)) * sp;
        S.panHz = pan;
        clampPan();
        try { scheduleDisplay(); } catch (e) { try { repaintWaterfall(); drawSpecRulerStrip(); } catch (e2) {} }
      });
      function panEnd(ev) {
        if (ev) { try { ev.preventDefault(); } catch (e) {} }
        pd.on = false;
        try { scheduleDisplay(); } catch (e) {}
      }
      cv.addEventListener("pointerup", function (ev) { /* pan only, never tune */ pd.on = false; panEnd(ev); });
      cv.addEventListener("pointercancel", function (ev) { panEnd(ev); });
      cv.addEventListener("pointerleave", function (ev) { panEnd(ev); });
      cv.style.cursor = "ew-resize";
      cv.style.touchAction = "none";
      /* the ruler is now a pan strip - label it subtly so it reads as draggable */
      try { g.setPointerCapture; } catch (e) {}
    }
  }

  /* Repaint what the user sees without inventing a new waterfall row - just
     re-crop the full-frame history at the current dial/zoom so it tracks the
     finger during a drag. */
  function repaintWaterfall() {
    blitWaterfall();
    if (!S.wctx) return;
    var W = S.wctx.canvas ? S.wctx.canvas.width : 0;
    dbg.shiftPx = Math.round(centreShiftPx(W || 400));
  }
  var dispRaf = 0;
  function scheduleDisplay() {
    if (dispRaf) return;
    dispRaf = requestAnimationFrame(function () {
      dispRaf = 0;
      try { if (S.lastFft) drawSpectrum(S.lastFft); } catch (e) {}
      try { repaintWaterfall(); } catch (e) {}
      try { drawSpecRulerStrip(); } catch (e) {}
      dbg.shiftPx = Math.round(centreShiftPx(S.spec ? S.spec.width : 400));
    });
  }
  function drawWaterfall(f) {
    if (!S.hctx || !S.hist || !S.wctx) return;
    var bins = S.hist.width, H = S.hist.height, n = f.length;

    /* shift the history down one pixel, then write the new row on top */
    S.hctx.drawImage(S.hist, 0, 1);
    var img = S.rowImg;
    if (!img || img.width !== bins) {          /* allocate the row ONCE, not per frame */
      img = S.rowImg = S.hctx.createImageData(bins, 1);
      S.rowU32 = new Uint32Array(img.data.buffer);
    }
    var row = S.rowU32, tbl = WF_LUT32;
    /* Store the row as the FULL received frame (no zoom crop): one column per
       FFT bin over the whole profile. The on-screen picture is then CROPPED from
       this history at visCenterHz() in blitWaterfall(), so panning and zooming
       are pure view changes that move with the finger instead of waiting for the
       receiver. */
    for (var x = 0; x < bins; x++) {
      var pos = (x / bins) * n;
      var b0 = Math.floor(pos), b1 = b0 + 1;
      if (b0 < 0) b0 = 0; if (b1 > n - 1) b1 = n - 1; if (b0 > n - 1) b0 = n - 1;
      var fr = pos - b0;
      var va = (f[b0] - S.wfMin) / ((S.wfMax - S.wfMin) || 1);
      var vb = (f[b1] - S.wfMin) / ((S.wfMax - S.wfMin) || 1);
      var dv = va * (1 - fr) + vb * fr;
      if (dv < 0) dv = 0; else if (dv > 1) dv = 1;
      row[x] = tbl ? tbl[(dv * 255) | 0] : packedFallback(dv);
    }
    S.hctx.putImageData(img, 0, 0);
    blitWaterfall();
  }

  /* Re-draw the visible waterfall window from the full-frame history. The window
     is centred on visCenterHz() (the dial) and spanned by visSpan() (the zoom),
     so it slides over the stored history exactly as the finger moves - zero
     receiver round-trips. This is what makes the waterfall track the finger. */
  function blitWaterfall() {
    if (!S.wctx || !S.hist || !S.water) return;
    var bins = S.hist.width, W = S.water.width, H = S.water.height;
    var spanHz = visSpan() || (S.bw || 1) || 1;
    var c = frameHz() || visCenterHz() || (S.drawC || 0);
    var bw = (S.bw || spanHz) || 1;
    var fLo = 0.5 + (c - spanHz / 2 - (S.drawC || 0)) / bw;   /* frame-lhs as 0..1 */
    var fW  = spanHz / bw;
    var sx = Math.max(0, Math.round(fLo * bins));
    var sw = Math.max(1, Math.round(fW * bins));
    if (sx + sw > bins) sx = Math.max(0, bins - sw);
    /* ADAPTIVE scaling: smooth only when DOWNSCALING (zoomed out - kills the
       stair-step pixel blocks), keep it sharp/nearest when UPSCALING (zoomed in -
       no ghost smear). Global smoothing every frame was the "1980s / ghost"
       waterfall. */
    var scale = W / sw;                       /* screen px per source column */
    try { S.wctx.imageSmoothingEnabled = (scale < 1); } catch (e) {}
    S.wctx.drawImage(S.hist, sx, 0, sw, H, 0, 0, W, H);
    S.wctx.save();
    var wnx = dialNeedleX(W, spanHz);
    S.wctx.strokeStyle = CENTRE_COLOUR;
    S.wctx.lineWidth = 2;
    S.wctx.beginPath(); S.wctx.moveTo(Math.max(0, Math.min(W, wnx)), 0); S.wctx.lineTo(Math.max(0, Math.min(W, wnx)), H); S.wctx.stroke();
    S.wctx.restore();
    drawOverlay(W, H);
  }

  /* The ruler labels and favourite markers only change when the span does, but they
     were redrawn every frame. Render them once into an offscreen canvas and blit. */
  function drawOverlay(W, H) {
    var sig = W + "|" + H + "|" + Math.round(frameHz() || 0) + "|" + Math.round(visCenterHz() || 0) +
              "|" + Math.round(S.bw || 0) +
              "|" + (S.zoom || 1) + "|" + (S.favs ? S.favs.length : 0) + "|" + Math.round(S.tuneAt * 100 || 0);
    if (!S.ovCv || S.ovSig !== sig) {
      if (!S.ovCv) S.ovCv = document.createElement("canvas");
      S.ovCv.width = W; S.ovCv.height = H;
      var oc = S.ovCv.getContext("2d");
      oc.clearRect(0, 0, W, H);
      /* the frequency ruler is OUT of the waterfall - the owner wants the frequencies in
         one place only (the strip above the spectrum), and fewer things to redraw */
      try { drawFavs(oc, W, H, false); } catch (e) {}
      S.ovSig = sig;
    }
    S.wctx.drawImage(S.ovCv, 0, 0);
  }


/* ---- S-meter ballistics ---------------------------------------------------
   The raw level moves with every syllable on SSB, so the bar, the number and
   the needle jump and never settle. Smooth the DISPLAYED level with a
   selectable time constant - the same idea as a slow/medium/fast meter switch.
     off   = instant (raw)
     fast  = follows speech
     med   = default, readable
     slow  = settles on the average signal
     xslow = very steady, best for weak SSB */
/* attack (rising) / release (falling) time constants in seconds. A meter that
   rises quickly and falls slowly holds the peaks instead of flickering with
   every syllable - that is what makes an SSB signal readable. */
var SM_TAU = { off:      { a: 0,    r: 0 },
               fast:     { a: 0.06, r: 0.25 },
               med:      { a: 0.30, r: 0.90 },
               slow:     { a: 1.00, r: 2.50 },
               xslow:    { a: 2.60, r: 5.00 } };
function smRaw() {
  if (S.smeterDb === null || S.smeterDb === undefined) return null;
  if (S.smNative) { var mo = calGet(S.calKey || calRxKey()); return S.smeterDb + (mo && isFinite(mo.off) ? mo.off : 0); }
  if (!S.smCalManual && S.smRxCal) { var f2 = S.freq || 0; var o2 = (f2 >= 30000000 && isFinite(S.smRxCal.vhf)) ? S.smRxCal.vhf : S.smRxCal.hf; if (isFinite(o2)) return S.smeterDb + o2; }
  return S.smeterDb + S.smeterOffset;
}
function smSmoothStep(dt) {
  var t = smRaw();
  if (t === null) return false;
  var tc = SM_TAU[S.smAgc] || SM_TAU.med;
  if (!tc || (!tc.a && !tc.r)) { if (S.smDisp !== t) { S.smDisp = t; return true; } return false; }
  if (S.smDisp === null || !isFinite(S.smDisp)) { S.smDisp = t; return true; }
  var before = S.smDisp;
  var tau = (t > S.smDisp) ? tc.a : tc.r;      /* attack up, release down */
  S.smDisp += (t - S.smDisp) * (1 - Math.exp(-dt / tau));
  if (Math.abs(t - S.smDisp) < 0.05) S.smDisp = t;
  return Math.abs(S.smDisp - before) > 0.005;
}
var _smTimer = null;
function smStart() {
  if (_smTimer) return;
  _smTimer = setInterval(function () { if (smSmoothStep(0.05)) drawSmeter(); }, 50);
}

function drawAnalogSmeter(dbm) {
    var ana = false;
    try { ana = localStorage.getItem("sdr_meter_style") === "analog"; } catch (e) {}
    var cv = el("sdrAnalog");
    if (!cv) return;
    var tr = document.querySelector("#sdrView .sdr-track");
    if (tr) tr.style.display = ana ? "none" : "";
    var lb = document.querySelector(".sdr-meter .sdr-lbl");
    if (lb) lb.style.display = ana ? "none" : "";
    var _le = el("sdrLeds");
    if (_le) _le.style.display = ana ? "none" : "";
    var _mc = document.querySelector(".sdr-meter");
    if (_mc) _mc.classList.toggle("analog-on", ana);
    var _segs = document.querySelectorAll(".sdr-meter i");
    for (var _si = 0; _si < _segs.length; _si++) _segs[_si].style.display = ana ? "none" : "";
    cv.style.display = ana ? "block" : "none";
    if (!ana) return;
    var w = cv.clientWidth || 460, h = 104;
    var dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    var g = cv.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    /* warm backlit faceplate */
    var grd = g.createLinearGradient(0, 0, 0, h);
    grd.addColorStop(0, "#171208"); grd.addColorStop(1, "#050403");
    g.fillStyle = grd;
    g.shadowColor = "rgba(255,160,60,.28)"; g.shadowBlur = 4;
    g.beginPath();
    if (g.roundRect) g.roundRect(7, 7, w - 14, h - 14, 10); else g.rect(7, 7, w - 14, h - 14);
    g.fill();
    g.shadowBlur = 0;
    g.strokeStyle = "rgba(255,176,84,.32)"; g.lineWidth = 1.5; g.stroke();
    var gls = g.createLinearGradient(0, 0, 0, h * 0.45);
    gls.addColorStop(0, "rgba(255,220,170,.09)"); gls.addColorStop(1, "rgba(255,220,170,0)");
    g.fillStyle = gls;
    g.beginPath();
    if (g.roundRect) g.roundRect(7, 7, w - 14, h - 14, 10); else g.rect(7, 7, w - 14, h - 14);
    g.fill();
    var cx = w / 2, cy = h - 16, R = Math.min(w * 0.47, h - 22);
    function posOf(su) { return su <= 9 ? su : 9 + Math.pow(su - 9, 1.5) * (6 / Math.pow(10, 1.5)); }
    var su = (dbm + 127) / 6; if (su < 0) su = 0; if (su > 19) su = 19;
    var pos = posOf(su);
    function ang(p) { return (-88 + p / 15 * 176) * Math.PI / 180; }
    function pt(p, rad) { var a = ang(p); return [cx + rad * Math.sin(a), cy - rad * Math.cos(a)]; }
    function arcPath(p1, p2, rad) {
      g.beginPath();
      for (var p = p1; p <= p2 + 0.001; p += 0.2) {
        var q = pt(Math.min(p, p2), rad);
        if (p === p1) g.moveTo(q[0], q[1]); else g.lineTo(q[0], q[1]);
      }
      g.stroke();
    }
    /* scale arc: cream to S9, red beyond */
    g.lineWidth = 2; g.lineCap = "round";
    g.strokeStyle = "rgba(226,232,238,.60)";
    arcPath(0, 9, R);
    g.strokeStyle = "rgba(229,72,77,.90)";
    arcPath(9, 15, R);
    /* tick marks every S unit */
    for (var s = 0; s <= 19; s++) {
      var p1 = pt(posOf(s), R), p2 = pt(posOf(s), R - (s % 3 === 0 || s === 9 || s === 19 ? 7 : 4));
      g.strokeStyle = s > 9 ? "rgba(229,72,77,.55)" : "rgba(226,232,238,.45)";
      g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(p1[0], p1[1]); g.lineTo(p2[0], p2[1]); g.stroke();
    }
    /* numbers inside the arc */
    var ticks = [[0, "S"], [1, "1"], [3, "3"], [5, "5"], [7, "7"], [9, "9"], [9 + 20 / 6, "+20"], [9 + 40 / 6, "+40"], [19, "+60"]];
    g.font = "700 11px ui-monospace,Consolas,monospace"; g.textAlign = "center"; g.textBaseline = "middle";
    for (var i = 0; i < ticks.length; i++) {
      var pp = posOf(ticks[i][0]);
      var a = ang(pp);
      var lx = cx + (R - 16) * Math.sin(a), ly = cy - (R - 16) * Math.cos(a);
      if (lx < 10) lx = 10; if (lx > w - 10) lx = w - 10;
      if (ly > h - 8) ly = h - 8;
      var hi = ticks[i][0] > 9;
      g.fillStyle = hi ? "#ffb84d" : "#e8e2d2";
      g.fillText(ticks[i][1], lx, ly);
    }
    /* needle with counterweight tail */
    var na = ang(pos);
    var np = pt(pos, R - 2);
    var tp = [cx - 9 * Math.sin(na), cy + 9 * Math.cos(na)];
    g.strokeStyle = "#f5efdd"; g.lineCap = "round";
    g.shadowColor = "rgba(255,244,200,.45)"; g.shadowBlur = 5;
    g.lineWidth = 5;
    g.beginPath(); g.moveTo(tp[0], tp[1]); g.lineTo(cx, cy); g.stroke();
    g.lineWidth = 2.5;
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(np[0], np[1]); g.stroke();
    g.shadowBlur = 0;
    g.fillStyle = "#14161a";
    g.beginPath(); g.arc(cx, cy, 5, 0, 7); g.fill();
    g.strokeStyle = "#d8cfb8"; g.lineWidth = 1.5; g.stroke();
    g.font = "700 9px ui-monospace,Consolas,monospace"; g.textAlign = "left";
    g.fillStyle = "rgba(255,200,130,.55)";
    g.fillText("SIGNAL", 10, h - 6);
  }
  function applyMeterStyle() {
    var ana = false;
    try { ana = localStorage.getItem("sdr_meter_style") === "analog"; } catch (e) {}
    var cv = el("sdrAnalog"), tr = document.querySelector("#sdrView .sdr-track");
    if (cv) cv.style.display = ana ? "block" : "none";
    if (tr) tr.style.display = ana ? "none" : "";
    var bb = el("sdrMeterBarBtn"), ab = el("sdrMeterAnaBtn");
    if (bb) bb.classList.toggle("on", !ana);
    if (ab) ab.classList.toggle("on", ana);
    try { drawSmeter(); } catch (e) {}
  }
  function drawSmeter() {
    try { var _m = document.querySelector(".sdr-meter"), _md = el("sdrModes");
    if (_m && _md && _md.parentNode && _m.previousElementSibling !== _md) _md.parentNode.insertBefore(_m, _md.nextSibling); } catch (e) {}
    var showed = (S.smDisp === null || !isFinite(S.smDisp)) ? smRaw() : S.smDisp;
    var dbm = (showed === null) ? DB_S0 : showed;
    var bar = el("sdrSmeterBar");
    if (bar) {
      var pct = (dbm + 127) / 114 * 100;
      pct = pct < 0 ? 0 : (pct > 100 ? 100 : pct);
      bar.style.width = pct.toFixed(1) + "%";
    }
    var v = el("sdrSmeterVal");
    if (v) { v.textContent = sLabelAt(dbm); v.classList.toggle("off", !S.connected); }
    var mark = el("sdrSScaleMark");
    if (mark) mark.style.left = smRaw() === null ? "0%" :
      Math.max(0, Math.min(100, (dbm + 127) / 114 * 100)).toFixed(1) + "%";
    var d = el("sdrDbm");
    if (d) { d.textContent = dbm.toFixed(1) + " dBm"; d.classList.toggle("off", !S.connected); }
    try { drawAnalogSmeter(dbm); } catch (e) {}
  }

  /* ===================================================================
     KEYPAD  —  type a frequency straight in
     =================================================================== */
  function keypadOpen() {
    S.keys = "";
    S.keyOpen = true;
    var k = el("sdrKeys");
    if (k) k.textContent = "—";
    var p = el("sdrKeypad");
    if (p) p.classList.remove("hide");
  }
  function keypadClose() {
    S.keyOpen = false;
    var p = el("sdrKeypad");
    if (p) p.classList.add("hide");
  }
  function keyPress(ch) {
    if (!S.keyOpen) return;
    if (ch === "C") { S.keys = ""; }
    else if (ch === "<") { S.keys = S.keys.slice(0, -1); }
    else if (ch === "E") { keypadApply(); return; }
    else {
      if (ch === "." && S.keys.indexOf(".") >= 0) return;
      if (S.keys.length < 11) S.keys += ch;
    }
    var k = el("sdrKeys");
    if (k) k.textContent = S.keys || "—";
  }
  function keypadApply() {
    var t = S.keys.trim();
    if (!t) { keypadClose(); return; }
    var mhz = parseFloat(t);
    if (isFinite(mhz)) setFreq(mhz * 1e6, true);
    keypadClose();
  }

  /* ===================================================================
     MENU SHEET + WIRING
     =================================================================== */
  function sheetToggle(show) {
    var s = el("sdrSheet");
    if (!s) return;
    s.classList.toggle("hide", show === undefined ? !s.classList.contains("hide") : !show);
  }


  /* ===================================================================
     Make the settings sheet usable on a phone.
     It is pinned to the bottom with no height limit, so as fields were added it grew UP off the
     top of the screen and took the X button with it - no way to scroll, no way out. Fix:
       - cap the height with INLINE !important styles (no stylesheet can override those),
         measured from window.innerHeight so it is exact inside a WebView
       - scroll inside the sheet with touch momentum
       - a Close button stuck to the BOTTOM, where it cannot leave the screen
       - tap the dimmed backdrop to close
     =================================================================== */
  function fixMenuSheet() {
    var s = el("sdrSheet");
    if (!s) return;
    /* No backdrop. A dimming layer sat ABOVE the sheet (z-index/stacking), so the whole screen
       dimmed and every tap hit the layer - which closed the menu - instead of the control.
       Two on-sheet exits (the X and the Close button) are enough. */
    var sc0 = el("sdrSheetScrim");
    if (sc0 && sc0.parentNode) sc0.parentNode.removeChild(sc0);
    if (!el("sdrSheetFoot")) {
      var f = document.createElement("div");
      f.id = "sdrSheetFoot";
      f.setAttribute("style", "position:sticky;bottom:0;z-index:7;background:#101722;margin:10px -12px -18px;" +
        "padding:8px 12px;border-top:1px solid rgba(120,180,255,.14);display:flex;gap:8px");
      f.innerHTML = '<button type="button" id="sdrSheetClose2" style="flex:1 1 auto;min-height:44px;font-size:1rem;' +
        'font-weight:700;background:#1a2230;color:#e8f1fa;border:1px solid #3a3f4a;border-radius:10px">\u2715 Close</button>';
      s.appendChild(f);
      f.querySelector("#sdrSheetClose2").onclick = function () { sheetToggle(false); };
    }
    var vis = !s.classList.contains("hide");
    /* #sdrView sits at z-index 8 inside the page, so an overlay from a lower stacking context
       (the #load splash is z-index 40) can cover the sheet. Lift the whole view while the menu
       is open so the sheet is above anything else, and put it back when it closes. */
    var vw = el("sdrView");
    if (vw) {
      if (vis) vw.style.setProperty("z-index", "500", "important");
      else vw.style.removeProperty("z-index");
    }
    if (!vis) { s.__maxH = 0; return; }
    var maxH = Math.max(170, (window.innerHeight || 600) - 96);
    if (s.__maxH !== maxH) {
      s.__maxH = maxH;
      s.style.setProperty("max-height", maxH + "px", "important");
      s.style.setProperty("z-index", "400", "important");
      s.style.setProperty("overflow-y", "auto", "important");
      s.style.setProperty("-webkit-overflow-scrolling", "touch", "important");
      s.style.setProperty("overscroll-behavior", "contain", "important");
      s.style.setProperty("touch-action", "pan-y", "important");
      var h = s.querySelector(".sdr-keyhead");
      if (h) {
        h.style.setProperty("position", "sticky", "important");
        h.style.setProperty("top", "0", "important");
        h.style.setProperty("z-index", "8", "important");
        h.style.setProperty("background", "#101722", "important");
      }
    }
  }
  /* apply the moment the sheet is toggled, not on the next 100 ms tick */
  var _sheetToggleBase = sheetToggle;
  sheetToggle = function (show) {
    _sheetToggleBase(show);
    try { fixMenuSheet(); } catch (e) {}
  };
  fixMenuSheet();

  function clockTick() {
    var n = new Date();
    var h = n.getHours(), ap = h >= 12 ? "PM" : "AM", h12 = h % 12 || 12;
    var timeOnly = h12 + ":" + ("0" + n.getMinutes()).slice(-2) + " " + ap;
    var c = el("sdrHeadClock");
    if (c) c.textContent = timeOnly;
    var dcs = document.querySelectorAll(".devclock");
    for (var i = 0; i < dcs.length; i++) dcs[i].textContent = timeOnly;
  }

  function wire() {
    if (S.ready) return;
    S.ready = true;
    try { smStart(); } catch (e) {}     /* keeps the meter smooth, redraws at 20 fps */

    /* saved state */
    try {
      var f = localStorage.getItem("sdr_freq");
      if (f) S.freq = +f;
      var m = localStorage.getItem("sdr_mode");
      if (m) {
        /* a previously saved display NAME ("FM") is not a valid id ("nfm") */
        var alias = { fm: "nfm", wfm: "wfm", bcfm: "bcfm" };
        S.mode = alias[m.toLowerCase()] || m.toLowerCase();
      }
      /* sync in-frame mode button highlighting */
      var _mb = document.querySelectorAll(".sdr-modebtn");
      for (var _mi = 0; _mi < _mb.length; _mi++) {
        _mb[_mi].classList.toggle("on", _mb[_mi].dataset.mode === S.mode.toUpperCase() || _mb[_mi].dataset.mode === S.mode);
      }
      var o = localStorage.getItem("sdr_off");
      if (o !== null) S.smeterOffset = +o;
      var ag = localStorage.getItem("sdr_smagc");
      if (ag && (ag === "off" || SM_TAU[ag] !== undefined)) S.smAgc = ag;

    /* spectrum/waterfall hide toggle (persisted) */
    function sdrSpecApply() {
      var hidden = localStorage.getItem("sdr_spec_hide") === "1";
      var view = el("sdrView");
      if (view) view.classList.toggle("spec-hidden", hidden);
      var hb = el("sdrHideBtn");
      if (hb) hb.textContent = hidden ? "Show spectrum & waterfall" : "Hide spectrum & waterfall \u2713";
    }
    S._sdrSpecApply = sdrSpecApply;
    var hb = el("sdrHideBtn");
    if (hb) {
      hb.onclick = function () {
        var hidden = localStorage.getItem("sdr_spec_hide") === "1";
        localStorage.setItem("sdr_spec_hide", hidden ? "0" : "1");
        sdrSpecApply();
      };
    }
    sdrSpecApply();
      var st = localStorage.getItem("sdr_step");
      if (st && +st > 0) S.step = +st;
      var zz = localStorage.getItem("sdr_zoom");
      if (zz && +zz >= 1) S.zoom = +zz;
      /* per-receiver levels default on */
      /* Once you set the waterfall window it is restored here AND applied on every
         receiver (see cfgApply). The safety auto-fit in queueFft() still re-fits any
         band whose real levels fall entirely outside the window, so a locked range
         never leaves a band looking dead. */
  S.wfUser = false; S.wfFromRx = false; S.wfRxMin = undefined; S.wfRxMax = undefined;
    try { localStorage.removeItem("sdr_wfuser"); localStorage.removeItem("sdr_wfmin"); localStorage.removeItem("sdr_wfmax"); } catch (e) {} /* legacy GLOBAL lock retired: locks are per-receiver now */
    } catch (e) {}

    /* sync the decoder window to the restored mode: voice modes hide it,
       CW/digi modes open it */
    try { syncDecPanel(); } catch (e) {}

    buildPick();

    var pick = el("sdrPick");
    if (pick) pick.onchange = function () {
      S.pick = +pick.value;
      try { localStorage.setItem("sdr_pick", S.pick); } catch (e) {}
      if (S.pick >= 0) {
        var r = S.radios[S.pick];
        status("Selected " + (r.name || "") + " — press Power.");
        if (S.connected) connect();
      }
    };

    var up = el("sdrUp"), dn = el("sdrDn");
    if (up) up.onclick = function () { nudge(1); };
    if (dn) dn.onclick = function () { nudge(-1); };

    var fEl = el("sdrFreq");
    if (fEl) fEl.onclick = keypadOpen;          /* tap = type a frequency */
    wireFreqDigits();

    var kb = el("sdrKeys");   /* the readout doubles as a tap-to-type hint */
    if (kb) kb.onclick = keypadOpen;

    var pad = el("sdrPad");
    if (pad) pad.querySelectorAll("button").forEach(function (b) {
      b.onclick = function () { keyPress(b.dataset.k); };
    });
    var kc = el("sdrKeyClose");
    if (kc) kc.onclick = keypadClose;

    var mb = el("sdrMenuBtn");
    if (mb) mb.onclick = function () { sheetToggle(); };
    var sc = el("sdrSheetClose");
    if (sc) sc.onclick = function () { sheetToggle(false); };
    var mb2 = el("sdrMenuBtn2");
    if (mb2) mb2.onclick = function () { sheetToggle(); };

    var dc = el("sdrDecClear");
    if (dc) dc.onclick = function () {
      var lg = el("sdrDecLog"); if (lg) lg.innerHTML = "";
      var sv = el("sdrSstv"); if (sv) { sv.innerHTML = ""; sv.style.display = "none"; }
      sstvReset();
    };
    /* CW tone manual nudge + auto-tune toggle (CW decoder is client-side) */
    var cwR = document.querySelector(".sdr-dec-cw");
    function cwSync() {
      var on = S.cwAuto && el("sdrDecTitle");
      if (cwR) cwR.classList.toggle("hide", !(S.cwAuto));
      var ab = el("sdrCwAuto"); if (ab) { try { var au=CW_DEC.autoTune(); ab.textContent = au ? "Auto ✓" : "Manual"; } catch(e){} }
    }
    var cwDown = el("sdrCwDown"); if (cwDown) cwDown.onclick = function () { try { CW_DEC.tone(CW_DEC.tone() - 25); cwSync(); } catch (e) {} };
    var cwUp = el("sdrCwUp"); if (cwUp) cwUp.onclick = function () { try { CW_DEC.tone(CW_DEC.tone() + 25); cwSync(); } catch (e) {} };
    var cwAuto = el("sdrCwAuto"); if (cwAuto) cwAuto.onclick = function () { try { CW_DEC.autoTune(!CW_DEC.autoTune()); CW_DEC.tone(650); cwSync(); } catch (e) {} };
    S._cwSync = cwSync;

    var cb = el("sdrConnBtn");
    if (cb) {
      cb.onclick = function () { S.connected ? disconnect() : connect(); };
      /* power switch moved beside the clock, where it cannot be hit while tuning */
      try {
        /* a clean bar at the TOP of the page. The clock sits inside the waterfall
           overlay, so "next to the clock" would have landed on the canvas again. */
        var view = el("sdrView");
        var host = el("sdrPowerBar");
        if (!host && view) {
          host = document.createElement("div");
          host.id = "sdrPowerBar";
          host.setAttribute("style", "display:flex;align-items:center;justify-content:space-between;" +
            "gap:8px;width:100%;padding:2px 0 6px;box-sizing:border-box");
          var ver = document.createElement("span");
          ver.id = "sdrBuildTag";
          ver.setAttribute("style", "font:600 10px/1.3 monospace;color:#5f7f8f;letter-spacing:.5px");
          ver.textContent = "WorldRadio v2.1611";
          host.appendChild(ver);
          /* do not insert powerBar: it sat under the top tab bar and hid Power */
        }
        if (host && cb.parentNode !== host) {
          /* Power stays in the controls row (visible/tappable) */
          cb.classList.add("hdr");
        }
      } catch (e) {}
    }

    var vol = el("sdrVol");
    if (vol) vol.oninput = function () { setGain(+vol.value / 100); };

    var sq = el("sdrSquelch");
    if (sq) sq.oninput = function () { send({ type: "dspcontrol", params: { squelch_level: +sq.value } }); };

    /* ---- noise blanker (impulse crackle killer) ---- */
    var nbChk = el("sdrNb");
    var nbLvl = el("sdrNbLevel");
    var nbLbl = el("sdrNbLbl");
    try { if (localStorage.getItem("sdr_nb") === "1") S.nb = true; } catch (e) {}
    try { var _nl = localStorage.getItem("sdr_nb_level"); if (_nl !== null) S.nbLvl = +_nl; } catch (e2) {}
    function nbSync() {
      if (nbChk) nbChk.checked = !!S.nb;
      if (nbLvl) nbLvl.value = String(S.nbLvl === undefined ? 60 : S.nbLvl);
      if (nbLbl) nbLbl.textContent = String(S.nbLvl === undefined ? 60 : S.nbLvl);
      try { localStorage.setItem("sdr_nb", S.nb ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_nb_level", String(S.nbLvl === undefined ? 25 : S.nbLvl)); } catch (e) {}
      if (S.nb) logW("info", "Noise blanker ON (threshold " + (S.nbLvl === undefined ? 60 : S.nbLvl) + ")", "sdr");
      else logW("info", "Noise blanker OFF", "sdr");
      updateStatus();
    }
    if (nbChk) nbChk.onchange = function () { S.nb = !!nbChk.checked; nbSync(); };
    if (nbLvl) nbLvl.oninput = function () { S.nbLvl = +nbLvl.value; if (nbLbl) nbLbl.textContent = nbLvl.value; try { localStorage.setItem("sdr_nb_level", nbLvl.value); } catch (e) {} };
    nbSync();

    /* ---- CW filter (narrow bandpass on the tone) ---- */
    var cwfChk = el("sdrCwFilt");
    var cwfBw = el("sdrCwBw");
    var cwfBwLbl = el("sdrCwBwLbl");
    try { if (localStorage.getItem("sdr_cwfilt") === "1") S.cwFilt = true; } catch (e) {}
    try { var _cb = localStorage.getItem("sdr_cwbw"); if (_cb !== null) S.cwBw = +_cb; } catch (e2) {}
    function cwfSync() {
      if (cwfChk) cwfChk.checked = !!S.cwFilt;
      if (cwfBw) cwfBw.value = String(S.cwBw === undefined ? 120 : S.cwBw);
      if (cwfBwLbl) cwfBwLbl.textContent = String(S.cwBw === undefined ? 120 : (Math.round(S.cwBw) + " Hz"));
      try { localStorage.setItem("sdr_cwfilt", S.cwFilt ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_cwbw", String(S.cwBw === undefined ? 120 : S.cwBw)); } catch (e) {}
      if (S.cwFilt) logW("info", "CW filter ON (" + (S.cwBw === undefined ? 120 : Math.round(S.cwBw)) + " Hz)", "sdr");
      else logW("info", "CW filter OFF", "sdr");
    }
    if (cwfChk) cwfChk.onchange = function () { S.cwFilt = !!cwfChk.checked; cwfSync(); };
    if (cwfBw) cwfBw.oninput = function () { S.cwBw = +cwfBw.value; if (cwfBwLbl) cwfBwLbl.textContent = cwfBw.value + " Hz"; try { localStorage.setItem("sdr_cwbw", cwfBw.value); } catch (e) {} if (S.audioCtx) { try { S._cwFilt && S._cwFilt.Q.setValueAtTime(Math.max(0.2, S.cwBw ? ( (CW_DEC?CW_DEC.tone():650) / S.cwBw ) : 1), S.audioCtx.currentTime); } catch (e2) {} } };
    cwfSync();

    /* ---- notch filter (kill one offending tone) ---- */
    var nch = el("sdrNotch"), nHz = el("sdrNotchHz"), nHzL = el("sdrNotchHzLbl"),
        nW = el("sdrNotchW"), nWL = el("sdrNotchWLbl");
    try { if (localStorage.getItem("sdr_notch") === "1") S.notch = true; } catch (e) {}
    try { var _nh = localStorage.getItem("sdr_notchhz"); if (_nh !== null) S.notchHz = +_nh; } catch (e2) {}
    try { var _nw = localStorage.getItem("sdr_notchw"); if (_nw !== null) S.notchW = +_nw; } catch (e3) {}
    function notchSync() {
      if (nch) nch.checked = !!S.notch;
      if (nHz) nHz.value = String(S.notchHz === undefined ? 1000 : S.notchHz);
      if (nHzL) nHzL.textContent = String(S.notchHz === undefined ? 1000 : (Math.round(S.notchHz) + " Hz"));
      if (nW) nW.value = String(S.notchW === undefined ? 30 : S.notchW);
      if (nWL) nWL.textContent = String(S.notchW === undefined ? 30 : S.notchW);
      try { localStorage.setItem("sdr_notch", S.notch ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_notchhz", String(S.notchHz === undefined ? 1000 : S.notchHz)); } catch (e) {}
      try { localStorage.setItem("sdr_notchw", String(S.notchW === undefined ? 30 : S.notchW)); } catch (e) {}
      if (S.notch) logW("info", "Notch ON (" + (S.notchHz === undefined ? 1000 : Math.round(S.notchHz)) + " Hz, w " + (S.notchW === undefined ? 30 : S.notchW) + ")", "sdr");
      else logW("info", "Notch OFF", "sdr");
      updateStatus();
    }
    if (nch) nch.onchange = function () { S.notch = !!nch.checked; notchSync(); };
    if (nHz) nHz.oninput = function () { S.notchHz = +nHz.value; if (nHzL) nHzL.textContent = nHz.value + " Hz"; try { localStorage.setItem("sdr_notchhz", nHz.value); } catch (e) {} };
    if (nW) nW.oninput = function () { S.notchW = +nW.value; if (nWL) nWL.textContent = nW.value; try { localStorage.setItem("sdr_notchw", nW.value); } catch (e) {} };
    notchSync();

    /* ---- noise reduction (DSP - server-side spectral NR on this receiver) ----
       The receiver exposes real-time DSP NR per client via `connectionproperties`
       with nr_enabled + nr_threshold (dB). Off by default so the raw audio stays
       untouched until you switch it on; the level slider is the NR strength. */
    function nrSend() {
      var p = { nr_enabled: !!S.nr, nr_threshold: (S.nrLevel === undefined ? -20 : S.nrLevel) };
      try { send({ type: "connectionproperties", params: p }); } catch (e) {}
    }
    var nrChk = el("sdrNr"), nrLvl = el("sdrNrLevel"), nrLbl = el("sdrNrLbl");
    try { if (localStorage.getItem("sdr_nr") === "1") S.nr = true; } catch (e) {}
    try { var _nrl = localStorage.getItem("sdr_nr_level"); if (_nrl !== null) S.nrLevel = +_nrl; } catch (e2) {}
    function nrSync() {
      if (nrChk) nrChk.checked = !!S.nr;
      if (nrLvl) nrLvl.value = String(S.nrLevel === undefined ? -20 : S.nrLevel);
      if (nrLbl) nrLbl.textContent = String(S.nrLevel === undefined ? -20 : S.nrLevel);
      try { localStorage.setItem("sdr_nr", S.nr ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_nr_level", String(S.nrLevel === undefined ? -20 : S.nrLevel)); } catch (e) {}
      nrSend();
      if (S.nr) logW("info", "Noise reduction ON (" + (S.nrLevel === undefined ? -20 : S.nrLevel) + " dB)", "sdr");
      else logW("info", "Noise reduction OFF", "sdr");
      updateStatus();
    }
    if (nrChk) nrChk.onchange = function () { S.nr = !!nrChk.checked; nrSync(); };
    if (nrLvl) nrLvl.oninput = function () { S.nrLevel = +nrLvl.value; if (nrLbl) nrLbl.textContent = nrLvl.value; try { localStorage.setItem("sdr_nr_level", nrLvl.value); } catch (e) {} nrSend(); };
    nrSync();

    /* ---- RNNoise deep neural denoiser (runs 100% locally in this app) ----
       This is the strong "make the voice stand out, drop the band noise" engine
       (same tech as the commercial RM Noise service, open-source BSD here). The
       WASM (~112 KB) is embedded as base64 in rnnoise.js, which is loaded via a
       plain <script> tag in index.html so it is ALWAYS present - no lazy load to
       fail silently. S.rn=1 on, S.rnMix = wet/dry 0..100. Off by default. */
    var rnChk = el("sdrRn"), rnLvl = el("sdrRnLevel"), rnLbl = el("sdrRnLbl"), rnStat = el("sdrRnStat");
    function rnTxt() { return window.RNNoise ? (RNNoise.ready ? "ready" : (RNNoise.error ? ("error: " + RNNoise.error) : "loading…")) : "not loaded"; }
    function rnStatusUi() {
      if (!rnStat) return;
      if (rnActive()) rnStat.textContent = "● live · " + ((_rnState && _rnState.frames) || 0) + " frames";
      else rnStat.textContent = S.rn ? ("…" + rnTxt()) : "off";
    }
    function rnMix() { return (S.rnMix === undefined) ? 100 : S.rnMix; }
    function rnSync() {
      if (rnChk) rnChk.checked = !!S.rn;
      if (rnLvl) rnLvl.value = String(rnMix());
      if (rnLbl) rnLbl.textContent = rnMix() + "%";
      try { localStorage.setItem("sdr_rn", S.rn ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_rn_mix", String(rnMix())); } catch (e) {}
      rnStatusUi();
      logW("info", "Deep noise reduction " + (S.rn ? ("ON at " + rnMix() + "%") : "OFF") + " (" + rnTxt() + ")", "sdr");
    }
    if (rnLvl) rnLvl.oninput = function () { S.rnMix = +rnLvl.value; rnSync(); };
    /* Event delegation: the SDR view may be re-rendered, so listen on the whole
       document for clicks on our toggle - never trust a cached element reference. */
    (document.addEventListener || function (t, f) { window.addEventListener(t, f); })("change", function (ev) {
      var t = ev && ev.target;
      if (t && t.id === "sdrRn") { S.rn = !!t.checked; rnSync(); updateStatus(); }
    });
    /* status refresh while RNNoise finishes compiling */
    setInterval(function () { if (S.rn) rnStatusUi(); }, 600);
    rnSync();

    var stepSel = el("sdrStepSel");
    if (stepSel) {
      stepSel.innerHTML = STEPS.map(function (s) {
        return '<option value="' + s + '"' + (s === S.step ? " selected" : "") + ">" +
               (STEP_LBL[s] || s + " Hz") + "</option>";
      }).join("");
      stepSel.onchange = function () {
        S.step = +stepSel.value;
        try { localStorage.setItem("sdr_step", S.step); } catch (e) {}
        drawFreq();
      };
    }

    var off = el("sdrOffset");
    try { if (localStorage.getItem("sdr_offmanual") === "1") S.smCalManual = true; } catch (e) {}
    if (off) {
      off.value = String(S.smeterOffset);
      /* Reference numbers under the cal slider: each position is a dBm the meter
         will treat as "S9". The owner calibrates against a radio he knows is
         accurate - when that radio reads S9 (-73 dBm), he drags the slider so its
         live readout says -73 and locks it there. */
      function drawCalRule() {
        var r = el("sdrCalRule"); if (!r) return;
        var ticks = [[-120,"-120"],[100,""],[-100,"-100"],[80,""],[-80,"-80"],
                     [-73,"-73 S9"],[70,""],[-60,"-60"],[40,""],[-40,"-40"],
                     [20,""],[-20,"-20"],[0,"0"]];
        r.innerHTML = ticks.map(function (t) {
          var x = (t[0] + 120) / 120 * 100;
          var big = (Math.abs(t[0] - (-73)) < 1);
          var lab = (t[1] === "" ? "" : (big ? "<big>" + t[1] + "</big>" : t[1]));
          return '<b style="left:' + x.toFixed(2) + '%">' + lab + '</b>';
        }).join("");
        var cur = S.smeterOffset;
        var elv = el("sdrCalRead");
        if (elv) {
          /* The offset is the dBm the meter now calls S9 (raw + offset, so at the
             offset value the display reads S9). Show that, and which S-point that
             is on the -73 dBm = S9 scale. */
          var s = (cur <= -73) ? "S" + Math.max(0, Math.round((cur + 127) / 6))
                               : "S9+" + (cur + 73);
          elv.textContent = "S9 = " + cur.toFixed(0) + " dBm (" + s + ")";
          try { calShow(); } catch (e) {}
        }
      }
      /* Live raw level. The receiver reports dBFS, which is a RELATIVE scale - the
         offset is what turns it into dBm. Seeing the raw number removes the
         guesswork: with no antenna connected it should be well down, and if it is
         not, the RF gain is being driven up (AGC) rather than the meter lying. */
      function drawCalRaw() {
        var r = el("sdrCalRaw"); if (!r) return;
        var raw = S.smeterDb;
        if (raw === null || raw === undefined || !isFinite(raw)) { r.textContent = "raw —"; return; }
        var txt = "raw " + raw.toFixed(1) + " dBFS";
        if (S._nf !== undefined && S._nf !== null && isFinite(S._nf)) {
          txt += "  ·  " + Math.round(raw - S._nf) + " dB over noise";
        }
        r.textContent = txt;
      }
      /* One-press zero: whatever the receiver hears right now becomes S0 (-127 dBm).
         Press it with NO antenna (or on an empty channel) and the meter stops
         showing S7 on an empty band. */
      var zeroBtn = el("sdrCalZero");
      if (zeroBtn) zeroBtn.onclick = function () {
        var raw = S.smeterDb;
        if (raw === null || raw === undefined || !isFinite(raw)) {
          logW("warn", "S-meter not running yet - start a receiver, then press Set S0", "sdr");
          return;
        }
        S.smeterOffset = DB_S0 - raw;
        S.smCalManual = true;
        try { localStorage.setItem("sdr_off", S.smeterOffset); } catch (e) {}
        try { localStorage.setItem("sdr_offmanual", "1"); } catch (e) {}
        try { calRemember(); } catch (e) {}
        if (off) off.value = String(Math.max(-120, Math.min(0, Math.round(S.smeterOffset))));
        S.smDisp = null;
        try { drawSmeter(); } catch (e) {}
        drawCalRule(); drawCalRaw();
        logW("info", "S-meter zeroed: noise floor " + raw.toFixed(1) + " dBFS is now S0 (S9 = "
             + S.smeterOffset.toFixed(0) + " dBm)", "sdr");
      };
      var autoBtn = el("sdrCalAuto");
      if (autoBtn) autoBtn.onclick = function () {
        calForget(S.calKey || calRxKey());
        S.smCalManual = false;
        S._nf = null; S.smeterFloor = null; S.smDisp = null;
        try { localStorage.removeItem("sdr_offmanual"); } catch (e) {}
        try { drawSmeter(); } catch (e) {}
        drawCalRule(); drawCalRaw();
        calShow();
        logW("info", "S-meter back to AUTO for this receiver (zeroes itself on its own noise floor)", "sdr");
      };
      drawCalRule();
      off.oninput = function () {
        S.smeterOffset = +off.value;
        S.smCalManual = true;
        try { localStorage.setItem("sdr_off", S.smeterOffset); } catch (e) {}
        try { localStorage.setItem("sdr_offmanual", "1"); } catch (e) {}
        try { calRemember(); } catch (e) {}      /* stored for THIS receiver only */
        drawSmeter();
        drawCalRule();
      };
    }

    /* S-meter speed buttons (fast / medium / slow / x-slow / instant) */
    var agc = el("sdrSmAgc");
    if (agc) {
      var paint = function () {
        [].forEach.call(agc.querySelectorAll("button"), function (b) {
          b.classList.toggle("on", b.getAttribute("data-sp") === S.smAgc);
        });
      };
      agc.onclick = function (e) {
        var t = e.target;
        while (t && t !== agc && !t.getAttribute("data-sp")) t = t.parentNode;
        if (!t || t === agc) return;
        S.smAgc = t.getAttribute("data-sp");
        try { localStorage.setItem("sdr_smagc", S.smAgc); } catch (er) {}
        S.smDisp = null;                 /* re-seed, don't slide in from far away */
        paint();
        try { drawSmeter(); } catch (er) {}
      };
      paint();
    }

    var bands = el("sdrBands");
    if (bands) bands.innerHTML = BANDS.map(function (b) {
      return '<button type="button" class="sband" data-hz="' + b[1] + '">' + b[0] + "</button>";
    }).join("");
    if (bands) bands.querySelectorAll(".sband").forEach(function (b) {
      b.onclick = function () { setFreq(+b.dataset.hz, true); setMode("am", true); sheetToggle(false);
      /* a far band preset jump must re-anchor the frame at once, else zoomed-out
         the picture keeps drawing the old band's water until fresh frames come */
      if (S.drawC && Math.abs(S.freq - S.drawC) > Math.max(200000, (S.bw || 0) * 0.5)) {
        S.drawC = S.freq; S.expectCenter = S.freq; resetWaterfall(); S.lastFft = null;
      }
    };
    });

    setModes(FALLBACK_MODES);
    drawFreq();
    drawSmeter();
    drawScale();
    layoutCanvases();
    clockTick();
    setInterval(clockTick, 20000);
    setInterval(function () { try { sdrStatsPersist(); sdrStatsDraw(); } catch (e) {} }, 2000);
    sdrStatsDraw();

    window.addEventListener("resize", function () { layoutCanvases(); try { autoFit(); } catch (e) {} });
    status("Pick a receiver at the top, then press Power.");
  }


  /* ---------- favourite star right beside the frequency ----------
     The owner wants to star the frequency he is listening to without hunting for the Save button:
     one tap adds the tuned frequency+mode, another removes it. favBadge() already runs on every
     tune, so the star's state is driven from there and can never go stale. */
  function buildFavStar() {
    /* the ☆ star beside the frequency - the one-tap way to save what you are listening to.
       It was removed once by mistake; the owner wants it, so it stays. */
    var row = document.querySelector("#sdrView .sdr-freqrow");
    if (!row || el("sdrFavStar")) return;
    var box = row.querySelector(".sdr-freqbox");
    var b = document.createElement("button");
    b.type = "button";
    b.id = "sdrFavStar";
    b.className = "sdr-favstar";
    b.textContent = "\u2606";
    b.title = "Save this frequency to favourites";
    b.onclick = function (ev) {
      ev.stopPropagation();
      var hit = favFind(S.freq, S.mode);
      if (hit) favRemove(S.freq, S.mode); else favAdd(S.freq, fmtShort(S.freq), S.mode);
      S.ovSig = null;                 /* force the marker layer to redraw at once */
      favBadge();
      favRender();
    };
    if (box && box.parentNode) box.parentNode.insertBefore(b, box.nextSibling);
    else row.appendChild(b);
  }
  function favStarSync() {
    var b = el("sdrFavStar");
    if (!b) return;
    var here = favFind(S.freq, S.mode);
    var want = here ? "\u2605" : "\u2606";
    if (b.textContent !== want) b.textContent = want;
    b.classList.toggle("on", !!here);
    b.title = here ? "Remove from favourites" : "Save this frequency to favourites";
  }

  /* ---------- automatic scaling ----------
     Phones, tablets and desktops all differ, and the frequency readout is the one thing that must
     never clip: the last digit used to wrap onto a second line once the star took its width. So
     the readout is sized from the space it actually has (measure the text, scale the font), and
     the surrounding chrome scales from one ratio K derived from the panel width. Nothing is
     hard-coded per device - it re-measures on every show and resize. */
  var _mc = null;
  function _measureCtx() {
    if (!_mc) { try { _mc = document.createElement("canvas").getContext("2d"); } catch (e) { _mc = null; } }
    return _mc;
  }
  function sdrRatio() {
    var host = document.getElementById("sdrView") || document.body;
    var w = host.clientWidth || 420;
    return Math.max(0.80, Math.min(1, w / 420));
  }
  function fitFreqFont() {
    var f = el("sdrFreq");
    if (!f || !f.parentNode) return;
    var box = f.parentNode;
    var avail = (box.clientWidth || box.offsetWidth) - 4;
    if (avail < 40) return;
    /* Measure the ACTUAL text with a Range after pinning the font to a reference size. A canvas
       measureText with a css font-family shorthand silently fell back to 10px sans, so "measure"
       was meaningless and every screen clamped to the maximum (which then still wrapped). */
    var REF = 40;
    f.style.setProperty("font-size", REF + "px", "important");
    f.style.setProperty("white-space", "nowrap", "important");
    /* measure ONLY the digits - hide the status strip while measuring so it can't
       make the number look wide and shrink the font (the strip is a small fixed-size
       label, not part of the digits) */
    var strip = f.querySelector('.sdr-statusbar');
    var prevDisp = strip ? strip.style.display : '';
    if (strip) strip.style.display = 'none';
    var nat = 1;
    try {
      var r = document.createRange();
      r.selectNodeContents(f);
      nat = r.getBoundingClientRect().width || 1;
    } catch (e) {}
    if (strip) strip.style.display = prevDisp;
    var size = Math.floor(REF * (avail / nat) * 0.78);
    if (!isFinite(size) || size <= 0) size = REF;
    size = Math.max(28, Math.min(260, size));

    f.style.setProperty("font-size", size + "px", "important");
    dbg.freqFitFit = { avail: Math.round(avail), naturalAt40: Math.round(nat), size: size };
  }
  function scaleChrome() {
    var K = sdrRatio();
    var tr = document.querySelector("#sdrView .sdr-track");
    if (tr) tr.style.setProperty("height", Math.round(27 * K) + "px", "important");
    var star = el("sdrFavStar");
    if (star) { star.style.width = star.style.height = Math.round(36 * K) + "px";
                star.style.fontSize = Math.round(20 * K) + "px"; }
    var rounds = document.querySelectorAll("#sdrView .sdr-round");
    for (var i = 0; i < rounds.length; i++) {
      rounds[i].style.width = rounds[i].style.height = Math.round(34 * K) + "px";
      rounds[i].style.fontSize = Math.round(24 * K) + "px";
    }
    var mbtn = document.querySelectorAll("#sdrView .sdr-modes button");
    for (var j = 0; j < mbtn.length; j++)
      mbtn[j].style.setProperty("font-size", (11.5 * K).toFixed(1) + "px", "important");
    var sub = document.querySelector("#sdrView .sdr-sub");
    if (sub) sub.style.setProperty("font-size", (10.5 * K).toFixed(1) + "px", "important");
    dbg.ratio = Math.round(K * 100);
  }
  function autoFit() { try { scaleChrome(); fitFreqFont(); } catch (e) {} }

  /* self-adjusting: watch the panel itself, so ANY size change (phone, tablet, rotation,
     desktop resize) re-fits the frequency and the chrome without a hard-coded breakpoint */
  function startAutoFit() {
    try { patchSpectrumForSql(); } catch (e) {}
    var host = document.getElementById("sdrView");
    if (!host) return;
    autoFit();
    if (window.ResizeObserver && !window.sdrAutoFitObserver) {
      window.sdrAutoFitObserver = new ResizeObserver(function () { try { autoFit(); } catch (e) {} });
      window.sdrAutoFitObserver.observe(host);
    }
    if (!window.__afTimers) {
      window.__afTimers = [setTimeout(autoFit, 120), setTimeout(autoFit, 600), setTimeout(autoFit, 1600)];
    }
  }

  /* ================= favourites-only scanner =================
     Scans ONLY saved favourites, in frequency order - the owner keeps police/fire channels on 800MHz
     and wants to sit on those instead of stepping through every frequency. It tunes with the same
     setFreq/setMode the UI uses, dwells briefly on each, and HOLDS when the channel is busy (read
     from the S-meter fill), so a live transmission is not cut off. */
  var SCAN = { on: false, i: 0, timer: null, dwellMs: 1600, minPct: 12, lastFreq: 0, hits: 0,
               carrier: false, quiet: 0, forcePct: null, forceDb: null,
               mode: "carrier", secs: 3 };

  /* ---------- scan resume mode + a findable favourites button ----------
     The owner could not find the favourites list at all: its only button lived in the audio panel.
     It now has a button in the scanner row AND a row inside the hamburger menu, and the list shows
     a check mark per favourite for "scan this one". Resume follows the RADIO's squelch: while the
     audio is being squelched (nothing there) it keeps scanning; the moment the squelch opens it
     stops and stays - or stays a programmable number of seconds in timed mode. */
  function squelchDb() { var q = el("sdrSquelch"); var v = q ? +q.value : -150; return isFinite(v) ? v : -150; }
  function busyNow() {
    if (SCAN.forceDb !== null && SCAN.forceDb !== undefined) return SCAN.forceDb >= squelchDb();
    var sq = squelchDb();
    if (S.kiwi && S.squelched !== undefined && sq > -149) return !S.squelched;   /* the radio's own gate */
    if (sq > -149) return (S.smeterDb || -150) >= sq;
    return scanSignalPct() >= SCAN.minPct;
  }
  function scanModeLoad() {
    try {
      var m = localStorage.getItem("sdr_scan_mode"); if (m === "timed" || m === "carrier") SCAN.mode = m;
      var s = +localStorage.getItem("sdr_scan_secs"); if (isFinite(s) && s >= 1 && s <= 60) SCAN.secs = s;
    } catch (e) {}
  }
  function scanModeSave() {
    try { localStorage.setItem("sdr_scan_mode", SCAN.mode); localStorage.setItem("sdr_scan_secs", String(SCAN.secs)); } catch (e) {}
    scanModeLabel();
  }
  function scanModeLabel() {
    var t = el("sdrScanMode");
    if (t) t.textContent = SCAN.mode === "timed" ? SCAN.secs + "s" : "carrier";
    var sel = el("sdrScanResume"), num = el("sdrScanSecs");
    if (sel && sel.value !== SCAN.mode) sel.value = SCAN.mode;
    if (num && +num.value !== SCAN.secs) num.value = String(SCAN.secs);
  }
  function buildScanSettings() {
    var sheet = el("sdrSheet");
    if (!sheet || el("sdrScanResume")) return;
    var r1 = document.createElement("div"); r1.className = "sdr-row";
    r1.innerHTML = '<label>Scan resume</label><select id="sdrScanResume">' +
      '<option value="carrier">Carrier - hold until signal gone</option>' +
      '<option value="timed">Timed - hold N seconds</option></select>';
    var r2 = document.createElement("div"); r2.className = "sdr-row";
    r2.innerHTML = '<label>Hold seconds</label><input id="sdrScanSecs" type="number" min="1" max="60" value="3">';
    var r3 = document.createElement("div"); r3.className = "sdr-row";
    r3.innerHTML = '<label>Favourites</label><button type="button" id="sdrFavOpenMenu" class="mini">Open list</button>';
    sheet.appendChild(r1); sheet.appendChild(r2); sheet.appendChild(r3);
    el("sdrScanResume").onchange = function () { SCAN.mode = this.value; scanModeSave(); };
    el("sdrScanSecs").onchange = function () { var v = +this.value; if (v >= 1 && v <= 60) SCAN.secs = v; else this.value = String(SCAN.secs); scanModeSave(); };
    el("sdrFavOpenMenu").onclick = function (ev) { ev.stopPropagation(); sheetToggle(false); favOpen(); };
    /* the star beside the frequency was removed at the owner's request, so give SAVING a clear
       home - this opens exactly the same naming row the bottom ☆ Save button uses */
    var r4 = document.createElement("div"); r4.className = "sdr-row";
    r4.innerHTML = '<label>Save</label><button type="button" id="sdrFavSaveMenu" class="mini">\u2606 Save this frequency</button>';
    sheet.appendChild(r4);
    el("sdrFavSaveMenu").onclick = function (ev) { ev.stopPropagation(); sheetToggle(false); favSaveRow(true); };
    scanModeLabel();
  }
  function scanSignalPct() {
    if (SCAN.forcePct !== null && SCAN.forcePct !== undefined) return SCAN.forcePct;  /* test hook */
    var bar = el("sdrSmeterBar"), tr = document.querySelector("#sdrView .sdr-track");
    if (!bar || !tr) return 0;
    var tw = tr.clientWidth || 0;
    if (!tw) return 0;
    return (bar.getBoundingClientRect().width / tw) * 100;
  }
  function scanFavs() {   /* only favourites marked SCAN (missing flag = scannable) */
    var g = scanGroup();
    return favList().filter(function (f) {
        if (f.scan === false) return false;
        return g === "ALL" || favGroupName(f) === g;
      }).sort(function (a, b) { return a.hz - b.hz; });
  }
  function scanInfo(txt, hot) {
    var i = el("sdrScanInfo");
    if (!i) return;
    i.textContent = txt;
    i.className = hot ? "hot" : "";
  }
  function scanStep() {
    if (!SCAN.on) return;
    var host = el("sdrView");
    if (!host || host.classList.contains("hide")) return scanStop();
    var l = scanFavs();
    if (!l.length) return scanStop("Nothing marked SCAN - open your favourites and turn SCAN on");
    if (SCAN.i >= l.length) SCAN.i = 0;
    var f = l[SCAN.i];
    SCAN.lastFreq = Math.round(f.hz);
    try { setFreq(f.hz, true); } catch (e) {}
    try { if (f.mode) setMode(f.mode, true); } catch (e) {}
    SCAN.carrier = false; SCAN.quiet = 0;
    scanLine(f, 0, false);
    /* give the channel a moment to reveal a carrier, then move on if it stays quiet */
    SCAN.timer = setTimeout(scanPulse, SCAN.dwellMs);
  }
  /* carrier resume: sitting on a channel that is talking means STAY, and only move on once the
     signal has actually gone (-two quiet reads in a row-), then a short pause before the next */
  function scanPulse() {
    if (!SCAN.on) return;
    var host = el("sdrView");
    if (!host || host.classList.contains("hide")) return scanStop();
    var l = scanFavs();
    var f = l[SCAN.i] || {};
    var busy = busyNow();
    if (busy) {
      scanLine(f, scanSignalPct(), true);
      if (SCAN.mode === "timed" && !SCAN.carrier) {
        /* timed: stay exactly the programmed time, then move on regardless */
        SCAN.carrier = true;
        SCAN.timer = setTimeout(function () {
          scanLine(f, 0, false, "held " + SCAN.secs + "s \u2014 next");
          SCAN.carrier = false;
          SCAN.timer = setTimeout(function () { SCAN.i++; scanStep(); }, 600);
        }, SCAN.secs * 1000);
      } else {
        SCAN.carrier = true; SCAN.quiet = 0;
        SCAN.timer = setTimeout(scanPulse, 300);   /* carrier: keep listening */
      }
      return;
    }
    if (SCAN.carrier) {
      SCAN.quiet++;
      if (SCAN.quiet < 2) { SCAN.timer = setTimeout(scanPulse, 400); return; }
      scanLine(f, 0, false, "signal gone \u2014 next");
      SCAN.carrier = false;
      SCAN.timer = setTimeout(function () { SCAN.i++; scanStep(); }, 1200);
      return;
    }
    SCAN.timer = setTimeout(function () { SCAN.i++; scanStep(); }, SCAN.dwellMs);
  }
  function scanLine(f, pct, busy, note) {
    var l = scanFavs();
    var head = (SCAN.i + 1) + "/" + l.length + "  " + fmtShort(f.hz || S.freq) + " " +
               String(f.mode || S.mode).toUpperCase() + "  " + (f.name || "");
    scanInfo(head + (busy ? "   \u25b6 SIGNAL " + Math.round(pct) + "% \u2014 holding" :
                     (note ? "   " + note : "")), !!busy);
  }
  function scanStart() {
    if (SCAN.on) return;
    var l = scanFavs();
    if (!l.length) { scanInfo("No favourites saved - tap the \u2606 star beside the frequency first"); return; }
    SCAN.on = true; SCAN.i = 0; SCAN.hits = 0;
    var b = el("sdrScanBtn");
    if (b) { b.textContent = "\u25a0 STOP"; b.classList.add("on"); }
    scanStep();
  }
  function scanStop(msg) {
    SCAN.on = false;
    if (SCAN.timer) { clearTimeout(SCAN.timer); SCAN.timer = null; }
    var b = el("sdrScanBtn");
    if (b) { b.textContent = "\u25b6 SCAN FAVS"; b.classList.remove("on"); }
    var n = scanFavs().length;
    var all = favList().length;
    scanInfo(msg || (n ? n + " of " + all + " favourites marked SCAN \u00b7 tap to start" +
                         (SCAN.hits ? "  (" + SCAN.hits + " active)" : "") :
                       (all ? "no favourites marked SCAN - open \u2605 favourites and tap SKIP/SCAN"
                            : "No favourites yet")));
  }
  function scanToggle() { if (SCAN.on) scanStop(); else scanStart(); }
  function buildScanPanel() {
    var host = el("sdrView");
    if (!host || el("sdrScan")) return;
    var box = document.createElement("div");
    box.id = "sdrScan";
    box.className = "sdr-scan";
    box.innerHTML = '<button type="button" id="sdrScanBtn">\u25b6 SCAN FAVS</button>' +
                    '<button type="button" id="sdrFavOpenScan">\u2605 FAVS</button>' +
                    '<button type="button" id="sdrScanGrp">ALL banks</button>' +
                    '<span id="sdrScanInfo"></span>' +
                    '<b id="sdrScanMode"></b>';
    /* put the scan/favourites bar right under the S meter so it sits closer to
       the top, not anchored at the very bottom of the view */
    var ref = el("sdrWater"); while (ref && ref.parentNode && ref.parentNode.id !== "sdrView") ref = ref.parentNode;
    if (!ref) { var meterHost = el("sdrSmeterBar"); if (meterHost) { ref = meterHost.closest ? meterHost.closest(".sdr-meter") : null; } }
    if (!ref) ref = el("sdrStatus");
    if (ref && ref.parentNode && ref.parentNode === host) {
      ref.parentNode.insertBefore(box, ref.nextSibling);
    } else {
      host.appendChild(box);
    }
    el("sdrScanBtn").onclick = function (ev) { ev.stopPropagation(); scanToggle(); };
    var fos = el("sdrFavOpenScan");                     /* button removed - keep this guarded */
    if (fos) fos.onclick = function (ev) { ev.stopPropagation(); favOpen(); };
    el("sdrScanGrp").onclick = function (ev) { ev.stopPropagation(); grpSheetOpen("scan"); };
    scanModeLoad(); scanModeLabel(); scanStop();
    /* the scanner row now exists: put the squelch + volume rows directly under it */
    try { sdrLiveAlways(); } catch (e) {}
    try { snapUnderScan(); } catch (e) {}
  try { (function () {
    var m = document.querySelector(".sdr-meter"), md = el("sdrModes");
    if (m && md && md.parentNode && m.previousElementSibling !== md) md.parentNode.insertBefore(m, md.nextSibling);
    var sc = el("sdrScan"), sp = el("sdrWater"); while (sp && sp.parentNode && sp.parentNode.id !== "sdrView") sp = sp.parentNode;
    if (sc && sp && sp.parentNode && sc.previousElementSibling !== sp) sp.parentNode.insertBefore(sc, sp.nextSibling);
    try { (function () {
      function rowOfW2(node) { var n = node, g = 0; while (n && g++ < 6) { if (n.classList && n.classList.contains("sdr-row")) return n; n = n.parentNode; } return null; }
      var host2 = el("sdrView");
      if (!host2 || !sc || sc.parentNode !== host2) return;
      var wf = el("sdrWfRow");
      var sq = rowOfW2(el("sdrSquelch"));
      var vl = rowOfW2(el("sdrVol"));
      if (sq) sq.id = sq.id || "sdrSqRow";
      if (vl) vl.id = vl.id || "sdrVolRow";
      if (wf && wf.parentNode !== host2) host2.insertBefore(wf, sc.nextSibling);
      if (wf && wf !== sc.nextElementSibling) host2.insertBefore(wf, sc.nextSibling);
      var ref2 = (wf && wf.parentNode === host2) ? wf : sc;
      if (sq && sq.parentNode !== host2) host2.insertBefore(sq, ref2.nextSibling);
      if (sq && sq.previousElementSibling !== ref2) host2.insertBefore(sq, ref2.nextSibling);
      if (vl && vl.parentNode !== host2) host2.insertBefore(vl, sq ? sq.nextSibling : ref2.nextSibling);
      if (vl && sq && vl.previousElementSibling !== sq) host2.insertBefore(vl, sq.nextSibling);
      var rc = el("sdrRecCard");
      if (rc && vl && rc.parentNode === host2 && rc.previousElementSibling !== vl) host2.insertBefore(rc, vl.nextSibling);
    })(); } catch (e) {}
  })(); } catch (e) {}
  try { (function () {
    function applyLocal() {
      var ana = false;
      try { ana = localStorage.getItem("sdr_meter_style") === "analog"; } catch (e) {}
      var cv = el("sdrAnalog"), tr = document.querySelector("#sdrView .sdr-track"), lb = document.querySelector(".sdr-meter .sdr-lbl");
      if (cv) cv.style.display = ana ? "block" : "none";
      if (tr) tr.style.display = ana ? "none" : "";
      if (lb) lb.style.display = ana ? "none" : "";
      var bb = el("sdrMeterBarBtn"), ab = el("sdrMeterAnaBtn");
      if (bb) bb.classList.toggle("on", !ana);
      if (ab) ab.classList.toggle("on", ana);
      try { drawSmeter(); } catch (e) {}
    }
    applyLocal();
    var _mb = el("sdrMeterBarBtn"); if (_mb) _mb.onclick = function () { try { localStorage.setItem("sdr_meter_style", "bar"); } catch (e) {} applyLocal(); };
    var _ma = el("sdrMeterAnaBtn"); if (_ma) _ma.onclick = function () { try { localStorage.setItem("sdr_meter_style", "analog"); } catch (e) {} applyLocal(); };
  })(); } catch (e) {}
  }
function meterStyleInit() {
    try { (function () {
      var m = document.querySelector(".sdr-meter"), md = document.getElementById("sdrModes");
      if (m && md && md.parentNode && m.previousElementSibling !== md) md.parentNode.insertBefore(m, md.nextSibling);
      var sc = document.getElementById("sdrScan"), sp = document.getElementById("sdrWater"); while (sp && sp.parentNode && sp.parentNode.id !== "sdrView") sp = sp.parentNode;
      if (sc && sp && sp.parentNode && sc.previousElementSibling !== sp) sp.parentNode.insertBefore(sc, sp.nextSibling);
      try { (function () {
        function rowOfW(node) { var n = node, g = 0; while (n && g++ < 6) { if (n.classList && n.classList.contains("sdr-row")) return n; n = n.parentNode; } return null; }
        var host2 = document.getElementById("sdrView");
        if (!host2 || !sc || sc.parentNode !== host2) return;
        var wf = document.getElementById("sdrWfRow");
        var sq = rowOfW(document.getElementById("sdrSquelch"));
        var vl = rowOfW(document.getElementById("sdrVol"));
        if (sq) sq.id = sq.id || "sdrSqRow";
        if (vl) vl.id = vl.id || "sdrVolRow";
        if (wf && wf.parentNode !== host2) host2.insertBefore(wf, sc.nextSibling);
        if (wf && wf !== sc.nextElementSibling) host2.insertBefore(wf, sc.nextSibling);
        var ref2 = (wf && wf.parentNode === host2) ? wf : sc;
        if (sq && sq.parentNode !== host2) host2.insertBefore(sq, ref2.nextSibling);
        if (sq && sq.previousElementSibling !== ref2) host2.insertBefore(sq, ref2.nextSibling);
        if (vl && vl.parentNode !== host2) host2.insertBefore(vl, sq ? sq.nextSibling : ref2.nextSibling);
        if (vl && sq && vl.previousElementSibling !== sq) host2.insertBefore(vl, sq.nextSibling);
        var rc = document.getElementById("sdrRecCard");
        if (rc && vl && rc.parentNode === host2 && rc.previousElementSibling !== vl) host2.insertBefore(rc, vl.nextSibling);
      })(); } catch (e) {}
    })(); } catch (e) {}
    try { (function () {
      function applyLocal3() {
        var ana = false;
        try { ana = localStorage.getItem("sdr_meter_style") === "analog"; } catch (e) {}
        var cv = document.getElementById("sdrAnalog"), tr = document.querySelector("#sdrView .sdr-track"), lb = document.querySelector(".sdr-meter .sdr-lbl");
        if (cv) cv.style.display = ana ? "block" : "none";
        if (tr) tr.style.display = ana ? "none" : "";
        if (lb) lb.style.display = ana ? "none" : "";
        var _le3 = document.getElementById("sdrLeds");
        if (_le3) _le3.style.display = ana ? "none" : "";
        var _mc3 = document.querySelector(".sdr-meter");
        if (_mc3) _mc3.classList.toggle("analog-on", ana);
        var _segs3 = document.querySelectorAll(".sdr-meter i");
        for (var _sj = 0; _sj < _segs3.length; _sj++) _segs3[_sj].style.display = ana ? "none" : "";
        var bb = document.getElementById("sdrMeterBarBtn"), ab = document.getElementById("sdrMeterAnaBtn");
        if (bb) bb.classList.toggle("on", !ana);
        if (ab) ab.classList.toggle("on", ana);
        try { drawSmeter(); } catch (e) {}
      }
      applyLocal3();
      var _mb3 = document.getElementById("sdrMeterBarBtn"); if (_mb3) _mb3.onclick = function () { try { localStorage.setItem("sdr_meter_style", "bar"); } catch (e) {} applyLocal3(); };
      var _ma3 = document.getElementById("sdrMeterAnaBtn"); if (_ma3) _ma3.onclick = function () { try { localStorage.setItem("sdr_meter_style", "analog"); } catch (e) {} applyLocal3(); };
    })(); } catch (e) {}
  }
  try { meterStyleInit(); } catch (e) {}
  try { if (document.readyState !== "complete") window.addEventListener("load", function () { try { meterStyleInit(); } catch (e) {} }); } catch (e) {}
  /* ================= readable receiver picker =================
     The native <select> clipped its text on the phone (OS text scaling) and is unusable with
     hundreds of receivers. This draws our own button in the same row plus a full-screen list with
     a search box; picking a row sets the real <select> and fires its change event, so every bit of
     the app's existing selection logic keeps working untouched. */
  function pickLabel() {
    var sel = el("sdrPick");
    if (!sel) return "";
    var o = sel.options[sel.selectedIndex];
    return o ? String(o.textContent || "").replace(/^\s*\u2014\s*|\s*\u2014\s*$/g, "") : "";
  }
  function syncPickBtn() {
    var sel = el("sdrPick"), btn = el("sdrPickBtn");
    if (!sel || !btn) return;
    var lbl = pickLabel() || "pick a receiver";
    var s = btn.firstElementChild;
    if (s && s.textContent !== lbl) s.textContent = lbl;
    var cur = sel.selectedIndex;
    if (btn.dataset.idx !== String(cur)) btn.dataset.idx = String(cur);
  }
  /* ---- favourite receivers -------------------------------------------------
     With hundreds of receivers in the list, retyping the same search every time
     to get back to one you like is the annoying part. A ⭐ pins a receiver to the
     TOP of the picker, so it is one tap away and needs no search at all. Stored
     per device (localStorage), keyed by the receiver's URL so it survives a
     station-list refresh. */
  var RECV_FAV_KEY = "sdr_fav_recv";
  function recvFavList() {
    try { var a = JSON.parse(localStorage.getItem(RECV_FAV_KEY) || "[]"); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function recvFavSave(l) {
    try { localStorage.setItem(RECV_FAV_KEY, JSON.stringify(l.slice(0, 60))); } catch (e) {}
  }
  function recvFavToggle(url, name) {
    if (!url) return false;
    var l = recvFavList(), i = -1;
    for (var k = 0; k < l.length; k++) if (l[k].u === url) { i = k; break; }
    if (i >= 0) l.splice(i, 1); else l.unshift({ u: url, n: name || url });
    recvFavSave(l);
    return i < 0;                       /* true = it was just added */
  }
  function attrEsc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;")
      .replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function pickSheetRender(filter) {
    var list = el("sdrPickList"), sel = el("sdrPick");
    if (!list || !sel) return;
    var f = String(filter || "").toLowerCase();
    var favs = {}, favUrls = [], i, txt, url;
    recvFavList().forEach(function (x) { if (x && x.u) { favs[x.u] = 1; favUrls.push(x.u); } });

    function row(i2, txt2, url2) {
      var on = !!favs[url2];
      var tag = /kiwi/i.test(txt2) ? "<b>Kiwi</b>" : "";
      return '<div class="sdr-pickrow' + (i2 === sel.selectedIndex ? " cur" : "") +
        '" data-i="' + i2 + '">' +
        '<span class="fav' + (on ? " on" : "") + '" data-url="' + attrEsc(url2) +
        '" data-n="' + attrEsc(txt2) + '" title="' +
        (on ? "remove from favourites" : "add to favourites") + '">' + (on ? "\u2605" : "\u2606") + "</span>" +
        tag + "<span>" + txt2.replace(/</g, "&lt;") + "</span></div>";
    }

    var top = "", rest = "", n = 0;
    /* favourites first - even when they do not match the current search, a
       starred receiver should still be one tap away */
    for (i = 0; i < favUrls.length; i++) {
      for (var j = 0; j < sel.options.length; j++) {
        if (sel.options[j].value !== favUrls[i]) continue;
        txt = String(sel.options[j].textContent || "");
        if (f && txt.toLowerCase().indexOf(f) < 0) break;
        top += row(j, txt, favUrls[i]);
        n++;
        break;
      }
    }
    for (i = 0; i < sel.options.length; i++) {
      txt = String(sel.options[i].textContent || "");
      url = sel.options[i].value;
      if (i === 0 && /pick a receiver/i.test(txt)) continue;
      if (favs[url]) continue;                                  /* already listed above */
      if (f && txt.toLowerCase().indexOf(f) < 0) continue;
      rest += row(i, txt, url);
      if (++n > 900) break;
    }
    var out = "";
    if (top) out += '<div class="sdr-favhead">\u2605 Favourites</div>' + top;
    if (rest) out += (top ? '<div class="sdr-favhead">All receivers</div>' : "") + rest;
    list.innerHTML = out || '<div class="sdr-pickrow">no match</div>';

    list.querySelectorAll(".sdr-pickrow .fav").forEach(function (s) {
      s.onclick = function (ev) {
        ev.stopPropagation();
        ev.preventDefault();
        var added = recvFavToggle(s.getAttribute("data-url"), s.getAttribute("data-n"));
        pickSheetRender(el("sdrPickSearch") ? el("sdrPickSearch").value : "");
        if (added) status("\u2605 saved to favourites");
      };
    });
    list.querySelectorAll(".sdr-pickrow").forEach(function (r) {
      r.onclick = function () {
        var i2 = +r.dataset.i;
        if (!isFinite(i2)) return;
        sel.selectedIndex = i2;
        try { sel.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) {}
        syncPickBtn();
        pickSheetClose();
      };
    });
  }
  function pickSheetOpen() {
    var sh = el("sdrPickSheet");
    if (!sh) return;
    sh.classList.remove("hide");
    var s = el("sdrPickSearch");
    if (s) { s.value = ""; }
    pickSheetRender("");
    if (s) { try { s.focus(); } catch (e) {} }
  }
  function pickSheetClose() { var sh = el("sdrPickSheet"); if (sh) sh.classList.add("hide"); }
  function buildPickSheet() {
    var row = document.querySelector("#sdrView .sdr-top"), sel = el("sdrPick");
    if (!row || !sel || el("sdrPickBtn")) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "sdrPickBtn";
    btn.innerHTML = "<span></span><i>\u25be</i>";
    btn.onclick = function (ev) { ev.stopPropagation(); pickSheetOpen(); };
    row.insertBefore(btn, sel);
    sel.classList.add("sdr-pick-native");                        /* hidden, still owns the state */
    var sheet = document.createElement("div");
    sheet.id = "sdrPickSheet";
    sheet.className = "sdr-picksheet hide";
    sheet.innerHTML = '<div class="sdr-pickhead"><input id="sdrPickSearch" type="search" ' +
      'placeholder="search receivers" autocomplete="off"><button type="button" id="sdrPickClose">\u2715</button></div>' +
      '<div id="sdrPickList"></div>';
    document.body.appendChild(sheet);
    el("sdrPickClose").onclick = pickSheetClose;
    el("sdrPickSearch").oninput = function () { pickSheetRender(this.value); };
    syncPickBtn();
  }

  /* A draw that throws used to vanish into an empty catch and the only symptom was an empty
     spectrum with no explanation. Show the fault instead of hiding it. */
  function paintDrawError() {
    var e = window.__drawErr || window.__drawErr2;
    var box = el("sdrErrChip");
    if (!e) { if (box) box.style.display = "none"; return; }
    if (!box) {
      box = document.createElement("div");
      box.id = "sdrErrChip";
      box.setAttribute("style", "position:absolute;right:6px;top:6px;z-index:9;background:#3a1216;color:#ff9aa2;" +
        "border:1px solid #7a2630;border-radius:6px;padding:2px 6px;font:10px/1.3 ui-monospace,monospace;" +
        "max-width:72%;pointer-events:none;display:none");
      (el("sdrView") || document.body).appendChild(box);
    }
    var t = String(e);
    var m = t.match(/(ReferenceError|TypeError|RangeError|SyntaxError)[^\n]*/);
    var line = m ? m[0] : t.slice(0, 60);
    if (box.textContent !== line) box.textContent = "\u26a0 " + line.slice(0, 74);
    box.style.display = "block";
  }

  /* Squelch mark on the S-meter. The slider is in the same server-side dB the meter reports, so
     converting through the S-meter offset puts the mark exactly where the gate opens on the S scale.
     Deliberately simple - no element caching, which is what broke the LED bargraph in 2.1205. */
  function drawSqlMark() {
    var tr = document.querySelector("#sdrView .sdr-track");
    if (!tr) return;
    var q = el("sdrSquelch");
    var mark = el("sdrSqlMark");
    if (!q || +q.value <= (+q.min + 1)) { if (mark) mark.style.display = "none"; return; }
    var dbm = (+q.value) + (S.smeterOffset || 0);
    var pct = ((dbm + 127) / 114) * 100;
    if (!isFinite(pct) || pct < 1 || pct > 99) { if (mark) mark.style.display = "none"; return; }
    if (!mark) {
      mark = document.createElement("b");
      mark.id = "sdrSqlMark";
      mark.setAttribute("style", "position:absolute;top:0;bottom:0;width:2px;background:#ffcc55;" +
        "box-shadow:0 0 4px rgba(255,204,85,.75);z-index:5;pointer-events:none");
      tr.appendChild(mark);
    }
    mark.style.display = "block";
    mark.style.left = Math.round((pct / 100) * (tr.clientWidth || 0) - 1) + "px";
    dbg.sqlMark = { pct: Math.round(pct), dbm: Math.round(dbm), db: +q.value };
  }
  function pickerTick() { try { fixMenuSheet(); } catch (e) {}
    try { drawSqlMark(); } catch (e) {}
    try { paintDrawError(); } catch (e) {}
    try { buildPickSheet(); buildScanPanel(); syncLiveSliders(); syncPickBtn();   buildScanSettings(); scanModeLabel();
    buildGrpSheet(); buildGrpSettings(); scanGrpLabel();
    var lb = el("sdrFavList");
    if (lb && !lb.classList.contains("hide")) {
      var sig = lb.offsetWidth + ":" + (el("sdrFavBody") ? el("sdrFavBody").querySelectorAll(".fav-row").length : 0);
      if (sig !== window.__favSig) { window.__favSig = sig; fitFavList(); }
    }
  } catch (e) {} }

  /* The list must NOT grow with the number of favourites: it is a fixed box about five rows tall
     and everything beyond that lives behind a scrollbar you can drag with a mouse. */
  var FAV_VISIBLE_ROWS = 5;
  function fitFavList() {
    var list = el("sdrFavList"), body = el("sdrFavBody");
    if (!list || !body || list.classList.contains("hide")) return;
    var rows = body.querySelectorAll(".fav-row");
    var head = list.querySelector(".fav-head");
    var hh = head ? head.offsetHeight : 0;
    var rh = rows.length ? (rows[0].offsetHeight || 46) : 44;
    var shown = Math.min(rows.length || 1, FAV_VISIBLE_ROWS);
    /* size the SCROLL AREA to exactly N rows: the box then wraps it (header included) and never
       grows with the list, whatever the header does or how many favourites exist */
    body.style.setProperty("height", (shown * rh + 22) + "px", "important");  /* +22 = bottom padding, so a short list does not fake an overflow */
    body.style.setProperty("flex", "0 0 auto", "important");
    list.style.setProperty("max-height", "none", "important");
    list.style.height = "auto";
    try { buildFavBar(); favBarApply(); } catch (e) {}
    dbg.favBox = { rows: rows.length, rowH: rh, headH: hh, boxH: Math.round(list.offsetHeight),
                   shownRows: shown, scrollable: body.scrollHeight > body.clientHeight + 2 };
  }

  /* A finger/mouse-draggable scrollbar. Android WebView ignores ::-webkit-scrollbar, so the only
     way to give a real bar you can grab is to draw one and drive scrollTop from it. */
  function buildFavBar() {
    var list = el("sdrFavList"), body = el("sdrFavBody");
    if (!list || !body) return;
    var bar = el("sdrFavBar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "sdrFavBar";
      bar.innerHTML = '<div id="sdrFavThumb"></div>';
      list.appendChild(bar);
      body.addEventListener("scroll", function () { favBarApply(); }, { passive: true });
    }
    var thumb = el("sdrFavThumb");
    var dragging = false, startY = 0, startTop = 0;
    function scrollRange() { return Math.max(0, body.scrollHeight - body.clientHeight); }
    function place() {
      bar.style.top = body.offsetTop + "px";
      bar.style.height = body.clientHeight + "px";
    }
    thumb.onpointerdown = function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      dragging = true; startY = ev.clientY;
      startTop = parseFloat(thumb.style.top) || 0;
      thumb.classList.add("drag");
      try { thumb.setPointerCapture(ev.pointerId); } catch (e) {}
    };
    thumb.onpointermove = function (ev) {
      if (!dragging) return;
      var track = bar.clientHeight, th = thumb.offsetHeight;
      var maxTop = Math.max(1, track - th), range = scrollRange();
      var top = Math.max(0, Math.min(maxTop, startTop + (ev.clientY - startY)));
      thumb.style.top = top + "px";
      body.scrollTop = (top / maxTop) * range;
    };
    function endDrag() { dragging = false; thumb.classList.remove("drag"); }
    thumb.onpointerup = endDrag; thumb.onpointercancel = endDrag; window.__favBarEnd = endDrag;
    bar.onpointerdown = function (ev) {           /* tapping the track jumps to that spot */
      if (ev.target === thumb) return;
      var r = bar.getBoundingClientRect(), th = thumb.offsetHeight;
      var top = Math.max(0, Math.min(bar.clientHeight - th, ev.clientY - r.top - th / 2));
      thumb.style.top = top + "px";
      body.scrollTop = (top / Math.max(1, bar.clientHeight - th)) * scrollRange();
    };
  }
  function favBarApply() {
    var list = el("sdrFavList"), body = el("sdrFavBody"), bar = el("sdrFavBar"), thumb = el("sdrFavThumb");
    if (!list || !body || !bar || !thumb || list.classList.contains("hide")) return;
    var range = body.scrollHeight - body.clientHeight;
    if (range <= 2) { bar.style.display = "none"; return; }
    bar.style.display = "block";
    bar.style.top = body.offsetTop + "px";
    bar.style.height = body.clientHeight + "px";
    var track = bar.clientHeight || 1;
    var th = Math.max(36, Math.round(body.clientHeight / body.scrollHeight * track));
    thumb.style.height = th + "px";
    var maxTop = Math.max(1, track - th);
    thumb.style.top = Math.round(body.scrollTop / range * maxTop) + "px";
    dbg.favBar = { range: range, track: track, thumb: th, top: Math.round(body.scrollTop / range * maxTop) };
  }

  /* ================= favourite names + groups/banks =================
     Two gaps the owner hit: a favourite always showed the frequency as its name, and there was no
     way to sort favourites into banks ("Police", "Ambulance", ...) so the scanner could work one
     bank at a time. Groups live in sdr_scan_groups; each favourite carries a grp name; renaming a
     group rewrites every favourite that referenced the old name. */
  var GRP_KEY = "sdr_scan_groups", GRP_SEL = "sdr_scan_group";
  var DEFAULT_GROUPS = ["Group 1", "Group 2", "Group 3", "Group 4"];
  function groupsList() {
    try {
      var a = JSON.parse(localStorage.getItem(GRP_KEY) || "[]");
      if (Array.isArray(a) && a.length) return a.map(function (x) { return String(x); });
    } catch (e) {}
    return DEFAULT_GROUPS.slice();
  }
  function groupsStore(a) { try { localStorage.setItem(GRP_KEY, JSON.stringify(a)); } catch (e) {} }
  function favGroupName(f) {
    var g = String((f && f.grp) || "").trim();
    var l = groupsList();
    return g && l.indexOf(g) >= 0 ? g : l[0];
  }
  function setFavGroup(hz, mode, name) {
    var hit = favFind(hz, mode);
    if (!hit) return;
    var l = favList();
    l[hit.i].grp = name;
    favStore(l);
    favRender();
  }
  function renameFav(hz, mode, name) {
    var hit = favFind(hz, mode);
    if (!hit) return;
    var l = favList();
    l[hit.i].name = String(name || "").slice(0, 40) || fmtShort(l[hit.i].hz);
    favStore(l);
    favRender();
  }
  function scanGroup() { try { return localStorage.getItem(GRP_SEL) || "ALL"; } catch (e) { return "ALL"; } }
  function setScanGroup(n) {
    try { localStorage.setItem(GRP_SEL, String(n || "ALL")); } catch (e) {}
    scanGrpLabel();
    var was = SCAN.on; if (was) { scanStop(); scanStart(); } else scanStop();
  }
  function scanGrpLabel() {
    var b = el("sdrScanGrp");
    if (b) b.textContent = scanGroup() === "ALL" ? "ALL banks" : scanGroup();
  }
  function grpCount(n) {
    return favList().filter(function (f) { return f.scan !== false && favGroupName(f) === n; }).length;
  }
  function groupsRenamed(oldName, newName) {
    if (!oldName || !newName || oldName === newName) return;
    var l = favList(), touched = false;
    l.forEach(function (f) { if (String(f.grp || "") === oldName) { f.grp = newName; touched = true; } });
    if (touched) favStore(l);
    if (scanGroup() === oldName) { try { localStorage.setItem(GRP_SEL, newName); } catch (e) {} }
    scanGrpLabel();
  }
  /* --- the picker: assign a favourite to a bank, or choose the bank to scan --- */
  var GRP_MODE = { kind: "assign", hz: 0, mode: "" };
  function grpSheetOpen(kind, hz, mode) {
    GRP_MODE = { kind: kind, hz: hz || 0, mode: mode || "" };
    var sh = el("sdrGrpSheet");
    if (!sh) return;
    sh.classList.remove("hide");
    grpSheetRender();
  }
  function grpSheetClose() { var sh = el("sdrGrpSheet"); if (sh) sh.classList.add("hide"); }
  function grpSheetRender() {
    var list = el("sdrGrpList");
    if (!list) return;
    var l = groupsList(), cur = GRP_MODE.kind === "scan" ? scanGroup() : "";
    var html = "";
    if (GRP_MODE.kind === "scan") {      /* "ALL" is a scan choice, not a bank to file a station in */
      html += '<div class="grp-row' + (cur === "ALL" ? " cur" : "") + '" data-g="ALL">' +
              '<span>ALL banks</span><small>' + favList().filter(function (f) { return f.scan !== false; }).length +
              ' stations</small></div>';
    }
    l.forEach(function (g) {
      var isCur = (GRP_MODE.kind === "scan") ? (cur === g) : false;
      html += '<div class="grp-row' + (isCur ? " cur" : "") + '" data-g="' + g.replace(/"/g, "&quot;") + '">' +
              '<span>' + g.replace(/</g, "&lt;") + '</span><small>' + grpCount(g) + ' scanning</small></div>';
    });
    if (GRP_MODE.kind === "assign") {
      html += '<div class="grp-row" data-g="__new"><span>\u002b New bank\u2026</span><small></small></div>';
    }
    list.innerHTML = html;
    list.querySelectorAll(".grp-row").forEach(function (r) {
      r.onclick = function () {
        var g = r.dataset.g;
        if (g === "__new") {
          var n = window.prompt("New bank name", "Bank " + (groupsList().length + 1));
          if (!n) return;
          var a = groupsList();
          if (a.indexOf(n) < 0 && a.length < 8) a.push(String(n).slice(0, 24));
          groupsStore(a);
          if (GRP_MODE.kind === "assign") setFavGroup(GRP_MODE.hz, GRP_MODE.mode, String(n).slice(0, 24));
          grpSheetRender();
          return;
        }
        if (GRP_MODE.kind === "scan") { setScanGroup(g); grpSheetClose(); }
        else { setFavGroup(GRP_MODE.hz, GRP_MODE.mode, g); grpSheetClose(); }
      };
    });
  }
  function buildGrpSheet() {
    if (el("sdrGrpSheet")) return;
    var sh = document.createElement("div");
    sh.id = "sdrGrpSheet";
    sh.className = "sdr-picksheet hide";
    sh.innerHTML = '<div class="sdr-pickhead"><b id="sdrGrpTitle">Bank</b>' +
                   '<button type="button" id="sdrGrpClose">\u2715</button></div><div id="sdrGrpList"></div>';
    document.body.appendChild(sh);
    el("sdrGrpClose").onclick = grpSheetClose;
  }
  /* --- bank names, editable, in the hamburger menu --- */
  function buildGrpSettings() {
    var sheet = el("sdrSheet");
    if (!sheet || el("sdrGrpNames")) return;
    var box = document.createElement("div");
    box.id = "sdrGrpNames";
    box.innerHTML = '<div class="sdr-row"><label>Banks</label><small id="sdrGrpHint">tap a name to rename</small></div><div id="sdrGrpInputs"></div>';
    sheet.appendChild(box);
    grpInputsRender();
  }
  function grpInputsRender() {
    var host = el("sdrGrpInputs");
    if (!host) return;
    var l = groupsList();
    host.innerHTML = l.map(function (g, i) {
      return '<div class="sdr-row"><input type="text" data-i="' + i + '" value="' + g.replace(/"/g, "&quot;") + '">' +
             '<button type="button" class="mini grp-del" data-i="' + i + '">\u2715</button></div>';
    }).join("") + '<div class="sdr-row"><label></label><button type="button" class="mini" id="sdrGrpAdd">\u002b Add bank</button></div>';
    host.querySelectorAll("input[data-i]").forEach(function (inp) {
      inp.onchange = function () {
        var i = +inp.dataset.i, l2 = groupsList(), old = l2[i];
        var n = String(inp.value || "").trim().slice(0, 24);
        if (!n) { inp.value = old; return; }
        if (l2.indexOf(n) >= 0 && l2.indexOf(n) !== i) { inp.value = old; return; }
        l2[i] = n;
        groupsStore(l2);
        groupsRenamed(old, n);
        favRender();
        grpInputsRender();
      };
    });
    host.querySelectorAll(".grp-del").forEach(function (b) {
      b.onclick = function () {
        var i = +b.dataset.i, l2 = groupsList();
        if (l2.length <= 1) return;
        var old = l2[i];
        l2.splice(i, 1);
        groupsStore(l2);
        var l3 = favList();
        l3.forEach(function (f) { if (String(f.grp || "") === old) f.grp = l2[0]; });
        favStore(l3);
        if (scanGroup() === old) { try { localStorage.setItem(GRP_SEL, l2[0]); } catch (e) {} }
        grpInputsRender(); favRender(); scanGrpLabel();
      };
    });
    var add = el("sdrGrpAdd");
    if (add) add.onclick = function () {
      var l2 = groupsList();
      if (l2.length >= 8) return;
      l2.push("Group " + (l2.length + 1));
      groupsStore(l2);
      grpInputsRender();
    };
  }

  /* ================= squelch line on the spectrum =================
     Other SDRs draw the squelch threshold across the spectrum so you can see where the gate sits
     against the noise. The squelch slider is in the same dB units as the spectrum window
     (S.wfMin..S.wfMax), so the line is just that value mapped to a y position. Wrapped around the
     existing draw so it lands on top of the trace every frame. */
  function drawSqlLine() {
    var sp = el("sdrSpectrum");
    if (!sp || !S.sctx) return;
    var g = S.sctx, W = sp.width, H = sp.height;
    var sql = squelchDb();
    var q = el("sdrSquelch");
    var lo = q ? +q.min : -150;
    var off = (q && +q.value <= lo + 1);
    if (off || !isFinite(sql)) { dbg.sqlLine = { off: true }; return; }
    var span = (S.wfMax - S.wfMin) || 1;
    var v = (sql - S.wfMin) / span;
    if (v < 0) v = 0; if (v > 1) v = 1;
    var y = H - v * (H - 2);
    g.save();
    g.setLineDash([5, 4]);
    g.lineWidth = 1.6;
    g.strokeStyle = "rgba(255,204,85,.9)";
    g.beginPath();
    g.moveTo(0, Math.round(y) + 0.5);
    g.lineTo(W, Math.round(y) + 0.5);
    g.stroke();
    g.setLineDash([]);
    var lbl = "SQL " + Math.round(sql) + " dB";
    g.font = "700 10px ui-monospace, Consolas, monospace";
    var tw = g.measureText(lbl).width;
    var bx = Math.max(2, W - tw - 8);
    g.fillStyle = "rgba(8,12,18,.78)";
    g.fillRect(bx - 3, Math.round(y) - 9, tw + 6, 11);
    g.fillStyle = "#ffcc55";
    g.fillText(lbl, bx, Math.round(y) - 1);
    g.restore();
    dbg.sqlLine = { sql: sql, y: Math.round(y), wfMin: S.wfMin, wfMax: S.wfMax, off: false };
  }
  function patchSpectrumForSql() {
    if (window.__sqlPatched || typeof drawSpectrum !== "function") return;
    var orig = drawSpectrum;
    drawSpectrum = function (f) {
      orig(f);
      try { drawSqlLine(); } catch (e) {}
    };
    window.__sqlPatched = true;
  }

  /* ================= squelch + volume on the front page =================
     Both lived inside the hamburger sheet, which covers the waterfall while it is open - useless for
     something you adjust WHILE listening. They are mirrored here under the scanner row and bound to
     the same elements, so either control moves both and the squelch line follows instantly. */
  /* ---- squelch + volume: one per line, each slider spanning the full width ---- */
  function sdrLiveCss() {
    var s = document.getElementById("sdrLiveCss");
    if (!s) {
      s = document.createElement("style");
      s.id = "sdrLiveCss";
      (document.head || document.documentElement).appendChild(s);
    }
    s.textContent =
      /* whichever script moves a control row out of the menu onto the front page, that row
         becomes a direct child of #sdrView - so these rules keep it tidy: one control per
         line, the slider spanning the screen. */
      "#sdrView > .sdr-row{display:flex!important;align-items:center!important;gap:8px!important;" +
        "width:100%!important;flex:0 0 auto!important;min-height:24px!important;margin:2px 0!important}" +
      "#sdrView > .sdr-row label{flex:0 0 auto!important;min-width:64px!important;font-size:12px!important}" +
      "#sdrView > .sdr-row input[type=range]{flex:1 1 auto!important;width:auto!important;min-width:0!important;" +
        "max-width:none!important;display:block!important}" +
      "#sdrView > .sdr-row select{flex:1 1 auto!important;min-width:0!important}";
    (document.head || document.documentElement).appendChild(s);
  }
  window.sdrLiveCss = sdrLiveCss;
  sdrLiveCss();

  /* ---- the squelch + volume pair lives on the PAGE, not buried in the sheet ----
     Built at load so it is there before you connect, and the duplicate rows inside the
     hamburger sheet are hidden (they still hold the values the receiver is sent). */
  /* keep the squelch + volume pair immediately below the scanner row on the front page */
  function moveMeterUnderModes() {
    var meter = document.querySelector(".sdr-meter"), modes = el("sdrModes");
    if (!meter || !modes || !modes.parentNode) return;
    if (meter.previousElementSibling !== modes) modes.parentNode.insertBefore(meter, modes.nextSibling);
    var scan = el("sdrScan");
    if (scan && scan.parentNode === meter.parentNode && scan.previousElementSibling !== meter) meter.parentNode.insertBefore(scan, meter.nextSibling);
  }
  function snapUnderScan() {
    var scan = el("sdrScan"), live = el("sdrLive");
    if (!scan || !live || !scan.parentNode) return;
    /* the waterfall block (floor/top sliders) sits between the scan bar and the
       squelch row, so anchor squelch beneath the waterfall block when present */
    var wfRow = el("sdrWfRow");
    var ref = el("sdrVolRow") || el("sdrSqRow") || ((wfRow && wfRow.parentNode === scan.parentNode) ? wfRow : scan);
    if (live.previousElementSibling === ref) return;
    ref.parentNode.insertBefore(live, ref.nextSibling);
  }
  window.snapUnderScan = snapUnderScan;
  /* Bring the real Squelch row out of the hamburger menu onto the front page, directly under
     the scanner row. The volume is placed below it by the script appended at the end of this file.
     The rows are the SAME nodes the receiver is driven from, so nothing else changes. */
  /* the .sdr-row an element sits in, wherever that row currently lives */
  function sdrRowOf(node) {
    var n = node, g = 0;
    while (n && n !== document.body && g++ < 6) {
      if (n.classList && n.classList.contains("sdr-row")) return n;
      n = n.parentNode;
    }
    return null;
  }
  function sdrLiveAlways() {
    try { sdrLiveCss(); } catch (e) {}
    var host = el("sdrView");
    if (!host) return;
    var sqRow = sdrRowOf(el("sdrSquelch"));
    var volRow = sdrRowOf(el("sdrVol"));
    if (!sqRow && !volRow) return;
    if (sqRow) { sqRow.id = sqRow.id || "sdrSqRow"; sqRow.style.display = ""; }
    if (volRow) { volRow.id = volRow.id || "sdrVolRow"; volRow.style.display = ""; }
    /* Anchor under the scanner row when it sits mid-page (scan bar moved up under the
       S meter), otherwise the very bottom of the page. squelch first, volume under it. */
    var anchor = el("sdrScan");
    var wfRow = el("sdrWfRow");
    if (anchor && anchor.parentNode === host) {
      /* sequence: scan bar -> waterfall block -> squelch -> volume */
      if (wfRow && wfRow.parentNode !== host) { host.insertBefore(wfRow, anchor.nextSibling); }
      if (wfRow && wfRow !== anchor.nextElementSibling) { host.insertBefore(wfRow, anchor.nextSibling); }
      var refEl = wfRow && wfRow.parentNode === host ? wfRow : anchor;
      if (sqRow && sqRow.previousElementSibling !== refEl) { host.insertBefore(sqRow, refEl.nextSibling); }
      if (volRow && volRow.parentNode !== host) { host.appendChild(volRow); }
      if (volRow && volRow !== host.lastElementChild) {
        host.appendChild(volRow);
        host.insertBefore(refEl, anchor.nextSibling);
        if (sqRow && sqRow.previousElementSibling !== refEl) host.insertBefore(sqRow, refEl.nextSibling);
      }
      if (sqRow && sqRow.parentNode !== host) host.insertBefore(sqRow, refEl.nextSibling);
      if (volRow && sqRow && volRow !== sqRow.nextElementSibling) host.insertBefore(volRow, sqRow.nextSibling);
      return;
    }
    /* both live at the very BOTTOM of the page, below the scanner block:
       squelch first, volume straight under it */
    var last = host.lastElementChild;
    if (sqRow && (sqRow.parentNode !== host || sqRow.nextElementSibling !== volRow)) {
      host.appendChild(sqRow);
      if (volRow) host.appendChild(volRow);
    } else if (volRow && volRow.parentNode !== host) {
      host.appendChild(volRow);
    }
    /* make sure the pair really is the tail of the page */
    if (volRow && volRow !== host.lastElementChild) { host.appendChild(sqRow); host.appendChild(volRow); }
    else if (sqRow && sqRow.nextElementSibling !== volRow) { host.appendChild(volRow); }
  }
  window.sdrLiveAlways = sdrLiveAlways;

  sdrLiveAlways();
  window.addEventListener("load", sdrLiveAlways);
  setTimeout(sdrLiveAlways, 500);
  setTimeout(sdrLiveAlways, 2000);
  function buildLiveSliders() {
    var host = el("sdrScan") ? el("sdrScan").parentNode : el("sdrView");
    if (!host || el("sdrLive")) return;
    var box = document.createElement("div");
    box.id = "sdrLive";
    box.className = "sdr-live";
    try { sdrLiveCss(); } catch (e) {}
    box.innerHTML =
      '<div class="lv"><label for="sdrSqlLite">Squelch</label>' +
      '<input id="sdrSqlLite" type="range" step="1"><b id="sdrSqlLiteVal">-150</b></div>' +
      '<div class="lv"><label for="sdrVolLite">Volume</label>' +
      '<input id="sdrVolLite" type="range" step="1"><b id="sdrVolLiteVal">80</b></div>';
    var anchor = el("sdrScan");
    if (anchor && anchor.nextSibling) host.insertBefore(box, anchor.nextSibling);
    else host.appendChild(box);
    var sq = el("sdrSquelch"), vol = el("sdrVol");
    try { recAttach(); } catch (e) {}
    var s1 = el("sdrSqlLite"), v1 = el("sdrVolLite");
    if (sq && s1) { s1.min = sq.min; s1.max = sq.max; }
    if (vol && v1) { v1.min = vol.min; v1.max = vol.max; }
    if (s1) s1.oninput = function () {
      var t = el("sdrSquelch");
      if (t) { t.value = s1.value; try { t.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {} }
      var lb = el("sdrSqlLiteVal"); if (lb) lb.textContent = String(Math.round(+s1.value));
      try { drawSqlLine(); } catch (e) {}
    };
    if (v1) v1.oninput = function () {
      var t = el("sdrVol");
      if (t) { t.value = v1.value; try { t.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {} }
      var lb = el("sdrVolLiteVal"); if (lb) lb.textContent = String(Math.round(+v1.value));
    };
    syncLiveSliders();
  }
  function syncLiveSliders() {
    var sq = el("sdrSquelch"), vol = el("sdrVol");
    var s1 = el("sdrSqlLite"), v1 = el("sdrVolLite");
    var s1v = el("sdrSqlLiteVal"), v1v = el("sdrVolLiteVal");
    if (sq && s1 && s1.value !== sq.value) s1.value = sq.value;
    if (vol && v1 && v1.value !== vol.value) v1.value = vol.value;
    if (s1v && s1) s1v.textContent = String(Math.round(+s1.value));
    if (v1v && v1) v1v.textContent = String(Math.round(+v1.value));
    dbg.live = { squelch: sq ? +sq.value : null, volume: vol ? +vol.value : null };
  }
  window.sdrPage = {
    /* ---- external tuning API -------------------------------------------------
       Lets another page (the ATC/airband list) put THIS receiver on a frequency
       and mode in one call, so tapping a tower frequency listens on your own
       receiver instead of sending you to somebody else's website. */
    tune: function (hz, mode) {
      try {
        if (mode) setMode(String(mode), true);
        /* jump to the profile whose band contains this frequency first (the
           Airband profiles cover 118-137 MHz), otherwise the receiver stays on
           whatever band it was on and the spectrum never reaches airband */
        try { profileFor(Math.round(hz)); } catch (e) {}
        setFreq(Math.round(hz), true);
        return true;
      } catch (e) { return false; }
    },
    radioName: function () { try { return (S.radios[S.pick] || {}).name || ""; } catch (e) { return ""; } },
    freq: function () { try { return S.freq || 0; } catch (e) { return 0; } },
    mode: function () { try { return S.mode || ""; } catch (e) { return ""; } },
    isLive: function () { try { return !!S.ws && S.ws.readyState === 1; } catch (e) { return false; } },
    testing: { picked: function () { return S.radios[S.pick] || null; },
               queueFft: function (arr) { queueFft(arr); },
               resetMeters: function () { dbg.zc = 0; dbg.zcN = 0; dbg.pcmPow = 0; dbg.pcmN = 0;
                                            dbg.pushed = 0; dbg.pushedSamples = 0; },
               rateAcceptable: rateAcceptable, rdsUpdate: rdsUpdate, setModeSel: setModeSel, ledSet: setLeds, scanForce: function (v) { SCAN.forcePct = v; },
               scanForceDb: function (v) { SCAN.forceDb = v; }, sqlLine: drawSqlLine, sqlMark: drawSqlMark, squelchDb: squelchDb, syncLiveSliders: syncLiveSliders, groupsList: groupsList, setScanGroup: setScanGroup, scanGroup: scanGroup,
               renameFav: renameFav, setFavGroup: setFavGroup, favGroupName: favGroupName, busyNow: busyNow, scanMode: function (m) { if (m) { SCAN.mode = m; scanModeSave(); } return SCAN.mode; }, scanFavs: scanFavs, scanSignal: scanSignalPct,
               favAdd: favAdd, favRemove: favRemove, favList: favList, favRender: favRender,
               favHitTest: favHitTest, favSaveRow: favSaveRow, drawFavs: drawFavs,
               dvMeta: dvMeta, dvLabel: dvLabel,
               aviation: aviationMsg, airState: function () { return { planes: Object.keys(AIRX.list).length, log: AIRX.log.length }; } },
    /* speech / transcribe feed: exposed so the path can be exercised without
       guessing (and so a stuck feed can be kicked by hand) */
    speech: { active: function () { return spActive(); },
              base: function () { return spBase(); },
              tick: function () { try { spTick(); } catch (e) { return String(e); } },
              start: function () { spStart(); }, stop: function () { spStop(); },
              apply: function (t) { spApply(t); },
              reset: function () { _spSeq = -1; },
              seq: function () { return _spSeq; },
              mode: function () { try { return S.mode; } catch (e) { return null; } },
              log: function () { var b = el("sdrDecLog"); return b ? b.textContent : ""; },
              stats: function () { return JSON.parse(JSON.stringify(_spStats)); },
              kick: function () { spKick(); } },
    rec: { start: function () { recStart(); }, stop: function () { recStop(); },
           play: function () { recPlay(); }, save: function () { recSave(); },
           secs: function () { return recSecs(); }, samples: function () { return REC.n; },
           rate: function () { return REC.rate; }, on: function () { return REC.on; },
           wavBytes: function () { return recWavBlob().size; } },
    /* entry point for other pages (the shortwave list): tune the receiver to a
       frequency and optionally switch mode */
    /* what the receiver is showing right now (Hz) - the shortwave page uses it
       to pre-fill the "add my own station" form */
    currentHz: function () { try { return Math.round(S.freq) || 0; } catch (e) { return 0; } },
    tuneTo: function (hz, mode) {
      try { if (mode) setMode(mode, true); } catch (e) {}
      setFreq(hz, true);
    },
    onShow: function () { startAutoFit();
      try { spKick(); } catch (e) {}
      wire();
      try { fitSdr(); } catch (e) {}
      buildPick();
      layoutCanvases();
      wireTune();
      drawFreq(); drawScale(); drawSmeter();
      try { if (S._sdrSpecApply) S._sdrSpecApply(); } catch (e) {}
    },
    layout: function () { layoutCanvases(); fitSdr(); },
    fit: function () { fitSdr(); },
    debug: function () {
      return { freq: S.freq, center: S.center, zoom: S.zoom, wfMin: S.wfMin, wfMax: S.wfMax,
               wfUser: S.wfUser, rateOf: S.rateOf, meas2: dbg.meas2, meas4: dbg.meas4,
               stereo: dbg.stereo || false, stereoSamples: dbg.stereoSamples || 0, rds: S.rds || null,
               audioState: S.audioCtx ? S.audioCtx.state : "none", blockedFrames: dbg.blocked || 0,
               fitWhy: dbg.fitWhy || null, fit: dbg.fit || null,
               fftDrawn: dbg.fftDrawn || 0, fftDropped: dbg.fftDropped || 0,
               visSpan: visSpan(),
      bw: S.bw,
      shiftPx: dbg.shiftPx === undefined ? null : dbg.shiftPx, bandWhy: dbg.bandWhy || null,
               band: dbg.band || null, bandSet: dbg.bandSet || null, bw: S.bw, rateOf: S.rateOf,
               sscale: dbg.sscale || null, sscaleAlign: dbg.sscaleAlign || null,
               rulerTicks: dbg.rulerTicks || null, specRuler: dbg.specRuler || null,
               bandPicker: dbg.bandPicker || null, bandPick: dbg.bandPick || null,
               topClearance: dbg.topClearance || null,
               visCentreDbg: S.visCenter, userQuiet: !(S.bwDrag || tuneDrag.on) && (Date.now() - (S.userTuneAt || 0) > 700),
               visCenter: S.visCenter, shownCentre: visCenterHz(), rcvCentre: S.center,
               fftMs: dbg.fftMs || 0, fftMsMax: dbg.fftMsMax || 0, smeterDb: S.smeterDb,
               zcr: dbg.zcN ? Math.round(dbg.zc / dbg.zcN * 12000) : 0,
               rmsPcm: dbg.pcmN ? Math.round(Math.sqrt(dbg.pcmPow / dbg.pcmN) * 32768) : 0,
               rateRejected: (dbg.rejected2 || 0) + (dbg.rejected4 || 0),
               proto: S.proto, kiwiFrames: S.kiwi ? S.kiwi.frames : 0, kiwiWf: S.kiwi ? S.kiwi.wfLines : 0,
               kiwiCompressed: S.kiwi ? !!S.kiwi.comp : null, kiwiFlags: S.kiwi ? S.kiwi.flags : null,
               kiwiPeak: S.kiwi && S.kiwi.peak ? S.kiwi.peak : 0,
               kiwiRms: S.kiwi && S.kiwi.cnt ? Math.round(Math.sqrt(S.kiwi.pow / S.kiwi.cnt)) : 0,
               kiwiSps: S.kiwi && S.kiwi.t0 ? Math.round((S.kiwi.samples || 0) / ((performance.now() - S.kiwi.t0) / 1000)) : 0,
               kiwiReady: S.kiwi ? S.kiwi.ready : false, kiwiStage: S.gotData ? "streaming" : "handshake",
               favs: favList().map(function (f) { return f.name + "@" + f.hz + "/" + f.mode; }),
               favMarkers: favList().filter(function (f) { return favX(f.hz, 1) !== null; }).length,
               pickRate: dbg.pickRate, rateFixes: [dbg.rateFix2, dbg.rateFix4],
               pushed: dbg.pushed || 0, pushedSamples: dbg.pushedSamples || 0,
               lastType: dbg.lastType, ruler: S.rulerLabels || [],
               lut: WF_LUT ? WF_LUT[255] : null, connected: S.connected, mode: S.mode,
               cw: S.cwAuto ? (function () { try { return CW_DEC.status(); } catch (e) { return { tone: 650, wpm: 18 }; } })() : null };
    }
  };

  /* build early when the receiver list is already there */
  var tries = 0;
  var t = setInterval(function () {
    tries++;
    var ok = false;
    try { ok = (typeof sdrItems !== "undefined" && Array.isArray(sdrItems) && sdrItems.length > 0); } catch (e) {}
    if (ok || tries > 80) { clearInterval(t); wire(); }
  }, 250);
  setTimeout(updateStatus, 0);
})();
  /* wire up the in-frame mode buttons inside the frequency frame */
  (function () {
    document.addEventListener("click", function (e) {
      var b = e.target && e.target.closest && e.target.closest(".sdr-modebtn");
      if (!b) return;
      var m = (b.getAttribute("data-mode") || "").toLowerCase();
      /* light up the selected button immediately */
      document.querySelectorAll(".sdr-modebtn").forEach(function (btn) {
        btn.classList.toggle("on", (btn.getAttribute("data-mode") || "").toLowerCase() === m);
      });
      if (m && typeof window.setMode === "function") window.setMode(m, true);
    });
  })();

/* ---- POWER SWITCH PLACEMENT (added verbatim at the owner's request) ---- */

/* =====================================================================
   POWER SWITCH PLACEMENT
   Puts #sdrConnBtn on the top line, beside the clock, on the same row as
   the receiver list. Appended after the main script so nothing inside it
   is edited. Safe to run several times; if the header is built late it
   retries itself.
   ===================================================================== */
(function () {
  "use strict";

  function looksLikeClock(node) {
    if (!node || node.nodeType !== 1) return false;
    var tag = (node.id || "") + " " +
              (typeof node.className === "string" ? node.className : "");
    if (/clock|time/i.test(tag)) return true;
    var t = (node.textContent || "").replace(/\s+/g, " ").trim();
    return /^\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?m\.?)?$/i.test(t);
  }

  function findClock(row, skip, depth) {
    if (!row || !row.children || (depth || 0) > 3) return null;
    for (var i = 0; i < row.children.length; i++) {
      var c = row.children[i];
      if (c === skip) continue;
      if (looksLikeClock(c)) return c;
      var inner = findClock(c, skip, (depth || 0) + 1);
      if (inner) return inner;
    }
    return null;
  }

  function movePower() {
    var btn = document.getElementById("sdrConnBtn");
    var pick = document.getElementById("sdrPick");
    if (!btn || !pick || !pick.parentNode) return false;

    /* walk up from the receiver list until we find the row holding the clock */
    var row = pick.parentNode, clock = null, guard = 0;
    while (row && row !== document.body && guard++ < 6) {
      clock = findClock(row, pick) || findClock(row, btn);
      if (clock) break;
      row = row.parentNode;
    }
    /* no clock found: the list's own row is still the right line */
    if (!row || row === document.body || typeof row.insertBefore !== "function") {
      row = pick.parentNode;
      clock = null;
    }
    if (!row) return false;
    if (btn.parentNode === row) return true;      /* already moved */

    /* neutralise whatever the old toolbar positioning was */
    btn.style.position = "static";
    btn.style.float = "none";
    btn.style.margin = "0 8px 0 0";
    btn.style.verticalAlign = "middle";
    btn.style.whiteSpace = "nowrap";
    btn.style.flex = "0 0 auto";

    if (clock && clock.parentNode === row) row.insertBefore(btn, clock.nextSibling);
    else row.insertBefore(btn, pick);

    return true;
  }

  function go() { if (!movePower()) setTimeout(movePower, 250); }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", go);
  } else {
    go();
  }
  window.addEventListener("load", movePower);
  setTimeout(movePower, 400);
  setTimeout(movePower, 1500);
})();
/* ---- VOLUME PLACEMENT (added verbatim at the owner's request) ---- */

/* =====================================================================
   VOLUME PLACEMENT — put the volume slider directly below the squelch
   control on the front page (the S-meter / Scanner / Favs area).
   Self-contained: appended after the main script, nothing inside it edited.
   Moves the existing #sdrVol node, so its value and handlers are kept.
   ===================================================================== */
(function () {
  "use strict";

  function byId(id) { return document.getElementById(id); }

  /* nearest ancestor that behaves like a control row */
  function rowOf(node) {
    if (!node) return null;
    var n = node.parentNode, guard = 0;
    while (n && n !== document.body && guard++ < 6) {
      if (n.tagName === "DIV") {
        var cls = typeof n.className === "string" ? n.className : "";
        if (/\brow\b/i.test(cls)) return n;
        if (n.querySelector("label") && n.querySelector("input,select,button")) return n;
      }
      n = n.parentNode;
    }
    return node.parentNode;
  }

  /* how many controls does this row hold besides the volume one? */
  function otherControls(row, vol) {
    if (!row) return 0;
    var all = row.querySelectorAll("input,select,button"), c = 0;
    for (var i = 0; i < all.length; i++) if (all[i] !== vol) c++;
    return c;
  }

  function findByText(txt) {
    var b = document.querySelectorAll("button");
    for (var i = 0; i < b.length; i++)
      if ((b[i].textContent || "").trim().toLowerCase().indexOf(txt) >= 0) return b[i];
    return null;
  }

  function isPlaced() {
    var sq = byId("sdrSquelch"), vol = byId("sdrVol");
    if (!sq || !vol) return false;
    var sqRow = rowOf(sq), volRow = rowOf(vol);
    return !!(sqRow && volRow && volRow.previousElementSibling === sqRow);
  }

  function placeVolume() {
    if (isPlaced()) return true;
    var vol = byId("sdrVol");
    if (!vol) return false;

    var sqRow = rowOf(byId("sdrSquelch"));
    var volRow = rowOf(vol);

    /* anchor: squelch first, then the Scanner / Favs row, then the S-meter */
    var target = sqRow;
    if (!target) {
      target = rowOf(findByText("scan") || byId("sdrFavOpen") || byId("sdrFavBtn"));
    }
    if (!target) {
      var m = byId("sdrSmeter") || byId("sdrS");
      target = m ? (rowOf(m) || m.parentNode) : null;
    }
    if (!target || !target.parentNode) return false;

    /* move the whole row when it only holds the slider; otherwise build a
       fresh row so no unrelated controls are dragged out of the menu */
    var moveWhole = volRow && volRow !== target && otherControls(volRow, vol) === 0;

    if (moveWhole) {
      if (volRow.parentNode) volRow.parentNode.removeChild(volRow);
      target.parentNode.insertBefore(volRow, target.nextSibling);
    } else {
      var nr = document.createElement("div");
      nr.className = (volRow && volRow.className) || "sdr-row";
      nr.id = "sdrVolRow";
      var lab = volRow ? volRow.querySelector("label") : null;
      if (lab) nr.appendChild(lab.cloneNode(true));
      nr.appendChild(vol);                    /* moving the node keeps its handlers */
      target.parentNode.insertBefore(nr, target.nextSibling);
    }

    vol.style.display = "";
    vol.style.visibility = "visible";
    return true;
  }

  function go() { placeVolume(); }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go);
  else go();
  window.addEventListener("load", go);
  setTimeout(go, 300);
  setTimeout(go, 1200);
  setTimeout(go, 2500);

  /* the menu sheet and panels are injected at runtime, so watch for them */
  if (window.MutationObserver) {
    var pending = false;
    var mo = new MutationObserver(function () {
      if (pending || isPlaced() || !byId("sdrVol")) return;
      pending = true;
      setTimeout(function () { pending = false; placeVolume(); }, 60);
    });
    mo.observe(document.body, { childList: true, subtree: true });
  }
})();

/* Share the current frequency/mode/receiver into the chat composer. */
window.sdrShareToChat = function () {
  try {
    var f = document.getElementById("sdrFreq");
    var mhz = f ? f.textContent.trim() : "";
    var mode = "";
    var mb = document.querySelector("#sdrModes .on") || document.querySelector("#sdrModes .active") ||
             document.querySelector("#sdrModes .sel") || document.querySelector('#sdrModes [aria-pressed="true"]');
    if (mb) mode = mb.textContent.trim();
    var rx = "";
    var pk = document.getElementById("sdrPick");
    if (pk && pk.selectedIndex >= 0 && pk.options[pk.selectedIndex]) rx = pk.options[pk.selectedIndex].textContent.trim();
    var text = "\uD83C\uDFA7 Listening to " + mhz + " MHz" + (mode ? " (" + mode + ")" : "") + (rx ? " on " + rx : "");
    if (window.openChat) window.openChat();
    var fr = document.getElementById("chatFrame");
    if (fr && fr.contentWindow) {
      var msg = { type: "wr-share", text: text };
      [150, 700, 1400, 2200, 3200].forEach(function (ms) {
        setTimeout(function () { try { fr.contentWindow.postMessage(msg, "*"); } catch (e) {} }, ms);
      });
    }
  } catch (e) {}
};

    if (!isDigiLike(m)) return m;
    var dm = S.allModes && S.allModes[m];
    if (dm) { var p = digiPrimary(dm); if (p) return p; }
    if (S.lastAnalog && !isDigiLike(S.lastAnalog)) return S.lastAnalog;
    return "usb";
  }
  function digiPrimary(dm) {
    /* A digimode runs as secondary_mod on top of an ANALOG modulator. Some of them
       accept several (Speech: am, sam, nfm, wfm, lsb, usb) - and taking the first
       entry unconditionally is why picking Speech while listening on USB or LSB
       snapped the receiver to AM. Keep the mode he is already on whenever the
       digimode supports it, otherwise fall back to its first choice. */
    var list = (dm && dm.underList && dm.underList.length) ? dm.underList
             : (dm && dm.under ? [dm.under] : []);
    if (!list.length) return "empty";
    if (list.length === 1) return list[0] === "empty" ? "empty" : list[0];
    var cur = S.lastAnalog;
    if (cur && list.indexOf(cur) >= 0) return cur;      /* stay put */
    var pick = list[0];
    return (pick && pick !== "empty") ? pick : "empty";
  }
  function dspAtOffset(offHz) {
    var isDigi = isDigiLike(S.mode);
    var primary = primaryFor(S.mode) || "usb";
    var p = { mod: primary, offset_freq: (offHz === 0) ? 0 : Math.round(offHz || 0) };
    if (isDigi) p.secondary_mod = S.mode;   /* run the decoder on the analog base */
    else if (RDS_MODES[S.mode]) p.secondary_mod = "rds";
    var bpk = bpKey(primary);
    if (bpk && S.modeBp[bpk]) { p.low_cut = S.modeBp[bpk].low_cut; p.high_cut = S.modeBp[bpk].high_cut; }
    else { var bd = bpFor(primary); if (bd) { p.low_cut = bd.lo; p.high_cut = bd.hi; } }
    return p;
  }
  function dspParams(targetTo, prevMode) {    /* offset_freq is where the DEMODULATOR sits inside the passband, and the
       receiver keeps its last value if you never send one. Leave it out and the
       demod can sit off to the side: the spectrum and waterfall still show the
       signal (they are drawn around the centre frequency) while the audio is
       nothing but noise. A receiver whose profile happens to hold offset 0 works
       fine, which is why this only bites on some servers. The app always
       re-centres on tune, so the demod belongs at 0.
       `targetTo` = the frequency the receiver is ABOUT to centre on (a tuner move
       in flight). Compute the offset against that so the demod lands exactly on
       the dial instead of carrying the old centre's offset. */
    /* digital modes are secondary: we keep the underlying analog modulator and
       ask the receiver to run the digital decoder on top of it (same as its own
       client does via secondary_mod). */
    var isDigi = isDigiLike(S.mode);
    var primary = primaryFor(S.mode);
    if (!primary) primary = "usb";
    /* where the demodulator sits: ALWAYS at the tuner centre (offset 0). The radio
       is steered to the dial with setfrequency (the magic key moves the real
       tuner), so the demod belongs at centre = exactly on the dial. Sending a live
       per-client offset AT THE SAME TIME as setfrequency is what made it land
       off-frequency: when the tuner moved but the offset was computed against the
       old centre, the demod sat on dial + residual - jumpy, and you had to tap the
       waterfall to bring it back on centre. One steering signal only. */
    var p = { mod: primary, offset_freq: 0 };
    if (isDigi) p.secondary_mod = S.mode;  /* run the digital decoder on the analog base */
    /* Only clear a stale decoder when coming FROM a digimode. When switching
       between ANALOG modes (AM <-> FM <-> WFM etc.) the server may reject the
       whole dspcontrol if it contains secondary_mod:"", and FM/WFM would never
       take effect — the audio stays on the old demodulator (AM). */
    else if (prevMode && isDigiLike(prevMode)) p.secondary_mod = "";
    /* A decoder is not an ear. Each decoded mode declares the passband it needs
       (VDL2 -12.5..+12.5 kHz, ACARS -6..+6 kHz, FT8 0..3 kHz) and ADSB declares a
       2.4 MHz IF. Sending the ANALOG base's filter instead hands the decoder a
       narrow sliver of the signal, so it hears nothing and reports nothing - which
       is why VDL2/ACARS looked dead while FT8 (already ~3 kHz) worked. */
    var digiDesc = isDigi ? (S.allModes && S.allModes[S.mode]) : null;
    var bpk = bpKey(isDigi ? S.mode : S.mode);
    if (isDigi && !(bpk && S.modeBp[bpk])) bpk = bpKey(primary);   /* fall back to the analog base */
    var bpsrc = isDigi ? S.mode : S.mode;
    if (bpk && S.modeBp[bpk]) { p.low_cut = S.modeBp[bpk].low_cut; p.high_cut = S.modeBp[bpk].high_cut; }
    else if (!bpk || !S.modeBp[bpk]) { var bd = bpFor(isDigi ? primary : bpsrc); if (bd) { p.low_cut = bd.lo; p.high_cut = bd.hi; } }
    /* NOTE: do not send if_rate or squelch here. dspcontrol only accepts a fixed
       set of property names (offset_freq, center_freq, low_cut, high_cut, mod,
       secondary_mod, squelch_level, ...); an unknown key makes the receiver throw
       KeyError and drop the whole request. These decoders force their own IF rate
       anyway (dumpvdl2 105 kHz, dump1090 2.4 MHz) and do not support squelch. */
    return p;
  }

  /* keep the "more" dropdown showing the active mode when it lives in there */
  function setModeSel() {
    /* When the active mode is one of the "more" entries, the dropdown must SHOW it
       (selected option text) and look active, so you can see what you picked;
       back on a primary mode it falls back to the "more\u2026" placeholder. */
    var sel = el("sdrModeMore");
    if (sel && sel.options) {
      var inList = false;
      for (var i = 0; i < sel.options.length; i++) if (sel.options[i].value === S.mode) inList = true;
      sel.value = inList ? S.mode : "";
      if (inList) sel.classList.add("on"); else sel.classList.remove("on");
    }
    /* the DIG dropdown: show the active digimode (and look active), otherwise
       fall back to the DIG placeholder */
    var dig = el("sdrDIG");
    if (dig && dig.options) {
      var inDig = false;
      for (var i = 0; i < dig.options.length; i++) if (dig.options[i].value === S.mode) inDig = true;
      dig.value = inDig ? S.mode : "";
      if (inDig) dig.classList.add("on"); else dig.classList.remove("on");
    }
  }


  /* ---- status strip: NB / NR / DNR / notch / mode / bandwidth above the frequency numbers ---- */
  function updateStatus() {
    var on = !!S.connected;
    var nb = !!S.nb;
    var nr = !!S.nr;
    var mode = String(S.mode || "").toUpperCase() || "—";
    var bc = bandCuts();
    var bw = bc ? (Math.round(bc.lo / 100) / 10) + " / " + (Math.round(bc.hi / 100) / 10) + " kHz" : "— / — kHz";
    function pill(id, lit, active) {
      var e = el(id);
      if (!e) return;
      e.textContent = lit;
      e.className = "st-pill" + (active ? " on" : "");
    }
    pill("stNb", "NB", on && nb);
    pill("stNr", "NR", on && nr);
    /* Deep noise reduction (RNNoise) is a local DSP flag - show it whenever it is on, independent of the receiver's NR */
    pill("stDNR", "DNR", on && !!S.rn);
    /* Notch - show it when on */
    pill("stNt", "NT", on && !!S.notch);
    pill("stMode", mode, on);
    pill("stBw", bw, on);
  }

  function setMode(m, fromUser) {
    m = String(m || "").toLowerCase();
    if (!m) return;
    /* remember the analog mode, so a digimode picked afterwards can ride on it */
    try {
      var _dmNow = S.allModes && S.allModes[m];
      if (!_dmNow || _dmNow.type !== "digimode") S.lastAnalog = m;
    } catch (e) {}    /* Speech runs as a service on the receiver: follow its transcript feed only
       while it is the selected mode. */
    try { if (/speech|transcri/i.test(m)) spStart(); else spStop(); } catch (e) {}
    var _oldM = S.mode;
    S.mode = m;
    /* The client-side Morse decoder drives the ANALOG "cw" mode (a keyed beat tone
       in the audio stream). CW-variant DIGIMODES - cwskimmer, cwdecoder, rttyskimmer -
       are server decoders: their text arrives as secondary_demod messages, and
       arming the local tone decoder on them just shows a stuck "CW · tuning…" and
       double-decodes. Only plain analog cw (and nothing else) arms the client
       decoder. */
    var dm0 = S.allModes && S.allModes[m];
    var isDigi = !!(dm0 && dm0.type === "digimode");
    var isCW = (m === "cw" || /^cw-/.test(m)) && !isDigi;
    S.cwAuto = isCW;
    if (CW_DEC) {
      if (isCW) { CW_DEC.reset(); try { var _t=el("sdrDecTitle"); if(_t) _t.textContent = "CW · tuning…"; } catch(e){} }
    }
    syncDecPanel();   /* hides on voice modes, shows on CW/digi */
    if (fromUser && _oldM && _oldM !== m) { try { logW("info", "Mode → " + m.toUpperCase(), "mode"); } catch (e) {} }
    var box = el("sdrModes");
    if (box) {
      box.querySelectorAll(".smode").forEach(function (b) {
        b.classList.toggle("on", b.dataset.m === m);
        b.classList.toggle("off", !S.connected);
      });
    }
    /* also sync the in-frame mode buttons (analog + digital) */
    var inFrame = document.querySelectorAll(".sdr-modebtn");
    for (var _i = 0; _i < inFrame.length; _i++) {
      inFrame[_i].classList.toggle("on", inFrame[_i].dataset.mode === m.toUpperCase() || inFrame[_i].dataset.mode === m);
      inFrame[_i].classList.toggle("off", !S.connected);
    }
    var digBox = el("sdrDigBtns");
    if (digBox) {
      var digSel = digBox.querySelector("#sdrDigSel");
      if (digSel) digSel.value = (digSel.querySelector('option[value="' + m + '"]') ? m : "");
    }
    setModeSel();
    try { localStorage.setItem("sdr_mode", m); } catch (e) {}
    if (fromUser) {
      if (S.proto === "kiwi") { kiwiTune(); }
      else send({ type: "dspcontrol", params: dspParams(undefined, _oldM) });
    }
    updateStatus();
  }
  /* expose setMode globally so the in-frame mode buttons can call it */
  try { window.setMode = setMode; } catch (e) {}

  function setModes(list) {
    var box = el("sdrModes");
    var norm = [];
    (Array.isArray(list) ? list : []).forEach(function (x) {
      if (typeof x === "string") {
        norm.push({ id: x.toLowerCase(), name: x.toUpperCase(), bp: null, type: "analog", under: null });
      } else if (x && (x.modulation || x.mod)) {
        /* keep every mode - analog ones drive as the primary demodulator,
           digital ones are sent as secondary_mod on their underlying analog */
        var id = String(x.modulation || x.mod).toLowerCase();
        /* The server's own type decides the driving model, exactly like its own
           client: type "analog" -> sent as the primary modulator (this includes
           the digital-VOICE modes dmr/dstar/ysf/nxdn/p25/m17/freedv, which the
           server reports as analog because the demodulator itself is analog),
           type "digimode" -> sent as secondary_mod on an underlying analog. */
        var type = x.type || "analog";
        var underList = (Array.isArray(x.underlying) && x.underlying.length) ? x.underlying.slice() : [];
        var under = underList.length ? underList[0] : null;
        norm.push({ id: id, name: String(x.name || id).toUpperCase(), bp: x.bandpass || null, type: type, under: under, underList: underList, req: x.requirements || [],
                    ifr: x.ifRate || 0, sq: x.squelch !== false });
      }
    });
    if (!norm.length) norm = FALLBACK_MODES.map(function (p) { return { id: p[1], name: p[0], bp: null, type: "analog", under: null }; });

    S.modeBp = {};
    norm.forEach(function (m) { if (m.bp) S.modeBp[m.id] = m.bp; });
    S.allModes = {};                                   /* mode id -> {name,type,under} */
    S.modeIf = {};                                     /* mode id -> declared IF rate (ADSB 2.4 MHz) */
    norm.forEach(function (m) {
      S.allModes[m.id] = { name: m.name, type: m.type, under: m.under, underList: m.underList || [], ifr: m.ifr || 0, sq: m.sq !== false };
      if (m.ifr) S.modeIf[m.id] = m.ifr;
    });

    var prim = [], more = [], digi = [];
    /* Mode IDs the server reports as analog but are really digital decoders
       (digital voice runs on an analog demodulator). Treat them as digimodes
       so they show in the DIG section alongside FT8/CW/etc. We also match on
       the mode NAME because some servers send "DMR" / "D-Star" / etc. as the
       name while the ID is something else. */
    var DIGI_IDS = { dmr:1,dstar:1,nxdn:1,p25:1,m17:1,freedv:1,pocsag:1,ysf:1,
                     ft8:1,ft4:1,jt65:1,rtty:1,psk31:1,sstv:1,aprs:1,
                     cwskimmer:1,cwdecoder:1,rttyskimmer:1,fsq:1,olivia:1,
                     contestia:1,dominoex:1,mfsk16:1,mfsk32:1,mfsq:1 };
    var DIGI_NAME = /^(dmr|d.?star|nxdn|p25|m17|freedv|pocsag|ysf|ft8|ft4|jt65|rtty|psk31|sstv|aprs|cwskimmer|cwdecoder|rttyskimmer|fsq|olivia|contestia|dominoex|mfsk)/i;
    norm.forEach(function (m) {
      var isDigi = (m.type === "digimode") || DIGI_IDS[m.id] || DIGI_NAME.test(m.name || "");
      if (isDigi) digi.push(m);
      else (PRIMARY_MODES.indexOf(m.id) >= 0 ? prim : more).push(m);
    });
    function ord(m) {                     /* \"|| 9\" would turn AM's 0 into 9 */
      var v = PRIMARY_ORDER[m.id];
      return v === undefined ? 9 : v;
    }
    prim.sort(function (a, b) {
      var d = ord(a) - ord(b);
      return d || a.name.localeCompare(b.name);
    });

    var h = prim.map(function (m) {
      return '<button type="button" class="smode' + (m.id === S.mode ? " on" : "") +
             (S.connected ? "" : " off") +
             '" data-m="' + m.id + '">' + m.name + "</button>";
    }).join("");
    if (more.length) {
      h += '<select id="sdrModeMore" class="sdr-more" title="more modes">' +
           '<option value="">more\u2026</option>' +
           more.map(function (m) {
             return '<option value="' + m.id + '"' + (m.id === S.mode ? " selected" : "") +
                    ">" + m.name + "</option>";
           }).join("") + "</select>";
    }
    if (digi.length) {
      h += '<select id="sdrDIG" class="sdr-more dig" title="digital decoders">' +
           '<option value="">DIG…</option>' +
           digi.map(function (m) {
             return '<option value="' + m.id + '"' + (m.id === S.mode ? " selected" : "") +
                    ">" + m.name + "</option>";
           }).join("") + '</select>';
    }
    /* digital modes live in ONE dropdown in the frequency frame - not a row
       of buttons, which crowds the bar */
    var digBox2 = el("sdrDigBtns");
    if (digBox2) {
      digBox2.innerHTML = '<select id="sdrDigSel" class="sdr-more dig" title="digital decoders">' +
           '<option value="">DIG…</option>' +
           digi.map(function (m) {
             return '<option value="' + m.id + '"' + (m.id === S.mode ? " selected" : "") +
                    ">" + m.name + "</option>";
           }).join("") + '</select>';
      var digSel = digBox2.querySelector("#sdrDigSel");
      if (digSel) {
        digSel.onchange = function () {
          if (this.value) setMode(this.value, true);
        };
      }
    }
    try { dbg("modes -> buttons: " + prim.map(function (m) { return m.id; }).join(",") +
              " | dropdown: " + more.map(function (m) { return m.id; }).join(",")); } catch (e) {}
    if (box) box.innerHTML = h;
    if (box) box.querySelectorAll(".smode").forEach(function (b) {
      b.onclick = function () { setMode(b.dataset.m, true); };
    });
    if (box) {
      var sel = box.querySelector(".sdr-more");
      if (sel) {
        sel.onchange = function () {
          if (this.value) setMode(this.value, true);
        };
      }
      var dig = box.querySelector(".sdr-more.dig");
      if (dig) {
        dig.onchange = function () {
          if (this.value) setMode(this.value, true);
        };
      }
    }
    setModeSel();
  }

  /* OpenWebRX's own client sends selectprofile with just the id, and its profile
     id already carries "sdr|profile". We send the id verbatim. When the server
     omits center_freq, derive a dial centre from the band name so the display
     still moves the moment you pick it. */
  /* Ham bands by nominal wavelength -> a dial frequency INSIDE the band.
     The old code read the number in a label like "40m" as MEGAHERTZ, so picking
     the 40 m profile put the dial on 40 MHz (a band that does not exist) instead
     of 7.1 MHz. Metres are a wavelength, not a frequency: 40 m = 300/40 = 7.5 MHz.
     An explicit frequency ("7.200 MHz", "7200 kHz") is now used as typed instead
     of being snapped to the band edge. */
  var M_BAND = {
    160: 1900000, 80: 3700000, 60: 5357000, 40: 7100000, 30: 10125000,
    20: 14100000, 17: 18100000, 15: 21100000, 12: 24950000, 10: 28400000,
    6: 50125000, 2: 144200000, 1.25: 223500000
  };
  var CM_BAND = { 70: 432000000, 33: 915000000, 13: 2300000000, 23: 1296000000,
                  9: 3400000000, 6: 5760000000, 3: 10368000000 };
  /* a bare band label ("40m", "2m") lands here; keep the dial inside the band */
  function bandHzFromName(nm) {
    try {
      var s = String(nm || "").toLowerCase().replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
      if (!s) return 0;

      /* 1) an explicit frequency with a unit: 7.2 mhz / 7200 khz / 145500 khz */
      var f = s.match(/(\d+(?:\.\d+)?)\s*(g|m|k)?\s*hz\b/);
      if (f) {
        var v = parseFloat(f[1]), u = (f[2] || "").toLowerCase();
        var hz = u === "g" ? v * 1e9 : u === "m" ? v * 1e6 : u === "k" ? v * 1e3 : v;
        return isFinite(hz) && hz > 0 ? Math.round(hz) : 0;
      }

      /* 2) a wavelength in centimetres: 70cm, 23 cm */
      var cm = s.match(/(\d+(?:\.\d+)?)\s*cm\b/);
      if (cm) {
        var c = parseFloat(cm[1]);
        if (CM_BAND[c]) return CM_BAND[c];
        return Math.round(299792458 / (c / 100));           /* physical, rough */
      }

      /* 3) a wavelength in metres: "40m", "20 meters", "2m band" */
      var mt = s.match(/(\d+(?:\.\d+)?)\s*(?:m|mt|mtr|meter|meters|metre|metres)\b/);
      if (mt) {
        var m = parseFloat(mt[1]);
        if (M_BAND[m]) return M_BAND[m];
        var wl = 299792458 / m;                              /* wavelength -> Hz */
        return Math.round(wl);
      }

      /* 4) no unit at all: "7200" is kHz, "40" is metres */
      var bare = s.match(/(\d+(?:\.\d+)?)/);
      if (bare) {
        var b = parseFloat(bare[1]);
        if (M_BAND[b]) return M_BAND[b];
        return Math.round(b >= 30 ? b * 1e3 : 299792458 / b);
      }
      return 0;
    } catch (e) { return 0; }
  }

  function fillProfiles(list) {
    var sel = el("sdrProfiles");
    if (!sel) return;
    S.profs = {};                               /* profile id -> its own centre + span */
    sel.innerHTML = '<option value="">— band / profile —</option>' + list.map(function (p) {
      var id = p.id || p.profile || p.name || "";
      var nm = p.name || id;
      S.profs[id] = { center: +(p.center_freq || 0), bw: +(p.samp_rate || 0), name: nm };
      return '<option value="' + id + '">' + nm + "</option>";
    }).join("");
    sel.onchange = function () {
      if (!sel.value) return;
      var p = S.profs[sel.value];
      /* A profile named "40m" is the 40 METRE band. If the centre that came with
         it is exactly the metre number in MHz (40 MHz), that is the old
         metres-as-megahertz mistake - trust the band table instead of the wire. */
      if (p) {
        var byName = bandHzFromName(p.name);
        var mName = String(p.name || "").toLowerCase().match(/^(\d+(?:\.\d+)?)\s*m$/);
        if (mName && byName) {
          var asMHz = parseFloat(mName[1]);
          if (!p.center || Math.abs(p.center / 1e6 - asMHz) < 0.05) p.center = byName;
        }
      }
      if (p && (p.center || bandHzFromName(p.name))) {
        p.center = p.center || bandHzFromName(p.name);
        /* the receiver is about to move there: move the dial and the scale now,
           so the display changes the instant you pick the band instead of after
           the round trip (and never shows the old band as "parked"). */
        S.center = p.center;
        if (p.bw) S.bw = p.bw;
        S.freq = Math.round(p.center);
        S.visCenter = p.center;
        S.expectCenter = p.center;
        S.drawC = p.center;                    /* re-anchor the frame at once (zoom-out) */
        S.panHz = 0;                           /* fresh band: clear the view-pan */
        resetWaterfall();
        S.lastFft = null;
        try { localStorage.setItem("sdr_freq", S.freq); } catch (e) {}
        drawFreq(); drawScale(); drawMismatch();
        status("Switching to " + p.name + " …");
      } else {
        status("Switching to " + sel.value + " …");
      }
      send({ type: "selectprofile", params: { profile: sel.value } });
    };
  }

  function setConnBtn(on) {
      var b = el("sdrConnBtn");
      if (b) {
        /* it behaves as the radio's power switch, so it is labelled that way regardless
           of state; the state reads from the colour (grey = off, glowing cyan = on) and the
           status line, not from a second label. */
        b.textContent = "Power";
        b.classList.toggle("on", !!on);
        b.setAttribute("title", on ? "power off" : "power on");
      }
      var d = el("sdrDot");
      if (d) d.classList.toggle("live", !!on);
      /* gray out mode buttons when radio is off, same as display */
      var modes = el("sdrModes");
      if (modes) {
        modes.classList.toggle("off", !on);
        if (!on) modes.querySelectorAll(".smode").forEach(function(btn) { btn.classList.remove("on"); });
      }
      var digBtns = el("sdrDigBtns");
      if (digBtns) {
          digBtns.classList.toggle("off", !on);
          var digSel2 = digBtns.querySelector("#sdrDigSel");
          if (digSel2 && !on) digSel2.value = "";
        }
        var more = el("sdrModeMore");
        if (more) more.classList.toggle("off", !on);
        var dig = el("sdrDIG");
        if (dig) dig.classList.toggle("off", !on);
        /* also gray out in-frame mode buttons */
        var inFrame = document.querySelectorAll(".sdr-modebtn");
        for (var _i = 0; _i < inFrame.length; _i++) {
          inFrame[_i].classList.toggle("off", !on);
          if (!on) inFrame[_i].classList.remove("on");
        }
        /* when the radio powers on, light the buttons and restore the DIG dropdown */
        if (on) {
          var _digSel = el("sdrDigSel");
          if (_digSel && _digSel.querySelector('option[value="' + S.mode + '"]')) _digSel.value = S.mode;
          var _all = document.querySelectorAll(".smode, .sdr-modebtn");
          for (var _ci = 0; _ci < _all.length; _ci++) {
            var _btn = _all[_ci];
            var _bm = _btn.dataset.m || _btn.dataset.mode;
            _btn.classList.toggle("on", _bm === S.mode || (_bm && _bm.toUpperCase() === String(S.mode).toUpperCase()));
            _btn.classList.toggle("off", false);
          }
        }
      updateStatus();
      }

  /* ===================================================================
     DISPLAY  —  big frequency, mode row, spectrum, waterfall, S-meter
     =================================================================== */

  /* Per-digit frequency readout. Each digit is its own span carrying its weight
     (`data-step`), which is what lets the mouse wheel over the readout change the
     MHz / kHz / Hz digit the pointer is actually on. Rebuilt only when the text
     changes, and listeners live on the container so they survive a rebuild. */
  function freqDigits() {
    var f = el("sdrFreq");
    if (!f) return;
    /* full precision readout: MHz.kHz.Hz (e.g. 14.035.000), so the Hz digits
       are visible and each digit has its own tuning step. */
    var mhz = Math.floor(S.freq / 1e6);
    var khz = Math.floor((S.freq % 1e6) / 1e3);
    var hz  = S.freq % 1e3;
    var s = mhz + "." + String(khz).padStart(3, "0") + "." + String(hz).padStart(3, "0");
    if (S.freqStr === s && f.firstChild) return;
    S.freqStr = s;
    var _statusStrip = f.querySelector(".sdr-statusbar");
    f.textContent = "";
    if (_statusStrip) f.appendChild(_statusStrip);
    for (var i = 0; i < s.length; i++) {
      if (s.charAt(i) === ".") { f.appendChild(document.createTextNode(".")); continue; }
      var k = 0;                                    /* digits still to the right */
      for (var j = i + 1; j < s.length; j++) if (s.charAt(j) !== ".") k++;
      var sp = document.createElement("span");
      sp.textContent = s.charAt(i);
      sp.className = "sdr-dig";
      sp.setAttribute("data-k", String(k));
      /* place value in Hz: rightmost digit is 1 Hz */
      var hzStep = Math.pow(10, k);
      if (k === 1 && S.step && S.step < 10) hzStep = S.step;   /* fine step on Hz */
      sp.setAttribute("data-step", String(hzStep));
      f.appendChild(sp);
    }
  }

  function freqDigitWheel(ev) {
    var sp = ev.target && ev.target.dataset ? ev.target : null;
    if (!sp || sp.dataset.step === undefined) return;
    var step = +sp.dataset.step;
    if (!step) return;
    try { ev.preventDefault(); } catch (e) {}
    var dir = ev.deltaY < 0 ? 1 : -1;
    var hz = S.freq + dir * step;
    if (hz < 10000) hz = 10000;
    setFreq(hz, true);
    S.tuneAt = 0.5;
    try { dbg("wheel " + (dir > 0 ? "+" : "-") + (step >= 1000 ? (step / 1000) + " kHz" : step + " Hz")); } catch (e) {}
  }
  function wireFreqDigits() {
    var f = el("sdrFreq");
    if (!f || f.dataset.wheeled) { if (f) freqDigits(); return; }
    f.dataset.wheeled = "1";
    f.addEventListener("wheel", freqDigitWheel, { passive: false });
    /* show which digit the wheel will move */
    f.addEventListener("mouseover", function (ev) { ev.target.classList.add("hot"); });
    f.addEventListener("mouseout", function (ev) { ev.target.classList.remove("hot"); });
    var st = document.getElementById("sdrDigStyle");
    if (!st) {
      st = document.createElement("style");
      st.id = "sdrDigStyle";
      st.textContent = "#sdrScaleL,#sdrScaleR{font-size:12.5px;font-weight:600;color:#cfd8e3}" +
                       ".sdr-scale .sdr-axis{font-size:11px}" +
                       ".sdr-dig{display:inline-block;padding:0 1px;border-radius:3px;cursor:ns-resize}" +
                       ".sdr-dig.hot{background:rgba(255,43,43,.30);color:#fff}" +
                       "#sdrFreq{user-select:none}";
      document.head.appendChild(st);
    }
    freqDigits();
  }

  function drawFreq() {
    var f = el("sdrFreq");
    if (f) {
      freqDigits();
      f.classList.toggle("off", !S.connected);
    }
    /* gray out mode buttons when radio is disconnected, just like the frequency */
    try {
      var _mb = document.querySelectorAll(".smode, .sdr-modebtn");
      for (var _mi = 0; _mi < _mb.length; _mi++) {
        _mb[_mi].classList.toggle("off", !S.connected);
      }
    } catch (e) {}
    try { favBadge(); } catch (e) {}
    var b = el("sdrBand");
    if (b) b.textContent = bandName(S.freq);
    var st = el("sdrStepLbl");
    if (st) st.textContent = STEP_LBL[S.step] || (S.step + " Hz");
    var u = el("sdrFreqUnit");
    if (u) u.textContent = "MHz";
      try { qkMark(); } catch (e) {}
  }

  function drawScale() {
    var l = el("sdrScaleL"), r = el("sdrScaleR");
    if (!l || !r) return;
    if (!S.center || !S.bw) { l.textContent = "—"; r.textContent = "—"; return; }
    var c = visCenterHz() || S.center;    /* the DIAL, not the shared tuner centre - so the corner MHz march with the finger exactly like the ruler strip */
    var half = visSpan() / 2;
    l.textContent = ((c - half) / 1e6).toFixed(3);
    r.textContent = ((c + half) / 1e6).toFixed(3);
    var sp = el("sdrSpanLbl");
    if (sp && S.bw) sp.textContent = (visSpan() / 1000).toFixed(visSpan() < 10000 ? 1 : 0) + " kHz";
  }


  /* ============================================== tuning: tap = jump, slide = fine
     The visible span is S.center +/- visSpan()/2 - the same numbers the scale
     labels show - so any x maps straight to a frequency.

       tap   (press and release without moving): jump to that spot
       slide (press and drag left/right): fine tune, dial-style - sliding right
              raises the frequency. The jump only happens on release as a tap, so
              starting a slide no longer yanks the frequency first.
       pinch (two fingers): zoom the display in/out.

     Tuning re-centres the receiver (this client demodulates at the centre of the
     span), which is why the signal stays in the middle while you slide. */
  /* The centre the DISPLAY is drawn at. Everything used to be drawn against the
     receiver's reported centre, so while a tune was in flight the trace, the ruler
     and the new waterfall rows all stayed put until the receiver answered - the
     spectrum visibly lagged the finger and then raced to catch up. Drawing against
     the DIAL makes the whole display follow the finger instantly; when the receiver
     confirms, its centre equals the dial and the shift goes to zero by itself, so
     there is no jump back. */
  /* has the user stopped moving the dial for long enough that the receiver's own centre
     can take over the display again? */
  function userTuneQuiet() { return !(S.bwDrag || tuneDrag.on) && (Date.now() - (S.userTuneAt || 0) > 700); }
  function visCenterHz() {
    var v = (S.visCenter === null || S.visCenter === undefined) ? (S.freq || S.drawC || 0) : S.visCenter;
    /* ONE source of truth - the dial (S.freq). No clamping to the received frame
       centre. With per-client tuning the dial is wherever THIS operator listens,
       and the ruler, the needle and the frequency display must all read the same
       number. Clamping visCenterHz to S.drawC (the frame centre) was what made
       the ruler sit on one fixed frequency (~5 MHz in the report) while the
       display showed the true dial (12 MHz) - "nothing is matching". The visible
       window now always centres on the dial; the spectrum/waterfall slice still
       only shows real received data (blank past the frame edge), but the numbers
       above it are always accurate for where you are listening. */
    return v;
  }
  /* pixel shift that maps a bin drawn around S.center onto the visible centre */
  function centreShiftPx(W) {
    /* Always zero now. The picture no longer SHIFTS the drawing towards the finger -
       shifting it left part of the width with no data under it, which showed up as a
       flat half-line. Instead the window is a SLICE taken out of the frame (see z0 / w0
       below), so every column still has real data in it. */
    return 0;
  }
  /* where the visible window starts inside the frame's bins */
  function sliceOffsetBins(bins, n) {
    if (!S.drawC || !S.bw || !n) return 0;
    var off = ((visCenterHz() - S.drawC) / S.bw) * n;
    if (!isFinite(off)) return 0;
    return off;
  }
  function visSpan() {
    if (!S.bw || S.bw <= 0) return 12000; /* default 12 kHz span so bandwidth
       handles are drawable/draggable even before the receiver reports bw */
    return S.bw / (S.zoom > 1 ? S.zoom : 1);
  }
  /* Where the dial sits across the PICTURE, in display pixels. The picture is
     anchored to the receiver's frame centre (S.drawC) with the FIXED frame;
     the dial is drawn as a moving needle on top. x = W/2 when the dial is at
     the frame centre, marches to the edges as it leaves. Returns negative or
     >W when the dial is outside the visible window (the caller draws an edge
     arrow there so the owner always sees which way the band is). */
  function dialNeedleX(W, span) {
    var f = S.freq || (S.drawC || 0), c = frameHz() || (S.drawC || S.center || f), sp = span || visSpan() || (S.bw || 1);
    if (!sp) return W / 2;
    return W / 2 + ((f - c) / sp) * W;
  }
  /* The frequency the PICTURE is anchored to. The received FFT frame physically
     sits centred on the receiver's real centre (S.drawC). Everything drawn -
     spectrum, waterfall, ruler labels, favourite markers - layers against this
     FIXED frame so the picture never slides under the finger; only the dial
     needle moves across it. The old behaviour anchored the picture to the DIAL
     (visCenterHz) so the whole view panned while dragging.
     When zoomed in (span < bw) the buffered frame extends beyond the visible
     window: S.panHz slides that window left/right (driven by dragging the TOP
     RULER) so you can browse into the adjacent band and park the needle exactly,
     while the receiver only follows via the normal edge-roll. Clamped in
     clampPan() to the buffered pan room so the crop never runs out of data. */
  function frameHz() { return ((S.drawC || S.center || visCenterHz() || 0) + (S.panHz || 0)); }
  /* Keep the view-pan inside the BUFFERED frame: you can only slide the visible
     window across data the receiver has already delivered, which is (bw - span)/2
     each way around the receiver centre. At full zoom (span == bw) the room is 0
     so any leftover pan is dropped (self-resets on zoom-out). Returns the clamped
     value. */
  function clampPan() {
    var bw = S.bw || 0, span = visSpan() || bw || 1;
    var room = Math.max(0, (bw - span) / 2);
    if (S.panHz > room) S.panHz = room;
    else if (S.panHz < -room) S.panHz = -room;
    return S.panHz || 0;
  }
  var ZOOM_STEPS = [1, 2, 4, 8, 16, 32, 64, 128];
  function setZoom(z, quiet) {
    z = +z || 1;
    if (z < ZOOM_STEPS[0]) z = ZOOM_STEPS[0];
    if (z > ZOOM_STEPS[ZOOM_STEPS.length - 1]) z = ZOOM_STEPS[ZOOM_STEPS.length - 1];
    S.zoom = z;
    try { localStorage.setItem("sdr_zoom", String(z)); } catch (e) {}
    var rd = el("sdrZoomVal");
    if (rd) rd.textContent = "\u00d7" + (z < 1 ? 1 : z);
    clampPan();                               /* widen/narrow the allowed pan room to match the new span */
    drawScale();
    if (!quiet) redrawLast();
  }
  function zoomNudge(dir) {
    var i = ZOOM_STEPS.indexOf(S.zoom);
    if (i < 0) i = 0;
    /* Zoom OUT at the floor: pull the WIDEST profile covering the dial instead of
       stopping at this profile's own bandwidth (that was the "can't zoom out past
       500 kHz" wall - the received frame only spans the selected profile). */
    if (dir < 0 && i <= 0) {
      if (widenProfile()) return;
    }
    setZoom(ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, i + dir))]);
  }
  /* Pick the profile whose band contains `hz` (widest wins) and SELECT it - send
     selectprofile + setfrequency centred on hz so the receiver actually moves to a
     different band when the dial jumps there. Returns true if it switched. */
  function profileFor(hz) {
    var profs = S.profs, best = null;
    if (!profs) return false;
    for (var id in profs) {
      var p = profs[id];
      if (!p || !p.center || !p.bw) continue;
      if (hz < p.center - p.bw / 2 || hz > p.center + p.bw / 2) continue;
      if (!best || p.bw > best.bw) best = { id: id, bw: p.bw, center: p.center, name: p.name };
    }
    if (!best) return false;
    if (best.center === (S.center || 0) && (S.bw || 0) === best.bw) return false;   /* already on it */
    try { dbg("band-> " + best.name + " @ " + (best.center / 1e6).toFixed(3) + "MHz"); } catch (e) {}
    send({ type: "setfrequency", params: freqParams(hz) });
    send({ type: "selectprofile", params: { profile: best.id } });
    S.expectCenter = hz; S.visCenter = hz; S.center = hz; S.drawC = hz;
    S.panHz = 0;                              /* fresh band: clear the view-pan */
    if (best.bw > (S.bw || 0)) S.bw = best.bw;
    resetWaterfall();
    drawFreq(); drawScale(); drawMismatch();
    return true;
  }
  /* Pick the widest profile whose coverage contains the current dial and switch to
     it, so zooming out shows more of the band. Returns true if it switched. */
  function widenProfile() {
    var profs = S.profs, cur = S.freq, best = null;
    if (!profs) return false;
    for (var id in profs) {
      var p = profs[id];
      if (!p || !p.center || !p.bw) continue;
      if (cur < p.center - p.bw / 2 || cur > p.center + p.bw / 2) continue;
      if (!best || p.bw > best.bw) best = { id: id, bw: p.bw, center: p.center, name: p.name };
    }
    if (!best || best.bw <= (S.bw || 0)) return false;
    try { dbg("widen-> " + best.name + " " + (best.bw / 1000) + "kHz"); } catch (e) {}
    /* Centre the WIDER frame on the DIAL, not the profile's own centre - this runs
       while the finger is sweeping (auto-widen at the frame edge), so the display
       must follow the dial, never yank it off the channel the user is on. */
    send({ type: "setfrequency", params: freqParams(cur) });
    send({ type: "selectprofile", params: { profile: best.id } });
    S.expectCenter = cur;
    S.visCenter = cur;
    S.panHz = 0;                              /* auto-widen re-centres on the dial: clear the pan */
    if (best.bw > (S.bw || 0)) S.bw = best.bw;   /* widen the visible span right away */
    drawFreq(); drawScale(); drawMismatch();
    status("Widened to " + (best.name || best.id) + " …");
    return true;
  }
  /* keep the newest FFT frame so a zoom/scale change redraws instantly instead of
     waiting for the next one (which looks like the control did nothing) */
  function redrawLast() {
    if (!S.lastFft) return;
    try { drawSpectrum(S.lastFft); } catch (e) {}
    try { drawWaterfall(S.lastFft, true); } catch (e) {}
  }

  function tuneFromX(cv, clientX) {
    if (!S.center || !S.bw || !cv) return null;
    var r = cv.getBoundingClientRect();
    if (!r.width) return null;
    var frac = (clientX - r.left) / r.width;
    frac = frac < 0 ? 0 : (frac > 1 ? 1 : frac);
    var hz = frameHz() + (frac - 0.5) * visSpan();
    if (S.step) hz = Math.round(hz / S.step) * S.step;      /* land on the step grid */
    return { hz: Math.round(hz), frac: frac };
  }

  /* --- Centre button ---------------------------------------------------------
     Sliding the waterfall past the frame edge, or a tap the receiver did not
     follow, leaves the dial outside the delivered frame: the signal walks off the
     screen, the trace goes flat and there is nothing to tune against. This puts the
     receiver back on the dial and re-anchors the view + waterfall history. */
  function recentreDial() {
    var f = Math.round(S.freq || 0);
    if (!f) return;
    try { send({ type: "setfrequency", params: freqParams(f) }); } catch (e) {}
    try { send({ type: "dspcontrol", params: dspParams(f) }); } catch (e) {}
    S.expectCenter = f;
    S.center = f; S.visCenter = f; S.drawC = f;
    S.panHz = 0;
    S.userTuneAt = Date.now();
    try { resetWaterfall(); } catch (e) {}
    try { drawFreq(); drawScale(); } catch (e) {}
    try { scheduleDisplay(); } catch (e) {}
    try { status("Centred on " + fmtShort(f)); } catch (e) {}
    try { dbg("centre " + (f / 1e6).toFixed(4) + " MHz"); } catch (e) {}
  }

  /* --- Hover frequency readout ----------------------------------------------
     A fixed pill that follows the cursor over the spectrum and the waterfall and
     says which frequency is under the pointer. It is a DOM element, not canvas
     text, because both canvases redraw many times a second and painted text would
     flicker and get wiped by the next frame. */
  var _freqTip = null;
  function freqTipEl() {
    if (_freqTip) return _freqTip;
    var d = document.createElement("div");
    d.id = "sdrFreqTip";
    d.style.cssText = "position:fixed;z-index:9999;pointer-events:none;display:none;" +
      "background:rgba(6,10,18,.94);border:1px solid rgba(53,224,255,.5);" +
      "color:#c9ecff;font:700 12px ui-monospace,Menlo,Consolas,monospace;" +
      "padding:3px 8px;border-radius:8px;white-space:nowrap;" +
      "box-shadow:0 6px 18px rgba(0,0,0,.55)";
    document.body.appendChild(d);
    _freqTip = d;
    return d;
  }
  function showFreqTip(ev, cv) {
    var t = null;
    try { t = tuneFromX(cv, ev.clientX); } catch (e) { t = null; }
    if (!t || !isFinite(t.hz)) return;
    var d = freqTipEl();
    var hz = t.hz;
    d.textContent = (hz >= 1e6 ? (hz / 1e6).toFixed(5) + " MHz" : (hz / 1e3).toFixed(1) + " kHz")
                  + "  \u00b7  " + Math.round(hz / 1000) + " kHz";
    d.style.display = "block";
    var w = d.offsetWidth || 150;
    var x = ev.clientX + 14;
    if (x + w > window.innerWidth - 8) x = ev.clientX - w - 14;   /* flip at the edge */
    d.style.left = Math.round(x) + "px";
    d.style.top = Math.round(ev.clientY - 30) + "px";
  }
  function hideFreqTip() { if (_freqTip) _freqTip.style.display = "none"; }

  /* --- Speech / transcribe feed ---------------------------------------------
     The receiver's Speech digimode is a SERVICE mode: it never streams the text.
     It writes it to /static/speech.json as {"seq":N,"lines":[[n,"text"],...]} and
     the receiver sends no CORS header, so the page cannot read it directly. That is
     why the receiver transcribed happily while the app showed nothing. Poll the feed
     while that mode is selected and drop the new lines into the decoder panel. */
  var _spTimer = null, _spSeq = -1, _spCb = 0;
  var _spStats = { poll: 0, ok: 0, fail: 0, seq: null, host: null, said: false };
  function spActive() {
    var m = String(S.mode || "");
    var dm = S.allModes && S.allModes[m];
    var nm = (dm && dm.name) ? String(dm.name) : "";
    return /speech|transcri/i.test(m) || /speech|transcri/i.test(nm);
  }
  function spBase() {
    var r = (S.radios && S.radios[S.pick]) || null;
    var u = (r && r.url) ? String(r.url) : "";
    var m = u.match(/^(https?):\/\/([^\/:]+)(?::(\d+))?/i);
    if (!m) return null;
    return { proto: m[1], host: m[2], port: m[3] || (m[1] === "https" ? "443" : "80") };
  }
  function spApply(txt) {
    var d = null;
    try { d = JSON.parse(txt); } catch (e) { return; }
    if (!d || !d.lines || !d.lines.length) return;
    var seq = +d.seq || 0;
    if (seq < _spSeq) _spSeq = -1;
    var added = 0;
    for (var i = 0; i < d.lines.length; i++) {
      var num = +d.lines[i][0], line = String(d.lines[i][1] || "").trim();
      if (!line || !(num > _spSeq)) continue;
      _spSeq = num;
      try { decAdd({ mode: "SPEECH", text: line }); } catch (e) {}
      added++;
    }
    if (added) { try { decShow(true); } catch (e) {} }
  }
  function spTick() {
    if (!spActive()) { spStop(); return; }
    var b = spBase();
    if (!b) return;
    if (window.Bridge && Bridge.fetchUrlH) {
      var cb = "__wrSp" + (++_spCb);
      window[cb] = function (body) {
        try { spApply(body); } catch (e) {}
        try { delete window[cb]; } catch (e) {}
      };
      try { Bridge.fetchUrlH(b.proto + "://" + b.host + ":" + b.port + "/static/speech.json", "", "", cb); } catch (e) {}
      return;
    }
    var q = "?host=" + encodeURIComponent(b.host) + "&port=" + encodeURIComponent(b.port);
    var tries = ["/api/speechfeed" + q, "http://127.0.0.1:8771/api/speechfeed" + q];
    _spStats.host = b.host + ":" + b.port;
    (function next(i) {
      if (i >= tries.length) { _spStats.fail++; return; }
      _spStats.poll++;
      fetch(tries[i], { cache: "no-store" })
        .then(function (r) { return r.text(); })
        .then(function (txt) {
          var d = null;
          try { d = JSON.parse(txt); } catch (e) { return next(i + 1); }   /* not JSON: try the next route */
          if (!d || !d.lines) return next(i + 1);
          _spStats.ok++;
          _spStats.seq = d.seq;
          spApply(txt);
        })
        .catch(function () { next(i + 1); });
    })(0);
  }
  function spStart() {
    if (_spTimer) return;
    _spStats.said = false;
    try { decShow(true); } catch (e) {}
    /* one visible line straight away: an empty panel looked like "nothing works" */
    try {
      var b0 = spBase();
      decAdd({ mode: "SPEECH", text: "waiting for the receiver's transcript" +
               (b0 ? " (" + b0.host + ":" + b0.port + ")" : " (no receiver selected)") + " \u2026" });
    } catch (e) {}
    try { spTick(); } catch (e) {}
    _spTimer = setInterval(spTick, 3000);
  }
  function spStop() { if (_spTimer) { clearInterval(_spTimer); _spTimer = null; } }
  function spKick() { try { if (spActive()) spStart(); else spStop(); } catch (e) {} }

  var tuneDrag = { on: false, last: 0 };
  var pinch = null, pointers = {};
  function wireTuneCanvas(cv) {
    if (!cv || cv.dataset.tuned) return;
    cv.dataset.tuned = "1";
    cv.style.cursor = "crosshair";
    cv.style.touchAction = "none";        /* let us own the gestures */

    function down(ev) {
      pointers[ev.pointerId] = ev.clientX;
      try { cv.setPointerCapture(ev.pointerId); } catch (e) {}
      try { ev.preventDefault(); } catch (e) {}
      var ids = Object.keys(pointers);
      if (ids.length === 2) {             /* two fingers = zoom, not tuning */
        pinch = { d0: Math.abs(pointers[ids[0]] - pointers[ids[1]]), z0: S.zoom || 1 };
        tuneDrag.on = false;
        return;
      }
      var r = cv.getBoundingClientRect();
      /* a zero-width canvas (panel hidden mid-layout) divides by zero and would
         compute a nonsense frequency - refuse the gesture instead */
      if (!(r.width > 8)) { tuneDrag = { on: false, last: 0 }; return; }
      tuneDrag = { on: true, last: 0, x0: ev.clientX, f0: S.freq, w: r.width, moved: false };
    }

    function move(ev) {
      if (pointers[ev.pointerId] !== undefined) pointers[ev.pointerId] = ev.clientX;
      var ids = Object.keys(pointers);
      if (ids.length >= 2 && pinch) {     /* pinch: scale the zoom by the spread */
        var d = Math.abs(pointers[ids[0]] - pointers[ids[1]]);
        if (pinch.d0 > 8) {
          var z = pinch.z0 * (d / pinch.d0);
          var snapped = ZOOM_STEPS[ZOO()];
          function ZOO() {                 /* nearest tabulated zoom */
            var best = 0;
            for (var i = 1; i < ZOOM_STEPS.length; i++)
              if (Math.abs(ZOOM_STEPS[i] - z) < Math.abs(ZOOM_STEPS[best] - z)) best = i;
            return best;
          }
          /* Pinching OUT to the very floor (or below) widens the receiver profile
             instead of stopping at this profile's own bandwidth. */
          if (z < ZOOM_STEPS[0] && z < pinch.z0) {
            if (widenProfile()) { pinch.z0 = z; return; }
          }
          if (snapped !== S.zoom) setZoom(snapped);
        }
        try { ev.preventDefault(); } catch (e) {}
        return;
      }
      if (!tuneDrag.on) return;
      var dx = ev.clientX - tuneDrag.x0;
      if (!tuneDrag.moved && Math.abs(dx) < 6) return;      /* still a tap */
      tuneDrag.moved = true;
      var span = visSpan() || 1;
      /* dragginng right RAISES the dial so the needle moves right with the finger
         (fixed-picture model: the picture stays put, the needle follows the finger) */
      var hz = tuneDrag.f0 + (dx / (tuneDrag.w || 1)) * span;
      if (!isFinite(hz) || hz < 1000 || hz > 20000000000) return;   /* never tune to garbage */
      if (S.step) hz = Math.round(hz / S.step) * S.step;
      S.tuneAt = 0.5;
      /* Update the display on EVERY move so the spectrum tracks the finger; only
         the message to the radio is throttled. Throttling the display itself was
         what made the slide feel like it lagged behind the waterfall. */
      /* Update the display on EVERY move so the spectrum tracks the finger; the
         message to the radio is throttled inside setFreq (it carries its own
         throttle on setfrequency), so pass fromUser=true on every move - the radio
         retunes in REAL TIME with the finger instead of only on release. Passing
         the `due` bool made fromUser=false on most moves, which skipped the whole
         radio-retune block - the display slid but the receiver stayed put until
         finger-up. */
      setFreq(hz, true);                  /* radio follows live; retune throttled inside */
      /* The display is centred on the BAND this receiver is streaming, because that
         is where the FFT data comes from. So a swipe must not drag the display
         centre - it moves our own marker inside the band and stops at the edges.
         (Dragging the display centre here while the tune code snapped it back to
         the band made the two fight on every move: flat trace, wild jumps.)
         Sweeping out of the band used to yank the whole receiver and everyone
         else with it - use the band/profile list for that instead. */
      /* Continuous: the finger keeps going and the radio comes with it, so the
         spectrum and waterfall always show what you are listening to. No stopping
         at band edges. (Note: this moves the shared tuner, so anyone else on the
         same receiver follows your dial - that is the price of the picture
         tracking your finger.) */
      S.userTuneAt = Date.now();
      S.dragLive = true;                 /* per-client demod follows until we lift */
      scheduleDisplay();
      try { dbg("slide " + (hz / 1e6).toFixed(4) + " MHz"); } catch (e) {}
      try { ev.preventDefault(); } catch (e) {}
    }

    function up(ev, fromLeave) {
    if (pointers[ev.pointerId] !== undefined) delete pointers[ev.pointerId];
    if (Object.keys(pointers).length < 2) pinch = null;
    if (!tuneDrag.on) return;
    /* a slide that wanders off the canvas is a cancel, not a tap - otherwise
       releasing outside the waterfall jumps the frequency */
    var wasTap = !tuneDrag.moved && !fromLeave;
    tuneDrag.on = false;
    S.dragLive = false;
    if (!wasTap && S.proto !== "kiwi") {
      /* finger up: stay put on THIS client's frequency while INSIDE the delivered
         band (per-client offset - neighbours don't move). But if the dial is at /
         past the delivered-frame edge, roll the band so the waterfall keeps going
         (same edge-roll as during the drag) - release past the edge must continue,
         not clamp. */
      var centreHz = (S.center || S.freq || 0);
      var offHz2 = Math.round((S.freq||0) - centreHz);
      var atEdge = S.bw && Math.abs(offHz2) >= (S.bw / 2) * 0.94;
      if (atEdge) {
        try { send({ type: "setfrequency", params: freqParams(S.freq) }); } catch (e) {}
        try { send({ type: "dspcontrol", params: dspParams(S.freq) }); } catch (e) {}
      } else {
        /* per-client: keep the SAME offset (dspParams() would zero it = old station) */
        try { send({ type: "dspcontrol", params: dspAtOffset(offHz2) }); } catch (e) {}
      }
      S.lastFollowFreq = S.freq; S.lastFollowAt = Date.now();
    }
      if (wasTap) {                        /* a tap still jumps to that spot */
        var fav = favHitTest(cv, ev.clientX);      /* ...unless it is on a saved station */
        if (fav) {
          setMode(fav.mode || S.mode, true);
          setFreq(fav.hz, true);
          /* same reasoning as a plain tap: a saved station must actually switch the
             receiver, not just move this client's marker */
          try { send({ type: "setfrequency", params: freqParams(fav.hz) }); } catch (e) {}
          try { send({ type: "dspcontrol", params: dspParams(fav.hz) }); } catch (e) {}
          S.expectCenter = fav.hz;
          S.tuneAt = 0.5;
          try { dbg("favourite " + fav.name + " " + fmtShort(fav.hz)); } catch (e2) {}
          return;
        }
        var t = tuneFromX(cv, ev.clientX);
        if (t) {
          S.tuneAt = 0.5;
          setFreq(t.hz, true);
          /* A TAP is a deliberate "put me on THIS station", so move the receiver's
             own tuner there as well. Sending only the per-client dspcontrol offset
             left the audio on the old station until a digit was nudged (the owner's
             report) - the offset alone does not re-centre the demod on some
             receivers. Tap is a single act, not a drag, so moving the tuner is
             exactly what is wanted here: the radio switches and the frame follows. */
          try { send({ type: "setfrequency", params: freqParams(t.hz) }); } catch (e) {}
          try { send({ type: "dspcontrol", params: dspParams(t.hz) }); } catch (e) {}
          S.expectCenter = t.hz;
          try { dbg("tap " + (t.hz / 1e6).toFixed(4) + " MHz"); } catch (e) {}
          /* The station you just tapped can appear to VANISH: if the receiver rounds
             or ignores the move, the app keeps drawing the old frame anchor while
             the dial has moved, so the signal slides out of the window. Check shortly
             afterwards and force the re-anchor when it did not follow. */
          (function (want) {
            setTimeout(function () {
              if (!S.connected) return;
              var c = S.center || 0;
              if (c && Math.abs(c - want) > Math.max(1500, (S.bw || 0) * 0.30)) recentreDial();
            }, 1300);
          })(t.hz);
        }
      }
      setTimeout(function () { if (!tuneDrag.on) S.tuneAt = null; }, 1200);
    }

    cv.addEventListener("pointerdown", down);
    cv.addEventListener("pointermove", move);
    cv.addEventListener("pointerup", function (ev) { up(ev, false); });
    cv.addEventListener("pointercancel", function (ev) { up(ev, true); });
    /* hover readout: which frequency is under the mouse */
    cv.addEventListener("pointermove", function (ev) {
      if (tuneDrag.on) { hideFreqTip(); return; }
      showFreqTip(ev, cv);
    }, { passive: true });
    cv.addEventListener("pointerleave", hideFreqTip);
    cv.addEventListener("pointerdown", hideFreqTip);
    cv.addEventListener("pointerleave", function (ev) { up(ev, true); });
    cv.addEventListener("wheel", function (ev) {              /* desktop: wheel = zoom */
      try { ev.preventDefault(); } catch (e) {}
      zoomNudge(ev.deltaY < 0 ? 1 : -1);
    }, { passive: false });
  }
  function wireTune() {
    wireTuneCanvas(el("sdrWater"));
    wireTuneCanvas(el("sdrSpectrum"));
    var cbtn = el("sdrCentre");
    if (cbtn) cbtn.onclick = function () { recentreDial(); };    var rb = el("sdrRecBtn"), rp = el("sdrRecPlay"), rs2 = el("sdrRecSave"), ro = el("sdrRecOpen");
    if (ro) ro.onclick = recOpen;
    var rt = el("sdrRecTxtBtn");
    if (rt) rt.onclick = function () { try { ledFlash("sdrRecTxtBtn"); } catch (e) {} recTranscribe(); };
    try { qkBuild(); } catch (e) {}
    try { sdrDevStatusInit(); } catch (e) {}
    try { applyTopClearance(); } catch (e) {}
    if (rb) rb.onclick = function () { REC.on ? recStop() : recStart(); };
    var tb2 = el("sdrRecTrim"), ub = el("sdrRecUndo"), wv = el("sdrRecWave");
    if (tb2) tb2.onclick = function () { try { ledFlash("sdrRecTrim"); } catch (e) {} trimAuto(); };
    var rs3 = el("sdrRecRestore"), ct3 = el("sdrRecCut");
    if (rs3) rs3.onclick = function () { try { ledFlash("sdrRecRestore"); } catch (e) {} trimSelection(+1); };
    if (ct3) ct3.onclick = function () { try { ledFlash("sdrRecCut"); } catch (e) {} trimSelection(-1); };
    if (ub) ub.onclick = function () { try { ledFlash("sdrRecUndo"); } catch (e) {} trimUndo(); };
    if (wv) {
      wv.style.touchAction = "none";
      wv.addEventListener("pointerdown", trimPointerDown);
      wv.addEventListener("pointermove", trimPointerMove);
      wv.addEventListener("pointerup", trimPointerUp);
      wv.addEventListener("pointercancel", function () { TRIMSEL.drag = false; });
      window.addEventListener("resize", function () { try { trimDraw(); } catch (e) {} });
    }
    if (rp) rp.onclick = recPlay;
    var pp = el("sdrRecPause"), bk = el("sdrRecBack"), fw = el("sdrRecFwd"), sp2 = el("sdrRecStop");
    if (pp) pp.onclick = recPauseToggle;
    if (bk) bk.onclick = function () { recSeek(-5); };
    if (fw) fw.onclick = function () { recSeek(5); };
    if (sp2) sp2.onclick = function () { recStopPlay(); try { ledFlash("sdrRecStop"); } catch (e) {} };
    var tc = el("sdrTxtCopy"), ts = el("sdrTxtShare"), tx = el("sdrTxtClear");
    if (tc) tc.onclick = recTxtCopy;
    if (ts) ts.onclick = recTxtShare;
    if (tx) tx.onclick = function () { try { ledFlash("sdrTxtClear"); } catch (e) {} recTxtHide(); };
    var cl = el("sdrRecClear");
    if (cl) cl.onclick = function () { try { ledFlash("sdrRecClear"); } catch (e) {} recClear(); };
    if (rs2) rs2.onclick = recSave;
    try { recPaint(); } catch (e) {}
    if (!recAttach()) { setTimeout(recAttach, 400); setTimeout(recAttach, 1500); }
    window.addEventListener("scroll", hideFreqTip, true);
    wireZoomUI();
    wireWfUI();
    wireRds();
    wireFavs();
    wireAudioHintUI();
    try { setConnBtn(!!S.connected); } catch (e) {}   /* "Power" from the first paint */
    buildSmeterScale();
    wireBand();
    buildBandPicker();
    moveMenuButton();
    setTimeout(buildSmeterScale, 400);
    wireAudioUnlock();
    wireFit();
  }

  /* zoom buttons, injected next to the scale so no markup has to change */
  function wireZoomUI() {
    if (el("sdrZoomRow")) { setZoom(S.zoom, true); return; }
    var scale = null;
    ["sdrScaleR", "sdrScaleL"].some(function (id) {
      var e2 = el(id);
      if (e2 && e2.parentNode) { scale = e2.parentNode; return true; }
      return false;
    });
    if (!scale) return;
    var row = document.createElement("div");
    row.id = "sdrZoomRow";
    row.setAttribute("style", "display:flex;align-items:center;gap:6px;margin:2px 0 4px;" +
                              "justify-content:center;font-size:11px;color:#8b98a8;");
    row.innerHTML = '<button type="button" class="mini" id="sdrZoomOut" title="zoom out">\u2212</button>' +
                    '<span id="sdrSpanLbl" style="min-width:62px;text-align:center;color:#8b98a8">span</span>' +
                    '<span id="sdrZoomVal" style="min-width:28px;text-align:center;color:#00e5ff;font-weight:700">\u00d71</span>' +
                    '<button type="button" class="mini" id="sdrZoomIn" title="zoom in">+</button>' +
                    '<button type="button" class="mini" id="sdrZoomRst" title="zoom out fully">\u27f2</button>' +
                    '<span style="opacity:.75">tap = jump &middot; slide = fine tune</span>';
    scale.parentNode.insertBefore(row, scale.nextSibling);
    var zo = el("sdrZoomOut"), zi = el("sdrZoomIn"), zr = el("sdrZoomRst");
    if (zo) zo.onclick = function () { zoomNudge(-1); };
    if (zi) zi.onclick = function () { zoomNudge(1); };
    if (zr) zr.onclick = function () { setZoom(1); };
    setZoom(S.zoom, true);
  }

  /* ============================================== waterfall level / colour controls
     Injected into the menu sheet at runtime so no markup has to change. The window
     is shared by the spectrum and the waterfall (same dB scale). */
  function wfShowLevels() {
    var rd = el("sdrWfVal");
    if (rd) rd.textContent = Math.round(S.wfMin) + " \u2192 " + Math.round(S.wfMax) + " dB";
  }
  function wfLockGet(key) { try { var o = JSON.parse(localStorage.getItem("sdr_wfuser_rx") || "{}"); return (key && o[key]) ? o[key] : null; } catch (e) { return null; } }
  function wfLockPut(key, on, min, max) { try { var o = JSON.parse(localStorage.getItem("sdr_wfuser_rx") || "{}") || {}; if (on) o[key] = { min: +min, max: +max }; else delete o[key]; localStorage.setItem("sdr_wfuser_rx", JSON.stringify(o)); } catch (e) {} }
  function wfSet(min, max, byUser) {
    if (min !== undefined && min !== null) S.wfMin = +min;
    if (max !== undefined && max !== null) S.wfMax = +max;
    if (S.wfMax - S.wfMin < 6) S.wfMax = S.wfMin + 6;      /* never collapse the window */
    if (byUser) {
      S.wfUser = true;
      S.wfAuto = false;             /* a hand-set window wins over the follower */
      try { var _ac = el("sdrWfAutoLvl"); if (_ac) _ac.checked = false; } catch (e) {}
      S.wfTouchAt = Date.now();      /* hands off the auto-refit while he is adjusting */
      try { wfLockPut(calRxKey(), true, S.wfMin, S.wfMax); } catch (e) {}   /* lock THIS receiver only */
    }
    /* (global wfmin/wfmax persistence retired: windows are per-receiver now) */
    var a = el("sdrWfMin"), b = el("sdrWfMax");
    if (a) a.value = String(Math.round(S.wfMin));
    if (b) b.value = String(Math.round(S.wfMax));
    wfShowLevels();
    redrawLast();
  }
  /* fit the window to what is actually arriving (5th-95th percentile of the frame) */
  /* Coarse 3 dB histogram -> 20th percentile = the band noise floor. A percentile is
     used instead of the mean so signals (a few bins) cannot drag the floor up. */
  function nfEstimate(f) {
    if (!f || !f.length) return null;
    var lo = -160, step = 3, hist = new Int32Array(64), tot = 0, i, v, b;
    for (i = 0; i < f.length; i++) {
      v = f[i];
      if (!isFinite(v)) continue;
      b = Math.floor((v - lo) / step);
      if (b < 0) b = 0; if (b > 63) b = 63;
      hist[b]++; tot++;
    }
    if (tot < 8) return null;
    var want = tot * 0.20, acc = 0;
    for (b = 0; b < 64; b++) { acc += hist[b]; if (acc >= want) return lo + (b + 0.5) * step; }
    return lo + 32 * step;
  }
  /* Keep the spectrum window anchored to the live noise floor, so an empty band
     draws its trace at the BOTTOM of the plot (S0-S1) instead of floating mid-screen
     like an S7 signal. 60 dB of span above the floor covers S0 -> S9+6. */
  /* Peak level of the tuned signal taken from the FFT itself.
     The receiver's own "smeter" message is measured on the DEMODULATED AUDIO, i.e.
     AFTER its AGC. AGC does exactly what it is for - it holds loud signals back -
     so a station 60 dB above the noise floor arrives at the meter as maybe 30 dB.
     That is why the spectrum (a true RF measurement) showed a big signal while the
     needle sat at +30. Reading the peak bin around the dial gives a level that does
     not depend on the audio AGC, so the needle and the plot finally agree. */
  function fftPeakDb() {
    var f = S.lastFft;
    if (!f || !f.length) return null;
    var n = f.length;
    var c = S.drawC || S.center || 0;
    var bw = S.bw || 0;
    var dial = S.freq || 0;
    if (!c || !bw || !dial) return null;
    var halfWin = 3000;                       /* +/-3 kHz around the dial */
    var base = c - bw / 2;
    var lo = Math.round((dial - halfWin - base) / bw * n);
    var hi = Math.round((dial + halfWin - base) / bw * n);
    if (lo < 0) lo = 0;
    if (hi > n - 1) hi = n - 1;
    if (hi < lo) return null;
    var mx = -Infinity;
    for (var i = lo; i <= hi; i++) { var v = f[i]; if (isFinite(v) && v > mx) mx = v; }
    return isFinite(mx) ? mx : null;
  }
  function nfFollow(f) {
    if (S.wfAuto === false) return;
    var nf = nfEstimate(f);
    if (nf === null) return;
    if (S._nf === undefined || S._nf === null) S._nf = nf;
    else S._nf += (nf - S._nf) * 0.12;                 /* slow: no pumping */
    /* Until he calibrates by hand, the noise floor defines S0. The receiver only
       reports RELATIVE dBFS, so without this the meter has no true zero: an empty
       band was showing S6-S7 and a strong signal showed S9+48. The floor is measured
       here anyway, so use it as the reference. Pressing Set S0 or moving the cal
       slider sets smCalManual and this stops touching his setting. */
    if (!S.smNative && !S.smRxCal && !S.smCalManual && !calGet(S.calKey || calRxKey())) {
      var wantOff = Math.round(DB_S0 - S._nf);
      if (wantOff > -120 && wantOff < 0 && wantOff !== S.smeterOffset) {
        S.smeterOffset = wantOff;
        try { var _o = el("sdrOffset"); if (_o) _o.value = String(wantOff); } catch (e) {}
      }
    }
    var lo = Math.round(S._nf - 4), hi = lo + 60;
    /* only re-fit when the floor really moved, so the plot does not twitch */
    if (!S.wfFromRx && (Math.abs(lo - S.wfMin) > 3 || Math.abs(hi - S.wfMax) > 6)) wfSet(lo, hi, false);
  }
  function wfAuto() {
    var f = S.lastFft;
    if (!f || !f.length) { status("Auto needs a live signal first."); return; }
    var arr = [];
    for (var i = 0; i < f.length; i++) if (isFinite(f[i])) arr.push(f[i]);
    if (arr.length < 8) { status("Auto needs a live signal first."); return; }
    arr.sort(function (a2, b2) { return a2 - b2; });
    var clamp = function (v) { return v < -150 ? -150 : (v > 0 ? 0 : v); };
    var lo = clamp(arr[Math.floor(arr.length * 0.05)] - 3);
    var hi = clamp(arr[Math.floor(arr.length * 0.95)] + 6);
    if (hi - lo < 10) hi = lo + 10;                 /* keep the window usable */
    wfSet(lo, hi, true);
  }
  function wireWfUI() {
    if (el("sdrWfRow")) { wfShowLevels(); return; }
    var sheet = el("sdrSheet");
    /* build into the front SDR page (moved up above the squelch slider) */
    var hostHost = el("sdrView");
    if (!sheet && !hostHost) return;
    var host = document.createElement("div");
    host.id = "sdrWfRow";
    host.innerHTML = '<div class="sdr-row"><label>Waterfall floor</label>' +
                     '<input id="sdrWfMin" type="range" min="-140" max="-40" value="-88"></div>' +
                     '<div class="sdr-row"><label>Waterfall top</label>' +
                     '<input id="sdrWfMax" type="range" min="-80" max="0" value="-20"></div>' +
                     '<div class="sdr-row"><label id="sdrWfVal" style="font-weight:600;color:#00e5ff">\u2014</label>' +
                     '<span style="display:flex;gap:6px">' +
                     '<label style="display:flex;align-items:center;gap:3px;font-size:11px;white-space:nowrap"><input id="sdrWfAutoLvl" type="checkbox" style="width:16px;height:16px">Auto level</label>' +
                     '<button type="button" class="mini" id="sdrWfAuto">Auto</button>' +
                     '<button type="button" class="mini" id="sdrWfRst">Reset</button></span></div>';
    var bands = el("sdrBands");
    /* put the waterfall block on the FRONT SDR page; the scan-anchor logic below
       (in sdrLiveAlways) will tuck it between the scan bar and the squelch row. */
    if (hostHost) hostHost.appendChild(host);
    else if (bands && bands.parentNode === sheet) sheet.insertBefore(host, bands);
    else sheet.appendChild(host);
    var a = el("sdrWfMin"), b = el("sdrWfMax");
    if (a) a.oninput = function () { wfSet(a.value, undefined, true); };
    if (b) b.oninput = function () { wfSet(undefined, b.value, true); };
    var au = el("sdrWfAuto"); if (au) au.onclick = wfAuto;
    /* Auto level: keep the window glued to the noise floor (default ON, because a
       floating floor is what made an empty antenna look like S6-S7). */
    var auLvl = el("sdrWfAutoLvl");
    if (S.wfAuto === undefined) {
      try { S.wfAuto = (localStorage.getItem("sdr_wfautolvl") !== "0"); } catch (e) { S.wfAuto = true; }
    }
    if (auLvl) {
      auLvl.checked = (S.wfAuto !== false);
      auLvl.onchange = function () {
        S.wfAuto = !!auLvl.checked;
        try { localStorage.setItem("sdr_wfautolvl", S.wfAuto ? "1" : "0"); } catch (e) {}
        if (S.wfAuto) { S._nf = null; if (S.lastFft) nfFollow(S.lastFft); }
        logW("info", "Spectrum auto level " + (S.wfAuto ? "ON (follows the noise floor)" : "OFF"), "sdr");
      };
    }
    var rs = el("sdrWfRst"); if (rs) rs.onclick = function () { S.wfUser = false;
      try { localStorage.removeItem("sdr_wfuser"); } catch (e) {}
      wfSet(S.wfRxMin !== undefined ? S.wfRxMin : -110, S.wfRxMax !== undefined ? S.wfRxMax : -32, false); if (S.wfRxMin !== undefined) S.wfFromRx = true; try { wfLockPut(calRxKey(), false); } catch (e) {}
      /* Reset also returns the S-meter calibration to the universal S9 = -73 dBm
         reference (the value that matches other hams' meters). The owner picked the
         waterfall floor -110 / top -32; -73 is used instead of -32 for the S-meter
         because -32 dBm would read S9 far too hot (S9+41) and move the meter away
         from the standard. Change to -32 here if a device-specific calibration is wanted. */
      S.smCalManual = false; try { calForget(S.calKey || calRxKey()); } catch (e) {}
      var off = el("sdrOffset"); if (off) off.value = String(S.smeterOffset);
      try { drawSmeter(); } catch (e) {}
      try { drawCalRule(); } catch (e) {}
    };
    wfSet(S.wfMin, S.wfMax, S.wfUser);
  }

  /* ============================================== BAND PICKER (inside the spectrum box)
     A small drop-down in the spectrum's top-left corner that jumps straight to a band.
     It reuses the app's own BANDS table and bandName() helper - no second list to
     keep in sync. Short labels ("11m"), no descriptions, exactly like the reference. */
  function shortBand(hz) {
    var n = "";
    try { n = bandName(hz) || ""; } catch (e) { n = ""; }
    if (!n) return "band";
    var m = n.match(/(\d+\s*m|\d+\s*cm)/i);
    return m ? m[1].replace(/\s+/g, "") : n;
  }
  function bandPickerHost() {
    var sp = el("sdrSpectrum");
    if (!sp || !sp.parentNode) return null;
    var wrap = el("sdrSpecWrap");
    if (!wrap) {                                  /* wrap the canvas so the popup can hang off it */
      wrap = document.createElement("div");
      wrap.id = "sdrSpecWrap";
      wrap.setAttribute("style", "position:relative;width:100%;line-height:0");
      sp.parentNode.insertBefore(wrap, sp);
      wrap.appendChild(sp);
    }
    /* The button used to FLOAT on top of the canvas. A swipe that started near the
       top-left landed on it, opened the band list, and then the very same swipe
       picked whichever band was under your finger - which is exactly how the app
       "threw you back to 12 metres" and then refused to move any further.
       It now lives in its own little row ABOVE the canvas, where a swipe over the
       spectrum can never reach it. */
    var bar = el("sdrBandBar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "sdrBandBar";
      bar.setAttribute("style", "position:relative;width:100%;line-height:0;height:17px;text-align:left");
      sp.parentNode.insertBefore(bar, sp);         /* directly above the spectrum */
    }
    return bar;
  }
  function buildBandPicker() {
    var wrap = bandPickerHost();
    if (!wrap || el("sdrBandBtn")) return;
    var btn = document.createElement("button");
    btn.id = "sdrBandBtn";
    btn.type = "button";
    btn.setAttribute("style", "position:absolute;left:0;top:1px;z-index:1;margin:0;" +
      "padding:0 7px;border:1px solid #2ee6d6;border-radius:4px;background:rgba(8,38,45,.92);" +
      "color:#7ff5ea;font:600 11px/1.5 monospace;cursor:pointer;line-height:1.4");
    btn.textContent = shortBand(S.freq);
    btn.title = "switch band";
    var list = document.createElement("div");
    list.id = "sdrBandList";
    list.setAttribute("style", "position:absolute;left:0;top:17px;z-index:6;display:none;" +
      "background:rgba(6,18,24,.97);border:1px solid #2ee6d6;border-radius:6px;padding:4px;" +
      "max-height:300px;min-width:190px;overflow:auto;box-shadow:0 6px 18px rgba(0,0,0,.5)");
    BANDS.forEach(function (b) {
      var it = document.createElement("button");
      it.type = "button";
      it.setAttribute("style", "display:block;width:100%;margin:1px 0;padding:2px 10px;text-align:left;" +
        "border:0;border-radius:4px;background:transparent;color:#cfe9ee;font:600 11px/1.6 monospace;" +
        "cursor:pointer");
      it.textContent = b[0];
      it.dataset.hz = String(b[1]);
      it.onclick = function (ev) {
        try { ev.stopPropagation(); } catch (e) {}
        var f = +it.dataset.hz;
        if (isFinite(f)) {
          S.visCenter = f;                 /* the display follows the band immediately */
          S.userTuneAt = Date.now();
          setFreq(f, true);
          scheduleDisplay();
        }
        list.style.display = "none";
        dbg.bandPick = { chose: it.textContent, hz: f };
      };
      list.appendChild(it);
    });
    /* ---- beacons (same list, own heading, tuned in their native mode) ---- */
    (function () {
      function mk(txt, style, fn) {
        var b = document.createElement("button");
        b.type = "button";
        b.setAttribute("style", "display:block;width:100%;margin:1px 0;padding:2px 10px;text-align:left;" +
          "border:0;border-radius:4px;background:transparent;cursor:pointer;" + style);
        b.textContent = txt;
        if (fn) b.onclick = fn;
        list.appendChild(b);
        return b;
      }
      mk("\u26a1 beacons 11m / 10m", "color:#ffcf6b;font:700 10px/1.9 monospace;letter-spacing:.6px;opacity:.9", null);
      BEACONS.forEach(function (bz) {
        var it = mk(bz[0], "color:#ffe0a3;font:600 11px/1.6 monospace", null);
        it.dataset.hz = String(bz[1]);
        it.dataset.mode = bz[2];
        it.onclick = function (ev) {
          try { ev.stopPropagation(); } catch (e) {}
          var f = +it.dataset.hz, m = it.dataset.mode;
          try { if (typeof setMode === "function") setMode(m, true); } catch (e) {}
          if (isFinite(f)) {
            S.visCenter = f;
            S.userTuneAt = Date.now();
            setFreq(f, true);
            scheduleDisplay();
          }
          list.style.display = "none";
          dbg.bandPick = { beacon: it.textContent, hz: f, mode: m };
        };
      });
    })();
    function closeList() { list.style.display = "none"; }
    function openList() { list.style.display = "block"; dbg.bandListOpen = true; }
    /* the button must never start a tune drag on the spectrum underneath */
    btn.addEventListener("pointerdown", function (ev) {
      ev.stopPropagation(); ev.preventDefault();
    }, true);
    btn.onclick = function (ev) {
      try { ev.stopPropagation(); } catch (e) {}
      if (list.style.display === "block") closeList(); else openList();
    };
    list.addEventListener("pointerdown", function (ev) { ev.stopPropagation(); }, true);
    /* Swipe-over-dismiss used to fire on ANY touch move with pointerType "touch",
       so on Android the instant you moved a finger to SCROLL the list (to reach the
       bands below the 180px cutoff) it closed underneath you - that is why the band
       menu on a phone looked truncated around 17m and a tap never registered. Only
       dismiss on a drag OUTSIDE the list; a gesture over the list itself scrolls/taps
       normally. The button now lives in its own row above the canvas, so a spectrum
       swipe can't wander into the list anyway. */
    wrap.addEventListener("pointermove", function (ev) {
      if (list.style.display !== "block") return;
      if (list.contains(ev.target) || btn.contains(ev.target)) return;
      if (ev.buttons !== 0) closeList();
    }, true);
    /* a capture-phase document handler runs BEFORE the list's own handler, so without
       this test it closed the list on the very tap that was choosing a band */
    document.addEventListener("pointerdown", function (ev) {
      if (btn.contains(ev.target) || list.contains(ev.target)) return;
      closeList();
    }, true);
    wrap.appendChild(btn);
    wrap.appendChild(list);
    dbg.bandPicker = { bands: BANDS.length, label: btn.textContent };
  }
  function updateBandLabel() {
    var b = el("sdrBandBtn");
    if (b) { b.textContent = shortBand(S.freq); dbg.bandPicker = { bands: BANDS.length, label: b.textContent }; }
  }

  /* ============================================== frequency ruler
     Ticks + labels across the visible span, so you can read where a signal is
     instead of only seeing the two end values in the corners. */
  function niceStepFor(spanHz, want) {
    var raw = spanHz / Math.max(1, want);
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var cands = [1 * pow, 2 * pow, 5 * pow, 10 * pow];
    for (var i = 0; i < cands.length; i++) if (cands[i] >= raw) return cands[i];
    return cands[cands.length - 1];
  }
  /* ============================================== frequency favourites
     Save whatever station you are listening to, keep it marked on the spectrum and
     waterfall, and tap the marker to jump back. Device-local; a separate key from
     the app's own station favourites (wr_favs) so the two never collide. */
  var FAV_KEY = "sdr_favs";
  /* Saved favourites can rot: an entry written while no frequency was known
     stores hz = null, and a null frequency can never be matched again - so the
     row showed as a bare star and its delete/tick/rename buttons did nothing.
     Repair on every read: drop what has no usable frequency, give nameless
     entries a real label, and collapse duplicates. */
  function favSanitise(raw) {
    var out = [], seen = {}, changed = false;
    for (var i = 0; i < raw.length; i++) {
      var f = raw[i] || {};
      var hz = Number(f.hz);
      if (!isFinite(hz) || hz <= 0) { hz = Number(f.f) || Number(f.freq) || 0; }
      if (!isFinite(hz) || hz <= 0) { changed = true; continue; }      /* unusable */
      var name = String(f.name == null ? "" : f.name).replace(/\s+/g, " ").trim();
      if (!name || /^NaN/i.test(name) || name === "undefined") {
        name = fmtShort(hz); changed = true;
      }
      var mode = String(f.mode || "AM").toLowerCase();
      var key = Math.round(hz) + "|" + mode;
      if (seen[key]) { changed = true; continue; }                      /* duplicate */
      seen[key] = 1;
      var o = { hz: Math.round(hz), name: name, mode: mode, t: f.t || Date.now() };
      if (f.scan === false) o.scan = false;
      if (f.grp) o.grp = f.grp;
      out.push(o);
    }
    return { list: out, changed: changed };
  }
  /* One-time repair for a name clash: the receiver-favourites code further down
     used to redeclare FAV_KEY/favList, so every frequency saved since then was
     written into "sdr_fav_recv" and the frequency list read receiver records -
     rows with no frequency, whose delete/rename buttons could never match.
     Move the frequency records back where they belong. */
  var _favMigrated = false;
  function migrateRecvMix() {
    if (_favMigrated) return;
    _favMigrated = true;
    try {
      var raw = JSON.parse(localStorage.getItem("sdr_fav_recv") || "[]");
      if (!Array.isArray(raw) || !raw.length) return;
      var keep = [], moved = [];
      raw.forEach(function (e) {
        if (!e) return;
        if (e.u) keep.push(e);                                    /* real receiver favourite */
        else if (e.hz || e.f || e.name || e.mode) moved.push(e);   /* frequency favourite, wrong key */
      });
      if (!moved.length) return;
      var cur = [];
      try { cur = JSON.parse(localStorage.getItem("sdr_favs") || "[]"); } catch (e) {}
      if (!Array.isArray(cur)) cur = [];
      var fixed = favSanitise(cur.concat(moved));
      try { localStorage.setItem("sdr_favs", JSON.stringify(fixed.list.slice(0, 60))); } catch (e) {}
      try { localStorage.setItem("sdr_fav_recv", JSON.stringify(keep.slice(0, 60))); } catch (e) {}
    } catch (e) {}
  }
  function favList() {
    migrateRecvMix();
    var raw = [];
    try {
      var a = JSON.parse(localStorage.getItem(FAV_KEY) || "[]");
      raw = Array.isArray(a) ? a : [];
    } catch (e) { raw = []; }
    var fixed = favSanitise(raw);
    if (fixed.changed) {
      try { localStorage.setItem(FAV_KEY, JSON.stringify(fixed.list.slice(0, 60))); } catch (e) {}
    }
    return fixed.list;
  }
  function favStore(l) {
    try { localStorage.setItem(FAV_KEY, JSON.stringify(l.slice(0, 60))); } catch (e) {}
    favBadge();
    redrawLast();
  }
  function favFind(hz, mode) {
    var l = favList(), m = String(mode || S.mode).toLowerCase();   /* modes must compare case-insensitively */
    for (var i = 0; i < l.length; i++)
      if (Math.abs(l[i].hz - hz) < 500 && String(l[i].mode || "").toLowerCase() === m) return { i: i, f: l[i] };
    return null;
  }
  function favAdd(hz, name, mode) {
    var l = favList(), m = String(mode || S.mode).toLowerCase();
    var n = Math.round(Number(hz));
    if (!isFinite(n) || n <= 0) {
      /* fall back to whatever the receiver is actually showing */
      n = Math.round(Number(S.freq) || Number(frameHz()) || 0);
    }
    if (!isFinite(n) || n <= 0) {
      try { if (window.toast) window.toast("No frequency to save yet"); } catch (e) {}
      return false;
    }
    var hit = favFind(n, m);
    if (hit) { if (name) hit.f.name = name; }
    else {
      var clean = String(name == null ? "" : name).trim();
      if (!clean || /^NaN/i.test(clean)) clean = fmtShort(n);
      l.push({ hz: n, name: clean, mode: m, t: Date.now() });
    }
    favStore(l);
    return true;
  }
  function favRemove(hz, mode) {
    var l = favList();
    var hit = favFind(hz, mode);
    if (hit) { l.splice(hit.i, 1); favStore(l); return; }
    /* unmatched: remove the first entry carrying that raw value, so a broken
       row can still be cleared by its ✕ button */
    var want = Number(hz);
    for (var i = 0; i < l.length; i++) {
      if (Number(l[i].hz) === want) { l.splice(i, 1); favStore(l); return; }
    }
  }
  function favBadge() { try { buildFavStar(); favStarSync(); } catch (e) {}
    var l = favList(), here = favFind(S.freq, S.mode);
    var b = el("sdrFavBtn"), o = el("sdrFavOpen");
    if (b) {
      b.textContent = here ? "\u2605 Saved" : "\u2606 Save";
      b.classList.toggle("on", !!here);
    }
    if (o) {
      o.textContent = "\u2605 " + l.length;
      o.classList.toggle("on", l.length > 0);
    }
  }
  /* markers: a gold line at each saved frequency, named on the spectrum */
  function favX(hz, W) {
    var span = visSpan();
    /* map from the VISIBLE centre (not S.center): the trace follows the finger, so a marker
       pinned to the receiver's centre visibly chased the drag and then snapped forward */
    var c = frameHz();
    if (!span || !c) return null;
    var lo = c - span / 2;
    if (hz < lo || hz > lo + span) return null;
    return ((hz - lo) / span) * W;
  }
  function drawFavs(g, W, H, named) {
    var l = favList();
    if (!l.length || !g) return;
    g.save();
    g.font = "700 10px ui-monospace, Menlo, Consolas, monospace";
    g.textAlign = "left";
    g.textBaseline = "top";
    for (var i = 0; i < l.length; i++) {
      var x = favX(l[i].hz, W);
      if (x === null || x < 3 || x > W - 3) continue;
      g.strokeStyle = "#ffd166";
      g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, H); g.stroke();
      if (named) {
        var lbl = "\u2605 " + String(l[i].name || "").slice(0, 14);
        var tw = g.measureText(lbl).width;
        var bx = Math.max(2, Math.min(W - tw - 4, x + 3));
        g.fillStyle = "rgba(0,0,0,.6)";
        g.fillRect(bx - 1, 1, tw + 4, 11);
        g.fillStyle = "#ffd166";
        g.fillText(lbl, bx + 1, 1.5);
      } else {
        g.fillStyle = "#ffd166";
        g.fillRect(x - 2, 0, 5, 3);
      }
    }
    g.restore();
  }
  /* tapping near a marker beats the normal tune-to-tap */
  function favHitTest(cv, clientX) {
    var l = favList();
    if (!l.length) return null;
    var r = cv.getBoundingClientRect();
    if (!r.width) return null;
    var best = null, bd = 15;
    for (var i = 0; i < l.length; i++) {
      var x = favX(l[i].hz, r.width);
      if (x === null) continue;
      var d = Math.abs(x - (clientX - r.left));
      if (d < bd) { bd = d; best = l[i]; }
    }
    return best;
  }
  function favRender() {
    var box = el("sdrFavList");
    if (!box) return;
    var l = favList();
    /* materialise the default bank on favourites that never had one, so renaming that bank
       carries them with it (otherwise they silently follow "whatever bank is first") */
    var _mig = false;
    l.forEach(function (f) { if (!f.grp) { f.grp = favGroupName(f); _mig = true; } });
    if (_mig) favStore(l);
    var body = el("sdrFavBody");
    if (!body) {
      box.innerHTML = '<div class="fav-head"></div><div id="sdrFavBody"></div>';
      body = el("sdrFavBody");
    }
    var head = box.querySelector(".fav-head");
    if (head) {
      var scanN = l.filter(function (x) { return x.scan !== false; }).length;
      head.innerHTML = '<b>\u2605 Favourites</b><small>' + l.length + ' saved \u00b7 ' + scanN + ' scanning</small>' +
        '<button type="button" class="mini" id="sdrFavAll">ALL</button>' +
        '<button type="button" class="mini" id="sdrFavNone">NONE</button>' +
        '<button type="button" class="mini" id="sdrFavClose2">\u2715</button>';
      var ba = el("sdrFavAll"), bn = el("sdrFavNone"), bc = el("sdrFavClose2");
      if (ba) ba.onclick = function (ev) { ev.stopPropagation(); favAll(true); };
      if (bn) bn.onclick = function (ev) { ev.stopPropagation(); favAll(false); };
      if (bc) bc.onclick = function (ev) { ev.stopPropagation(); favClose(); };
    }
    if (!l.length) body.innerHTML = '<div class="fav-empty">No saved stations yet. Tune something, then tap \u2606 Save (bottom row).</div>';
    else body.innerHTML = l.slice().sort(function (a, b) { return a.hz - b.hz; }).map(function (f, i) {
      return '<div class="fav-row" data-hz="' + f.hz + '" data-mode="' + (f.mode || "") + '">' +
             '<span class="fav-name">\u2605 ' + String(f.name || "").replace(/</g, "&lt;") + '</span>' +
             '<span class="fav-freq">' + fmtShort(f.hz) + " " + String(f.mode || "").toUpperCase() + '</span>' +
             '<button type="button" class="fav-check' + ((f.scan === false) ? "" : " on") + '" ' +
                    'data-hz="' + f.hz + '" data-mode="' + String(f.mode || "") + '" ' +
                    'title="tick to include in the scanner">' + ((f.scan === false) ? "\u2610" : "\u2611") + '</button>' +
             '<button type="button" class="fav-edit" data-hz="' + f.hz + '" data-mode="' + String(f.mode || "") + '" title="rename">\u270e</button>' +
             '<button type="button" class="fav-grp" data-hz="' + f.hz + '" data-mode="' + String(f.mode || "") + '" title="bank">' + favGroupName(f).replace(/</g, "&lt;") + '</button>' +
             '<button type="button" class="mini fav-x" data-hz="' + f.hz + '" data-mode="' + String(f.mode || "") + '">\u2715</button></div>';
    }).join("");
    try { fitFavList(); } catch (e) {}
    box.querySelectorAll(".fav-row").forEach(function (row) {
      row.onclick = function (ev) {
        if (ev.target.classList.contains("fav-x") || ev.target.classList.contains("fav-check") ||
            ev.target.classList.contains("fav-edit") || ev.target.classList.contains("fav-grp")) return;
        setMode(row.dataset.mode || S.mode, true);
        setFreq(+row.dataset.hz, true);
        favClose();
      };
    });
    box.querySelectorAll(".fav-edit").forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        var hit = favFind(+b.dataset.hz, b.dataset.mode);
        if (!hit) return;
        var cur = (favList()[hit.i] || {}).name || fmtShort(hit.f.hz);
        var n = window.prompt("Name for " + fmtShort(hit.f.hz) + " " + String(hit.f.mode || "").toUpperCase(), cur);
        if (n === null) return;
        renameFav(+b.dataset.hz, b.dataset.mode, n);
      };
    });
    box.querySelectorAll(".fav-grp").forEach(function (b) {
      b.onclick = function (ev) { ev.stopPropagation(); grpSheetOpen("assign", +b.dataset.hz, b.dataset.mode); };
    });
    box.querySelectorAll(".fav-check").forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        var l2 = favList();
        var hit = favFind(+b.dataset.hz, b.dataset.mode);   /* match by freq+mode, never by index */
        if (!hit) return;
        l2[hit.i].scan = (l2[hit.i].scan === false);        /* toggle: missing means "scan" */
        favStore(l2);
        var was = SCAN.on;
        if (was) scanStop();
        favRender();
        if (was) scanStart();
      };
    });
    box.querySelectorAll(".fav-x").forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        /* identify the favourite by FREQUENCY+mode. The rows are displayed sorted by frequency, so
           a list index points at a DIFFERENT favourite than the row tapped - which is why deleting
           asked for confirmation, said yes, and then appeared to do nothing (splice at NaN). */
        var hit = favFind(+b.dataset.hz, b.dataset.mode);
        if (!hit) return;
        var l2 = favList();
        var name = (l2[hit.i] || {}).name || fmtShort(+b.dataset.hz);
        if (window.confirm("Delete " + name + " from favourites?")) {
          l2.splice(hit.i, 1);
          favStore(l2);
          var was = SCAN.on; if (was) scanStop();
          favRender();
          if (was) scanStart();
        }
      };
    });
  }
  function favAll(on) {
    var l = favList();
    l.forEach(function (f) { if (on) delete f.scan; else f.scan = false; });
    favStore(l);
    var was = SCAN.on; if (was) scanStop();
    favRender();
    if (was) scanStart();
  }
  function favOpen() {
    var box = el("sdrFavList");
    if (!box) return;
    favRender();
    box.classList.toggle("hide");
    try { fitFavList(); } catch (e) {}
  }
  function favClose() { var b = el("sdrFavList"); if (b) b.classList.add("hide"); }
  function favSaveRow(show) {
    var row = el("sdrFavRow");
    if (!row) return;
    if (!show) { row.classList.add("hide"); return; }
    var inp = el("sdrFavName");
    if (inp) {
      var hint = (S.rds && S.rds.ps ? S.rds.ps + " " : "") + fmtShort(S.freq) + " " + String(S.mode).toUpperCase();
      inp.value = hint;
    }
    row.classList.remove("hide");
    if (inp) { try { inp.focus(); inp.select(); } catch (e) {} }
  }
  /* ================================================= fit the page to the screen
     #sdrView is a flex column that scrolls internally and whose children never
     shrink (`#sdrView > *{flex:0 0 auto}`), so it ALWAYS scrolled. The two canvases
     now absorb whatever height is left after the fixed rows, so frequency, modes,
     spectrum, waterfall, S-meter and status are all on screen at once - and nobody
     has to reach past the waterfall to scroll, which is how people re-tune by accident. */
  function sdrSpace() {
    var view = document.querySelector("#sdrView");
    if (!view) return null;
    var r = view.getBoundingClientRect();
    var cs = getComputedStyle(view);
    var pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    var room = (r.height > 150) ? r.height : ((window.innerHeight || 600) - r.top);
    return room - pad - 2;      /* the panel's own height is the area we must fill */
  }
  /* How tall is the app's own top bar on THIS device? The panel used a hard-coded 55px
     spacer, which left the receiver row jammed against the header on phones (the buttons
     nearly touching the clock) and squeezed the receiver list. Measure the real chrome:
     the tallest fixed/sticky element pinned to the top of the viewport that is not ours. */
  function topChromeBottom() {
    /* Chrome height = the LOWEST bottom edge of anything pinned to the top:
       the #top bar (minus its search overlay when open) or a fixed banner
       such as the weather alert. Measure bottoms, not heights, and never
       short-circuit on #top alone - on phones the bar can sit below a
       safe-area inset and grow after the first measure. */
    var chrome = 0;
    var el2 = document.getElementById("top");
    if (el2 && el2.offsetHeight > 0) {
      var hb = el2.getBoundingClientRect().bottom;
      var res = document.getElementById("results");
      if (res && res.offsetHeight > 0) hb -= res.getBoundingClientRect().height;
      if (hb > chrome) chrome = hb;
    }
    var all;
    try { all = document.querySelectorAll("body *"); } catch (e) { return Math.min(320, chrome); }
    for (var i = 0; i < all.length; i++) {
      var e = all[i];
      if (e.id === "sdrView" || (e.closest && e.closest("#sdrView"))) continue;
      var cs;
      try { cs = getComputedStyle(e); } catch (e2) { continue; }
      if (cs.position !== "fixed" && cs.position !== "sticky") continue;
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      if (!e.offsetHeight || e.offsetHeight > 320) continue;
      var r = e.getBoundingClientRect();
      if (r.height > 0 && r.top < 10 && r.bottom > chrome) chrome = r.bottom;
    }
    return Math.min(320, chrome);
  }
  function applyTopClearance() {
    /* Install the watcher on first run, whatever the current measure is: the
       top bar can grow after this (weather banner lands, safe-area settles,
       webfonts swap). On phones the first measure often happens too early,
       leaving the pad too small and the bar painting over the header row -
       which hides the short battery/signal cluster. Re-pad whenever the
       bar's height changes, and re-check a few times after showing. */
    if (!applyTopClearance._w) {
      applyTopClearance._w = true;
      try {
        var topEl = document.getElementById("top");
        if (topEl && window.ResizeObserver) {
          new ResizeObserver(function () { try { applyTopClearance(); } catch (e) {} }).observe(topEl);
        }
      } catch (e) {}
      [600, 1800, 3500].forEach(function (ms) {
        setTimeout(function () { try { applyTopClearance(); } catch (e) {} }, ms);
      });
    }
    var head = document.querySelector("#sdrView .sdr-head");
    if (!head) return;
    var view = document.getElementById("sdrView");
    if (view && view.scrollTop > 0) view.scrollTop = 0;
    var chrome = topChromeBottom();
    /* Never shrink below the current padding (the CSS floor): a stale
       small measure must not pull the header back under the top bar. */
    var floor = parseFloat(getComputedStyle(head).paddingTop) || 0;
    var pad = Math.max(chrome ? Math.round(chrome) + 8 : 0, Math.round(floor));
    if (!pad) return;      /* a real gap under the header */
    try { head.style.setProperty("padding-top", pad + "px", "important"); }
    catch (e) { head.style.paddingTop = pad + "px"; }
    dbg.topClearance = { chrome: Math.round(chrome), pad: pad };
  }
  function fitSdr(attempt) {
    attempt = attempt || 0;
    var view = document.querySelector("#sdrView");
    if (!view) { dbg.fitWhy = "no #sdrView"; return; }
    var spec = el("sdrSpectrum"), water = el("sdrWater");
    if (!spec || !water) { dbg.fitWhy = "no canvases"; return; }
    try { applyTopClearance(); } catch (e) {}
    var space = sdrSpace();
    /* NOTE: offsetParent is null for this panel even when it is plainly on screen
       (the app positions its panels absolutely), so visibility is judged from real
       geometry - that bug silently skipped the fit entirely. */
    if (view.getBoundingClientRect().height < 120 || !space || space < 200) {
      /* not laid out yet (view hidden, or the tab was just tapped): retry shortly */
      if (attempt < 8) setTimeout(function () { fitSdr(attempt + 1); }, 50 + attempt * 70);
      dbg.fitWhy = "not laid out (attempt " + attempt + ", space " + (space ? Math.round(space) : "null") + ")";
      return;
    }
    var fixed = 0, kids = view.children, i, c, cs, mt, mb;
    for (i = 0; i < kids.length; i++) {
      c = kids[i];
      /* The canvases sit inside a wrapper, so skipping only the canvases still counted their
         height in "fixed" - which made room = space - others - previous canvas height, i.e. the
         canvases could never fill more than half the free space and the rest stayed empty. */
      if (c === spec || c === water) continue;
      if (c.querySelector && c.querySelector("canvas")) continue;   /* canvas wrapper */
      if (!c.offsetHeight) continue;                          /* hidden row */
      cs = getComputedStyle(c);
      if (cs.position === "fixed") continue;                  /* keypad / sheet / favourites */
      mt = parseFloat(cs.marginTop) || 0; mb = parseFloat(cs.marginBottom) || 0;
      fixed += c.offsetHeight + mt + mb;
    }
    var room = space - fixed;
    var specH, waterH;
    /* on very short screens the canvases give up a few pixels so the squelch/volume sliders
       stay on screen without scrolling */
    var shortView = window.innerHeight <= 700;
    var phoneView = view.getBoundingClientRect().width <= 480;
    if (room < 150) {                                         /* very tight: minimum viable */
      /* the owner asked for a LONGER spectrum, and this tight branch used to give it
         only 44px (34 on short screens) - raised so the trace is readable even when
         the panel has little room. The panel scrolls internally, so nothing is lost. */
      specH = shortView ? 62 : 74; waterH = shortView ? 44 : 60;
    } else {
      /* The spectrum window on top of the waterfall is the part the owner actually
         reads, and it was cramped - it started at 92px, was raised to a 170px cap,
         and is still too small on a phone. Give it a bigger share of the free
         height and a higher cap; the waterfall keeps the remainder plus its own
         boost, and the panel scrolls internally so nothing is pushed off screen. */
      var share = phoneView ? 0.55 : 0.48;                 /* was 0.42 for both */
      var cap = phoneView ? 200 : 230;                     /* was 170 */
      specH = Math.round(Math.min(cap, Math.max(phoneView ? 118 : 96, room * share)));
      waterH = Math.round(Math.max(shortView ? 44 : 58, room - specH));
      if (specH + waterH > room) waterH = Math.max(shortView ? 44 : 58, room - specH);
    }
    /* The spectrum on top of the waterfall is the part being read, so give it a
       fixed extra drop (phones more than desktop). Previously an 82px panel of
       controls left so little "room" that the tight branch won every time and the
       spectrum stayed ~58-74px tall no matter what. The panel scrolls internally,
       so this simply pushes the trace taller - nothing is lost off-screen. */
    specH = Math.round(specH + (phoneView ? 46 : 28));

    /* Whatever is left over ALWAYS goes to the waterfall - on a 9:16 phone an unused strip used
       to sit empty under the volume slider because the tight branch used fixed minimums and the
       estimate can round down. The waterfall is the panel worth the pixels. */
    if (room > specH + waterH + 4) { waterH += Math.round(room - specH - waterH); }
    /* USER WANTS A LONGER WATERFALL: give it a fixed extra drop so it reads like a bigger
       display instead of a thin strip. The panel scrolls internally, so everything below the
       waterfall (S-meter, sliders, scan/favourites bar) simply sits lower - exactly the
       "push it all down" look. No clamps: this intentionally overflows and scrolls. */
    /* Phones: the spectrum just got ~45px taller, which pushed the S-meter below the
       fold. Take that back out of the waterfall's bonus so the meter stays visible;
       the waterfall is still far longer than the raw fit would give it. */
    var WFB = phoneView ? 152 : 140;
    waterH = Math.round(waterH + WFB);
    spec.style.height = specH + "px";
    water.style.height = waterH + "px";
    spec.style.display = "block";
    water.style.display = "block";
    layoutCanvases();
    redrawLast();
    try { drawSpecRulerStrip(); } catch (e) {}
    dbg.fitWhy = "ok";
    dbg.fit = { space: Math.round(space), fixed: Math.round(fixed), room: Math.round(room),
                specH: specH, waterH: waterH, attempt: attempt,
                viewScroll: view.scrollHeight - view.clientHeight };
  }
  /* A dedicated stylesheet, appended LAST and with !important: several sheets are
     injected after #sdrDigStyle, so equal-specificity rules there were winning and
     the trims silently did nothing. index.html itself is untouched. */
  function sdrFitCss() {
    var id = "sdrFitStyle", st = document.getElementById(id);
    if (!st) { st = document.createElement("style"); st.id = id; document.head.appendChild(st); }
    /* ALWAYS applied, outside every media query: the menu icon is SVG now, but the button's
       size and its centring must hold on any screen (a 1080-tall Fire TV never matched the
       old max-height:900px block, which is exactly why the icon was invisible there). */
    var always =
      "#sdrMenuBtn{display:inline-flex!important;align-items:center!important;justify-content:center!important;" +
      "width:32px!important;min-width:32px!important;height:28px!important;padding:0!important;font-size:0!important}" +
      "#sdrMenuBtn .sdr-bars2{display:block!important;width:18px!important;height:13px!important;visibility:visible!important;" +
      "opacity:1!important;background:none!important}" +
      "#sdrMenuBtn .sdr-bars2 rect{fill:#eaf2ff!important}";
    st.textContent = always +
      "@media (max-height:1200px){" +
      "#sdrView{padding:0 8px 8px!important}" +
      "#sdrView .sdr-head{padding:55px 0 2px!important;min-height:0!important}" +
      "#sdrView .sdr-head *{line-height:1.15!important}" +
      "#sdrView .sdr-top{margin:5px 0 0!important;gap:8px!important;min-height:0!important;align-items:center!important;" +
      "flex-wrap:nowrap!important}" +
      "#sdrPick{flex:1 1 auto!important;min-width:0!important;max-width:none!important;font-size:12.5px!important}" +
      /* the clock belongs INLINE beside the list (own-line looked like a second header);
         compact so the list keeps most of the row */
      "#sdrClock{margin:0 0 0 auto!important;flex:0 0 auto!important;order:0!important;font-size:10.5px!important;" +
      "padding:0 5px!important;height:24px!important;line-height:24px!important;opacity:.9!important}" +
      "#sdrView .sdr-top select,#sdrView .sdr-top .sdr-pill{height:26px!important;font-size:12px!important;line-height:1.1!important}" +
      "#sdrPick{flex:1 1 auto!important;min-width:0!important}" +
      "#sdrMenuBtn{width:32px!important;min-width:32px!important;height:28px!important;padding:0!important;" +
      "display:inline-flex!important;align-items:center!important;justify-content:center!important;font-size:0!important}" +
      "" +
      "#sdrSScale i{letter-spacing:0!important;text-shadow:none!important}" +
      "#sdrView .sdr-head .sdr-menu,#sdrMenuBtn2{display:none!important}" +
      "#sdrView .sdr-freqrow{margin:0!important;min-height:0!important}" +
      "#sdrFreq{font-size:clamp(120px, 17vw, 220px)!important;width:100%!important;line-height:1.0!important;margin:0px 0 0!important;letter-spacing:.5px!important}" +
      "#sdrView .sdr-sub{display:none!important}" +
      "#sdrView .sdr-modes{margin:2px 0 0!important;gap:4px!important}" +
      "#sdrView .sdr-modes button{padding:3px 6px!important;font-size:11.5px!important;line-height:1.1!important}" +
      "#sdrView .sdr-scale{margin:0!important;font-size:11px!important;line-height:1.1!important;min-height:0!important}" +
      "#sdrZoomRow{margin:2px 0!important;font-size:11px!important;min-height:0!important}" +
      "#sdrZoomRow *{line-height:1.1!important}" +
      "#sdrView .sdr-meter{margin:2px 0 0!important;padding:2px 0!important;gap:6px!important;min-height:0!important}" +
      "#sdrView .sdr-track{height:27px!important}" +
      ".sdr-sval{font-size:14px!important}#sdrDbm{font-size:10.5px!important}" +
      "#sdrView .sdr-status{margin:1px 0 0!important;padding:1px 0!important;font-size:11.5px!important;line-height:1.15!important;min-height:0!important}" +
      "#sdrAudioHint{margin:2px 0!important;padding:2px 8px!important;font-size:11.5px!important}" +
      "#sdrView .sdr-bottom{margin:9px 0 2px!important;padding:0!important;position:relative!important;" +
      "min-height:44px!important;display:flex!important;align-items:center!important;" +
      "justify-content:space-between!important;gap:10px!important}" +
      /* The power switch used to be absolutely centred in the bottom bar with !important.
         That pinned it over the middle of the waterfall, and it silently overrode every
         attempt to move the button somewhere sensible. It is an ordinary item in the row
         with the clock now. */
      /* The power switch: big, green, glued to the right-hand end of the row with the
         clock, and never hidden by any width rule. It was previously a 19px sliver that
         was easy to miss entirely. */
      /* Small power button, tucked immediately to the RIGHT of the clock in the row that
         holds the receiver list. The list takes the spare width, then the clock, then this.
         (It used to be order:99 + margin-left:auto, which shoved it to the far end.) */
      /* Power switch: the very top-right corner of the page, immediately right of the
         menu button, small. This is where the owner has been pointing all along. */
      "#sdrDot{flex:0 0 auto!important;margin:0 0 0 6px!important;display:inline-block!important;}" +
      "#sdrConnBtn{position:static!important;left:auto!important;top:auto!important;transform:none!important;" +
      "order:0!important;flex:0 0 auto!important;margin:0 0 0 6px!important;display:inline-flex!important;" +
      "align-items:center!important;justify-content:center!important;visibility:visible!important;" +
      "height:24px!important;min-width:0!important;padding:0 9px!important;font-size:10.5px!important;" +
      "font-weight:800!important;letter-spacing:.2px!important;border-radius:12px!important;white-space:nowrap!important}" +
      "#sdrPick{order:1!important;flex:1 1 auto!important;min-width:0!important}" +
      "#sdrClock{order:0!important}" +
      "#sdrView .sdr-top{flex-wrap:nowrap!important}" +
      "@media (max-width:440px){#sdrConnBtn{display:inline-flex!important}}" +
      "#sdrView .sdr-bottom>*{flex:0 0 auto!important}" +
      "#sdrView .sdr-status{margin-top:10px!important;padding:2px 0 1px!important;line-height:1.4!important}" +
      "#sdrAudioHint{margin:5px 0!important;padding:3px 9px!important}" +
      "#sdrView .sdr-scale{margin:2px 0 1px!important}" +
      "#sdrView .sdr-rds{margin:2px 0 0!important;padding:2px 6px!important;font-size:10.5px!important;line-height:1.15!important}" +
      "}" +
      /* very short panels (old phones, small landscape): give up the panel title and
         the step line - the app's own header already names the page - so the Connect
         button and the S-meter stay reachable without scrolling. */
      "@media (max-height:760px){" +
            "#sdrView .sdr-head{padding:55px 0 0!important}" +
      "#sdrFreq{font-size:clamp(90px, 15vw, 200px)!important}" +
      "#sdrZoomRow{margin:1px 0!important}" +
      "#sdrView .sdr-modes button{padding:2px 5px!important;font-size:11px!important}" +
            "}" +
      "@media (max-height:600px){" +
      "#sdrFreq{font-size:clamp(70px, 13vw, 160px)!important}" +
      "#sdrView .sdr-top{margin:2px 0 0!important}" +
      "#sdrView .sdr-modes button{padding:2px 5px!important;font-size:11px!important}" +
      "#sdrView .sdr-scale{margin:0!important}" +
      "#sdrView .sdr-meter{margin:2px 0 0!important;padding:1px 0!important}" +
      "#sdrView .sdr-status{margin-top:4px!important;padding:0!important;font-size:11px!important}" +
      "#sdrView .sdr-bottom{margin-top:4px!important;min-height:34px!important}" +
      "#sdrConnBtn{height:28px!important;font-size:12px!important}" +
      "#sdrSpecRuler{height:15px!important}" +
      "@media (max-height:800px){#sdrLive{flex-direction:row!important;gap:6px!important;padding:3px 6px!important}" +
      ".sdr-live .lv{flex:1 1 0;min-width:0;min-height:20px}" +
      ".sdr-live label{width:auto!important;font-size:10px!important}" +
      ".sdr-live b{min-width:34px!important;font-size:10.5px!important}" +
      ".sdr-live input[type=range]{height:18px!important}}" +
      "}" +
      /* ---- S-meter as a discrete LED bar (31 segments, blue on dark) ---- */
      "#sdrView .sdr-track{height:27px!important;border-radius:5px!important;background:#141a21!important;" +
      "border:1px solid #232c36!important;overflow:hidden!important}" +
      "#sdrSmeterBar{opacity:0!important}" +
      "#sdrLeds{position:absolute;inset:0;display:flex;gap:1px;padding:1px;pointer-events:none;z-index:2}" +
      "#sdrLeds i{flex:1 1 0;min-width:0;background:#1c232b;border-radius:1px}" +
      "#sdrLeds i.on{background:#00aef0;box-shadow:0 0 5px rgba(0,174,240,.6)}" +
      "#sdrLeds i.on.hi{background:#ff3b3b;box-shadow:0 0 5px rgba(255,59,59,.65)}" +
      /* ---- auto-scale by ratio: the frequency always fits, whatever the screen ---- */
      "#sdrFreq{white-space:nowrap!important;max-width:100%!important}" +
      /* ---- favourites-only scanner + a readable receiver picker ---- */
      ".sdr-scan{display:flex;align-items:center;gap:8px;margin:12px 0 0;padding:6px 8px;" +
      "background:#101722;border:1px solid #2a2f3a;border-radius:10px}" +
      "#sdrScanBtn{flex:0 0 auto;height:30px;padding:0 12px;border-radius:8px;border:1px solid #2a3648;" +
      "background:#16202c;color:#9fe8ff;font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap}" +
      "#sdrScanBtn.on{background:#0f2a1a;border-color:#1f6b3f;color:#5ef2a0}" +
      "#sdrMeterBarBtn.on,#sdrMeterAnaBtn.on{background:#0f2a1a;border-color:#1f6b3f;color:#5ef2a0}" +
      "#sdrView .sdr-meter{margin-bottom:18px!important}" +
      "#sdrView .sdr-meter.analog-on #sdrLeds,#sdrView .sdr-meter.analog-on .sdr-track,#sdrView .sdr-meter.analog-on .sdr-lbl,#sdrView .sdr-meter.analog-on i,#sdrView .sdr-meter.analog-on b,#sdrView .sdr-meter.analog-on #sdrSScaleMark{display:none!important}" +
      "#sdrFavOpenScan{flex:0 0 auto;height:30px;padding:0 12px;border-radius:8px;border:1px solid #2a3648;background:#16202c;color:#9fe8ff;font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap}" +
      "#sdrScanInfo{flex:1 1 auto;min-width:0;font:11.5px/1.25 ui-monospace,Consolas,monospace;color:#8a94a6;" +
      "white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "#sdrScanInfo.hot{color:#ffcc55}" +
      "#sdrPickBtn{flex:1 1 auto!important;min-width:0!important;height:32px!important;display:flex;" +
      "align-items:center;gap:6px;padding:0 10px!important;border-radius:8px!important;border:1px solid #2a3648;" +
      "background:#141c27;color:#e8f1fa;font-size:14px!important;cursor:pointer;text-align:left}" +
      "#sdrPickBtn span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      "#sdrPick.sdr-pick-native{position:absolute!important;width:1px!important;height:1px!important;opacity:0!important;pointer-events:none!important}" +
      "#sdrPickBtn i{flex:0 0 auto;font-style:normal;color:#7c8798}" +
      ".sdr-picksheet{position:fixed;inset:0;z-index:60;background:rgba(4,7,12,.97);display:flex;" +
      "flex-direction:column;padding:calc(var(--safe-t,0px) + 10px) 12px 12px}" +
      ".sdr-picksheet.hide{display:none!important}" +
      ".sdr-pickhead{display:flex;gap:8px;align-items:center;margin-bottom:8px}" +
      "#sdrPickSearch{flex:1 1 auto;min-width:0;height:36px;border-radius:9px;border:1px solid #2a3648;" +
      "background:#0d141d;color:#e8f1fa;font-size:14px;padding:0 10px}" +
      "#sdrPickClose{flex:0 0 auto;width:36px;height:36px;border-radius:9px;border:1px solid #2a3648;" +
      "background:#16202c;color:#e8f1fa;font-size:16px;cursor:pointer}" +
      "#sdrPickList{flex:1 1 auto;overflow:auto;-webkit-overflow-scrolling:touch}" +
      ".sdr-pickrow{display:flex;align-items:center;gap:8px;padding:11px 10px;border-bottom:1px solid #1b2430;" +
      "color:#e8f1fa;font-size:14.5px;cursor:pointer}" +
      ".sdr-pickrow:active{background:#16202c}" +
      ".sdr-pickrow.cur{background:#12212e;color:#9fe8ff}" +
      ".sdr-pickrow b{flex:0 0 auto;font-size:10.5px;font-weight:700;color:#0b1218;background:#7fd0ff;" +
      "border-radius:5px;padding:2px 5px}" +
      ".sdr-pickrow span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      /* star that pins a receiver to the top of the picker */
      ".sdr-pickrow span.fav{flex:0 0 auto;width:26px;text-align:center;font-size:16px;" +
      "color:#5c6a7d;overflow:visible}" +
      ".sdr-pickrow span.fav.on{color:#ffd24a;text-shadow:0 0 8px rgba(255,210,74,.55)}" +
      ".sdr-favhead{position:sticky;top:0;z-index:2;padding:7px 10px;font-size:11px;" +
      "font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#8fd8ea;" +
      "background:#0d1620;border-bottom:1px solid #1b2430}" +
      /* ---- receiver list gets its width back; a favourite star beside the frequency ---- */
      "#sdrView .sdr-top{gap:6px!important}" +
      "#sdrMenuBtn{flex:0 0 auto!important;min-width:26px!important;padding:0 5px!important}" +
      "#sdrPick{flex:1 1 auto!important;min-width:0!important;max-width:none!important;" +
      "font-size:12.5px!important;text-overflow:ellipsis!important}" +
      /* the clock stays visible at every width - the power switch sits beside it */
      ".sdr-favstar{flex:0 0 auto;width:36px;height:36px;border-radius:10px;background:#1a2230;" +
      "border:1px solid #2a3648;color:#7c8798;font-size:20px;line-height:1;cursor:pointer;" +
      "padding:0;display:flex;align-items:center;justify-content:center;transition:all .12s}" +
      ".sdr-favstar:active{transform:scale(.94)}" +
      ".sdr-favstar.on{color:#ffd166;border-color:#6b5a24;background:#241f10;" +
      "box-shadow:0 0 10px rgba(255,209,102,.28)}" +
      "@media (max-height:800px){#sdrLive{flex-direction:row!important;gap:6px!important;padding:3px 6px!important}" +
      ".sdr-live .lv{flex:1 1 0;min-width:0;min-height:20px}" +
      ".sdr-live label{width:auto!important;font-size:10px!important}" +
      ".sdr-live b{min-width:34px!important;font-size:10.5px!important}" +
      ".sdr-live input[type=range]{height:18px!important}" +
      "#sdrScan{margin:2px 0 0!important;padding:4px 6px!important}}" +
      "";
  }
  /* The ☰ sat at the far right of the top row with margin-left:auto, which wrapped it
     onto its own line on a phone (the owner read that as "the menu at the bottom").
     Put it immediately beside the receiver picker and draw it as two bars. */
  function moveMenuButton() {
    var old = el("sdrMenuBtn2");
    if (old && old.parentNode) old.parentNode.removeChild(old);   /* the bottom "☰ Menu" */
    var sel = el("sdrPick"), mb = el("sdrMenuBtn");
    if (!sel || !mb) return;
    if (!mb.dataset.beside) {
      mb.dataset.beside = "1";
      mb.style.marginLeft = "4px";
      mb.style.flex = "0 0 auto";
      mb.setAttribute("title", "settings");
      mb.setAttribute("aria-label", "settings");
      /* Two real boxes, not a gradient: a CSS-gradient glyph rendered blank on the
         owner's device (font-size:0 on the button also made any glyph vanish). */
      /* Inline SVG with solid rects: immune to font-size:0, to button styling, and to any
         stylesheet that fails to apply. Measured rects in the verification. */
      mb.innerHTML = '<svg class="sdr-bars2" width="18" height="13" viewBox="0 0 18 13" ' +
        'aria-hidden="true" focusable="false" style="display:block">' +
        '<rect x="0" y="0" width="18" height="3" fill="#eaf2ff"></rect>' +
        '<rect x="0" y="5" width="18" height="3" fill="#eaf2ff"></rect>' +
        '<rect x="0" y="10" width="18" height="3" fill="#eaf2ff"></rect></svg>';
      /* LEFT of the receiver picker */
      if (sel.parentNode) sel.parentNode.insertBefore(mb, sel);
    }
  }
  function wireFit() {
    var run = function () { requestAnimationFrame(function () { fitSdr(0); try { alignSmeterScale(); } catch (e) {} }); };
    window.addEventListener("resize", function () { setTimeout(function () { try { applyTopClearance(); fitSdr(0); } catch (e) {} }, 60); });
    if (S.fitWired) { run(); return; }
    S.fitWired = true;
    /* the view is shown by toggling its class - that is the moment to measure */
    var view = document.querySelector("#sdrView");
    if (view && window.MutationObserver) {
      new MutationObserver(function () { if (!view.classList.contains("hide")) run(); })
        .observe(view, { attributes: true, attributeFilter: ["class", "style"] });
    }
    var tab = el("viewSdr");
    if (tab) tab.addEventListener("click", function () { setTimeout(run, 30); });
    window.addEventListener("resize", function () { setTimeout(run, 40); });
    window.addEventListener("orientationchange", function () { setTimeout(run, 120); });
    if (window.visualViewport) window.visualViewport.addEventListener("resize", function () { setTimeout(run, 40); });
    var st = document.getElementById("sdrDigStyle");
    if (st && st.textContent.indexOf("/* fit-compact2 */") < 0) { st.textContent += "/* fit-compact2 */"; }
    sdrFitCss();
            /* BIG frequency + clean status strip. The fit sheets shrink #sdrFreq to 46/40/34px
           and leave the status pills INSIDE it at that same size, which is what makes
           the top bar spill over the digits. Appended last (sdrFitCss runs once) with
           !important, so it wins on every screen: digits are vw-scaled and big, the
           status strip drops to a small font and stays on its own line above them. */
        if (st && st.textContent.indexOf("/* big-freq-status */") < 0) {
          st.textContent += "/* big-freq-status */" +
            "#sdrFreq{font-size:clamp(90px,18vw,320px)!important;line-height:1.05!important;" +
            "letter-spacing:.5px!important;white-space:nowrap!important;max-width:100%!important;" +
            "overflow-x:auto!important;scrollbar-width:none!important;-ms-overflow-style:none!important}" +
            "#sdrFreq::-webkit-scrollbar{display:none!important}" +
            "#sdrFreq .sdr-statusbar{font-size:10.5px!important;line-height:1.15!important;margin:0 0 3px!important;" +
            "flex-wrap:nowrap!important;gap:4px!important}" +
            "#sdrFreq .sdr-statusbar .st-pill{font-size:10.5px!important;line-height:1.2!important;" +
            "padding:1px 5px!important}";
        }
        run();
  }
  /* S-meter scale. The bar spans -127..-13 dBm linearly, which is exactly
     S0..S9 (6 dB per unit) plus +10..+60 over S9 - so ticks placed by the same
     formula line up with the bar for any calibration offset. */
  var S_TICKS = [["S0",0],["1",1],["3",3],["5",5],["7",7],["9",9],
                 ["+10",10],["+20",20],["+30",30],["+40",40],["+50",50],["+60",60]];
  function tickPct(n) {
    var dbm = (n <= 9) ? (-127 + 6 * n) : (-73 + n);
    return (dbm + 127) / 114 * 100;
  }
  /* S-meter scale: its own full-width row BELOW the meter. It was put inside the
     meter row, which is a flex row, so it never showed on the owner's device. */
  var S_TICKS = [["S0",0],["1",1],["3",3],["5",5],["7",7],["9",9],
                 ["+10",10],["+20",20],["+30",30],["+40",40],["+50",50],["+60",60]];
  function tickPct(n) {
    var dbm = (n <= 9) ? (-127 + 6 * n) : (-73 + n);
    return (dbm + 127) / 114 * 100;
  }
  /* S-meter scale, pinned to the METER BAR's own box. It was full width, so its
     numbers could not line up with a bar that only occupies part of the row (the
     S-value and dBm text sit beside it) - the owner saw the scale "going across the
     screen" instead of under the meter reading. */
  var S_TICKS = [["S0",0],["1",1],["3",3],["5",5],["7",7],["9",9],
                 ["+10",10],["+20",20],["+30",30],["+40",40],["+50",50],["+60",60]];
  function tickPct(n) {
    var dbm = (n <= 9) ? (-127 + 6 * n) : (-73 + n);
    return (dbm + 127) / 114 * 100;
  }
  var S_SCALE_INSET = 14;      /* the strip is WIDER than the bar so the end numbers fit inside */
  function alignSmeterScale() {
    var meter = document.querySelector("#sdrView .sdr-meter");
    var track = document.querySelector("#sdrView .sdr-track");
    var wrap = el("sdrSScale");
    if (!meter || !track || !wrap) return;
    var tw = track.offsetWidth || 0;
    if (!tw) return;
    /* The strip extends past the bar at both ends - but never past the METER'S own box, or the
       numbers would sit outside the frame (which is exactly what the owner kept seeing). */
    var mcs = getComputedStyle(meter);
    var padL = parseFloat(mcs.paddingLeft) || 0, padR = parseFloat(mcs.paddingRight) || 0;
    var contentW = Math.max(40, (meter.clientWidth || tw) - padL - padR);
    var wantLeft = track.offsetLeft - S_SCALE_INSET;
    var left = Math.max(0, Math.min(wantLeft, contentW - 40));
    var width = Math.min(contentW - left, tw + S_SCALE_INSET * 2);
    var insetUsed = Math.max(0, track.offsetLeft - left);      /* real inset, may be small */
    var stripW = width;
    wrap.style.left = left + "px";
    wrap.style.width = width + "px";
    wrap.style.top = (track.offsetTop + track.offsetHeight + 3) + "px";
    var ticks = wrap.querySelectorAll("b"), labs = wrap.querySelectorAll("i");
    S_TICKS.forEach(function (tk, i2) {
      var x = insetUsed + (tickPct(tk[1]) / 100) * tw;
      var lab = labs[i2];
      if (ticks[i2]) ticks[i2].style.left = x.toFixed(1) + "px";
      if (!lab) return;
      /* keep the label inside the strip by its own width, so no number can hang outside */
      var w = lab.offsetWidth || 14, half = w / 2;
      var lx = x;
      if (lx - half < 1) lx = 1 + half;
      if (lx + half > stripW - 1) lx = stripW - 1 - half;
      lab.style.left = lx.toFixed(1) + "px";
    });
    dbg.sscaleAlign = { left: left, width: Math.round(width), top: wrap.style.top,
                        trackLeft: track.offsetLeft, trackW: tw, insetUsed: Math.round(insetUsed),
                        meterContentW: Math.round(contentW) };
  }
  
  /* ---------- S-meter LED bar: 31 discrete segments, blue on dark ----------
     The reference is a segmented LED bargraph: 31 tall thin segments, lit ones bright blue
     (#00aef0), unlit near-black, with white S labels and red +dB labels. The app's own
     #sdrSmeterBar still receives the real value from the radio, so the LEDs are driven from ITS
     width - the app's telemetry path is left completely alone. */
  var LED_COUNT = 31, LED_TARGET_W = 10;
  function ledCountFor(track) {
    var tw = track.clientWidth || 0;
    var n = Math.round(tw / LED_TARGET_W);
    return Math.max(18, Math.min(80, n));      /* ~31 on a phone, more on a wide screen */
  }
  function buildLeds(n) {
    var track = document.querySelector("#sdrView .sdr-track");
    if (!track) return;
    var old = track.querySelector("#sdrLeds");
    if (old) old.parentNode.removeChild(old);
    var box = document.createElement("div");
    box.id = "sdrLeds";
    var h = "";
    for (var i = 0; i < n; i++) h += "<i></i>";
    box.innerHTML = h;
    track.appendChild(box);
    LED_COUNT = n;
  }
  function setLeds(pct) {
    var box = document.querySelector("#sdrLeds");
    if (!box) return;
    pct = pct < 0 ? 0 : (pct > 100 ? 100 : pct);
    var n = Math.round(pct / 100 * LED_COUNT);
    /* the +dB region reads RED, exactly like a real S-meter: a segment is hot when its centre
       sits at or past the +10 tick (tickPct(10) = 56.14% of the span). Below that it is blue. */
    var hot = tickPct(10);
    var kids = box.children;
    for (var i = 0; i < kids.length; i++) {
      var want = "", cls;
      if (i < n) {
        var centre = (i + 0.5) / LED_COUNT * 100;
        want = (centre >= hot) ? "on hi" : "on";
      }
      cls = kids[i].className;
      if (cls !== want) kids[i].className = want;
    }
    dbg.leds = { pct: Math.round(pct), lit: n, of: LED_COUNT,
                 hotFrom: Math.round(hot), red: [...kids].filter(function (k) { return k.className === "on hi"; }).length };
    dbg.ledTest = setLeds;   /* test hook */
  }
  function syncLeds() {
    var bar = el("sdrSmeterBar"), track = document.querySelector("#sdrView .sdr-track");
    if (!bar || !track) return;
    var tw = track.clientWidth || 0;
    if (!tw) return;
    if (ledCountFor(track) !== LED_COUNT && track.querySelector("#sdrLeds")) buildLeds(ledCountFor(track));
    var bw = bar.getBoundingClientRect().width || 0;   /* the app keeps this width live */
    setLeds((bw / tw) * 100);
    dbg.leds.w = Math.round(tw);
  }
  function startLeds() {
    buildLeds(ledCountFor(document.querySelector("#sdrView .sdr-track")));
    syncLeds();
    if (!window.__ledTimer) window.__ledTimer = setInterval(function () { syncLeds(); try { pickerTick(); } catch (e) {} }, 100);
  }
  function buildSmeterScale() {
    var meter = document.querySelector("#sdrView .sdr-meter");
    var track = document.querySelector("#sdrView .sdr-track");
    if (!meter || !track) return;
    var old = el("sdrSScale");
    if (old && old.parentNode) old.parentNode.removeChild(old);
    meter.style.position = "relative";
    var pad = parseFloat(getComputedStyle(meter).paddingBottom) || 0;
    if (pad < 24) meter.style.paddingBottom = (pad + 24) + "px";
    var wrap = document.createElement("div");
    wrap.id = "sdrSScale";
    wrap.setAttribute("style", "position:absolute;height:16px;display:block;" +
      "font:10px/1 monospace;color:rgba(214,230,246,.82);user-select:none;z-index:3");
    S_TICKS.forEach(function (tk) {
      var pct = tickPct(tk[1]);
      var tick = document.createElement("b");
      tick.setAttribute("style", "position:absolute;top:0;left:0;width:1px;" +
        "height:" + (tk[1] === 0 || tk[1] === 9 || tk[1] === 60 ? "4" : "2") + "px;" +
        "background:" + (tk[1] >= 10 ? "rgba(255,90,90,.85)" : "rgba(214,230,246,.6)") +
        ";transform:translateX(-50%)");
      var lab = document.createElement("i");
      /* "S0" at 0% and "+60" at 100% were half outside the meter box (the owner circled
         them spilling out of the frame): the outermost labels anchor to the edges instead
         of being centred on their tick. */
      /* positions are set in px by alignSmeterScale (against the bar, inside the wider strip) */
      lab.setAttribute("style", "position:absolute;top:5px;transform:translateX(-50%);" +
        "font-style:normal;white-space:nowrap;font-weight:700;" +
        "color:" + (tk[1] >= 10 ? "#ff5a5a" : "rgba(232,240,248,.95)"));
      lab.textContent = tk[0];
      wrap.appendChild(tick);
      wrap.appendChild(lab);
    });
    var mark = document.createElement("span");
    mark.id = "sdrSScaleMark";
    mark.setAttribute("style", "position:absolute;top:0;width:1px;height:5px;background:#ffd166;left:0%");
    wrap.appendChild(mark);
    meter.appendChild(wrap);
    alignSmeterScale();
    if (!el("sdrLeds")) startLeds(); else syncLeds();
    dbg.sscale = { count: wrap.querySelectorAll("i").length, pct: S_TICKS.map(function (x) {
      return [x[0], +tickPct(x[1]).toFixed(1)]; }) };
  }
  function wireAudioHintUI() {
    if (el("sdrAudioHint")) return;
    var st = document.querySelector("#sdrView .sdr-status") || document.querySelector(".sdr-status");
    if (!st || !st.parentNode) return;
    var b = document.createElement("button");
    b.id = "sdrAudioHint";
    b.type = "button";
    b.className = "mini hide";
    b.setAttribute("style", "margin:4px 0 2px;color:#ffd166;border-color:#ffd166");
    b.textContent = "\ud83d\udd07 Tap for audio";
    st.parentNode.insertBefore(b, st.nextSibling);
    var ds = document.getElementById("sdrDigStyle");
    if (ds && ds.textContent.indexOf("#sdrAudioHint") < 0) {
      ds.textContent += "#sdrAudioHint.hide{display:none!important}#sdrAudioHint{font-weight:700}";
    }
  }
  function wireFavs() {
    if (el("sdrFavBtn")) { favBadge(); return; }
    var bottom = document.querySelector("#sdrView .sdr-bottom") || document.querySelector(".sdr-bottom");
    if (!bottom) return;
    var wrap = document.createElement("span");
    wrap.id = "sdrFavWrap";
    wrap.setAttribute("style", "display:inline-flex;gap:6px;align-items:center");
    /* The two star buttons that sat beside the power switch are gone at the owner's
       request: saving is one tap on the star beside the frequency, and the saved list
       opens from the menu. The wrapper stays - the menu row hangs off it. */
    wrap.innerHTML = '';
    bottom.appendChild(wrap);
    var row = document.createElement("div");
    row.id = "sdrFavRow";
    row.className = "sdr-favrow hide";
    row.innerHTML = '<input id="sdrFavName" type="text" placeholder="station name" autocomplete="off">' +
                    '<button id="sdrFavOk" type="button" class="mini">Save</button>' +
                    '<button id="sdrFavCancel" type="button" class="mini">Cancel</button>';
    var anchor = el("sdrRds") || document.querySelector(".sdr-meter");
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(row, anchor.nextSibling);
    else bottom.parentNode.insertBefore(row, bottom);
    var list = document.createElement("div");
    list.id = "sdrFavList";
    list.className = "sdr-favlist hide";
    list.innerHTML = '<div class="fav-head"><span>\u2605 Saved stations</span>' +
                     '<button id="sdrFavClose" type="button" class="mini">\u2715</button></div><div id="sdrFavBody"></div>';
    var host = document.querySelector("#sdrView") || bottom.parentNode;
    host.appendChild(list);
    var st = document.getElementById("sdrDigStyle");
    if (st && st.textContent.indexOf(".sdr-favlist{") < 0) {
      st.textContent += ".sdr-favrow{display:flex;gap:6px;align-items:center;margin:6px 0 2px}" +
        ".sdr-favrow.hide{display:none!important}" +
        "#sdrFavName{flex:1;min-width:90px;background:#0b1622;color:#cfd8e3;border:1px solid #1d3a52;" +
        "border-radius:6px;padding:5px 7px;font-size:13px}" +
        ".sdr-favlist{position:fixed;left:0;right:0;bottom:0;max-height:64vh;overflow:auto;z-index:60;" +
        "background:#0a1220;border-top:1px solid #1d3a52;padding:8px 10px 14px}" +
        ".sdr-favlist.hide{display:none!important}" +
        ".fav-head{display:flex;justify-content:space-between;align-items:center;font-weight:700;color:#ffd166;margin-bottom:6px}" +
        ".fav-row{display:flex;gap:8px;align-items:center;padding:7px 4px;border-bottom:1px solid #142331}" +
        ".fav-name{flex:1;color:#e8eef5;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
        ".fav-freq{color:#00e5ff;font-size:12px;white-space:nowrap}" +
        ".fav-empty{opacity:.75;padding:8px 2px}" +
      /* ---- favourites sheet: full height, check marks, ALL/NONE ---- */
      ".sdr-favlist{max-height:84vh!important;border-radius:14px 14px 0 0!important;" +
      "border:1px solid #2a3648;border-bottom:0;background:#0c131c}" +
      ".fav-head{display:flex;gap:8px;align-items:center;position:sticky;top:0;background:#0c131c;" +
      "padding:8px 4px;z-index:2}" +
      ".fav-head b{flex:1 1 auto;color:#ffd166;font-size:14px;font-weight:700}" +
      ".fav-head small{color:#7c8798;font-weight:600;font-size:11px}" +
      ".fav-head button{flex:0 0 auto;font-size:11px!important;padding:5px 9px!important}" +
      "#sdrFavBody{padding-bottom:14px}" +
      ".fav-check{flex:0 0 auto;width:30px;height:30px;border-radius:8px;border:1px solid #33404f;" +
      "background:#141c27;color:#6f7a8a;font-size:16px;line-height:1;cursor:pointer;padding:0}" +
      ".fav-check.on{border-color:#6b5a24;background:#241f10;color:#ffd166}" +
      ".fav-row{padding:8px 4px!important}" +
      /* ---- favourites list: real scrolling + buttons that hold their text ---- */
      ".sdr-favlist{display:flex!important;flex-direction:column!important;" +
      "max-height:min(84vh,660px)!important;overflow:hidden!important}" +
      ".fav-head{position:static!important;flex:0 0 auto!important;flex-wrap:wrap;row-gap:6px}" +
      ".fav-head b{flex:1 1 auto;min-width:120px}" +
      "#sdrFavBody{flex:1 1 auto!important;min-height:0!important;overflow-y:auto!important;" +
      "overflow-x:hidden!important;-webkit-overflow-scrolling:touch!important;" +
      "overscroll-behavior:contain!important;touch-action:pan-y!important;padding-bottom:22px!important}" +
      ".fav-head button{flex:0 0 auto!important;height:30px!important;min-width:50px!important;width:auto!important;max-width:none!important;display:inline-flex!important;" +
      "align-items:center!important;justify-content:center!important;font-size:11px!important;" +
      "line-height:1!important;white-space:nowrap!important;overflow:hidden!important;padding:0 8px!important}" +
      ".fav-check{display:inline-flex!important;align-items:center!important;justify-content:center!important;" +
      "font-size:15px!important;line-height:1!important;overflow:hidden!important;padding:0!important}" +
      ".fav-x{display:inline-flex!important;align-items:center!important;justify-content:center!important;" +
      "font-size:13px!important;line-height:1!important;min-width:34px!important;height:30px!important;" +
      "overflow:hidden!important;padding:0!important}" +
      ".fav-row{gap:6px!important}" +
      ".fav-scan,.fav-check,.fav-x{flex:0 0 auto!important}" +
      /* ---- squelch + volume live on the front page, under the scanner row ---- */
      ".sdr-live{display:flex;flex-direction:column;gap:3px;margin:5px 0 0;padding:4px 8px;" +
      "background:#101722;border:1px solid #2a2f3a;border-radius:10px}" +
      ".sdr-live .lv{display:flex;align-items:center;gap:7px;min-height:22px}" +
      /* squelch on its own line, volume below it - each slider spans the full width of the page */
      ".sdr-live{display:flex!important;flex-direction:column!important;gap:7px!important}" +
      ".sdr-live .lv{flex:0 0 auto!important;width:100%!important}" +
      ".sdr-live .lv label{flex:0 0 auto!important;min-width:62px!important}" +
      ".sdr-live .lv input[type=range]{flex:1 1 auto!important;width:100%!important;min-width:0!important;display:block!important}" +
      ".sdr-live .lv b{flex:0 0 auto!important;min-width:34px!important;text-align:right!important}" +
      ".sdr-live label{flex:0 0 auto;width:52px;font-size:10.5px;font-weight:700;color:#8a94a6;" +
      "text-transform:uppercase;letter-spacing:.6px}" +
      ".sdr-live input[type=range]{flex:1 1 auto;min-width:0;height:20px;accent-color:#00e5ff}" +
      ".sdr-live b{flex:0 0 auto;min-width:44px;text-align:right;font:11px/1 ui-monospace,Consolas,monospace;" +
      "color:#9fe8ff}" +

      /* ---- favourite: rename + group chips, and a group picker sheet ---- */
      ".fav-grp{flex:0 0 auto;max-width:96px;font-size:10.5px!important;font-weight:700;padding:4px 7px!important;" +
      "border-radius:6px!important;border:1px solid #2f4a63!important;background:#12212e!important;" +
      "color:#9fe8ff!important;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".fav-edit{flex:0 0 auto;width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;" +
      "font-size:14px!important;line-height:1!important;padding:0!important;border-radius:8px!important;" +
      "border:1px solid #33404f!important;background:#141c27!important;color:#8fa2b8!important;cursor:pointer}" +
      "#sdrScanGrp{flex:0 0 auto;height:30px;padding:0 9px!important;border-radius:8px!important;" +
      "border:1px solid #2f4a63!important;background:#12212e!important;color:#9fe8ff!important;" +
      "font-size:11.5px!important;font-weight:700;cursor:pointer;white-space:nowrap;max-width:110px;" +
      "overflow:hidden;text-overflow:ellipsis}" +
      ".grp-row{display:flex;gap:8px;align-items:center;padding:10px;border-bottom:1px solid #1b2430;color:#e8f1fa}" +
      ".grp-row span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".grp-row small{color:#8a94a6;font-size:11px}" +
      ".grp-row.cur{background:#12212e;color:#9fe8ff}" +
      "#sdrGrpSheet .sdr-pickhead b{flex:1 1 auto;color:#ffd166}" +

      /* ---- our own draggable scrollbar (Android ignores ::-webkit-scrollbar) ---- */
      "#sdrFavBar{position:absolute;right:3px;width:13px;display:none;z-index:6;touch-action:none;" +
      "border-radius:7px;background:#0d141d}" +
      "#sdrFavThumb{position:absolute;left:2px;right:2px;top:0;height:40px;border-radius:6px;" +
      "background:#4d5f75;cursor:grab}" +
      "#sdrFavThumb.drag{background:#63799a;cursor:grabbing}" +
      "#sdrFavBody{padding-right:16px!important}" +

      /* ---- fixed-height favourites box (~5 rows) with a real, draggable scrollbar ---- */
      ".sdr-favlist{height:auto!important;max-height:none!important;overflow:hidden!important}" +
      "#sdrFavBody{overflow-y:auto!important;scrollbar-width:thin!important;" +
      "scrollbar-color:#4d5f75 #0d141d!important}" +
      "#sdrFavBody::-webkit-scrollbar{width:12px}" +
      "#sdrFavBody::-webkit-scrollbar-track{background:#0d141d;border-radius:7px}" +
      "#sdrFavBody::-webkit-scrollbar-thumb{background:#4d5f75;border-radius:7px;" +
      "border:3px solid #0d141d;min-height:36px}" +
      "#sdrFavBody::-webkit-scrollbar-thumb:hover{background:#63799a}" +



      ".fav-scan{flex:0 0 auto;font-size:10.5px;font-weight:700;padding:3px 7px!important;border-radius:6px!important;" +
      "border:1px solid #33404f!important;background:#141c27!important;color:#6f7a8a!important;cursor:pointer}" +
      ".fav-scan.on{border-color:#6b5a24!important;background:#241f10!important;color:#ffd166!important}" +

        ".mini.on{color:#ffd166;border-color:#ffd166}";
    }
    var b = el("sdrFavBtn"), o = el("sdrFavOpen");
    if (b) b.onclick = function () {
      var here = favFind(S.freq, S.mode);
      if (here) { favRemove(S.freq, S.mode); favSaveRow(false); }
      else favSaveRow(!(el("sdrFavRow") && !el("sdrFavRow").classList.contains("hide")));
    };
    if (o) o.onclick = favOpen;
    var ok = el("sdrFavOk"), cx = el("sdrFavCancel"), inp = el("sdrFavName"), cl = el("sdrFavClose");
    if (ok) ok.onclick = function () {
      favAdd(S.freq, (inp && inp.value.trim()) || fmtShort(S.freq), S.mode);
      favSaveRow(false);
    };
    if (inp) inp.onkeydown = function (ev) { if (ev.key === "Enter" && ok) ok.onclick(); };
    if (cx) cx.onclick = function () { favSaveRow(false); };
    if (cl) cl.onclick = favClose;
    favBadge();
  }

  function drawRuler(g, W, H, place) {
    if (!g || !S.center || !S.bw) return;
    var span = visSpan();
    if (!span) return;
    var step = niceStepFor(span, W < 420 ? 3 : 5);
    var c = frameHz();                        /* ruler labels glued to the FIXED frame */
    var lo = c - span / 2, hi = c + span / 2;
    var first = Math.ceil(lo / step) * step;
    var bottom = (place === "bottom");
    var y = bottom ? H - 13 : 1;
    var labels = [];
    dbg.rulerTicks = [];
    g.save();
    /* The scale sits in its own inset panel, like the VFO window moulded into the
       front of a real radio: a slightly blue-grey band, a shadow line where it
       drops away from the spectrum and a soft highlight along its inside edge. */
    var stripH = 20;
    var stripY = bottom ? (H - stripH) : 0;
    var grd = g.createLinearGradient(0, stripY, 0, stripY + stripH);
    grd.addColorStop(0, "#13212e");
    grd.addColorStop(0.55, "#0d1823");
    grd.addColorStop(1, "#091119");
    g.fillStyle = grd;
    g.fillRect(0, stripY, W, stripH);
    /* inner highlight (top) + recessed shadow (bottom) = looks cut into the panel */
    var edgeTop = bottom ? stripY : 0;
    var edgeBot = bottom ? stripY + stripH : stripH;
    g.strokeStyle = "rgba(255,255,255,.10)";
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, edgeTop + 0.5); g.lineTo(W, edgeTop + 0.5); g.stroke();
    g.strokeStyle = "rgba(0,0,0,.55)";
    g.beginPath(); g.moveTo(0, edgeBot - 0.5); g.lineTo(W, edgeBot - 0.5); g.stroke();
    g.strokeStyle = "rgba(110,165,200,.28)";
    g.beginPath(); g.moveTo(0, edgeBot + 0.5); g.lineTo(W, edgeBot + 0.5); g.stroke();
    g.font = "600 12.5px ui-monospace, Menlo, Consolas, monospace";
    g.textAlign = "center";
    g.textBaseline = "top";
    for (var f = first; f <= hi; f += step) {
      var x = ((f - lo) / span) * W;
      if (x < 12 || x > W - 12) continue;
      dbg.rulerTicks.push({ f: f, x: Math.round(x), centre: false });
      /* major tick under each number - was rgba(255,255,255,.14), too faint to see.
         Now a clearly visible white bar. */
      g.strokeStyle = bottom ? "rgba(255,255,255,.55)" : "rgba(255,255,255,.60)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(x + 0.5, bottom ? H - 13 : 0);
      g.lineTo(x + 0.5, (bottom ? H - 13 : 0) + 5);
      g.stroke();
      var lbl = span < 120000 ? (f / 1000).toFixed(0) + " kHz"
              : span < 3000000 ? (f / 1e6).toFixed(3)
              : (f / 1e6).toFixed(2);
      labels.push(lbl);
      /* every grid tick is a plain, equal label - NO special bold/cyan treatment
         for the frequency that happens to sit under the centre marker. The old
         "centre" branch snapped that one tick to the exact middle and rounded it
         to the dial, which made it stand out, read inaccurately and crowd the
         ruler. The dial itself is still marked by the drawn centre line/marker. */
      g.font = "600 12.5px ui-monospace, Menlo, Consolas, monospace";
      /* dimmer than before - the owner said it was too bright against the panel */
      g.fillStyle = "rgba(168,199,216,.92)";
      g.fillText(lbl, x, y + 3);
    }
    /* Minor subdivision ticks between the labelled marks - like a VFO ruler.
       Each labelled step is split into 4 equal parts so you get a small bar at
       25/50/75 between the major numbers, giving a real ruler feel.
       USER REQUEST (visible): these were rgba(160,185,210,.35) - a faint grey-blue
       no one could see. Now bright white so the quarter/three-quarter marks read
       clearly against the dark spectrum. */
    var mStep = step / 4;                 /* 4 subdivisions per major cell */
    var majorH = 5;                       /* length of a major tick on the top strip */
    g.lineWidth = 1;
    for (var mf = first; mf <= hi; mf += mStep) {
      var rem = ((mf - first) % step) / step;      /* 0..1 within a major cell */
      if (rem < 0.000001 || rem > 0.999999) continue;  /* that IS the major tick */
      var tart = rem * (majorH - 1);               /* longer toward the major mark */
      if (tart < 0) tart = 0;
      var mx = ((mf - lo) / span) * W;
      if (mx < 1 || mx > W - 1) continue;
      /* 25/50/75 marks: white and clearly visible; the half (rem~0.5) ticks slightly
         longer for a bit of hierarchy, the quarters a touch shorter */
      var isHalf = Math.abs(rem - 0.5) < 0.02;
      g.strokeStyle = isHalf ? "rgba(255,255,255,.95)" : "rgba(255,255,255,.72)";
      g.beginPath();
      g.moveTo(mx + 0.5, 0);
      g.lineTo(mx + 0.5, (isHalf ? 1.0 : 0.6) + tart);
      g.stroke();
    }
    g.restore();
    S.rulerLabels = labels;
  }

  /* ============================================== station text (RDS)
     WFM carries RDS: station name (PS), programme type, "now playing" from RadioText
     Plus (artist/title) and scrolling RadioText - the IDs and titles stations send.
     The receiver delivers it as JSON: {type:"secondary_demod", value:{...}}. */
  function rdsTags(v) {
    var out = {};
    try {
      var arr = v && v.radiotext_plus && v.radiotext_plus.tags;
      if (Array.isArray(arr)) arr.forEach(function (o) {
        if (!o) return;
        if (o.name !== undefined && o.value !== undefined) out[String(o.name)] = String(o.value);
        else Object.keys(o).forEach(function (k) { out[k] = o[k]; });
      });
      else if (arr && typeof arr === "object") Object.keys(arr).forEach(function (k) { out[k] = arr[k]; });
    } catch (e) {}
    return out;
  }
  /* ---- digital decoder output panel ------------------------------------
     digimode decodes (FT8/FT4 wsjt spots, APRS/AIS, CW, pager, sonde, ACARS,
     ADS-B, ...) arrive as {"type":"secondary_demod","value":{...}} with
     per-mode fields. We turn whichever fields arrive into a readable line and
     log it, so the driver can SEE what the decoder is producing. */
  function decText(v) {
    if (!v || typeof v !== "object") return "";
    try {
      /* WSJT-X family decodes from the RECEIVER'S OWN decoder (FT8/FT4/JT65/JT9/
         WSPR/Q65). OpenWebRX parses jt9's output into
         {timestamp, db, dt, freq, msg, callsign?, locator?} and ships it as a
         secondary_demod message - so this is the radio decoding the air, not a
         web lookup. Show the numbers that matter: signal report, time delta,
         absolute audio frequency and the message itself. */
      if (typeof v.msg === "string" && v.msg) {
        var p = [];
        if (v.db !== undefined && v.db !== null && isFinite(v.db)) p.push((v.db > 0 ? "+" : "") + v.db + " dB");
        if (v.dt !== undefined && v.dt !== null && isFinite(v.dt)) p.push("dt " + v.dt);
        if (v.freq) p.push((v.freq / 1000).toFixed(3) + " kHz");
        p.push(v.msg);
        return p.join("   ");
      }
      if (typeof v.message === "string" && v.message) return v.message;
      if (typeof v.text === "string" && v.text) return v.text;
      if (typeof v.data === "string" && v.data) return v.data;
      if (typeof v.call === "string" || typeof v.callsign === "string") {
        var bits = [];
        var call = v.call || v.callsign;
        if (call) bits.push(call);
        if (v.mode) bits.push(v.mode);
        if (v.snr !== undefined && v.snr !== null) bits.push(v.snr + " dB");
        if (v.dt) bits.push(v.dt + "s");
        if (v.freq) bits.push("F=" + v.freq);
        if (typeof v.message === "string") bits.push(v.message);
        return bits.join("  ");
      }
      if (typeof v.sender === "string" && v.sender) {
        var b2 = [];
        if (v.sender) b2.push(v.sender);
        if (v.addressee) b2.push(">" + v.addressee);
        if (v.path && v.path.length) b2.push("via " + v.path.join(","));
        if (v.symbol) b2.push(v.symbol);
        if (v.comment) b2.push(v.comment);
        if (b2.length) return b2.join("  ");
      }
      var arr = [];
      for (var k in v) {
        if (k === "type" || k === "mode") continue;
        var val = v[k];
        if (val === null || val === undefined) continue;
        if (typeof val === "boolean" || typeof val === "number") arr.push(k + "=" + val);
        else if (typeof val === "string" && val) arr.push(val);
      }
      return arr.slice(0, 8).join("  ");
    } catch (e) { return ""; }
  }
  /* Determines whether the current mode needs the decoder window open, and
     shows/hides it accordingly. Plain voice modes (AM/FM/SSB) hide it completely. */
  function syncDecPanel() {
    var m = S.mode;
    var dm = S.allModes && S.allModes[m];
    var isDigi = !!(dm && dm.type === "digimode");
    /* only plain analog cw arms the CLIENT tone decoder; cwskimmer etc are server decoders */
    var isCW = (m === "cw" || /^cw-/.test(m)) && !isDigi;
    var needs = !!(isCW || isDigi);
    S.cwAuto = isCW;          /* CW decoder only runs on the analog CW mode */
    try { decShow(needs); } catch (e) {}
    try { syncRdsPanel(); } catch (e) {}   /* FM/AM broadcast info card */
    try { if (S._cwSync) S._cwSync(); } catch (e) {}
  }

  /* Show/hide the FM broadcast info (RDS) card to match the mode. It is a real
     card, not a "spawn only when a station happens to send RDS" gadget: in a
     broadcast FM mode it is VISIBLE with a waiting state (the receiver is
     normally sending RDS/service text for these), then rdsUpdate() fills the
     station / now-playing / radio-text lines live. AM has no RDS, so it is
     excluded (RDS_MODES). Off FM modes it hides. */
  function syncRdsPanel() {
    var box = el("sdrRds");
    if (!box) return;
    var want = !!RDS_MODES[S.mode];
    box.classList.toggle("hide", !want);
    if (!want) return;
    var a = el("rdsPs"), b = el("rdsNow"), c = el("rdsRt"), d = el("rdsMeta");
    /* only stamp the waiting state if there is no live data yet (don't clobber
       a station that is actively sending RDS) */
    if (a && !a.getAttribute("data-live")) { a.textContent = S.rds && S.rds.ps ? S.rds.ps : "FM · " + (S.mode || "").toUpperCase(); }
    if (d) { d.textContent = (S.rds && S.rds.meta) ? S.rds.meta : "waiting for station info…"; d.style.display = (S.rds && S.rds.meta) ? "" : "none"; }
    if (b) b.style.display = (b.textContent = (S.rds && S.rds.now) ? S.rds.now : "") ? "" : "none";
    if (c) c.style.display = (c.textContent = (S.rds && S.rds.rt) ? S.rds.rt : "") ? "" : "none";
  }

  /* ============================================ DIGITAL VOICE CALLER ID
     Who is talking on DMR / YSF / D-STAR / NXDN / M17. The receiver's own
     decoder (dsdcc + codecserver) knows the IDs and the RadioID/talker-alias
     lookup adds the callsign, and OpenWebRX ships all of it as a "metadata"
     message. Nothing displayed it, so the panel sat blank. */
  function dvModeOf(v) {
    if (!v || typeof v !== "object") return "";
    var m = String(v.mode || v.modulation || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (m === "DSTAR") return "D-STAR";
    if (m === "DMR" || m === "YSF" || m === "NXDN" || m === "M17" || m === "P25") return m;
    /* some builds omit mode - recognise by the fields present */
    if (v.ourcall || v.yourcall || v.departure || v.destination && v.message) return "D-STAR";
    if (v.talkeralias || v.additional) return "DMR";
    if (v.up !== undefined && v.down !== undefined) return "YSF";
    return "";
  }
  function dvWho(call, name) {
    call = String(call == null ? "" : call).trim();
    name = String(name == null ? "" : name).trim();
    if (!call) return name;
    return name ? call + " (" + name + ")" : call;
  }
  function dvLabel(v) {
    var mode = dvModeOf(v);
    if (!mode) return "";
    var sync = String(v.sync || "");
    if (sync && sync !== "voice") return "";        /* data burst, not a talker */
    var call = "", name = "", dest = "", ts = "";
    if (mode === "DMR") {
      var a = v.additional || {};
      call = a.callsign || "";
      name = (((a.fname || "") + " " + (a.surname || "")).trim()) || a.name || "";
      var al = String(v.talkeralias || "");
      if (al) {
        var mm = /^([A-Z0-9]{3,})[\s,]+(.*)$/i.exec(al);
        if (mm) { if (!call) call = mm[1]; if (!name) name = mm[2]; }
        else if (!call) call = al;
      }
      if (!call && v.source) call = String(v.source);
      if (v.target && String(v.target) !== "0") {
        dest = (String(v.type || "group").toLowerCase() === "direct" ? "ID " : "TG ") + v.target;
      }
      if (v.slot === 0 || v.slot === 1) ts = " TS" + (v.slot + 1);
      /* RadioID record (enriched server-side): where they are */
      var locParts = [];
      var locKeys = ["city", "state", "country"];
      for (var li = 0; li < locKeys.length; li++) {
        var lv = a[locKeys[li]] ? String(a[locKeys[li]]).trim() : "";
        if (lv) locParts.push(lv);
      }
      var loc = locParts.join(", ");
      var who = dvWho(call, name);
      if (!who) return "";
      return "DMR" + ts + " \u00b7 " + who + (loc ? " \u00b7 " + loc : "") + (dest ? " \u2192 " + dest : "");
    }
    if (mode === "YSF") {
      call = String(v.source || "");
      dest = String(v.down || v.up || "");
      if (!call) return "";
      return "YSF \u00b7 " + dvWho(call) + (dest && dest !== "ALL" ? " \u2192 " + dest : "");
    }
    if (mode === "D-STAR") {
      call = String(v.ourcall || "");
      dest = String(v.yourcall || "");
      var dvDest = String(v.destination || "");
      if (!call) return "";
      return "D-STAR \u00b7 " + dvWho(call) + (dest ? " \u2192 " + dest : "") +
             (dvDest ? " \u00b7 " + dvDest : "");
    }
    if (mode === "NXDN") {
      call = String(v.source || "");
      if (!call) return "";
      return "NXDN \u00b7 " + dvWho(call, v.name) + (v.destination ? " \u2192 " + v.destination : "");
    }
    if (mode === "M17" || mode === "P25") {
      call = String(v.source || "");
      if (!call) return "";
      return mode + " \u00b7 " + dvWho(call, v.name) + (v.destination ? " \u2192 " + v.destination : "");
    }
    return "";
  }
  var _dvLast = "";
  function dvMeta(v) {
    var lbl = dvLabel(v);
    if (!lbl) return false;
    var t = el("sdrDecTitle");
    if (t) t.textContent = lbl;                  /* stays put while they talk */
    try { decShow(true); } catch (e) {}
    if (lbl !== _dvLast) {                        /* one log line per new talker */
      _dvLast = lbl;
      var box = el("sdrDecLog");
      if (box) {
        var d = new Date();
        var p2 = function (n) { return (n < 10 ? "0" : "") + n; };
        var row = document.createElement("div");
        row.className = "dmsg";
        var l2 = document.createElement("span");
        l2.className = "dlbl";
        l2.textContent = p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds()) + "  ";
        var b2 = document.createElement("span");
        b2.className = "dbody";
        b2.textContent = lbl;
        row.appendChild(l2); row.appendChild(b2);
        box.insertBefore(row, box.firstChild);
        while (box.children.length > 80) box.removeChild(box.lastChild);
      }
    }
    return true;
  }

  function decShow(show) {
    var p = el("sdrDec");
    if (p) (show ? p.classList.remove("hide") : p.classList.add("hide"));
  }
  function decAdd(v) {
    if (!v || typeof v !== "object") return;
    var txt = decText(v);
    if (!txt) return;
    var mode = v.mode || S.mode || "DIG";
    var box = el("sdrDecLog");
    if (!box) return;
    /* only auto-open the panel when the current mode needs a decoder (a stale
       digimode message arriving while in AM/FM/SSB must not yank it open) */
    var dm3 = S.allModes && S.allModes[S.mode];
    var needNow = S.cwAuto || (dm3 && dm3.type === "digimode") || /^cw/i.test(S.mode) || /dig/i.test(String(v.type||""));
    if (needNow) decShow(true);
    var t = el("sdrDecTitle");
    if (t) t.textContent = "DIG \u00b7 " + String(mode).toUpperCase();
    var row = document.createElement("div");
    row.className = "dmsg";
    var lbl = document.createElement("span");
    lbl.className = "dlbl";
    var d = new Date();
    lbl.textContent = (d.getHours() < 10 ? "0" : "") + d.getHours() + ":" +
      (d.getMinutes() < 10 ? "0" : "") + d.getMinutes() + ":" +
      (d.getSeconds() < 10 ? "0" : "") + d.getSeconds() + "  ";
    var body = document.createElement("span");
    body.className = "dbody";
    body.textContent = txt;
    row.appendChild(lbl); row.appendChild(body);
    box.insertBefore(row, box.firstChild);
    while (box.children.length > 80) box.removeChild(box.lastChild);
  }
  /* ================================================= SSTV
     OpenWebRX delivers received SSTV pictures as `secondary_demod` messages:
       header   { mode:"SSTV", timestamp, width, height, sstvMode, frequency, filename }
                (width>0, no `line`)  -> create a fresh canvas for a new image
       scanline { width, height, line, pixels }  (has `line` + base64 `pixels`)
                -> decode one BGR row and draw it at y=line
     The app previously dropped these (decAdd only renders text), so pictures
     never appeared. We keep a small canvas inside the decoder window and paint
     rows as they land; when a header starts a new image the canvas resets. */
  var SSTV = { canvas: null, ctx: null, width: 0, height: 0, last: 0 };
  function sstvOpen() { try { decShow(true); } catch (e) {} }
  function sstvReset() {
    try { SSTV.canvas = null; SSTV.ctx = null; SSTV.width = 0; SSTV.height = 0; } catch (e) {}
  }
  function sstvMsg(v) {
    try {
      var hasPix = v && typeof v === "object" && v.width > 0 && v.height > 0 && v.line >= 0 && typeof v.pixels === "string";
    } catch (e) { hasPix = false; }
    if (hasPix || (v && v.width > 0 && v.height > 0 && String(v.mode || "").toLowerCase() === "sstv")) return true;
    return false;
  }
  function sstvPush(v) {
    if (!v || typeof v !== "object") return;
    try { sstvOpen(); } catch (e) {}
    var host = el("sdrSstv");
    if (!host) { sstvReset(); return; }
    /* header: a brand-new image starts */
    if (v.width > 0 && v.height > 0 && v.line === undefined) {
      var cvs = document.createElement("canvas");
      cvs.width = Math.max(1, Math.floor(v.width));
      cvs.height = Math.max(1, Math.floor(v.height));
      cvs.style.width = "100%";
      cvs.style.height = "auto";
      cvs.style.maxHeight = "420px";
      cvs.style.objectFit = "contain";
      cvs.style.imageRendering = "pixelated";
      host.innerHTML = "";
      host.style.display = "";
      host.appendChild(cvs);
      SSTV.canvas = cvs; SSTV.ctx = cvs.getContext("2d");
      SSTV.width = cvs.width; SSTV.height = cvs.height;
      var t = el("sdrDecTitle");
      if (t && S.mode) t.textContent = "SSTV · " + (v.sstvMode && String(v.sstvMode).toUpperCase() || "RX");
      /* a header that carries its own baseline too (some builds send a full row) */
      if (typeof v.pixels === "string") _sstvRow(v.pixels, v.width, 0);
      return;
    }
    /* scanline: one decoded row */
    if (v.width > 0 && v.height > 0 && v.line >= 0 && typeof v.pixels === "string") {
      /* if no canvas yet (missed the header), make one */
      if (!SSTV.canvas || SSTV.width !== Math.floor(v.width)) {
        var cv2 = document.createElement("canvas");
        cv2.width = Math.max(1, Math.floor(v.width));
        cv2.height = Math.max(1, Math.floor(v.height));
        cv2.style.width = "100%"; cv2.style.height = "auto"; cv2.style.maxHeight = "420px";
        cv2.style.imageRendering = "pixelated";
        host.innerHTML = ""; host.style.display = "";
        host.appendChild(cv2);
        SSTV.canvas = cv2; SSTV.ctx = cv2.getContext("2d");
        SSTV.width = cv2.width; SSTV.height = cv2.height;
      }
      _sstvRow(v.pixels, Math.floor(v.width), Math.floor(v.line));
      return;
    }
  }
  function _sstvRow(b64, w, y) {
    if (!b64 || !SSTV.ctx || w < 1) return;
    try {
      var raw = atob(b64);
      var row = SSTV.ctx.createImageData(w, 1);
      var A = row.data;
      /* BMP rows are 3 bytes/pixel BGR (rle=false), or 1 byte/pixel greyscale if "depth"==8.
         OpenWebRX's SSTV server uses the BGR,24-bit form. */
      var bypx = (raw.length >= w * 3) ? 3 : (raw.length >= w ? 1 : 0);
      if (bypx === 0) return;
      var x = 0, o = 0;
      if (bypx === 3) {
        for (x = 0; x < w; x++) {
          A[o++] = raw.charCodeAt(x * 3 + 2);   /* R */
          A[o++] = raw.charCodeAt(x * 3 + 1);   /* G */
          A[o++] = raw.charCodeAt(x * 3 + 0);   /* B */
          A[o++] = 0xFF;
        }
      } else {
        for (x = 0; x < w; x++) {
          var g = raw.charCodeAt(x);
          A[o++] = g; A[o++] = g; A[o++] = g; A[o++] = 0xFF;
        }
      }
      try { SSTV.ctx.putImageData(row, 0, Math.max(0, Math.min(SSTV.height - 1, y))); } catch (e) {}
    } catch (e) {}
  }
  function decHandle(v) {
    /* only surface non-RDS decode messages - RDS (ps/radiotext/service fields)
       is handled by rdsUpdate and would just clutter the decoder log */
    if (!v || typeof v !== "object") return;
    if (v.prog_type && v.radiotext) return;
    if (v.pi && (v.ps || v.radiotext)) return;
    /* SSTV pictures are routed to the canvas viewer, everything else to text */
    if (sstvMsg(v)) { sstvPush(v); return; }
    decAdd(v);
  }

  /* ================================================ AVIATION (ADS-B / ACARS)
     OpenWebRX+ decodes these itself (dump1090 for ADSB, acarsdec for ACARS, plus
     VDL2/HFDL/UAT) and delivers the results as ordinary secondary_demod messages
     - the SAME wrapper as FT8/APRS - with an UPPERCASE mode and two shapes:

       position update: {mode:"ADSB", callsign, lastseen,
                         location:{type:"latlon", lat, lon, altitude, aircraft,
                                   flight, icao, vspeed, squawk, origin,
                                   destination, route, rssi, comment, ...}}
       data message:    {mode:"ACARS"|"VDL2"|"HFDL", flight, aircraft, type,
                         timestamp, ...}

     The app used to push all of these into the text decoder, which shows nothing
     for them (a position update has no .text), so aeronautical decoding looked
     dead in the app even while the receiver's own page showed planes and text. */
  var AVIATION = { ADSB: 1, ACARS: 1, VDL2: 1, HFDL: 1, UAT: 1 };
  var AIRX = { list: {}, log: [], n: 0 };

  function aviationMsg(v) {
    if (!v || typeof v !== "object") return false;
    var mode = String(v.mode || "").toUpperCase();
    if (!AVIATION[mode]) return false;
    var loc = v.location || null;
    var cs = String(v.callsign || (loc && loc.flight) || (loc && loc.icao) || "").trim();
    var now = Date.now();

    if (loc && typeof loc.lat === "number" && typeof loc.lon === "number") {
      var key = cs || (loc.icao || "") || ("?" + Math.round(loc.lat * 100));
      AIRX.list[key] = {
        cs: key, mode: mode, lat: loc.lat, lon: loc.lon,
        alt: (typeof loc.altitude === "number" ? loc.altitude : null),
        vs: (typeof loc.vspeed === "number" ? loc.vspeed : null),
        type: loc.aircraft || "", flight: loc.flight || "",
        icao: loc.icao || "", route: loc.route || "",
        from: loc.origin || "", to: loc.destination || "",
        squawk: loc.squawk || "", rssi: (typeof loc.rssi === "number" ? loc.rssi : null),
        seen: now
      };
    }
    var data = v.text || v.type || v.message || "";
    if (!loc || !(typeof loc.lat === "number")) {
      AIRX.log.unshift({ t: now, mode: mode,
        flight: String(v.flight || (loc && loc.flight) || cs || ""),
        aircraft: String(v.aircraft || (loc && loc.aircraft) || ""),
        data: String(data).slice(0, 300) });
      if (AIRX.log.length > 220) AIRX.log.length = 220;
    }
    AIRX.n++;
    airRender();
    return true;
  }

  function airRender() {
    var box = el("sdrAir");
    if (!box) return;
    var now = Date.now();
    var planes = [];
    for (var k in AIRX.list) {
      var a = AIRX.list[k];
      if (now - a.seen > 5 * 60 * 1000) { delete AIRX.list[k]; continue; }   /* stale */
      planes.push(a);
    }
    planes.sort(function (x, y) { return (y.alt || 0) - (x.alt || 0); });
    var head = el("sdrAirHead");
    if (head) head.textContent = "Aircraft " + planes.length + " \u00b7 msgs " + AIRX.log.length;
    var lb = el("sdrAirList");
    if (lb) {
      lb.innerHTML = planes.slice(0, 40).map(function (a) {
        var bits = [];
        if (a.alt !== null) bits.push(Math.round(a.alt) + "ft");
        if (a.vs) bits.push((a.vs > 0 ? "\u2191" : "\u2193") + Math.abs(Math.round(a.vs)) + "fpm");
        if (a.type) bits.push(a.type);
        if (a.from || a.to) bits.push((a.from || "?") + "\u2192" + (a.to || "?"));
        else if (a.route) bits.push(a.route);
        return '<div class="airow"><b>' + airEsc(a.cs || a.icao || "?") + '</b> ' +
               '<i>' + airEsc(a.mode) + '</i> ' + airEsc(bits.join(" \u00b7 ")) + '</div>';
      }).join("") || '<div class="airow dim">waiting for aircraft\u2026</div>';
    }
    var lg = el("sdrAirLog");
    if (lg) {
      lg.innerHTML = AIRX.log.slice(0, 60).map(function (m) {
        var hh = new Date(m.t).toTimeString().slice(0, 8);
        return '<div class="airow"><b>' + airEsc(m.flight || m.aircraft || "?") + '</b> ' +
               '<i>' + airEsc(m.mode) + '</i> ' + hh + ' ' + airEsc(m.data) + '</div>';
      }).join("") || '<div class="airow dim">waiting for ACARS text\u2026</div>';
    }
    if (box.classList.contains("hide") && (planes.length || AIRX.log.length)) box.classList.remove("hide");
  }
  function airEsc(x) {
    return String(x === undefined || x === null ? "" : x)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  /* ================================================= CLIENT-SIDE CW/MORSE DECODER
     CW is an ANALOG demod: the receiver gives us the keyed beat tone in the audio
     stream but never sends decoded text (that only happens for digimodes). The
     decoder window used to stay empty on CW. This reads the demodulated PCM via
     cwDec.input() (called from pushAudio), finds the beat tone (auto-tune) and
     decodes dits/dahs locally into the same sdrDecLog panel. */
  var MORSE = { ".-":"A","-...":"B","-.-.":"C","-..":"D",".":"E","..-.":"F",
    "--.":"G","....":"H","..":"I",".---":"J","-.-":"K",".-..":"L","--":"M","-.":"N",
    "---":"O",".--.":"P","--.-":"Q",".-.":"R","...":"S","-":"T","..-":"U","...-":"V",
    ".--":"W","-..-":"X","-.--":"Y","--..":"Z","-----":"0",".----":"1","..---":"2",
    "...--":"3","....-":"4",".....":"5","-....":"6","--...":"7","---..":"8","----.":"9",
    ".-.-.-":".","--..--":",","..--..":"?","-.-.--":"!","-....-":"-","-..-.":"/",
    ".-..-.":"\"","...-..-":"$","-.--.":"(","-.--.-":")","..--.-":"_",".-...":"&",
    "-...-":"=","...---...":"SOS" };
  var CW_DEC = (function () {
    var tone = 650, unit = 1.3 / 18;                      /* adaptive dit length (s) */
    var w2 = Math.cos(4 * Math.PI * tone / 12000);        /* Goertzel 2*cos(2πf/rate) */
    var s1 = 0, s2 = 0;
    function setTone(f) {
      tone = f;
      w2 = Math.cos(2 * Math.PI * f / 12000) * 2;
    }
    setTone(tone);
    var dBuf = [], running = true, autoTune = true;
    var level = false, deb = 0, inMark = false;
    var clk = 0;                        /* running time (s) for mark/space timing */
    var markStart = 0, markEnd = 0, spaceDur = 0;
    var els = [], marks = [];           /* element list + recent mark durations */
    var settle = 30, floor = 0.0, env = 0, peak = 0, lastCharOut = "", lastScan = 0;
    var anyChar = false;                /* set once a real character has been decoded */
    function feed(i16, r) {
      if (!running) return;
      r = r || 12000; var n = i16.length;
      for (var i = 0; i < n; i++) {
        var x = i16[i] / 32768;
        dBuf.push(x); if (dBuf.length > 1200) dBuf.shift();
        var s0 = w2 * s1 - s2 + x; s2 = s1; s1 = s0;
        if ((i & 127) === 127) {          /* 128-sample block (~10.7 ms) - stable Goertzel magnitude; keep this size (64 made the tone estimate noisy -> garbage) */
          var gg = s1 * s1 + s2 * s2 - w2 * s1 * s2;
          var g = gg > 0 ? Math.sqrt(gg) : 0;
          s1 = 0; s2 = 0; block(g, 128 / r);
        }
      }
    }
    function scanTone() {
      var d = dBuf, N = d.length; if (N < 400) return;
      /* find the loudest steady tone, but only recompute this a few times per
         second - re-locking on every block makes the decoder chase the noise */
      var best = tone, be = 1e-9;
      for (var f = 350; f <= 1100; f += 20) {
        var w = Math.cos(2 * Math.PI * f / 12000) * 2, a = 0, b = 0, x;
        for (var j = 0; j < N; j++) { x = d[j]; var q = w * a - b + x; b = a; a = q; }
        var gg = a * a + b * b - w * a * b;
        if (gg > be) { be = gg; best = f; }
      }
      /* only move if the found tone is actually strong relative to noise */
      if (be > floor * floor * 40) setTone(best);
    }
    function block(m, dt) {
      /* envelope + noise floor (floor only on quiet) */
      if (m > env) env += (m - env) * 0.3; else env += (m - env) * 0.03;
      floor = floor * 0.9998 + (Math.min(m, env * 0.5)) * 0.0002;
      if (m > peak) peak = m; else peak *= 0.9996;    /* slow-decaying max */
      if (settle > 0) { settle--; peak = m; return; }
      var now = Date.now();
      if (autoTune && now - lastScan > 1500) { lastScan = now; try { scanTone(); } catch (e) {} }
      /* gate relative to the keyed-tone peak so band noise can't trigger marks:
         a real dit/dah is a big fraction of the peak, noise is well below it */
      var thr = Math.max(floor*0.0, peak * 0.35, 0.006);
      var on = m > thr;
      /* hysteresis on the level: require TWO blocks of agreement to flip.
         A single noise/crackle spike above the threshold lasts ~1 block; two
         blocks of agreement reject it. (A 2-block minimum also caps the fastest
         resolvable keying near ~56 wpm, which is well above any practical hand-sent
         CW - keeping the decode clean matters far more than chasing the readout.) */
      if (on !== level) { if (++deb >= 2) { edgeFlip(on); level = on; deb = 0; } }
      else deb = 0;
      clk += dt;
      /* trailing silence - flush a half-finished character ONLY after a genuine
         long STOP that is clearly beyond a word gap (>8u), never inside a word gap,
         and never reset markEnd here. Resetting markEnd mid-gap made the next
         key-down re-measure a short spaceDur and drop the word break. With the
         word test above (spaceDur > 5u) applied independently, word spacing now
         survives on whatever gap the sender actually sends. */
      if (!on && !level && !inMark && els.length &&
          (clk - markEnd) > 8.0 * unit) {
        emitChar();                             /* stop-of-transmission: last character */
      }
    }
    function edgeFlip(on) {
      if (on) {                                /* key-down: a mark begins */
        spaceDur = clk - markEnd;              /* gap since the previous mark ended */
        /* CW gaps: intra-char = 1u, inter-char = 3u, inter-word = 7u. Split on the
           gap itself (NOT gated by pending chars): >2u ends the char, >5u ALSO emits
           a word break. Keeping the word test independent of els.length is what lets
           words separate even after a flush has already consumed the character. */
        if (spaceDur > 2.0 * unit && els.length) emitChar();
        if (spaceDur > 5.0 * unit && anyChar) put(" ");
        markStart = clk;
        inMark = true;
      } else {                                 /* key-up: the mark ends */
        var md = clk - markStart;
        if (inMark && md >= 0.010) {
          els.push(md);                         /* raw duration; dit/dah decided at char */
          marks.push(md); if (marks.length > 14) marks.shift();
          recomputeUnit();
        }
        markEnd = clk;
        inMark = false;
      }
    }
    function recomputeUnit() {
      /* Self-clustering unit estimate that works at any speed: the SHORTEST marks
         in a run are the dits, so take the median of the low ~45% cluster and SNAP
         hard toward it (small smoothing) so the char/word gap thresholds follow
         the actual speed within the first couple of characters. */
      if (marks.length < 4) return;
      var s = marks.slice().sort(function (a, b) { return a - b; });
      var k = Math.max(2, Math.round(s.length * 0.45));
      var lo = [];
      for (var i = 0; i < k; i++) lo.push(s[i]);
      var mid = lo[Math.floor(lo.length / 2)];
      if (mid < 0.008 || mid > 0.40) return;
      unit = unit * 0.12 + mid * 0.88;
    }
    function emitChar() {
      if (!els.length) { return; }
      /* classify dit/dah against the SHORTEST mark in THIS character (dit:dah ~ 1:3),
         not the global unit - so the very first character decodes correctly no
         matter what speed was set going in */
      var lo = Infinity;
      for (var j = 0; j < els.length; j++) if (els[j] < lo) lo = els[j];
      var cut = lo * 1.6;                 /* halfway in log-space between 1x and 3x */
      var seq = "";
      for (var i = 0; i < els.length; i++) seq += (els[i] > cut ? "-" : ".");
      els.length = 0;
      var c = MORSE[seq];
      if (seq === "...---...") put("SOS");
      else if (c) put(c);
    }
    function put(txt) {
      /* collapse runs of spaces so timing overlaps never double-space the output */
      var box = el("sdrDecLog"); if (!box) return;
      if (txt === " ") { if (lastCharOut === " ") return; lastCharOut = " "; }
      else { lastCharOut = txt; anyChar = true; }
      var title = el("sdrDecTitle");
      if (title) title.textContent = "CW \u00b7 " + Math.round(tone) + " Hz \u00b7 " + Math.round(1.2 / unit) + " wpm";
      /* only re-open the panel if we are genuinely in a CW mode */
      if (S.cwAuto) { var pr = box.parentElement; if (pr) pr.classList.remove("hide"); }
      /* append the characters to ONE running line so it reads horizontally like
         normal text, wrapping naturally by width - no timestamp per letter */
      var live = box.querySelector(".cwlive");
      if (!live) {
        live = document.createElement("div");
        live.className = "dmsg cwlive";
        var bd = document.createElement("span"); bd.className = "dbody cwbody"; bd.textContent = "";
        live.appendChild(bd);
        box.appendChild(live);
      }
      var bd = live.querySelector(".cwbody");
      if (bd) bd.textContent = (bd.textContent || "") + txt;
      while (box.children.length > 80) box.removeChild(box.firstChild);
    }
    return {
      feed: feed, reset: function () { settle = 30; els.length = 0; marks = []; level = false; inMark = false; deb = 0; unit = 1.3 / 18; },
      running: function (b) { if (b !== undefined) running = !!b; return running; },
      autoTune: function (b) { if (b !== undefined) autoTune = !!b; return autoTune; },
      tone: function (f) { if (f) setTone(f); return Math.round(tone); },
      status: function () { return { tone: Math.round(tone), wpm: Math.round(1.2 / unit) }; }
    };
  })();

  function rdsUpdate(v) {
    if (!v || typeof v !== "object") return;
    var g = rdsTags(v);
    var ps = g["stationname.short"] || g["stationname.long"] || v.ps || "";
    var artist = g["item.artist"] || "", title = g["item.title"] || "";
    var now = artist && title ? (artist + " \u2013 " + title) : (artist || title || "");
    var rt = v.radiotext || "";
    /* The meta line should show useful info, not diagnostics. Drop the raw PI
       hex (0xD1F3... - cryptic). KEEP the program type ("Sports", "News", "Rock")
       and "now playing" tag text - on many stations those are the ONLY RDS
       fields they transmit, so showing them is what fills the card. */
    var parts = [];
    if (v.prog_type) parts.push(v.prog_type);
    if (g["programme.now"]) parts.push(g["programme.now"]);
    if (!ps && !now && !rt && !parts.length) return;      /* nothing worth showing */
    S.rds = { ps: ps, now: now, rt: rt, meta: parts.join(" \u00b7 ") };
    var box = el("sdrRds");
    if (!box) return;
    box.classList.remove("hide");
    var a = el("rdsPs"), b = el("rdsNow"), c = el("rdsRt"), d = el("rdsMeta");
    if (a) { a.setAttribute("data-live", "1"); a.textContent = ps || "RDS"; }
    if (b) { b.textContent = now; b.style.display = now ? "" : "none"; }
    if (c) { c.textContent = rt; c.style.display = rt ? "" : "none"; }
    if (d) { d.textContent = S.rds.meta; d.style.display = S.rds.meta ? "" : "none"; }
  }
  function wireRds() {
    if (el("sdrRds")) return;
    /* sits right BELOW the mode buttons (the owner wanted the FM info next to the
       modes, not buried under the S-meter - and the strip vanished out of sight) */
    var anchor = el("sdrModes") || el("sdrDec") ||
                 document.querySelector("#sdrView .sdr-modes") ||
                 document.querySelector(".sdr-meter") || el("sdrModes");
    if (!anchor || !anchor.parentNode) return;
    var box = document.createElement("div");
    box.id = "sdrRds";
    box.className = "sdr-rds hide";
    box.innerHTML = '<div class="rds-line1"><span id="rdsPs">RDS</span>' +
                    '<span id="rdsMeta" class="rds-meta"></span></div>' +
                    '<div id="rdsNow" class="rds-now"></div>' +
                    '<div id="rdsRt" class="rds-rt"></div>';
    /* insert immediately after the mode row */
    if (anchor.nextSibling) anchor.parentNode.insertBefore(box, anchor.nextSibling);
    else anchor.parentNode.appendChild(box);
    var st = document.getElementById("sdrDigStyle");
    if (st && st.textContent.indexOf(".sdr-rds{") < 0) {
      st.textContent += ".sdr-rds{margin:6px 0 2px;padding:5px 8px;border:1px solid #1d3a52;" +
        "border-radius:7px;background:rgba(10,30,45,.55);font-size:12px;line-height:1.35}" +
        ".sdr-rds.hide{display:none!important}" +
        ".rds-line1{display:flex;gap:8px;align-items:baseline}" +
        "#rdsPs{font-weight:800;color:#00e5ff;letter-spacing:.4px}" +
        ".rds-meta{opacity:.75;font-size:11px}" +
        ".rds-now{font-weight:700;color:#ffd166;margin-top:2px}" +
        ".rds-rt{opacity:.88;margin-top:1px}";
    }
  }

  function drawTuneCursor(g, W, H) {
    if (S.tuneAt === null || S.tuneAt === undefined || !g) return;
    var x = Math.round(S.tuneAt * W) + 0.5;
    g.save();
    g.strokeStyle = "#ffb020";
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
    g.restore();
  }


  function layoutCanvases() {
    var sp = el("sdrSpectrum"), wt = el("sdrWater");
    if (!sp || !wt) return;

    var w = Math.max(240, sp.clientWidth || 0);
    var sh = Math.max(50, sp.clientHeight || 90);
    if (sp.width !== w || sp.height !== sh) { sp.width = w; sp.height = sh; }
    S.spec = sp; S.sctx = sp.getContext("2d");

    var wh = Math.max(80, wt.clientHeight || 220);
    if (wt.width !== w || wt.height !== wh) { wt.width = w; wt.height = wh; }
    S.water = wt; S.wctx = wt.getContext("2d");

    var bins = S.fftSize || 512;
    if (!S.hist || S.hist.width !== bins || S.hist.height !== wh) {
      S.hist = document.createElement("canvas");
      S.hist.width = bins; S.hist.height = wh;
      S.hctx = S.hist.getContext("2d");
      S.hctx.fillStyle = "#04070c";
      S.hctx.fillRect(0, 0, bins, wh);
    }
  }

  function resetWaterfall() {
    if (!S.hctx || !S.hist) return;
    S.hctx.fillStyle = "#04070c";
    S.hctx.fillRect(0, 0, S.hist.width, S.hist.height);
  }

  /* Build a 256-entry table by interpolating the receiver's own colour stops
     (config.waterfall_colors, e.g. ZoranWaterfall: black-blue-cyan-green-yellow-red).
     Falls back to the built-in ramp when the server does not send one. */
  function buildLut(stops) {
    if (!stops || stops.length < 2) { WF_LUT = null; return; }
    var lut = new Array(256);
    for (var i = 0; i < 256; i++) {
      var v = i / 255 * (stops.length - 1);
      var a = Math.floor(v), b = Math.min(stops.length - 1, a + 1), f = v - a;
      var ca = +stops[a] || 0, cb = +stops[b] || 0;
      var r = ((ca >> 16) & 255) * (1 - f) + ((cb >> 16) & 255) * f;
      var g = ((ca >> 8) & 255) * (1 - f) + ((cb >> 8) & 255) * f;
      var bl = (ca & 255) * (1 - f) + (cb & 255) * f;
      lut[i] = "rgb(" + Math.round(r) + "," + Math.round(g) + "," + Math.round(bl) + ")";
    }
    WF_LUT = lut;
  }  packLut();


  /* Packed copies of the colour table. vToColour() hands back an "rgb(r,g,b)"
     STRING and drawWaterfall used to slice+split+coerce it PER BIN PER FRAME -
     ~1000 string operations every frame, which is what made the spectrum fall
     behind and "back up" while dragging. A Uint32 write per bin replaces it. */
  var WF_LUT32 = null, WF_LE = true;
  (function () {                              /* endianness, once */
    var b = new Uint8Array(4); new Uint32Array(b.buffer)[0] = 0x01020304;
    WF_LE = (b[0] === 4);
  })();
  function packLut() {
    if (!WF_LUT) { WF_LUT32 = null; return; }
    var p = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var q = WF_LUT[i].slice(4, -1).split(",");
      var r = +q[0] & 255, g = +q[1] & 255, bl = +q[2] & 255;
      p[i] = WF_LE ? ((255 << 24) | (bl << 16) | (g << 8) | r) | 0
                   : ((r << 24) | (g << 16) | (bl << 8) | 255) | 0;
    }
    WF_LUT32 = p;
  }
  /* fallback ramp in the same packed form, used when the receiver sent no scheme */
  function packedFallback(v) {
    var r, g, bl;
    if (v < 0.33) { var t1 = v / 0.33; r = 0; g = (t1 * 40) | 0; bl = (t1 * 150) | 0; }
    else if (v < 0.66) { var t2 = (v - 0.33) / 0.33; r = 0; g = (40 + t2 * 180) | 0; bl = (150 + t2 * 105) | 0; }
    else { var t3 = (v - 0.66) / 0.34; r = (t3 * 255) | 0; g = 255; bl = 255; }
    return WF_LE ? ((255 << 24) | (bl << 16) | (g << 8) | r) | 0
                 : ((r << 24) | (g << 16) | (bl << 8) | 255) | 0;
  }
  function vToColour(v) {                     /* 0..1 -> black-blue-cyan-white */
    v = v < 0 ? 0 : (v > 1 ? 1 : v);
    if (WF_LUT) return WF_LUT[(v * 255) | 0];
    var r, g, b;
    if (v < 0.33) { var t = v / 0.33; r = 0; g = Math.round(t * 40); b = Math.round(t * 150); }
    else if (v < 0.66) { var t2 = (v - 0.33) / 0.33; r = 0; g = Math.round(40 + t2 * 180); b = Math.round(150 + t2 * 105); }
    else { var t3 = (v - 0.66) / 0.34; r = Math.round(t3 * 255); g = 255; b = 255; }
    return "rgb(" + r + "," + g + "," + b + ")";
  }

  function drawSpectrum(f) {
    if (!S.sctx || !S.spec) return;
    var W = S.spec.width, H = S.spec.height, n = f.length;
    var g = S.sctx;
    g.clearRect(0, 0, W, H);
    g.fillStyle = "#04070c";
    g.fillRect(0, 0, W, H);

    /* faint dB gridlines */
    g.strokeStyle = "rgba(120,160,200,.13)";
    g.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach(function (frac) {
      var y = Math.round((1 - frac) * H) + 0.5;
      if (y > 0 && y < H) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    });

        /* SAME window geometry as the waterfall, so line + picture can never disagree.
       The picture is anchored to the receiver's real centre (S.drawC) - a FIXED
       frame. The dial is drawn as a moving needle on top (dialNeedleX). Tuning
       sweeps the needle across a still picture; when the needle reaches the frame
       edge the throttled setfrequency / widenProfile roll brings the next band in,
       so it stays continuous. */
var spanHz = visSpan() || (S.bw || 1) || 1;
    /* Anchor the visible slice to the receiver's real centre (frameHz = S.drawC),
       NOT the dial. The received FFT frame physically sits centred on S.drawC, so
       the picture stays fixed while the finger tunes; the dial needle moves over
       it. Offset pans across the delivered frame only when a band change re-anchors
       S.drawC. This is the same anchor the waterfall uses, so line + picture stay
       in lock-step and can never disagree. */
    var c = frameHz() || visCenterHz() || (S.drawC || 0);
    var bw = (S.bw || spanHz) || 1;
    var fLo = 0.5 + (c - spanHz / 2 - (S.drawC || 0)) / bw;   /* frame-lhs as 0..1 */
    var fW  = spanHz / bw;
    var sx = Math.max(0, Math.round(fLo * n));
    var sw = Math.max(1, Math.round(fW * n));
    if (sx + sw > n) sx = Math.max(0, n - sw);

    drawBand(g, W, H);
    /* interpolate the bin value at float frame-index 'pos' - at deep zoom the FFT
       only carries a few real bins in the window, so nearest-bin sampling shows up
       as a blocky staircase. Blending the neighbour bins turns that into a smooth,
       sharp trace instead. */
    function binVal(pos) {
      var i0 = Math.floor(pos), i1 = i0 + 1;
      if (i0 < 0) i0 = 0; if (i1 > n - 1) i1 = n - 1; if (i0 > n - 1) i0 = n - 1;
      var fr = pos - i0;
      return f[i0] * (1 - fr) + f[i1] * fr;
    }
    for (var x = 0; x < W; x++) {
      var pos = sx + (x / Math.max(1, W)) * sw;
      var v = (binVal(pos) - S.wfMin) / ((S.wfMax - S.wfMin) || 1);
      if (v < 0) v = 0; if (v > 1) v = 1;
      var y = H - v * (H - 2);
      if (x === 0) g.lineTo(0, y); else g.lineTo(x, y);
    }
    g.lineTo(W, H);
    g.closePath();
    /* The gradient wash under the curve was the "pale blue shadow that goes below the
       spectrum line" the owner circled: it is gone. The curve itself is still drawn
       (the brighter pass below), so the spectrum reads as a line, not a filled shape. */

    g.beginPath();
    for (var x2 = 0; x2 < W; x2++) {
      var pos2 = sx + (x2 / Math.max(1, W)) * sw;
      var v2 = (binVal(pos2) - S.wfMin) / ((S.wfMax - S.wfMin) || 1);
      if (v2 < 0) v2 = 0; if (v2 > 1) v2 = 1;
      var y2 = H - v2 * (H - 2);
      if (x2 === 0) g.moveTo(0, y2); else g.lineTo(x2, y2);
    }
    g.strokeStyle = "#00e5ff";
    g.lineWidth = 1.4;
    g.stroke();

    /* the moving dial needle over the FIXED frame - sits at the dial's position
       (W/2 only when the dial equals the frame centre), so tuning sweeps the
       needle across a still picture while the waterfall stays put */
    g.save();
    g.strokeStyle = CENTRE_COLOUR;
    g.lineWidth = 2;
    var nx2 = dialNeedleX(W, spanHz);
    g.beginPath(); g.moveTo(Math.max(0, Math.min(W, nx2)), 0); g.lineTo(Math.max(0, Math.min(W, nx2)), H); g.stroke();
    g.restore();
    drawFavs(g, W, H, true);
    /* dB scale down both edges: the numbers are the receiver's REAL level window
       (S.wfMin..S.wfMax), so a peak's height can be read off directly. */
    try { drawDbScale(g, W, H); } catch (e) {}
    /* no separate tuning cursor: the dial IS the needle above (it used to be
       fixed at screen centre when the picture panned under the finger - not
       anymore: the picture is fixed and the needle moves) */
  }

  /* Signal scale down both edges of the spectrum, labelled in S-UNITS.
     The labels are a FIXED ladder - S1, S3, S5, S7, S9, then +10, +20, +40, +60 -
     NOT a value derived from the visible dB window. Deriving them printed odd
     readings like S9+16 / S9+36 and filled the edge with numbers that crowded each
     other (the owner's complaint), and it also stopped at whatever the window
     happened to hold instead of running up to +60. Each rung is a real level
     (S9 = 54 dB above S0, +60 = 114 dB above S0 in 6 dB S-units), so a peak still
     reads correctly; only the LABELS are the tidy set. Rungs outside the current
     window are skipped, and when the box is short, rungs that would overlap are
     dropped rather than squeezed. */
  var S_LADDER = [
    [0,   "S1"], [12, "S3"], [24, "S5"], [36, "S7"], [54, "S9"],
    [64,  "+10"], [74, "+20"], [94, "+40"], [114, "+60"]
  ];
  /* fallback rungs used only when the window is too narrow for the tidy ladder -
     a scale showing two numbers looks broken, so fill in the gaps */
  var S_LADDER_FINE = [
    [0, "S1"], [6, "S2"], [12, "S3"], [18, "S4"], [24, "S5"], [30, "S6"],
    [36, "S7"], [42, "S8"], [48, "S9-"], [54, "S9"], [59, "+5"], [64, "+10"],
    [69, "+15"], [74, "+20"], [84, "+30"], [94, "+40"], [104, "+50"], [114, "+60"]
  ];
  function drawDbScale(g, W, H) {
    var lo = S.wfMin, hi = S.wfMax;
    if (!isFinite(lo) || !isFinite(hi) || (hi - lo) < 1) return;
    var fsz = H < 80 ? 9 : 10;
    var minGap = fsz + 7;                    /* stop labels colliding */

    /* pick the rungs: the tidy ladder normally, the fine one only if the window
       holds fewer than three of them */
    function rungsIn(ladder) {
      var out = [];
      /* The axis is dBFS but the ladder is in dBm: convert with the SAME offset the
         meter uses (dBFS = dBm - offset), or the labels sit at the wrong height and
         an empty band shows its noise floor as "S7". */
      var _off = (S.smeterOffset === undefined ? -73 : S.smeterOffset);
      for (var k = ladder.length - 1; k >= 0; k--) {
        var db = DB_S0 + ladder[k][0] - _off;
        if (db < lo || db > hi) continue;
        var fr = (db - lo) / (hi - lo);
        out.push({ lbl: ladder[k][1], db: db, y: Math.round((1 - fr) * (H - 2)) + 1 });
      }
      return out;
    }
    var rungs = rungsIn(S_LADDER);
    if (rungs.length < 3) rungs = rungsIn(S_LADDER_FINE);
    if (!rungs.length) return;

    g.save();
    g.font = "700 " + fsz + "px ui-monospace,Menlo,Consolas,monospace";
    g.textBaseline = "middle";
    var lastY = -1e9;
    for (var i = 0; i < rungs.length; i++) {           /* top (strongest) first */
      var lbl = rungs[i].lbl;
      var y = rungs[i].y;
      if (y < fsz / 2) y = Math.ceil(fsz / 2);
      if (y > H - fsz / 2) y = Math.floor(H - fsz / 2);
      if (y - lastY < minGap) continue;                 /* too close to the one above */
      lastY = y;
      var tw = g.measureText(lbl).width;
      var th = fsz + 3;
      g.strokeStyle = "rgba(150,190,225,.30)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, y + 0.5); g.lineTo(5, y + 0.5);
      g.moveTo(W - 5, y + 0.5); g.lineTo(W, y + 0.5);
      g.stroke();
      /* left label */
      g.fillStyle = "rgba(4,7,12,.74)";
      g.fillRect(5, y - th / 2, tw + 6, th);
      g.fillStyle = "#9fd3e8";
      g.textAlign = "left";
      g.fillText(lbl, 8, y);
      /* right label */
      g.fillStyle = "rgba(4,7,12,.74)";
      g.fillRect(W - 5 - (tw + 6), y - th / 2, tw + 6, th);
      g.fillStyle = "#9fd3e8";
      g.textAlign = "right";
      g.fillText(lbl, W - 8, y);
    }
    /* unit marker so the numbers are not bare */
    g.fillStyle = "rgba(159,211,232,.85)";
    g.textAlign = "left";
    g.font = "700 " + (fsz - 1) + "px ui-monospace,Menlo,Consolas,monospace";
    g.fillText("S", 8, Math.ceil(fsz / 2) + 1);
    g.textAlign = "right";
    g.fillText("S", W - 8, Math.ceil(fsz / 2) + 1);
    g.restore();
  }

  /* Only the NEWEST fft is drawn, at most once per animation frame. Frames used to
     be drawn as they arrived; when each one costs more than the gap between them a
     backlog builds and the spectrum visibly "backs up" and then races to catch up.
     Dropping superseded frames bounds the work at one draw per frame. */
  var pendingFft = null, fftRaf = 0;
  function queueFft(f) {
    if (!f || !f.length) return;
    /* If the levels arriving are completely outside the window we are drawing with, the
       display looks dead - flat trace, black waterfall - even though the audio is fine.
       Re-fit the window automatically instead of leaving a dead screen. */
    try {
      var mn = 1e9, mx = -1e9, ok = 0;
      for (var q = 0; q < f.length; q += 8) {
        var v = f[q];
        if (isFinite(v)) { ok++; if (v < mn) mn = v; if (v > mx) mx = v; }
      }
      /* Only when the data is CLEARLY off the scale, and never within 8 seconds of the
         owner touching the sliders - otherwise this fought him and reset his floor every
         time he tried to move the top. */
      var quiet = (Date.now() - (S.wfTouchAt || 0)) > 8000;
      if (ok > 4 && quiet && ((mn > S.wfMax + 15) || (mx < S.wfMin - 15))) { S.lastFft = f; wfAuto(); }
    } catch (e) {}
    if (fftRaf) { pendingFft = f; dbg.fftDropped = (dbg.fftDropped || 0) + 1; return; }
    pendingFft = f;
    fftRaf = requestAnimationFrame(function () {
      fftRaf = 0;
      var g2 = pendingFft; pendingFft = null;
      if (!g2) return;
      var t0 = performance.now();
      try { drawSpectrum(g2); } catch (e) { window.__drawErr = "spectrum: " + (e && e.stack ? e.stack : e); }
      try { drawWaterfall(g2); } catch (e) { window.__drawErr2 = "waterfall: " + (e && e.stack ? e.stack : e); }
      try { drawSpecRulerStrip(); } catch (e) {}
      var ms = performance.now() - t0;
      dbg.fftDrawn = (dbg.fftDrawn || 0) + 1;
      dbg.fftMs = Math.round(ms);
      if (ms > (dbg.fftMsMax || 0)) dbg.fftMsMax = Math.round(ms);
    });
  }
  /* Frequency ruler drawn ON TOP of the spectrum (it was only on the waterfall, so the
     spectrum was "blind" while sliding). Rendered once per span into an offscreen strip
     and blitted, so it costs one drawImage per frame. It uses the same visCenterHz() as
     everything else, so it travels with the finger. */
  function spRuler(W) {
    /* Key the cached ruler on the SPAN alone, not the centre. During a drag the
       centre changes every pointer step; rebuilding here was what made the
       "numbers on top" redraw every frame and hold the slide back. The ruler
       is drawn at a fixed reference centre (S.rulerBase) and re-positioned by
       offset in drawSpecRulerStrip() - so it only rebuilds when you zoom. */
    var spanNow = Math.round(visSpan() || 0);
    /* Key on the FRAME ANCHOR too (not just span). S.drawC only changes on a real
       re-anchor - band/profile change, preset jump, or the receiver confirming a
       move after release - never on a per-finger-step drag (that stays a pan of
       the existing ruler, which is why it slides smoothly). Without drawC in the
       key the ruler was drawn ONCE at the first centre and never rebuilt, so after
       switching bands it kept labelling the OLD band's frequencies no matter how
       you scrolled. Including it forces a rebuild exactly when the centre moves. */
    var sig = W + "|" + spanNow + "|" + Math.round(S.drawC || visCenterHz() || 0);
    if (!S.spRulerCv || S.spRulerSig !== sig) {
      if (!S.spRulerCv) S.spRulerCv = document.createElement("canvas");
      S.rulerBase = visCenterHz();            /* freeze the centre the labels were drawn at */
      var hh = 16;
      S.spRulerCv.width = W; S.spRulerCv.height = hh;
      var oc = S.spRulerCv.getContext("2d");
      oc.clearRect(0, 0, W, hh);
      try { drawRuler(oc, W, hh, "top"); } catch (e) {}
      S.spRulerSig = sig;
    }
    return S.spRulerCv;
  }
  /* The frequency ruler as its own STRIP above the spectrum box - the owner asked for a
     ruler on top of the spectrum, not numbers inside it. Same geometry and the same
     visCenterHz(), so it travels with the finger exactly like the spectrum does. */
  function specRulerCanvas() {
    var cv = el("sdrSpecRuler");
    if (cv) return cv;
    var sp = el("sdrSpectrum");
    if (!sp || !sp.parentNode) return null;
    cv = document.createElement("canvas");
    cv.id = "sdrSpecRuler";
    cv.setAttribute("style", "display:block;width:100%;height:17px;box-sizing:border-box");
    /* keep it ABOVE the spectrum box, i.e. before the wrapper if there is one */
    var wrap = el("sdrSpecWrap");
    var before = (wrap && wrap.parentNode === sp.parentNode) ? wrap : sp;
    sp.parentNode.insertBefore(cv, before);
    return cv;
  }
  function drawSpecRulerStrip() {
    var cv = specRulerCanvas(), sp = el("sdrSpectrum");
    if (!cv || !sp || !S.center || !S.bw) return;
    var W = Math.max(120, sp.width || sp.clientWidth || 0);
    if (!W) return;
    if (cv.width !== W) cv.width = W;
    var H = 17;
    if (cv.height !== H) cv.height = H;
    var g = cv.getContext("2d");
    g.clearRect(0, 0, W, H);
    g.fillStyle = "#04070c";
    g.fillRect(0, 0, W, H);
    /* Draw the labels DIRECTLY from the dial every frame (drawRuler uses
       visCenterHz() = the dial) - NO cached strip, NO modulo-wrap blit. The old
       approach cached one strip and shifted it by (base - cur) % W, which WRAPPED
       when the dial travelled more than one span: once past one ruler-width the
       labels repeated back onto the same band and the ruler looked stuck / looping
       while the frequency display kept counting. A handful of fillText calls per
       frame is cheaper than the bug; it always shows the true frequency under the
       dial, and when the dial leaves the received frame the numbers just march
       (the waterfall blanks past the data edge, the ruler never lies). */
    try { drawRuler(g, W, H, "top"); } catch (e) {}
    /* the moving dial needle ON the ruler - it sits at the dial's position across
       the fixed frame (W/2 only when the dial is exactly on the frame centre) */
    var spanHz = visSpan() || (S.bw || 1) || 1;
    var nx = dialNeedleX(W, spanHz);
    g.strokeStyle = CENTRE_COLOUR;
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(Math.max(0.5, Math.min(W - 0.5, nx)), 0);
    g.lineTo(Math.max(0.5, Math.min(W - 0.5, nx)), H);
    g.stroke();
    dbg.specRuler = { w: W, h: H, present: true, dx: 0 };

    /* ---- PAN by dragging the ruler ---- */
    /* While zoomed in, the buffered frame is wider than the visible window. Dragging
       the ruler slides that window across the buffered data (S.panHz) so you can
       browse into the adjacent band and park the needle without the receiver moving.
       At full zoom the pan room is 0 so this is a no-op - the dial drag tunes as
       usual. Points are attributed directly to "self" / "other touchers . */
    if (!cv.dataset.panWired) {
      cv.dataset.panWired = "1";
      var pd = { on: false, x0: 0, p0: 0, moved: false };
      cv.addEventListener("pointerdown", function (ev) {
        try { cv.setPointerCapture(ev.pointerId); } catch (e) {}
        try { ev.preventDefault(); } catch (e) {}
        pd = { on: true, x0: ev.clientX, p0: S.panHz || 0, moved: false };
      });
      cv.addEventListener("pointermove", function (ev) {
        if (!pd.on) return;
        var dx = ev.clientX - pd.x0;
        if (!pd.moved && Math.abs(dx) < 5) return;    /* ignore taps / jitter */
        pd.moved = true;
        var wpx = cv.width || cv.clientWidth || W;
        var sp = visSpan() || (S.bw || 1) || 1;
        /* drag right = the picture slides right beneath the needle (grab the
           waterfall and pull it) - so the view window moves to LOWER frequency,
           matching the finger's direction */
        var pan = pd.p0 - (dx / (wpx || 1)) * sp;
        S.panHz = pan;
        clampPan();
        try { scheduleDisplay(); } catch (e) { try { repaintWaterfall(); drawSpecRulerStrip(); } catch (e2) {} }
      });
      function panEnd(ev) {
        if (ev) { try { ev.preventDefault(); } catch (e) {} }
        pd.on = false;
        try { scheduleDisplay(); } catch (e) {}
      }
      cv.addEventListener("pointerup", function (ev) { /* pan only, never tune */ pd.on = false; panEnd(ev); });
      cv.addEventListener("pointercancel", function (ev) { panEnd(ev); });
      cv.addEventListener("pointerleave", function (ev) { panEnd(ev); });
      cv.style.cursor = "ew-resize";
      cv.style.touchAction = "none";
      /* the ruler is now a pan strip - label it subtly so it reads as draggable */
      try { g.setPointerCapture; } catch (e) {}
    }
  }

  /* Repaint what the user sees without inventing a new waterfall row - just
     re-crop the full-frame history at the current dial/zoom so it tracks the
     finger during a drag. */
  function repaintWaterfall() {
    blitWaterfall();
    if (!S.wctx) return;
    var W = S.wctx.canvas ? S.wctx.canvas.width : 0;
    dbg.shiftPx = Math.round(centreShiftPx(W || 400));
  }
  var dispRaf = 0;
  function scheduleDisplay() {
    if (dispRaf) return;
    dispRaf = requestAnimationFrame(function () {
      dispRaf = 0;
      try { if (S.lastFft) drawSpectrum(S.lastFft); } catch (e) {}
      try { repaintWaterfall(); } catch (e) {}
      try { drawSpecRulerStrip(); } catch (e) {}
      dbg.shiftPx = Math.round(centreShiftPx(S.spec ? S.spec.width : 400));
    });
  }
  function drawWaterfall(f) {
    if (!S.hctx || !S.hist || !S.wctx) return;
    var bins = S.hist.width, H = S.hist.height, n = f.length;

    /* shift the history down one pixel, then write the new row on top */
    S.hctx.drawImage(S.hist, 0, 1);
    var img = S.rowImg;
    if (!img || img.width !== bins) {          /* allocate the row ONCE, not per frame */
      img = S.rowImg = S.hctx.createImageData(bins, 1);
      S.rowU32 = new Uint32Array(img.data.buffer);
    }
    var row = S.rowU32, tbl = WF_LUT32;
    /* Store the row as the FULL received frame (no zoom crop): one column per
       FFT bin over the whole profile. The on-screen picture is then CROPPED from
       this history at visCenterHz() in blitWaterfall(), so panning and zooming
       are pure view changes that move with the finger instead of waiting for the
       receiver. */
    for (var x = 0; x < bins; x++) {
      var pos = (x / bins) * n;
      var b0 = Math.floor(pos), b1 = b0 + 1;
      if (b0 < 0) b0 = 0; if (b1 > n - 1) b1 = n - 1; if (b0 > n - 1) b0 = n - 1;
      var fr = pos - b0;
      var va = (f[b0] - S.wfMin) / ((S.wfMax - S.wfMin) || 1);
      var vb = (f[b1] - S.wfMin) / ((S.wfMax - S.wfMin) || 1);
      var dv = va * (1 - fr) + vb * fr;
      if (dv < 0) dv = 0; else if (dv > 1) dv = 1;
      row[x] = tbl ? tbl[(dv * 255) | 0] : packedFallback(dv);
    }
    S.hctx.putImageData(img, 0, 0);
    blitWaterfall();
  }

  /* Re-draw the visible waterfall window from the full-frame history. The window
     is centred on visCenterHz() (the dial) and spanned by visSpan() (the zoom),
     so it slides over the stored history exactly as the finger moves - zero
     receiver round-trips. This is what makes the waterfall track the finger. */
  function blitWaterfall() {
    if (!S.wctx || !S.hist || !S.water) return;
    var bins = S.hist.width, W = S.water.width, H = S.water.height;
    var spanHz = visSpan() || (S.bw || 1) || 1;
    var c = frameHz() || visCenterHz() || (S.drawC || 0);
    var bw = (S.bw || spanHz) || 1;
    var fLo = 0.5 + (c - spanHz / 2 - (S.drawC || 0)) / bw;   /* frame-lhs as 0..1 */
    var fW  = spanHz / bw;
    var sx = Math.max(0, Math.round(fLo * bins));
    var sw = Math.max(1, Math.round(fW * bins));
    if (sx + sw > bins) sx = Math.max(0, bins - sw);
    /* ADAPTIVE scaling: smooth only when DOWNSCALING (zoomed out - kills the
       stair-step pixel blocks), keep it sharp/nearest when UPSCALING (zoomed in -
       no ghost smear). Global smoothing every frame was the "1980s / ghost"
       waterfall. */
    var scale = W / sw;                       /* screen px per source column */
    try { S.wctx.imageSmoothingEnabled = (scale < 1); } catch (e) {}
    S.wctx.drawImage(S.hist, sx, 0, sw, H, 0, 0, W, H);
    S.wctx.save();
    var wnx = dialNeedleX(W, spanHz);
    S.wctx.strokeStyle = CENTRE_COLOUR;
    S.wctx.lineWidth = 2;
    S.wctx.beginPath(); S.wctx.moveTo(Math.max(0, Math.min(W, wnx)), 0); S.wctx.lineTo(Math.max(0, Math.min(W, wnx)), H); S.wctx.stroke();
    S.wctx.restore();
    drawOverlay(W, H);
  }

  /* The ruler labels and favourite markers only change when the span does, but they
     were redrawn every frame. Render them once into an offscreen canvas and blit. */
  function drawOverlay(W, H) {
    var sig = W + "|" + H + "|" + Math.round(frameHz() || 0) + "|" + Math.round(visCenterHz() || 0) +
              "|" + Math.round(S.bw || 0) +
              "|" + (S.zoom || 1) + "|" + (S.favs ? S.favs.length : 0) + "|" + Math.round(S.tuneAt * 100 || 0);
    if (!S.ovCv || S.ovSig !== sig) {
      if (!S.ovCv) S.ovCv = document.createElement("canvas");
      S.ovCv.width = W; S.ovCv.height = H;
      var oc = S.ovCv.getContext("2d");
      oc.clearRect(0, 0, W, H);
      /* the frequency ruler is OUT of the waterfall - the owner wants the frequencies in
         one place only (the strip above the spectrum), and fewer things to redraw */
      try { drawFavs(oc, W, H, false); } catch (e) {}
      S.ovSig = sig;
    }
    S.wctx.drawImage(S.ovCv, 0, 0);
  }


/* ---- S-meter ballistics ---------------------------------------------------
   The raw level moves with every syllable on SSB, so the bar, the number and
   the needle jump and never settle. Smooth the DISPLAYED level with a
   selectable time constant - the same idea as a slow/medium/fast meter switch.
     off   = instant (raw)
     fast  = follows speech
     med   = default, readable
     slow  = settles on the average signal
     xslow = very steady, best for weak SSB */
/* attack (rising) / release (falling) time constants in seconds. A meter that
   rises quickly and falls slowly holds the peaks instead of flickering with
   every syllable - that is what makes an SSB signal readable. */
var SM_TAU = { off:      { a: 0,    r: 0 },
               fast:     { a: 0.06, r: 0.25 },
               med:      { a: 0.30, r: 0.90 },
               slow:     { a: 1.00, r: 2.50 },
               xslow:    { a: 2.60, r: 5.00 } };
function smRaw() {
  if (S.smeterDb === null || S.smeterDb === undefined) return null;
  if (S.smNative) { var mo = calGet(S.calKey || calRxKey()); return S.smeterDb + (mo && isFinite(mo.off) ? mo.off : 0); }
  if (!S.smCalManual && S.smRxCal) { var f2 = S.freq || 0; var o2 = (f2 >= 30000000 && isFinite(S.smRxCal.vhf)) ? S.smRxCal.vhf : S.smRxCal.hf; if (isFinite(o2)) return S.smeterDb + o2; }
  return S.smeterDb + S.smeterOffset;
}
function smSmoothStep(dt) {
  var t = smRaw();
  if (t === null) return false;
  var tc = SM_TAU[S.smAgc] || SM_TAU.med;
  if (!tc || (!tc.a && !tc.r)) { if (S.smDisp !== t) { S.smDisp = t; return true; } return false; }
  if (S.smDisp === null || !isFinite(S.smDisp)) { S.smDisp = t; return true; }
  var before = S.smDisp;
  var tau = (t > S.smDisp) ? tc.a : tc.r;      /* attack up, release down */
  S.smDisp += (t - S.smDisp) * (1 - Math.exp(-dt / tau));
  if (Math.abs(t - S.smDisp) < 0.05) S.smDisp = t;
  return Math.abs(S.smDisp - before) > 0.005;
}
var _smTimer = null;
function smStart() {
  if (_smTimer) return;
  _smTimer = setInterval(function () { if (smSmoothStep(0.05)) drawSmeter(); }, 50);
}

function drawAnalogSmeter(dbm) {
    var ana = false;
    try { ana = localStorage.getItem("sdr_meter_style") === "analog"; } catch (e) {}
    var cv = el("sdrAnalog");
    if (!cv) return;
    var tr = document.querySelector("#sdrView .sdr-track");
    if (tr) tr.style.display = ana ? "none" : "";
    var lb = document.querySelector(".sdr-meter .sdr-lbl");
    if (lb) lb.style.display = ana ? "none" : "";
    var _le = el("sdrLeds");
    if (_le) _le.style.display = ana ? "none" : "";
    var _mc = document.querySelector(".sdr-meter");
    if (_mc) _mc.classList.toggle("analog-on", ana);
    var _segs = document.querySelectorAll(".sdr-meter i");
    for (var _si = 0; _si < _segs.length; _si++) _segs[_si].style.display = ana ? "none" : "";
    cv.style.display = ana ? "block" : "none";
    if (!ana) return;
    var w = cv.clientWidth || 460, h = 104;
    var dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    var g = cv.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    /* warm backlit faceplate */
    var grd = g.createLinearGradient(0, 0, 0, h);
    grd.addColorStop(0, "#171208"); grd.addColorStop(1, "#050403");
    g.fillStyle = grd;
    g.shadowColor = "rgba(255,160,60,.28)"; g.shadowBlur = 4;
    g.beginPath();
    if (g.roundRect) g.roundRect(7, 7, w - 14, h - 14, 10); else g.rect(7, 7, w - 14, h - 14);
    g.fill();
    g.shadowBlur = 0;
    g.strokeStyle = "rgba(255,176,84,.32)"; g.lineWidth = 1.5; g.stroke();
    var gls = g.createLinearGradient(0, 0, 0, h * 0.45);
    gls.addColorStop(0, "rgba(255,220,170,.09)"); gls.addColorStop(1, "rgba(255,220,170,0)");
    g.fillStyle = gls;
    g.beginPath();
    if (g.roundRect) g.roundRect(7, 7, w - 14, h - 14, 10); else g.rect(7, 7, w - 14, h - 14);
    g.fill();
    var cx = w / 2, cy = h - 16, R = Math.min(w * 0.47, h - 22);
    function posOf(su) { return su <= 9 ? su : 9 + Math.pow(su - 9, 1.5) * (6 / Math.pow(10, 1.5)); }
    var su = (dbm + 127) / 6; if (su < 0) su = 0; if (su > 19) su = 19;
    var pos = posOf(su);
    function ang(p) { return (-88 + p / 15 * 176) * Math.PI / 180; }
    function pt(p, rad) { var a = ang(p); return [cx + rad * Math.sin(a), cy - rad * Math.cos(a)]; }
    function arcPath(p1, p2, rad) {
      g.beginPath();
      for (var p = p1; p <= p2 + 0.001; p += 0.2) {
        var q = pt(Math.min(p, p2), rad);
        if (p === p1) g.moveTo(q[0], q[1]); else g.lineTo(q[0], q[1]);
      }
      g.stroke();
    }
    /* scale arc: cream to S9, red beyond */
    g.lineWidth = 2; g.lineCap = "round";
    g.strokeStyle = "rgba(226,232,238,.60)";
    arcPath(0, 9, R);
    g.strokeStyle = "rgba(229,72,77,.90)";
    arcPath(9, 15, R);
    /* tick marks every S unit */
    for (var s = 0; s <= 19; s++) {
      var p1 = pt(posOf(s), R), p2 = pt(posOf(s), R - (s % 3 === 0 || s === 9 || s === 19 ? 7 : 4));
      g.strokeStyle = s > 9 ? "rgba(229,72,77,.55)" : "rgba(226,232,238,.45)";
      g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(p1[0], p1[1]); g.lineTo(p2[0], p2[1]); g.stroke();
    }
    /* numbers inside the arc */
    var ticks = [[0, "S"], [1, "1"], [3, "3"], [5, "5"], [7, "7"], [9, "9"], [9 + 20 / 6, "+20"], [9 + 40 / 6, "+40"], [19, "+60"]];
    g.font = "700 11px ui-monospace,Consolas,monospace"; g.textAlign = "center"; g.textBaseline = "middle";
    for (var i = 0; i < ticks.length; i++) {
      var pp = posOf(ticks[i][0]);
      var a = ang(pp);
      var lx = cx + (R - 16) * Math.sin(a), ly = cy - (R - 16) * Math.cos(a);
      if (lx < 10) lx = 10; if (lx > w - 10) lx = w - 10;
      if (ly > h - 8) ly = h - 8;
      var hi = ticks[i][0] > 9;
      g.fillStyle = hi ? "#ffb84d" : "#e8e2d2";
      g.fillText(ticks[i][1], lx, ly);
    }
    /* needle with counterweight tail */
    var na = ang(pos);
    var np = pt(pos, R - 2);
    var tp = [cx - 9 * Math.sin(na), cy + 9 * Math.cos(na)];
    g.strokeStyle = "#f5efdd"; g.lineCap = "round";
    g.shadowColor = "rgba(255,244,200,.45)"; g.shadowBlur = 5;
    g.lineWidth = 5;
    g.beginPath(); g.moveTo(tp[0], tp[1]); g.lineTo(cx, cy); g.stroke();
    g.lineWidth = 2.5;
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(np[0], np[1]); g.stroke();
    g.shadowBlur = 0;
    g.fillStyle = "#14161a";
    g.beginPath(); g.arc(cx, cy, 5, 0, 7); g.fill();
    g.strokeStyle = "#d8cfb8"; g.lineWidth = 1.5; g.stroke();
    g.font = "700 9px ui-monospace,Consolas,monospace"; g.textAlign = "left";
    g.fillStyle = "rgba(255,200,130,.55)";
    g.fillText("SIGNAL", 10, h - 6);
  }
  function applyMeterStyle() {
    var ana = false;
    try { ana = localStorage.getItem("sdr_meter_style") === "analog"; } catch (e) {}
    var cv = el("sdrAnalog"), tr = document.querySelector("#sdrView .sdr-track");
    if (cv) cv.style.display = ana ? "block" : "none";
    if (tr) tr.style.display = ana ? "none" : "";
    var bb = el("sdrMeterBarBtn"), ab = el("sdrMeterAnaBtn");
    if (bb) bb.classList.toggle("on", !ana);
    if (ab) ab.classList.toggle("on", ana);
    try { drawSmeter(); } catch (e) {}
  }
  function drawSmeter() {
    try { var _m = document.querySelector(".sdr-meter"), _md = el("sdrModes");
    if (_m && _md && _md.parentNode && _m.previousElementSibling !== _md) _md.parentNode.insertBefore(_m, _md.nextSibling); } catch (e) {}
    var showed = (S.smDisp === null || !isFinite(S.smDisp)) ? smRaw() : S.smDisp;
    var dbm = (showed === null) ? DB_S0 : showed;
    var bar = el("sdrSmeterBar");
    if (bar) {
      var pct = (dbm + 127) / 114 * 100;
      pct = pct < 0 ? 0 : (pct > 100 ? 100 : pct);
      bar.style.width = pct.toFixed(1) + "%";
    }
    var v = el("sdrSmeterVal");
    if (v) { v.textContent = sLabelAt(dbm); v.classList.toggle("off", !S.connected); }
    var mark = el("sdrSScaleMark");
    if (mark) mark.style.left = smRaw() === null ? "0%" :
      Math.max(0, Math.min(100, (dbm + 127) / 114 * 100)).toFixed(1) + "%";
    var d = el("sdrDbm");
    if (d) { d.textContent = dbm.toFixed(1) + " dBm"; d.classList.toggle("off", !S.connected); }
    try { drawAnalogSmeter(dbm); } catch (e) {}
  }

  /* ===================================================================
     KEYPAD  —  type a frequency straight in
     =================================================================== */
  function keypadOpen() {
    S.keys = "";
    S.keyOpen = true;
    var k = el("sdrKeys");
    if (k) k.textContent = "—";
    var p = el("sdrKeypad");
    if (p) p.classList.remove("hide");
  }
  function keypadClose() {
    S.keyOpen = false;
    var p = el("sdrKeypad");
    if (p) p.classList.add("hide");
  }
  function keyPress(ch) {
    if (!S.keyOpen) return;
    if (ch === "C") { S.keys = ""; }
    else if (ch === "<") { S.keys = S.keys.slice(0, -1); }
    else if (ch === "E") { keypadApply(); return; }
    else {
      if (ch === "." && S.keys.indexOf(".") >= 0) return;
      if (S.keys.length < 11) S.keys += ch;
    }
    var k = el("sdrKeys");
    if (k) k.textContent = S.keys || "—";
  }
  function keypadApply() {
    var t = S.keys.trim();
    if (!t) { keypadClose(); return; }
    var mhz = parseFloat(t);
    if (isFinite(mhz)) setFreq(mhz * 1e6, true);
    keypadClose();
  }

  /* ===================================================================
     MENU SHEET + WIRING
     =================================================================== */
  function sheetToggle(show) {
    var s = el("sdrSheet");
    if (!s) return;
    s.classList.toggle("hide", show === undefined ? !s.classList.contains("hide") : !show);
  }


  /* ===================================================================
     Make the settings sheet usable on a phone.
     It is pinned to the bottom with no height limit, so as fields were added it grew UP off the
     top of the screen and took the X button with it - no way to scroll, no way out. Fix:
       - cap the height with INLINE !important styles (no stylesheet can override those),
         measured from window.innerHeight so it is exact inside a WebView
       - scroll inside the sheet with touch momentum
       - a Close button stuck to the BOTTOM, where it cannot leave the screen
       - tap the dimmed backdrop to close
     =================================================================== */
  function fixMenuSheet() {
    var s = el("sdrSheet");
    if (!s) return;
    /* No backdrop. A dimming layer sat ABOVE the sheet (z-index/stacking), so the whole screen
       dimmed and every tap hit the layer - which closed the menu - instead of the control.
       Two on-sheet exits (the X and the Close button) are enough. */
    var sc0 = el("sdrSheetScrim");
    if (sc0 && sc0.parentNode) sc0.parentNode.removeChild(sc0);
    if (!el("sdrSheetFoot")) {
      var f = document.createElement("div");
      f.id = "sdrSheetFoot";
      f.setAttribute("style", "position:sticky;bottom:0;z-index:7;background:#101722;margin:10px -12px -18px;" +
        "padding:8px 12px;border-top:1px solid rgba(120,180,255,.14);display:flex;gap:8px");
      f.innerHTML = '<button type="button" id="sdrSheetClose2" style="flex:1 1 auto;min-height:44px;font-size:1rem;' +
        'font-weight:700;background:#1a2230;color:#e8f1fa;border:1px solid #3a3f4a;border-radius:10px">\u2715 Close</button>';
      s.appendChild(f);
      f.querySelector("#sdrSheetClose2").onclick = function () { sheetToggle(false); };
    }
    var vis = !s.classList.contains("hide");
    /* #sdrView sits at z-index 8 inside the page, so an overlay from a lower stacking context
       (the #load splash is z-index 40) can cover the sheet. Lift the whole view while the menu
       is open so the sheet is above anything else, and put it back when it closes. */
    var vw = el("sdrView");
    if (vw) {
      if (vis) vw.style.setProperty("z-index", "500", "important");
      else vw.style.removeProperty("z-index");
    }
    if (!vis) { s.__maxH = 0; return; }
    var maxH = Math.max(170, (window.innerHeight || 600) - 96);
    if (s.__maxH !== maxH) {
      s.__maxH = maxH;
      s.style.setProperty("max-height", maxH + "px", "important");
      s.style.setProperty("z-index", "400", "important");
      s.style.setProperty("overflow-y", "auto", "important");
      s.style.setProperty("-webkit-overflow-scrolling", "touch", "important");
      s.style.setProperty("overscroll-behavior", "contain", "important");
      s.style.setProperty("touch-action", "pan-y", "important");
      var h = s.querySelector(".sdr-keyhead");
      if (h) {
        h.style.setProperty("position", "sticky", "important");
        h.style.setProperty("top", "0", "important");
        h.style.setProperty("z-index", "8", "important");
        h.style.setProperty("background", "#101722", "important");
      }
    }
  }
  /* apply the moment the sheet is toggled, not on the next 100 ms tick */
  var _sheetToggleBase = sheetToggle;
  sheetToggle = function (show) {
    _sheetToggleBase(show);
    try { fixMenuSheet(); } catch (e) {}
  };
  fixMenuSheet();

  function clockTick() {
    var n = new Date();
    var h = n.getHours(), ap = h >= 12 ? "PM" : "AM", h12 = h % 12 || 12;
    var timeOnly = h12 + ":" + ("0" + n.getMinutes()).slice(-2) + " " + ap;
    var c = el("sdrHeadClock");
    if (c) c.textContent = timeOnly;
    var dcs = document.querySelectorAll(".devclock");
    for (var i = 0; i < dcs.length; i++) dcs[i].textContent = timeOnly;
  }

  function wire() {
    if (S.ready) return;
    S.ready = true;
    try { smStart(); } catch (e) {}     /* keeps the meter smooth, redraws at 20 fps */

    /* saved state */
    try {
      var f = localStorage.getItem("sdr_freq");
      if (f) S.freq = +f;
      var m = localStorage.getItem("sdr_mode");
      if (m) {
        /* a previously saved display NAME ("FM") is not a valid id ("nfm") */
        var alias = { fm: "nfm", wfm: "wfm", bcfm: "bcfm" };
        S.mode = alias[m.toLowerCase()] || m.toLowerCase();
      }
      /* sync in-frame mode button highlighting */
      var _mb = document.querySelectorAll(".sdr-modebtn");
      for (var _mi = 0; _mi < _mb.length; _mi++) {
        _mb[_mi].classList.toggle("on", _mb[_mi].dataset.mode === S.mode.toUpperCase() || _mb[_mi].dataset.mode === S.mode);
      }
      var o = localStorage.getItem("sdr_off");
      if (o !== null) S.smeterOffset = +o;
      var ag = localStorage.getItem("sdr_smagc");
      if (ag && (ag === "off" || SM_TAU[ag] !== undefined)) S.smAgc = ag;

    /* spectrum/waterfall hide toggle (persisted) */
    function sdrSpecApply() {
      var hidden = localStorage.getItem("sdr_spec_hide") === "1";
      var view = el("sdrView");
      if (view) view.classList.toggle("spec-hidden", hidden);
      var hb = el("sdrHideBtn");
      if (hb) hb.textContent = hidden ? "Show spectrum & waterfall" : "Hide spectrum & waterfall \u2713";
    }
    S._sdrSpecApply = sdrSpecApply;
    var hb = el("sdrHideBtn");
    if (hb) {
      hb.onclick = function () {
        var hidden = localStorage.getItem("sdr_spec_hide") === "1";
        localStorage.setItem("sdr_spec_hide", hidden ? "0" : "1");
        sdrSpecApply();
      };
    }
    sdrSpecApply();
      var st = localStorage.getItem("sdr_step");
      if (st && +st > 0) S.step = +st;
      var zz = localStorage.getItem("sdr_zoom");
      if (zz && +zz >= 1) S.zoom = +zz;
      /* per-receiver levels default on */
      /* Once you set the waterfall window it is restored here AND applied on every
         receiver (see cfgApply). The safety auto-fit in queueFft() still re-fits any
         band whose real levels fall entirely outside the window, so a locked range
         never leaves a band looking dead. */
  S.wfUser = false; S.wfFromRx = false; S.wfRxMin = undefined; S.wfRxMax = undefined;
    try { localStorage.removeItem("sdr_wfuser"); localStorage.removeItem("sdr_wfmin"); localStorage.removeItem("sdr_wfmax"); } catch (e) {} /* legacy GLOBAL lock retired: locks are per-receiver now */
    } catch (e) {}

    /* sync the decoder window to the restored mode: voice modes hide it,
       CW/digi modes open it */
    try { syncDecPanel(); } catch (e) {}

    buildPick();

    var pick = el("sdrPick");
    if (pick) pick.onchange = function () {
      S.pick = +pick.value;
      try { localStorage.setItem("sdr_pick", S.pick); } catch (e) {}
      if (S.pick >= 0) {
        var r = S.radios[S.pick];
        status("Selected " + (r.name || "") + " — press Power.");
        if (S.connected) connect();
      }
    };

    var up = el("sdrUp"), dn = el("sdrDn");
    if (up) up.onclick = function () { nudge(1); };
    if (dn) dn.onclick = function () { nudge(-1); };

    var fEl = el("sdrFreq");
    if (fEl) fEl.onclick = keypadOpen;          /* tap = type a frequency */
    wireFreqDigits();

    var kb = el("sdrKeys");   /* the readout doubles as a tap-to-type hint */
    if (kb) kb.onclick = keypadOpen;

    var pad = el("sdrPad");
    if (pad) pad.querySelectorAll("button").forEach(function (b) {
      b.onclick = function () { keyPress(b.dataset.k); };
    });
    var kc = el("sdrKeyClose");
    if (kc) kc.onclick = keypadClose;

    var mb = el("sdrMenuBtn");
    if (mb) mb.onclick = function () { sheetToggle(); };
    var sc = el("sdrSheetClose");
    if (sc) sc.onclick = function () { sheetToggle(false); };
    var mb2 = el("sdrMenuBtn2");
    if (mb2) mb2.onclick = function () { sheetToggle(); };

    var dc = el("sdrDecClear");
    if (dc) dc.onclick = function () {
      var lg = el("sdrDecLog"); if (lg) lg.innerHTML = "";
      var sv = el("sdrSstv"); if (sv) { sv.innerHTML = ""; sv.style.display = "none"; }
      sstvReset();
    };
    /* CW tone manual nudge + auto-tune toggle (CW decoder is client-side) */
    var cwR = document.querySelector(".sdr-dec-cw");
    function cwSync() {
      var on = S.cwAuto && el("sdrDecTitle");
      if (cwR) cwR.classList.toggle("hide", !(S.cwAuto));
      var ab = el("sdrCwAuto"); if (ab) { try { var au=CW_DEC.autoTune(); ab.textContent = au ? "Auto ✓" : "Manual"; } catch(e){} }
    }
    var cwDown = el("sdrCwDown"); if (cwDown) cwDown.onclick = function () { try { CW_DEC.tone(CW_DEC.tone() - 25); cwSync(); } catch (e) {} };
    var cwUp = el("sdrCwUp"); if (cwUp) cwUp.onclick = function () { try { CW_DEC.tone(CW_DEC.tone() + 25); cwSync(); } catch (e) {} };
    var cwAuto = el("sdrCwAuto"); if (cwAuto) cwAuto.onclick = function () { try { CW_DEC.autoTune(!CW_DEC.autoTune()); CW_DEC.tone(650); cwSync(); } catch (e) {} };
    S._cwSync = cwSync;

    var cb = el("sdrConnBtn");
    if (cb) {
      cb.onclick = function () { S.connected ? disconnect() : connect(); };
      /* power switch moved beside the clock, where it cannot be hit while tuning */
      try {
        /* a clean bar at the TOP of the page. The clock sits inside the waterfall
           overlay, so "next to the clock" would have landed on the canvas again. */
        var view = el("sdrView");
        var host = el("sdrPowerBar");
        if (!host && view) {
          host = document.createElement("div");
          host.id = "sdrPowerBar";
          host.setAttribute("style", "display:flex;align-items:center;justify-content:space-between;" +
            "gap:8px;width:100%;padding:2px 0 6px;box-sizing:border-box");
          var ver = document.createElement("span");
          ver.id = "sdrBuildTag";
          ver.setAttribute("style", "font:600 10px/1.3 monospace;color:#5f7f8f;letter-spacing:.5px");
          ver.textContent = "WorldRadio v2.1611";
          host.appendChild(ver);
          /* do not insert powerBar: it sat under the top tab bar and hid Power */
        }
        if (host && cb.parentNode !== host) {
          /* Power stays in the controls row (visible/tappable) */
          cb.classList.add("hdr");
        }
      } catch (e) {}
    }

    var vol = el("sdrVol");
    if (vol) vol.oninput = function () { setGain(+vol.value / 100); };

    var sq = el("sdrSquelch");
    if (sq) sq.oninput = function () { send({ type: "dspcontrol", params: { squelch_level: +sq.value } }); };

    /* ---- noise blanker (impulse crackle killer) ---- */
    var nbChk = el("sdrNb");
    var nbLvl = el("sdrNbLevel");
    var nbLbl = el("sdrNbLbl");
    try { if (localStorage.getItem("sdr_nb") === "1") S.nb = true; } catch (e) {}
    try { var _nl = localStorage.getItem("sdr_nb_level"); if (_nl !== null) S.nbLvl = +_nl; } catch (e2) {}
    function nbSync() {
      if (nbChk) nbChk.checked = !!S.nb;
      if (nbLvl) nbLvl.value = String(S.nbLvl === undefined ? 60 : S.nbLvl);
      if (nbLbl) nbLbl.textContent = String(S.nbLvl === undefined ? 60 : S.nbLvl);
      try { localStorage.setItem("sdr_nb", S.nb ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_nb_level", String(S.nbLvl === undefined ? 25 : S.nbLvl)); } catch (e) {}
      if (S.nb) logW("info", "Noise blanker ON (threshold " + (S.nbLvl === undefined ? 60 : S.nbLvl) + ")", "sdr");
      else logW("info", "Noise blanker OFF", "sdr");
      updateStatus();
    }
    if (nbChk) nbChk.onchange = function () { S.nb = !!nbChk.checked; nbSync(); };
    if (nbLvl) nbLvl.oninput = function () { S.nbLvl = +nbLvl.value; if (nbLbl) nbLbl.textContent = nbLvl.value; try { localStorage.setItem("sdr_nb_level", nbLvl.value); } catch (e) {} };
    nbSync();

    /* ---- CW filter (narrow bandpass on the tone) ---- */
    var cwfChk = el("sdrCwFilt");
    var cwfBw = el("sdrCwBw");
    var cwfBwLbl = el("sdrCwBwLbl");
    try { if (localStorage.getItem("sdr_cwfilt") === "1") S.cwFilt = true; } catch (e) {}
    try { var _cb = localStorage.getItem("sdr_cwbw"); if (_cb !== null) S.cwBw = +_cb; } catch (e2) {}
    function cwfSync() {
      if (cwfChk) cwfChk.checked = !!S.cwFilt;
      if (cwfBw) cwfBw.value = String(S.cwBw === undefined ? 120 : S.cwBw);
      if (cwfBwLbl) cwfBwLbl.textContent = String(S.cwBw === undefined ? 120 : (Math.round(S.cwBw) + " Hz"));
      try { localStorage.setItem("sdr_cwfilt", S.cwFilt ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_cwbw", String(S.cwBw === undefined ? 120 : S.cwBw)); } catch (e) {}
      if (S.cwFilt) logW("info", "CW filter ON (" + (S.cwBw === undefined ? 120 : Math.round(S.cwBw)) + " Hz)", "sdr");
      else logW("info", "CW filter OFF", "sdr");
    }
    if (cwfChk) cwfChk.onchange = function () { S.cwFilt = !!cwfChk.checked; cwfSync(); };
    if (cwfBw) cwfBw.oninput = function () { S.cwBw = +cwfBw.value; if (cwfBwLbl) cwfBwLbl.textContent = cwfBw.value + " Hz"; try { localStorage.setItem("sdr_cwbw", cwfBw.value); } catch (e) {} if (S.audioCtx) { try { S._cwFilt && S._cwFilt.Q.setValueAtTime(Math.max(0.2, S.cwBw ? ( (CW_DEC?CW_DEC.tone():650) / S.cwBw ) : 1), S.audioCtx.currentTime); } catch (e2) {} } };
    cwfSync();

    /* ---- notch filter (kill one offending tone) ---- */
    var nch = el("sdrNotch"), nHz = el("sdrNotchHz"), nHzL = el("sdrNotchHzLbl"),
        nW = el("sdrNotchW"), nWL = el("sdrNotchWLbl");
    try { if (localStorage.getItem("sdr_notch") === "1") S.notch = true; } catch (e) {}
    try { var _nh = localStorage.getItem("sdr_notchhz"); if (_nh !== null) S.notchHz = +_nh; } catch (e2) {}
    try { var _nw = localStorage.getItem("sdr_notchw"); if (_nw !== null) S.notchW = +_nw; } catch (e3) {}
    function notchSync() {
      if (nch) nch.checked = !!S.notch;
      if (nHz) nHz.value = String(S.notchHz === undefined ? 1000 : S.notchHz);
      if (nHzL) nHzL.textContent = String(S.notchHz === undefined ? 1000 : (Math.round(S.notchHz) + " Hz"));
      if (nW) nW.value = String(S.notchW === undefined ? 30 : S.notchW);
      if (nWL) nWL.textContent = String(S.notchW === undefined ? 30 : S.notchW);
      try { localStorage.setItem("sdr_notch", S.notch ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_notchhz", String(S.notchHz === undefined ? 1000 : S.notchHz)); } catch (e) {}
      try { localStorage.setItem("sdr_notchw", String(S.notchW === undefined ? 30 : S.notchW)); } catch (e) {}
      if (S.notch) logW("info", "Notch ON (" + (S.notchHz === undefined ? 1000 : Math.round(S.notchHz)) + " Hz, w " + (S.notchW === undefined ? 30 : S.notchW) + ")", "sdr");
      else logW("info", "Notch OFF", "sdr");
      updateStatus();
    }
    if (nch) nch.onchange = function () { S.notch = !!nch.checked; notchSync(); };
    if (nHz) nHz.oninput = function () { S.notchHz = +nHz.value; if (nHzL) nHzL.textContent = nHz.value + " Hz"; try { localStorage.setItem("sdr_notchhz", nHz.value); } catch (e) {} };
    if (nW) nW.oninput = function () { S.notchW = +nW.value; if (nWL) nWL.textContent = nW.value; try { localStorage.setItem("sdr_notchw", nW.value); } catch (e) {} };
    notchSync();

    /* ---- noise reduction (DSP - server-side spectral NR on this receiver) ----
       The receiver exposes real-time DSP NR per client via `connectionproperties`
       with nr_enabled + nr_threshold (dB). Off by default so the raw audio stays
       untouched until you switch it on; the level slider is the NR strength. */
    function nrSend() {
      var p = { nr_enabled: !!S.nr, nr_threshold: (S.nrLevel === undefined ? -20 : S.nrLevel) };
      try { send({ type: "connectionproperties", params: p }); } catch (e) {}
    }
    var nrChk = el("sdrNr"), nrLvl = el("sdrNrLevel"), nrLbl = el("sdrNrLbl");
    try { if (localStorage.getItem("sdr_nr") === "1") S.nr = true; } catch (e) {}
    try { var _nrl = localStorage.getItem("sdr_nr_level"); if (_nrl !== null) S.nrLevel = +_nrl; } catch (e2) {}
    function nrSync() {
      if (nrChk) nrChk.checked = !!S.nr;
      if (nrLvl) nrLvl.value = String(S.nrLevel === undefined ? -20 : S.nrLevel);
      if (nrLbl) nrLbl.textContent = String(S.nrLevel === undefined ? -20 : S.nrLevel);
      try { localStorage.setItem("sdr_nr", S.nr ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_nr_level", String(S.nrLevel === undefined ? -20 : S.nrLevel)); } catch (e) {}
      nrSend();
      if (S.nr) logW("info", "Noise reduction ON (" + (S.nrLevel === undefined ? -20 : S.nrLevel) + " dB)", "sdr");
      else logW("info", "Noise reduction OFF", "sdr");
      updateStatus();
    }
    if (nrChk) nrChk.onchange = function () { S.nr = !!nrChk.checked; nrSync(); };
    if (nrLvl) nrLvl.oninput = function () { S.nrLevel = +nrLvl.value; if (nrLbl) nrLbl.textContent = nrLvl.value; try { localStorage.setItem("sdr_nr_level", nrLvl.value); } catch (e) {} nrSend(); };
    nrSync();

    /* ---- RNNoise deep neural denoiser (runs 100% locally in this app) ----
       This is the strong "make the voice stand out, drop the band noise" engine
       (same tech as the commercial RM Noise service, open-source BSD here). The
       WASM (~112 KB) is embedded as base64 in rnnoise.js, which is loaded via a
       plain <script> tag in index.html so it is ALWAYS present - no lazy load to
       fail silently. S.rn=1 on, S.rnMix = wet/dry 0..100. Off by default. */
    var rnChk = el("sdrRn"), rnLvl = el("sdrRnLevel"), rnLbl = el("sdrRnLbl"), rnStat = el("sdrRnStat");
    function rnTxt() { return window.RNNoise ? (RNNoise.ready ? "ready" : (RNNoise.error ? ("error: " + RNNoise.error) : "loading…")) : "not loaded"; }
    function rnStatusUi() {
      if (!rnStat) return;
      if (rnActive()) rnStat.textContent = "● live · " + ((_rnState && _rnState.frames) || 0) + " frames";
      else rnStat.textContent = S.rn ? ("…" + rnTxt()) : "off";
    }
    function rnMix() { return (S.rnMix === undefined) ? 100 : S.rnMix; }
    function rnSync() {
      if (rnChk) rnChk.checked = !!S.rn;
      if (rnLvl) rnLvl.value = String(rnMix());
      if (rnLbl) rnLbl.textContent = rnMix() + "%";
      try { localStorage.setItem("sdr_rn", S.rn ? "1" : "0"); } catch (e) {}
      try { localStorage.setItem("sdr_rn_mix", String(rnMix())); } catch (e) {}
      rnStatusUi();
      logW("info", "Deep noise reduction " + (S.rn ? ("ON at " + rnMix() + "%") : "OFF") + " (" + rnTxt() + ")", "sdr");
    }
    if (rnLvl) rnLvl.oninput = function () { S.rnMix = +rnLvl.value; rnSync(); };
    /* Event delegation: the SDR view may be re-rendered, so listen on the whole
       document for clicks on our toggle - never trust a cached element reference. */
    (document.addEventListener || function (t, f) { window.addEventListener(t, f); })("change", function (ev) {
      var t = ev && ev.target;
      if (t && t.id === "sdrRn") { S.rn = !!t.checked; rnSync(); updateStatus(); }
    });
    /* status refresh while RNNoise finishes compiling */
    setInterval(function () { if (S.rn) rnStatusUi(); }, 600);
    rnSync();

    var stepSel = el("sdrStepSel");
    if (stepSel) {
      stepSel.innerHTML = STEPS.map(function (s) {
        return '<option value="' + s + '"' + (s === S.step ? " selected" : "") + ">" +
               (STEP_LBL[s] || s + " Hz") + "</option>";
      }).join("");
      stepSel.onchange = function () {
        S.step = +stepSel.value;
        try { localStorage.setItem("sdr_step", S.step); } catch (e) {}
        drawFreq();
      };
    }

    var off = el("sdrOffset");
    try { if (localStorage.getItem("sdr_offmanual") === "1") S.smCalManual = true; } catch (e) {}
    if (off) {
      off.value = String(S.smeterOffset);
      /* Reference numbers under the cal slider: each position is a dBm the meter
         will treat as "S9". The owner calibrates against a radio he knows is
         accurate - when that radio reads S9 (-73 dBm), he drags the slider so its
         live readout says -73 and locks it there. */
      function drawCalRule() {
        var r = el("sdrCalRule"); if (!r) return;
        var ticks = [[-120,"-120"],[100,""],[-100,"-100"],[80,""],[-80,"-80"],
                     [-73,"-73 S9"],[70,""],[-60,"-60"],[40,""],[-40,"-40"],
                     [20,""],[-20,"-20"],[0,"0"]];
        r.innerHTML = ticks.map(function (t) {
          var x = (t[0] + 120) / 120 * 100;
          var big = (Math.abs(t[0] - (-73)) < 1);
          var lab = (t[1] === "" ? "" : (big ? "<big>" + t[1] + "</big>" : t[1]));
          return '<b style="left:' + x.toFixed(2) + '%">' + lab + '</b>';
        }).join("");
        var cur = S.smeterOffset;
        var elv = el("sdrCalRead");
        if (elv) {
          /* The offset is the dBm the meter now calls S9 (raw + offset, so at the
             offset value the display reads S9). Show that, and which S-point that
             is on the -73 dBm = S9 scale. */
          var s = (cur <= -73) ? "S" + Math.max(0, Math.round((cur + 127) / 6))
                               : "S9+" + (cur + 73);
          elv.textContent = "S9 = " + cur.toFixed(0) + " dBm (" + s + ")";
          try { calShow(); } catch (e) {}
        }
      }
      /* Live raw level. The receiver reports dBFS, which is a RELATIVE scale - the
         offset is what turns it into dBm. Seeing the raw number removes the
         guesswork: with no antenna connected it should be well down, and if it is
         not, the RF gain is being driven up (AGC) rather than the meter lying. */
      function drawCalRaw() {
        var r = el("sdrCalRaw"); if (!r) return;
        var raw = S.smeterDb;
        if (raw === null || raw === undefined || !isFinite(raw)) { r.textContent = "raw —"; return; }
        var txt = "raw " + raw.toFixed(1) + " dBFS";
        if (S._nf !== undefined && S._nf !== null && isFinite(S._nf)) {
          txt += "  ·  " + Math.round(raw - S._nf) + " dB over noise";
        }
        r.textContent = txt;
      }
      /* One-press zero: whatever the receiver hears right now becomes S0 (-127 dBm).
         Press it with NO antenna (or on an empty channel) and the meter stops
         showing S7 on an empty band. */
      var zeroBtn = el("sdrCalZero");
      if (zeroBtn) zeroBtn.onclick = function () {
        var raw = S.smeterDb;
        if (raw === null || raw === undefined || !isFinite(raw)) {
          logW("warn", "S-meter not running yet - start a receiver, then press Set S0", "sdr");
          return;
        }
        S.smeterOffset = DB_S0 - raw;
        S.smCalManual = true;
        try { localStorage.setItem("sdr_off", S.smeterOffset); } catch (e) {}
        try { localStorage.setItem("sdr_offmanual", "1"); } catch (e) {}
        try { calRemember(); } catch (e) {}
        if (off) off.value = String(Math.max(-120, Math.min(0, Math.round(S.smeterOffset))));
        S.smDisp = null;
        try { drawSmeter(); } catch (e) {}
        drawCalRule(); drawCalRaw();
        logW("info", "S-meter zeroed: noise floor " + raw.toFixed(1) + " dBFS is now S0 (S9 = "
             + S.smeterOffset.toFixed(0) + " dBm)", "sdr");
      };
      var autoBtn = el("sdrCalAuto");
      if (autoBtn) autoBtn.onclick = function () {
        calForget(S.calKey || calRxKey());
        S.smCalManual = false;
        S._nf = null; S.smeterFloor = null; S.smDisp = null;
        try { localStorage.removeItem("sdr_offmanual"); } catch (e) {}
        try { drawSmeter(); } catch (e) {}
        drawCalRule(); drawCalRaw();
        calShow();
        logW("info", "S-meter back to AUTO for this receiver (zeroes itself on its own noise floor)", "sdr");
      };
      drawCalRule();
      off.oninput = function () {
        S.smeterOffset = +off.value;
        S.smCalManual = true;
        try { localStorage.setItem("sdr_off", S.smeterOffset); } catch (e) {}
        try { localStorage.setItem("sdr_offmanual", "1"); } catch (e) {}
        try { calRemember(); } catch (e) {}      /* stored for THIS receiver only */
        drawSmeter();
        drawCalRule();
      };
    }

    /* S-meter speed buttons (fast / medium / slow / x-slow / instant) */
    var agc = el("sdrSmAgc");
    if (agc) {
      var paint = function () {
        [].forEach.call(agc.querySelectorAll("button"), function (b) {
          b.classList.toggle("on", b.getAttribute("data-sp") === S.smAgc);
        });
      };
      agc.onclick = function (e) {
        var t = e.target;
        while (t && t !== agc && !t.getAttribute("data-sp")) t = t.parentNode;
        if (!t || t === agc) return;
        S.smAgc = t.getAttribute("data-sp");
        try { localStorage.setItem("sdr_smagc", S.smAgc); } catch (er) {}
        S.smDisp = null;                 /* re-seed, don't slide in from far away */
        paint();
        try { drawSmeter(); } catch (er) {}
      };
      paint();
    }

    var bands = el("sdrBands");
    if (bands) bands.innerHTML = BANDS.map(function (b) {
      return '<button type="button" class="sband" data-hz="' + b[1] + '">' + b[0] + "</button>";
    }).join("");
    if (bands) bands.querySelectorAll(".sband").forEach(function (b) {
      b.onclick = function () { setFreq(+b.dataset.hz, true); setMode("am", true); sheetToggle(false);
      /* a far band preset jump must re-anchor the frame at once, else zoomed-out
         the picture keeps drawing the old band's water until fresh frames come */
      if (S.drawC && Math.abs(S.freq - S.drawC) > Math.max(200000, (S.bw || 0) * 0.5)) {
        S.drawC = S.freq; S.expectCenter = S.freq; resetWaterfall(); S.lastFft = null;
      }
    };
    });

    setModes(FALLBACK_MODES);
    drawFreq();
    drawSmeter();
    drawScale();
    layoutCanvases();
    clockTick();
    setInterval(clockTick, 20000);
    setInterval(function () { try { sdrStatsPersist(); sdrStatsDraw(); } catch (e) {} }, 2000);
    sdrStatsDraw();

    window.addEventListener("resize", function () { layoutCanvases(); try { autoFit(); } catch (e) {} });
    status("Pick a receiver at the top, then press Power.");
  }


  /* ---------- favourite star right beside the frequency ----------
     The owner wants to star the frequency he is listening to without hunting for the Save button:
     one tap adds the tuned frequency+mode, another removes it. favBadge() already runs on every
     tune, so the star's state is driven from there and can never go stale. */
  function buildFavStar() {
    /* the ☆ star beside the frequency - the one-tap way to save what you are listening to.
       It was removed once by mistake; the owner wants it, so it stays. */
    var row = document.querySelector("#sdrView .sdr-freqrow");
    if (!row || el("sdrFavStar")) return;
    var box = row.querySelector(".sdr-freqbox");
    var b = document.createElement("button");
    b.type = "button";
    b.id = "sdrFavStar";
    b.className = "sdr-favstar";
    b.textContent = "\u2606";
    b.title = "Save this frequency to favourites";
    b.onclick = function (ev) {
      ev.stopPropagation();
      var hit = favFind(S.freq, S.mode);
      if (hit) favRemove(S.freq, S.mode); else favAdd(S.freq, fmtShort(S.freq), S.mode);
      S.ovSig = null;                 /* force the marker layer to redraw at once */
      favBadge();
      favRender();
    };
    if (box && box.parentNode) box.parentNode.insertBefore(b, box.nextSibling);
    else row.appendChild(b);
  }
  function favStarSync() {
    var b = el("sdrFavStar");
    if (!b) return;
    var here = favFind(S.freq, S.mode);
    var want = here ? "\u2605" : "\u2606";
    if (b.textContent !== want) b.textContent = want;
    b.classList.toggle("on", !!here);
    b.title = here ? "Remove from favourites" : "Save this frequency to favourites";
  }

  /* ---------- automatic scaling ----------
     Phones, tablets and desktops all differ, and the frequency readout is the one thing that must
     never clip: the last digit used to wrap onto a second line once the star took its width. So
     the readout is sized from the space it actually has (measure the text, scale the font), and
     the surrounding chrome scales from one ratio K derived from the panel width. Nothing is
     hard-coded per device - it re-measures on every show and resize. */
  var _mc = null;
  function _measureCtx() {
    if (!_mc) { try { _mc = document.createElement("canvas").getContext("2d"); } catch (e) { _mc = null; } }
    return _mc;
  }
  function sdrRatio() {
    var host = document.getElementById("sdrView") || document.body;
    var w = host.clientWidth || 420;
    return Math.max(0.80, Math.min(1, w / 420));
  }
  function fitFreqFont() {
    var f = el("sdrFreq");
    if (!f || !f.parentNode) return;
    var box = f.parentNode;
    var avail = (box.clientWidth || box.offsetWidth) - 4;
    if (avail < 40) return;
    /* Measure the ACTUAL text with a Range after pinning the font to a reference size. A canvas
       measureText with a css font-family shorthand silently fell back to 10px sans, so "measure"
       was meaningless and every screen clamped to the maximum (which then still wrapped). */
    var REF = 40;
    f.style.setProperty("font-size", REF + "px", "important");
    f.style.setProperty("white-space", "nowrap", "important");
    /* measure ONLY the digits - hide the status strip while measuring so it can't
       make the number look wide and shrink the font (the strip is a small fixed-size
       label, not part of the digits) */
    var strip = f.querySelector('.sdr-statusbar');
    var prevDisp = strip ? strip.style.display : '';
    if (strip) strip.style.display = 'none';
    var nat = 1;
    try {
      var r = document.createRange();
      r.selectNodeContents(f);
      nat = r.getBoundingClientRect().width || 1;
    } catch (e) {}
    if (strip) strip.style.display = prevDisp;
    var size = Math.floor(REF * (avail / nat) * 0.78);
    if (!isFinite(size) || size <= 0) size = REF;
    size = Math.max(28, Math.min(260, size));

    f.style.setProperty("font-size", size + "px", "important");
    dbg.freqFitFit = { avail: Math.round(avail), naturalAt40: Math.round(nat), size: size };
  }
  function scaleChrome() {
    var K = sdrRatio();
    var tr = document.querySelector("#sdrView .sdr-track");
    if (tr) tr.style.setProperty("height", Math.round(27 * K) + "px", "important");
    var star = el("sdrFavStar");
    if (star) { star.style.width = star.style.height = Math.round(36 * K) + "px";
                star.style.fontSize = Math.round(20 * K) + "px"; }
    var rounds = document.querySelectorAll("#sdrView .sdr-round");
    for (var i = 0; i < rounds.length; i++) {
      rounds[i].style.width = rounds[i].style.height = Math.round(34 * K) + "px";
      rounds[i].style.fontSize = Math.round(24 * K) + "px";
    }
    var mbtn = document.querySelectorAll("#sdrView .sdr-modes button");
    for (var j = 0; j < mbtn.length; j++)
      mbtn[j].style.setProperty("font-size", (11.5 * K).toFixed(1) + "px", "important");
    var sub = document.querySelector("#sdrView .sdr-sub");
    if (sub) sub.style.setProperty("font-size", (10.5 * K).toFixed(1) + "px", "important");
    dbg.ratio = Math.round(K * 100);
  }
  function autoFit() { try { scaleChrome(); fitFreqFont(); } catch (e) {} }

  /* self-adjusting: watch the panel itself, so ANY size change (phone, tablet, rotation,
     desktop resize) re-fits the frequency and the chrome without a hard-coded breakpoint */
  function startAutoFit() {
    try { patchSpectrumForSql(); } catch (e) {}
    var host = document.getElementById("sdrView");
    if (!host) return;
    autoFit();
    if (window.ResizeObserver && !window.sdrAutoFitObserver) {
      window.sdrAutoFitObserver = new ResizeObserver(function () { try { autoFit(); } catch (e) {} });
      window.sdrAutoFitObserver.observe(host);
    }
    if (!window.__afTimers) {
      window.__afTimers = [setTimeout(autoFit, 120), setTimeout(autoFit, 600), setTimeout(autoFit, 1600)];
    }
  }

  /* ================= favourites-only scanner =================
     Scans ONLY saved favourites, in frequency order - the owner keeps police/fire channels on 800MHz
     and wants to sit on those instead of stepping through every frequency. It tunes with the same
     setFreq/setMode the UI uses, dwells briefly on each, and HOLDS when the channel is busy (read
     from the S-meter fill), so a live transmission is not cut off. */
  var SCAN = { on: false, i: 0, timer: null, dwellMs: 1600, minPct: 12, lastFreq: 0, hits: 0,
               carrier: false, quiet: 0, forcePct: null, forceDb: null,
               mode: "carrier", secs: 3 };

  /* ---------- scan resume mode + a findable favourites button ----------
     The owner could not find the favourites list at all: its only button lived in the audio panel.
     It now has a button in the scanner row AND a row inside the hamburger menu, and the list shows
     a check mark per favourite for "scan this one". Resume follows the RADIO's squelch: while the
     audio is being squelched (nothing there) it keeps scanning; the moment the squelch opens it
     stops and stays - or stays a programmable number of seconds in timed mode. */
  function squelchDb() { var q = el("sdrSquelch"); var v = q ? +q.value : -150; return isFinite(v) ? v : -150; }
  function busyNow() {
    if (SCAN.forceDb !== null && SCAN.forceDb !== undefined) return SCAN.forceDb >= squelchDb();
    var sq = squelchDb();
    if (S.kiwi && S.squelched !== undefined && sq > -149) return !S.squelched;   /* the radio's own gate */
    if (sq > -149) return (S.smeterDb || -150) >= sq;
    return scanSignalPct() >= SCAN.minPct;
  }
  function scanModeLoad() {
    try {
      var m = localStorage.getItem("sdr_scan_mode"); if (m === "timed" || m === "carrier") SCAN.mode = m;
      var s = +localStorage.getItem("sdr_scan_secs"); if (isFinite(s) && s >= 1 && s <= 60) SCAN.secs = s;
    } catch (e) {}
  }
  function scanModeSave() {
    try { localStorage.setItem("sdr_scan_mode", SCAN.mode); localStorage.setItem("sdr_scan_secs", String(SCAN.secs)); } catch (e) {}
    scanModeLabel();
  }
  function scanModeLabel() {
    var t = el("sdrScanMode");
    if (t) t.textContent = SCAN.mode === "timed" ? SCAN.secs + "s" : "carrier";
    var sel = el("sdrScanResume"), num = el("sdrScanSecs");
    if (sel && sel.value !== SCAN.mode) sel.value = SCAN.mode;
    if (num && +num.value !== SCAN.secs) num.value = String(SCAN.secs);
  }
  function buildScanSettings() {
    var sheet = el("sdrSheet");
    if (!sheet || el("sdrScanResume")) return;
    var r1 = document.createElement("div"); r1.className = "sdr-row";
    r1.innerHTML = '<label>Scan resume</label><select id="sdrScanResume">' +
      '<option value="carrier">Carrier - hold until signal gone</option>' +
      '<option value="timed">Timed - hold N seconds</option></select>';
    var r2 = document.createElement("div"); r2.className = "sdr-row";
    r2.innerHTML = '<label>Hold seconds</label><input id="sdrScanSecs" type="number" min="1" max="60" value="3">';
    var r3 = document.createElement("div"); r3.className = "sdr-row";
    r3.innerHTML = '<label>Favourites</label><button type="button" id="sdrFavOpenMenu" class="mini">Open list</button>';
    sheet.appendChild(r1); sheet.appendChild(r2); sheet.appendChild(r3);
    el("sdrScanResume").onchange = function () { SCAN.mode = this.value; scanModeSave(); };
    el("sdrScanSecs").onchange = function () { var v = +this.value; if (v >= 1 && v <= 60) SCAN.secs = v; else this.value = String(SCAN.secs); scanModeSave(); };
    el("sdrFavOpenMenu").onclick = function (ev) { ev.stopPropagation(); sheetToggle(false); favOpen(); };
    /* the star beside the frequency was removed at the owner's request, so give SAVING a clear
       home - this opens exactly the same naming row the bottom ☆ Save button uses */
    var r4 = document.createElement("div"); r4.className = "sdr-row";
    r4.innerHTML = '<label>Save</label><button type="button" id="sdrFavSaveMenu" class="mini">\u2606 Save this frequency</button>';
    sheet.appendChild(r4);
    el("sdrFavSaveMenu").onclick = function (ev) { ev.stopPropagation(); sheetToggle(false); favSaveRow(true); };
    scanModeLabel();
  }
  function scanSignalPct() {
    if (SCAN.forcePct !== null && SCAN.forcePct !== undefined) return SCAN.forcePct;  /* test hook */
    var bar = el("sdrSmeterBar"), tr = document.querySelector("#sdrView .sdr-track");
    if (!bar || !tr) return 0;
    var tw = tr.clientWidth || 0;
    if (!tw) return 0;
    return (bar.getBoundingClientRect().width / tw) * 100;
  }
  function scanFavs() {   /* only favourites marked SCAN (missing flag = scannable) */
    var g = scanGroup();
    return favList().filter(function (f) {
        if (f.scan === false) return false;
        return g === "ALL" || favGroupName(f) === g;
      }).sort(function (a, b) { return a.hz - b.hz; });
  }
  function scanInfo(txt, hot) {
    var i = el("sdrScanInfo");
    if (!i) return;
    i.textContent = txt;
    i.className = hot ? "hot" : "";
  }
  function scanStep() {
    if (!SCAN.on) return;
    var host = el("sdrView");
    if (!host || host.classList.contains("hide")) return scanStop();
    var l = scanFavs();
    if (!l.length) return scanStop("Nothing marked SCAN - open your favourites and turn SCAN on");
    if (SCAN.i >= l.length) SCAN.i = 0;
    var f = l[SCAN.i];
    SCAN.lastFreq = Math.round(f.hz);
    try { setFreq(f.hz, true); } catch (e) {}
    try { if (f.mode) setMode(f.mode, true); } catch (e) {}
    SCAN.carrier = false; SCAN.quiet = 0;
    scanLine(f, 0, false);
    /* give the channel a moment to reveal a carrier, then move on if it stays quiet */
    SCAN.timer = setTimeout(scanPulse, SCAN.dwellMs);
  }
  /* carrier resume: sitting on a channel that is talking means STAY, and only move on once the
     signal has actually gone (-two quiet reads in a row-), then a short pause before the next */
  function scanPulse() {
    if (!SCAN.on) return;
    var host = el("sdrView");
    if (!host || host.classList.contains("hide")) return scanStop();
    var l = scanFavs();
    var f = l[SCAN.i] || {};
    var busy = busyNow();
    if (busy) {
      scanLine(f, scanSignalPct(), true);
      if (SCAN.mode === "timed" && !SCAN.carrier) {
        /* timed: stay exactly the programmed time, then move on regardless */
        SCAN.carrier = true;
        SCAN.timer = setTimeout(function () {
          scanLine(f, 0, false, "held " + SCAN.secs + "s \u2014 next");
          SCAN.carrier = false;
          SCAN.timer = setTimeout(function () { SCAN.i++; scanStep(); }, 600);
        }, SCAN.secs * 1000);
      } else {
        SCAN.carrier = true; SCAN.quiet = 0;
        SCAN.timer = setTimeout(scanPulse, 300);   /* carrier: keep listening */
      }
      return;
    }
    if (SCAN.carrier) {
      SCAN.quiet++;
      if (SCAN.quiet < 2) { SCAN.timer = setTimeout(scanPulse, 400); return; }
      scanLine(f, 0, false, "signal gone \u2014 next");
      SCAN.carrier = false;
      SCAN.timer = setTimeout(function () { SCAN.i++; scanStep(); }, 1200);
      return;
    }
    SCAN.timer = setTimeout(function () { SCAN.i++; scanStep(); }, SCAN.dwellMs);
  }
  function scanLine(f, pct, busy, note) {
    var l = scanFavs();
    var head = (SCAN.i + 1) + "/" + l.length + "  " + fmtShort(f.hz || S.freq) + " " +
               String(f.mode || S.mode).toUpperCase() + "  " + (f.name || "");
    scanInfo(head + (busy ? "   \u25b6 SIGNAL " + Math.round(pct) + "% \u2014 holding" :
                     (note ? "   " + note : "")), !!busy);
  }
  function scanStart() {
    if (SCAN.on) return;
    var l = scanFavs();
    if (!l.length) { scanInfo("No favourites saved - tap the \u2606 star beside the frequency first"); return; }
    SCAN.on = true; SCAN.i = 0; SCAN.hits = 0;
    var b = el("sdrScanBtn");
    if (b) { b.textContent = "\u25a0 STOP"; b.classList.add("on"); }
    scanStep();
  }
  function scanStop(msg) {
    SCAN.on = false;
    if (SCAN.timer) { clearTimeout(SCAN.timer); SCAN.timer = null; }
    var b = el("sdrScanBtn");
    if (b) { b.textContent = "\u25b6 SCAN FAVS"; b.classList.remove("on"); }
    var n = scanFavs().length;
    var all = favList().length;
    scanInfo(msg || (n ? n + " of " + all + " favourites marked SCAN \u00b7 tap to start" +
                         (SCAN.hits ? "  (" + SCAN.hits + " active)" : "") :
                       (all ? "no favourites marked SCAN - open \u2605 favourites and tap SKIP/SCAN"
                            : "No favourites yet")));
  }
  function scanToggle() { if (SCAN.on) scanStop(); else scanStart(); }
  function buildScanPanel() {
    var host = el("sdrView");
    if (!host || el("sdrScan")) return;
    var box = document.createElement("div");
    box.id = "sdrScan";
    box.className = "sdr-scan";
    box.innerHTML = '<button type="button" id="sdrScanBtn">\u25b6 SCAN FAVS</button>' +
                    '<button type="button" id="sdrFavOpenScan">\u2605 FAVS</button>' +
                    '<button type="button" id="sdrScanGrp">ALL banks</button>' +
                    '<span id="sdrScanInfo"></span>' +
                    '<b id="sdrScanMode"></b>';
    /* put the scan/favourites bar right under the S meter so it sits closer to
       the top, not anchored at the very bottom of the view */
    var ref = el("sdrWater"); while (ref && ref.parentNode && ref.parentNode.id !== "sdrView") ref = ref.parentNode;
    if (!ref) { var meterHost = el("sdrSmeterBar"); if (meterHost) { ref = meterHost.closest ? meterHost.closest(".sdr-meter") : null; } }
    if (!ref) ref = el("sdrStatus");
    if (ref && ref.parentNode && ref.parentNode === host) {
      ref.parentNode.insertBefore(box, ref.nextSibling);
    } else {
      host.appendChild(box);
    }
    el("sdrScanBtn").onclick = function (ev) { ev.stopPropagation(); scanToggle(); };
    var fos = el("sdrFavOpenScan");                     /* button removed - keep this guarded */
    if (fos) fos.onclick = function (ev) { ev.stopPropagation(); favOpen(); };
    el("sdrScanGrp").onclick = function (ev) { ev.stopPropagation(); grpSheetOpen("scan"); };
    scanModeLoad(); scanModeLabel(); scanStop();
    /* the scanner row now exists: put the squelch + volume rows directly under it */
    try { sdrLiveAlways(); } catch (e) {}
    try { snapUnderScan(); } catch (e) {}
  try { (function () {
    var m = document.querySelector(".sdr-meter"), md = el("sdrModes");
    if (m && md && md.parentNode && m.previousElementSibling !== md) md.parentNode.insertBefore(m, md.nextSibling);
    var sc = el("sdrScan"), sp = el("sdrWater"); while (sp && sp.parentNode && sp.parentNode.id !== "sdrView") sp = sp.parentNode;
    if (sc && sp && sp.parentNode && sc.previousElementSibling !== sp) sp.parentNode.insertBefore(sc, sp.nextSibling);
    try { (function () {
      function rowOfW2(node) { var n = node, g = 0; while (n && g++ < 6) { if (n.classList && n.classList.contains("sdr-row")) return n; n = n.parentNode; } return null; }
      var host2 = el("sdrView");
      if (!host2 || !sc || sc.parentNode !== host2) return;
      var wf = el("sdrWfRow");
      var sq = rowOfW2(el("sdrSquelch"));
      var vl = rowOfW2(el("sdrVol"));
      if (sq) sq.id = sq.id || "sdrSqRow";
      if (vl) vl.id = vl.id || "sdrVolRow";
      if (wf && wf.parentNode !== host2) host2.insertBefore(wf, sc.nextSibling);
      if (wf && wf !== sc.nextElementSibling) host2.insertBefore(wf, sc.nextSibling);
      var ref2 = (wf && wf.parentNode === host2) ? wf : sc;
      if (sq && sq.parentNode !== host2) host2.insertBefore(sq, ref2.nextSibling);
      if (sq && sq.previousElementSibling !== ref2) host2.insertBefore(sq, ref2.nextSibling);
      if (vl && vl.parentNode !== host2) host2.insertBefore(vl, sq ? sq.nextSibling : ref2.nextSibling);
      if (vl && sq && vl.previousElementSibling !== sq) host2.insertBefore(vl, sq.nextSibling);
      var rc = el("sdrRecCard");
      if (rc && vl && rc.parentNode === host2 && rc.previousElementSibling !== vl) host2.insertBefore(rc, vl.nextSibling);
    })(); } catch (e) {}
  })(); } catch (e) {}
  try { (function () {
    function applyLocal() {
      var ana = false;
      try { ana = localStorage.getItem("sdr_meter_style") === "analog"; } catch (e) {}
      var cv = el("sdrAnalog"), tr = document.querySelector("#sdrView .sdr-track"), lb = document.querySelector(".sdr-meter .sdr-lbl");
      if (cv) cv.style.display = ana ? "block" : "none";
      if (tr) tr.style.display = ana ? "none" : "";
      if (lb) lb.style.display = ana ? "none" : "";
      var bb = el("sdrMeterBarBtn"), ab = el("sdrMeterAnaBtn");
      if (bb) bb.classList.toggle("on", !ana);
      if (ab) ab.classList.toggle("on", ana);
      try { drawSmeter(); } catch (e) {}
    }
    applyLocal();
    var _mb = el("sdrMeterBarBtn"); if (_mb) _mb.onclick = function () { try { localStorage.setItem("sdr_meter_style", "bar"); } catch (e) {} applyLocal(); };
    var _ma = el("sdrMeterAnaBtn"); if (_ma) _ma.onclick = function () { try { localStorage.setItem("sdr_meter_style", "analog"); } catch (e) {} applyLocal(); };
  })(); } catch (e) {}
  }
function meterStyleInit() {
    try { (function () {
      var m = document.querySelector(".sdr-meter"), md = document.getElementById("sdrModes");
      if (m && md && md.parentNode && m.previousElementSibling !== md) md.parentNode.insertBefore(m, md.nextSibling);
      var sc = document.getElementById("sdrScan"), sp = document.getElementById("sdrWater"); while (sp && sp.parentNode && sp.parentNode.id !== "sdrView") sp = sp.parentNode;
      if (sc && sp && sp.parentNode && sc.previousElementSibling !== sp) sp.parentNode.insertBefore(sc, sp.nextSibling);
      try { (function () {
        function rowOfW(node) { var n = node, g = 0; while (n && g++ < 6) { if (n.classList && n.classList.contains("sdr-row")) return n; n = n.parentNode; } return null; }
        var host2 = document.getElementById("sdrView");
        if (!host2 || !sc || sc.parentNode !== host2) return;
        var wf = document.getElementById("sdrWfRow");
        var sq = rowOfW(document.getElementById("sdrSquelch"));
        var vl = rowOfW(document.getElementById("sdrVol"));
        if (sq) sq.id = sq.id || "sdrSqRow";
        if (vl) vl.id = vl.id || "sdrVolRow";
        if (wf && wf.parentNode !== host2) host2.insertBefore(wf, sc.nextSibling);
        if (wf && wf !== sc.nextElementSibling) host2.insertBefore(wf, sc.nextSibling);
        var ref2 = (wf && wf.parentNode === host2) ? wf : sc;
        if (sq && sq.parentNode !== host2) host2.insertBefore(sq, ref2.nextSibling);
        if (sq && sq.previousElementSibling !== ref2) host2.insertBefore(sq, ref2.nextSibling);
        if (vl && vl.parentNode !== host2) host2.insertBefore(vl, sq ? sq.nextSibling : ref2.nextSibling);
        if (vl && sq && vl.previousElementSibling !== sq) host2.insertBefore(vl, sq.nextSibling);
        var rc = document.getElementById("sdrRecCard");
        if (rc && vl && rc.parentNode === host2 && rc.previousElementSibling !== vl) host2.insertBefore(rc, vl.nextSibling);
      })(); } catch (e) {}
    })(); } catch (e) {}
    try { (function () {
      function applyLocal3() {
        var ana = false;
        try { ana = localStorage.getItem("sdr_meter_style") === "analog"; } catch (e) {}
        var cv = document.getElementById("sdrAnalog"), tr = document.querySelector("#sdrView .sdr-track"), lb = document.querySelector(".sdr-meter .sdr-lbl");
        if (cv) cv.style.display = ana ? "block" : "none";
        if (tr) tr.style.display = ana ? "none" : "";
        if (lb) lb.style.display = ana ? "none" : "";
        var _le3 = document.getElementById("sdrLeds");
        if (_le3) _le3.style.display = ana ? "none" : "";
        var _mc3 = document.querySelector(".sdr-meter");
        if (_mc3) _mc3.classList.toggle("analog-on", ana);
        var _segs3 = document.querySelectorAll(".sdr-meter i");
        for (var _sj = 0; _sj < _segs3.length; _sj++) _segs3[_sj].style.display = ana ? "none" : "";
        var bb = document.getElementById("sdrMeterBarBtn"), ab = document.getElementById("sdrMeterAnaBtn");
        if (bb) bb.classList.toggle("on", !ana);
        if (ab) ab.classList.toggle("on", ana);
        try { drawSmeter(); } catch (e) {}
      }
      applyLocal3();
      var _mb3 = document.getElementById("sdrMeterBarBtn"); if (_mb3) _mb3.onclick = function () { try { localStorage.setItem("sdr_meter_style", "bar"); } catch (e) {} applyLocal3(); };
      var _ma3 = document.getElementById("sdrMeterAnaBtn"); if (_ma3) _ma3.onclick = function () { try { localStorage.setItem("sdr_meter_style", "analog"); } catch (e) {} applyLocal3(); };
    })(); } catch (e) {}
  }
  try { meterStyleInit(); } catch (e) {}
  try { if (document.readyState !== "complete") window.addEventListener("load", function () { try { meterStyleInit(); } catch (e) {} }); } catch (e) {}
  /* ================= readable receiver picker =================
     The native <select> clipped its text on the phone (OS text scaling) and is unusable with
     hundreds of receivers. This draws our own button in the same row plus a full-screen list with
     a search box; picking a row sets the real <select> and fires its change event, so every bit of
     the app's existing selection logic keeps working untouched. */
  function pickLabel() {
    var sel = el("sdrPick");
    if (!sel) return "";
    var o = sel.options[sel.selectedIndex];
    return o ? String(o.textContent || "").replace(/^\s*\u2014\s*|\s*\u2014\s*$/g, "") : "";
  }
  function syncPickBtn() {
    var sel = el("sdrPick"), btn = el("sdrPickBtn");
    if (!sel || !btn) return;
    var lbl = pickLabel() || "pick a receiver";
    var s = btn.firstElementChild;
    if (s && s.textContent !== lbl) s.textContent = lbl;
    var cur = sel.selectedIndex;
    if (btn.dataset.idx !== String(cur)) btn.dataset.idx = String(cur);
  }
  /* ---- favourite receivers -------------------------------------------------
     With hundreds of receivers in the list, retyping the same search every time
     to get back to one you like is the annoying part. A ⭐ pins a receiver to the
     TOP of the picker, so it is one tap away and needs no search at all. Stored
     per device (localStorage), keyed by the receiver's URL so it survives a
     station-list refresh. */
  var RECV_FAV_KEY = "sdr_fav_recv";
  function recvFavList() {
    try { var a = JSON.parse(localStorage.getItem(RECV_FAV_KEY) || "[]"); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function recvFavSave(l) {
    try { localStorage.setItem(RECV_FAV_KEY, JSON.stringify(l.slice(0, 60))); } catch (e) {}
  }
  function recvFavToggle(url, name) {
    if (!url) return false;
    var l = recvFavList(), i = -1;
    for (var k = 0; k < l.length; k++) if (l[k].u === url) { i = k; break; }
    if (i >= 0) l.splice(i, 1); else l.unshift({ u: url, n: name || url });
    recvFavSave(l);
    return i < 0;                       /* true = it was just added */
  }
  function attrEsc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;")
      .replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function pickSheetRender(filter) {
    var list = el("sdrPickList"), sel = el("sdrPick");
    if (!list || !sel) return;
    var f = String(filter || "").toLowerCase();
    var favs = {}, favUrls = [], i, txt, url;
    recvFavList().forEach(function (x) { if (x && x.u) { favs[x.u] = 1; favUrls.push(x.u); } });

    function row(i2, txt2, url2) {
      var on = !!favs[url2];
      var tag = /kiwi/i.test(txt2) ? "<b>Kiwi</b>" : "";
      return '<div class="sdr-pickrow' + (i2 === sel.selectedIndex ? " cur" : "") +
        '" data-i="' + i2 + '">' +
        '<span class="fav' + (on ? " on" : "") + '" data-url="' + attrEsc(url2) +
        '" data-n="' + attrEsc(txt2) + '" title="' +
        (on ? "remove from favourites" : "add to favourites") + '">' + (on ? "\u2605" : "\u2606") + "</span>" +
        tag + "<span>" + txt2.replace(/</g, "&lt;") + "</span></div>";
    }

    var top = "", rest = "", n = 0;
    /* favourites first - even when they do not match the current search, a
       starred receiver should still be one tap away */
    for (i = 0; i < favUrls.length; i++) {
      for (var j = 0; j < sel.options.length; j++) {
        if (sel.options[j].value !== favUrls[i]) continue;
        txt = String(sel.options[j].textContent || "");
        if (f && txt.toLowerCase().indexOf(f) < 0) break;
        top += row(j, txt, favUrls[i]);
        n++;
        break;
      }
    }
    for (i = 0; i < sel.options.length; i++) {
      txt = String(sel.options[i].textContent || "");
      url = sel.options[i].value;
      if (i === 0 && /pick a receiver/i.test(txt)) continue;
      if (favs[url]) continue;                                  /* already listed above */
      if (f && txt.toLowerCase().indexOf(f) < 0) continue;
      rest += row(i, txt, url);
      if (++n > 900) break;
    }
    var out = "";
    if (top) out += '<div class="sdr-favhead">\u2605 Favourites</div>' + top;
    if (rest) out += (top ? '<div class="sdr-favhead">All receivers</div>' : "") + rest;
    list.innerHTML = out || '<div class="sdr-pickrow">no match</div>';

    list.querySelectorAll(".sdr-pickrow .fav").forEach(function (s) {
      s.onclick = function (ev) {
        ev.stopPropagation();
        ev.preventDefault();
        var added = recvFavToggle(s.getAttribute("data-url"), s.getAttribute("data-n"));
        pickSheetRender(el("sdrPickSearch") ? el("sdrPickSearch").value : "");
        if (added) status("\u2605 saved to favourites");
      };
    });
    list.querySelectorAll(".sdr-pickrow").forEach(function (r) {
      r.onclick = function () {
        var i2 = +r.dataset.i;
        if (!isFinite(i2)) return;
        sel.selectedIndex = i2;
        try { sel.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) {}
        syncPickBtn();
        pickSheetClose();
      };
    });
  }
  function pickSheetOpen() {
    var sh = el("sdrPickSheet");
    if (!sh) return;
    sh.classList.remove("hide");
    var s = el("sdrPickSearch");
    if (s) { s.value = ""; }
    pickSheetRender("");
    if (s) { try { s.focus(); } catch (e) {} }
  }
  function pickSheetClose() { var sh = el("sdrPickSheet"); if (sh) sh.classList.add("hide"); }
  function buildPickSheet() {
    var row = document.querySelector("#sdrView .sdr-top"), sel = el("sdrPick");
    if (!row || !sel || el("sdrPickBtn")) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "sdrPickBtn";
    btn.innerHTML = "<span></span><i>\u25be</i>";
    btn.onclick = function (ev) { ev.stopPropagation(); pickSheetOpen(); };
    row.insertBefore(btn, sel);
    sel.classList.add("sdr-pick-native");                        /* hidden, still owns the state */
    var sheet = document.createElement("div");
    sheet.id = "sdrPickSheet";
    sheet.className = "sdr-picksheet hide";
    sheet.innerHTML = '<div class="sdr-pickhead"><input id="sdrPickSearch" type="search" ' +
      'placeholder="search receivers" autocomplete="off"><button type="button" id="sdrPickClose">\u2715</button></div>' +
      '<div id="sdrPickList"></div>';
    document.body.appendChild(sheet);
    el("sdrPickClose").onclick = pickSheetClose;
    el("sdrPickSearch").oninput = function () { pickSheetRender(this.value); };
    syncPickBtn();
  }

  /* A draw that throws used to vanish into an empty catch and the only symptom was an empty
     spectrum with no explanation. Show the fault instead of hiding it. */
  function paintDrawError() {
    var e = window.__drawErr || window.__drawErr2;
    var box = el("sdrErrChip");
    if (!e) { if (box) box.style.display = "none"; return; }
    if (!box) {
      box = document.createElement("div");
      box.id = "sdrErrChip";
      box.setAttribute("style", "position:absolute;right:6px;top:6px;z-index:9;background:#3a1216;color:#ff9aa2;" +
        "border:1px solid #7a2630;border-radius:6px;padding:2px 6px;font:10px/1.3 ui-monospace,monospace;" +
        "max-width:72%;pointer-events:none;display:none");
      (el("sdrView") || document.body).appendChild(box);
    }
    var t = String(e);
    var m = t.match(/(ReferenceError|TypeError|RangeError|SyntaxError)[^\n]*/);
    var line = m ? m[0] : t.slice(0, 60);
    if (box.textContent !== line) box.textContent = "\u26a0 " + line.slice(0, 74);
    box.style.display = "block";
  }

  /* Squelch mark on the S-meter. The slider is in the same server-side dB the meter reports, so
     converting through the S-meter offset puts the mark exactly where the gate opens on the S scale.
     Deliberately simple - no element caching, which is what broke the LED bargraph in 2.1205. */
  function drawSqlMark() {
    var tr = document.querySelector("#sdrView .sdr-track");
    if (!tr) return;
    var q = el("sdrSquelch");
    var mark = el("sdrSqlMark");
    if (!q || +q.value <= (+q.min + 1)) { if (mark) mark.style.display = "none"; return; }
    var dbm = (+q.value) + (S.smeterOffset || 0);
    var pct = ((dbm + 127) / 114) * 100;
    if (!isFinite(pct) || pct < 1 || pct > 99) { if (mark) mark.style.display = "none"; return; }
    if (!mark) {
      mark = document.createElement("b");
      mark.id = "sdrSqlMark";
      mark.setAttribute("style", "position:absolute;top:0;bottom:0;width:2px;background:#ffcc55;" +
        "box-shadow:0 0 4px rgba(255,204,85,.75);z-index:5;pointer-events:none");
      tr.appendChild(mark);
    }
    mark.style.display = "block";
    mark.style.left = Math.round((pct / 100) * (tr.clientWidth || 0) - 1) + "px";
    dbg.sqlMark = { pct: Math.round(pct), dbm: Math.round(dbm), db: +q.value };
  }
  function pickerTick() { try { fixMenuSheet(); } catch (e) {}
    try { drawSqlMark(); } catch (e) {}
    try { paintDrawError(); } catch (e) {}
    try { buildPickSheet(); buildScanPanel(); syncLiveSliders(); syncPickBtn();   buildScanSettings(); scanModeLabel();
    buildGrpSheet(); buildGrpSettings(); scanGrpLabel();
    var lb = el("sdrFavList");
    if (lb && !lb.classList.contains("hide")) {
      var sig = lb.offsetWidth + ":" + (el("sdrFavBody") ? el("sdrFavBody").querySelectorAll(".fav-row").length : 0);
      if (sig !== window.__favSig) { window.__favSig = sig; fitFavList(); }
    }
  } catch (e) {} }

  /* The list must NOT grow with the number of favourites: it is a fixed box about five rows tall
     and everything beyond that lives behind a scrollbar you can drag with a mouse. */
  var FAV_VISIBLE_ROWS = 5;
  function fitFavList() {
    var list = el("sdrFavList"), body = el("sdrFavBody");
    if (!list || !body || list.classList.contains("hide")) return;
    var rows = body.querySelectorAll(".fav-row");
    var head = list.querySelector(".fav-head");
    var hh = head ? head.offsetHeight : 0;
    var rh = rows.length ? (rows[0].offsetHeight || 46) : 44;
    var shown = Math.min(rows.length || 1, FAV_VISIBLE_ROWS);
    /* size the SCROLL AREA to exactly N rows: the box then wraps it (header included) and never
       grows with the list, whatever the header does or how many favourites exist */
    body.style.setProperty("height", (shown * rh + 22) + "px", "important");  /* +22 = bottom padding, so a short list does not fake an overflow */
    body.style.setProperty("flex", "0 0 auto", "important");
    list.style.setProperty("max-height", "none", "important");
    list.style.height = "auto";
    try { buildFavBar(); favBarApply(); } catch (e) {}
    dbg.favBox = { rows: rows.length, rowH: rh, headH: hh, boxH: Math.round(list.offsetHeight),
                   shownRows: shown, scrollable: body.scrollHeight > body.clientHeight + 2 };
  }

  /* A finger/mouse-draggable scrollbar. Android WebView ignores ::-webkit-scrollbar, so the only
     way to give a real bar you can grab is to draw one and drive scrollTop from it. */
  function buildFavBar() {
    var list = el("sdrFavList"), body = el("sdrFavBody");
    if (!list || !body) return;
    var bar = el("sdrFavBar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "sdrFavBar";
      bar.innerHTML = '<div id="sdrFavThumb"></div>';
      list.appendChild(bar);
      body.addEventListener("scroll", function () { favBarApply(); }, { passive: true });
    }
    var thumb = el("sdrFavThumb");
    var dragging = false, startY = 0, startTop = 0;
    function scrollRange() { return Math.max(0, body.scrollHeight - body.clientHeight); }
    function place() {
      bar.style.top = body.offsetTop + "px";
      bar.style.height = body.clientHeight + "px";
    }
    thumb.onpointerdown = function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      dragging = true; startY = ev.clientY;
      startTop = parseFloat(thumb.style.top) || 0;
      thumb.classList.add("drag");
      try { thumb.setPointerCapture(ev.pointerId); } catch (e) {}
    };
    thumb.onpointermove = function (ev) {
      if (!dragging) return;
      var track = bar.clientHeight, th = thumb.offsetHeight;
      var maxTop = Math.max(1, track - th), range = scrollRange();
      var top = Math.max(0, Math.min(maxTop, startTop + (ev.clientY - startY)));
      thumb.style.top = top + "px";
      body.scrollTop = (top / maxTop) * range;
    };
    function endDrag() { dragging = false; thumb.classList.remove("drag"); }
    thumb.onpointerup = endDrag; thumb.onpointercancel = endDrag; window.__favBarEnd = endDrag;
    bar.onpointerdown = function (ev) {           /* tapping the track jumps to that spot */
      if (ev.target === thumb) return;
      var r = bar.getBoundingClientRect(), th = thumb.offsetHeight;
      var top = Math.max(0, Math.min(bar.clientHeight - th, ev.clientY - r.top - th / 2));
      thumb.style.top = top + "px";
      body.scrollTop = (top / Math.max(1, bar.clientHeight - th)) * scrollRange();
    };
  }
  function favBarApply() {
    var list = el("sdrFavList"), body = el("sdrFavBody"), bar = el("sdrFavBar"), thumb = el("sdrFavThumb");
    if (!list || !body || !bar || !thumb || list.classList.contains("hide")) return;
    var range = body.scrollHeight - body.clientHeight;
    if (range <= 2) { bar.style.display = "none"; return; }
    bar.style.display = "block";
    bar.style.top = body.offsetTop + "px";
    bar.style.height = body.clientHeight + "px";
    var track = bar.clientHeight || 1;
    var th = Math.max(36, Math.round(body.clientHeight / body.scrollHeight * track));
    thumb.style.height = th + "px";
    var maxTop = Math.max(1, track - th);
    thumb.style.top = Math.round(body.scrollTop / range * maxTop) + "px";
    dbg.favBar = { range: range, track: track, thumb: th, top: Math.round(body.scrollTop / range * maxTop) };
  }

  /* ================= favourite names + groups/banks =================
     Two gaps the owner hit: a favourite always showed the frequency as its name, and there was no
     way to sort favourites into banks ("Police", "Ambulance", ...) so the scanner could work one
     bank at a time. Groups live in sdr_scan_groups; each favourite carries a grp name; renaming a
     group rewrites every favourite that referenced the old name. */
  var GRP_KEY = "sdr_scan_groups", GRP_SEL = "sdr_scan_group";
  var DEFAULT_GROUPS = ["Group 1", "Group 2", "Group 3", "Group 4"];
  function groupsList() {
    try {
      var a = JSON.parse(localStorage.getItem(GRP_KEY) || "[]");
      if (Array.isArray(a) && a.length) return a.map(function (x) { return String(x); });
    } catch (e) {}
    return DEFAULT_GROUPS.slice();
  }
  function groupsStore(a) { try { localStorage.setItem(GRP_KEY, JSON.stringify(a)); } catch (e) {} }
  function favGroupName(f) {
    var g = String((f && f.grp) || "").trim();
    var l = groupsList();
    return g && l.indexOf(g) >= 0 ? g : l[0];
  }
  function setFavGroup(hz, mode, name) {
    var hit = favFind(hz, mode);
    if (!hit) return;
    var l = favList();
    l[hit.i].grp = name;
    favStore(l);
    favRender();
  }
  function renameFav(hz, mode, name) {
    var hit = favFind(hz, mode);
    if (!hit) return;
    var l = favList();
    l[hit.i].name = String(name || "").slice(0, 40) || fmtShort(l[hit.i].hz);
    favStore(l);
    favRender();
  }
  function scanGroup() { try { return localStorage.getItem(GRP_SEL) || "ALL"; } catch (e) { return "ALL"; } }
  function setScanGroup(n) {
    try { localStorage.setItem(GRP_SEL, String(n || "ALL")); } catch (e) {}
    scanGrpLabel();
    var was = SCAN.on; if (was) { scanStop(); scanStart(); } else scanStop();
  }
  function scanGrpLabel() {
    var b = el("sdrScanGrp");
    if (b) b.textContent = scanGroup() === "ALL" ? "ALL banks" : scanGroup();
  }
  function grpCount(n) {
    return favList().filter(function (f) { return f.scan !== false && favGroupName(f) === n; }).length;
  }
  function groupsRenamed(oldName, newName) {
    if (!oldName || !newName || oldName === newName) return;
    var l = favList(), touched = false;
    l.forEach(function (f) { if (String(f.grp || "") === oldName) { f.grp = newName; touched = true; } });
    if (touched) favStore(l);
    if (scanGroup() === oldName) { try { localStorage.setItem(GRP_SEL, newName); } catch (e) {} }
    scanGrpLabel();
  }
  /* --- the picker: assign a favourite to a bank, or choose the bank to scan --- */
  var GRP_MODE = { kind: "assign", hz: 0, mode: "" };
  function grpSheetOpen(kind, hz, mode) {
    GRP_MODE = { kind: kind, hz: hz || 0, mode: mode || "" };
    var sh = el("sdrGrpSheet");
    if (!sh) return;
    sh.classList.remove("hide");
    grpSheetRender();
  }
  function grpSheetClose() { var sh = el("sdrGrpSheet"); if (sh) sh.classList.add("hide"); }
  function grpSheetRender() {
    var list = el("sdrGrpList");
    if (!list) return;
    var l = groupsList(), cur = GRP_MODE.kind === "scan" ? scanGroup() : "";
    var html = "";
    if (GRP_MODE.kind === "scan") {      /* "ALL" is a scan choice, not a bank to file a station in */
      html += '<div class="grp-row' + (cur === "ALL" ? " cur" : "") + '" data-g="ALL">' +
              '<span>ALL banks</span><small>' + favList().filter(function (f) { return f.scan !== false; }).length +
              ' stations</small></div>';
    }
    l.forEach(function (g) {
      var isCur = (GRP_MODE.kind === "scan") ? (cur === g) : false;
      html += '<div class="grp-row' + (isCur ? " cur" : "") + '" data-g="' + g.replace(/"/g, "&quot;") + '">' +
              '<span>' + g.replace(/</g, "&lt;") + '</span><small>' + grpCount(g) + ' scanning</small></div>';
    });
    if (GRP_MODE.kind === "assign") {
      html += '<div class="grp-row" data-g="__new"><span>\u002b New bank\u2026</span><small></small></div>';
    }
    list.innerHTML = html;
    list.querySelectorAll(".grp-row").forEach(function (r) {
      r.onclick = function () {
        var g = r.dataset.g;
        if (g === "__new") {
          var n = window.prompt("New bank name", "Bank " + (groupsList().length + 1));
          if (!n) return;
          var a = groupsList();
          if (a.indexOf(n) < 0 && a.length < 8) a.push(String(n).slice(0, 24));
          groupsStore(a);
          if (GRP_MODE.kind === "assign") setFavGroup(GRP_MODE.hz, GRP_MODE.mode, String(n).slice(0, 24));
          grpSheetRender();
          return;
        }
        if (GRP_MODE.kind === "scan") { setScanGroup(g); grpSheetClose(); }
        else { setFavGroup(GRP_MODE.hz, GRP_MODE.mode, g); grpSheetClose(); }
      };
    });
  }
  function buildGrpSheet() {
    if (el("sdrGrpSheet")) return;
    var sh = document.createElement("div");
    sh.id = "sdrGrpSheet";
    sh.className = "sdr-picksheet hide";
    sh.innerHTML = '<div class="sdr-pickhead"><b id="sdrGrpTitle">Bank</b>' +
                   '<button type="button" id="sdrGrpClose">\u2715</button></div><div id="sdrGrpList"></div>';
    document.body.appendChild(sh);
    el("sdrGrpClose").onclick = grpSheetClose;
  }
  /* --- bank names, editable, in the hamburger menu --- */
  function buildGrpSettings() {
    var sheet = el("sdrSheet");
    if (!sheet || el("sdrGrpNames")) return;
    var box = document.createElement("div");
    box.id = "sdrGrpNames";
    box.innerHTML = '<div class="sdr-row"><label>Banks</label><small id="sdrGrpHint">tap a name to rename</small></div><div id="sdrGrpInputs"></div>';
    sheet.appendChild(box);
    grpInputsRender();
  }
  function grpInputsRender() {
    var host = el("sdrGrpInputs");
    if (!host) return;
    var l = groupsList();
    host.innerHTML = l.map(function (g, i) {
      return '<div class="sdr-row"><input type="text" data-i="' + i + '" value="' + g.replace(/"/g, "&quot;") + '">' +
             '<button type="button" class="mini grp-del" data-i="' + i + '">\u2715</button></div>';
    }).join("") + '<div class="sdr-row"><label></label><button type="button" class="mini" id="sdrGrpAdd">\u002b Add bank</button></div>';
    host.querySelectorAll("input[data-i]").forEach(function (inp) {
      inp.onchange = function () {
        var i = +inp.dataset.i, l2 = groupsList(), old = l2[i];
        var n = String(inp.value || "").trim().slice(0, 24);
        if (!n) { inp.value = old; return; }
        if (l2.indexOf(n) >= 0 && l2.indexOf(n) !== i) { inp.value = old; return; }
        l2[i] = n;
        groupsStore(l2);
        groupsRenamed(old, n);
        favRender();
        grpInputsRender();
      };
    });
    host.querySelectorAll(".grp-del").forEach(function (b) {
      b.onclick = function () {
        var i = +b.dataset.i, l2 = groupsList();
        if (l2.length <= 1) return;
        var old = l2[i];
        l2.splice(i, 1);
        groupsStore(l2);
        var l3 = favList();
        l3.forEach(function (f) { if (String(f.grp || "") === old) f.grp = l2[0]; });
        favStore(l3);
        if (scanGroup() === old) { try { localStorage.setItem(GRP_SEL, l2[0]); } catch (e) {} }
        grpInputsRender(); favRender(); scanGrpLabel();
      };
    });
    var add = el("sdrGrpAdd");
    if (add) add.onclick = function () {
      var l2 = groupsList();
      if (l2.length >= 8) return;
      l2.push("Group " + (l2.length + 1));
      groupsStore(l2);
      grpInputsRender();
    };
  }

  /* ================= squelch line on the spectrum =================
     Other SDRs draw the squelch threshold across the spectrum so you can see where the gate sits
     against the noise. The squelch slider is in the same dB units as the spectrum window
     (S.wfMin..S.wfMax), so the line is just that value mapped to a y position. Wrapped around the
     existing draw so it lands on top of the trace every frame. */
  function drawSqlLine() {
    var sp = el("sdrSpectrum");
    if (!sp || !S.sctx) return;
    var g = S.sctx, W = sp.width, H = sp.height;
    var sql = squelchDb();
    var q = el("sdrSquelch");
    var lo = q ? +q.min : -150;
    var off = (q && +q.value <= lo + 1);
    if (off || !isFinite(sql)) { dbg.sqlLine = { off: true }; return; }
    var span = (S.wfMax - S.wfMin) || 1;
    var v = (sql - S.wfMin) / span;
    if (v < 0) v = 0; if (v > 1) v = 1;
    var y = H - v * (H - 2);
    g.save();
    g.setLineDash([5, 4]);
    g.lineWidth = 1.6;
    g.strokeStyle = "rgba(255,204,85,.9)";
    g.beginPath();
    g.moveTo(0, Math.round(y) + 0.5);
    g.lineTo(W, Math.round(y) + 0.5);
    g.stroke();
    g.setLineDash([]);
    var lbl = "SQL " + Math.round(sql) + " dB";
    g.font = "700 10px ui-monospace, Consolas, monospace";
    var tw = g.measureText(lbl).width;
    var bx = Math.max(2, W - tw - 8);
    g.fillStyle = "rgba(8,12,18,.78)";
    g.fillRect(bx - 3, Math.round(y) - 9, tw + 6, 11);
    g.fillStyle = "#ffcc55";
    g.fillText(lbl, bx, Math.round(y) - 1);
    g.restore();
    dbg.sqlLine = { sql: sql, y: Math.round(y), wfMin: S.wfMin, wfMax: S.wfMax, off: false };
  }
  function patchSpectrumForSql() {
    if (window.__sqlPatched || typeof drawSpectrum !== "function") return;
    var orig = drawSpectrum;
    drawSpectrum = function (f) {
      orig(f);
      try { drawSqlLine(); } catch (e) {}
    };
    window.__sqlPatched = true;
  }

  /* ================= squelch + volume on the front page =================
     Both lived inside the hamburger sheet, which covers the waterfall while it is open - useless for
     something you adjust WHILE listening. They are mirrored here under the scanner row and bound to
     the same elements, so either control moves both and the squelch line follows instantly. */
  /* ---- squelch + volume: one per line, each slider spanning the full width ---- */
  function sdrLiveCss() {
    var s = document.getElementById("sdrLiveCss");
    if (!s) {
      s = document.createElement("style");
      s.id = "sdrLiveCss";
      (document.head || document.documentElement).appendChild(s);
    }
    s.textContent =
      /* whichever script moves a control row out of the menu onto the front page, that row
         becomes a direct child of #sdrView - so these rules keep it tidy: one control per
         line, the slider spanning the screen. */
      "#sdrView > .sdr-row{display:flex!important;align-items:center!important;gap:8px!important;" +
        "width:100%!important;flex:0 0 auto!important;min-height:24px!important;margin:2px 0!important}" +
      "#sdrView > .sdr-row label{flex:0 0 auto!important;min-width:64px!important;font-size:12px!important}" +
      "#sdrView > .sdr-row input[type=range]{flex:1 1 auto!important;width:auto!important;min-width:0!important;" +
        "max-width:none!important;display:block!important}" +
      "#sdrView > .sdr-row select{flex:1 1 auto!important;min-width:0!important}";
    (document.head || document.documentElement).appendChild(s);
  }
  window.sdrLiveCss = sdrLiveCss;
  sdrLiveCss();

  /* ---- the squelch + volume pair lives on the PAGE, not buried in the sheet ----
     Built at load so it is there before you connect, and the duplicate rows inside the
     hamburger sheet are hidden (they still hold the values the receiver is sent). */
  /* keep the squelch + volume pair immediately below the scanner row on the front page */
  function moveMeterUnderModes() {
    var meter = document.querySelector(".sdr-meter"), modes = el("sdrModes");
    if (!meter || !modes || !modes.parentNode) return;
    if (meter.previousElementSibling !== modes) modes.parentNode.insertBefore(meter, modes.nextSibling);
    var scan = el("sdrScan");
    if (scan && scan.parentNode === meter.parentNode && scan.previousElementSibling !== meter) meter.parentNode.insertBefore(scan, meter.nextSibling);
  }
  function snapUnderScan() {
    var scan = el("sdrScan"), live = el("sdrLive");
    if (!scan || !live || !scan.parentNode) return;
    /* the waterfall block (floor/top sliders) sits between the scan bar and the
       squelch row, so anchor squelch beneath the waterfall block when present */
    var wfRow = el("sdrWfRow");
    var ref = el("sdrVolRow") || el("sdrSqRow") || ((wfRow && wfRow.parentNode === scan.parentNode) ? wfRow : scan);
    if (live.previousElementSibling === ref) return;
    ref.parentNode.insertBefore(live, ref.nextSibling);
  }
  window.snapUnderScan = snapUnderScan;
  /* Bring the real Squelch row out of the hamburger menu onto the front page, directly under
     the scanner row. The volume is placed below it by the script appended at the end of this file.
     The rows are the SAME nodes the receiver is driven from, so nothing else changes. */
  /* the .sdr-row an element sits in, wherever that row currently lives */
  function sdrRowOf(node) {
    var n = node, g = 0;
    while (n && n !== document.body && g++ < 6) {
      if (n.classList && n.classList.contains("sdr-row")) return n;
      n = n.parentNode;
    }
    return null;
  }
  function sdrLiveAlways() {
    try { sdrLiveCss(); } catch (e) {}
    var host = el("sdrView");
    if (!host) return;
    var sqRow = sdrRowOf(el("sdrSquelch"));
    var volRow = sdrRowOf(el("sdrVol"));
    if (!sqRow && !volRow) return;
    if (sqRow) { sqRow.id = sqRow.id || "sdrSqRow"; sqRow.style.display = ""; }
    if (volRow) { volRow.id = volRow.id || "sdrVolRow"; volRow.style.display = ""; }
    /* Anchor under the scanner row when it sits mid-page (scan bar moved up under the
       S meter), otherwise the very bottom of the page. squelch first, volume under it. */
    var anchor = el("sdrScan");
    var wfRow = el("sdrWfRow");
    if (anchor && anchor.parentNode === host) {
      /* sequence: scan bar -> waterfall block -> squelch -> volume */
      if (wfRow && wfRow.parentNode !== host) { host.insertBefore(wfRow, anchor.nextSibling); }
      if (wfRow && wfRow !== anchor.nextElementSibling) { host.insertBefore(wfRow, anchor.nextSibling); }
      var refEl = wfRow && wfRow.parentNode === host ? wfRow : anchor;
      if (sqRow && sqRow.previousElementSibling !== refEl) { host.insertBefore(sqRow, refEl.nextSibling); }
      if (volRow && volRow.parentNode !== host) { host.appendChild(volRow); }
      if (volRow && volRow !== host.lastElementChild) {
        host.appendChild(volRow);
        host.insertBefore(refEl, anchor.nextSibling);
        if (sqRow && sqRow.previousElementSibling !== refEl) host.insertBefore(sqRow, refEl.nextSibling);
      }
      if (sqRow && sqRow.parentNode !== host) host.insertBefore(sqRow, refEl.nextSibling);
      if (volRow && sqRow && volRow !== sqRow.nextElementSibling) host.insertBefore(volRow, sqRow.nextSibling);
      return;
    }
    /* both live at the very BOTTOM of the page, below the scanner block:
       squelch first, volume straight under it */
    var last = host.lastElementChild;
    if (sqRow && (sqRow.parentNode !== host || sqRow.nextElementSibling !== volRow)) {
      host.appendChild(sqRow);
      if (volRow) host.appendChild(volRow);
    } else if (volRow && volRow.parentNode !== host) {
      host.appendChild(volRow);
    }
    /* make sure the pair really is the tail of the page */
    if (volRow && volRow !== host.lastElementChild) { host.appendChild(sqRow); host.appendChild(volRow); }
    else if (sqRow && sqRow.nextElementSibling !== volRow) { host.appendChild(volRow); }
  }
  window.sdrLiveAlways = sdrLiveAlways;

  sdrLiveAlways();
  window.addEventListener("load", sdrLiveAlways);
  setTimeout(sdrLiveAlways, 500);
  setTimeout(sdrLiveAlways, 2000);
  function buildLiveSliders() {
    var host = el("sdrScan") ? el("sdrScan").parentNode : el("sdrView");
    if (!host || el("sdrLive")) return;
    var box = document.createElement("div");
    box.id = "sdrLive";
    box.className = "sdr-live";
    try { sdrLiveCss(); } catch (e) {}
    box.innerHTML =
      '<div class="lv"><label for="sdrSqlLite">Squelch</label>' +
      '<input id="sdrSqlLite" type="range" step="1"><b id="sdrSqlLiteVal">-150</b></div>' +
      '<div class="lv"><label for="sdrVolLite">Volume</label>' +
      '<input id="sdrVolLite" type="range" step="1"><b id="sdrVolLiteVal">80</b></div>';
    var anchor = el("sdrScan");
    if (anchor && anchor.nextSibling) host.insertBefore(box, anchor.nextSibling);
    else host.appendChild(box);
    var sq = el("sdrSquelch"), vol = el("sdrVol");
    try { recAttach(); } catch (e) {}
    var s1 = el("sdrSqlLite"), v1 = el("sdrVolLite");
    if (sq && s1) { s1.min = sq.min; s1.max = sq.max; }
    if (vol && v1) { v1.min = vol.min; v1.max = vol.max; }
    if (s1) s1.oninput = function () {
      var t = el("sdrSquelch");
      if (t) { t.value = s1.value; try { t.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {} }
      var lb = el("sdrSqlLiteVal"); if (lb) lb.textContent = String(Math.round(+s1.value));
      try { drawSqlLine(); } catch (e) {}
    };
    if (v1) v1.oninput = function () {
      var t = el("sdrVol");
      if (t) { t.value = v1.value; try { t.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {} }
      var lb = el("sdrVolLiteVal"); if (lb) lb.textContent = String(Math.round(+v1.value));
    };
    syncLiveSliders();
  }
  function syncLiveSliders() {
    var sq = el("sdrSquelch"), vol = el("sdrVol");
    var s1 = el("sdrSqlLite"), v1 = el("sdrVolLite");
    var s1v = el("sdrSqlLiteVal"), v1v = el("sdrVolLiteVal");
    if (sq && s1 && s1.value !== sq.value) s1.value = sq.value;
    if (vol && v1 && v1.value !== vol.value) v1.value = vol.value;
    if (s1v && s1) s1v.textContent = String(Math.round(+s1.value));
    if (v1v && v1) v1v.textContent = String(Math.round(+v1.value));
    dbg.live = { squelch: sq ? +sq.value : null, volume: vol ? +vol.value : null };
  }
  window.sdrPage = {
    /* ---- external tuning API -------------------------------------------------
       Lets another page (the ATC/airband list) put THIS receiver on a frequency
       and mode in one call, so tapping a tower frequency listens on your own
       receiver instead of sending you to somebody else's website. */
    tune: function (hz, mode) {
      try {
        if (mode) setMode(String(mode), true);
        /* jump to the profile whose band contains this frequency first (the
           Airband profiles cover 118-137 MHz), otherwise the receiver stays on
           whatever band it was on and the spectrum never reaches airband */
        try { profileFor(Math.round(hz)); } catch (e) {}
        setFreq(Math.round(hz), true);
        return true;
      } catch (e) { return false; }
    },
    radioName: function () { try { return (S.radios[S.pick] || {}).name || ""; } catch (e) { return ""; } },
    freq: function () { try { return S.freq || 0; } catch (e) { return 0; } },
    mode: function () { try { return S.mode || ""; } catch (e) { return ""; } },
    isLive: function () { try { return !!S.ws && S.ws.readyState === 1; } catch (e) { return false; } },
    testing: { picked: function () { return S.radios[S.pick] || null; },
               queueFft: function (arr) { queueFft(arr); },
               resetMeters: function () { dbg.zc = 0; dbg.zcN = 0; dbg.pcmPow = 0; dbg.pcmN = 0;
                                            dbg.pushed = 0; dbg.pushedSamples = 0; },
               rateAcceptable: rateAcceptable, rdsUpdate: rdsUpdate, setModeSel: setModeSel, ledSet: setLeds, scanForce: function (v) { SCAN.forcePct = v; },
               scanForceDb: function (v) { SCAN.forceDb = v; }, sqlLine: drawSqlLine, sqlMark: drawSqlMark, squelchDb: squelchDb, syncLiveSliders: syncLiveSliders, groupsList: groupsList, setScanGroup: setScanGroup, scanGroup: scanGroup,
               renameFav: renameFav, setFavGroup: setFavGroup, favGroupName: favGroupName, busyNow: busyNow, scanMode: function (m) { if (m) { SCAN.mode = m; scanModeSave(); } return SCAN.mode; }, scanFavs: scanFavs, scanSignal: scanSignalPct,
               favAdd: favAdd, favRemove: favRemove, favList: favList, favRender: favRender,
               favHitTest: favHitTest, favSaveRow: favSaveRow, drawFavs: drawFavs,
               dvMeta: dvMeta, dvLabel: dvLabel,
               aviation: aviationMsg, airState: function () { return { planes: Object.keys(AIRX.list).length, log: AIRX.log.length }; } },
    /* speech / transcribe feed: exposed so the path can be exercised without
       guessing (and so a stuck feed can be kicked by hand) */
    speech: { active: function () { return spActive(); },
              base: function () { return spBase(); },
              tick: function () { try { spTick(); } catch (e) { return String(e); } },
              start: function () { spStart(); }, stop: function () { spStop(); },
              apply: function (t) { spApply(t); },
              reset: function () { _spSeq = -1; },
              seq: function () { return _spSeq; },
              mode: function () { try { return S.mode; } catch (e) { return null; } },
              log: function () { var b = el("sdrDecLog"); return b ? b.textContent : ""; },
              stats: function () { return JSON.parse(JSON.stringify(_spStats)); },
              kick: function () { spKick(); } },
    rec: { start: function () { recStart(); }, stop: function () { recStop(); },
           play: function () { recPlay(); }, save: function () { recSave(); },
           secs: function () { return recSecs(); }, samples: function () { return REC.n; },
           rate: function () { return REC.rate; }, on: function () { return REC.on; },
           wavBytes: function () { return recWavBlob().size; } },
    /* entry point for other pages (the shortwave list): tune the receiver to a
       frequency and optionally switch mode */
    /* what the receiver is showing right now (Hz) - the shortwave page uses it
       to pre-fill the "add my own station" form */
    currentHz: function () { try { return Math.round(S.freq) || 0; } catch (e) { return 0; } },
    tuneTo: function (hz, mode) {
      try { if (mode) setMode(mode, true); } catch (e) {}
      setFreq(hz, true);
    },
    onShow: function () { startAutoFit();
      try { spKick(); } catch (e) {}
      wire();
      try { fitSdr(); } catch (e) {}
      buildPick();
      layoutCanvases();
      wireTune();
      drawFreq(); drawScale(); drawSmeter();
      try { if (S._sdrSpecApply) S._sdrSpecApply(); } catch (e) {}
    },
    layout: function () { layoutCanvases(); fitSdr(); },
    fit: function () { fitSdr(); },
    debug: function () {
      return { freq: S.freq, center: S.center, zoom: S.zoom, wfMin: S.wfMin, wfMax: S.wfMax,
               wfUser: S.wfUser, rateOf: S.rateOf, meas2: dbg.meas2, meas4: dbg.meas4,
               stereo: dbg.stereo || false, stereoSamples: dbg.stereoSamples || 0, rds: S.rds || null,
               audioState: S.audioCtx ? S.audioCtx.state : "none", blockedFrames: dbg.blocked || 0,
               fitWhy: dbg.fitWhy || null, fit: dbg.fit || null,
               fftDrawn: dbg.fftDrawn || 0, fftDropped: dbg.fftDropped || 0,
               visSpan: visSpan(),
      bw: S.bw,
      shiftPx: dbg.shiftPx === undefined ? null : dbg.shiftPx, bandWhy: dbg.bandWhy || null,
               band: dbg.band || null, bandSet: dbg.bandSet || null, bw: S.bw, rateOf: S.rateOf,
               sscale: dbg.sscale || null, sscaleAlign: dbg.sscaleAlign || null,
               rulerTicks: dbg.rulerTicks || null, specRuler: dbg.specRuler || null,
               bandPicker: dbg.bandPicker || null, bandPick: dbg.bandPick || null,
               topClearance: dbg.topClearance || null,
               visCentreDbg: S.visCenter, userQuiet: !(S.bwDrag || tuneDrag.on) && (Date.now() - (S.userTuneAt || 0) > 700),
               visCenter: S.visCenter, shownCentre: visCenterHz(), rcvCentre: S.center,
               fftMs: dbg.fftMs || 0, fftMsMax: dbg.fftMsMax || 0, smeterDb: S.smeterDb,
               zcr: dbg.zcN ? Math.round(dbg.zc / dbg.zcN * 12000) : 0,
               rmsPcm: dbg.pcmN ? Math.round(Math.sqrt(dbg.pcmPow / dbg.pcmN) * 32768) : 0,
               rateRejected: (dbg.rejected2 || 0) + (dbg.rejected4 || 0),
               proto: S.proto, kiwiFrames: S.kiwi ? S.kiwi.frames : 0, kiwiWf: S.kiwi ? S.kiwi.wfLines : 0,
               kiwiCompressed: S.kiwi ? !!S.kiwi.comp : null, kiwiFlags: S.kiwi ? S.kiwi.flags : null,
               kiwiPeak: S.kiwi && S.kiwi.peak ? S.kiwi.peak : 0,
               kiwiRms: S.kiwi && S.kiwi.cnt ? Math.round(Math.sqrt(S.kiwi.pow / S.kiwi.cnt)) : 0,
               kiwiSps: S.kiwi && S.kiwi.t0 ? Math.round((S.kiwi.samples || 0) / ((performance.now() - S.kiwi.t0) / 1000)) : 0,
               kiwiReady: S.kiwi ? S.kiwi.ready : false, kiwiStage: S.gotData ? "streaming" : "handshake",
               favs: favList().map(function (f) { return f.name + "@" + f.hz + "/" + f.mode; }),
               favMarkers: favList().filter(function (f) { return favX(f.hz, 1) !== null; }).length,
               pickRate: dbg.pickRate, rateFixes: [dbg.rateFix2, dbg.rateFix4],
               pushed: dbg.pushed || 0, pushedSamples: dbg.pushedSamples || 0,
               lastType: dbg.lastType, ruler: S.rulerLabels || [],
               lut: WF_LUT ? WF_LUT[255] : null, connected: S.connected, mode: S.mode,
               cw: S.cwAuto ? (function () { try { return CW_DEC.status(); } catch (e) { return { tone: 650, wpm: 18 }; } })() : null };
    }
  };

  /* build early when the receiver list is already there */
  var tries = 0;
  var t = setInterval(function () {
    tries++;
    var ok = false;
    try { ok = (typeof sdrItems !== "undefined" && Array.isArray(sdrItems) && sdrItems.length > 0); } catch (e) {}
    if (ok || tries > 80) { clearInterval(t); wire(); }
  }, 250);
  setTimeout(updateStatus, 0);
})();
  /* wire up the in-frame mode buttons inside the frequency frame */
  (function () {
    document.addEventListener("click", function (e) {
      var b = e.target && e.target.closest && e.target.closest(".sdr-modebtn");
      if (!b) return;
      var m = (b.getAttribute("data-mode") || "").toLowerCase();
      /* light up the selected button immediately */
      document.querySelectorAll(".sdr-modebtn").forEach(function (btn) {
        btn.classList.toggle("on", (btn.getAttribute("data-mode") || "").toLowerCase() === m);
      });
      if (m && typeof window.setMode === "function") window.setMode(m, true);
    });
  })();

/* ---- POWER SWITCH PLACEMENT (added verbatim at the owner's request) ---- */

/* =====================================================================
   POWER SWITCH PLACEMENT
   Puts #sdrConnBtn on the top line, beside the clock, on the same row as
   the receiver list. Appended after the main script so nothing inside it
   is edited. Safe to run several times; if the header is built late it
   retries itself.
   ===================================================================== */
(function () {
  "use strict";

  function looksLikeClock(node) {
    if (!node || node.nodeType !== 1) return false;
    var tag = (node.id || "") + " " +
              (typeof node.className === "string" ? node.className : "");
    if (/clock|time/i.test(tag)) return true;
    var t = (node.textContent || "").replace(/\s+/g, " ").trim();
    return /^\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?m\.?)?$/i.test(t);
  }

  function findClock(row, skip, depth) {
    if (!row || !row.children || (depth || 0) > 3) return null;
    for (var i = 0; i < row.children.length; i++) {
      var c = row.children[i];
      if (c === skip) continue;
      if (looksLikeClock(c)) return c;
      var inner = findClock(c, skip, (depth || 0) + 1);
      if (inner) return inner;
    }
    return null;
  }

  function movePower() {
    var btn = document.getElementById("sdrConnBtn");
    var pick = document.getElementById("sdrPick");
    if (!btn || !pick || !pick.parentNode) return false;

    /* walk up from the receiver list until we find the row holding the clock */
    var row = pick.parentNode, clock = null, guard = 0;
    while (row && row !== document.body && guard++ < 6) {
      clock = findClock(row, pick) || findClock(row, btn);
      if (clock) break;
      row = row.parentNode;
    }
    /* no clock found: the list's own row is still the right line */
    if (!row || row === document.body || typeof row.insertBefore !== "function") {
      row = pick.parentNode;
      clock = null;
    }
    if (!row) return false;
    if (btn.parentNode === row) return true;      /* already moved */

    /* neutralise whatever the old toolbar positioning was */
    btn.style.position = "static";
    btn.style.float = "none";
    btn.style.margin = "0 8px 0 0";
    btn.style.verticalAlign = "middle";
    btn.style.whiteSpace = "nowrap";
    btn.style.flex = "0 0 auto";

    if (clock && clock.parentNode === row) row.insertBefore(btn, clock.nextSibling);
    else row.insertBefore(btn, pick);

    return true;
  }

  function go() { if (!movePower()) setTimeout(movePower, 250); }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", go);
  } else {
    go();
  }
  window.addEventListener("load", movePower);
  setTimeout(movePower, 400);
  setTimeout(movePower, 1500);
})();
/* ---- VOLUME PLACEMENT (added verbatim at the owner's request) ---- */

/* =====================================================================
   VOLUME PLACEMENT — put the volume slider directly below the squelch
   control on the front page (the S-meter / Scanner / Favs area).
   Self-contained: appended after the main script, nothing inside it edited.
   Moves the existing #sdrVol node, so its value and handlers are kept.
   ===================================================================== */
(function () {
  "use strict";

  function byId(id) { return document.getElementById(id); }

  /* nearest ancestor that behaves like a control row */
  function rowOf(node) {
    if (!node) return null;
    var n = node.parentNode, guard = 0;
    while (n && n !== document.body && guard++ < 6) {
      if (n.tagName === "DIV") {
        var cls = typeof n.className === "string" ? n.className : "";
        if (/\brow\b/i.test(cls)) return n;
        if (n.querySelector("label") && n.querySelector("input,select,button")) return n;
      }
      n = n.parentNode;
    }
    return node.parentNode;
  }

  /* how many controls does this row hold besides the volume one? */
  function otherControls(row, vol) {
    if (!row) return 0;
    var all = row.querySelectorAll("input,select,button"), c = 0;
    for (var i = 0; i < all.length; i++) if (all[i] !== vol) c++;
    return c;
  }

  function findByText(txt) {
    var b = document.querySelectorAll("button");
    for (var i = 0; i < b.length; i++)
      if ((b[i].textContent || "").trim().toLowerCase().indexOf(txt) >= 0) return b[i];
    return null;
  }

  function isPlaced() {
    var sq = byId("sdrSquelch"), vol = byId("sdrVol");
    if (!sq || !vol) return false;
    var sqRow = rowOf(sq), volRow = rowOf(vol);
    return !!(sqRow && volRow && volRow.previousElementSibling === sqRow);
  }

  function placeVolume() {
    if (isPlaced()) return true;
    var vol = byId("sdrVol");
    if (!vol) return false;

    var sqRow = rowOf(byId("sdrSquelch"));
    var volRow = rowOf(vol);

    /* anchor: squelch first, then the Scanner / Favs row, then the S-meter */
    var target = sqRow;
    if (!target) {
      target = rowOf(findByText("scan") || byId("sdrFavOpen") || byId("sdrFavBtn"));
    }
    if (!target) {
      var m = byId("sdrSmeter") || byId("sdrS");
      target = m ? (rowOf(m) || m.parentNode) : null;
    }
    if (!target || !target.parentNode) return false;

    /* move the whole row when it only holds the slider; otherwise build a
       fresh row so no unrelated controls are dragged out of the menu */
    var moveWhole = volRow && volRow !== target && otherControls(volRow, vol) === 0;

    if (moveWhole) {
      if (volRow.parentNode) volRow.parentNode.removeChild(volRow);
      target.parentNode.insertBefore(volRow, target.nextSibling);
    } else {
      var nr = document.createElement("div");
      nr.className = (volRow && volRow.className) || "sdr-row";
      nr.id = "sdrVolRow";
      var lab = volRow ? volRow.querySelector("label") : null;
      if (lab) nr.appendChild(lab.cloneNode(true));
      nr.appendChild(vol);                    /* moving the node keeps its handlers */
      target.parentNode.insertBefore(nr, target.nextSibling);
    }

    vol.style.display = "";
    vol.style.visibility = "visible";
    return true;
  }

  function go() { placeVolume(); }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go);
  else go();
  window.addEventListener("load", go);
  setTimeout(go, 300);
  setTimeout(go, 1200);
  setTimeout(go, 2500);

  /* the menu sheet and panels are injected at runtime, so watch for them */
  if (window.MutationObserver) {
    var pending = false;
    var mo = new MutationObserver(function () {
      if (pending || isPlaced() || !byId("sdrVol")) return;
      pending = true;
      setTimeout(function () { pending = false; placeVolume(); }, 60);
    });
    mo.observe(document.body, { childList: true, subtree: true });
  }
})();

/* Share the current frequency/mode/receiver into the chat composer. */
window.sdrShareToChat = function () {
  try {
    var f = document.getElementById("sdrFreq");
    var mhz = f ? f.textContent.trim() : "";
    var mode = "";
    var mb = document.querySelector("#sdrModes .on") || document.querySelector("#sdrModes .active") ||
             document.querySelector("#sdrModes .sel") || document.querySelector('#sdrModes [aria-pressed="true"]');
    if (mb) mode = mb.textContent.trim();
    var rx = "";
    var pk = document.getElementById("sdrPick");
    if (pk && pk.selectedIndex >= 0 && pk.options[pk.selectedIndex]) rx = pk.options[pk.selectedIndex].textContent.trim();
    var text = "\uD83C\uDFA7 Listening to " + mhz + " MHz" + (mode ? " (" + mode + ")" : "") + (rx ? " on " + rx : "");
    if (window.openChat) window.openChat();
    var fr = document.getElementById("chatFrame");
    if (fr && fr.contentWindow) {
      var msg = { type: "wr-share", text: text };
      [150, 700, 1400, 2200, 3200].forEach(function (ms) {
        setTimeout(function () { try { fr.contentWindow.postMessage(msg, "*"); } catch (e) {} }, ms);
      });
    }
  } catch (e) {}
};
