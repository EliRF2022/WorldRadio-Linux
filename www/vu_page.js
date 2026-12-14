/* ===========================================================================
   VHF / UHF FREQUENCY LIST  (vu_page.js)

   Same idea as the shortwave page, for 30 MHz and up: airports and airband,
   public safety, government, military, marine, commercial, weather, amateur,
   rail and the licence-free channels.

   WHERE THE DATA COMES FROM - and what is NOT here:
     * AIRPORTS / AIRBAND are LIVE: OurAirports' public-domain
       airport-frequencies.csv (30,000+ tower/ground/approach/ATIS/CTAF/UNICOM
       entries, worldwide). Names and countries are joined from a bundled copy of
       the OurAirports airport list (vu_airports.txt), so the update only has to
       download the frequencies. OurAirports data is public domain, so this is
       clean to ship.
     * EVERYTHING ELSE is a curated set of PUBLISHED STANDARDS or nationwide
       channels - ITU marine channels, NOAA/Weatheradio, IARU amateur calling
       frequencies, AAR rail band, PMR446/FRS/GMRS/MURS/CB, the US NIFOG national
       interoperability channels, and the military airband/guard frequencies.
       These are the same numbers every scanner reference quotes and they do not
       change often, so they ship with the app and work offline.
     * NOT INCLUDED, deliberately: a per-agency police/fire/EMS dispatch database.
       Those differ town by town, most are trunked (P25/DMR) and increasingly
       encrypted, and the big databases that do hold them (RadioReference etc.)
       are licensed and forbid redistribution. Claiming otherwise would be
       inventing frequencies, so the page says this plainly instead.

   Tap any row and the SDR receiver you have open tunes to it in the right mode
   (AM for the airband, narrow FM for everything else).
   =========================================================================== */
