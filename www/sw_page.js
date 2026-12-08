/* ===========================================================================
   SHORTWAVE STATION LIST  (sw_page.js)
   A browsable list of the world's big shortwave broadcasters. Pick a station and
   the app tunes the SDR receiver you have open straight to its frequency.

   ABOUT THE FREQUENCIES: shortwave schedules are re-issued every season (A26/B26)
   and broadcasters move around, so these are the well-known/target frequencies
   for each service rather than a live schedule. Enough to get you listening -
   and the list says so, so nobody thinks a silent frequency means a broken app.
   =========================================================================== */
(function () {
  "use strict";

  /* [kHz, station, country-ISO2, language, notes/target] */
  var SW = [
    /* ---- North America ---- */
    [4840, "WWCR 1", "US", "English", "Nashville TN"],
    [5935, "WWCR 2", "US", "English", "Nashville TN"],
    [6070, "WWCR 3", "US", "English", "Nashville TN"],
    [7490, "WWCR 4", "US", "English", "Nashville TN"],
    [3215, "WRMI Legend", "US", "English", "Okeechobee FL"],
    [4980, "WRMI Radio Miami", "US", "English", "Okeechobee FL"],
    [5850, "WRMI Freedom", "US", "English", "Okeechobee FL"],
    [5950, "WRMI Radio Prague relay", "US", "English", "Okeechobee FL"],
    [7570, "WRMI Supreme", "US", "English", "Okeechobee FL"],
    [7730, "WRMI Oldies", "US", "English", "Okeechobee FL"],
    [9455, "WRMI Jazz", "US", "English", "Okeechobee FL"],
    [9955, "WRMI Truth", "US", "English", "Okeechobee FL"],
    [11530, "WRMI TruNews", "US", "English", "Okeechobee FL"],
    [13845, "WRMI Radio Africa", "US", "English", "Okeechobee FL"],
    [5085, "WTWW", "US", "English", "Lebanon TN"],
    [9930, "WTWW", "US", "English", "Lebanon TN"],
    [5830, "WTWW", "US", "English", "Lebanon TN"],
    [9265, "WINB", "US", "English", "Red Lion PA"],
    [7315, "WBCQ The Planet", "US", "English", "Monticello ME"],
    [9330, "WBCQ", "US", "English", "Monticello ME"],
    [3265, "Voice of America", "US", "English", "via WRMI"],
    [6080, "Voice of America", "US", "English", "Africa service"],
    [9885, "Voice of America", "US", "English", "Africa service"],
    [15580, "Voice of America", "US", "English", "Africa service"],
    [17895, "Voice of America", "US", "English", "Africa service"],
    [4930, "VOA Relay", "US", "Various", "English to Africa"],
    [12050, "VOA Radio Ashna", "US", "Dari/Pashto", "Afghanistan"],
    [7345, "Radio Free Asia", "US", "Tibetan", "via Tinian"],
    [11590, "Radio Free Asia", "US", "Burmese", "via Tinian"],
    [13670, "Radio Free Asia", "US", "Chinese", "via Tinian"],
    [15120, "Radio Free Asia", "US", "Uyghur", "via Tinian"],
    [5800, "Radio Havana Cuba", "CU", "English", "Havana"],
    [6000, "Radio Havana Cuba", "CU", "Spanish", "Havana"],
    [6060, "Radio Havana Cuba", "CU", "Spanish", "Havana"],
    [6100, "Radio Havana Cuba", "CU", "Spanish", "Havana"],
    [6165, "Radio Havana Cuba", "CU", "English", "Havana"],
    [7850, "CHU Canada time signal", "CA", "Time", "Ottawa 7.850 MHz"],
    [3330, "CHU Canada time signal", "CA", "Time", "Ottawa 3.330 MHz"],
    [14670, "CHU Canada time signal", "CA", "Time", "Ottawa 14.670 MHz"],
    [9625, "CFRX Toronto", "CA", "English", "Toronto"],

    /* ---- United Kingdom / Ireland ---- */
    [198, "BBC Radio 4", "GB", "English", "Longwave, Droitwich"],
    [3955, "BBC World Service", "GB", "English", "Europe"],
    [5875, "BBC World Service", "GB", "English", "Europe"],
    [6040, "BBC World Service", "GB", "English", "Europe"],
    [6170, "BBC World Service", "GB", "English", "Europe"],
    [7265, "BBC World Service", "GB", "English", "Europe"],
    [9410, "BBC World Service", "GB", "English", "Africa"],
    [11630, "BBC World Service", "GB", "English", "Middle East"],
    [15400, "BBC World Service", "GB", "English", "Africa"],
    [17830, "BBC World Service", "GB", "English", "Africa"],
    [7325, "BBC Afrique", "GB", "French", "Africa"],
    [252, "RTÉ Radio 1", "IE", "English", "Longwave, Ireland"],

    /* ---- Europe ---- */
    [153, "Deutschlandfunk", "DE", "German", "Longwave"],
    [177, "Deutschlandradio", "DE", "German", "Longwave"],
    [6030, "Deutsche Welle", "DE", "German", "Europe"],
    [6075, "Deutsche Welle", "DE", "English", "Europe"],
    [9800, "Deutsche Welle", "DE", "Amharic", "Africa"],
    [15275, "Deutsche Welle", "DE", "Hausa", "Africa"],
    [17800, "Deutsche Welle", "DE", "French", "Africa"],
    [5990, "Radio France Internationale", "FR", "French", "Europe"],
    [7205, "RFI", "FR", "French", "Africa"],
    [11995, "RFI", "FR", "French", "Africa"],
    [13740, "RFI", "FR", "French", "Africa"],
    [15300, "RFI", "FR", "French", "Africa"],
    [162, "France Inter", "FR", "French", "Longwave"],
    [183, "Europe 1", "FR", "French", "Longwave"],
    [1530, "RMC Info", "FR", "French", "Medium wave"],
    [261, "RÚV", "IS", "Icelandic", "Longwave"],
    [189, "RÚV", "IS", "Icelandic", "Longwave"],
    [6060, "Radio Sweden", "SE", "Swedish", "Europe"],
    [11735, "Radio Sweden", "SE", "English", "Africa"],
    [5960, "Radio Norway", "NO", "Norwegian", "Europe"],
    [5910, "Radio Denmark", "DK", "Danish", "Europe"],
    [261, "NRK", "NO", "Norwegian", "Longwave"],
    [243, "Danmarks Radio", "DK", "Danish", "Longwave"],
    [6060, "Radio Poland", "PL", "Polish", "Europe"],
    [6155, "Radio Poland", "PL", "English", "Europe"],
    [9670, "Radio Poland", "PL", "Polish", "Europe"],
    [11675, "Radio Poland", "PL", "English", "Europe"],
    [225, "Polskie Radio", "PL", "Polish", "Longwave"],
    [270, "Český rozhlas", "CZ", "Czech", "Longwave"],
    [5930, "Radio Prague", "CZ", "English", "Europe"],
    [7390, "Radio Prague", "CZ", "Czech", "Europe"],
    [3955, "Radio Slovakia", "SK", "Slovak", "Europe"],
    [223, "Slovenský rozhlas", "SK", "Slovak", "Longwave"],
    [5940, "Radio Budapest", "HU", "Hungarian", "Europe"],
    [540, "MR1 Kossuth", "HU", "Hungarian", "Medium wave"],
    [6030, "Radio Romania International", "RO", "Romanian", "Europe"],
    [9610, "Radio Romania International", "RO", "English", "Europe"],
    [11760, "Radio Romania International", "RO", "English", "Europe"],
    [153, "Radio Antena Satelor", "RO", "Romanian", "Longwave"],
    [5910, "Radio Bulgaria", "BG", "Bulgarian", "Europe"],
    [9400, "Radio Bulgaria", "BG", "English", "Europe"],
    [261, "BNR Horizont", "BG", "Bulgarian", "Longwave"],
    [9420, "Voice of Greece", "GR", "Greek", "Europe"],
    [9935, "Voice of Greece", "GR", "Greek", "Europe"],
    [15630, "Voice of Greece", "GR", "Greek", "Africa"],
    [5880, "Radio Serbia", "RS", "Serbian", "Europe"],
    [6100, "Radio Serbia", "RS", "Serbian", "Europe"],
    [3985, "Radio Croatia", "HR", "Croatian", "Europe"],
    [5985, "Radio Croatia", "HR", "Croatian", "Europe"],
    [5955, "Radio Slovenia", "SI", "Slovene", "Europe"],
    [1170, "Radio Slovenia", "SI", "Slovene", "Medium wave"],
    [6115, "Radio Ukraine International", "UA", "Ukrainian", "Europe"],
    [549, "Ukrainian Radio", "UA", "Ukrainian", "Medium wave"],
    [1278, "Ukrainian Radio", "UA", "Ukrainian", "Medium wave"],
    [279, "Belarus Radio", "BY", "Belarusian", "Longwave"],
    [1395, "Radio Tatarstan", "RU", "Tatar", "Medium wave"],
    [999, "Radio Moldova", "MD", "Romanian", "Medium wave"],
    [153, "Radio Moldova", "MD", "Romanian", "Longwave"],
    [1008, "Radio Netherlands relay", "NL", "Dutch", "Medium wave"],
    [5940, "Radio Netherlands relay", "NL", "Various", "via Europe"],
    [1296, "Radio Portugal", "PT", "Portuguese", "Medium wave"],
    [1206, "Antena 1", "PT", "Portuguese", "Medium wave"],
    [594, "Antena 1", "PT", "Portuguese", "Medium wave"],
    [585, "RNE Radio Nacional", "ES", "Spanish", "Medium wave"],
    [774, "RNE Radio Nacional", "ES", "Spanish", "Medium wave"],
    [153, "RNE", "ES", "Spanish", "Longwave"],
    [738, "RNE Radio 1 BCN", "ES", "Spanish", "Medium wave"],
    [693, "BBC Radio 5", "GB", "English", "Medium wave"],

    /* ---- Middle East / Africa ---- */
    [594, "Voice of Turkey", "TR", "Turkish", "Medium wave"],
    [5980, "Voice of Turkey", "TR", "English", "Europe"],
    [9460, "Voice of Turkey", "TR", "Turkish", "Europe"],
    [11980, "Voice of Turkey", "TR", "Turkish", "Europe"],
    [15450, "Voice of Turkey", "TR", "Turkish", "Europe"],
    [11660, "Voice of Iran", "IR", "Persian", "Europe"],
    [7235, "IRIB World Service", "IR", "Arabic", "Middle East"],
    [6120, "IRIB Voice of Justice", "IR", "Arabic", "Middle East"],
    [18095, "IRIB", "IR", "Persian", "Europe"],
    [5940, "Radio Israel", "IL", "Hebrew", "Middle East"],
    [7375, "Radio Israel", "IL", "English", "Middle East"],
    [6005, "Saudi Radio", "SA", "Arabic", "Middle East"],
    [9870, "Saudi Radio", "SA", "Arabic", "Middle East"],
    [17660, "Saudi Radio", "SA", "Arabic", "Africa"],
    [12120, "Qatar Radio", "QA", "Arabic", "Middle East"],
    [15750, "Qatar Radio", "QA", "Arabic", "Middle East"],
    [7290, "Voice of the UAE", "AE", "Arabic", "Middle East"],
    [11730, "Kuwait Radio", "KW", "Arabic", "Middle East"],
    [5950, "Jordan Radio", "JO", "Arabic", "Middle East"],
    [11615, "Radio Damascus", "SY", "Arabic", "Middle East"],
    [6210, "Radio Cairo", "EG", "Arabic", "Middle East"],
    [9675, "Radio Cairo", "EG", "Arabic", "Africa"],
    [11755, "Radio Cairo", "EG", "Arabic", "Africa"],
    [6215, "Radio Algiers", "DZ", "Arabic", "Africa"],
    [9500, "Radio Algiers", "DZ", "French", "Africa"],
    [6125, "Radio Morocco", "MA", "Arabic", "Africa"],
    [15346, "Radio Morocco", "MA", "Arabic", "Africa"],
    [11725, "Radio Tunisia", "TU", "Arabic", "Africa"],
    [6185, "Radio Libya", "LY", "Arabic", "Africa"],
    [7205, "Radio Sudan", "SD", "Arabic", "Africa"],
    [9525, "Radio Sudan", "SD", "Arabic", "Africa"],
    [6110, "Voice of Ethiopia", "ET", "Amharic", "Africa"],
    [7165, "Voice of Ethiopia", "ET", "Amharic", "Africa"],
    [5935, "Radio Kenya", "KE", "English", "Africa"],
    [6095, "Radio Tanzania", "TZ", "Swahili", "Africa"],
    [4970, "Radio Uganda", "UG", "English", "Africa"],
    [6020, "Voice of Nigeria", "NG", "English", "Africa"],
    [7355, "Voice of Nigeria", "NG", "English", "Africa"],
    [11770, "Voice of Nigeria", "NG", "English", "Africa"],
    [11825, "Voice of Ghana", "GH", "English", "Africa"],
    [7210, "Radio Senegal", "SN", "French", "Africa"],
    [9725, "Radio South Africa", "ZA", "English", "Africa"],
    [11900, "Channel Africa", "ZA", "English", "Africa"],
    [3320, "Channel Africa", "ZA", "English", "Africa"],
    [6045, "Radio Zambia", "ZM", "English", "Africa"],
    [7210, "Radio Zimbabwe", "ZW", "English", "Africa"],
    [5995, "Radio Mozambique", "MZ", "Portuguese", "Africa"],
    [4930, "Radio Botswana", "BW", "English", "Africa"],
    [6065, "Radio Namibia", "NA", "English", "Africa"],
    [5010, "Radio Madagascar", "MG", "Malagasy", "Africa"],
    [15940, "Radio Angola", "AO", "Portuguese", "Africa"],

    /* ---- South Asia ---- */
    [594, "All India Radio", "IN", "Hindi", "Medium wave"],
    [6035, "All India Radio", "IN", "English", "GOS"],
    [7160, "All India Radio", "IN", "Hindi", "GOS"],
    [9595, "All India Radio", "IN", "Hindi", "GOS"],
    [11740, "All India Radio", "IN", "English", "GOS"],
    [15030, "All India Radio", "IN", "Hindi", "GOS"],
    [6155, "Radio Pakistan", "PK", "Urdu", "South Asia"],
    [7540, "Radio Pakistan", "PK", "Urdu", "South Asia"],
    [11670, "Radio Pakistan", "PK", "English", "South Asia"],
    [4750, "Bangladesh Betar", "BD", "Bengali", "South Asia"],
    [7250, "Bangladesh Betar", "BD", "Bengali", "South Asia"],
    [11995, "SLBC Sri Lanka", "LK", "Sinhala", "South Asia"],
    [6005, "Radio Nepal", "NP", "Nepali", "South Asia"],
    [5005, "Radio Nepal", "NP", "Nepali", "South Asia"],

    /* ---- East / South-East Asia ---- */
    [6030, "China Radio International", "CN", "Chinese", "Asia"],
    [6080, "China Radio International", "CN", "Chinese", "Asia"],
    [6180, "China Radio International", "CN", "Chinese", "Asia"],
    [7215, "China Radio International", "CN", "Chinese", "Asia"],
    [9450, "China Radio International", "CN", "Chinese", "Asia"],
    [11640, "China Radio International", "CN", "English", "Asia"],
    [12055, "China Radio International", "CN", "English", "Asia"],
    [15125, "China Radio International", "CN", "English", "Asia"],
    [17570, "China Radio International", "CN", "English", "Asia"],
    [6090, "Voice of Korea (DPRK)", "KP", "Korean", "Asia"],
    [9650, "Voice of Korea (DPRK)", "KP", "Korean", "Asia"],
    [11735, "Voice of Korea (DPRK)", "KP", "Japanese", "Asia"],
    [13760, "Voice of Korea (DPRK)", "KP", "English", "Asia"],
    [15180, "Voice of Korea (DPRK)", "KP", "English", "Asia"],
    [6015, "KBS World Radio", "KR", "Korean", "Asia"],
    [6095, "KBS World Radio", "KR", "Korean", "Asia"],
    [9570, "KBS World Radio", "KR", "English", "Asia"],
    [11810, "KBS World Radio", "KR", "English", "Asia"],
    [15575, "KBS World Radio", "KR", "English", "Asia"],
    [6115, "NHK Radio Japan", "JP", "Japanese", "Asia"],
    [9750, "NHK Radio Japan", "JP", "Japanese", "Asia"],
    [11815, "NHK Radio Japan", "JP", "English", "Asia"],
    [13650, "NHK Radio Japan", "JP", "English", "Asia"],
    [17810, "NHK Radio Japan", "JP", "English", "Asia"],
    [5940, "Radio Taiwan International", "TW", "Chinese", "Asia"],
    [6075, "Radio Taiwan International", "TW", "Chinese", "Asia"],
    [9680, "Radio Taiwan International", "TW", "English", "Asia"],
    [11635, "Radio Taiwan International", "TW", "English", "Asia"],
    [7210, "Radio Thailand", "TH", "Thai", "SE Asia"],
    [9940, "Radio Thailand", "TH", "English", "SE Asia"],
    [5875, "Voice of Vietnam", "VN", "Vietnamese", "SE Asia"],
    [7280, "Voice of Vietnam", "VN", "Vietnamese", "SE Asia"],
    [9840, "Voice of Vietnam", "VN", "English", "SE Asia"],
    [12020, "Voice of Vietnam", "VN", "English", "SE Asia"],
    [5965, "RTM Malaysia", "MY", "Malay", "SE Asia"],
    [9835, "RTM Malaysia", "MY", "English", "SE Asia"],
    [6080, "Radio Singapore", "SG", "English", "SE Asia"],
    [6060, "RRI Indonesia", "ID", "Indonesian", "SE Asia"],
    [9525, "RRI Indonesia", "ID", "Indonesian", "SE Asia"],
    [11785, "RRI Indonesia", "ID", "English", "SE Asia"],
    [5910, "Radio Philippines", "PH", "Filipino", "SE Asia"],
    [9570, "PBS Philippines", "PH", "English", "SE Asia"],
    [5985, "Radio Myanmar", "MM", "Burmese", "SE Asia"],
    [6125, "Radio Cambodia", "KH", "Khmer", "SE Asia"],
    [4660, "Radio Laos", "LA", "Lao", "SE Asia"],
    [5910, "Radio Mongolia", "MN", "Mongolian", "Asia"],

    /* ---- Pacific ---- */
    [4835, "ABC Northern Territory", "AU", "English", "Australia"],
    [2310, "ABC Alice Springs", "AU", "English", "Australia"],
    [2325, "ABC Tennant Creek", "AU", "English", "Australia"],
    [2485, "ABC Katherine", "AU", "English", "Australia"],
    [5995, "Radio Australia", "AU", "English", "Pacific"],
    [9580, "Radio Australia", "AU", "English", "Pacific"],
    [12085, "Radio Australia", "AU", "English", "Pacific"],
    [17665, "Radio Australia", "AU", "English", "Pacific"],
    [5940, "RNZ Pacific", "NZ", "English", "Pacific"],
    [9765, "RNZ Pacific", "NZ", "English", "Pacific"],
    [11690, "RNZ Pacific", "NZ", "English", "Pacific"],
    [15720, "RNZ Pacific", "NZ", "English", "Pacific"],
    [11880, "Radio Fiji", "FJ", "Fijian", "Pacific"],
    [9875, "Radio Vanuatu", "VU", "Bislama", "Pacific"],
    [6210, "Solomon Islands BC", "SB", "Pijin", "Pacific"],
    [5020, "SIBC", "SB", "Pijin", "Pacific"],

    /* ---- South America ---- */
    [6180, "Radio Brazil Central", "BR", "Portuguese", "Brazil"],
    [9645, "Radio Brazil Central", "BR", "Portuguese", "Brazil"],
    [11780, "Radio Brazil Central", "BR", "Portuguese", "Brazil"],
    [15190, "Radio Inconfidência", "BR", "Portuguese", "Brazil"],
    [5980, "Radio Argentina", "AR", "Spanish", "South America"],
    [6060, "Radio Argentina Exterior", "AR", "Spanish", "South America"],
    [15345, "Radio Argentina Exterior", "AR", "Spanish", "South America"],
    [5975, "Radio Chile", "CL", "Spanish", "South America"],
    [6115, "Radio Chile", "CL", "Spanish", "South America"],
    [5890, "Radio Colombia", "CO", "Spanish", "South America"],
    [5910, "Radio Peru", "PE", "Spanish", "South America"],
    [6019, "Radio Venezuela", "VE", "Spanish", "South America"],
    [4985, "Radio Ecuador", "EC", "Spanish", "South America"],
    [6105, "Radio Bolivia", "BO", "Spanish", "South America"],
    [6070, "Radio Paraguay", "PY", "Spanish", "South America"],
    [6050, "Radio Uruguay", "UY", "Spanish", "South America"]
  ];

  /* time-signal and utility oddities worth having on the list */
  var UTIL = [
    [2500, "WWV time signal", "US", "Time", "Fort Collins CO"],
    [5000, "WWV / WWVH", "US", "Time", "Fort Collins CO / Hawaii"],
    [10000, "WWV", "US", "Time", "Fort Collins CO"],
    [15000, "WWV", "US", "Time", "Fort Collins CO"],
    [20000, "WWV", "US", "Time", "Fort Collins CO"],
    [25000, "WWV", "US", "Time", "Fort Collins CO"],
    [2500, "WWVH", "US", "Time", "Kauai HI"],
    [5000, "RWM time signal", "RU", "Time", "Moscow"],
    [9996, "RWM", "RU", "Time", "Moscow"],
    [14996, "RWM", "RU", "Time", "Moscow"],
    [2500, "BPM time signal", "CN", "Time", "Pucheng"],
    [5000, "BPM", "CN", "Time", "Pucheng"],
    [10000, "BPM", "CN", "Time", "Pucheng"],
    [15000, "BPM", "CN", "Time", "Pucheng"],
    [4996, "RID time signal", "RU", "Time", "Irkutsk"],
    [4625, "UVB-76 The Buzzer", "RU", "Utility", "Russian military"],
    [5448, "The Buzzer 2", "RU", "Utility", "Russian military"],
    [3828, "Russian pip network", "RU", "Utility", "Military"],
    [8992, "USAF HFGCS", "US", "Utility", "Global HF comms"],
    [11175, "USAF HFGCS", "US", "Utility", "Global HF comms"],
    [6739, "USAF HFGCS", "US", "Utility", "Global HF comms"],
    [4724, "USAF HFGCS", "US", "Utility", "Andrews AFB"],
    [15016, "USAF HFGCS", "US", "Utility", "Global HF comms"],
    [5717, "Israeli Navy", "IL", "Utility", "Military"],
    [4408, "FAPSI", "RU", "Utility", "Military"],
    [11430, "Radio Buzzer Hawaii", "US", "Utility", "Military"],
    /* classic pirate hangouts - unlicensed, so these are common calling spots
       rather than stations you can count on */
    [6925, "43m pirate hangout", "US", "Various", "unlicensed"],
    [6920, "43m pirate hangout", "US", "Various", "unlicensed"],
    [6930, "43m pirate hangout", "US", "Various", "unlicensed"],
    [6950, "43m pirate hangout", "US", "Various", "unlicensed"],
    [6955, "43m pirate hangout", "US", "Various", "unlicensed"],
    [6975, "43m pirate hangout", "US", "Various", "unlicensed"],
    [6400, "48m pirate hangout", "US", "Various", "unlicensed"],
    [3900, "75m pirate hangout", "US", "Various", "unlicensed"],
    [1710, "AM pirate (medium wave)", "US", "Various", "unlicensed"]
  ];

  var KEY_FAV = "sw_fav";
  var CACHE_KEY = "sw_eibi_v1";
  var EIBI_URL = "http://www.eibispace.de/dx/eibi.txt";
  var WEEK = 7 * 24 * 3600 * 1000;

  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function flag(iso) {
    if (!iso || iso.length !== 2) return "\uD83C\uDF10";
    try {
      return String.fromCodePoint.apply(null,
        iso.toUpperCase().split("").map(function (c) { return 127397 + c.charCodeAt(0); }));
    } catch (e) { return "\uD83C\uDF10"; }
  }
  function favs() {
    try { var a = JSON.parse(localStorage.getItem(KEY_FAV) || "[]"); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function favSave(l) { try { localStorage.setItem(KEY_FAV, JSON.stringify(l.slice(0, 80))); } catch (e) {} }
  /* ---------------------------------------------------- MY OWN STATIONS
     Not every broadcaster is in EiBi (small/regional/religious/utility stations
     and anything that changed frequency after the schedule was published), so
     the listener can add one himself. Stored per device, keyed by frequency, and
     merged into the same list so it sorts, searches and tunes like any other. */
  var KEY_MINE = "wr_sw_custom";
  function mineList() {
    try {
      var a = JSON.parse(localStorage.getItem(KEY_MINE) || "[]");
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function mineSave(l) {
    try { localStorage.setItem(KEY_MINE, JSON.stringify(l.slice(0, 200))); } catch (e) {}
  }
  /* row shape stays [kHz, name, iso2, language, note, category, mineFlag] */
  function mineRows() {
    return mineList().map(function (m) {
      var khz = Number(m.khz) || 0;
      return [khz, String(m.name || "My station"), String(m.iso || ""),
              String(m.lang || ""), String(m.note || ""), "mine", 1];
    }).filter(function (r) { return r[0] > 0; });
  }
  function withMine(list) {
    var out = list.concat(mineRows());
    out.sort(function (a, b) { return (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0); });
    return out;
  }
  function mineAdd(khz, name, note, lang) {
    khz = Number(String(khz).replace(/[^0-9.]/g, ""));
    if (!khz || khz <= 0) { toast("Enter the frequency in kHz (e.g. 6070)"); return false; }
    name = String(name || "").trim();
    if (!name) { toast("Give the station a name"); return false; }
    var l = mineList();
    var i = l.findIndex(function (m) { return Math.abs(Number(m.khz) - khz) < 0.6; });
    var row = { khz: khz, name: name, note: String(note || "").trim(),
                lang: String(lang || "").trim(), iso: "" };
    if (i >= 0) l[i] = row; else l.unshift(row);
    mineSave(l);
    rebuildFromCurrent();
    return true;
  }
  function mineDel(khz) {
    mineSave(mineList().filter(function (m) { return Math.abs(Number(m.khz) - khz) > 0.6; }));
    rebuildFromCurrent();
  }
  /* re-merge whatever list is loaded right now (EiBi, HFCC or built-in) */
  function rebuildFromCurrent() {
    var base = [];
    for (var i = 0; i < rows.length; i++) if (!rows[i][6]) base.push(rows[i]);
    rows = withMine(base);
    chips(); render();
  }
  function isFav(khz, name) { return favs().some(function (f) { return f.f === khz && f.n === name; }); }
  function toggleFav(khz, name) {
    var l = favs(), i = -1;
    for (var k = 0; k < l.length; k++) if (l[k].f === khz && l[k].n === name) { i = k; break; }
    if (i >= 0) l.splice(i, 1); else l.unshift({ f: khz, n: name });
    favSave(l);
    return i < 0;
  }

  /* ------------------------------------------------------------- CATEGORIES
     The owner asked for the non-broadcast traffic too: aero, military,
     government, weather, companies/maritime and pirates. Nothing in the data
     carries that as a field, so it is classified from the station name (and the
     language column, where "-CW"/"-TS" mean a utility, not a programme).
     Ordered rules: a Coastguard weather outlet is military, a VOLMET is aero. */
  function swCat(name, lang) {
    var s = String(name || "").toLowerCase();
    if (/pirat|free radio|unofficial/.test(s)) return "pir";
    if (/volmet|atis|aero|airway|mwara|selcal|hfdl|airport|aviation|airline|air ?force base/.test(s)) return "aero";
    if (/navy|naval|army|military|usaf|hfgcs|mars\b|coast ?guard|defen[cs]e|ministry of def|stanag|sub comms/.test(s)) return "mil";
    if (/wx\b|weather|meteo|metar|fax|typhoon|hurricane|sea ?state|ice ?chart/.test(s)) return "wx";
    if (/ministry|embassy|customs|police|government|presiden|parliament|border|interpol|immigration/.test(s)) return "gov";
    if (/marine|maritime|shipping|harbour|harbor|port control|ship|petro|oil |mining|telecom/.test(s)) return "mar";
    if (String(lang || "").charAt(0) === "-" ||
        /fsk|rtty|\bcw\b|dgps|selcall|sitor|\barq\b|time sig|observatory/.test(s)) return "util";
    return "bcast";
  }
  var CATS = [
    ["all",   "\uD83C\uDF10 All"],
    ["bcast", "\uD83D\uDCFB Broadcast"],
    ["aero",  "\u2708\uFE0F Aero"],
    ["gmil",  "\uD83E\uDE96 Gov/Military"],
    ["wx",    "\u26C8 Weather"],
    ["mar",   "\u2693 Maritime/Co"],
    ["util",  "\uD83D\uDD50 Utility"],
    ["pir",   "\uD83D\uDD75 Pirate"],
    ["mine",  "\u2B50 My stations"]
  ];
  /* "gmil" is the military bucket PLUS the government one. EiBi does not label
     government traffic separately, and what actually exists (Coast Guard,
     Ministry of Defence, HFGCS, sub comms) is all state/military anyway, so
     folding them into one chip is honest AND useful - a "Gov" chip on its own
     showed two entries and looked broken. */
  function catHit(r, key) {
    if (key === "all") return true;
    if (key === "gmil") return r[5] === "mil" || r[5] === "gov";
    return r[5] === key;
  }

  /* row shape: [kHz, name, iso2, language, note/time, category] */
  function builtinRows() {
    return SW.concat(UTIL).map(function (r) {
      return [r[0], r[1], r[2], r[3], r[4], swCat(r[1], r[3])];
    }).sort(function (a, b) { return a[0] - b[0]; });
  }

  /* ------------------------------------------------------------------ EiBi
     Fixed-width columns, verified against the live file:
       0..13 kHz | 14..23 time | 24..29 days | 30..33 ITU | 34..56 station
       57..62 language | 63..71 target | 72.. remarks                        */
  var ITU = {
    CHN:"CN",TWN:"TW",USA:"US",RUS:"RU",G:"GB",CAN:"CA",VTN:"VN",KRE:"KR",KOR:"KP",
    AUS:"AU",J:"JP",POL:"PL",NOR:"NO",ROU:"RO",F:"FR",E:"ES",IND:"IN",IRL:"IE",
    TUR:"TR",SWZ:"CH",SUI:"CH",CUB:"CU",CVA:"VA",ALG:"DZ",PHL:"PH",ISL:"IS",D:"DE",
    NZL:"NZ",HOL:"NL",THA:"TH",CLA:"CL",CHL:"CL",ALS:"US",HWA:"US",GRC:"GR",
    HNG:"HU",IRN:"IR",B:"BR",I:"IT",INS:"ID",DNK:"DK",S:"SE",CNR:"ES",CZE:"CZ",
    GUM:"GU",EQA:"EC",SVK:"SK",MDG:"MG",MYA:"MM",HKG:"HK",PRU:"PE",FIN:"FI",
    AZR:"PT",KGZ:"KG",PTR:"PR",ETH:"ET",AFS:"ZA",TUN:"TN",BEL:"BE",ARG:"AR",
    BOL:"BO",MLA:"MY",BHR:"BH",ISR:"IL",BER:"BM",PNR:"PA",BLR:"BY",UKR:"UA",
    TRD:"TT",MLI:"ML",CLM:"CO",XUU:"US",VUT:"VU",TCD:"TD",CLN:"LK",MEX:"MX",
    UZB:"UZ",FJI:"FJ",OCE:"PF",BUL:"BG",SOM:"SO",SEN:"SN",MRT:"MR",SLM:"SB",
    LBR:"LR",SNG:"SG",KEN:"KE",CTI:"CI",PAK:"PK",KWT:"KW",CYM:"KY",NCG:"NI",
    SEY:"SC",HRV:"HR",SRB:"RS",BIH:"BA",MKD:"MK",ALB:"AL",MCO:"MC",AND:"AD",
    LUX:"LU",MLT:"MT",CYP:"CY",EST:"EE",LVA:"LV",LTU:"LT",GEO:"GE",ARM:"AM",
    AZE:"AZ",KAZ:"KZ",TKM:"TM",TJK:"TJ",MNG:"MN",NPL:"NP",LKA:"LK",BGD:"BD",
    KHM:"KH",LAO:"LA",BRU:"BN",NCL:"NC",TON:"TO",WSM:"WS",SLB:"SB",PLW:"PW",
    MHL:"MH",FSM:"FM",NRU:"NR",KIR:"KI",TUV:"TV",NIU:"NU",NFK:"NF",WLF:"WF",
    GRL:"GL",FRO:"FO",SJM:"SJ",ATA:"AQ",GIB:"GI",ALB:"AL"
  };
  var LANG = { E:"English", F:"French", G:"German", S:"Spanish", P:"Portuguese",
               R:"Russian", A:"Arabic", C:"Chinese", J:"Japanese", K:"Korean",
               I:"Italian", D:"Dutch", V:"Various", T:"Turkish", H:"Hindi",
               U:"Urdu", B:"Bengali", N:"Norwegian", W:"Swedish" };
  function langName(code) {
    var c = String(code || "").trim();
    if (!c) return "";
    if (c.charAt(0) === "-") return c.slice(1).toUpperCase();   /* utility marker */
    if (/^[A-Za-z](,[A-Za-z])*$/.test(c))
      return c.split(",").map(function (x) { return LANG[x.toUpperCase()] || x.toUpperCase(); }).join("/");
    return c;
  }
  function parseEibi(text) {
    if (!text || text.length < 5000) return null;
    var lines = text.split(/\r?\n/), rows = [], season = "", updated = "", valid = "", schedTitle = "";
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (!season && /^BC\s+[AB]\d\d/.test(l)) {
        var tk = l.trim().split(/\s+/);            /* "BC B26 - The comprehensive…" */
        season = tk[1] || "EiBi";
        schedTitle = l.replace(/^BC\s+/, "").trim();
      }
      if (!updated && /Last update:/.test(l)) updated = l.split(":").slice(1).join(":").trim();
      if (!valid && /Valid .* - /.test(l)) valid = l.replace(/^\s+/, "").trim();
      if (!/^\s*[\d.]+ +\d{4}-\d{4}/.test(l)) continue;
      var khz = parseFloat(l.slice(0, 14));
      if (!isFinite(khz) || khz <= 0) continue;
      var name = l.slice(34, 57).replace(/\s+/g, " ").trim();
      if (!name) continue;
      var itu = l.slice(30, 34).trim().toUpperCase();
      var langRaw = l.slice(57, 63).trim();
      var time = l.slice(14, 24).trim();
      var days = l.slice(24, 30).trim();
      var tgt = l.slice(63, 72).trim();
      var rem = l.slice(72).trim();
      var note = [tgt, time, days, rem].filter(Boolean).join(" \u00b7 ");
      rows.push([khz, name, ITU[itu] || "", langName(langRaw), note, swCat(name, langRaw)]);
    }
    if (rows.length < 200) return null;                /* not the real schedule */
    return { rows: rows, season: season || "EiBi", updated: updated, valid: valid, title: schedTitle };
  }
  function loadCache() {
    try {
      var o = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      return (o && o.rows && o.rows.length) ? o : null;
    } catch (e) { return null; }
  }
  function saveCache(o) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(o)); return true; }
    catch (e) { return false; }                        /* quota / file:// WebView */
  }

  /* Network fetch that works on every platform the app runs on:
       Android -> native bridge (hands the body to window.__swFetch)
       PC      -> the companion data server on 127.0.0.1:8771, whose /api/proxy
                  does the fetch server-side (the page itself cannot: CORS, and
                  the APP's own server on 8770 has no proxy route)
       else    -> same-origin proxy, then a plain fetch                     */
  var HOST = "http://127.0.0.1:8771";
  var fetchWaiter = null;
  window.__swFetch = function (text) {
    var cb = fetchWaiter; fetchWaiter = null;
    if (cb) cb(text || "");
  };
  function fetchText(url, cb) {
    var done = false;
    function fin(t) { if (done) return; done = true; cb(t); }
    var enc = encodeURIComponent(url);
    try {
      if (window.Bridge && typeof Bridge.fetchUrlH === "function") {
        fetchWaiter = fin;
        Bridge.fetchUrlH(url, "", "", "__swFetch");
        setTimeout(function () { if (!done) fin(""); }, 45000);
        return;
      }
    } catch (e) {}
    var bases = [HOST + "/api/proxy?u=" + enc, "/api/proxy?u=" + enc];
    (function tryBase(i) {
      if (i >= bases.length) {
        try {
          fetch(url, { cache: "no-store" })
            .then(function (r) { return r.text(); })
            .then(fin).catch(function () { fin(""); });
        } catch (e) { fin(""); }
        return;
      }
      var to = setTimeout(function () { if (!done) tryBase(i + 1); }, 25000);
      try {
        fetch(bases[i], { cache: "no-store" })
          .then(function (r) { return r.ok ? r.text() : ""; })
          .then(function (t) {
            clearTimeout(to);
            if (t && t.length > 5000) fin(t); else tryBase(i + 1);
          })
          .catch(function () { clearTimeout(to); tryBase(i + 1); });
      } catch (e) { clearTimeout(to); tryBase(i + 1); }
    })(0);
    setTimeout(function () { if (!done) fin(""); }, 60000);
  }

  /* ---- HFCC: the global coordination database, converted to JSON ----------
     Source: HFCC (hfcc.org) B26 global schedule - broadcaster, transmitter
     site, power, azimuth, days and target zones. Shipped as hfcc_b26.json and
     merged with the live EiBi list. */
  var HFCC_URL = "hfcc.json";
  var HFCC_KEY = "sw_hfcc_v1";
  var eibiRows = [], hfccRows = [], hfccMeta = null;

  function loadHfcc(cb) {
    if (hfccRows.length) { if (cb) cb(); return; }
    function apply(o) {
      hfccMeta = o || null;
      var src = (o && o.rows) || [], out = [];
      for (var i = 0; i < src.length; i++) {
        var r = src[i];
        if (!r || !r[0]) continue;
        out.push([r[0], r[1], r[2], r[3], r[4], swCat(r[1], r[3])]);
      }
      hfccRows = out;
      if (cb) cb();
    }
    try {
      var c = JSON.parse(localStorage.getItem(HFCC_KEY) || "null");
      if (c && c.rows && c.rows.length) { apply(c); return; }
    } catch (e) {}
    try {
      var ep = "1";
      try { ep = localStorage.getItem("wr_data_epoch") || "1"; } catch (e) {}
      fetch(HFCC_URL + "?v=" + ep, { cache: "force-cache" })
        .then(function (r) { return r.ok ? r.text() : ""; })
        .then(function (t) {
          if (!t) { if (cb) cb(); return; }
          try { var o = JSON.parse(t); apply(o); try { localStorage.setItem(HFCC_KEY, t); } catch (e2) {} }
          catch (e3) { if (cb) cb(); }
        })
        .catch(function () { if (cb) cb(); });
    } catch (e4) { if (cb) cb(); }
  }

  /* merge EiBi + HFCC, dropping the same station+frequency pairs */
  function rebuild() {
    var seen = {}, out = [];
    function push(list) {
      for (var i = 0; i < list.length; i++) {
        var r = list[i];
        var k = r[0] + "|" + String(r[1] || "").toLowerCase().slice(0, 12);
        if (seen[k]) continue;
        seen[k] = 1; out.push(r);
      }
    }
    push(eibiRows); push(hfccRows);
    out.sort(function (a, b) { return (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0); });
    rows = withMine(out);
    chips(); render(); setBanner(bannerText(), false);
  }

  var rows = [];                 /* live rows (EiBi or built-in) */
  var srcName = "";              /* "built-in" or the season string */
  var srcUpdated = "";
  var query = "";
  var onlyFav = false;
  var cat = "all";
  var loading = false;

  function setBanner(msg, busy) {
    var b = document.getElementById("swSched");
    if (b) { b.textContent = msg; b.className = "sw-sched" + (busy ? " busy" : ""); }
  }
  function bannerText() {
    if (!rows.length) return "no schedule loaded";
    var base;
    if (!eibiRows.length) {
      base = "HFCC " + (hfccMeta ? hfccMeta.season : "") + " \u00b7 " + rows.length.toLocaleString() + " entries";
    } else if (srcName === "built-in") {
      base = "built-in list \u00b7 " + eibiRows.length + " entries";
    } else {
      base = "EiBi " + srcName + (srcUpdated ? " \u00b7 updated " + srcUpdated : "");
    }
    if (hfccRows.length) base += "  +  HFCC " + (hfccMeta ? hfccMeta.season : "") + " " +
      hfccRows.length.toLocaleString() + (hfccMeta && hfccMeta.processed ? " \u00b7 data " + hfccMeta.processed : "");
    return base + " \u00b7 " + rows.length.toLocaleString() + " entries";
  }

  function refresh(fromTap) {
    if (loading) return;
    loading = true;
    setBanner("updating from EiBi\u2026", true);
    fetchText(EIBI_URL, function (text) {
      loading = false;
      var p = parseEibi(text);
      if (!p) {
        if (!rows.length) { eibiRows = builtinRows(); rebuild(); }
        setBanner(fromTap ? "could not reach EiBi \u2014 keeping the current list" : bannerText(), false);
        chips(); render();
        return;
      }
      eibiRows = p.rows; srcName = p.season; srcUpdated = p.updated;
      var saved = saveCache({ at: Date.now(), season: p.season, updated: p.updated,
                              valid: p.valid, rows: p.rows });
      rebuild();
      setBanner(bannerText() + (saved ? "" : " \u00b7 (not saved on this device)"), false);
      try {
        if (window.wrLog) window.wrLog("info",
          "EiBi schedule loaded: " + p.season + " / " + p.rows.length + " entries", "sw");
      } catch (e) {}
    });
  }

  function match(r) {
    if (onlyFav && !isFav(r[0], r[1])) return false;
    if (!catHit(r, cat)) return false;
    if (!query) return true;
    var q = query.toLowerCase();
    return (r[1] + " " + r[2] + " " + r[3] + " " + (r[4] || "") + " " + r[0])
      .toLowerCase().indexOf(q) >= 0;
  }

  var PAGE = 150;                       /* rows per page */
  var page = 0;                         /* 0-based */

  function pageWindow(cur, total) {
    /* always show first, last and a couple either side, with gaps between */
    var want = [0, total - 1, cur - 2, cur - 1, cur, cur + 1, cur + 2];
    var set = {};
    want.forEach(function (n) { if (n >= 0 && n < total) set[n] = 1; });
    var keys = Object.keys(set).map(Number).sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      if (i && keys[i] - keys[i - 1] > 1) out.push(null);
      out.push(keys[i]);
    }
    return out;
  }

  function renderPager(total, pages) {
    var el = document.getElementById("swPager");
    if (!el) return;
    if (pages <= 1) { el.classList.add("hide"); el.innerHTML = ""; return; }
    el.classList.remove("hide");
    var h = '<button class="sw-pg" data-p="' + (page - 1) + '"' + (page <= 0 ? " disabled" : "") + ">\u2039</button>";
    pageWindow(page, pages).forEach(function (n) {
      if (n === null) { h += '<span class="sw-pg-gap">\u2026</span>'; return; }
      h += '<button class="sw-pg' + (n === page ? " on" : "") + '" data-p="' + n + '">' + (n + 1) + "</button>";
    });
    h += '<button class="sw-pg" data-p="' + (page + 1) + '"' + (page >= pages - 1 ? " disabled" : "") + ">\u203a</button>";
    h += '<span class="sw-pg-info">page ' + (page + 1) + " of " + pages + "</span>";
    el.innerHTML = h;
    [].slice.call(el.querySelectorAll(".sw-pg")).forEach(function (b) {
      b.onclick = function () {
        var p = parseInt(this.getAttribute("data-p"), 10);
        if (!isFinite(p) || p < 0 || p >= pages) return;
        page = p;
        render();
        var box = document.getElementById("swList");
        if (box) box.scrollTop = 0;
      };
    });
  }

  function render() {
    var box = document.getElementById("swList");
    if (!box) return;
    var list = rows.filter(match);
    var pages = Math.max(1, Math.ceil(list.length / PAGE));
    if (page > pages - 1) page = pages - 1;
    if (page < 0) page = 0;
    var cnt = document.getElementById("swCount");
    if (cnt) cnt.textContent = list.length.toLocaleString() + " / " + rows.length.toLocaleString();
    if (!list.length) {
      box.innerHTML = '<div class="sw-none">nothing matches that search</div>';
      renderPager(0, 1);
      return;
    }
    var from = page * PAGE, to = Math.min(list.length, from + PAGE);
    var html = "";
    for (var i = from; i < to; i++) {
      var r = list[i], on = isFav(r[0], r[1]);
      var khz = r[0] < 1000 ? r[0].toFixed(1) : Math.round(r[0]).toLocaleString();
      html += '<div class="sw-row" data-i="' + i + '">' +
        '<span class="sw-star' + (on ? " on" : "") + '">' + (on ? "\u2605" : "\u2606") + "</span>" +
        '<span class="sw-khz">' + khz + "</span>" +
        '<span class="sw-flag">' + flag(r[2]) + "</span>" +
        '<span class="sw-body"><b>' + esc(r[1]) + "</b>" +
        '<i>' + esc(r[3] || "\u2014") + (r[4] ? " \u00b7 " + esc(r[4]) : "") + "</i></span>" +
        '<span class="sw-tune">' + (r[0] / 1000).toFixed(3) + " MHz \u25B8</span>" +
        (r[6] ? '<span class="sw-del" title="remove my station">\u2715</span>' : "") +
        "</div>";
    }
    box.innerHTML = html;
    var els = box.querySelectorAll(".sw-row");
    for (var j = 0; j < els.length; j++) {
      (function (el2) {
        var r = list[+el2.getAttribute("data-i")];
        el2.querySelector(".sw-star").onclick = function (ev) {
          ev.stopPropagation();
          toggleFav(r[0], r[1]);
          render();
        };
        var del = el2.querySelector(".sw-del");
        if (del) del.onclick = function (ev) {
          ev.stopPropagation();
          if (confirm("Remove \"" + r[1] + "\" from your stations?")) mineDel(r[0]);
        };
        el2.onclick = function () { tune(r); };
      })(els[j]);
    }
    renderPager(list.length, pages);
  }

  function chips() {
    var box = document.getElementById("swCats");
    if (!box) return;
    box.innerHTML = CATS.map(function (c) {
      var n = c[0] === "all" ? rows.length
            : rows.filter(function (r) { return catHit(r, c[0]); }).length;
      return '<button class="sw-chip' + (cat === c[0] ? " on" : "") +
        '" data-c="' + c[0] + '">' + c[1] +
        (n ? " <b>" + n.toLocaleString() + "</b>" : "") + "</button>";
    }).join("");
    var bs = box.querySelectorAll(".sw-chip");
    for (var i = 0; i < bs.length; i++) {
      bs[i].onclick = function () {
        cat = this.getAttribute("data-c");
        page = 0;
        chips(); render();
      };
    }
  }

  /* Tune the receiver you already have open. The SDR page owns the radio, so the
     only correct route is through its own entry point (window.sdrPage.tuneTo) -
     writing a frequency into the page from here would leave the receiver alone. */
  function tune(r) {
    var hz = Math.round(r[0] * 1000);
    try { if (window.setView) window.setView("sdr"); } catch (e) {}
    setTimeout(function () {
      try {
        if (window.sdrPage && window.sdrPage.tuneTo) {
          window.sdrPage.tuneTo(hz, "am");
          return;
        }
      } catch (e) {}
      try { if (window.toast) window.toast("Open the SDR page first, then tune"); } catch (e) {}
    }, 260);
    try {
      if (window.toast) window.toast("\u2192 " + Math.round(r[0]) + " kHz \u00b7 " + r[1]);
    } catch (e) {}
  }

  /* ------------------------------------------------------- add-station form
     Tune the station on the SDR page, open this, and the frequency is already
     filled in from the receiver; the name is looked up against every list we
     have (and the ones we know are just off the air right now) so usually you
     only have to confirm it. */
  function addFormOpen(open) {
    var f = document.getElementById("swAdd");
    if (!f) return;
    f.classList.toggle("on", open !== false);
    if (open === false) { hint(""); return; }
    var k = document.getElementById("swAddKhz");
    if (k) {
      if (!k.value) {
        var hz = 0;
        try { hz = (window.sdrPage && window.sdrPage.currentHz) ? window.sdrPage.currentHz() : 0; } catch (e) {}
        if (hz > 100000) k.value = String(Math.round(hz / 1000));
      }
      k.focus();
    }
    var n = document.getElementById("swAddName");
    if (n) n.value = "";
    var nt = document.getElementById("swAddNote");
    if (nt) nt.value = "";
    lookupHint();
  }
  function hint(msg) {
    var h = document.getElementById("swAddHint");
    if (h) h.textContent = msg || "";
  }
  /* what do we already know about this frequency? */
  function lookupByKhz(khz) {
    if (!khz) return null;
    var best = null, bd = 99;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i][6]) continue;
      var d = Math.abs(rows[i][0] - khz);
      if (d < bd) { bd = d; best = rows[i]; }
    }
    return (!best || bd > 3) ? null : best;
  }
  function lookupHint() {
    var k = document.getElementById("swAddKhz");
    var n = document.getElementById("swAddName");
    if (!k) return;
    var khz = Number(String(k.value || "").replace(/[^0-9.]/g, ""));
    if (!khz) { hint(""); return; }
    var hit = lookupByKhz(khz);
    if (hit) {
      hint("Already listed: " + hit[1] + (hit[2] ? " \u00b7 " + hit[2] : "") +
           (Math.abs(hit[0] - khz) > 0.6 ? " on " + hit[0] + " kHz" : "") +
           " - adding it keeps your own label on this frequency.");
      if (n && !n.value.trim()) n.value = hit[1];
    } else {
      hint("Not in the schedule at " + khz + " kHz - type the station name.");
    }
  }
  function addFormWire() {
    var openBtn = document.getElementById("swAddBtn");
    if (openBtn) openBtn.onclick = function () { addFormOpen(true); };
    var cancel = document.getElementById("swAddCancel");
    if (cancel) cancel.onclick = function () { addFormOpen(false); };
    var khz = document.getElementById("swAddKhz");
    if (khz) khz.oninput = lookupHint;
    var save = document.getElementById("swAddSave");
    if (save) save.onclick = function () {
      var k = document.getElementById("swAddKhz");
      var n = document.getElementById("swAddName");
      var t = document.getElementById("swAddNote");
      if (mineAdd(k ? k.value : "", n ? n.value : "", t ? t.value : "")) {
        addFormOpen(false);
        toast("Station added \u2014 search for it or open \u2B50 My stations");
        cat = "mine"; chips(); render();
      }
    };
  }

  function show() {
    var q = document.getElementById("swQ");
    if (q) query = String(q.value || "");
    if (!eibiRows.length) {
      var c = loadCache();
      if (c) { eibiRows = c.rows; srcName = c.season; srcUpdated = c.updated; }
      else { eibiRows = builtinRows(); srcName = "built-in"; srcUpdated = ""; }
    }
    rows = withMine(eibiRows.slice());
    setBanner(bannerText(), false);
    chips(); render();
    loadHfcc(function () { rebuild(); });
    /* weekly self-refresh: schedules are seasonal and EiBi revises them often */
    var c2 = loadCache();
    var age = c2 && c2.at ? (Date.now() - c2.at) : Infinity;
    if (age > WEEK) setTimeout(function () { refresh(false); }, 500);
    try {
      if (window.wrLog) window.wrLog("info", "Shortwave list: " + rows.length +
        " entries (" + srcName + ")", "sw");
    } catch (e) {}
  }

  window.swShow = show;
  window.swRefresh = function () { refresh(true); };
  window.swTuneIndex = function (n) { if (rows[n]) tune(rows[n]); };

  (function wire() {
    var back = document.getElementById("swBack");
    if (back) back.onclick = function () { try { window.setView("home"); } catch (e) {} };
    var q = document.getElementById("swQ");
    if (q) q.oninput = function () { query = this.value; page = 0; render(); };
    var favBtn = document.getElementById("swFavBtn");
    if (favBtn) favBtn.onclick = function () {
      onlyFav = !onlyFav;
      page = 0;
      favBtn.classList.toggle("on", onlyFav);
      render();
    };
    var up = document.getElementById("swUpd");
    if (up) up.onclick = function () { refresh(true); };
    addFormWire();
  })();
})();
