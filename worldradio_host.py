#!/usr/bin/env python3
"""
World Radio - desktop edition.

Serves the Android app's `assets/www` folder over http://127.0.0.1 and stands in
for the Kotlin bridge the APK uses. Everything here is Python stdlib - no pip
install, no API keys.

Why a server at all? The app's JS cannot fetch the news feeds itself: a browser
refuses cross-origin reads, and WebGL refuses cross-origin textures. Running the
page from http://127.0.0.1 makes it same-origin with these /api/* endpoints, so
the page's desktop bridge shim can pull everything through us.

    python worldradio_pc.py                 # 127.0.0.1:8770, opens a window
    python worldradio_pc.py --port 9000     # different port
    python worldradio_pc.py --browser       # normal browser tab instead
    python worldradio_pc.py --size 1400x900 # bigger window
"""

import argparse
import base64
import json
import os
import html
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import xml.etree.ElementTree as ET
import urllib.parse
import urllib.request
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.etree import ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# A self-contained bundle keeps the web assets in ./www next to this script;
# inside the Android project they live under app/src/main/assets/www; and the
# shipped fallback-python/ folder sits beside the bundle's own www.
_CANDIDATES = [
    os.path.join(HERE, "www"),
    os.path.join(ROOT, "www"),
    os.path.join(ROOT, "app", "src", "main", "assets", "www"),
]
WWW = next((p for p in _CANDIDATES if os.path.isdir(p)), _CANDIDATES[0])

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) WorldRadioPC/1.0"

MIRRORS = [
    "https://de1.api.radio-browser.info",
    "https://de2.api.radio-browser.info",
    "https://at1.api.radio-browser.info",
    "https://nl1.api.radio-browser.info",
    "https://fi1.api.radio-browser.info",
]

# An AM outlet almost always shows its frequency and band in its name.
AM_NAME = re.compile(r"(\b\d{3,4}\s*am\b|\bam\s*\d{3,4}\b|\(am\)|\bam\s*[-–]\s*\d)", re.I)
FM_HINT = re.compile(r"\bfm\b|\d\s*fm\b|\b\d{3}\.\d|\b\d{4}\.\d", re.I)


def is_am(name):
    """True for AM-band outlets. Radio Browser has no band field, so the name
    is the only signal; FM names are excluded first so "Radio Disney 94.3" and
    "LOVE FM" are never mistaken for AM just because they carry the 'am' tag."""
    n = name or ""
    if FM_HINT.search(n):
        return False
    return bool(AM_NAME.search(n))


# Same list the Android build uses. ARRL is a plain RSS feed; fcc.gov returns
# 403 to non-browser clients, so FCC news and the Enforcement Bureau's letters
# come through Google News' source filter instead.
FEEDS = [
    ("Fox News", "https://feeds.foxnews.com/foxnews/latest"),
    ("Fox Business", "https://feeds.foxbusiness.com/foxbusiness/latest.xml"),
    ("Breitbart", "https://www.breitbart.com/feed/"),
    ("The Blaze", "https://theblaze.com/feed/"),
    ("ZeroHedge", "https://feeds.feedburner.com/zerohedge/feed"),
    ("Washington Times", "https://www.washingtontimes.com/rss/headlines/news/"),
    ("OANN", "https://www.oann.com/feed/"),
    ("AP News", "https://feedx.net/rss/ap.xml"),
    ("ARRL", "https://www.arrl.org/news/rss"),
    ("FCC", "https://news.google.com/rss/search?q=source%3Afcc.gov"
            "&hl=en-US&gl=US&ceid=US%3Aen"),
    ("FCC Enforcement", "https://news.google.com/rss/search?q=FCC+enforcement+letter"
                        "&hl=en-US&gl=US&ceid=US%3Aen"),
]

TLE_URL = ("https://celestrak.org/NORAD/elements/gp.php"
           "?GROUP=amateur&GROUP=weather&FORMAT=tle")

CTRL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


# --------------------------------------------------------------------- http

def http_get(url, timeout=20):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "application/rss+xml, application/xml, text/xml, "
                  "application/json, image/*, */*",
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def http_text(url, timeout=20):
    return http_get(url, timeout).decode("utf-8", "replace")


# --------------------------------------------------------------------- feeds

def _local(tag):
    return tag.rsplit("}", 1)[-1].lower()


def _epoch(raw):
    """RFC-822 (RSS) or ISO-8601 (Atom) -> epoch millis, 0 when unparseable."""
    if not raw:
        return 0
    try:
        dt = parsedate_to_datetime(raw)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
    except Exception:
        pass
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0


def parse_feed(xml, source):
    """RSS 2.0 or Atom -> [{s,t,u,d}]. Handles Atom's <link href=...>."""
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        try:
            root = ET.fromstring(CTRL.sub("", xml))
        except Exception:
            return []

    out = []
    for node in root.iter():
        if _local(node.tag) not in ("item", "entry"):
            continue
        title = link = date = None
        for ch in node:
            n = _local(ch.tag)
            if n == "title" and title is None:
                title = (ch.text or "").strip()
            elif n == "link" and link is None:
                link = (ch.get("href") or ch.text or "").strip()
            elif n in ("pubdate", "published", "updated", "date") and date is None:
                date = (ch.text or "").strip()
        if title and link:
            out.append({"s": source, "t": title, "u": link, "d": _epoch(date)})
    return out


def fetch_feed(pair):
    source, url = pair
    try:
        return parse_feed(http_text(url), source)
    except Exception as e:
        log("feed %-16s %s" % (source, e))
        return []


# ===================================================== LOCAL NEWS ======
# Base helpers the desktop build also uses for local news.
# City names that are also ordinary words.  A headline containing one of these
# proves nothing ("The Popsugar Reading Challenge"), so for these the story must
# also name the region or come from the local paper.
_AMBIGUOUS_CITIES = {
    "reading", "mobile", "orange", "commerce", "union", "liberty", "hope", "mission",
    "independence", "university", "normal", "surprise", "superior", "energy", "friendly",
    "hazard", "humble", "wilderness", "sale", "bath", "best", "brave", "climax",
    "defiance", "intercourse", "accident", "atlas", "burns", "carefree", "cash",
    "champion", "chance", "concept", "congress", "converse", "cool", "courage",
    "electric", "elephant", "fertile", "fidelity", "freedom", "french", "gay",
    "genius", "gold", "golf", "gravity", "harmony", "hundred", "industry", "innocence",
    "jersey", "justice", "kindred", "knowledge", "liberty", "loyal", "luxury",
    "manners", "mercy", "money", "monument", "nature", "nobility", "opportunity",
    "paradise", "patience", "peace", "plenty", "pride", "progress", "prosperity",
    "providence", "quality", "reason", "republic", "rescue", "respect", "republic",
    "rock", "royal", "rural", "safety", "science", "service", "shelter", "silver",
    "spirit", "spring", "success", "summit", "talent", "temperance", "thanksgiving",
    "the", "truth", "unity", "valor", "vermont", "victory", "virtue", "walnut",
    "washington", "water", "wheat", "white", "wisdom", "worth", "york",
}



_AMBIGUOUS_CITIES = {
    "reading", "mobile", "orange", "commerce", "union", "liberty", "hope", "mission",
    "independence", "university", "normal", "surprise", "superior", "energy", "friendly",
    "hazard", "humble", "wilderness", "sale", "bath", "best", "brave", "climax",
    "defiance", "intercourse", "accident", "atlas", "burns", "carefree", "cash",
    "champion", "chance", "concept", "congress", "converse", "cool", "courage",
    "electric", "elephant", "fertile", "fidelity", "freedom", "french", "gay",
    "genius", "gold", "golf", "gravity", "harmony", "hundred", "industry", "innocence",
    "jersey", "justice", "kindred", "knowledge", "liberty", "loyal", "luxury",
    "manners", "mercy", "money", "monument", "nature", "nobility", "opportunity",
    "paradise", "patience", "peace", "plenty", "pride", "progress", "prosperity",
    "providence", "quality", "reason", "republic", "rescue", "respect", "republic",
    "rock", "royal", "rural", "safety", "science", "service", "shelter", "silver",
    "spirit", "spring", "success", "summit", "talent", "temperance", "thanksgiving",
    "the", "truth", "unity", "valor", "vermont", "victory", "virtue", "walnut",
    "washington", "water", "wheat", "white", "wisdom", "worth", "york",
}



def _tagtext(xml, tag):
    m = re.search(r"<%s[^>]*>(.*?)</%s>" % (re.escape(tag), re.escape(tag)), xml, re.S)
    if not m:
        return ""
    t = m.group(1).strip()
    t = re.sub(r"^<!\[CDATA\[(.*)\]\]>$", r"\1", t, flags=re.S)
    return html.unescape(t).strip()

