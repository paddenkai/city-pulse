#!/usr/bin/env python3
"""
City Pulse data updater.

Pulls public Santa Monica data and writes one small file the app reads:
  data/pulse.json

Sources
  - Santa Monica Open Data (CKAN datastore API)
      police calls for service, active building permits, active business licenses
  - California ABC daily license export (zipped CSV) for liquor licenses
  - US Census geocoder for addresses that come without coordinates

Standard library only, so the GitHub Action needs no pip install.
Each source is independent: if one fails, the others still update and the
failure is recorded in pulse.json under "sources".
"""

import csv
import io
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
STATE = os.path.join(DATA, "state")
OUT = os.path.join(DATA, "pulse.json")

CKAN = "https://data.santamonica.gov/api/3/action/datastore_search"
RES_POLICE = "f3a4e0d3-1cbb-4f97-9e52-fa178a133ebe"
RES_PERMITS = "d6867c7d-89bc-4975-be35-4d2673a4764b"
RES_BUSINESS = "484fe63d-a388-43fa-9714-8601254afcf0"
ABC_ZIP = "https://www.abc.ca.gov/wp-content/uploads/DailyExport-CSV.zip"
CENSUS = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress"

POLICE_HOURS = 72          # how far back police calls go
PERMIT_DAYS = 45           # how far back permits go
NEW_BUSINESS_DAYS = 60     # how long a newly-seen business stays "new"
LIQUOR_ISSUED_DAYS = 120   # recently issued liquor licenses to show
GEOCODE_PER_RUN = 80       # cap on Census lookups per run (cache fills over time)

UA = {"User-Agent": "CityPulse/1.0 (personal open-data project)"}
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


def ckan_all(resource_id, page=5000, max_rows=100000):
    rows, offset = [], 0
    while offset < max_rows:
        res = ckan(resource_id, limit=page, offset=offset)
        recs = res.get("records", [])
        rows.extend(recs)
        if len(recs) < page:
            break
        offset += page
    return rows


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
            # City timestamps are local Pacific time with no zone attached.
            # Approximate offset: PDT (-7) Mar-Oct, PST (-8) otherwise. Good enough for a feed.
            off = 7 if 3 <= dt.month <= 10 else 8
            if dt.year < 2000:
                return None  # placeholder dates like 0001-01-01
            return (dt + timedelta(hours=off)).replace(tzinfo=timezone.utc)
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
    s = tidy(s)
    if s.isupper() or s.islower():
        s = s.title()
    return s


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
        save_json(self.path, self.cache, pretty=True)


# ---------- police calls ----------

def fetch_police():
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
        call = tidy(r.get("call_type"))
        items.append({
            "id": f"pd-{r.get('incident_number')}",
            "cat": "police",
            "t": iso(t),
            "title": call or "Police call",
            "addr": title_case(r.get("location")),
            "lat": lat, "lng": lng,
            "d": {
                "disposition": tidy(r.get("disposition")),
                "cleared": iso(parse_dt(r.get("cleared_time"))),
                "beat": tidy(r.get("beat")),
                "incident": r.get("incident_number"),
                "date_only": not r.get("received_time"),
            },
        })
    if recs and not items:
        newest = recs[0].get("received_time") or recs[0].get("incident_date")
        log(f"police: no calls in last {POLICE_HOURS}h (newest record: {newest})")
    return items


# ---------- building permits ----------

def fetch_permits():
    cutoff = NOW - timedelta(days=PERMIT_DAYS)
    recs = ckan_all(RES_PERMITS)
    items = []
    for r in recs:
        issued = parse_dt(r.get("date_issued"))
        entered = parse_dt(r.get("date_entered"))
        t = max([d for d in (issued, entered) if d], default=None)
        if not t or t < cutoff:
            continue
        lat, lng = num(r.get("latitude")), num(r.get("longitude"))
        ptype = title_case(r.get("permit_type_desc") or r.get("permit_type"))
        sub = title_case(r.get("permit_sub_type"))
        desc = tidy(r.get("description"))
        val = num(r.get("valuation"))
        items.append({
            "id": f"bp-{r.get('permit_number')}",
            "cat": "permit",
            "t": iso(t),
            "title": " · ".join([x for x in (ptype, sub) if x]) or "Building permit",
            "addr": title_case(r.get("address")),
            "lat": lat, "lng": lng,
            "d": {
                "status": tidy(r.get("status")),
                "stage": "Issued" if issued and issued == t else "Filed",
                "project": title_case(r.get("project_type")),
                "desc": desc[:400],
                "valuation": val,
                "units": tidy(r.get("number_of_units")),
                "permit": r.get("permit_number"),
            },
        })
    return items


