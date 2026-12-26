#!/usr/bin/env python3
"""
City Pulse data updater. Writes the two files the page can't build for itself:

  data/calls.json  Santa Monica police calls (city open data, pins from the US Census geocoder)
  data/cams.json   Caltrans cameras on the coast, the 101, the 405 and nearby roads

Everything else on the page is live: weather, ocean and quakes straight from the browser,
aircraft, CHP incidents and camera status through the Supabase relay.

Standard library only. If a source fails, the last good file stays in place.
"""

import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
STATE = os.path.join(DATA, "state")

CKAN = "https://data.santamonica.gov/api/3/action/datastore_search"
RES_POLICE = "f3a4e0d3-1cbb-4f97-9e52-fa178a133ebe"
CENSUS = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress"
CALTRANS = "https://cwwp2.dot.ca.gov/data/d7/cctv/cctvStatusD07.json"

POLICE_HOURS = 192         # 7 days of calls plus a day, because the city feed runs about a day behind
GEOCODE_PER_RUN = 400      # cap on Census lookups per run (cache fills over time)

UA = {"User-Agent": "CityPulse/2.0 (personal open-data project)"}
PACIFIC = ZoneInfo("America/Los_Angeles")
NOW = datetime.now(timezone.utc)
DEBUG = {}  # written to data/debug.json so problems can be diagnosed from the repo


# ---------- helpers ----------

def log(*a):
    print("[pulse]", *a, flush=True)


def http_get(url, timeout=60, tries=3):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(2 * (i + 1))
    raise last


def load_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return default


def save_json(path, obj, pretty=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        if pretty:
            json.dump(obj, f, indent=1, sort_keys=True)
        else:
            json.dump(obj, f, separators=(",", ":"))
    os.replace(tmp, path)


def ckan(resource_id, limit=1000, offset=0, sort=None):
    params = {"resource_id": resource_id, "limit": limit, "offset": offset}
    if sort:
        params["sort"] = sort
    url = CKAN + "?" + urllib.parse.urlencode(params)
    body = json.loads(http_get(url))
    if not body.get("success"):
        raise RuntimeError(f"CKAN error: {body.get('error')}")
    return body["result"]


def parse_dt(v):
    """Parse the assorted date formats these sources use. Returns aware UTC datetime or None."""
    if not v:
        return None
    s = str(v).strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f",
                "%Y-%m-%d", "%m/%d/%Y", "%m/%d/%Y %H:%M:%S", "%d-%b-%Y", "%Y%m%d"):
        try:
            dt = datetime.strptime(s[:26], fmt)
            if dt.year < 2000:
                return None  # placeholder dates like 0001-01-01
            return dt.replace(tzinfo=PACIFIC).astimezone(timezone.utc)
        except ValueError:
            continue
    return None


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ") if dt else None


def num(v):
    try:
        f = float(v)
        return f if f != 0 else None
    except (TypeError, ValueError):
        return None


def in_sm(lat, lng):
    # rough Santa Monica bounding box, used to drop bad geocodes
    return lat is not None and lng is not None and 33.98 <= lat <= 34.06 and -118.53 <= lng <= -118.43


def tidy(s):
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    return s


def title_case(s):
    """'NIC'S 3RD ST LLC' -> "Nic's 3rd St LLC" (str.title() gives "Nic'S 3Rd")."""
    s = tidy(s)
    if not (s.isupper() or s.islower()):
        return s
    keep_upper = {"LLC", "LP", "LLP", "USA", "PCH", "II", "III", "IV", "BBQ", "DBA", "N", "S", "E", "W"}
    def fix(m):
        w = m.group(0)
        return w.upper() if w.upper() in keep_upper else w[0].upper() + w[1:]
    # lowercase everything, then capitalize words not glued to a digit (so 3rd, 5th stay lowercase)
    return re.sub(r"(?<![0-9A-Za-z'])[a-z][a-z']*", fix, s.lower())


# ---------- geocoding with cache ----------

class Geocoder:
    def __init__(self):
        self.path = os.path.join(STATE, "geocode_cache.json")
        self.cache = load_json(self.path, {})
        self.calls = 0

    def lookup(self, address):
        key = tidy(address).upper()
        if not key:
            return None
        if key in self.cache:
            v = self.cache[key]
            return tuple(v) if v else None
        if self.calls >= GEOCODE_PER_RUN:
            return None  # try again next run
        self.calls += 1
        url = CENSUS + "?" + urllib.parse.urlencode(
            {"address": key, "benchmark": "Public_AR_Current", "format": "json"})
        try:
            body = json.loads(http_get(url, timeout=30, tries=2))
            m = body["result"]["addressMatches"]
            if m:
                c = m[0]["coordinates"]
                lat, lng = float(c["y"]), float(c["x"])
                if in_sm(lat, lng):
                    self.cache[key] = [lat, lng]
                    return (lat, lng)
            self.cache[key] = None
        except Exception as e:  # noqa: BLE001
            log("geocode failed:", key, e)
            return None  # don't cache transient failures
        return None

    def save(self):
        # keep only block-level police addresses
        self.cache = {k: v for k, v in self.cache.items() if k.endswith(", SANTA MONICA, CA")}
        save_json(self.path, self.cache, pretty=True)