(function () {
  "use strict";

  var FREQ_URL = "https://davidmegginson.github.io/ourairports-data/airport-frequencies.csv";
  var AP_NAMES = "vu_airports.txt";          /* bundled ident|name|iso2 */
  var CACHE_KEY = "vu_aero_v1";
  var WEEK = 7 * 24 * 3600 * 1000;
  var PAGE = 150;
  var HOST = "http://127.0.0.1:8771";

  /* ------------------------------------------------------- curated services
     [MHz, name, ISO2, description, mode, category] */
  var CURATED = [
    /* ---- PUBLIC SAFETY / GOVERNMENT: US national interoperability (NIFOG) ---- */
    [155.7525, "VCALL10", "US", "NIFOG national calling (VHF)", "nfm", "safety"],
    [151.1375, "VTAC11", "US", "NIFOG tactical", "nfm", "safety"],
    [154.4525, "VTAC12", "US", "NIFOG tactical", "nfm", "safety"],
    [158.7375, "VTAC13", "US", "NIFOG tactical", "nfm", "safety"],
    [159.4725, "VTAC14", "US", "NIFOG tactical", "nfm", "safety"],
    [453.2125, "UCALL40", "US", "NIFOG national calling (UHF)", "nfm", "safety"],
    [453.4625, "UTAC41", "US", "NIFOG tactical (UHF)", "nfm", "safety"],
    [453.7125, "UTAC42", "US", "NIFOG tactical (UHF)", "nfm", "safety"],
    [453.8625, "UTAC43", "US", "NIFOG tactical (UHF)", "nfm", "safety"],
    [851.0125, "8CALL90", "US", "NIFOG 800 MHz calling", "nfm", "safety"],
    [851.5125, "8TAC91", "US", "NIFOG 800 MHz tactical", "nfm", "safety"],
    [852.0125, "8TAC92", "US", "NIFOG 800 MHz tactical", "nfm", "safety"],
    [852.5125, "8TAC93", "US", "NIFOG 800 MHz tactical", "nfm", "safety"],
    [853.0125, "8TAC94", "US", "NIFOG 800 MHz tactical", "nfm", "safety"],
    [155.4750, "NALEM7 / LE common", "US", "national law-enforcement mutual aid", "nfm", "safety"],
    [155.3400, "HEAR", "US", "hospital emergency ambulance radio", "nfm", "safety"],
    [155.2800, "MED 1", "US", "medical mutual aid", "nfm", "safety"],
    [155.2200, "MED 2", "US", "medical mutual aid", "nfm", "safety"],
    [156.8000, "Ch16 distress/calling", "US", "marine distress - also USCG watch", "nfm", "safety"],
    /* band guidance, so the picture is honest about where to look */
    [155.0000, "VHF public-safety band start", "US", "155-174 MHz: police/fire/EMS land mobile", "nfm", "safety"],
    [453.0000, "UHF public-safety band start", "US", "450-470 MHz: police/fire/EMS land mobile", "nfm", "safety"],
    [769.0000, "700 MHz public safety", "US", "769-775 / 799-805 MHz (P25 trunked)", "nfm", "safety"],
    [851.0000, "800 MHz public safety", "US", "851-869 MHz (P25 trunked)", "nfm", "safety"],

    /* 700 MHz nationwide interoperability (NIFOG) - the receive frequencies.
       These are the newer P25 public-safety interop channels; the 799/800 MHz
       values in NIFOG are the repeater INPUTS, so they are not listed here. */
    [769.24375, "7CALL50", "US", "NIFOG 700 MHz calling (P25 NAC $293)", "nfm", "safety"],
    [769.14375, "7TAC51", "US", "NIFOG 700 MHz general public safety", "nfm", "safety"],
    [769.64375, "7TAC52", "US", "NIFOG 700 MHz general public safety", "nfm", "safety"],
    [770.14375, "7TAC53", "US", "NIFOG 700 MHz general public safety", "nfm", "safety"],
    [770.64375, "7TAC54", "US", "NIFOG 700 MHz general public safety", "nfm", "safety"],
    [769.89375, "7FIRE63", "US", "NIFOG 700 MHz fire", "nfm", "safety"],
    [769.99375, "7FIRE64", "US", "NIFOG 700 MHz fire", "nfm", "safety"],
    [769.39375, "7MED65", "US", "NIFOG 700 MHz EMS", "nfm", "safety"],
    [769.49375, "7MED66", "US", "NIFOG 700 MHz EMS", "nfm", "safety"],
    [770.74375, "7DATA69", "US", "NIFOG 700 MHz mobile data", "nfm", "safety"],

    /* ---- MY AREA: Darlington County / Hartsville, SC --------------------
       Conventional channels are still in use alongside the trunked system, and
       the 800 MHz control channels are what a P25 trunk-follower locks onto.
       Talkgroups on that site (Hartsville PD 3481, Hartsville FD 3477,
       Darlington PD 3470, Dar Co SD 3256, Dar Co FD 3085, Dar Co EMS 3073,
       SCHP Darlington 9601) are followed by trunk-tracking software, not by
       parking a plain receiver on a frequency. */
    [853.2750, "Palmetto 800 - Darlington ctrl", "US", "P25 primary control channel (site 1-016)", "nfm", "local"],
    [853.8000, "Palmetto 800 - Darlington ctrl 2", "US", "P25 alternate control channel", "nfm", "local"],
    [851.3250, "Palmetto 800 voice", "US", "Darlington site voice channel", "nfm", "local"],
    [851.6750, "Palmetto 800 voice", "US", "Darlington site voice channel", "nfm", "local"],
    [851.9750, "Palmetto 800 voice", "US", "Darlington site voice channel", "nfm", "local"],
    [852.3750, "Palmetto 800 voice", "US", "Darlington site voice channel", "nfm", "local"],
    [856.4875, "Palmetto 800 voice", "US", "Darlington site voice channel", "nfm", "local"],
    [858.7625, "Palmetto 800 voice", "US", "Darlington site voice channel", "nfm", "local"],
    [154.4450, "Darlington Co FD dispatch", "US", "conventional FM, PL 118.8", "nfm", "local"],
    [154.2500, "Darlington Co FD fireground", "US", "conventional FM, PL 118.8", "nfm", "local"],
    [154.3700, "Darlington Co FD fireground 2", "US", "conventional FM, PL 118.8", "nfm", "local"],
    [154.0850, "Palmetto Rural FD admin", "US", "conventional FM, PL 156.7", "nfm", "local"],
    [460.2000, "Hartsville PD dispatch", "US", "UHF conventional, PL 192.8", "nfm", "local"],
    [152.0075, "Hartsville FD", "US", "conventional FM, PL 118.8", "nfm", "local"],
    [154.1900, "Hartsville FD admin", "US", "conventional FM, PL 118.8", "nfm", "local"],
    [155.2350, "Hartsville Rescue / EMS", "US", "conventional FM, PL 118.8", "nfm", "local"],
    [153.9800, "Hartsville Water Dept", "US", "public works", "nfm", "local"],
    [154.1000, "Hartsville Sanitation", "US", "public works", "nfm", "local"],

    /* ---- MILITARY ---- */
    [243.0000, "UHF Guard", "US", "military emergency / guard (AM)", "am", "mil"],
    [225.0000, "UHF military airband start", "US", "225-400 MHz AM, 25 kHz steps", "am", "mil"],
    [282.8000, "UHF air-to-air common", "US", "widely used air-to-air / refuelling", "am", "mil"],
    [303.0000, "UHF tactical common", "US", "common UHF tactical assignment", "am", "mil"],
    [30.0000, "VHF low-band tactical", "US", "30-88 MHz FM military tactical", "nfm", "mil"],
    [138.0000, "Federal land mobile (VHF)", "US", "138-144 MHz federal agencies", "nfm", "mil"],
    [148.0000, "Federal land mobile 2", "US", "148-150.8 MHz federal agencies", "nfm", "mil"],
    [406.0000, "Federal land mobile (UHF)", "US", "406-420 MHz federal agencies", "nfm", "mil"],

    /* ---- AIRBAND (fixed channels; airport-specific ones come live) ---- */
    [121.5000, "Emergency / Guard", "US", "international aeronautical emergency", "am", "aero"],
    [122.7500, "Air-to-air", "US", "common air-to-air", "am", "aero"],
    [122.8000, "UNICOM common", "US", "common UNICOM / advisory", "am", "aero"],
    [122.9000, "UNICOM / CTAF", "US", "very common CTAF & UNICOM", "am", "aero"],
    [123.0250, "Helicopter common", "US", "helicopter air-to-air", "am", "aero"],
    [123.4500, "Air-to-air chat", "US", "unofficial air-to-air", "am", "aero"],
    [118.0000, "VHF airband start", "US", "118-137 MHz AM, 8.33/25 kHz", "am", "aero"],
    [131.7250, "ACARS (VDL/ACARS)", "US", "aircraft datalink (also 131.550)", "am", "aero"],

    /* ---- MARINE (ITU channels, worldwide) ---- */
    [156.0500, "Ch 06 intership safety", "US", "ITU marine", "nfm", "marine"],
    [156.3000, "Ch 05 intership", "US", "ITU marine", "nfm", "marine"],
    [156.4500, "Ch 09 commercial", "US", "ITU marine - marinas", "nfm", "marine"],
    [156.6500, "Ch 13 bridge-to-bridge", "US", "ITU marine - navigation safety", "nfm", "marine"],
    [156.7000, "Ch 14 port operations", "US", "ITU marine", "nfm", "marine"],
    [156.8000, "Ch 16 distress & calling", "US", "ITU marine - everyone monitors", "nfm", "marine"],
    [156.9000, "Ch 18 commercial", "US", "ITU marine", "nfm", "marine"],
    [157.1000, "Ch 22 USCG broadcast", "US", "US Coast Guard notices", "nfm", "marine"],
    [161.9750, "AIS 1", "US", "ship tracking AIS (87B)", "nfm", "marine"],
    [162.0250, "AIS 2", "US", "ship tracking AIS (88B)", "nfm", "marine"],
    [156.5250, "Ch 70 DSC", "US", "digital selective calling", "nfm", "marine"],

    /* ---- WEATHER (NOAA / Weatheradio - same channels in Canada) ---- */
    [162.4000, "WX1", "US", "NOAA Weather Radio", "nfm", "wx"],
    [162.4250, "WX2", "US", "NOAA Weather Radio", "nfm", "wx"],
    [162.4500, "WX3", "US", "NOAA Weather Radio", "nfm", "wx"],
    [162.4750, "WX4", "US", "NOAA Weather Radio", "nfm", "wx"],
    [162.5000, "WX5", "US", "NOAA Weather Radio", "nfm", "wx"],
    [162.5250, "WX6", "US", "NOAA Weather Radio", "nfm", "wx"],
    [162.5500, "WX7", "US", "NOAA Weather Radio", "nfm", "wx"],

    /* ---- AMATEUR (IARU calling frequencies) ---- */
    [144.2000, "2 m SSB calling", "US", "IARU Region 2", "usb", "ham"],
    [146.5200, "2 m FM calling", "US", "Region 2 national simplex", "nfm", "ham"],
    [145.5000, "2 m FM calling (EU)", "GB", "IARU Region 1", "nfm", "ham"],
    [144.3900, "APRS (N. America)", "US", "packet reporting", "nfm", "ham"],
    [144.8000, "APRS (Europe)", "GB", "packet reporting", "nfm", "ham"],
    [223.5000, "1.25 m FM calling", "US", "US 222 MHz band", "nfm", "ham"],
    [446.0000, "70 cm FM calling", "US", "Region 2 national simplex", "nfm", "ham"],
    [433.5000, "70 cm calling (EU)", "GB", "IARU Region 1", "nfm", "ham"],
    [1296.1000, "23 cm calling", "US", "1296 MHz", "nfm", "ham"],
    [145.8000, "ISS voice downlink", "US", "amateur satellite service", "nfm", "ham"],

    /* ---- RAIL ---- */
    [160.2150, "AAR rail band start", "US", "160.215-161.565 MHz, 15 kHz steps", "nfm", "rail"],
    [161.5650, "AAR rail band end", "US", "top of the US railroad band", "nfm", "rail"],
    [161.1000, "Railroad road channel (common)", "US", "typical train-to-dispatch", "nfm", "rail"],

    /* ---- COMMERCIAL / BUSINESS ---- */
    [151.5050, "US business itinerant", "US", "licence-by-rule itinerant VHF", "nfm", "biz"],
    [151.6250, "US business itinerant", "US", "licence-by-rule itinerant VHF", "nfm", "biz"],
    [151.9550, "US business itinerant", "US", "licence-by-rule itinerant VHF", "nfm", "biz"],
    [154.5700, "MURS / business", "US", "MURS + itinerant business", "nfm", "biz"],
    [154.6000, "MURS / business", "US", "MURS + itinerant business", "nfm", "biz"],
    [158.4000, "US business itinerant (UHF pair)", "US", "itinerant business", "nfm", "biz"],
    [462.5625, "FRS/GMRS ch 1", "US", "licence-free US 462 MHz", "nfm", "biz"],
    [462.6750, "FRS/GMRS ch 6 (emergency)", "US", "informal emergency channel", "nfm", "biz"],
    [467.7125, "FRS ch 14", "US", "licence-free US 467 MHz", "nfm", "biz"],
    [464.5000, "US UHF business itinerant", "US", "licence-by-rule UHF business", "nfm", "biz"],
    [464.5500, "US UHF business itinerant", "US", "licence-by-rule UHF business", "nfm", "biz"],
    [27.1850, "CB ch 19", "US", "27 MHz citizens band - highway channel", "am", "biz"],
    [87.5000, "FM broadcast band start", "US", "87.5-108 MHz (WFM)", "wfm", "biz"],
    [108.0000, "VOR / ILS band start", "US", "108-118 MHz navigation beacons", "am", "aero"],

    /* ---- LICENCE-FREE ---- */
    [446.00625, "PMR446 ch 1", "GB", "licence-free Europe 446 MHz", "nfm", "free"],
    [446.09375, "PMR446 ch 8", "GB", "licence-free Europe 446 MHz", "nfm", "free"],
    [151.8200, "MURS 1", "US", "licence-free US MURS", "nfm", "free"],
    [151.8800, "MURS 2", "US", "licence-free US MURS", "nfm", "free"],
    [151.9400, "MURS 3", "US", "licence-free US MURS", "nfm", "free"],
    [446.1000, "446 DX calling", "GB", "PMR446 long-distance calling", "nfm", "free"],

    /* EMS MED (FCC Part 90.27), FRS/GMRS, MURS, CB + band guides */
    [463.0000, "EMS MED 1", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [463.0250, "EMS MED 2", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [463.0500, "EMS MED 3", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [463.0750, "EMS MED 4", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [463.1000, "EMS MED 5", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [463.1250, "EMS MED 6", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [463.1500, "EMS MED 7", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [463.1750, "EMS MED 8", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [462.9500, "EMS MED 9", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [462.9750, "EMS MED 10", "US", "FCC Part 90.27 ambulance-to-hospital (base)", "nfm", "safety"],
    [462.5625, "FRS/GMRS 1", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.5875, "FRS/GMRS 2", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.6125, "FRS/GMRS 3", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.6375, "FRS/GMRS 4", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.6625, "FRS/GMRS 5", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.6875, "FRS/GMRS 6", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.7125, "FRS/GMRS 7", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [467.5625, "FRS 8", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [467.5875, "FRS 9", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [467.6125, "FRS 10", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [467.6375, "FRS 11", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [467.6625, "FRS 12", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [467.6875, "FRS 13", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [467.7125, "FRS 14", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.5500, "GMRS 15", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.5750, "GMRS 16", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.6000, "GMRS 17", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.6250, "GMRS 18", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.6500, "GMRS 19", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.6750, "GMRS 20", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.7000, "GMRS 21", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [462.7250, "GMRS 22", "US", "license-free walkie-talkies / GMRS", "nfm", "free"],
    [151.8200, "MURS 1", "US", "license-free VHF business/personal", "nfm", "free"],
    [151.8800, "MURS 2", "US", "license-free VHF business/personal", "nfm", "free"],
    [151.9400, "MURS 3", "US", "license-free VHF business/personal", "nfm", "free"],
    [154.5700, "MURS 4", "US", "license-free VHF business/personal", "nfm", "free"],
    [154.6000, "MURS 5", "US", "license-free VHF business/personal", "nfm", "free"],
    [27.1850, "CB channel 19", "US", "citizens band 26.965-27.405 (40 ch)", "am", "free"],
    [27.0650, "CB channel 9 (emergency)", "US", "citizens band 26.965-27.405 (40 ch)", "am", "free"],
    [27.4050, "CB channel 40", "US", "citizens band 26.965-27.405 (40 ch)", "am", "free"],
    [33.4200, "VHF low: legacy fire", "US", "30-50 MHz analog FM, older rural fire/EMS", "nfm", "safety"],
    [37.0200, "VHF low: legacy police", "US", "37-43 MHz, legacy state/rural police", "nfm", "safety"],
    [151.0000, "VHF fireground band", "US", "151-159 MHz simplex fireground/tactical", "nfm", "safety"],
    [470.0000, "UHF-T trunked band", "US", "470-512 MHz trunked public safety (urban metros)", "nfm", "safety"],
    [806.0000, "800 MHz repeater inputs", "US", "806-824 MHz (mobile transmit side)", "nfm", "safety"],

    /* ---- AMATEUR: every band + the digital watering holes ----------------
       Band edges and the published calling / dial frequencies for each band
       (IARU regions noted where they differ), so every amateur band from
       160 m to 3 cm is one tap away in the right sideband. */
    [1.8, "160m band start", "US", "Region 2 1.800-2.000 MHz", "lsb", "ham"],
    [1.81, "160m CW", "US", "Region 1 1.810-2.000", "cw", "ham"],
    [3.5, "80m band start", "US", "Region 1 3.500-3.800 / R2 to 4.000", "lsb", "ham"],
    [3.5, "80m CW", "US", "bottom of 80m", "cw", "ham"],
    [5.3515, "60m channel 1", "US", "5 MHz channels, varies by country", "usb", "ham"],
    [5.3665, "60m channel top", "US", "5 MHz band edge", "usb", "ham"],
    [7.0, "40m band start", "US", "R1/R3 7.000-7.200, R2 to 7.300", "lsb", "ham"],
    [7.0, "40m CW", "US", "bottom of 40m", "cw", "ham"],
    [10.1, "30m WARC band", "US", "10.100-10.150, CW/data only", "cw", "ham"],
    [14.0, "20m CW", "US", "bottom of 20m", "cw", "ham"],
    [14.15, "20m band start (phone)", "US", "14.150-14.350 phone", "usb", "ham"],
    [18.068, "17m WARC band", "US", "18.068-18.168", "usb", "ham"],
    [21.0, "15m CW", "US", "bottom of 15m", "cw", "ham"],
    [21.2, "15m phone", "US", "21.200-21.450", "usb", "ham"],
    [24.89, "12m WARC band", "US", "24.890-24.990", "usb", "ham"],
    [28.0, "10m CW", "US", "bottom of 10m", "cw", "ham"],
    [28.3, "10m phone start", "US", "28.300-29.700", "usb", "ham"],
    [29.6, "10m FM simplex", "US", "worldwide 10 m FM calling", "nfm", "ham"],
    [50.0, "6m band start", "US", "Region 2/3 50-54, R1 50-52", "usb", "ham"],
    [50.11, "6m DX calling", "US", "international 6 m calling", "usb", "ham"],
    [50.125, "6m SSB calling (US)", "US", "US 6 m SSB calling", "usb", "ham"],
    [52.525, "6m FM simplex", "US", "US 6 m FM calling", "nfm", "ham"],
    [70.0, "4m band start", "US", "Region 1 only, 70.0-70.2 in some countries", "usb", "ham"],
    [144.0, "2m band start", "US", "R1 144-146, R2/R3 144-148", "usb", "ham"],
    [144.1, "2m EME / weak signal", "US", "144.100 calling", "usb", "ham"],
    [144.3, "2m SSB calling (EU)", "US", "Region 1 SSB centre", "usb", "ham"],
    [145.5, "2m FM calling (EU)", "US", "Region 1", "nfm", "ham"],
    [146.52, "2m FM calling (US)", "US", "Region 2 national simplex", "nfm", "ham"],
    [147.0, "2m repeater band (US)", "US", "147.0-147.39 repeater outputs", "nfm", "ham"],
    [222.0, "1.25m band start (US)", "US", "222-225 MHz", "usb", "ham"],
    [223.5, "1.25m FM calling (US)", "US", "national simplex", "nfm", "ham"],
    [420.0, "70cm band start (R1)", "US", "Region 1 430-440", "usb", "ham"],
    [430.0, "70cm band start (R1 phone)", "US", "430-440 MHz", "usb", "ham"],
    [432.1, "70cm weak signal", "US", "432.100 calling", "usb", "ham"],
    [433.5, "70cm FM calling (EU)", "US", "Region 1", "nfm", "ham"],
    [440.0, "70cm band start (US)", "US", "Region 2 420-450", "usb", "ham"],
    [446.0, "70cm FM calling (US)", "US", "national simplex", "nfm", "ham"],
    [902.0, "33cm band (US)", "US", "902-928 MHz", "nfm", "ham"],
    [1240.0, "23cm band start", "US", "1240-1300 MHz", "nfm", "ham"],
    [1294.5, "23cm FM calling (US)", "US", "national", "nfm", "ham"],
    [2300.0, "13cm band", "US", "2300-2450 MHz", "nfm", "ham"],
    [3400.0, "9cm band", "US", "3400-3475 MHz", "nfm", "ham"],
    [5760.0, "6cm band", "US", "5650-5925 MHz", "nfm", "ham"],
    [10368.0, "3cm band", "US", "10.0-10.5 GHz", "nfm", "ham"],
    [1.84, "FT8 160m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [3.573, "FT8 80m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [5.357, "FT8 60m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [7.074, "FT8 40m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [10.136, "FT8 30m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [14.074, "FT8 20m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [18.1, "FT8 17m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [21.074, "FT8 15m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [24.915, "FT8 12m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [28.074, "FT8 10m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [50.313, "FT8 6m", "US", "standard FT8 dial frequency", "usb", "ham"],
    [144.174, "FT8 2m", "US", "standard FT8 dial frequency", "nfm", "ham"],
    [432.174, "FT8 70cm", "US", "standard FT8 dial frequency", "nfm", "ham"],
    [3.575, "FT4 80m", "US", "standard FT4 dial frequency", "usb", "ham"],
    [7.0475, "FT4 40m", "US", "standard FT4 dial frequency", "usb", "ham"],
    [10.14, "FT4 30m", "US", "standard FT4 dial frequency", "usb", "ham"],
    [14.08, "FT4 20m", "US", "standard FT4 dial frequency", "usb", "ham"],
    [18.104, "FT4 17m", "US", "standard FT4 dial frequency", "usb", "ham"],
    [21.14, "FT4 15m", "US", "standard FT4 dial frequency", "usb", "ham"],
    [24.919, "FT4 12m", "US", "standard FT4 dial frequency", "usb", "ham"],
    [28.18, "FT4 10m", "US", "standard FT4 dial frequency", "usb", "ham"],
    [50.318, "FT4 6m", "US", "standard FT4 dial frequency", "nfm", "ham"],
    [1.83815, "PSK31 160m", "US", "PSK31 watering hole", "usb", "ham"],
    [3.58, "PSK31 80m", "US", "PSK31 watering hole", "usb", "ham"],
    [7.035, "PSK31 40m", "US", "PSK31 watering hole", "usb", "ham"],
    [10.142, "PSK31 30m", "US", "PSK31 watering hole", "usb", "ham"],
    [14.07, "PSK31 20m", "US", "PSK31 watering hole", "usb", "ham"],
    [18.1, "PSK31 17m", "US", "PSK31 watering hole", "usb", "ham"],
    [21.08, "PSK31 15m", "US", "PSK31 watering hole", "usb", "ham"],
    [24.92, "PSK31 12m", "US", "PSK31 watering hole", "usb", "ham"],
    [28.12, "PSK31 10m", "US", "PSK31 watering hole", "usb", "ham"],
    [3.58, "RTTY 80m", "US", "RTTY watering hole", "usb", "ham"],
    [7.04, "RTTY 40m", "US", "RTTY watering hole", "usb", "ham"],
    [10.14, "RTTY 30m", "US", "RTTY watering hole", "usb", "ham"],
    [14.08, "RTTY 20m", "US", "RTTY watering hole", "usb", "ham"],
    [18.1, "RTTY 17m", "US", "RTTY watering hole", "usb", "ham"],
    [21.08, "RTTY 15m", "US", "RTTY watering hole", "usb", "ham"],
    [24.92, "RTTY 12m", "US", "RTTY watering hole", "usb", "ham"],
    [28.08, "RTTY 10m", "US", "RTTY watering hole", "usb", "ham"],
    [3.845, "SSTV 80m", "US", "SSTV calling frequency", "usb", "ham"],
    [7.171, "SSTV 40m", "US", "SSTV calling frequency", "usb", "ham"],
    [14.23, "SSTV 20m", "US", "SSTV calling frequency", "usb", "ham"],
    [21.34, "SSTV 15m", "US", "SSTV calling frequency", "usb", "ham"],
    [28.68, "SSTV 10m", "US", "SSTV calling frequency", "usb", "ham"],
    [1.8366, "WSPR 160m", "US", "WSPR beacon dial", "usb", "ham"],
    [3.5686, "WSPR 80m", "US", "WSPR beacon dial", "usb", "ham"],
    [7.0386, "WSPR 40m", "US", "WSPR beacon dial", "usb", "ham"],
    [10.1387, "WSPR 30m", "US", "WSPR beacon dial", "usb", "ham"],
    [14.0956, "WSPR 20m", "US", "WSPR beacon dial", "usb", "ham"],
    [18.1046, "WSPR 17m", "US", "WSPR beacon dial", "usb", "ham"],
    [21.0946, "WSPR 15m", "US", "WSPR beacon dial", "usb", "ham"],
    [24.9246, "WSPR 12m", "US", "WSPR beacon dial", "usb", "ham"],
    [28.1246, "WSPR 10m", "US", "WSPR beacon dial", "usb", "ham"],
    [14.23, "SSTV 20m calling", "US", "the classic SSTV frequency", "usb", "ham"],
    [146.0, "Europe: business/PMR VHF", "GB", "146-174 MHz land mobile", "nfm", "safety"],
    [380.0, "Europe: TETRA / emergency", "GB", "380-400 MHz digital public safety", "nfm", "safety"],
    [400.0, "Europe: UHF land mobile", "GB", "400-470 MHz business/public safety", "nfm", "safety"],
    [406.1, "Europe: fire paging", "GB", "406.1-410 MHz shared paging", "nfm", "safety"],
    [148.0, "Italy: VHF public safety", "IT", "148-174 MHz", "nfm", "safety"],
    [403.0, "Australia: UHF land mobile", "AU", "403-520 MHz", "nfm", "safety"],
    [450.0, "Japan: UHF land mobile", "JP", "450-470 MHz", "nfm", "safety"],
    [142.0, "Japan: VHF land mobile", "JP", "142-148 MHz", "nfm", "safety"],
    [380.0, "Worldwide: military UHF land", "US", "380-400 MHz land mobile (NATO)", "nfm", "safety"],
    [138.0, "Worldwide: military VHF land", "US", "138-144 MHz land mobile", "nfm", "safety"],
  ];


  /* ================= MY LIST + RepeaterBook (user-triggered) ==============
     RepeaterBook's robots.txt allows "search, citation and user-triggered
     retrieval" but needs written permission for bulk extraction / offline
     bundling / redistribution. So nothing is scraped or bundled here: the
     button simply opens their own search for your area, and anything you find
     there you can save with + Add into your own list on this device. */
  var MY_KEY = 'wr_vu_mine';

  /* ================= FCC ULS: real licensed public safety =================
     Extracted from the FCC's own ULS bulk database (a_LMpriv = private land
     mobile, radio service "PW" = Public Safety Pool): police, fire, EMS, city
     and county government. Each row is an actual licence held at an actual
     transmitter site, with the licensee's name, county and callsign. */
  /* ================= FCC ULS: licensed public safety, all 50 states ========
     Extracted from the FCC's own ULS bulk database (a_LMpriv, radio service
     "PW" = Public Safety Pool): police, fire, EMS, city, county and state
     government. 208,804 licensed frequencies nationwide, split into
     fcc/<STATE>.json so only the state you pick is loaded. */
  var FCC_STATES = [{"c":"AK","n":"Alaska"},{"c":"AL","n":"Alabama"},{"c":"AR","n":"Arkansas"},{"c":"AS","n":"American Samoa"},{"c":"AZ","n":"Arizona"},{"c":"CA","n":"California"},{"c":"CO","n":"Colorado"},{"c":"CT","n":"Connecticut"},{"c":"DC","n":"District of Columbia"},{"c":"DE","n":"Delaware"},{"c":"FL","n":"Florida"},{"c":"GA","n":"Georgia"},{"c":"GU","n":"Guam"},{"c":"HI","n":"Hawaii"},{"c":"IA","n":"Iowa"},{"c":"ID","n":"Idaho"},{"c":"IL","n":"Illinois"},{"c":"IN","n":"Indiana"},{"c":"KS","n":"Kansas"},{"c":"KY","n":"Kentucky"},{"c":"LA","n":"Louisiana"},{"c":"MA","n":"Massachusetts"},{"c":"MD","n":"Maryland"},{"c":"ME","n":"Maine"},{"c":"MI","n":"Michigan"},{"c":"MN","n":"Minnesota"},{"c":"MO","n":"Missouri"},{"c":"MP","n":"N. Mariana Islands"},{"c":"MS","n":"Mississippi"},{"c":"MT","n":"Montana"},{"c":"NC","n":"North Carolina"},{"c":"ND","n":"North Dakota"},{"c":"NE","n":"Nebraska"},{"c":"NH","n":"New Hampshire"},{"c":"NJ","n":"New Jersey"},{"c":"NM","n":"New Mexico"},{"c":"NV","n":"Nevada"},{"c":"NY","n":"New York"},{"c":"OH","n":"Ohio"},{"c":"OK","n":"Oklahoma"},{"c":"OR","n":"Oregon"},{"c":"PA","n":"Pennsylvania"},{"c":"PR","n":"Puerto Rico"},{"c":"RI","n":"Rhode Island"},{"c":"SC","n":"South Carolina"},{"c":"SD","n":"South Dakota"},{"c":"TN","n":"Tennessee"},{"c":"TX","n":"Texas"},{"c":"UT","n":"Utah"},{"c":"VA","n":"Virginia"},{"c":"VI","n":"US Virgin Islands"},{"c":"VT","n":"Vermont"},{"c":"WA","n":"Washington"},{"c":"WI","n":"Wisconsin"},{"c":"WV","n":"West Virginia"},{"c":"WY","n":"Wyoming"}];
  var FCC_STATE_KEY = "wr_fcc_state";
  var fccRows = [], fccState = "SC", fccLoading = false, fccLoadedFor = "", fccAsof = "";

  function fccPickState() {
    var v = "";
    try { v = localStorage.getItem(FCC_STATE_KEY) || ""; } catch (e) {}
    if (!v) v = "SC";
    for (var i = 0; i < FCC_STATES.length; i++) { if (FCC_STATES[i].c === v) return v; }
    return "SC";
  }

  function loadFccState(st, cb, bust) {
    st = String(st || "SC").toUpperCase();
    fccState = st;
    try { localStorage.setItem(FCC_STATE_KEY, st); } catch (e) {}
    fccLoadedFor = st;
    fccRows = [];
    var done = false;
    function fin(list) {
      if (done) return; done = true;
      fccLoading = false;
      fccRows = list || [];
      if (cb) cb();
    }
    fccLoading = true;
    /* A copy pulled from the PC (phone sync) wins over the bundled file. */
    if (!bust) {
      try {
        var sy = JSON.parse(localStorage.getItem("wr_fcc_sync") || "null");
        if (sy && sy.state === st && sy.data && sy.data.rows) {
          fccAsof = sy.data.asof || sy.at || "";
          var syr = [], syin = sy.data.rows;
          for (var si = 0; si < syin.length; si++) {
            var sr = syin[si];
            if (!sr || !sr[0]) continue;
            syr.push([sr[0], sr[1], sr[2] || st, sr[3] || "", sr[4] || "nfm", "fcc"]);
          }
          if (syr.length) { fin(syr); return; }
        }
      } catch (e0) {}
    }
    try {
      fetch("fcc/" + st + ".json" + (bust ? "?t=" + Date.now() : ""),
            { cache: bust ? "no-store" : "force-cache" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (o) {
          fccAsof = (o && o.asof) || "";
          var src = (o && o.rows) || [], out = [];
          for (var i = 0; i < src.length; i++) {
            var r = src[i];
            if (!r || !r[0]) continue;
            out.push([r[0], r[1], r[2] || st, r[3] || "", r[4] || "nfm", "fcc"]);
          }
          fin(out);
        })
        .catch(function () { fin([]); });
    } catch (e) { fin([]); }
  }



  /* ================= refresh the bundled data (PC only) ===================
     Airports and EiBi are fetched live by this page.  HFCC and the FCC licence
     files are big archives (620 MB for the FCC) that only a real computer can
     pull and parse, so the companion data server on 8771 does that work and
     rewrites www/.  On Android there is no such server - the APK carries the
     files baked in. */
  var SIDE = "http://127.0.0.1:8771";

  function setBanner(msg, busy) {
    var b = el("vuSched");
    if (b) { b.textContent = msg; b.className = "sw-sched" + (busy ? " busy" : ""); }
  }


  /* ================= phone sync: pull finished data from the PC ============
     The phone cannot build this data (620 MB download, 2 GB of records), so the
     PC app rebuilds it with ⤓ and serves the results on port 8772.  On Android
     ⤓ becomes "sync from PC": it fetches the state file + the HFCC schedule and
     keeps them locally until the next sync. */
  var SYNC_DEFAULT = "http://192.168.1.232:8772";

  function isPhone() {
    return /Android|iPhone|iPad/i.test(navigator.userAgent || "");
  }
  function syncBase() {
    var v = "";
    try { v = localStorage.getItem("wr_sync_url") || ""; } catch (e) {}
    return v || SYNC_DEFAULT;
  }
  function fetchT(url, ms) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var ctl = (typeof AbortController !== "undefined") ? new AbortController() : null;
      var t = setTimeout(function () {
        if (done) return;
        done = true;
        if (ctl) { try { ctl.abort(); } catch (e) {} }
        reject(new Error("timeout"));
      }, ms || 15000);
      fetch(url, { cache: "no-store", signal: ctl ? ctl.signal : undefined })
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.text();
        })
        .then(function (t2) {
          if (done) return;
          done = true; clearTimeout(t);
          resolve(t2);
        })
        .catch(function (e) {
          if (done) return;
          done = true; clearTimeout(t);
          reject(e);
        });
    });
  }

  function syncFromPc(retry) {
    var base = syncBase().replace(/\/+$/, "");
    setBanner("looking for the PC data server\u2026", true);
    fetchT(base + "/health", 8000)
      .then(function () { return fetchT(base + "/fcc/" + fccState + ".json", 60000); })
      .then(function (txt) {
        var o = null;
        try { o = JSON.parse(txt); } catch (e) { throw new Error("bad data from PC"); }
        if (!o || !o.rows) throw new Error("PC has no " + fccState + " file");
        try {
          localStorage.setItem("wr_fcc_sync",
            JSON.stringify({ state: fccState, at: Date.now(), data: o }));
        } catch (e) {
          throw new Error("phone storage is full \u2014 sync a smaller state");
        }
        setBanner("got " + fccState + " (" + o.rows.length.toLocaleString() + ") \u00b7 schedules\u2026", true);
        return fetchT(base + "/hfcc.json", 60000).catch(function () { return ""; });
      })
      .then(function (hf) {
        if (hf) {
          try {
            localStorage.setItem("sw_hfcc_v1", hf);
            localStorage.setItem("wr_data_epoch", String(Date.now()));
          } catch (e) {}
        }
        loadFccState(fccState, function () {
          buildList(); chips(); page = 0; render();
          setBanner(bannerText(), false);
          if (window.toast) { try { window.toast("synced " + fccState + " from the PC"); } catch (e) {} }
        }, false);
      })
      .catch(function (e) {
        if (!retry) {
          var a = null;
          try {
            a = window.prompt("Could not reach the PC data server.\n\n" +
              "Start WorldRadio on the PC (same WiFi) and enter its address:",
              syncBase());
          } catch (e2) {}
          if (a && a.trim()) {
            try { localStorage.setItem("wr_sync_url", a.trim()); } catch (e3) {}
            return syncFromPc(true);
          }
          setBanner("sync cancelled \u2014 the phone keeps the data built into the app", false);
          return;
        }
        setBanner("sync failed: " + (e && e.message ? e.message : e), false);
      });
  }

  function pollJob() {
    fetch(SIDE + "/api/data/job", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.running) {
          setBanner("updating " + (j.phase || "data") + " \u00b7 " + (j.pct || 0) + "%", true);
          setTimeout(pollJob, 1500);
          return;
        }
        if (j.ok) {
          var r = (j.result || {});
          var bits = [];
          if (r.hfcc) bits.push("HFCC " + r.hfcc.season + " " + r.hfcc.rows.toLocaleString());
          if (r.fcc) bits.push("FCC " + r.fcc.rows.toLocaleString() + " rows " + r.fcc.states + " states");
          try { localStorage.removeItem("sw_hfcc_v1"); localStorage.setItem("wr_data_epoch", String(Date.now())); } catch (e) {}
          setBanner("updated \u00b7 " + (bits.join(" \u00b7 ") || "done") + " \u2014 reloading\u2026", true);
          loadFccState(fccState, function () {
            buildList(); chips(); render();
            setBanner(bannerText(), false);
            if (window.toast) { try { window.toast("frequency data updated"); } catch (e) {} }
          }, true);
        } else {
          setBanner("update failed: " + (j.error || "unknown error"), false);
        }
      })
      .catch(function () { setBanner("lost the data server \u2014 is WorldRadio still running?", false); });
  }

  function dataUpdate() {
    setBanner("contacting the data server\u2026", true);
    fetch(SIDE + "/api/data/update?what=all", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (o) {
        if (!o.started) { setBanner(o.error || "could not start the update", false); return; }
        pollJob();
      })
      .catch(function () {
        setBanner("data updates run in the PC app only \u2014 the phone version has the data built in", false);
      });
  }

  function buildStateSelect() {
    var sel = el("vuState");
    if (!sel || sel.options.length) return;
    var html = "";
    for (var i = 0; i < FCC_STATES.length; i++) {
      html += '<option value="' + FCC_STATES[i].c + '">' + FCC_STATES[i].n + "</option>";
    }
    sel.innerHTML = html;
    sel.value = fccState;
    sel.onchange = function () {
      var st = this.value;
      var c = el("vuStateCount");
      if (c) c.textContent = "loading\u2026";
      loadFccState(st, function () {
        buildList(); chips(); page = 0; render();
        var c2 = el("vuStateCount");
        if (c2) c2.textContent = fccRows.length.toLocaleString() + " frequencies" +
          (fccAsof ? " \u00b7 FCC file dated " + fccAsof : "");
      });
    };
  }
  function syncStateRow() {
    var row = el("vuStateRow");
    if (!row) return;
    row.classList.toggle("hide", cat !== "fcc");
    if (cat === "fcc") {
      buildStateSelect();
      var sel = el("vuState");
      if (sel) sel.value = fccState;
      var c = el("vuStateCount");
      if (c) c.textContent = fccRows.length ? fccRows.length.toLocaleString() + " frequencies" : "";
    }
  }

  function myList() {
    try { var a = JSON.parse(localStorage.getItem(MY_KEY) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function el(id) { return document.getElementById(id); }
  function mySave(a) { try { localStorage.setItem(MY_KEY, JSON.stringify(a.slice(0, 500))); } catch (e) {} }

  function myRows() {
    return myList().map(function (r) {
      return [Number(r.f) || 0, r.n || 'My frequency', r.c || 'US', r.d || '', r.m || 'nfm', 'mine'];
    }).filter(function (r) { return r[0] > 0; });
  }

  function addMine() {
    var fi = el('vuAddF'), ni = el('vuAddN'), mi = el('vuAddM'), msg = el('vuAddMsg');
    var f = parseFloat((fi && fi.value) || '');
    var n = ((ni && ni.value) || '').trim();
    var m = ((mi && mi.value) || 'nfm');
    if (!(f > 0.1 && f < 6000)) { if (msg) msg.textContent = 'enter MHz like 146.940'; return; }
    var a = myList();
    a.unshift({ f: f, n: n || (f.toFixed(3) + ' MHz'), m: m, d: 'added by you', c: 'US' });
    mySave(a);
    if (fi) fi.value = '';
    if (ni) ni.value = '';
    if (msg) msg.textContent = 'saved';
    var box = el('vuAddBox'); if (box) box.classList.add('hide');
    cat = 'mine';
    buildList(); chips(); page = 0; render();
  }


  /* ================= CSV import (RadioReference / SDR Console) ============
     Lets you load a county's channels you already have. Handles:
       - RadioReference trunked "sites" export  (…,Description,County,…,Frequencies)
         where a cell holds "857.237500c,857.487500,…"  (c = control channel)
       - RadioReference talkgroup export        (Decimal,Hex,Alpha Tag,Mode,…)
         -> listed but not tunable, since a talkgroup needs trunk tracking
       - SDR Console "Custom CSV"               (Frequency,Station,Pwr,…) Hz or kHz
       - plain "frequency,name" two-column lists                          */
  function toMHz(v) {
    if (!(v > 0)) return 0;
    if (v > 100000) return v / 1e6;        /* Hz   */
    if (v > 6000)   return v / 1000;       /* kHz  */
    return v;                              /* MHz  */
  }

  function csvSplit(line) {
    var out = [], cur = "", q = false;
    for (var i = 0; i < line.length; i++) {
      var c = line.charAt(i);
      if (q) {
        if (c === '"' && line.charAt(i + 1) === '"') { cur += '"'; i++; }
        else if (c === '"') q = false;
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { out.push(cur); cur = ""; }
      else cur += c;
    }
    out.push(cur);
    return out;
  }

  function parseCsvText(text) {
    var lines = String(text || "").split(/\r?\n/), head = null, got = [], note = "";
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (!l.trim()) continue;
      var c = csvSplit(l);
      if (!head) {
        var h0 = (c[0] || "").toLowerCase();
        if (h0 !== "frequency" && h0.indexOf("rfss") < 0 && h0.indexOf("decimal") < 0 &&
            !/^-?\d+(\.\d+)?$/.test(h0)) { head = c.map(function (x) { return x.toLowerCase().trim(); }); continue; }
        head = c.map(function (x) { return x.toLowerCase().trim(); });
        /* first line WAS the header unless it looks like data */
        if (/^-?\d+(\.\d+)?$/.test((c[0] || "").trim())) { head = null; i--; continue; }
      }
      var H = function (name) { var k = head.indexOf(name); return k >= 0 ? (c[k] || "").trim() : ""; };

      /* RadioReference trunked sites: a Frequencies cell full of numbers */
      if (head.indexOf("frequencies") >= 0) {
        var desc = H("description") || H("site name") || H("site description") || "Site";
        var county = H("county name") || "";
        var fcol = head.indexOf("frequencies");
        var freqs = c.slice(fcol).join(",").split(/[,; ]+/);
        for (var k = 0; k < freqs.length; k++) {
          var tok = freqs[k].replace(/[^0-9.c]/gi, "");
          if (!tok) continue;
          var f = toMHz(parseFloat(tok));
          if (!(f > 0.1 && f < 6000)) continue;
          var isCtl = /c$/i.test(tok);
          got.push({ f: f, n: desc + (county ? " \u00b7 " + county : "") + (isCtl ? " (control)" : ""), m: "nfm" });
        }
        continue;
      }

      /* RadioReference talkgroups: nothing to tune, but say so */
      if (head.indexOf("decimal") >= 0 && head.indexOf("alpha tag") >= 0) {
        note = "talkgroup list \u2014 these need trunk tracking, not a frequency";
        continue;
      }

      /* SDR Console custom CSV / generic: first column is a frequency */
      var fv = toMHz(parseFloat((c[0] || "").replace(/[^0-9.]/g, "")));
      if (!(fv > 0.1 && fv < 6000)) continue;           /* plausible MHz only */
      var nm = H("station") || H("name") || (c[1] || "").trim() || (fv + " MHz");
      got.push({ f: fv, n: String(nm).slice(0, 60), m: "nfm" });
    }
    return { rows: got, note: note };
  }

  function importCsvText(text) {
    var r = parseCsvText(text);
    var msg = el("vuAddMsg");
    if (!r.rows.length) {
      if (msg) msg.textContent = r.note || "no frequencies found in that file";
      return 0;
    }
    var a = myList();
    for (var i = 0; i < r.rows.length && a.length < 500; i++) {
      a.unshift({ f: r.rows[i].f, n: r.rows[i].n, m: r.rows[i].m, d: "imported", c: "US" });
    }
    mySave(a);
    cat = "mine";
    buildList(); chips(); page = 0; render();
    if (window.toast) { try { window.toast("imported " + r.rows.length + " frequencies"); } catch (e) {} }
    if (msg) msg.textContent = "imported " + r.rows.length;
    return r.rows.length;
  }


  var CATS = [
    ["all",    "\uD83C\uDF10 All"],
    ["local",  "\uD83D\uDCCD My area (SC)"],
    ["mine",   "\u2B50 My list"],
    ["fcc",    "\uD83C\uDFDB FCC public safety"],
    ["safety", "\uD83D\uDE94 Public safety/Gov"],
    ["aero",   "\u2708\uFE0F Airports/Aero"],
    ["mil",    "\uD83E\uDE96 Military"],
    ["marine", "\u2693 Marine"],
    ["biz",    "\uD83C\uDFE2 Commercial/Business"],
    ["wx",     "\uD83C\uDF26 Weather"],
    ["ham",    "\uD83D\uDCFB Amateur"],
    ["rail",   "\uD83D\uDE82 Rail"],
    ["free",   "\uD83D\uDCF1 Licence-free"]
  ];

  /* --------------------------------------------------------------- helpers */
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
  var FAV_KEY = "vu_fav";
  function favs() {
    try { var a = JSON.parse(localStorage.getItem(FAV_KEY) || "[]"); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function favSave(l) { try { localStorage.setItem(FAV_KEY, JSON.stringify(l.slice(0, 80))); } catch (e) {} }
  function isFav(mhz, name) { return favs().some(function (f) { return f.f === mhz && f.n === name; }); }
  function toggleFav(mhz, name) {
    var l = favs(), i = -1;
    for (var k = 0; k < l.length; k++) if (l[k].f === mhz && l[k].n === name) { i = k; break; }
    if (i >= 0) l.splice(i, 1); else l.unshift({ f: mhz, n: name });
    favSave(l);
    return i < 0;
  }

  /* friendly labels for the long tail of OurAirports facility types */
  var TYPE_LBL = {
    TWR: "Tower", GND: "Ground", APP: "Approach", DEP: "Departure", ATIS: "ATIS",
    CTAF: "CTAF", UNIC: "UNICOM", CNTR: "Centre", AFIS: "AFIS", AWOS: "AWOS",
    ASOS: "ASOS", RDO: "Radio", MISC: "Misc", "A/D": "Approach/Departure",
    ARR: "Arrival", CLD: "Clearance", RMP: "Ramp", INFO: "Information",
    "A/G": "Air/Ground", ACS: "ACARS", ATS: "ATS", CTA: "Control area",
    DIR: "Director", FSS: "Flight service", MET: "Meteorology", OPS: "Operations",
    PAR: "Precision approach", RAD: "Radar", TCA: "Terminal control",
    TMA: "Terminal area", VOLMET: "VOLMET", SFA: "Special"
  };
  function typeLabel(t) { return TYPE_LBL[String(t || "").toUpperCase()] || t; }

  /* --------------------------------------------------------- state & data */
  var aero = [];          /* [MHz, ident, type]                    live */
  var curated = CURATED.slice();
  var apNames = {};       /* ident -> {n:name, iso}                bundled */
  var apLoaded = false;
  var list = [];          /* joined rows the UI works on            */
  var cat = "all", query = "", onlyFav = false, page = 0;
  var loading = false, srcName = "", srcUpdated = "";

  function loadAirportNames(cb) {
    if (apLoaded) { cb(); return; }
    var done = false;
    function fin(t) {
      if (done) return; done = true;
      if (t) {
        var ls = t.split("\n");
        for (var i = 0; i < ls.length; i++) {
          var p = ls[i].split("|");
          if (p.length >= 3) apNames[p[0]] = { n: p[1], iso: p[2] };
        }
        apLoaded = true;
      }
      cb();
    }
    try {
      fetch(AP_NAMES, { cache: "force-cache" })
        .then(function (r) { return r.ok ? r.text() : ""; })
        .then(fin).catch(function () { fin(""); });
    } catch (e) { fin(""); }
  }

  function buildList() {
    var out = [];
    for (var i = 0; i < curated.length; i++) out.push(curated[i]);
    for (var j = 0; j < aero.length; j++) {
      var r = aero[j], ap = apNames[r[1]] || {};
      var nm = (ap.n || r[1] || "airport") + " \u00b7 " + typeLabel(r[2]);
      out.push([r[0], nm, ap.iso || "", r[2] + " " + r[1], "am", "aero"]);
    }
    for (var f2 = 0; f2 < fccRows.length; f2++) out.push(fccRows[f2]);
    out.sort(function (a, b) { return a[0] - b[0]; });
    list = out;
    /* your own saved frequencies ride along with everything else */
    try { list = list.concat(myRows()); } catch (e) {}
  }

  /* ---------------------------------------------------------------- fetch */
  var waiter = null;
  window.__vuFetch = function (text) {
    var cb = waiter; waiter = null;
    if (cb) cb(text || "");
  };
  function fetchText(url, cb) {
    var done = false;
    function fin(t) { if (done) return; done = true; cb(t); }
    var enc = encodeURIComponent(url);
    try {
      if (window.Bridge && typeof Bridge.fetchUrlH === "function") {
        waiter = fin;
        Bridge.fetchUrlH(url, "", "", "__vuFetch");
        setTimeout(function () { if (!done) fin(""); }, 60000);
        return;
      }
    } catch (e) {}
    var bases = [HOST + "/api/proxy?u=" + enc, "/api/proxy?u=" + enc];
    (function tryBase(i) {
      if (i >= bases.length) {
        try {
          fetch(url, { cache: "no-store" }).then(function (r) { return r.text(); })
            .then(fin).catch(function () { fin(""); });
        } catch (e) { fin(""); }
        return;
      }
      var to = setTimeout(function () { if (!done) tryBase(i + 1); }, 30000);
      try {
        fetch(bases[i], { cache: "no-store" })
          .then(function (r) { return r.ok ? r.text() : ""; })
          .then(function (t) { clearTimeout(to); if (t && t.length > 5000) fin(t); else tryBase(i + 1); })
          .catch(function () { clearTimeout(to); tryBase(i + 1); });
      } catch (e) { clearTimeout(to); tryBase(i + 1); }
    })(0);
    setTimeout(function () { if (!done) fin(""); }, 90000);
  }

  /* compact cache: "mhz|ident|type" lines - 30k rows fit comfortably */
  function loadCache() {
    try {
      var o = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      return (o && o.rows && o.rows.length > 100) ? o : null;
    } catch (e) { return null; }
  }
  function saveCache(o) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(o)); return true; }
    catch (e) { return false; }
  }

  function parseAeroCsv(text) {
    if (!text || text.length < 5000) return null;
    var lines = text.split(/\r?\n/), out = [], hdr = null;
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (!l) continue;
      if (hdr === null) { hdr = l.toLowerCase(); continue; }   /* skip the header row */
      /* columns: id,airport_ref,airport_ident,type,description,frequency_mhz
         quoted or not - split on commas outside quotes */
      var f = [], cur = "", q = false;
      for (var c = 0; c < l.length; c++) {
        var ch = l.charAt(c);
        if (ch === '"') { q = !q; continue; }
        if (ch === "," && !q) { f.push(cur); cur = ""; continue; }
        cur += ch;
      }
      f.push(cur);
      if (f.length < 6) continue;
      var mhz = parseFloat(f[5]);
      if (!isFinite(mhz) || mhz < 30 || mhz > 6000) continue;    /* VHF/UHF page */
      var ident = (f[2] || "").trim();
      var type = (f[3] || "").trim();
      if (!ident) continue;
      out.push([mhz, ident, type]);
    }
    if (out.length < 500) return null;
    return out;
  }

  function setBanner(msg, busy) {
    var b = document.getElementById("vuSched");
    if (b) { b.textContent = msg; b.className = "sw-sched" + (busy ? " busy" : ""); }
  }
  function bannerText() {
    if (!list.length) return "no data";
    var airportCount = aero.length;
    var base = srcName === "built-in"
      ? "known channels only \u00b7 tap \u21bb for the live worldwide airport list"
      : "airports " + srcName + (srcUpdated ? " \u00b7 " + srcUpdated : "");
    /* say which sources \u21bb actually refreshes: airports are live, FCC is a snapshot */
    if (fccRows.length) base += " \u00b7 FCC " + fccState + " " + fccRows.length.toLocaleString() + " (as filed)";
    return base + " \u00b7 " + list.length.toLocaleString() + " frequencies";
  }

  function refresh(fromTap) {
    if (loading) return;
    loading = true;
    setBanner("updating airport frequencies\u2026", true);
    loadAirportNames(function () {
      fetchText(FREQ_URL, function (text) {
        loading = false;
        var rows = parseAeroCsv(text);
        if (!rows) {
          if (fromTap) setBanner("could not reach OurAirports \u2014 keeping the current list", false);
          else setBanner(bannerText(), false);
          buildList(); chips(); render();
          return;
        }
        aero = rows;
        srcName = rows.length.toLocaleString() + " entries";
        srcUpdated = "updated " + new Date().toISOString().slice(0, 10);
        var saved = saveCache({ at: Date.now(), updated: srcUpdated, rows: rows });
        buildList(); chips(); render();
        setBanner(bannerText() + (saved ? "" : " \u00b7 (not saved on this device)"), false);
        try {
          if (window.wrLog) window.wrLog("info",
            "VHF/UHF: " + rows.length + " airport frequencies loaded", "vu");
        } catch (e) {}
      });
    });
  }

  /* --------------------------------------------------------------- render */
  function match(r) {
    if (onlyFav && !isFav(r[0], r[1])) return false;
    if (cat !== "all" && r[5] !== cat) return false;
    if (!query) return true;
    var q = query.toLowerCase();
    return (r[1] + " " + r[2] + " " + r[3] + " " + r[0]).toLowerCase().indexOf(q) >= 0;
  }
  function pageWindow(cur, total) {
    var want = [0, total - 1, cur - 2, cur - 1, cur, cur + 1, cur + 2], set = {};
    want.forEach(function (n) { if (n >= 0 && n < total) set[n] = 1; });
    var keys = Object.keys(set).map(Number).sort(function (a, b) { return a - b; }), out = [];
    for (var i = 0; i < keys.length; i++) {
      if (i && keys[i] - keys[i - 1] > 1) out.push(null);
      out.push(keys[i]);
    }
    return out;
  }
  function renderPager(pages) {
    var el = document.getElementById("vuPager");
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
        page = p; render();
        var box = document.getElementById("vuList");
        if (box) box.scrollTop = 0;
      };
    });
  }
  function render() {
    var box = document.getElementById("vuList");
    if (!box) return;
    var rows = list.filter(match);
    var pages = Math.max(1, Math.ceil(rows.length / PAGE));
    if (page > pages - 1) page = pages - 1;
    if (page < 0) page = 0;
    var cnt = document.getElementById("vuCount");
    if (cnt) cnt.textContent = rows.length.toLocaleString() + " / " + list.length.toLocaleString();
    if (!rows.length) {
      box.innerHTML = '<div class="sw-none">nothing matches that search</div>';
      renderPager(1);
      return;
    }
    var from = page * PAGE, to = Math.min(rows.length, from + PAGE), html = "";
    for (var i = from; i < to; i++) {
      var r = rows[i], on = isFav(r[0], r[1]);
      html += '<div class="sw-row" data-i="' + i + '">' +
        '<span class="sw-star' + (on ? " on" : "") + '">' + (on ? "\u2605" : "\u2606") + "</span>" +
        '<span class="sw-khz">' + r[0].toFixed(r[0] < 100 ? 4 : 3) + "</span>" +
        '<span class="sw-flag">' + flag(r[2]) + "</span>" +
        '<span class="sw-body"><b>' + esc(r[1]) + "</b>" +
        '<i>' + esc(String(r[5]).toUpperCase()) + (r[3] ? " \u00b7 " + esc(r[3]) : "") + "</i></span>" +
        '<span class="sw-tune">' + (r[4] || "nfm").toUpperCase() + " \u25B8</span>" +
        "</div>";
    }
    box.innerHTML = html;
    var els = box.querySelectorAll(".sw-row");
    for (var j = 0; j < els.length; j++) {
      (function (el2) {
        var r = rows[+el2.getAttribute("data-i")];
        el2.querySelector(".sw-star").onclick = function (ev) {
          ev.stopPropagation(); toggleFav(r[0], r[1]); render();
        };
        el2.onclick = function () { tune(r); };
      })(els[j]);
    }
    renderPager(pages);
  }
  function chips() {
    syncStateRow();
    var box = document.getElementById("vuCats");
    if (!box) return;
    box.innerHTML = CATS.map(function (c) {
      var n = c[0] === "all" ? list.length
            : list.filter(function (r) { return r[5] === c[0]; }).length;
      return '<button class="sw-chip' + (cat === c[0] ? " on" : "") + '" data-c="' + c[0] + '">' +
        c[1] + (n ? " <b>" + n.toLocaleString() + "</b>" : "") + "</button>";
    }).join("");
    [].slice.call(box.querySelectorAll(".sw-chip")).forEach(function (b) {
      b.onclick = function () { cat = this.getAttribute("data-c"); page = 0; chips(); syncStateRow(); render(); };
    });
    var ib = document.getElementById("vuInfoBtn"), vn = document.getElementById("vuNote");
    if (ib && vn && !ib.getAttribute("data-wired")) {
      ib.setAttribute("data-wired", "1");
      ib.onclick = function () {
        var c = vn.classList.toggle("collapsed");
        ib.innerHTML = c ? "&#9432; About this page" : "&#9432; Hide";
      };
    }
  }
  function tune(r) {
    var hz = Math.round(r[0] * 1e6);
    var mode = (r[4] || "nfm").toLowerCase();
    try { if (window.setView) window.setView("sdr"); } catch (e) {}
    setTimeout(function () {
      try {
        if (window.sdrPage && window.sdrPage.tuneTo) { window.sdrPage.tuneTo(hz, mode); return; }
      } catch (e) {}
      try { if (window.toast) window.toast("Open the SDR page first, then tune"); } catch (e) {}
    }, 260);
    try {
      if (window.toast) window.toast("\u2192 " + r[0].toFixed(3) + " MHz \u00b7 " + r[1] + " (" + mode.toUpperCase() + ")");
    } catch (e) {}
  }

  function show() {
    var q = document.getElementById("vuQ");
    if (q) query = String(q.value || "");
    loadFccState(fccPickState(), function () { buildList(); chips(); render(); });
    loadAirportNames(function () {
      if (!aero.length) {
        var c = loadCache();
        if (c) {
          aero = c.rows; srcName = c.rows.length.toLocaleString() + " entries";
          srcUpdated = c.updated || "";
        } else { aero = []; srcName = "built-in"; srcUpdated = ""; }
      }
      buildList(); chips(); render(); setBanner(bannerText(), false);
      var c2 = loadCache();
      var age = c2 && c2.at ? (Date.now() - c2.at) : Infinity;
      if (age > WEEK) setTimeout(function () { refresh(false); }, 500);
      try {
        if (window.wrLog) window.wrLog("info",
          "VHF/UHF: " + list.length + " frequencies (" + srcName + ")", "vu");
      } catch (e) {}
    });
  }

  window.vuShow = show;
  window.vuRefresh = function () { refresh(true); };

  (function wire() {
    var back = document.getElementById("vuBack");
    if (back) back.onclick = function () { try { window.setView("home"); } catch (e) {} };
    var q = document.getElementById("vuQ");
    if (q) q.oninput = function () { query = this.value; page = 0; render(); };
    var up = document.getElementById("vuUpd");
    if (up) up.onclick = function () { refresh(true); };
    var fb = document.getElementById("vuFavBtn");
    if (fb) fb.onclick = function () {
      onlyFav = !onlyFav; page = 0;
      fb.classList.toggle("on", onlyFav);
      render();
    };
    var ab = document.getElementById("vuAddBtn");
    if (ab) ab.onclick = function () {
      var b = document.getElementById("vuAddBox");
      if (b) b.classList.toggle("hide");
      var f = document.getElementById("vuAddF");
      if (f && !b.classList.contains("hide")) { try { f.focus(); } catch (e) {} }
    };
    var sv = document.getElementById("vuAddSave");
    if (sv) sv.onclick = addMine;
    var db = document.getElementById("vuDataBtn");
    if (db) {
      db.onclick = function () { return isPhone() ? syncFromPc(false) : dataUpdate(); };
      if (isPhone()) db.title = "sync the FCC + HFCC data from the PC app on your WiFi";
    }
    var ib = document.getElementById("vuCsvBtn");
    var fi = document.getElementById("vuCsvFile");
    if (ib && fi) {
      ib.onclick = function () { try { fi.click(); } catch (e) {} };
      fi.onchange = function () {
        var f = fi.files && fi.files[0];
        if (!f) return;
        var rd = new FileReader();
        rd.onload = function () { importCsvText(String(rd.result || "")); fi.value = ""; };
        rd.onerror = function () { var m = el("vuAddMsg"); if (m) m.textContent = "could not read that file"; };
        rd.readAsText(f);
      };
    }
    var af = document.getElementById("vuAddF");
    if (af) af.onkeydown = function (e) { if (e.key === "Enter") addMine(); };
  })();
})();