def _real_link(bing_link):
    """Bing wraps the article in apiclick.aspx?...&url=<encoded>. Dig the real URL out."""
    m = re.search(r"[?&]url=([^&]+)", bing_link or "")
    if m:
        real = urllib.parse.unquote(html.unescape(m.group(1)))
        if real.startswith("http"):
            return real
    return html.unescape(bing_link or "")

def _host_of(url):
    try:
        return (urllib.parse.urlparse(url).hostname or "").replace("www.", "")
    except Exception:
        return ""


# Local newspapers that are worth pulling for a given area. Their own RSS feeds
# are blocked or rate-limited (readingeagle.com/feed/ = 403, wfmz.com/rss = 429),
# but Bing's `site:` search returns their stories with the paper as the source -
# so following "Reading PA" or "Allentown" shows the local paper's reporting.

def _enrich_images(rows, cap=34):
    """Fill in missing thumbnails from each article's og:image, concurrently and
    capped so a refresh stays quick. Already-imaged rows are left alone."""
    need = [r for r in rows if not r.get("i")][:cap]
    if not need:
        return rows
    with ThreadPoolExecutor(max_workers=12) as ex:
        for row, img in zip(need, ex.map(lambda r: _og_image(r["u"], 6), need)):
            if img:
                row["i"] = img
    return rows

def _og_image(url, timeout=8):
    with _og_lock:
        hit = _og_cache.get(url)
    if hit is not None:
        return hit or None
    img = ""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (WorldRadio)"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            head = r.read(200000).decode("utf-8", "replace")
        m = OG_RE.search(head)
        if m:
            c = OG_CONTENT.search(m.group(0))
            if c and c.group(1).startswith("http"):
                img = c.group(1)
        if not img:                        # some sites only carry twitter:image
            m = re.search(r'<meta[^>]+(?:property|name)=["\']twitter:image["\'][^>]*>', head, re.I)
            if m:
                c = OG_CONTENT.search(m.group(0))
                if c and c.group(1).startswith("http"):
                    img = c.group(1)
    except Exception:
        img = ""
    with _og_lock:
        if len(_og_cache) > 4000:
            _og_cache.clear()
        _og_cache[url] = img
    return img or None

OG_RE = re.compile(r'<meta[^>]+(?:property|name)=["\']og:image["\'][^>]*>', re.I)
OG_CONTENT = re.compile(r'content=["\']([^"\']+)["\']', re.I)
_og_cache = {}
_og_lock = threading.Lock()

LOCAL_OUTLETS = [
    ("readingeagle.com", ("reading", "berks county", "west reading", "shillington", "wyomissing")),
    ("wfmz.com", ("allentown", "lehigh valley", "bethlehem", "easton", "lehigh county", "northampton county")),
]

_US_STATES = {
    "alabama": "al", "alaska": "ak", "arizona": "az", "arkansas": "ar", "california": "ca",
    "colorado": "co", "connecticut": "ct", "delaware": "de", "florida": "fl", "georgia": "ga",
    "hawaii": "hi", "idaho": "id", "illinois": "il", "indiana": "in", "iowa": "ia",
    "kansas": "ks", "kentucky": "ky", "louisiana": "la", "maine": "me", "maryland": "md",
    "massachusetts": "ma", "michigan": "mi", "minnesota": "mn", "mississippi": "ms",
    "missouri": "mo", "montana": "mt", "nebraska": "ne", "nevada": "nv",
    "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny",
    "north carolina": "nc", "north dakota": "nd", "ohio": "oh", "oklahoma": "ok",
    "oregon": "or", "pennsylvania": "pa", "rhode island": "ri", "south carolina": "sc",
    "south dakota": "sd", "tennessee": "tn", "texas": "tx", "utah": "ut", "vermont": "vt",
    "virginia": "va", "washington": "wa", "west virginia": "wv", "wisconsin": "wi",
    "wyoming": "wy", "district of columbia": "dc",
}

_ABBREV_TO_STATE = {v: k for k, v in _US_STATES.items()}
_COUNTRIES = [
    "united states", "united kingdom", "south korea", "north korea", "new zealand",
    "south africa", "saudi arabia", "czech republic", "dominican republic",
    "china", "japan", "india", "indonesia", "pakistan", "bangladesh", "vietnam",
    "thailand", "malaysia", "singapore", "philippines", "taiwan", "hong kong",
    "macau", "mongolia", "nepal", "sri lanka", "myanmar", "cambodia", "laos",
    "brazil", "argentina", "chile", "peru", "colombia", "ecuador", "bolivia",
    "mexico", "canada", "cuba", "jamaica", "haiti", "guatemala", "honduras",
    "nicaragua", "costa rica", "panama", "venezuela", "uruguay", "paraguay",
    "france", "germany", "italy", "spain", "portugal", "netherlands", "belgium",
    "switzerland", "austria", "poland", "russia", "ukraine", "sweden", "norway",
    "denmark", "finland", "iceland", "ireland", "greece", "turkey", "israel",
    "egypt", "morocco", "nigeria", "kenya", "ethiopia", "ghana", "tanzania",
    "australia", "fiji", "papua new guinea", "uae", "qatar", "kuwait", "iran",
    "iraq", "afghanistan", "kazakhstan", "uzbekistan", "romania", "bulgaria",
    "hungary", "croatia", "serbia", "slovakia", "slovenia", "estonia", "latvia",
    "lithuania", "belarus", "georgia", "armenia", "azerbaijan",
]

_REGION_WORDS = ["Province", "Prefecture", "Autonomous Region", "Region",
                 "Oblast", "Governorate", "Emirate", "State", "County", "District"]

def _place_parts(place):
    """'Reading, Pennsylvania, United States' -> ('Reading', 'Pennsylvania').

    A bare city name is hopeless for news ("Reading" the verb, Hartsville in
    three states), so keep whatever region the caller gave us and use it both
    in the query and as a relevance test on the results.
    """
    raw = re.sub(r"\s+", " ", html.unescape(place or "")).strip()
    raw = re.sub(r"\b(united states|usa|u\.s\.a\.?)\b", "", raw, flags=re.I).strip(" ,")
    parts = [x.strip() for x in raw.split(",") if x.strip()]
    if len(parts) >= 2:
        return parts[0], parts[1]

    # A place can arrive without commas - the page turns
    # "Shenzhen, Guangdong Province, China" into "Shenzhen Guangdong Province China".
    # Treating that whole string as the city made the query a quoted phrase nobody
    # writes, so every Chinese place returned zero stories. Split a trailing
    # country off, then look for "<region> Province/State/..." at the end.
    for c in _COUNTRIES:
        if raw.lower().endswith(" " + c):
            raw = raw[: len(raw) - len(c) - 1].strip()
            break
    for kw in _REGION_WORDS:
        m = re.search(r"\s+" + kw + r"$", raw, re.I)
        if not m:
            continue
        head = raw[: m.start()].strip()
        w = head.split()
        if not w:
            continue
        take = 2 if len(w) >= 3 else 1
        city = " ".join(w[: len(w) - take])
        region = " ".join(w[len(w) - take:]) + " " + kw
        if city:
            return city, region

    words = raw.split()
    if len(words) >= 2:
        tail = " ".join(words[-2:]).lower() if len(words) >= 3 else words[-1].lower()
        if tail in _US_STATES:
            return " ".join(words[:len(words) - len(tail.split())]), _US_STATES[tail].title()
        last = words[-1].lower()
        if last in _ABBREV_TO_STATE:
            return " ".join(words[:-1]), _ABBREV_TO_STATE[last].title()
    return raw, ""


def _mentions(hay, needle):
    if not needle:
        return False
    return re.search(r"\b" + re.escape(needle.lower()) + r"\b", hay) is not None


def _outlets_for(city, region):
    low = (city + " " + region).lower()
    hits = []
    for domain, keys in LOCAL_OUTLETS:
        if any(k in low for k in keys):
            hits.append(domain)
    return hits


def _keep_local(row, city, region, outlets):
    """Only stories that are actually about this place.

    Without this, a local paper's feed drags in Kyiv and the UN, and a city name
    that is also a common word ("Reading") matches the activity as well.
    """
    title = (row.get("t") or "")
    hay = (title + " " + (row.get("x") or "")).lower()
    if not _mentions(hay, city):
        return False
    if region and _mentions(hay, region):
        return True
    host = (_host_of(row.get("u") or "") or "").lower()
    if any(host.endswith(d) for d in outlets):
        return True                      # the local paper, mentioning the town
    # a headline that names the town is about the town - unless the name is an
    # ordinary English word, where only the region or the local paper counts
    if city.lower() in _AMBIGUOUS_CITIES:
        return False
    return _mentions(title.lower(), city)