# ---------- new business licenses (detected by first appearance) ----------

def fetch_businesses(geo):
    seen_path = os.path.join(STATE, "business_seen.json")
    seen = load_json(seen_path, None)
    first_run = seen is None
    seen = seen or {}

    recs = ckan_all(RES_BUSINESS)
    today = NOW.strftime("%Y-%m-%d")
    current = {}
    for r in recs:
        lic = tidy(r.get("license_number"))
        if not lic:
            continue
        current[lic] = r
        if lic not in seen:
            # On the very first run everything is a baseline, not "new".
            seen[lic] = "baseline" if first_run else today

    if first_run:
        log(f"business: first run, recorded {len(seen)} existing licenses as baseline")

    cutoff = (NOW - timedelta(days=NEW_BUSINESS_DAYS)).strftime("%Y-%m-%d")
    items = []
    for lic, first in seen.items():
        if first == "baseline" or first < cutoff or lic not in current:
            continue
        r = current[lic]
        addr = tidy(r.get("address"))
        full = f"{addr}, {tidy(r.get('city')) or 'Santa Monica'}, CA {tidy(r.get('zip_code'))}"
        ll = geo.lookup(full)
        items.append({
            "id": f"bl-{lic}",
            "cat": "business",
            "t": first + "T16:00:00Z",
            "title": title_case(r.get("dba")) or "New business",
            "addr": title_case(addr),
            "lat": ll[0] if ll else None, "lng": ll[1] if ll else None,
            "d": {
                "type": title_case(r.get("business_type")),
                "status": tidy(r.get("business_status") or r.get("license_status")),
                "license": lic,
                "first_seen": first,
            },
        })

    # drop licenses that have disappeared so the state file doesn't grow forever
    seen = {k: v for k, v in seen.items() if k in current}
    save_json(seen_path, seen, pretty=True)
    return items


# ---------- liquor licenses (CA ABC export) ----------

ABC_TYPES = {
    "01": "Beer manufacturer", "02": "Winegrower", "20": "Off-sale beer & wine (store)",
    "21": "Off-sale general (liquor store)", "23": "Small brewery", "40": "On-sale beer",
    "41": "Beer & wine (restaurant)", "42": "Beer & wine (bar/tavern)",
    "47": "Full bar (restaurant)", "48": "Full bar (bar/nightclub)",
    "57": "Special on-sale general", "58": "Caterer", "59": "Beer & wine (seasonal)",
    "64": "Special on-sale general", "66": "Controlled access cabinet",
    "68": "Portable bar", "70": "On-sale general restrictive service (hotel)",
    "74": "Craft distiller", "75": "Brewpub", "77": "Event permit",
    "80": "Bed & breakfast (wine)", "86": "Instructional tasting", "87": "Neighborhood restricted",
    "90": "Music venue",
}
ON_SALE = {"40", "41", "42", "47", "48", "57", "64", "70", "75", "87", "90"}


def norm(h):
    return re.sub(r"[^a-z0-9]", "", h.lower())


def pick(cols, *cands, exclude=()):
    """Find a column whose normalized name contains all words of one candidate."""
    for cand in cands:
        parts = [norm(p) for p in cand.split()]
        for c in cols:
            n = norm(c)
            if all(p in n for p in parts) and not any(norm(x) in n for x in exclude):
                return c
    return None