# ---------- police calls ----------

def police_geo_address(loc):
    """Turn '1000 BLOCK HILL ST' into '1050 HILL ST, Santa Monica, CA'. Intersections can't be geocoded."""
    loc = tidy(loc).upper()
    if not loc or "/" in loc:
        return None
    m = re.match(r"^(\d+)\s+BLOCK\s+(?:OF\s+)?(.+)$", loc)
    if m:
        loc = f"{int(m.group(1)) + 50} {m.group(2)}"
    if not re.match(r"^\d", loc):
        return None
    return f"{loc}, Santa Monica, CA"


def fetch_police(geo):
    cutoff = NOW - timedelta(hours=POLICE_HOURS)
    # Incident numbers start with the year (e.g. 26000012345), so sorting them gives newest first.
    # Sorting by received_time doesn't work: Postgres puts the many blank times first.
    recs = ckan(RES_POLICE, limit=2500, sort="incident_number desc")["records"]

    DEBUG["police_total_returned"] = len(recs)
    DEBUG["police_first_records"] = recs[:3]
    if recs:
        DEBUG["police_incident_date_range"] = [recs[-1].get("incident_date"), recs[0].get("incident_date")]
        DEBUG["police_with_received_time"] = sum(1 for x in recs if x.get("received_time"))
    items = []
    for r in recs:
        t = parse_dt(r.get("received_time")) or parse_dt(r.get("incident_date"))
        if not t or t < cutoff:
            continue
        lat, lng = num(r.get("latitude")), num(r.get("longitude"))
        if lat is None or lng is None:
            q = police_geo_address(r.get("location"))
            ll = geo.lookup(q) if q else None
            lat, lng = (ll if ll else (None, None))
        call = tidy(r.get("call_type"))
        items.append({
            "id": str(r.get("incident_number")),
            "t": iso(t),
            "k": call or "Police call",
            "a": title_case(r.get("location")),
            "la": lat, "lo": lng,
            "o": tidy(r.get("disposition")),
        })
    if recs and not items:
        newest = recs[0].get("received_time") or recs[0].get("incident_date")
        log(f"police: no calls in last {POLICE_HOURS}h (newest record: {newest})")
    return items


# ---------- cameras ----------

CAM_NAMES = {
    "101": "McClure Tunnel", "102": "McClure Tunnel east", "105": "Cloverfield Blvd",
    "204": "East Malibu crossing", "238": "Pier to Cross Creek", "240": "West of Big Rock",
    "242": "East of Las Flores", "243": "Las Flores / Rambla",
}


ROADS = ("SR-1", "I-10", "US-101", "I-405", "SR-23", "SR-27", "I-105")  # keep in step with the relay


def cam_name(raw):
    s = tidy(raw)
    s = re.sub(r"(?i)\b([nsew])/o\b", lambda m: {"n": "north", "s": "south", "e": "east", "w": "west"}[m.group(1).lower()] + " of", s)
    s = re.sub(r"\b[A-Z]{4,}\b", lambda m: m.group(0).capitalize(), s)
    return s[:1].upper() + s[1:]


def fetch_cams():
    cams = []
    for row in json.loads(http_get(CALTRANS))["data"]:
        c = row["cctv"]
        loc = c["location"]
        la, lo = num(loc["latitude"]), num(loc["longitude"])
        if la is None or lo is None or loc["route"] not in ROADS:
            continue
        if not (33.9 < la < 34.3 and -119.31 < lo < -118.355):
            continue
        m = re.search(r"\((\d+)\)\s*(.*)$", loc["locationName"])
        if not m:
            continue
        img = c["imageData"]
        cams.append({
            "id": m.group(1), "n": CAM_NAMES.get(m.group(1)) or cam_name(m.group(2)), "r": loc["route"],
            "la": la, "lo": lo,
            "v": img.get("streamingVideoURL") or "", "i": img["static"]["currentImageURL"],
            "s": "down" if c["inService"] == "true" else "off",  # the page finds out which are up
        })
    if not cams:
        raise RuntimeError("no cameras found; the Caltrans format may have changed")
    return cams


# ---------- main ----------

def main():
    os.makedirs(STATE, exist_ok=True)
    geo = Geocoder()
    failed = 0
    for name, fn in (("calls", lambda: fetch_police(geo)), ("cams", fetch_cams)):
        try:
            rows = fn()
            if not rows:
                raise RuntimeError("source returned nothing recent")
            save_json(os.path.join(DATA, name + ".json"), {"at": iso(NOW), name: rows})
            DEBUG[name] = {"ok": True, "count": len(rows)}
        except Exception as e:  # noqa: BLE001
            failed += 1
            DEBUG[name] = {"ok": False, "error": str(e)[:300]}
        log(name, DEBUG[name])
    geo.save()
    DEBUG["generated_at"] = iso(NOW)
    save_json(os.path.join(DATA, "debug.json"), DEBUG, pretty=True)
    if failed == 2:
        sys.exit(1)


if __name__ == "__main__":
    main()