# ===================================================== LOCAL NEWS (v2) ======
# Rules this block enforces, in order:
#   1. the place decides the COUNTRY - a Chinese city may only show Chinese
#      outlets, an Indian city only Indian ones, and so on.
#   2. the outlets for that place are FOUND, not assumed: the city's Wikipedia
#      article links, a curated list of each country's English-language papers,
#      and search results whose domain sits in that country.
#   3. US/global desks (CBS News, AP, Reuters, CNN, BBC...) are never "local"
#      anywhere and are rejected outright.
#   4. stories must be FRESH - a month old, stretched to three if that is all
#      there is, so a feed cannot fill up with years-old items.
#   5. the town must actually be named in the story.

# Aggregators and re-publishers: never a local paper, whatever the place.
_AGGREGATORS = {
    "yahoo.com", "msn.com", "aol.com", "google.com", "news.google.com", "flipboard.com",
    "smartnews.com", "newsbreak.com", "biztoc.com", "inkl.com", "ground.news",
    "reddit.com", "facebook.com", "twitter.com", "x.com", "linkedin.com",
    "youtube.com", "instagram.com", "tiktok.com", "apple.com", "bing.com",
    "feedspot.com", "feedly.com", "newsnow.co.uk", "topix.com", "patch.com",
    "note.com", "medium.com", "substack.com", "quora.com", "pinterest.com",
    "wordpress.com", "tumblr.com", "threads.net", "whatsapp.com",
}

def _place_parts(place):
    """'Reading, Pennsylvania, United States' -> ('Reading', 'Pennsylvania').

    A bare city name is hopeless for news ("Reading" the verb, Hartsville in
    three states), so keep whatever region the caller gave us and use it both
    in the query and as a relevance test on the results.
    """
    raw = re.sub(r"\s+", " ", html.unescape(place or "")).strip()
    raw = re.sub(r"\b(united states|usa|u\.s\.a\.?)\b", "", raw, flags=re.I).strip(" ,")
    parts = [x.strip() for x in raw.split(",") if x.strip()]
    if len(parts) >= 2:
        return parts[0], parts[1]

    # A place can arrive without commas - the page turns
    # "Shenzhen, Guangdong Province, China" into "Shenzhen Guangdong Province China".
    # Treating that whole string as the city made the query a quoted phrase nobody
    # writes, so every Chinese place returned zero stories. Split a trailing
    # country off, then look for "<region> Province/State/..." at the end.
    for c in _COUNTRIES:
        if raw.lower().endswith(" " + c):
            raw = raw[: len(raw) - len(c) - 1].strip()
            break
    for kw in _REGION_WORDS:
        m = re.search(r"\s+" + kw + r"$", raw, re.I)
        if not m:
            continue
        head = raw[: m.start()].strip()
        w = head.split()
        if not w:
            continue
        take = 2 if len(w) >= 3 else 1
        city = " ".join(w[: len(w) - take])
        region = " ".join(w[len(w) - take:]) + " " + kw
        if city:
            return city, region

    words = raw.split()
    if len(words) >= 2:
        tail = " ".join(words[-2:]).lower() if len(words) >= 3 else words[-1].lower()
        if tail in _US_STATES:
            return " ".join(words[:len(words) - len(tail.split())]), _US_STATES[tail].title()
        last = words[-1].lower()
        if last in _ABBREV_TO_STATE:
            return " ".join(words[:-1]), _ABBREV_TO_STATE[last].title()
    return raw, ""

def _mentions(hay, needle):
    if not needle:
        return False
    return re.search(r"\b" + re.escape(needle.lower()) + r"\b", hay) is not None

def _outlets_for(city, region):
    low = (city + " " + region).lower()
    hits = []
    for domain, keys in LOCAL_OUTLETS:
        if any(k in low for k in keys):
            hits.append(domain)
    return hits

def _keep_local(row, city, region, outlets):
    """Only stories that are actually about this place.

    Without this, a local paper's feed drags in Kyiv and the UN, and a city name
    that is also a common word ("Reading") matches the activity as well.
    """
    title = (row.get("t") or "")
    hay = (title + " " + (row.get("x") or "")).lower()
    if not _mentions(hay, city):
        return False
    if region and _mentions(hay, region):
        return True
    host = (_host_of(row.get("u") or "") or "").lower()
    if any(host.endswith(d) for d in outlets):
        return True                      # the local paper, mentioning the town
    # a headline that names the town is about the town - unless the name is an
    # ordinary English word, where only the region or the local paper counts
    if city.lower() in _AMBIGUOUS_CITIES:
        return False
    return _mentions(title.lower(), city)


# ===================================================== LOCAL NEWS (v2) ======
# Rules this block enforces, in order:
#   1. the place decides the COUNTRY - a Chinese city may only show Chinese
#      outlets, an Indian city only Indian ones, and so on.
#   2. the outlets for that place are FOUND, not assumed: the city's Wikipedia
#      article links, a curated list of each country's English-language papers,
#      and search results whose domain sits in that country.
#   3. US/global desks (CBS News, AP, Reuters, CNN, BBC...) are never "local"
#      anywhere and are rejected outright.
#   4. stories must be FRESH - a month old, stretched to three if that is all
#      there is, so a feed cannot fill up with years-old items.
#   5. the town must actually be named in the story.

# Aggregators and re-publishers: never a local paper, whatever the place.

def _bing_items(q, timeout=20):
    """One Bing News RSS search -> [{s,t,u,d,x}] with the real publisher URL."""
    out = []
    try:
        xml = http_text("https://www.bing.com/news/search?q=" + urllib.parse.quote(q) +
                        "&format=RSS", timeout)
    except Exception:
        return out
    for it in re.findall(r"<item>(.*?)</item>", xml, re.S):
        title = _tagtext(it, "title")
        link = _real_link(_tagtext(it, "link"))
        if not title or not link.startswith("http"):
            continue
        row = {"s": _tagtext(it, "News:Source") or _host_of(link) or "Local",
               "t": title, "u": link, "d": _epoch(_tagtext(it, "pubDate"))}
        desc = _tagtext(it, "description")
        if desc:
            row["x"] = desc[:240]
        out.append(row)
    return out

# Shares the desktop implementation: the place decides the country, the
# country's own papers are discovered and queried, global desks and
# aggregators are refused, and stories must be recent.

_local_cache = {}
_local_lock = threading.Lock()



# ===================================================== LOCAL NEWS (v2) ======
# Rules this block enforces, in order:
#   1. the place decides the COUNTRY - a Chinese city may only show Chinese
#      outlets, an Indian city only Indian ones, and so on.
#   2. the outlets for that place are FOUND, not assumed: the city's Wikipedia
#      article links, a curated list of each country's English-language papers,
#      and search results whose domain sits in that country.
#   3. US/global desks (CBS News, AP, Reuters, CNN, BBC...) are never "local"
#      anywhere and are rejected outright.
#   4. stories must be FRESH - a month old, stretched to three if that is all
#      there is, so a feed cannot fill up with years-old items.
#   5. the town must actually be named in the story.

# Aggregators and re-publishers: never a local paper, whatever the place.
_AGGREGATORS = {
    "yahoo.com", "msn.com", "aol.com", "google.com", "news.google.com", "flipboard.com",
    "smartnews.com", "newsbreak.com", "biztoc.com", "inkl.com", "ground.news",
    "reddit.com", "facebook.com", "twitter.com", "x.com", "linkedin.com",
    "youtube.com", "instagram.com", "tiktok.com", "apple.com", "bing.com",
    "feedspot.com", "feedly.com", "newsnow.co.uk", "topix.com", "patch.com",
    "note.com", "medium.com", "substack.com", "quora.com", "pinterest.com",
    "wordpress.com", "tumblr.com", "threads.net", "whatsapp.com",
}

# National desks / wire services / non-news sites. Their stories are about the
# world in general - never "the local paper" of any town.
_GLOBAL_DESK = {
    "cbsnews.com", "apnews.com", "reuters.com", "cnn.com", "foxnews.com",
    "nbcnews.com", "abcnews.go.com", "usatoday.com", "nytimes.com",
    "washingtonpost.com", "npr.org", "bloomberg.com", "wsj.com", "ft.com",
    "theguardian.com", "bbc.com", "bbc.co.uk", "aljazeera.com", "nbc.com",
    "abc.com", "cbs.com", "fox.com", "newsweek.com", "time.com",
    "thehill.com", "politico.com", "axios.com", "huffpost.com", "vox.com",
    "businessinsider.com", "forbes.com", "cnbc.com", "marketwatch.com",
    "travelpulse.com", "travelandleisure.com", "lonelyplanet.com",
    "tripadvisor.com", "timeout.com", "cntraveler.com", "skift.com",
    "britannica.com", "wikipedia.org", "imdb.com", "espn.com", "si.com",
    "weather.com", "accuweather.com", "trip.com", "booking.com",
    "realtor.com", "zillow.com", "trulia.com", "redfin.com", "homes.com",
    "apartments.com", "indeed.com", "glassdoor.com", "dvidshub.net",
    "prnewswire.com", "businesswire.com", "globenewswire.com", "einpresswire.com",
    "usnews.com", "newsbreak.com", "phys.org", "sciencedaily.com",
}