def fetch_liquor(geo):
    raw = http_get(ABC_ZIP, timeout=180)
    zf = zipfile.ZipFile(io.BytesIO(raw))
    DEBUG["abc_zip_files"] = [(i.filename, i.file_size) for i in zf.infolist()]
    name = max((i for i in zf.infolist() if not i.is_dir()), key=lambda i: i.file_size).filename
    text = zf.read(name).decode("latin-1")
    lines = text.splitlines()
    DEBUG["abc_first_lines"] = [l[:600] for l in lines[:4]]
    # The header may not be on the first line; use the first line that looks like one.
    start = next((i for i, l in enumerate(lines[:20]) if re.search(r"(?i)city", l) and l.count(",") > 5), 0)
    reader = csv.DictReader(io.StringIO("\n".join(lines[start:])))
    cols = [c.strip() for c in (reader.fieldnames or [])]
    reader.fieldnames = cols
    DEBUG["abc_columns"] = cols
    log("ABC columns:", cols)

    c_city = pick(cols, "prem city", "premises city", "city", exclude=("mail",))
    c_addr = pick(cols, "prem addr 1", "prem addr", "premises address", "prem street", exclude=("mail", "2"))
    c_zip = pick(cols, "prem zip", "premises zip", "zip", exclude=("mail",))
    c_type = pick(cols, "license type", "lic type")
    c_status = pick(cols, "type status", "status")
    c_licapp = pick(cols, "lic or app", "licapp", "license or application")
    c_file = pick(cols, "file number", "file num", "license number")
    c_dba = pick(cols, "dba name", "dba")
    c_owner = pick(cols, "primary name", "primary owner", "owner")
    c_orig = pick(cols, "orig iss date", "original issue", "orig iss", "issue date")
    log("ABC column map:", dict(city=c_city, addr=c_addr, zip=c_zip, type=c_type, status=c_status,
                                licapp=c_licapp, file=c_file, dba=c_dba, owner=c_owner, orig=c_orig))
    if not (c_city and c_addr and c_type):
        raise RuntimeError("ABC export columns not recognized; see log for header")

    seen_path = os.path.join(STATE, "liquor_seen.json")
    seen = load_json(seen_path, None)
    first_run = seen is None
    seen = seen or {}
    today = NOW.strftime("%Y-%m-%d")
    issued_cutoff = NOW - timedelta(days=LIQUOR_ISSUED_DAYS)

    # Each business can hold several license types under one ABC file number; group them.
    groups, current = {}, set()
    for r in reader:
        if tidy(r.get(c_city)).upper() != "SANTA MONICA":
            continue
        ltype = tidy(r.get(c_type)).zfill(2)[-2:]
        if ltype not in ABC_TYPES:
            continue  # wholesalers, importers, distributors: not bars or shops
        status = tidy(r.get(c_status)).upper() if c_status else ""
        if any(x in status for x in ("SUREND", "REVOK", "CANCEL", "EXPIR")):
            continue
        licapp = tidy(r.get(c_licapp)).upper() if c_licapp else ""
        fileno = tidy(r.get(c_file)) if c_file else ""
        key = f"{fileno}-{ltype}"
        current.add(key)
        if key not in seen:
            seen[key] = "baseline" if first_run else today
        g = groups.setdefault(fileno or key, {"rows": [], "keys": []})
        g["rows"].append((r, ltype, status, licapp))
        g["keys"].append(key)

    new_cutoff = (NOW - timedelta(days=NEW_BUSINESS_DAYS)).strftime("%Y-%m-%d")
    items = []
    for fileno, g in groups.items():
        rows = g["rows"]
        types = sorted({lt for _, lt, _, _ in rows})
        statuses = {st for _, _, st, _ in rows}
        is_app = any(la.startswith("APP") for _, _, _, la in rows)
        new_app = is_app and any("PEND" in st for st in statuses)      # brand-new license application
        change_app = is_app and not new_app                             # application at an already-licensed spot
        origs = [parse_dt(r.get(c_orig)) for r, _, _, _ in rows if c_orig]
        origs = [o for o in origs if o]
        orig = max(origs) if origs else None
        recent = (not is_app) and orig is not None and orig >= issued_cutoff
        firsts = [seen[k] for k in g["keys"] if seen[k] != "baseline"]
        first_seen = min(firsts) if firsts else None
        newly_seen = first_seen is not None and first_seen >= new_cutoff
        if not (new_app or change_app or recent or newly_seen):
            continue

        r0 = rows[0][0]
        addr = tidy(r0.get(c_addr))
        zipc = tidy(r0.get(c_zip))[:5] if c_zip else ""
        ll = geo.lookup(f"{addr}, Santa Monica, CA {zipc}")
        dba = title_case(r0.get(c_dba)) if c_dba else ""
        owner = title_case(r0.get(c_owner)) if c_owner else ""

        if new_app:
            stage = "New application"
        elif change_app:
            stage = "Filing at existing spot"
        elif recent:
            stage = "Recently issued"
        else:
            stage = "Newly listed"
        t = parse_dt(first_seen) if first_seen else (orig if recent else None)
        undated = t is None
        t = t or NOW

        # lead with the most bar-relevant license type
        rank = ["48", "47", "70", "57", "64", "42", "41", "75", "40", "90", "87", "21", "20"]
        main_t = sorted(types, key=lambda x: rank.index(x) if x in rank else 99)[0]
        items.append({
            "id": f"abc-{fileno}",
            "cat": "liquor",
            "t": iso(t),
            "title": dba or owner or "Liquor license",
            "addr": title_case(addr),
            "lat": ll[0] if ll else None, "lng": ll[1] if ll else None,
            "d": {
                "stage": stage,
                "type": main_t,
                "type_desc": ABC_TYPES.get(main_t),
                "types": [f"{ABC_TYPES.get(x)} ({x})" for x in types],
                "on_sale": any(x in ON_SALE for x in types),
                "full_bar": any(x in ("47", "48", "57", "64", "70") for x in types),
                "status": ", ".join(sorted(statuses)),
                "owner": owner,
                "file": fileno,
                "undated": undated,
            },
        })

    seen = {k: v for k, v in seen.items() if k in current}
    save_json(seen_path, seen, pretty=True)
    return items


