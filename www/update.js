/* WorldRadio - in-app update check (update.js)
 *
 * Shows a strip at the top of the home page when a newer build exists:
 *
 *     ⬆  Update available · v2.1462        [Install]  [✕]
 *
 * Tapping Install downloads the APK and hands it to Android's own installer
 * (Bridge.updInstall). On the Windows build - which cannot install an APK -
 * the button opens the download page instead.
 *
 * Where the answer comes from: a tiny update.json published with each release
 * (public, no login, CORS open). The current version is read from the app's own
 * version pill, so the check can never disagree with what the app reports.
 * Checked at most once a day; a dismissed version stays dismissed.
 *
 * ES5 only: the Fire TV and the old Note 3 run ancient WebViews.
 */
(function () {
  'use strict';

  var UPD_JSON = 'http://192.168.1.135:3000/ka3kdl/WorldRadio-Downloads/raw/main/update.json';
  /* The releases API is the RELIABLE source: raw.githubusercontent serves a
     CDN-cached copy (max-age 300) and some phones kept reading the old
     update.json for days, so the app said "already up to date" while a newer
     build was sitting in the release. The API answers with the tag of the
     newest release and the real APK download link, and it is not cached that
     way. The little json file stays as the fallback. */
  var UPD_API = 'http://192.168.1.135:3000/api/v1/repos/ka3kdl/WorldRadio-Downloads/releases/latest';
  var PAGE_URL = 'http://192.168.1.135:3000/ka3kdl/WorldRadio-Downloads/releases/tag/v2.1611';
  var CHECK_KEY = 'wr_upd_check';        /* {at: ms, ver: '2.1462', url: '', notes: ''} */
  var HIDE_KEY = 'wr_upd_hide';          /* version the user dismissed */
  var DAY = 24 * 3600 * 1000;

  function $(id) { return document.getElementById(id); }

  /* the version this build reports, from the pill on the home page */
  function currentVersion() {
    var el = document.querySelector('.ld-ver');
    var txt = el ? String(el.textContent || '') : '';
    var m = txt.match(/v?(\d+(?:\.\d+)+)/);
    return m ? m[1] : '';
  }

  /* '2.1462' vs '2.1461' - compare as numbers, not strings */
  function newer(remote, local) {
    if (!remote || !local) return false;
    var a = String(remote).split('.'), b = String(local).split('.');
    var n = Math.max(a.length, b.length);
    for (var i = 0; i < n; i++) {
      var x = parseInt(a[i] || '0', 10), y = parseInt(b[i] || '0', 10);
      if (x > y) return true;
      if (x < y) return false;
    }
    return false;
  }

  function read(key, dflt) {
    try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : dflt; }
    catch (e) { return dflt; }
  }
  function write(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }

  /* ------------------------------------------------------------------ banner */
  function ensureBar() {
    var bar = $('updBar');
    if (bar) return bar;
    var host = document.getElementById('homeView');
    if (!host) return null;
    bar = document.createElement('div');
    bar.id = 'updBar';
    bar.className = 'upd-bar';
    bar.style.display = 'none';
    bar.innerHTML =
      '<span class="upd-ico">\u2b06</span>' +
      '<span class="upd-txt" id="updTxt">Update available</span>' +
      '<button class="upd-go" id="updGo">Install</button>' +
      '<button class="upd-x" id="updX" title="not now">\u2715</button>';
    host.insertBefore(bar, host.firstChild);
    var go = $('updGo'), x = $('updX');
    if (go) go.onclick = doInstall;
    if (x) x.onclick = function () {
      var info = read(CHECK_KEY, null);
      write(HIDE_KEY, info ? info.ver : 'x');
      bar.style.display = 'none';
    };
    return bar;
  }

  function showBar(info) {
    var bar = ensureBar();
    if (!bar) return;
    var txt = $('updTxt');
    if (txt) txt.textContent = 'Update available \u00b7 v' + info.ver + (info.notes ? ' \u00b7 ' + info.notes : '');
    bar.style.display = '';
    bar.setAttribute('data-ver', info.ver);
  }

  /* ----------------------------------------------------------------- install */
  function doInstall() {
    var info = read(CHECK_KEY, null);
    if (!info || !info.url) { openPage(); return; }
    var bar = $('updBar'), txt = $('updTxt'), go = $('updGo');
    try {
      if (typeof Bridge !== 'undefined' && Bridge.updInstall) {
        if (txt) txt.textContent = 'Downloading v' + info.ver + ' \u2026';
        if (go) { go.disabled = true; go.textContent = 'Downloading'; }
        Bridge.updInstall(info.url, info.ver);
        return;
      }
    } catch (e) {}
    /* Windows/Linux build: it cannot install an APK, so offer the page */
    openPage();
  }

  function openPage() {
    var info = read(CHECK_KEY, null);
    var url = (info && info.page) || PAGE_URL;
    try {
      if (typeof Bridge !== 'undefined' && Bridge.openUrl) { Bridge.openUrl(url); return; }
    } catch (e) {}
    try { window.open(url, '_blank'); return; } catch (e) {}
    location.href = url;
  }

  /* progress / results coming back from the native downloader */
  window.__updStatus = function (json) {
    var st = {};
    try { st = typeof json === 'string' ? JSON.parse(json) : (json || {}); } catch (e) {}
    var txt = $('updTxt'), go = $('updGo'), bar = $('updBar');
    var info = read(CHECK_KEY, null) || {};
    var v = info.ver || '';
    function setText(t) { if (txt) txt.textContent = t; }
    function setBtn(t, on) { if (go) { go.textContent = t; go.disabled = !on; } }
    if (st.state === 'downloading') {
      setText('Downloading v' + v + ' \u2026 ' + (st.pct || 0) + '%');
    } else if (st.state === 'needpermission') {
      setText('Allow "install unknown apps" for WorldRadio, then tap Install again');
      setBtn('Install', true);
    } else if (st.state === 'installing') {
      setText('Opening the installer for v' + v + ' \u2026');
      setBtn('Installing', false);
    } else if (st.state === 'error') {
      setText('Update failed: ' + (st.msg || 'unknown') + ' \u2014 tap to open the download page');
      setBtn('Open page', true);
      if (go) go.onclick = openPage;
    } else if (st.state === 'busy') {
      setText('Already downloading \u2026');
    }
    if (bar) bar.style.display = '';
  };

  /* ------------------------------------------------------- the check button
     A small control next to the version pill on the home page: tap it and it
     says either "Up to date" or offers the new build. The automatic daily check
     is silent; this one always answers. */
  var chkTimer = null;

  function ensureCheckButton() {
    var pill = document.querySelector('.ld-ver');
    if (!pill || !pill.parentNode) return null;
    if (document.getElementById('updChk')) return document.getElementById('updChk');
    var b = document.createElement('button');
    b.id = 'updChk';
    b.className = 'upd-chk';
    b.type = 'button';
    b.textContent = 'Check for updates';
    b.onclick = function () { runCheck(); };
    pill.parentNode.insertBefore(b, pill.nextSibling);
    return b;
  }

  function chkLabel(t, tone) {
    var b = document.getElementById('updChk');
    if (!b) return;
    b.textContent = t;
    b.className = 'upd-chk' + (tone ? ' ' + tone : '');
    b.disabled = (tone === 'busy');
    window.clearTimeout(chkTimer);
    if (tone === 'ok' || tone === 'bad') {
      chkTimer = window.setTimeout(function () {
        b.textContent = 'Check for updates'; b.className = 'upd-chk'; b.disabled = false;
      }, 6000);
    }
  }

  /* ask GitHub for the newest release; fall back to the json file */
  function fetchLatest(cb){
    var bust = '?t=' + Math.floor(Date.now() / 1000);
    fetchJson(UPD_API + bust, function (r){
      if (r && r.tag_name){
        var ver = String(r.tag_name).replace(/^v/, '');
        var apk = '';
        var assets = r.assets || [];
        for (var i = 0; i < assets.length; i++){
          if (assets[i] && assets[i].name === 'WorldRadio.apk'){ apk = assets[i].browser_download_url || ''; break; }
        }
        cb({ version: ver, apk: apk, page: PAGE_URL, notes: String(r.body || '').slice(0, 140), src: 'api' });
        return;
      }
      fetchJson(UPD_JSON + bust, function (j){
        if (j && j.version){
          cb({ version: String(j.version), apk: j.apk || '', page: j.page || PAGE_URL, notes: j.notes || '', src: 'json' });
        } else cb(null);
      });
    });
  }

  function runCheck() {
    var cur = currentVersion();
    if (!cur) { chkLabel('Version unknown', 'bad'); return; }
    chkLabel('Checking\u2026', 'busy');
    fetchLatest(function (j) {
      if (!j || !j.version) { chkLabel('Could not check \u2014 offline?', 'bad'); return; }
      try { localStorage.setItem('wr_upd_at', JSON.stringify(Date.now())); } catch (e) {}
      var info = { ver: String(j.version), url: j.apk || '', notes: j.notes || '', page: j.page || '', src: j.src || '' };
      write(CHECK_KEY, info);
      if (newer(info.ver, cur)) {
        if (read(HIDE_KEY, '') === info.ver) write(HIDE_KEY, '');   /* a manual check overrides a dismissal */
        showBar(info);
        chkLabel('v' + info.ver + ' available', 'ok');
      } else {
        var b = $('updBar');
        if (b) b.style.display = 'none';
        /* say which source answered and what it said - if this ever lies again,
           the label shows it */
        chkLabel('Up to date \u00b7 v' + cur + ' \u00b7 ' + info.src + ' said ' + info.ver, 'ok');
      }
    });
  }

  /* -------------------------------------------------------------------- check */
  function fetchJson(url, cb) {
    var done = false;
    function ok(t) {
      if (done) return; done = true;
      try { cb(JSON.parse(t)); } catch (e) { cb(null); }
    }
    function fail() {
      if (done) return; done = true; cb(null);
    }
    try {
      fetch(url, { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('http ' + r.status);
        return r.text();
      }).then(ok).catch(fail);
    } catch (e) { fail(); }
  }

  function check(force) {
    var cur = currentVersion();
    if (!cur) return;
    var cached = read(CHECK_KEY, null);
    var last = read('wr_upd_at', 0) || 0;
    if (!force && cached && cached.ver && newer(cached.ver, cur)) {
      /* still the newest known answer - keep showing without a new request */
      if (read(HIDE_KEY, '') !== cached.ver) showBar(cached);
      return;
    }
    if (!force && candidateFresh(last)) {
      if (cached && newer(cached.ver, cur) && read(HIDE_KEY, '') !== cached.ver) showBar(cached);
      return;
    }
    fetchLatest(function (j) {
      write('wr_upd_at', Date.now());
      if (!j || !j.version) return;                      /* silent: no banner */
      var info = { ver: String(j.version), url: j.apk || '', notes: j.notes || '', page: j.page || '', src: j.src || '' };
      write(CHECK_KEY, info);
      if (newer(info.ver, cur) && read(HIDE_KEY, '') !== info.ver) showBar(info);
      else { var b = $('updBar'); if (b) b.style.display = 'none'; }
    });
  }
  function candidateFresh(last) { return last && (Date.now() - last) < DAY; }

  /* the pill is written when the app renders, which can be after this script */
  function boot() {
    ensureBar();
    ensureCheckButton();
    window.setTimeout(ensureCheckButton, 2500);       /* pill may render later */
    window.setTimeout(function () { check(false); }, 2500);
    window.setTimeout(function () { check(false); }, 12000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.wxUpdCheck = function () { check(true); };     /* test hook / manual */
})();