# Each country: its internet suffix(es) and the papers that cover it in English.
# A domain that is neither in this country's list nor on its suffix is not local.
_COUNTRY_INFO = {
    "china": {"tlds": ["cn"], "sites": [
        "scmp.com", "chinadaily.com.cn", "globaltimes.cn", "xinhuanet.com", "news.cn",
        "people.com.cn", "cgtn.com", "sixthtone.com", "thepaper.cn", "china.org.cn",
        "eccpit.org", "gd.gov.cn", "sz.gov.cn", "chinadailyhk.com", "yicai.com",
        "caixin.com", "bjreview.com", "shine.cn", "en.people.cn"]},
    "hong kong": {"tlds": ["hk"], "sites": [
        "scmp.com", "hkfp.com", "thestandard.com.hk", "chinadailyhk.com", "rthk.hk",
        "news.gov.hk", "hk01.com", "mingpao.com"]},
    "taiwan": {"tlds": ["tw"], "sites": [
        "taipeitimes.com", "focustaiwan.tw", "taiwannews.com.tw", "cna.com.tw"]},
    "india": {"tlds": ["in"], "sites": [
        "timesofindia.indiatimes.com", "hindustantimes.com", "ndtv.com",
        "indianexpress.com", "thehindu.com", "deccanherald.com", "telegraphindia.com",
        "livemint.com", "mid-day.com", "theweek.in", "firstpost.com",
        "business-standard.com", "tribuneindia.com", "newindianexpress.com",
        "dtnext.in", "scroll.in", "thewire.in", "nationalheraldindia.com"]},
    "japan": {"tlds": ["jp"], "sites": [
        "japantimes.co.jp", "mainichi.jp", "asahi.com", "yomiuri.co.jp",
        "nikkei.com", "japantoday.com", "nhk.or.jp", "kyodonews.net"]},
    "south korea": {"tlds": ["kr"], "sites": [
        "koreatimes.co.kr", "koreaherald.com", "koreajoongangdaily.joins.com",
        "yna.co.kr", "chosun.com", "donga.com", "hani.co.kr", "seoul.co.kr"]},
    "philippines": {"tlds": ["ph"], "sites": [
        "inquirer.net", "philstar.com", "rappler.com", "gmanetwork.com",
        "abs-cbn.com", "mb.com.ph", "manilatimes.net", "sunstar.com.ph",
        "bworldonline.com", "pna.gov.ph", "tempo.com.ph", "journal.com.ph"]},
    "indonesia": {"tlds": ["id"], "sites": [
        "jakartapost.com", "antaranews.com", "thejakartapost.com", "tempo.co",
        "detik.com", "kompas.com", "bisnis.com", "medcom.id"]},
    "thailand": {"tlds": ["th"], "sites": [
        "bangkokpost.com", "nationthailand.com", "thethaiger.com", "thainews.prd.go.th",
        "pattayamail.com", "khaosodenglish.com"]},
    "vietnam": {"tlds": ["vn"], "sites": [
        "vietnamnews.vn", "vnexpress.net", "tuoitrenews.vn", "thanhniennews.com",
        "vietnamnet.vn", "nhandan.vn", "saigoneer.com"]},
    "malaysia": {"tlds": ["my"], "sites": [
        "thestar.com.my", "malaymail.com", "nst.com.my", "themalaysianinsight.com",
        "freemalaysiatoday.com", "bernama.com", "malaysiakini.com"]},
    "singapore": {"tlds": ["sg"], "sites": [
        "straitstimes.com", "channelnewsasia.com", "todayonline.com",
        "businesstimes.com.sg", "mothership.sg", "zaobao.com.sg"]},
    "pakistan": {"tlds": ["pk"], "sites": [
        "dawn.com", "thenews.com.pk", "tribune.com.pk", "geo.tv", "nation.com.pk"]},
    "bangladesh": {"tlds": ["bd"], "sites": [
        "thedailystar.net", "dhakatribune.com", "bdnews24.com", "prothomalo.com"]},
    "sri lanka": {"tlds": ["lk"], "sites": [
        "dailynews.lk", "island.lk", "colombopage.com", "dailymirror.lk"]},
    "nepal": {"tlds": ["np"], "sites": ["kathmandupost.com", "thehimalayantimes.com"]},
    "united kingdom": {"tlds": ["uk", "co.uk", "wales", "scot"], "sites": [
        "bbc.co.uk", "theguardian.com", "telegraph.co.uk", "independent.co.uk",
        "thetimes.co.uk", "mirror.co.uk", "dailymail.co.uk", "standard.co.uk",
        "manchestereveningnews.co.uk", "birminghammail.co.uk", "liverpoolecho.co.uk",
        "yorkshireeveningpost.co.uk", "scotsman.com", "heraldscotland.com",
        "walesonline.co.uk", "belfasttelegraph.co.uk", "edinburghnews.scotsman.com",
        "pressandjournal.co.uk", "thenorthernecho.co.uk", "cambstimes.co.uk"]},
    "ireland": {"tlds": ["ie"], "sites": [
        "irishtimes.com", "independent.ie", "rte.ie", "irishexaminer.com", "thejournal.ie"]},
    "france": {"tlds": ["fr"], "sites": [
        "lemonde.fr", "lefigaro.fr", "france24.com", "rfi.fr", "thelocal.fr",
        "connexionfrance.com", "leparisien.fr", "liberation.fr"]},
    "germany": {"tlds": ["de"], "sites": [
        "spiegel.de", "faz.net", "sueddeutsche.de", "zeit.de", "dw.com",
        "thelocal.de", "berliner-zeitung.de", "welt.de"]},
    "spain": {"tlds": ["es"], "sites": [
        "elpais.com", "elmundo.es", "abc.es", "lavanguardia.com", "eldiario.es",
        "thelocal.es", "elpais.com"]},
    "italy": {"tlds": ["it"], "sites": [
        "repubblica.it", "corriere.it", "lastampa.it", "ansa.it", "ilsole24ore.com"]},
    "portugal": {"tlds": ["pt"], "sites": [
        "publico.pt", "dn.pt", "expresso.pt", "jn.pt", "theportugalnews.com"]},
    "netherlands": {"tlds": ["nl"], "sites": [
        "nrc.nl", "volkskrant.nl", "telegraaf.nl", "nos.nl", "dutchnews.nl"]},
    "belgium": {"tlds": ["be"], "sites": ["standaard.be", "lesoir.be", "dhnet.be", "brusselstimes.com"]},
    "switzerland": {"tlds": ["ch"], "sites": ["nzz.ch", "letemps.ch", "tagesanzeiger.ch", "swissinfo.ch"]},
    "austria": {"tlds": ["at"], "sites": ["derstandard.at", "diepresse.com", "kurier.at", "orf.at"]},
    "sweden": {"tlds": ["se"], "sites": ["dn.se", "svd.se", "aftonbladet.se", "thelocal.se"]},
    "norway": {"tlds": ["no"], "sites": ["aftenposten.no", "vg.no", "nrk.no", "thelocal.no"]},
    "denmark": {"tlds": ["dk"], "sites": ["politiken.dk", "berlingske.dk", "jp.dk", "thelocal.dk"]},
    "finland": {"tlds": ["fi"], "sites": ["hs.fi", "yle.fi", "is.fi", "helsinkitimes.fi"]},
    "poland": {"tlds": ["pl"], "sites": ["wyborcza.pl", "rp.pl", "onet.pl", "notesfrompoland.com"]},
    "russia": {"tlds": ["ru"], "sites": ["themoscowtimes.com", "tass.com", "rt.com", "kommersant.ru", "meduza.io"]},
    "ukraine": {"tlds": ["ua"], "sites": ["kyivindependent.com", "kyivpost.com", "pravda.com.ua", "unian.ua"]},
    "turkey": {"tlds": ["tr"], "sites": ["hurriyetdailynews.com", "dailysabah.com", "hurriyet.com.tr", "milliyet.com.tr"]},
    "greece": {"tlds": ["gr"], "sites": ["ekathimerini.com", "tovima.gr", "kathimerini.gr"]},
    "israel": {"tlds": ["il"], "sites": ["timesofisrael.com", "jpost.com", "haaretz.com", "ynetnews.com", "i24news.tv"]},
    "egypt": {"tlds": ["eg"], "sites": ["egyptindependent.com", "ahram.org.eg", "dailynewsegypt.com"]},
    "south africa": {"tlds": ["za"], "sites": [
        "news24.com", "timeslive.co.za", "iol.co.za", "businesslive.co.za",
        "dailymaverick.co.za", "citizen.co.za", "sowetanlive.co.za"]},
    "nigeria": {"tlds": ["ng"], "sites": [
        "punchng.com", "vanguardngr.com", "thenationonlineng.net", "guardian.ng",
        "premiumtimesng.com", "dailypost.ng", "sunnewsonline.com"]},
    "kenya": {"tlds": ["ke"], "sites": ["nation.africa", "standardmedia.co.ke", "the-star.co.ke", "businessdailyafrica.com"]},
    "ghana": {"tlds": ["gh"], "sites": ["graphic.com.gh", "myjoyonline.com", "ghanaweb.com"]},
    "ethiopia": {"tlds": ["et"], "sites": ["addisstandard.com", "ethiopianmonitor.com"]},
    "tanzania": {"tlds": ["tz"], "sites": ["thecitizen.co.tz", "dailynews.co.tz"]},
    "australia": {"tlds": ["au", "com.au", "net.au"], "sites": [
        "smh.com.au", "theage.com.au", "abc.net.au", "news.com.au", "theaustralian.com.au",
        "perthnow.com.au", "couriermail.com.au", "heraldsun.com.au", "dailytelegraph.com.au",
        "canberratimes.com.au", "adelaidenow.com.au", "brisbanetimes.com.au",
        "watoday.com.au", "themercury.com.au"]},
    "new zealand": {"tlds": ["nz", "co.nz"], "sites": [
        "nzherald.co.nz", "stuff.co.nz", "rnz.co.nz", "odt.co.nz", "thepress.co.nz"]},
    "canada": {"tlds": ["ca"], "sites": [
        "thestar.com", "theglobeandmail.com", "cbc.ca", "ctvnews.ca", "globalnews.ca",
        "nationalpost.com", "vancouversun.com", "torontosun.com", "montrealgazette.com",
        "ottawacitizen.com", "calgaryherald.com", "edmontonjournal.com",
        "theprovince.com", "winnipegfreepress.com", "trentonian.ca"]},
    "mexico": {"tlds": ["mx"], "sites": [
        "eluniversal.com.mx", "reforma.com", "milenio.com", "excelsior.com.mx",
        "jornada.com.mx", "mexiconewsdaily.com", "elpaso? no"]},
    "brazil": {"tlds": ["br"], "sites": [
        "folha.uol.com.br", "estadao.com.br", "oglobo.globo.com", "g1.globo.com",
        "brasildefato.com.br", "riotimesonline.com"]},
    "argentina": {"tlds": ["ar"], "sites": [
        "clarin.com", "lanacion.com.ar", "infobae.com", "pagina12.com.ar", "batimes.com.ar"]},
    "chile": {"tlds": ["cl"], "sites": ["latercera.com", "emol.com", "biobiochile.cl", "cooperativa.cl"]},
    "peru": {"tlds": ["pe"], "sites": ["elcomercio.pe", "larepublica.pe", "rpp.pe"]},
    "colombia": {"tlds": ["co"], "sites": ["eltiempo.com", "elespectador.com", "semana.com"]},
    "ecuador": {"tlds": ["ec"], "sites": ["elcomercio.com", "eluniverso.com", "primicias.ec"]},
    "bolivia": {"tlds": ["bo"], "sites": ["eldeber.com.bo", "lostiempos.com"]},
    "venezuela": {"tlds": ["ve"], "sites": ["elnacional.com", "eluniversal.com", "talcualdigital.com"]},
    "uruguay": {"tlds": ["uy"], "sites": ["elpais.com.uy", "elobservador.com.uy"]},
    "paraguay": {"tlds": ["py"], "sites": ["abc.com.py", "ultimahora.com"]},
    "guatemala": {"tlds": ["gt"], "sites": ["prensalibre.com", "soy502.com"]},
    "honduras": {"tlds": ["hn"], "sites": ["laprensa.hn", "elheraldo.hn"]},
    "nicaragua": {"tlds": ["ni"], "sites": ["laprensa.com.ni", "confidencial.digital"]},
    "costa rica": {"tlds": ["cr"], "sites": ["nacion.com", "ticotimes.net"]},
    "panama": {"tlds": ["pa"], "sites": ["prensa.com", "laestrella.com.pa"]},
    "cuba": {"tlds": ["cu"], "sites": ["granma.cu", "14ymedio.com", "cubanet.org"]},
    "dominican republic": {"tlds": ["do"], "sites": ["listindiario.com", "diariolibre.com", "eldia.com.do"]},
    "jamaica": {"tlds": ["jm"], "sites": ["jamaica-gleaner.com", "jamaicaobserver.com"]},
    "haiti": {"tlds": ["ht"], "sites": ["haitiliberte.com", "lenouvelliste.com"]},
    "puerto rico": {"tlds": ["pr"], "sites": [
        "elnuevodia.com", "primerahora.com", "noticel.com", "metro.pr",
        "wapa.tv", "telemundopr.com", "periodicolaperla.com", "periodicoelsolpr.com",
        "caribbeantoday.com", "newsismybusiness.com", "sanjuandailystar.com"]},
    "saudi arabia": {"tlds": ["sa"], "sites": ["arabnews.com", "saudigazette.com.sa", "alarabiya.net"]},
    "uae": {"tlds": ["ae"], "sites": ["thenationalnews.com", "gulfnews.com", "khaleejtimes.com", "arabianbusiness.com"]},
    "qatar": {"tlds": ["qa"], "sites": ["gulf-times.com", "thepeninsulaqatar.com", "dohanews.co"]},
    "kuwait": {"tlds": ["kw"], "sites": ["arabtimesonline.com", "kuwaittimes.com"]},
    "iran": {"tlds": ["ir"], "sites": ["tehrantimes.com", "irna.ir", "presstv.ir", "iranintl.com"]},
    "iraq": {"tlds": ["iq"], "sites": ["rudaw.net", "alsumaria.tv", "iraqinews.com"]},
    "afghanistan": {"tlds": ["af"], "sites": ["tolonews.com", "pajhwok.com", "bakhtarnews.af"]},
    "kazakhstan": {"tlds": ["kz"], "sites": ["astanatimes.com", "kazinform.kz", "tengrinews.kz"]},
    "mongolia": {"tlds": ["mn"], "sites": ["news.mn", "montsame.mn"]},
    "cambodia": {"tlds": ["kh"], "sites": ["phnompenhpost.com", "khmertimeskh.com"]},
    "laos": {"tlds": ["la"], "sites": ["vientianetimes.org.la"]},
    "myanmar": {"tlds": ["mm"], "sites": ["mmtimes.com", "irrawaddy.com", "frontiermyanmar.net"]},
    "iceland": {"tlds": ["is"], "sites": ["mbl.is", "visir.is", "icelandmonitor.mbl.is"]},
    "croatia": {"tlds": ["hr"], "sites": ["jutarnji.hr", "vecernji.hr", "total-croatia-news.com"]},
    "serbia": {"tlds": ["rs"], "sites": ["b92.net", "politika.rs", "danas.rs"]},
    "romania": {"tlds": ["ro"], "sites": ["hotnews.ro", "adevarul.ro", "digi24.ro", "romania-insider.com"]},
    "bulgaria": {"tlds": ["bg"], "sites": ["novinite.com", "sofiaglobe.com", "bntnews.bg"]},
    "hungary": {"tlds": ["hu"], "sites": ["index.hu", "telex.hu", "hungarytoday.hu"]},
    "czech republic": {"tlds": ["cz"], "sites": ["idnes.cz", "expats.cz", "praguepost.com"]},
    "slovakia": {"tlds": ["sk"], "sites": ["spectator.sme.sk", "aktuality.sk"]},
    "slovenia": {"tlds": ["si"], "sites": ["rtvslo.si", "delo.si", "sloveniatimes.com"]},
    "estonia": {"tlds": ["ee"], "sites": ["err.ee", "postimees.ee", "estonianworld.com"]},
    "latvia": {"tlds": ["lv"], "sites": ["lsm.lv", "delfi.lv"]},
    "lithuania": {"tlds": ["lt"], "sites": ["lrt.lt", "delfi.lt"]},
    "georgia": {"tlds": ["ge"], "sites": ["civil.ge", "agenda.ge"]},
    "armenia": {"tlds": ["am"], "sites": ["news.am", "armenpress.am"]},
    "azerbaijan": {"tlds": ["az"], "sites": ["azernews.az", "news.az"]},
    "uzbekistan": {"tlds": ["uz"], "sites": ["uznews.uz", "gazeta.uz"]},
    "belarus": {"tlds": ["by"], "sites": ["belsat.eu", "naviny.by"]},
    "fiji": {"tlds": ["fj"], "sites": ["fijitimes.com.fj", "fijivillage.com", "fbcnews.com.fj"]},
    "papua new guinea": {"tlds": ["pg"], "sites": ["thenational.com.pg", "postcourier.com.pg"]},
    "united states": {"tlds": ["us"], "sites": []},
    "macau": {"tlds": ["mo"], "sites": ["macaunews.gov.mo", "macaudailytimes.com.mo"]},
}