# ---------- liquor licenses (CA ABC export) ----------

ABC_TYPES = {
    "01": "Beer manufacturer", "02": "Winegrower", "20": "Off-sale beer & wine (store)",
    "21": "Off-sale general (liquor store)", "23": "Small brewery", "40": "On-sale beer",
    "41": "Beer & wine (restaurant)", "42": "Beer & wine (bar/tavern)",
    "47": "Full bar (restaurant)", "48": "Full bar (bar/nightclub)",
    "57": "Special on-sale general", "58": "Caterer", "59": "Beer & wine (seasonal)",
    "64": "Special on-sale general", "66": "Controlled access cabinet",
    "68": "Portable bar", "70": "On-sale general restrictive service (hotel)",
    "74": "Craft distiller", "75": "Brewpub", "77": "Event permit",
    "80": "Bed & breakfast (wine)", "86": "Instructional tasting", "87": "Neighborhood restricted",
    "90": "Music venue",
}
ON_SALE = {"40", "41", "42", "47", "48", "57", "64", "70", "75", "87", "90"}


def norm(h):
    return re.sub(r"[^a-z0-9]", "", h.lower())


def pick(cols, *cands, exclude=()):
    """Find a column whose normalized name contains all words of one candidate."""
    for cand in cands:
        parts = [norm(p) for p in cand.split()]
        for c in cols:
            n = norm(c)
            if all(p in n for p in parts) and not any(norm(x) in n for x in exclude):
                return c
    return None