_MAX_AGE_DAYS = 30          # a month back is "news"
_MAX_AGE_STRETCH = 90       # if that is thin, allow a quarter
_MIN_USABLE = 6


def _is_global_desk(host):
    host = (host or "").lower()
    if not host:
        return False
    return any(host == g or host.endswith("." + g) for g in _GLOBAL_DESK)


def _is_aggregator(host):
    host = (host or "").lower()
    if not host:
        return False
    return any(host == a or host.endswith("." + a) for a in _AGGREGATORS)


def _country_hint(place, city, region):
    """Which country is this place in? Country from the place string first, then
    a recognised US state, then the region wording."""
    txt = " ".join([place or "", city or "", region or ""]).lower()
    # the trailing component of "City, Region, Country" is the country
    bits = [b.strip().lower() for b in (place or "").split(",") if b.strip()]
    if bits:
        last = bits[-1]
        for name in _COUNTRY_INFO:
            if last == name or last.startswith(name) or name in last:
                return name
    for name in _COUNTRY_INFO:
        if name in txt:
            return name
    if region and region.lower() in _US_STATES:
        return "united states"
    if region and region.lower() in ("sc", "nc", "ga", "va", "tn", "fl", "al", "oh", "pa", "ny", "nj"):
        return "united states"
    return ""


def _country_allows(host, country):
    """Is this publisher actually from that country?"""
    host = (host or "").lower().replace("www.", "")
    if not host:
        return False
    if _is_global_desk(host) or _is_aggregator(host):
        return False
    info = _COUNTRY_INFO.get(country or "")
    if not info:
        return True                     # unknown country: rely on the other rules
    for t in info["tlds"]:
        if host.endswith("." + t):
            return True
    for s in info["sites"]:
        s = s.lower()
        if host == s or host.endswith("." + s):
            return True
    if country == "united states":
        # US local papers all live on .com, so allow a domain the place search
        # itself produced (that is what _allowed_extra carries)
        return True
    return False


def _wiki_domains(city, limit=6):
    """Domains linked from the city's Wikipedia article - the closest thing to a
    public list of 'what publications cover this town'."""
    out = []
    try:
        api = ("https://en.wikipedia.org/w/api.php?action=query&format=json&prop=extlinks"
               "&ellimit=200&titles=" + urllib.parse.quote(city))
        data = json.loads(http_text(api, 12) or "{}")
        for page in (data.get("query", {}).get("pages", {}) or {}).values():
            for l in page.get("extlinks", []) or []:
                host = _host_of(l.get("*", ""))
                if not host or _is_global_desk(host) or _is_aggregator(host):
                    continue
                if host.endswith(("wikipedia.org", "wikimedia.org", "wikidata.org",
                                  "gov.uk", "gov.cn", "flickr.com", "commons.wikimedia.org")):
                    continue
                if host not in out:
                    out.append(host)
    except Exception as e:
        log("wiki domains %s: %s" % (city, e))
    return out[:limit]


def _discover_outlets(city, region, country="", limit=6):
    """Find this place's own publications: Wikipedia links, the country's known
    English-language papers, then domains the place search itself surfaced."""
    found = []
    for h in _wiki_domains(city):
        if _country_allows(h, country) and h not in found:
            found.append(h)
    info = _COUNTRY_INFO.get(country or "", {})
    for s in (info.get("sites") or [])[:10]:
        s = s.lower()
        if s not in found:
            found.append(s)
    probes = ['"%s" newspaper' % city, "%s local newspaper" % city,
              '"%s" news' % city]
    score = {}
    for q in probes:
        for r in _bing_items(q):
            host = (_host_of(r.get("u") or "") or "").lower().replace("www.", "")
            if not host or host in found:
                continue
            if not _country_allows(host, country):
                continue
            score[host] = score.get(host, 0) + 1
    for h in sorted(score, key=lambda k: (-score[k], len(k))):
        if h not in found:
            found.append(h)
    return found[:limit]


def _fresh_enough(rows, days):
    # d is milliseconds since the epoch (see _epoch) - comparing seconds against
    # it made every story look decades old
    cut = (time.time() - days * 86400) * 1000
    return [r for r in rows if (r.get("d") or 0) >= cut]


def api_speechfeed(q):
    """Proxy the receiver's speech.json (its web server sends no CORS header)."""
    host = (q.get("host") or [""])[0].strip()
    port = (q.get("port") or ["8073"])[0].strip() or "8073"
    if not host:
        return '{"lines": []}'
    which = (q.get("file") or ["speech.json"])[0]
    if which not in ("speech.json", "speech-all.json"):
        which = "speech.json"          # only these two are servable
    url = "http://%s:%s/static/%s" % (host, port, which)
    try:
        body = http_text(url, 8)
        if body.lstrip()[:1] in ("{", "["):
            return body
    except Exception as e:
        log("speechfeed %s: %s" % (url, e))
    return '{"lines": [], "text": ""}'


def api_localnews(q):
    """Local news for a place - from that place's own papers."""
    place = html.unescape((q or "").strip())
    if not place:
        return "[]"
    key = place.lower()
    now = time.time()
    with _local_lock:
        hit = _local_cache.get(key)
    if hit and now - hit[0] < 600:
        return hit[1]

    city, region = _place_parts(place)
    country = _country_hint(place, city, region)
    outlets = _outlets_for(city, region) if country in ("", "united states") else []
    try:
        for h in _discover_outlets(city, region, country):
            if h not in outlets:
                outlets.append(h)
    except Exception as e:
        log("outlet discovery %s: %s" % (place, e))

    queries = []
    if region:
        queries.append('"%s" %s' % (city, region))
    queries.append('"%s" news' % city)
    for o in outlets[:8]:
        queries.append('site:%s "%s"' % (o, city))

    rows = []
    for qq in queries:
        rows.extend(_bing_items(qq))
    if not rows:
        bare = city.split()[0] if city.strip() else ""
        if bare:
            rows.extend(_bing_items(bare + " news"))

    keep_city = city.split()[0] if (not region and " " in city) else city
    outlet_set = set(o.lower().replace("www.", "") for o in outlets)

    kept, seen, titles = [], set(), set()
    for r in rows:
        u, host = r.get("u") or "", (_host_of(r.get("u") or "") or "").lower().replace("www.", "")
        if not u or u in seen:
            continue
        if not _country_allows(host, country) and host not in outlet_set:
            continue
        tk = re.sub(r"[^a-z0-9]+", "", (r.get("t") or "").lower())[:60]
        if tk and tk in titles:
            continue
        if not _keep_local(r, keep_city, region, outlets):
            continue
        seen.add(u)
        if tk:
            titles.add(tk)
        r["_local"] = 1 if host in outlet_set else 0
        kept.append(r)

    # freshness: a month back, stretched to a quarter if that is thin. If even
    # that is empty we return only the few NEWEST items - never the whole old
    # pile, which is how years-old stories used to fill the list.
    fresh = _fresh_enough(kept, _MAX_AGE_DAYS)
    if len(fresh) < _MIN_USABLE:
        fresh = _fresh_enough(kept, _MAX_AGE_STRETCH)
    if len(fresh) < 3:
        dated = [r for r in kept if (r.get("d") or 0) > 0]
        dated.sort(key=lambda r: -(r.get("d") or 0))
        fresh = dated[:6]

    fresh.sort(key=lambda r: (-(r.get("_local") or 0), -(r.get("d") or 0)))
    fresh = fresh[:24]
    for r in fresh:
        r.pop("_local", None)

    try:
        _enrich_images(fresh, 16)
    except Exception as e:
        log("local news images %s: %s" % (place, e))

    body = json.dumps(fresh, ensure_ascii=True)
    with _local_lock:
        if len(_local_cache) > 200:
            _local_cache.clear()
        _local_cache[key] = (now, body)
    log("local news: %s [%s] -> %s/%s, %d stories (%d with pictures)"
        % (place, country or "?", city, region or "-", len(fresh),
           sum(1 for r in fresh if r.get("i"))))
    return body