def fetch_liquor(geo):
    raw = http_get(ABC_ZIP, timeout=180)
    zf = zipfile.ZipFile(io.BytesIO(raw))
    DEBUG["abc_zip_files"] = [(i.filename, i.file_size) for i in zf.infolist()]
    name = max((i for i in zf.infolist() if not i.is_dir()), key=lambda i: i.file_size).filename
    text = zf.read(name).decode("latin-1")
    lines = text.splitlines()
    DEBUG["abc_first_lines"] = [l[:600] for l in lines[:4]]
    # The header may not be on the first line; use the first line that looks like one.
    start = next((i for i, l in enumerate(lines[:20]) if re.search(r"(?i)city", l) and l.count(",") > 5), 0)
    reader = csv.DictReader(io.StringIO("\n".join(lines[start:])))
    cols = [c.strip() for c in (reader.fieldnames or [])]
    reader.fieldnames = cols
    DEBUG["abc_columns"] = cols
    log("ABC columns:", cols)

    c_city = pick(cols, "prem city", "premises city", "city", exclude=("mail",))
    c_addr = pick(cols, "prem addr 1", "prem addr", "premises address", "prem street", exclude=("mail", "2"))
    c_zip = pick(cols, "prem zip", "premises zip", "zip", exclude=("mail",))
    c_type = pick(cols, "license type", "lic type")
    c_status = pick(cols, "type status", "status")
    c_licapp = pick(cols, "lic or app", "licapp", "license or application")
    c_file = pick(cols, "file number", "file num", "license number")
    c_dba = pick(cols, "dba name", "dba")
    c_owner = pick(cols, "primary name", "primary owner", "owner")
    c_orig = pick(cols, "orig iss date", "original issue", "orig iss", "issue date")
    log("ABC column map:", dict(city=c_city, addr=c_addr, zip=c_zip, type=c_type, status=c_status,
                                licapp=c_licapp, file=c_file, dba=c_dba, owner=c_owner, orig=c_orig))
    if not (c_city and c_addr and c_type):
        raise RuntimeError("ABC export columns not recognized; see log for header")

    seen_path = os.path.join(STATE, "liquor_seen.json")
    seen = load_json(seen_path, None)
    first_run = seen is None
    seen = seen or {}
    today = NOW.strftime("%Y-%m-%d")
    issued_cutoff = NOW - timedelta(days=LIQUOR_ISSUED_DAYS)

    items, current = [], set()
    for r in reader:
        if tidy(r.get(c_city)).upper() != "SANTA MONICA":
            continue
        ltype = tidy(r.get(c_type)).zfill(2)[-2:]
        status = tidy(r.get(c_status)).upper() if c_status else ""
        licapp = tidy(r.get(c_licapp)).upper() if c_licapp else ""
        fileno = tidy(r.get(c_file)) if c_file else ""
        key = f"{fileno}-{ltype}"
        current.add(key)
        if key not in seen:
            seen[key] = "baseline" if first_run else today

        orig = parse_dt(r.get(c_orig)) if c_orig else None
        pending = licapp.startswith("APP") or "PEND" in status
        recent = orig is not None and orig >= issued_cutoff and not pending
        newly_seen = seen[key] not in ("baseline",) and seen[key] >= (NOW - timedelta(days=NEW_BUSINESS_DAYS)).strftime("%Y-%m-%d")
        if not (pending or recent or newly_seen):
            continue
        if status and any(x in status for x in ("SUREND", "REVOK", "CANCEL", "EXPIR")):
            continue

        addr = tidy(r.get(c_addr))
        zipc = tidy(r.get(c_zip))[:5] if c_zip else ""
        ll = geo.lookup(f"{addr}, Santa Monica, CA {zipc}")
        dba = title_case(r.get(c_dba)) if c_dba else ""
        owner = title_case(r.get(c_owner)) if c_owner else ""

        if pending:
            stage, t = "Application pending", (parse_dt(seen[key]) if seen[key] != "baseline" else orig)
        else:
            stage, t = "Recently issued", orig
        undated = t is None
        t = t or NOW

        items.append({
            "id": f"abc-{key}",
            "cat": "liquor",
            "t": iso(t),
            "title": dba or owner or "Liquor license",
            "addr": title_case(addr),
            "lat": ll[0] if ll else None, "lng": ll[1] if ll else None,
            "d": {
                "stage": stage,
                "type": ltype,
                "type_desc": ABC_TYPES.get(ltype, f"Type {ltype}"),
                "on_sale": ltype in ON_SALE,
                "full_bar": ltype in ("47", "48", "57", "64", "70"),
                "status": status,
                "owner": owner,
                "file": fileno,
                "undated": undated,
            },
        })

    seen = {k: v for k, v in seen.items() if k in current}
    save_json(seen_path, seen, pretty=True)
    return items


# ---------- main ----------

def main():
    os.makedirs(STATE, exist_ok=True)
    previous = load_json(OUT, {"items": [], "sources": {}})
    prev_by_cat = {}
    for it in previous.get("items", []):
        prev_by_cat.setdefault(it["cat"], []).append(it)

    geo = Geocoder()
    out_items, sources = [], {}

    jobs = [
        ("police", fetch_police),
        ("permit", fetch_permits),
        ("business", lambda: fetch_businesses(geo)),
        ("liquor", lambda: fetch_liquor(geo)),
    ]
    for cat, fn in jobs:
        try:
            items = fn()
            out_items.extend(items)
            sources[cat] = {"ok": True, "count": len(items), "updated": iso(NOW)}
            log(f"{cat}: {len(items)} items")
        except Exception as e:  # noqa: BLE001
            # keep the last good data for this source instead of blanking it
            kept = prev_by_cat.get(cat, [])
            out_items.extend(kept)
            old = previous.get("sources", {}).get(cat, {})
            sources[cat] = {"ok": False, "count": len(kept), "error": str(e)[:300],
                            "updated": old.get("updated")}
            log(f"{cat}: FAILED ({e}); kept {len(kept)} previous items")

    geo.save()
    DEBUG["generated_at"] = iso(NOW)
    DEBUG["sources"] = sources
    save_json(os.path.join(DATA, "debug.json"), DEBUG, pretty=True)
    out_items.sort(key=lambda x: x.get("t") or "", reverse=True)
    save_json(OUT, {"generated_at": iso(NOW), "sources": sources, "items": out_items})
    log(f"wrote {len(out_items)} items to {OUT}")
    if not any(s["ok"] for s in sources.values()):
        sys.exit(1)


if __name__ == "__main__":
    main()