def api_news():
    rows = []
    with ThreadPoolExecutor(max_workers=len(FEEDS)) as ex:
        for part in ex.map(fetch_feed, FEEDS):
            rows.extend(part)
    rows.sort(key=lambda r: -(r.get("d") or 0))
    log("news: %d items from %d feeds" % (len(rows), len(FEEDS)))
    return json.dumps(rows, ensure_ascii=True)


# ------------------------------------------------------------------- tiles

_tile_cache = {}
_tile_lock = threading.Lock()


def api_tile(url):
    """Fetch a map tile and hand it back as a data: URL (WebGL needs that)."""
    if not url.startswith(("http://", "https://")):
        raise ValueError("bad tile url")
    with _tile_lock:
        hit = _tile_cache.get(url)
    if hit:
        return hit
    data = http_get(url, timeout=15)
    if data[:3] == b"\xff\xd8\xff":
        ctype = "image/jpeg"
    elif data[:8] == b"\x89PNG\r\n\x1a\n":
        ctype = "image/png"
    else:
        ctype = "image/jpeg"
    out = "data:%s;base64,%s" % (ctype, base64.b64encode(data).decode("ascii"))
    with _tile_lock:
        if len(_tile_cache) > 600:
            _tile_cache.clear()
        _tile_cache[url] = out
    return out


# ------------------------------------------------------------------ simple

_PSK_CACHE = {"key": "", "at": 0.0, "body": ""}


def api_aircraft(lat, lon, radius):
    """Live aircraft from adsb.lol. Keyless, but sends no CORS headers, so the
    page cannot call it - it comes through here. Empty list on any failure."""
    import urllib.request
    try:
        req = urllib.request.Request(
            "https://api.adsb.lol/v2/point/%s/%s/%d" % (lat, lon, radius),
            headers={"User-Agent": "WorldRadio/1.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.read().decode("utf-8", "replace")
    except Exception:
        # adsb.lol allows 500 requests/day and answers 429 when spent. OpenSky
        # is free and keyless, so fall back to it rather than showing an empty sky.
        return _opensky_aircraft(lat, lon, radius)


def _opensky_aircraft(lat, lon, radius):
    """OpenSky fallback, converted to the same {"ac":[...]} shape as adsb.lol.

    OpenSky reports altitude in metres and speed in m/s, and carries no aircraft
    type - so heights are converted to feet, speeds to knots, and the type is
    left out (the page falls back to a generic icon).
    """
    import math
    import urllib.request
    try:
        la = float(lat)
        lo = float(lon)
        dlat = radius / 60.0
        dlon = radius / (60.0 * math.cos(math.radians(la)))
        url = ("https://opensky-network.org/api/states/all"
               "?lamin=%s&lomin=%s&lamax=%s&lomax=%s"
               % (la - dlat, lo - dlon, la + dlat, lo + dlon))
        req = urllib.request.Request(url, headers={"User-Agent": "WorldRadio/1.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            d = json.loads(r.read().decode("utf-8", "replace"))
        ac = []
        for st in (d.get("states") or []):
            if not st or len(st) < 11:
                continue
            ac.append({
                "hex": st[0],
                "flight": (st[1] or "").strip(),
                "lon": st[5],
                "lat": st[6],
                "alt_baro": "ground" if st[8] else round((st[7] or 0) * 3.28084),
                "gs": round((st[9] or 0) * 1.94384),
                "track": round(st[10] or 0),
            })
        return json.dumps({"ac": ac})
    except Exception:
        return '{"ac":[]}'


def api_pskspots(freq, minutes=15):
    """PSK Reporter reception reports for the app's FT8 view.

    Cached for 60 s: the service allows roughly one request a minute per IP, so
    a second caller (or a spammed refresh button) gets the previous answer
    rather than an HTTP 503. Failures come back as '!<reason>' so the page can
    show what actually went wrong.
    """
    import time
    minutes = max(1, min(60, int(minutes)))
    key = "%s|%d" % (freq, minutes)
    now = time.time()
    if _PSK_CACHE["key"] == key and (now - _PSK_CACHE["at"]) < 60:
        return _PSK_CACHE["body"]
    url = ("https://retrieve.pskreporter.info/query?rronly=1"
           "&flowStartSeconds=-%d&frange=%s&rptlimit=400&mode=FT8"
           % (minutes * 60, urllib.parse.quote(freq, safe="")))
    try:
        body = http_text(url, timeout=30)
    except Exception as e:
        body = "!PSK Reporter: %s" % e
    _PSK_CACHE.update({"key": key, "at": now, "body": body})
    return body


def api_stations(limit=6000):
    """The broad list plus an AM pass, merged and de-duplicated.

    Returns JSON text, same shape as api_news(): a list of station objects.
    """
    seen, out = set(), []

    def absorb(rows):
        for s in rows or []:
            sid = s.get("stationuuid")
            if not sid or sid in seen:
                continue
            seen.add(sid)
            s["am"] = is_am((s.get("name") or "").strip())
            out.append(s)

    absorb(json.loads(_rb("/json/stations/search?limit=%d&has_geo_info=true"
                          "&hidebroken=true&order=votes&reverse=true" % limit)))
    absorb(json.loads(_rb("/json/stations/search?tag=am&limit=2500&has_geo_info=true"
                          "&hidebroken=true")))
    return json.dumps(out)


def _rb(path):
    for host in MIRRORS:
        try:
            return http_text("%s%s" % (host, path), 40)
        except Exception as e:
            log("mirror %s failed: %s" % (host, e))
    return None


_wx_cache = {}
_wx_lock = threading.Lock()
WEATHER_TTL = 15 * 60


def _wx_points(raw):
    """Turn an Open-Meteo answer into a list of point objects."""
    try:
        d = json.loads(raw)
    except Exception:
        return None
    if isinstance(d, dict):
        if d.get("error"):
            return None
        cur = d.get("current")
        if isinstance(cur, dict):
            plain = {k: v for k, v in cur.items() if "_member" not in k}
            d["current"] = plain
            return [d]
        return None
    if isinstance(d, list):
        return d
    return None


def api_tempgrid(q):
    """A temperature (or cloud) grid for the weather maps."""
    lats = [x for x in (q.get("lats", [""])[0] or "").split(",") if x.strip()]
    lons = [x for x in (q.get("lons", [""])[0] or "").split(",") if x.strip()]
    if not lats or not lons or len(lats) != len(lons):
        return json.dumps({"error": "need matching lats and lons"})
    if len(lats) > 600:
        return json.dumps({"error": "too many points"})
    fields = (q.get("fields", ["temperature_2m"])[0] or "temperature_2m").strip()
    fields = re.sub(r"[^a-z0-9_,]", "", fields.lower()) or "temperature_2m"
    ck = "%s|%s|%s" % (fields, ",".join(lats), ",".join(lons))
    now = time.time()
    with _wx_lock:
        hit = _wx_cache.get(ck)
        if hit and now - hit[0] < WEATHER_TTL:
            return hit[1]
    url = ("https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s"
           "&current=%s&timezone=auto" % (",".join(lats), ",".join(lons), fields))
    try:
        raw = http_text(url, 45)
    except Exception as e:
        with _wx_lock:
            old = _wx_cache.get(ck)
        if old:
            return old[1]
        return json.dumps({"error": "weather data unavailable: %s" % str(e)[:100]})
    if not _wx_points(raw):
        with _wx_lock:
            old = _wx_cache.get(ck)
        if old:
            return old[1]
        return raw
    with _wx_lock:
        if len(_wx_cache) > 60:
            _wx_cache.clear()
        _wx_cache[ck] = (now, raw)
    return raw


def api_tempworld(q):
    """The whole-world temperature grid in ONE request."""
    try:
        nx = max(4, min(64, int(q.get("nx", ["32"])[0] or 32)))
        ny = max(4, min(32, int(q.get("ny", ["16"])[0] or 16)))
    except Exception:
        nx, ny = 32, 16
    fields = (q.get("fields", ["temperature_2m"])[0] or "temperature_2m").strip()
    fields = re.sub(r"[^a-z0-9_,]", "", fields.lower()) or "temperature_2m"
    ck = "WORLD|%d|%d|%s" % (nx, ny, fields)
    now = time.time()
    with _wx_lock:
        hit = _wx_cache.get(ck)
        if hit and now - hit[0] < WEATHER_TTL:
            return hit[1]
    dLat = 170.0 / ny
    dLon = 360.0 / nx
    lats, lons = [], []
    for i in range(ny):
        la = 85 - dLat * (i + 0.5)
        for j in range(nx):
            lats.append(round(la, 2))
            lons.append(round(-180 + dLon * (j + 0.5), 2))
    url = ("https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s"
           "&current=%s&timezone=auto" % (",".join(map(str, lats)), ",".join(map(str, lons)), fields))
    try:
        raw = http_text(url, 60)
    except Exception as e:
        with _wx_lock:
            old = _wx_cache.get(ck)
        if old:
            return old[1]
        return json.dumps({"error": "weather data unavailable: %s" % str(e)[:100]})
    if not _wx_points(raw):
        with _wx_lock:
            old = _wx_cache.get(ck)
        if old:
            return old[1]
        return raw
    with _wx_lock:
        if len(_wx_cache) > 60:
            _wx_cache.clear()
        _wx_cache[ck] = (now, raw)
    return raw


def api_temps():
    """A coarse world temperature grid, from one Open-Meteo request."""
    lats = [str(la) for la in range(-77, 78, 14) for _ in range(24)]
    lons = [str(lo) for _ in range(12) for lo in range(-168, 180, 15)]
    raw = http_text(
        "https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s"
        "&current=temperature_2m,wind_speed_10m,wind_direction_10m"
        % (",".join(lats), ",".join(lons)), 40)
    pts = []
    for o in json.loads(raw or "[]"):
        cur = o.get("current") or {}
        t = cur.get("temperature_2m")
        if t is None:
            continue
        p = {"lat": o.get("latitude"), "lon": o.get("longitude"), "t": t}
        # wind drives the streamline layer; same request, so no extra API call
        if cur.get("wind_speed_10m") is not None:
            p["ws"] = cur["wind_speed_10m"]
            p["wd"] = cur.get("wind_direction_10m")
        pts.append(p)
    return json.dumps(pts)


def _read_asset(name):
    with open(os.path.join(WWW, name), "r", encoding="utf-8", errors="replace") as fh:
        return fh.read()


def api_weather(q):
    lat = float(q["lat"][0])
    lon = float(q["lon"][0])
    return http_text(
        "https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s"
        "&current=temperature_2m,relative_humidity_2m,apparent_temperature,"
        "weather_code,wind_speed_10m,wind_direction_10m"
        "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum"
        "&timezone=auto&forecast_days=7" % (lat, lon))


def api_geocode(q):
    name = urllib.parse.quote(q["q"][0], safe="")
    return http_text("https://geocoding-api.open-meteo.com/v1/search"
                     "?name=%s&count=8&language=en&format=json" % name)


def api_tles():
    return http_text(TLE_URL, 25)


# ------------------------------------------------------------------ server

def log(msg):
    sys.stdout.write("  %s\n" % msg)
    sys.stdout.flush()


def api_proxy(url):
    """Server-side fetch for CORS-restricted feeds (EPG XMLTV, IPTV m3u).
    Decompresses gzip (.gz or Content-Encoding) so large XMLTV guides parse."""
    import urllib.request, gzip, re
    if not re.match(r'^https?://', url or ''):
        return ''
    try:
        req = urllib.request.Request(url, headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                          "(KHTML, like Gecko) Chrome/120 Safari/537.36"})
        with urllib.request.urlopen(req, timeout=90) as r:
            raw = r.read()
            ce = (r.headers.get("Content-Encoding") or "").lower()
        if raw[:2] == b'\x1f\x8b' or 'gzip' in ce:
            try:
                raw = gzip.decompress(raw)
            except Exception:
                pass
        return raw.decode("utf-8", "replace")
    except Exception as e:
        return "!ERR %s: %s" % (type(e).__name__, e)


class Handler(BaseHTTPRequestHandler):
    server_version = "WorldRadioPC"

    def log_message(self, *a):
        pass                                   # keep the console readable

    def _send(self, body, ctype, code=200):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError):
            pass

    def _fail(self, msg, code=502):
        log("  ! %s" % msg)
        self._send(json.dumps({"error": str(msg)}), "application/json", code)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        q = urllib.parse.parse_qs(parsed.query)

        if not path.startswith("/api/"):
            return self._static(path)

        try:
            if path == "/api/news":
                return self._send(api_news(), "application/json")
            if path == "/api/sdr":
                return self._send(_read_asset("sdr.json"), "application/json")
            if path == "/api/aircraft":
                lat = (q.get("lat") or ["34.35"])[0]
                lon = (q.get("lon") or ["-80.08"])[0]
                try:
                    rad = int((q.get("radius") or ["250"])[0])
                except ValueError:
                    rad = 250
                if rad < 50:
                    rad = 50
                if rad > 2000:
                    rad = 2000
                return self._send(api_aircraft(lat, lon, rad), "application/json")
            if path == "/api/pskspots":
                freq = (q.get("freq") or ["14000000,14350000"])[0]
                try:
                    mins = int((q.get("minutes") or ["15"])[0])
                except ValueError:
                    mins = 15
                return self._send(api_pskspots(freq, mins), "application/xml")
            if path == "/api/stations":
                limit = int(q.get("limit", ["6000"])[0])
                return self._send(api_stations(limit), "application/json")
            if path == "/api/tempworld":
                return self._send(api_tempworld(q), "application/json")
            if path == "/api/tempgrid":
                return self._send(api_tempgrid(q), "application/json")
            if path == "/api/temps":
                return self._send(api_temps(), "application/json")
            if path == "/api/weather":
                return self._send(api_weather(q), "application/json")
            if path == "/api/localnews":
                return self._send(api_localnews((q.get("q") or [""])[0]), "application/json")
            if path == "/api/speechfeed":
                return self._send(api_speechfeed(q), "application/json")
            if path == "/api/geocode":
                return self._send(api_geocode(q), "application/json")
            if path == "/api/tles":
                return self._send(api_tles(), "text/plain")
            if path == "/api/tile":
                return self._send(api_tile(q["u"][0]), "text/plain")
            if path == "/api/proxy":
                u = (q.get("u") or [""])[0]
                return self._send(api_proxy(u), "application/octet-stream")
            if path == "/api/ping":
                return self._send("pong", "text/plain")
        except Exception as e:
            return self._fail("%s: %s" % (type(e).__name__, e))

        self._fail("unknown endpoint %s" % path, 404)

    def _static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        rel = urllib.parse.unquote(path).lstrip("/")
        target = os.path.normpath(os.path.join(WWW, rel))
        if not target.startswith(WWW):                  # no path escape
            return self._fail("forbidden", 403)
        if not os.path.isfile(target):
            # a bare name like /mobile.html should still resolve
            alt = os.path.normpath(os.path.join(WWW, os.path.basename(rel)))
            if os.path.isfile(alt):
                target = alt
            else:
                return self._send("not found: %s" % rel, "text/plain", 404)

        ctype = {
            ".html": "text/html; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".txt": "text/plain; charset=utf-8",
            ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".png": "image/png", ".svg": "image/svg+xml",
        }.get(os.path.splitext(target)[1].lower(), "application/octet-stream")
        with open(target, "rb") as fh:
            self._send(fh.read(), ctype)


# ------------------------------------------------------------------ launch

EDGES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_edge():
    for e in EDGES:
        if os.path.isfile(e):
            return e
    return None


def free_port(start):
    for p in range(start, start + 40):
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", p))
                return p
            except OSError:
                continue
    raise RuntimeError("no free port near %d" % start)


def open_window(url, size, use_browser):
    w, h = size
    if not use_browser:
        edge = find_edge()
        if edge:
            # --app gives a chromeless window, i.e. it looks like a real app
            subprocess.Popen([edge, "--app=" + url,
                              "--window-size=%d,%d" % (w, h),
                              "--no-first-run", "--no-default-browser-check"],
                             creationflags=0x00000008)   # DETACHED_PROCESS
            return "Edge app window"
    webbrowser.open(url)
    return "default browser"


def main():
    ap = argparse.ArgumentParser(description="World Radio - desktop edition")
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--size", default="1100x840", help="window WxH")
    ap.add_argument("--browser", action="store_true",
                    help="open a normal browser tab instead of an app window")
    ap.add_argument("--no-open", action="store_true", help="serve only")
    args = ap.parse_args()

    if not os.path.isdir(WWW):
        sys.exit("assets folder not found:\n  %s\n"
                 "Run this from inside the WorldRadio project." % WWW)

    try:
        w, h = (int(v) for v in args.size.lower().split("x"))
    except Exception:
        w, h = 1100, 840

    port = free_port(args.port)
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    url = "http://127.0.0.1:%d/" % port

    print()
    print("  World Radio - desktop edition")
    print("  " + "-" * 46)
    print("  serving  %s" % WWW)
    print("  address  %s" % url)
    if not args.no_open:
        how = open_window(url, (w, h), args.browser)
        print("  opened   %s (%dx%d)" % (how, w, h))
    print("  Ctrl-C to stop")
    print()

    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n  stopped")
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
