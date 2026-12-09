#!/usr/bin/env python3
"""dob_scan: find early-stage NYC mechanical / HVAC projects from NYC Open Data (DOB), stdlib only.

Sources (NYC Open Data, Socrata, no key needed):
  w9ak-ipjd  DOB NOW: Build - Job Application Filings   (filings, current system)
  ic3t-wcy2  DOB Job Application Filings                (legacy BIS filings)
  rbx6-tga4  DOB NOW: Build - Approved Permits          (work permits and permittee, current system)
  ipu4-2q9a  DOB Permit Issuance                        (work permits and permittee, legacy BIS)
  n9v6-gdp6  NY State Active Corporations (data.ny.gov) (owner entity lookup, `company` verb only)

Verbs:
  scan  recent mechanical filings matching equipment keywords, joined to permits, ranked by scope (whole
        building first, single apartment last), then cost, then recency. Stage is a column, not a filter.
        --scope filters by scope; --engineers rolls the rows up by engineer / applicant firm;
        --export csv writes a small recent-only CSV file.
  new   the same, diffed against a local state file: only NEW filings and STATUS CHANGES (daily run)
  building <address or BIN>  every filing and permit at one building, newest first (the manual "open the building
        in the DOB NOW portal" step), mechanical-systems (MS) filings marked
  company "<name>"  best-effort lookup of an owner entity in the NY State active corporations dataset (data.ny.gov)

Read-only. Python 3.8+. No third-party packages.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

__version__ = "0.2.0"

USER_AGENT = "nyc-dob-mechanical-filings/0.2"
BASE = "https://data.cityofnewyork.us/resource/%s.json"
DS_NOW_FILINGS = "w9ak-ipjd"
DS_BIS_FILINGS = "ic3t-wcy2"
DS_NOW_PERMITS = "rbx6-tga4"
DS_BIS_PERMITS = "ipu4-2q9a"
DS_NY_CORPS = "n9v6-gdp6"          # data.ny.gov: Active Corporations: Beginning 1800
BASE_NY = "https://data.ny.gov/resource/%s.json"
# Public DOB NOW portal (address / BIN search). Printed for the user to click; this script never fetches it.
PORTAL_URL = "https://a810-dobnow.nyc.gov/publish/Index.html#!/"

PAGE_SIZE = 1000
ID_BATCH = 40          # job numbers per permit lookup (keeps the URL short)
SLEEP_BETWEEN = 0.15   # seconds between requests; tests set this to 0
RETRIES = 4
TIMEOUT = 60
DEFAULT_STATE = os.path.join("~", ".nyc-dob-mechanical-filings", "seen.json")
STATE_KEEP_DAYS = 365
MAX_DAYS = 180         # fresh filings are the point; older ones only suit an engineer-partnership angle

# stage name -> priority (lower is better; sorted ascending)
STAGES = {
    "filed_open": 1,                    # filed, no approval, no permit, no contractor
    "approved_no_permit": 2,            # plans approved, no work permit yet
    "permitted_no_mech_contractor": 3,  # a work permit exists but no mechanical permittee is on record
    "permitted_contractor_named": 4,    # a mechanical permittee is on record (a column, not a filter; NOT lost)
    "completed": 8,                     # signed off / letter of completion (hidden by default)
    "withdrawn": 9,                     # withdrawn / revoked / denied / suspended (hidden by default)
}
HIDDEN_STAGES = ("completed", "withdrawn")

BOROUGHS = {
    "manhattan": "MANHATTAN", "mn": "MANHATTAN", "newyork": "MANHATTAN", "1": "MANHATTAN",
    "bronx": "BRONX", "bx": "BRONX", "2": "BRONX",
    "brooklyn": "BROOKLYN", "bk": "BROOKLYN", "3": "BROOKLYN",
    "queens": "QUEENS", "qn": "QUEENS", "4": "QUEENS",
    "statenisland": "STATEN ISLAND", "si": "STATEN ISLAND", "5": "STATEN ISLAND",
}


# ---------------------------------------------------------------------------------------------------------------
# network: one small fetch helper
# ---------------------------------------------------------------------------------------------------------------

class FetchError(RuntimeError):
    pass


def fetch_json(dataset, params):
    """GET one Socrata resource query and return the parsed JSON list. Retries with backoff on 429/5xx/network."""
    is_ny_state = dataset == DS_NY_CORPS
    url = (BASE_NY if is_ny_state else BASE) % dataset + "?" + urllib.parse.urlencode(params)
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    token = os.environ.get("NYC_OPEN_DATA_APP_TOKEN")
    if token and not is_ny_state:   # the NYC token is for the NYC host only
        headers["X-App-Token"] = token
    last = None
    for attempt in range(RETRIES):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                body = resp.read().decode("utf-8")
            data = json.loads(body)
            if isinstance(data, dict) and data.get("error"):
                raise FetchError("%s: %s" % (dataset, data.get("message") or data))
            return data
        except urllib.error.HTTPError as exc:
            last = "HTTP %s" % exc.code
            if exc.code not in (408, 425, 429, 500, 502, 503, 504):
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", "ignore")[:300]
                except Exception:
                    pass
                raise FetchError("%s: HTTP %s %s" % (dataset, exc.code, detail))
            retry_after = exc.headers.get("Retry-After") if exc.headers else None
            delay = float(retry_after) if retry_after and retry_after.isdigit() else None
        except (urllib.error.URLError, TimeoutError, ConnectionError, json.JSONDecodeError, OSError) as exc:
            last = str(exc)
            delay = None
        if attempt < RETRIES - 1:
            time.sleep(delay if delay is not None else (1.5 * (2 ** attempt)) + random.random())
    raise FetchError("%s: gave up after %d attempts (%s)" % (dataset, RETRIES, last))


def fetch_all(dataset, params, order, max_rows=20000):
    """Page through a Socrata query (stable $order). Returns (rows, truncated).

    truncated is True when max_rows was reached and the server still has more rows (one extra row is requested to
    tell an exact fit from a cut-off), so the caller can say the result is incomplete.
    """
    rows = []
    offset = 0
    while True:
        page = dict(params)
        page["$order"] = order
        page["$offset"] = offset
        if len(rows) >= max_rows:
            page["$limit"] = 1
            return rows, bool(fetch_json(dataset, page))
        page["$limit"] = min(PAGE_SIZE, max_rows - len(rows))
        chunk = fetch_json(dataset, page)
        rows.extend(chunk)
        if len(chunk) < page["$limit"]:
            return rows, False
        offset += len(chunk)
        if SLEEP_BETWEEN:
            time.sleep(SLEEP_BETWEEN)


def _today():
    return dt.date.today()


def q(value):
    """SoQL string literal."""
    return "'" + str(value).replace("'", "''") + "'"


# ---------------------------------------------------------------------------------------------------------------
# keywords
# ---------------------------------------------------------------------------------------------------------------

def _rx(pattern):
    return re.compile(pattern, re.I | re.S)


# label, local regex (case-insensitive), server-side LIKE fragments (upper-case, broad on purpose)
DEFAULT_TERMS = [
    ("PTAC", _rx(r"\bPTACs?\b"), ["PTAC"]),
    ("packaged terminal", _rx(r"\bpackaged?[\s\-]+terminal\b"), ["PACKAGED TERMINAL", "PACKAGE TERMINAL", "PACKAGED-TERMINAL"]),
    ("water source heat pump", _rx(r"\bwater[\s\-]*source[\s\-]+heat[\s\-]*pumps?\b|\bWSHPs?\b"),
     ["WATER SOURCE", "WATER-SOURCE", "WSHP"]),
    ("fan coil", _rx(r"\bfan[\s\-]*coils?\b|\bFCUs?\b"), ["FAN COIL", "FAN-COIL", "FANCOIL", "FCU"]),
    ("heat pump", _rx(r"\bheat[\s\-]*pumps?\b"), ["HEAT PUMP", "HEATPUMP", "HEAT-PUMP"]),
    ("VRF/VRV", _rx(r"\bV(RF|RV|FR)s?\b|\bvariable[\s\-]+refrigerant\b"),
     ["VRF", "VRV", "VFR", "VARIABLE REFRIGERANT"]),
    ("HVAC replacement",
     _rx(r"\b(hvac|air[\s\-]*condition\w*)\b.{0,60}\b(replac\w*|retrofit\w*|renew\w*)\b"
         r"|\b(replac\w*|retrofit\w*)\b.{0,60}\b(hvac|air[\s\-]*condition\w*)\b"),
     ["HVAC", "AIR CONDITION"]),
    ("mechanical upgrade",
     _rx(r"\bmechanical\b.{0,40}\b(upgrad\w*|replac\w*|modernization|retrofit\w*)\b"
         r"|\b(upgrad\w*|replac\w*)\b.{0,40}\bmechanical\b"),
     ["MECHANICAL"]),
    ("heating/cooling alteration",
     _rx(r"\b(heating|cooling)\b.{0,50}\b(alter\w*|replac\w*|upgrad\w*|install\w*|modif\w*)\b"
         r"|\b(alter\w*|replac\w*|upgrad\w*|install\w*)\b.{0,50}\b(heating|cooling)\b"),
     ["HEATING", "COOLING"]),
]


def build_terms(keywords):
    """[(label, regex, server_fragments)] for the default set, or for a user list (comma-separated)."""
    if not keywords:
        return list(DEFAULT_TERMS)
    out = []
    for raw in keywords:
        kw = raw.strip()
        if not kw:
            continue
        parts = [re.escape(p) for p in re.split(r"[\s\-/]+", kw) if p]
        regex = _rx(r"(?<![A-Za-z0-9])" + r"[\s\-/]*".join(parts) + r"(?![A-Za-z0-9])")
        out.append((kw, regex, [kw.upper()]))
    return out


def match_terms(description, terms):
    text = description or ""
    return [label for label, regex, _ in terms if regex.search(text)]


def fragment_variants(fragment):
    """A multi-word fragment as typed with a space, a hyphen and no separator ('FAN COIL', 'FAN-COIL', 'FANCOIL').

    The server-side LIKE is a literal match, so spacing variants in the free text would otherwise be missed; the local
    regex still decides what really matches.
    """
    words = [w for w in re.split(r"[\s\-/]+", fragment.strip()) if w]
    if len(words) < 2:
        return [fragment]
    return [" ".join(words), "-".join(words), "".join(words)]


def like_clause(field, terms):
    frags = []
    for _, _, fragments in terms:
        for frag in fragments:
            for variant in fragment_variants(frag):
                if variant not in frags:
                    frags.append(variant)
    return "(" + " OR ".join("upper(%s) like %s" % (field, q("%" + f + "%")) for f in frags) + ")"


# Free-text hints that equipment may already be chosen or is being matched to what exists.
EQUIPMENT_HINTS = [
    ("model number", re.compile(r"\bmodel\b|\b(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{2,}-[A-Z0-9\-]{2,}\b", re.I)),
    ("brand/make", _rx(r"\bbrand\b|\bmanufactur\w*|\bmake\s*(and|&|/)\s*model\b")),
    ("in kind", _rx(r"\bin[\s\-]*kind\b|\blike[\s\-]*for[\s\-]*like\b|\bin[\s\-]*place\s+replacement\b")),
    ("existing", _rx(r"\bexisting\b|\breplac\w*\s+existing\b|\bremov\w*\s+(of\s+)?(the\s+)?existing\b")),
    ("capacity", _rx(r"\b\d+(\.\d+)?\s*(tons?|btu\w*|mbh|cfm|hp|kw)\b")),
]
# a bare job-style token such as "NB220212918" or "M01237046-I1" is not a model number
_NOT_MODEL = re.compile(r"\b(NB|ALT|CO|SW|TR|PW|PC)[\s#\-]*\d+|\b[A-Z]\d{8}-[A-Z]\d\b|\bR-?\d{2,3}[A-Z]?\b", re.I)


def equipment_hints(description):
    text = description or ""
    cleaned = _NOT_MODEL.sub(" ", text)
    hints = []
    for label, regex in EQUIPMENT_HINTS:
        target = cleaned if label == "model number" else text
        if regex.search(target):
            hints.append(label)
    return hints


# ---------------------------------------------------------------------------------------------------------------
# scope: whole building / several units / one apartment
# ---------------------------------------------------------------------------------------------------------------

SCOPES = ("building", "multi-unit", "single-unit")
SCOPE_RANK = {"building": 0, "multi-unit": 1, "single-unit": 2}
SCOPE_FILTER = {"building": "building", "multi": "multi-unit", "single": "single-unit"}

# whole-building language: always building, even if an apartment is also named
_BUILDING_STRONG = _rx(
    r"\bbuilding[\s\-]*wide\b|\b(entire|whole|full)\s+building\b|\bthroughout\s+(the\s+)?building\b"
    r"|\b(all|every|each)\s+(of\s+the\s+)?(dwelling\s+|residential\s+)?(apartments?|units?|floors?|stories|"
    r"guest\s*rooms?|rooms)\b|\bguest[\s\-]*rooms?\b|\bhotel\b"
    r"|\bcentral\s+(plant|system|hvac|heating|cooling|air)\b")
# building-level equipment or areas: building scope unless a single apartment is named
_BUILDING_WEAK = _rx(
    r"\b(new\s+|existing\s+)?risers?\b|\broof[\s\-]*top\b|\bcooling\s+tower\b|\bchillers?\b|\bcommon\s+areas?\b|\blobby\b"
    r"|\bmechanical\s+room\b|\bboiler\s+(room|plant)\b|\bpenthouse\s+(mechanical|roof|level)\b")
# one apartment / condo / unit, named by number or letter ("apartment 7C", "apt PH4", "unit 12B")
_SINGLE_UNIT = _rx(
    r"\b(apt|apartment|unit|condo|condominium|duplex)\.?\s*#?\s*(no\.?\s*)?"
    r"(\d+[A-Z]{0,2}\b|[A-Z]{1,2}-?\d+[A-Z]?\b|PH-?\d{0,2}[A-Z]?\b|\d+\s*-\s*[A-Z0-9]+)"
    # "penthouse A" / "penthouse 2B" name a unit; "penthouse and ..." does not (a lone letter must be upper-case)
    r"|\bPH-?\d{1,2}[A-Z]?\b|\bpenthouse\s+(apartment\b|unit\b|\d{1,3}[A-Z]?\b|(?-i:[A-Z]\d{0,2}\b))"
    r"|\b(one|single|1)\s+(dwelling\s+)?(apartment|unit|condo)\b|\bresidential\s+unit\s+\w+\b")
# a commercial suite is not one apartment: it stays multi-unit unless the text says more
_SUITE = _rx(r"\bsuites?\.?\s*#?\s*(no\.?\s*)?\w+")
_FLOOR_RANGE = [
    re.compile(r"\bfloors?\s*(?:number\(?s?\)?\s*)?0*(\d+)\s*(?:to|thru|through|-)\s*0*(\d+)\b", re.I),
    re.compile(r"\b0*(\d+)(?:st|nd|rd|th)?\s*(?:to|thru|through|-)\s*0*(\d+)(?:st|nd|rd|th)?\s*floors?\b", re.I),
]
_COUNT_UNITS = re.compile(r"\b(\d{1,4})\s+(?:dwelling\s+|residential\s+)?(apartments|units|rooms|guest\s*rooms)\b", re.I)


def floor_span(text):
    """Number of distinct floors named in a floors text or description ('Floor Number(s) 2 through 17' -> 16)."""
    floors = set()
    for rx in _FLOOR_RANGE:
        for lo, hi in rx.findall(text or ""):
            lo, hi = int(lo), int(hi)
            if lo <= hi and hi - lo < 200:
                floors.update(range(lo, hi + 1))
    return len(floors)


_OWNER_SINGLE = re.compile(r"\b(condo|co-?op|tenant|individual)\b", re.I)
_OWNER_BUILDING = re.compile(r"\b(corporation|partnership|non-?profit)\b", re.I)


def classify_scope(description, floors_text="", dwelling_units=None, owner_type=""):
    """('building' | 'multi-unit' | 'single-unit', basis). Floors and the unit count are hints, the text decides.

    building:    whole-building language (building-wide, all units, guest rooms, hotel, risers, central plant), four
                 or more floors, or a unit count that is most of the building.
    single-unit: one named apartment, condo or unit ("apartment 7C", "apt PH4", "unit 12B").
    multi-unit:  several apartments or two to three floors, and anything with no scope hint at all.

    The owner type is a last-resort hint when the text says nothing: a condo-unit owner / co-op shareholder or an
    individual leans single-unit; a corporation or partnership on a large building spanning floors leans building.
    """
    text = description or ""
    strong = _BUILDING_STRONG.search(text)
    if strong:
        return "building", "description: %s" % _clean(strong.group(0)).lower()
    span = max(floor_span(floors_text), floor_span(text))
    if span >= 4:
        return "building", "%d floors" % span
    single = _SINGLE_UNIT.search(text)
    count = _COUNT_UNITS.search(text)
    if count and not single:
        n = int(count.group(1))
        if n >= 20 or (n >= 5 and dwelling_units and n / float(dwelling_units) >= 0.8):
            return "building", "%d %s" % (n, count.group(2).lower())
        if n >= 2:
            return "multi-unit", "%d %s" % (n, count.group(2).lower())
    if single:
        return "single-unit", "description: %s" % _clean(single.group(0)).lower()
    weak = _BUILDING_WEAK.search(text)
    if weak:
        return "building", "description: %s" % _clean(weak.group(0)).lower()
    suite = _SUITE.search(text)
    if suite:
        return "multi-unit", "description: %s (a suite, not one apartment)" % _clean(suite.group(0)).lower()
    if span >= 2:
        if _OWNER_BUILDING.search(owner_type or "") and (dwelling_units or 0) >= 20 and span >= 3:
            return "building", "owner type %s, %d floors, %d units" % (_clean(owner_type), span, dwelling_units)
        return "multi-unit", "%d floors" % span
    if re.search(r"\b(apartments|units|dwellings|rooms)\b", text, re.I):
        return "multi-unit", "description: several units"
    if _OWNER_SINGLE.search(owner_type or ""):
        return "single-unit", "owner type: %s" % _clean(owner_type)
    return "multi-unit", "no scope hint (default)"


# ---------------------------------------------------------------------------------------------------------------
# helpers: dates, cost, public owners
# ---------------------------------------------------------------------------------------------------------------

def parse_date(value):
    """ISO ('2026-12-01T00:00:00.000') or US ('12/01/2026') text to a date, or None."""
    if not value:
        return None
    text = str(value).strip()
    for fmt, size in (("%Y-%m-%d", 10), ("%m/%d/%Y", 10)):
        try:
            return dt.datetime.strptime(text[:size], fmt).date()
        except ValueError:
            continue
    return None


def iso(value):
    d = parse_date(value)
    return d.isoformat() if d else ""


def parse_cost(value):
    """'$29500.00' / '37850' / '' -> float or None. A zero is treated as unknown."""
    if value is None:
        return None
    text = re.sub(r"[^0-9.\-]", "", str(value))
    if not text or text in ("-", "."):
        return None
    try:
        number = float(text)
    except ValueError:
        return None
    return number if number > 0 else None


def month_patterns(since, today):
    """['MM/%/YYYY', ...] for every month between since and today (for LIKE on MM/DD/YYYY text)."""
    out = []
    year, month = since.year, since.month
    while (year, month) <= (today.year, today.month):
        out.append("%02d/%%/%d" % (month, year))
        month += 1
        if month > 12:
            year, month = year + 1, 1
    return out


PUBLIC_OWNER_TYPES = {
    "nyc agency", "nycha/hhc owned and operated", "nycha/hhc", "nycha", "hhc", "dcas", "doe", "hpd",
    "school construction authority", "other government owned and operated", "other gov't agency", "ny state",
}
PUBLIC_OWNER_NAME = re.compile(
    r"\bNYCHA\b|NEW YORK CITY HOUSING AUTH|\bSCA\b|SCHOOL CONSTRUCTION AUTH|\bCUNY\b|CITY UNIVERSITY OF NEW YORK"
    r"|\bDCAS\b|\bHHC\b|HEALTH\s*(\+|AND|&)\s*HOSPITALS|\bMTA\b|METROPOLITAN TRANSPORTATION AUTH|\bNYCTA\b"
    r"|PORT AUTHORITY|\bDASNY\b|DORMITORY AUTHORITY|\bHPD\b|HOUSING PRESERVATION|\bNYCEDC\b"
    r"|\bDEPARTMENT OF (EDUCATION|SANITATION|PARKS|CORRECTION|TRANSPORTATION|HOMELESS|ENVIRONMENTAL|CITYWIDE|DESIGN)"
    r"|\bDEPT\.? OF (EDUCATION|SANITATION|PARKS|CORRECTION|TRANSPORTATION)|\bBOARD OF EDUCATION\b"
    r"|CITY OF NEW YORK|\bNYC (DOE|DEPT|DEPARTMENT|AGENCY|FIRE|POLICE|PARKS)\b|STATE OF NEW YORK|\bNYS (OGS|OFFICE)\b"
    r"|\bFDNY\b|\bNYPD\b|\bBUILDING AUTHORITY\b",
    re.I,
)


def is_public_owner(owner, owner_type, city_owned=False):
    if city_owned:
        return True
    if (owner_type or "").strip().lower() in PUBLIC_OWNER_TYPES:
        return True
    return bool(PUBLIC_OWNER_NAME.search(owner or ""))


def _clean(value):
    return re.sub(r"\s+", " ", (value or "").strip())


def _to_int(value):
    try:
        return int(float(str(value).strip())) or None
    except (ValueError, TypeError):
        return None


def _real_name(value):
    return _clean(value).lower() not in ("", "not applicable", "n/a", "na", "none")


def base_job(job_number):
    """'M01320833-P2' -> 'M01320833': one building job carries several filings (-I1 initial, -P# plans, -S# subsequent)."""
    return re.sub(r"-[A-Z]\d+$", "", _clean(job_number))


def _suffix(job_number):
    """'M01237046-I1' -> 'I1' (initial), '-S2' (subsequent), '-P3' (post-approval amendment)."""
    m = re.search(r"-([A-Z]\d+)$", _clean(job_number))
    return m.group(1) if m else ""


def _person(first, last):
    return _clean("%s %s" % (first or "", last or ""))


def _join_nonempty(*parts, sep=" "):
    return sep.join(p for p in (_clean(x) for x in parts) if p)


# ---------------------------------------------------------------------------------------------------------------
# normalization
# ---------------------------------------------------------------------------------------------------------------

# DOB NOW filing_status buckets (anything else is an open, in-review status)
NOW_DEAD = {"filing withdrawn", "revoked", "ll 158-2017-denied", "intent to revoke",
            "intent to revoke - audit review in progress"}
NOW_CLOSED = {"co issued", "loc issued", "full demolition signed-off", "inspection complete",
              "pa certificate of operation issued", "ta certificate of operation issued"}
NOW_PERMITTED = {"permit entire", "permit issued", "permit entire - bc/dbc review",
                 "permit entire - bc/dbc review objections"}
NOW_APPROVED = {"approved", "paa approved"}

# legacy BIS job_status codes
BIS_DEAD = {"3"}
BIS_CLOSED = {"U", "X"}
BIS_PERMITTED = {"Q", "R"}
BIS_APPROVED = {"E", "K", "P"}

# permit_status values that mean the work permit was actually issued
NOW_PERMIT_ISSUED = {"permit issued", "signed-off"}
BIS_PERMIT_ISSUED = {"ISSUED", "RE-ISSUED", "SIGNED OFF"}


def status_bucket_now(status):
    s = _clean(status).lower()
    if s in NOW_DEAD:
        return "dead"
    if s in NOW_CLOSED:
        return "closed"
    if s in NOW_PERMITTED:
        return "permitted"
    if s in NOW_APPROVED:
        return "approved"
    return "open"


def status_bucket_bis(code, withdrawn=False):
    if withdrawn or code in BIS_DEAD:
        return "dead"
    if code in BIS_CLOSED:
        return "closed"
    if code in BIS_PERMITTED:
        return "permitted"
    if code in BIS_APPROVED:
        return "approved"
    return "open"


def normalize_now(row, terms):
    """One DOB NOW filing row -> the common record."""
    owner = _clean(row.get("owner_s_business_name"))
    if not owner or owner.lower() in ("not applicable", "n/a", "na", "none"):
        owner = _person(row.get("owner_first_name"), row.get("owner_last_name"))
    engineer = _person(row.get("applicant_first_name"), row.get("applicant_last_name"))
    title = _clean(row.get("applicant_professional_title"))
    status = _clean(row.get("filing_status"))
    bucket = status_bucket_now(status)
    approved = iso(row.get("approved_date"))
    first_permit = iso(row.get("first_permit_date"))
    description = _clean(row.get("job_description"))
    floors = _clean(row.get("work_on_floor"))
    units = _to_int(row.get("proposed_dwelling_units")) or _to_int(row.get("existing_dwelling_units"))
    scope, scope_basis = classify_scope(description, floors, units, row.get("owner_type"))
    rec = {
        "source": "dob_now",
        "job_id": _clean(row.get("job_filing_number")),
        "address": _join_nonempty(row.get("house_no"), row.get("street_name")),
        "borough": _clean(row.get("borough")).upper(),
        "bin": _clean(row.get("bin")),
        "bbl": _clean(row.get("bbl")),
        "job_type": _clean(row.get("job_type")),
        "filing_date": iso(row.get("filing_date")),
        "status": status,
        "status_date": iso(row.get("current_status_date")),
        "approved_date": approved,
        "first_permit_date": first_permit,
        "cost": parse_cost(row.get("initial_cost")),
        "owner": owner,
        "owner_type": _clean(row.get("owner_type")),
        "engineer": _join_nonempty(engineer, "(%s)" % title if title else ""),
        "engineer_firm": _clean(row.get("applicant_business_name")),
        "filing_rep": _clean(row.get("filing_representative_business_name")),
        "applicant_name": engineer,
        "applicant_title": title,
        "applicant_license": _clean(row.get("applicant_license")),
        "applicant_address": _join_nonempty(row.get("applicant_street_name"), row.get("city"), row.get("state"),
                                            row.get("zip"), sep=", "),
        "owner_business": _clean(row.get("owner_s_business_name")) if _real_name(row.get("owner_s_business_name")) else "",
        "work_on_floor": floors,
        "existing_dwelling_units": _to_int(row.get("existing_dwelling_units")),
        "proposed_dwelling_units": _to_int(row.get("proposed_dwelling_units")),
        "scope": scope,
        "scope_basis": scope_basis,
        "portal_url": PORTAL_URL,
        "equipment": None,   # TODO: unit counts live only in the DOB NOW portal's Equipment Specification Table
        "base_job": base_job(row.get("job_filing_number")),
        "mechanical_scope": ("mechanical_systems_work_type_" not in row
                             or _clean(row.get("mechanical_systems_work_type_")).upper() == "YES"),
        "filing_suffix": _suffix(row.get("job_filing_number")),
        "description": description,
        "matched_terms": match_terms(description, terms),
        "equipment_hints": equipment_hints(description),
        "_bucket": bucket,
        "_join_key": _clean(row.get("job_filing_number")),
        "_public": is_public_owner(owner, row.get("owner_type")),
    }
    rec["plans_approved"] = bool(approved) or bucket in ("approved", "permitted", "closed")
    rec["work_permit_issued"] = bool(first_permit) or bucket in ("permitted", "closed")
    return rec


def normalize_bis(row, terms):
    """One legacy BIS job application row -> the common record."""
    owner = _clean(row.get("owner_s_business_name"))
    if not owner:
        owner = _person(row.get("owner_s_first_name"), row.get("owner_s_last_name"))
    engineer = _person(row.get("applicant_s_first_name"), row.get("applicant_s_last_name"))
    title = _clean(row.get("applicant_professional_title"))
    code = _clean(row.get("job_status")).upper()
    descr_status = _clean(row.get("job_status_descrp"))
    withdrawn = _clean(row.get("withdrawal_flag")) in ("1", "Y", "y")
    bucket = status_bucket_bis(code, withdrawn)
    job = _clean(row.get("job__"))
    doc = _clean(row.get("doc__"))
    approved = iso(row.get("approved"))
    fully_permitted = iso(row.get("fully_permitted"))
    description = _clean(row.get("job_description"))
    scope, scope_basis = classify_scope(description)
    rec = {
        "source": "dob_bis",
        "job_id": "%s-%s" % (job, doc) if doc else job,
        "address": _join_nonempty(row.get("house__"), row.get("street_name")),
        "borough": _clean(row.get("borough")).upper(),
        "bin": _clean(row.get("bin__")),
        "bbl": _clean(row.get("bbl")),
        "job_type": _clean(row.get("job_type")),
        "filing_date": iso(row.get("pre__filing_date")),
        "status": descr_status or code,
        "status_date": iso(row.get("latest_action_date")),
        "approved_date": approved,
        "first_permit_date": fully_permitted,
        "cost": parse_cost(row.get("initial_cost")),
        "owner": owner,
        "owner_type": _clean(row.get("owner_type")),
        "engineer": _join_nonempty(engineer, "(%s)" % title if title else ""),
        "engineer_firm": "",
        "filing_rep": "",
        "applicant_name": engineer,
        "applicant_title": title,
        "applicant_license": _clean(row.get("applicant_license__")),
        "applicant_address": "",
        "owner_business": _clean(row.get("owner_s_business_name")) if _real_name(row.get("owner_s_business_name")) else "",
        "work_on_floor": "",
        "existing_dwelling_units": None,
        "proposed_dwelling_units": None,
        "scope": scope,
        "scope_basis": scope_basis,
        "portal_url": PORTAL_URL,
        "equipment": None,
        "base_job": _clean(row.get("job__")),
        "mechanical_scope": "mechanical" not in row or _clean(row.get("mechanical")).upper() == "X",
        "filing_suffix": "",
        "description": description,
        "matched_terms": match_terms(description, terms),
        "equipment_hints": equipment_hints(description),
        "_bucket": bucket,
        "_join_key": job,
        "_doc": doc,
        "_public": is_public_owner(owner, row.get("owner_type"), _clean(row.get("city_owned")).upper() == "Y"),
    }
    rec["plans_approved"] = bool(approved) or bucket in ("approved", "permitted", "closed")
    rec["work_permit_issued"] = bool(fully_permitted) or bucket in ("permitted", "closed")
    return rec


# ---------------------------------------------------------------------------------------------------------------
# permits
# ---------------------------------------------------------------------------------------------------------------

def normalize_now_permit(row):
    work_type = _clean(row.get("work_type"))
    status = _clean(row.get("permit_status"))
    return {
        "key": _clean(row.get("job_filing_number")),
        "doc": "",
        "kind": "mechanical" if (work_type.lower() in ("mechanical systems", "boiler equipment")
                                 or _clean(row.get("work_permit")).upper().endswith("-MS")) else "other",
        "work_type": work_type,
        "boiler": work_type.lower() == "boiler equipment",
        "permittee": _clean(row.get("applicant_business_name")),
        "license_type": _clean(row.get("permittee_s_license_type")).upper(),
        "issued": iso(row.get("issued_date")),
        "status": status,
        "is_issued": status.lower() in NOW_PERMIT_ISSUED,
        "seq": _clean(row.get("work_permit")),   # tiebreaker for permits issued on the same day
        "permit_id": _clean(row.get("work_permit")),
        "bin": _clean(row.get("bin")),
        "phone": "",
    }


def normalize_bis_permit(row):
    ptype = _clean(row.get("permit_type")).upper()
    sub = _clean(row.get("permit_subtype")).upper()
    mech = ptype == "EW" and sub == "MH"
    status = _clean(row.get("permit_status"))
    return {
        "key": _clean(row.get("job__")),
        "doc": _clean(row.get("job_doc___")),
        "kind": "mechanical" if mech else "other",
        "work_type": "%s/%s" % (ptype, sub) if sub else ptype,
        "boiler": False,
        "permittee": _clean(row.get("permittee_s_business_name")),
        "license_type": _clean(row.get("permittee_s_license_type")).upper(),
        "issued": iso(row.get("issuance_date")),
        "status": status,
        "is_issued": status.upper() in BIS_PERMIT_ISSUED,   # IN PROCESS and REVOKED are not issued
        "seq": _clean(row.get("permit_sequence__")).zfill(6),
        "permit_id": "%s %s" % (ptype, _clean(row.get("permit_si_no")) or _clean(row.get("permit_sequence__"))),
        "bin": _clean(row.get("bin__")),
        "phone": _clean(row.get("permittee_s_phone__")),
    }


def _in_clause(field, values):
    return "%s in (%s)" % (field, ",".join(q(v) for v in values))


def fetch_permits(records, max_rows=20000):
    """Return ({join_key: [permit, ...]} for each source, error text or ''). Never raises."""
    now_keys = sorted({r["_join_key"] for r in records if r["source"] == "dob_now" and r["_join_key"]})
    bis_keys = sorted({r["_join_key"] for r in records if r["source"] == "dob_bis" and r["_join_key"]})
    out = {"dob_now": {}, "dob_bis": {}}
    errors = []
    for source, keys, dataset, field, norm, order in (
        ("dob_now", now_keys, DS_NOW_PERMITS, "job_filing_number", normalize_now_permit, "job_filing_number"),
        ("dob_bis", bis_keys, DS_BIS_PERMITS, "job__", normalize_bis_permit, "job__, permit_sequence__"),
    ):
        for i in range(0, len(keys), ID_BATCH):
            batch = keys[i:i + ID_BATCH]
            try:
                rows, truncated = fetch_all(dataset, {"$where": _in_clause(field, batch)}, order, max_rows)
            except FetchError as exc:
                errors.append(str(exc))
                continue
            if truncated:
                errors.append("%s: permit rows truncated at --max-rows %d" % (dataset, max_rows))
            for row in rows:
                p = norm(row)
                if p["key"]:
                    out[source].setdefault(p["key"], []).append(p)
            if SLEEP_BETWEEN:
                time.sleep(SLEEP_BETWEEN)
    return out, "; ".join(errors)


# ---------------------------------------------------------------------------------------------------------------
# stage classification
# ---------------------------------------------------------------------------------------------------------------

def attach_permits(rec, permits, lookup_failed=False):
    """Fill in the permit/contractor answers, the stage and the verify flag on a normalized record."""
    permits = list(permits or [])
    # only issued permits count (a legacy permit that is IN PROCESS or REVOKED is not an issued work permit)
    permits = [p for p in permits if p.get("is_issued", True)]
    related = []
    if rec["source"] == "dob_bis" and rec.get("_doc"):
        # a permit on a different document of the same job is a hint, never this filing's answer
        related = [p for p in permits if p["kind"] == "mechanical" and p["permittee"] and p["doc"] != rec["_doc"]]
        permits = [p for p in permits if not p["doc"] or p["doc"] == rec["_doc"]]
    mech = [p for p in permits if p["kind"] == "mechanical" and p["permittee"]]
    # the general contractor is never read off a mechanical permit
    gc = [p for p in permits if p["kind"] != "mechanical" and p["permittee"]
          and (p["license_type"] == "GC" or p["work_type"].lower() == "general construction")]
    order = lambda p: (p["issued"] or "", p.get("seq", ""))
    mech.sort(key=order, reverse=True)
    gc.sort(key=order, reverse=True)
    related.sort(key=order, reverse=True)

    rec["permits_found"] = len(permits)
    rec["related_mechanical_contractor"] = related[0]["permittee"] if related else ""
    rec["related_mechanical_doc"] = related[0]["doc"] if related else ""
    rec["mechanical_contractor"] = mech[0]["permittee"] if mech else ""
    rec["mechanical_contractor_license"] = mech[0]["license_type"] if mech else ""
    rec["mechanical_permit_date"] = mech[0]["issued"] if mech else ""
    rec["general_contractor"] = gc[0]["permittee"] if gc else ""
    rec["general_contractor_permit_date"] = gc[0]["issued"] if gc else ""
    rec["gc_named"] = bool(gc)
    rec["mech_contractor_named"] = bool(mech)
    if permits:
        rec["work_permit_issued"] = True

    bucket = rec["_bucket"]
    if bucket == "dead":
        stage = "withdrawn"
    elif bucket == "closed":
        stage = "completed"
    elif rec["mech_contractor_named"]:
        stage = "permitted_contractor_named"
    elif rec["work_permit_issued"]:
        stage = "permitted_no_mech_contractor"
    elif rec["plans_approved"]:
        stage = "approved_no_permit"
    else:
        stage = "filed_open"
    rec["stage"] = stage
    rec["stage_priority"] = STAGES[stage]

    reasons = []
    if rec["mech_contractor_named"]:
        reasons.append("mechanical permittee on record; equipment procurement status unknown "
                       "(may still be open to a supplier or substitution)")
    elif rec["work_permit_issued"]:
        reasons.append("work permit issued but no mechanical permittee found; "
                       "contractor award and equipment buy cannot be determined")
    if mech and mech[0].get("boiler"):
        reasons.append("the mechanical permittee is on a Boiler Equipment permit; it may not cover the HVAC equipment")
    if rec["related_mechanical_contractor"]:
        reasons.append("a mechanical permit on another document of this job (%s) names %s; related, not counted"
                       % (rec["related_mechanical_doc"], rec["related_mechanical_contractor"]))
    if rec["equipment_hints"]:
        reasons.append("description hints equipment may be chosen or like-for-like (%s)"
                       % ", ".join(rec["equipment_hints"]))
    if lookup_failed:
        reasons.append("permit lookup failed; contractor status unknown")
    rec["verify"] = bool(reasons)
    rec["verify_reasons"] = reasons
    return rec


_SUFFIX_KIND = {"I": "initial", "P": "post-approval amendment", "S": "subsequent"}


def filing_summary(rec):
    """One line item of a job's filing list (a job can carry an initial filing plus amendments and subsequent filings)."""
    suffix = rec.get("filing_suffix") or ""
    kind = _SUFFIX_KIND.get(suffix[:1], "") if suffix else ("document " + rec["_doc"] if rec.get("_doc") else "")
    return {"job_filing_number": rec["job_id"], "suffix": suffix, "kind": kind, "status": rec["status"],
            "stage": rec["stage"], "filing_date": rec["filing_date"], "status_date": rec["status_date"],
            "cost": rec["cost"], "mechanical_systems": rec.get("mechanical_scope", True)}


def group_jobs(records):
    """One row per building job: filings that share a base job number (-I1, -P2, -S1 ...) are merged.

    The row shows the furthest-along live filing (so a permitted job stays visible as permitted), the union of the
    matched terms, the largest known cost, and `filings`, every filing with its own verbatim status, newest first.
    """
    groups = {}
    for rec in records:
        groups.setdefault((rec["source"], rec.get("base_job") or rec["job_id"]), []).append(rec)
    out = []
    for members in groups.values():
        def pick(r):
            hidden = r["stage_priority"] >= 8
            return (not hidden, r["stage_priority"] if not hidden else -r["stage_priority"], r["status_date"], r["job_id"])
        rep = dict(max(members, key=pick))
        terms = []
        for m in members:
            terms.extend(t for t in m["matched_terms"] if t not in terms)
        rep["matched_terms"] = terms
        costs = [m["cost"] for m in members if m["cost"] is not None]
        rep["cost"] = rep["cost"] if rep["cost"] is not None else (max(costs) if costs else None)
        for m in members:
            if not rep.get("gc_named") and m.get("gc_named"):
                rep["gc_named"] = True
                rep["general_contractor"] = m["general_contractor"]
                rep["general_contractor_permit_date"] = m["general_contractor_permit_date"]
        views = sorted((filing_summary(m) for m in members), key=lambda f: (f["filing_date"], f["job_filing_number"]), reverse=True)
        rep["filings"] = views
        rep["filing_count"] = len(views)
        out.append(rep)
    return out


def sort_key(rec):
    """Scope first (whole building, then several units, then one apartment), then cost, then recency.

    Stage is informational: it only breaks a tie, so a permitted job is not pushed below a filed one.
    """
    cost = rec["cost"] if rec["cost"] is not None else -1.0
    latest = parse_date(rec.get("filing_date")) or parse_date(rec.get("status_date")) or dt.date.min
    return (SCOPE_RANK.get(rec.get("scope"), 1), -cost, -latest.toordinal(), rec["stage_priority"],
            rec["borough"], rec["address"])


def public_record(rec):
    """Drop the internal underscore fields; keep a stable column order."""
    # contact columns (applicant first, then owner, then filing representative) are ready to paste into a contact lookup
    order = ["source", "job_id", "scope", "stage", "stage_priority", "verify", "verify_reasons",
             "address", "borough", "bin", "bbl", "job_type", "filing_suffix", "filing_date", "status", "status_date",
             "approved_date", "first_permit_date", "cost",
             "applicant_name", "applicant_title", "applicant_license", "applicant_business", "applicant_address",
             "owner_business", "owner", "owner_type", "filing_representative",
             "scope_basis", "work_on_floor", "existing_dwelling_units", "proposed_dwelling_units", "base_job",
             "filing_count", "filings", "portal_url", "equipment", "matched_terms", "equipment_hints", "plans_approved", "work_permit_issued",
             "gc_named", "general_contractor", "general_contractor_permit_date", "mech_contractor_named",
             "mechanical_contractor", "mechanical_contractor_license", "mechanical_permit_date",
             "related_mechanical_contractor", "permits_found", "description"]
    view = dict(rec, applicant_business=rec.get("engineer_firm", ""), filing_representative=rec.get("filing_rep", ""))
    out = {k: view[k] for k in order if k in view}
    for k in ("change", "change_filings", "previous_status", "previous_stage"):
        if k in rec:
            out[k] = rec[k]
    return out


# ---------------------------------------------------------------------------------------------------------------
# collecting filings
# ---------------------------------------------------------------------------------------------------------------

def parse_boroughs(text):
    if not text:
        return []
    out = []
    for part in re.split(r"[,;]", text):
        key = re.sub(r"[\s_\-\.]", "", part.lower())
        if not key:
            continue
        if key in ("all", "any", "nyc", "citywide"):
            return []
        if key not in BOROUGHS:
            raise SystemExit("error: unknown borough %r (use manhattan, bronx, brooklyn, queens, staten island, or all)" % part)
        if BOROUGHS[key] not in out:
            out.append(BOROUGHS[key])
    return out


def collect_now(since, terms, boroughs, basis, max_rows, until=None):
    stamp = since.isoformat() + "T00:00:00"
    end = (until + dt.timedelta(days=1)).isoformat() + "T00:00:00" if until else ""
    if basis == "filed":
        date_clause = "filing_date >= %s" % q(stamp)
        if end:
            date_clause += " AND filing_date < %s" % q(end)
    else:
        date_clause = "(filing_date >= %s OR current_status_date >= %s)" % (q(stamp), q(stamp))
        if end:
            date_clause = "(filing_date >= %s AND filing_date < %s) OR (current_status_date >= %s AND current_status_date < %s)" % (
                q(stamp), q(end), q(stamp), q(end))
            date_clause = "(%s)" % date_clause
    where = ["mechanical_systems_work_type_='YES'", date_clause, like_clause("job_description", terms)]
    if boroughs:
        where.append("upper(borough) in (%s)" % ",".join(q(b) for b in boroughs))
    return fetch_all(DS_NOW_FILINGS, {"$where": " AND ".join(where)}, "job_filing_number", max_rows)   # (rows, truncated)


def collect_bis(since, today, terms, boroughs, basis, max_rows, until=None):
    field = "pre__filing_date" if basis == "filed" else "latest_action_date"
    months = " OR ".join("%s like %s" % (field, q(m)) for m in month_patterns(since, until or today))
    where = ["mechanical='X'", "(%s)" % months, like_clause("job_description", terms)]
    if boroughs:
        where.append("upper(borough) in (%s)" % ",".join(q(b) for b in boroughs))
    rows, truncated = fetch_all(DS_BIS_FILINGS, {"$where": " AND ".join(where)}, "job__, doc__", max_rows)
    # the text dates cannot be compared on the server, so the window is applied here
    return [r for r in rows if since <= (parse_date(r.get(field)) or dt.date.min) <= (until or dt.date.max)], truncated


def resolve_window(args, today):
    """(since, until). --since / --until (YYYY-MM-DD) replace --days; until is None for 'up to today'."""
    since = getattr(args, "since", None)
    until = getattr(args, "until", None)
    if since is None:
        since = (until or today) - dt.timedelta(days=args.days)   # --until alone: the window is --days long, ending there
    if since > (until or today):
        raise SystemExit("error: --since %s is after the end of the window (%s)" % (since, until or today))
    return since, until


def address_matches(want, address):
    """Exact house number and whole street words: '50 W 36th St' matches '50 WEST 36 STREET', never '150 ...'.

    With a house number the street words must start the record's street (so '50 W 36' still finds the street); with no
    house number the typed words must appear in the address as whole words, in order.
    """
    house, street = split_address(want)
    have = norm_address(address).split()
    if house:
        return bool(have) and have[0] == house and have[1:1 + len(street)] == street
    words = norm_address(want).split()
    return bool(words) and any(have[i:i + len(words)] == words for i in range(len(have) - len(words) + 1))


def name_matches(needle, haystacks):
    """Case-insensitive 'contains' on punctuation-light text; a comma list matches if any item does."""
    flat = lambda t: re.sub(r"[^A-Z0-9]+", " ", (t or "").upper()).strip()
    texts = [flat(h) for h in haystacks if h]
    for item in (n for n in (flat(x) for x in str(needle).split(",")) if n):
        if any(item in t for t in texts):
            return True
    return False


def build_records(args, today=None, warnings=None, health=None):
    """Fetch, normalize, filter, join permits, classify, sort. Returns (records, warnings).

    health (optional dict) is filled with why the result may be incomplete: "incomplete" (a filings source failed or
    was cut off at --max-rows, or the permit lookup failed) and "no_permits" (the permit join was skipped), each a
    list of short reasons. `new` uses it to decide whether the seen-state may be saved.
    """
    today = today or _today()
    warnings = warnings if warnings is not None else []
    health = health if health is not None else {}
    health.setdefault("incomplete", [])
    health.setdefault("no_permits", [])
    since, until = resolve_window(args, today)
    if (today - since).days > MAX_DAYS:
        warnings.append("the window starts more than %d days ago: old filings are mostly past the buying stage and "
                        "only suit an engineer-partnership angle (--engineers); large windows may hit --max-rows"
                        % MAX_DAYS)
    terms = build_terms(args.keyword_list)
    boroughs = parse_boroughs(args.borough)
    records = []
    for name, loader, norm in (
        ("DOB NOW", lambda: collect_now(since, terms, boroughs, args.basis, args.max_rows, until), normalize_now),
        ("DOB BIS", lambda: collect_bis(since, today, terms, boroughs, args.basis, args.max_rows, until), normalize_bis),
    ):
        try:
            rows, truncated = loader()
        except FetchError as exc:
            warnings.append("%s filings unavailable: %s" % (name, exc))
            health["incomplete"].append("%s filings unavailable" % name)
            continue
        if truncated:
            warnings.append("%s filings truncated at --max-rows %d: the result is incomplete; raise --max-rows or "
                            "narrow --days/--borough" % (name, args.max_rows))
            health["incomplete"].append("%s filings truncated" % name)
        for row in rows:
            rec = norm(row, terms)
            if rec["matched_terms"] and rec["job_id"] and rec["mechanical_scope"]:   # mechanical-systems (MS) part only
                records.append(rec)

    seen = set()
    unique = []
    for rec in records:
        k = (rec["source"], rec["job_id"])
        if k not in seen:
            seen.add(k)
            unique.append(rec)
    records = unique

    if not args.include_public:
        records = [r for r in records if not r["_public"]]
    if args.min_cost:
        records = [r for r in records if r["cost"] is None or r["cost"] >= args.min_cost]
    if getattr(args, "max_cost", 0):
        records = [r for r in records if r["cost"] is None or r["cost"] <= args.max_cost]
    for needle, fields in ((getattr(args, "owner", ""), ("owner", "owner_business")),
                           (getattr(args, "applicant", ""), ("applicant_name", "engineer_firm", "applicant_license"))):
        if needle:
            records = [r for r in records if name_matches(needle, [r.get(f, "") for f in fields])]
    if getattr(args, "address", ""):
        records = [r for r in records if address_matches(args.address, r["address"])]

    permits, error, lookup_failed = {"dob_now": {}, "dob_bis": {}}, "", False
    if args.no_permits:
        health["no_permits"].append("--no-permits")
    elif records:
        permits, error = fetch_permits(records, args.max_rows)
        if error:
            warnings.append("permit lookup problem: %s" % error)
            health["incomplete"].append("permit lookup failed")
            lookup_failed = True
    for rec in records:
        attach_permits(rec, permits[rec["source"]].get(rec["_join_key"], []), lookup_failed or args.no_permits)

    if not args.include_closed:
        records = [r for r in records if r["stage"] not in HIDDEN_STAGES]
    records = group_jobs(records)
    wanted = SCOPE_FILTER.get(getattr(args, "scope", "") or "")
    if wanted:
        records = [r for r in records if r["scope"] == wanted]
    records.sort(key=sort_key)
    return records, warnings


# ---------------------------------------------------------------------------------------------------------------
# state (new)
# ---------------------------------------------------------------------------------------------------------------

STATE_VERSION = 2


def load_state(path):
    path = os.path.expanduser(path)
    if not os.path.exists(path):
        return {"version": STATE_VERSION, "seen": {}}, False
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        raise SystemExit("error: cannot read state file %s (%s). Fix or delete it." % (path, exc))
    if not isinstance(data, dict) or not isinstance(data.get("seen"), dict):
        raise SystemExit("error: state file %s is not a seen-state file. Fix or delete it." % path)
    version = data.get("version", 1)
    if not isinstance(version, int) or version > STATE_VERSION:
        raise SystemExit("error: state file %s has version %r, newer than this dob_scan understands (%d). "
                         "Upgrade dob_scan or delete the file." % (path, version, STATE_VERSION))
    return data, True


def save_state(path, state):
    path = os.path.expanduser(path)
    folder = os.path.dirname(path)
    if folder:
        os.makedirs(folder, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh, indent=1, sort_keys=True)
        fh.write("\n")
    os.replace(tmp, path)


def filing_key(source, job_filing_number):
    return "%s:%s" % (source, job_filing_number)


def state_key(rec):
    """The seen-state key of one filing: 'source:job_filing_number' (the same key 0.1 state files use)."""
    return filing_key(rec["source"], rec["job_id"])


def _filings_of(rec):
    """[(job_filing_number, status, stage)] for a grouped job row, or the record itself when it is a single filing."""
    if rec.get("filings"):
        return [(f["job_filing_number"], f["status"], f["stage"]) for f in rec["filings"]]
    return [(rec["job_id"], rec["status"], rec["stage"])]


def diff_against_state(records, state, today=None, limit=0):
    """Return (reported, new_state). reported = job rows flagged change=NEW or STATUS_CHANGE (original order).

    State is kept per filing ('source:job_filing_number'), so which filing happens to represent a job in a given
    window never matters. A job is NEW when any of its filings is new and STATUS_CHANGE when any filing's status or
    stage changed; `change_filings` says which filing and, for a change, what it was before. Only filings in the
    current result are compared, so a filing outside the window is neither new nor changed.

    State version 1 (0.1) used the same per-filing keys and is read as is; a job-keyed entry ('source:base_job',
    written by an early 0.2 build) is adopted silently by the job's filings. The new state is always version 2.

    With limit > 0 at most that many jobs are reported, and only those jobs are written to the new state: a job with a
    new or changed filing past the limit keeps its old entries, so the next run reports it.
    """
    today = today or _today()
    stamp = today.isoformat()
    seen = dict(state.get("seen", {}))
    old_version = state.get("version", 1)
    reported = []
    for rec in records:
        source = rec["source"]
        base_key = filing_key(source, rec.get("base_job") or rec["job_id"])
        legacy = seen.get(base_key)
        updates, changes = {}, []
        adopted = False
        for number, status, stage in _filings_of(rec):
            key = filing_key(source, number)
            prev = seen.get(key)
            if prev is None and legacy is not None and key != base_key:
                prev = {"status": status, "stage": stage, "first_seen": legacy.get("first_seen", stamp)}
                adopted = True
            if prev is None:
                changes.append({"job_filing_number": number, "change": "NEW"})
                first = stamp
            else:
                first = prev.get("first_seen", stamp)
                if prev.get("status") != status or prev.get("stage") != stage:
                    changes.append({"job_filing_number": number, "change": "STATUS_CHANGE",
                                    "previous_status": prev.get("status", ""), "previous_stage": prev.get("stage", ""),
                                    "status": status, "stage": stage})
            updates[key] = {"status": status, "stage": stage, "address": rec["address"],
                            "first_seen": first, "last_seen": stamp}
        if changes and limit and len(reported) >= limit:
            continue
        seen.update(updates)
        if adopted:
            seen.pop(base_key, None)
        if changes:
            rec["change"] = "NEW" if any(c["change"] == "NEW" for c in changes) else "STATUS_CHANGE"
            rec["change_filings"] = changes
            first_change = next((c for c in changes if c["change"] == "STATUS_CHANGE"), None)
            if rec["change"] == "STATUS_CHANGE":
                rec["previous_status"] = first_change["previous_status"]
                rec["previous_stage"] = first_change["previous_stage"]
            reported.append(rec)
    cutoff = (today - dt.timedelta(days=STATE_KEEP_DAYS)).isoformat()
    seen = {k: v for k, v in seen.items() if v.get("last_seen", "9999") >= cutoff}
    new_state = {"version": STATE_VERSION, "updated": stamp, "seen": seen}
    if isinstance(old_version, int) and old_version < STATE_VERSION and state.get("seen"):
        new_state["migrated_from"] = old_version
    return reported, new_state


# ---------------------------------------------------------------------------------------------------------------
# engineers rollup (relationship outreach)
# ---------------------------------------------------------------------------------------------------------------

def rollup_engineers(records):
    """One row per engineer / applicant firm: job count, latest filing, total known cost, scope mix. Biggest first."""
    groups = {}
    for rec in records:
        firm = rec.get("engineer_firm") or ""
        name = rec.get("applicant_name") or ""
        lic = rec.get("applicant_license") or ""
        if not (firm or name):
            continue
        key = ("firm", re.sub(r"[^A-Z0-9]+", " ", re.sub(r"[.']", "", firm.upper())).strip()) if firm else ("person", name.upper(), lic)
        g = groups.setdefault(key, {"applicant_business": firm, "applicants": {}, "jobs": 0, "latest_filing": "",
                                    "total_cost": 0.0, "building_jobs": 0, "multi_unit_jobs": 0,
                                    "single_unit_jobs": 0, "owners": [], "sample_addresses": []})
        if name:
            g["applicants"][(name, rec.get("applicant_title") or "", lic)] = True
        g["jobs"] += 1
        g["latest_filing"] = max(g["latest_filing"], rec.get("filing_date") or rec.get("status_date") or "")
        g["total_cost"] += rec["cost"] or 0.0
        field = {"building": "building_jobs", "multi-unit": "multi_unit_jobs", "single-unit": "single_unit_jobs"}
        g[field.get(rec.get("scope"), "multi_unit_jobs")] += 1
        owner = rec.get("owner_business") or rec.get("owner") or ""
        if owner and owner not in g["owners"] and len(g["owners"]) < 3:
            g["owners"].append(owner)
        if rec.get("address") and rec["address"] not in g["sample_addresses"] and len(g["sample_addresses"]) < 3:
            g["sample_addresses"].append(rec["address"])
    out = []
    for g in groups.values():
        people = list(g.pop("applicants"))
        g["applicant_name"] = "; ".join(p[0] for p in people)
        g["applicant_title"] = "; ".join(sorted({p[1] for p in people if p[1]}))
        g["applicant_license"] = "; ".join(sorted({p[2] for p in people if p[2]}))
        g["total_cost"] = round(g["total_cost"], 2)
        out.append(g)
    out.sort(key=lambda g: (-g["jobs"], -g["total_cost"], g["applicant_business"] or g["applicant_name"]))
    return out


ENGINEER_COLS = ["applicant_business", "applicant_name", "applicant_title", "applicant_license", "jobs",
                 "latest_filing", "total_cost", "building_jobs", "multi_unit_jobs", "single_unit_jobs",
                 "owners", "sample_addresses"]


def render_engineers(engineers, warnings, fmt, title, total_jobs):
    rows = [{k: g[k] for k in ENGINEER_COLS} for g in engineers]
    if fmt == "json":
        return json.dumps({"engineer_count": len(rows), "job_count": total_jobs, "warnings": warnings,
                           "engineers": rows}, indent=2)
    if fmt == "csv":
        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=ENGINEER_COLS, lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({k: csv_safe("; ".join(v) if isinstance(v, list) else v) for k, v in row.items()})
        return buf.getvalue()
    lines = [title] + ["WARNING: " + w for w in warnings]
    if not rows:
        lines.append("No matching filings.")
        return "\n".join(lines)
    lines.append("")
    for n, row in enumerate(rows, 1):
        lines.append("%d. %s | %d jobs | latest filing %s | %s total" % (
            n, row["applicant_business"] or row["applicant_name"], row["jobs"], row["latest_filing"] or "n/a",
            money(row["total_cost"])))
        lines.append("   applicant: %s%s%s | scope: %d building, %d multi-unit, %d single-unit" % (
            row["applicant_name"] or "n/a", (" (%s)" % row["applicant_title"]) if row["applicant_title"] else "",
            (", license %s" % row["applicant_license"]) if row["applicant_license"] else "",
            row["building_jobs"], row["multi_unit_jobs"], row["single_unit_jobs"]))
        lines.append("   owners: %s | e.g. %s" % ("; ".join(row["owners"]) or "n/a", "; ".join(row["sample_addresses"])))
    lines.append("")
    lines.append("%d engineers / firms across %d jobs." % (len(rows), total_jobs))
    return "\n".join(lines)


# ---------------------------------------------------------------------------------------------------------------
# output
# ---------------------------------------------------------------------------------------------------------------

def money(value):
    return "${:,.0f}".format(value) if value else "cost n/a"


def counts(records, key):
    out = {}
    for rec in records:
        out[rec[key]] = out.get(rec[key], 0) + 1
    return out


def render_json(records, warnings, extra=None):
    doc = {
        "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "count": len(records),
        "by_source": counts(records, "source"),
        "by_scope": counts(records, "scope"),
        "by_stage": counts(records, "stage"),
        "verify_count": sum(1 for r in records if r["verify"]),
        "warnings": warnings,
        "rows": [public_record(r) for r in records],
    }
    if extra:
        doc.update(extra)
    return json.dumps(doc, indent=2, sort_keys=False)


def csv_safe(value):
    """Defuse spreadsheet formula injection: a text cell that starts with = + - @ (or a tab / CR) gets a leading '."""
    if isinstance(value, str) and value[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + value
    return value


def render_csv(records):
    rows = [public_record(r) for r in records]
    cols = list(rows[0].keys()) if rows else list(public_record({
        "source": "", "job_id": "", "stage": "", "description": ""}).keys())
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore", lineterminator="\n")
    writer.writeheader()
    for row in rows:
        flat = {}
        for k, v in row.items():
            flat[k] = "; ".join(("%s %s" % (i["job_filing_number"], i["status"])) if isinstance(i, dict) else str(i)
                                for i in v) if isinstance(v, list) else v
        writer.writerow({k: csv_safe(v) for k, v in flat.items()})
    return buf.getvalue()


def _change_note(rec, kind):
    """' [M01-S1]' naming the filing behind a NEW / CHANGED tag, when the job has more than one filing."""
    numbers = [c["job_filing_number"] for c in rec.get("change_filings", []) if c["change"] == kind]
    return (" [%s]" % ", ".join(numbers)) if numbers and rec.get("filing_count", 1) > 1 else ""


def render_text(records, warnings, title, extra_lines=None):
    lines = [title]
    for line in extra_lines or []:
        lines.append(line)
    for w in warnings:
        lines.append("WARNING: " + w)
    if not records:
        lines.append("No matching filings.")
        return "\n".join(lines)
    lines.append("")
    scope = None
    for n, r in enumerate(records, 1):
        if r["scope"] != scope:
            scope = r["scope"]
            lines.append("== %s ==" % scope)
        flag = "  [VERIFY]" if r["verify"] else ""
        tag = ""
        if r.get("change") == "NEW":
            tag = "NEW%s  " % _change_note(r, "NEW")
        elif r.get("change") == "STATUS_CHANGE":
            tag = "CHANGED%s (was: %s)  " % (_change_note(r, "STATUS_CHANGE"), r.get("previous_status") or "?")
        lines.append("%d. %s%s, %s  [%s %s]%s" % (n, tag, r["address"] or "(no address)", r["borough"].title(),
                                                  r["source"], r["job_id"], flag))
        lines.append("   %s | stage: %s | filed %s | status: %s | %s" % (
            money(r["cost"]), r["stage"], r["filing_date"] or "n/a", r["status"] or "n/a", ", ".join(r["matched_terms"])))
        lines.append("   scope: %s (%s) | floors: %s | dwelling units: %s existing, %s proposed | owner type: %s" % (
            r["scope"], r["scope_basis"], r.get("work_on_floor") or "n/a", r.get("existing_dwelling_units") or "n/a",
            r.get("proposed_dwelling_units") or "n/a", r["owner_type"] or "n/a"))
        if r.get("filing_count", 1) > 1:
            lines.append("   %d filings on this job: %s" % (r["filing_count"], "; ".join(
                "%s %s" % (f["job_filing_number"], f["status"] or "n/a") for f in r["filings"])))
        lines.append("   engineer: %s%s%s | firm: %s" % (
            r["applicant_name"] or "n/a", (" (%s)" % r["applicant_title"]) if r["applicant_title"] else "",
            (", license %s" % r["applicant_license"]) if r["applicant_license"] else "", r["engineer_firm"] or "n/a"))
        lines.append("   owner: %s%s" % (r["owner_business"] or r["owner"] or "n/a",
                                         (" | filing rep: " + r["filing_rep"]) if r["filing_rep"] else ""))
        lines.append("   approved: %s | work permit: %s | GC: %s | mechanical contractor: %s" % (
            "yes" if r["plans_approved"] else "no", "yes" if r["work_permit_issued"] else "no",
            r["general_contractor"] or "not on record", r["mechanical_contractor"] or "not on record"))
        for reason in r["verify_reasons"]:
            lines.append("   verify: " + reason)
        text = r["description"]
        lines.append("   " + (text if len(text) <= 240 else text[:237] + "..."))
    lines.append("")
    lines.append("Open any building in the public DOB NOW portal (search by address or BIN): " + PORTAL_URL)
    lines.append("%d rows. by scope: %s. by source: %s. by stage: %s." % (
        len(records), json.dumps(counts(records, "scope")), json.dumps(counts(records, "source")),
        json.dumps(counts(records, "stage"))))
    return "\n".join(lines)


def write_text_file(path, text):
    """Write text to a file (creating folders). Returns the resolved path."""
    path = os.path.abspath(os.path.expanduser(path))
    folder = os.path.dirname(path)
    if folder:
        os.makedirs(folder, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)
    return path


def export_csv(records, path):
    """Write the (already scoped and ranked) rows to a small CSV file. Returns the resolved path."""
    return write_text_file(path, render_csv(records))


def emit(records, warnings, args, title, extra=None, extra_lines=None):
    shown = records[:args.limit] if args.limit else records
    engineers = None
    if getattr(args, "engineers", False):
        engineers = rollup_engineers(records)
        engineers = engineers[:args.limit] if args.limit else engineers
    if getattr(args, "export", ""):
        out_path = args.out or "nyc-dob-%s%s-%s.csv" % (args.verb, "-engineers" if engineers is not None else "",
                                                         _today().isoformat())
        if engineers is not None:     # with --engineers the file holds the rollup, the same table that is printed
            text = render_engineers(engineers, warnings, "csv", "", len(records))
            print("exported %d engineers / firms to %s" % (len(engineers), write_text_file(out_path, text)), file=sys.stderr)
        else:
            print("exported %d rows to %s" % (len(shown), export_csv(shown, out_path)), file=sys.stderr)
    if engineers is not None:
        fmt = "json" if args.json else "csv" if args.csv else "text"
        print(render_engineers(engineers, warnings, fmt, title + ": engineers and firms", len(records)))
        return
    if args.json:
        print(render_json(shown, warnings, dict({"total_before_limit": len(records)}, **(extra or {}))))
    elif args.csv:
        sys.stdout.write(render_csv(shown))
        for w in warnings:
            print("WARNING: " + w, file=sys.stderr)
    else:
        print(render_text(shown, warnings, title, extra_lines))


# ---------------------------------------------------------------------------------------------------------------
# building drilldown (the manual "open the building in the DOB NOW portal" step)
# ---------------------------------------------------------------------------------------------------------------

_STREET_WORDS = {
    "W": "WEST", "E": "EAST", "N": "NORTH", "S": "SOUTH", "AVE": "AVENUE", "AV": "AVENUE", "BLVD": "BOULEVARD",
    "RD": "ROAD", "PL": "PLACE", "DR": "DRIVE", "PKWY": "PARKWAY", "HWY": "HIGHWAY", "LN": "LANE", "CT": "COURT",
    "SQ": "SQUARE", "TER": "TERRACE", "BWAY": "BROADWAY", "ST": "STREET",
}


def norm_address(text):
    """'50 W 36th St.' -> '50 WEST 36 STREET' (the way DOB writes it); a trailing ST is a street, never a saint."""
    tokens = re.sub(r"[^A-Z0-9\- ]+", " ", (text or "").upper()).split()
    out = []
    for i, tok in enumerate(tokens):
        tok = re.sub(r"^(\d+)(ST|ND|RD|TH)$", r"\1", tok)
        if tok == "ST" and i < len(tokens) - 1:
            out.append(tok)     # 'ST MARKS PLACE' keeps ST: the data uses both spellings
            continue
        out.append(_STREET_WORDS.get(tok, tok))
    return " ".join(out)


def split_address(text):
    """(house number, street words) from an address; (None, None) when there is no leading house number."""
    toks = norm_address(text).split()
    if len(toks) < 2 or not re.fullmatch(r"\d[\dA-Z\-]*", toks[0]):
        return None, None
    return toks[0], toks[1:]


def is_bin(text):
    return bool(re.fullmatch(r"\d{6,7}", (text or "").strip()))


def resolve_bins(target, borough_names, max_rows=2000, warnings=None):
    """[{bin, address, borough}] for an address (or the one BIN given). Raises FetchError on a failed lookup.

    The street LIKE is only a server-side pre-filter: candidates are kept when their normalized address equals the
    typed one (exact house number and street words). The query pages through every row; a cut-off at max_rows is
    added to `warnings`.
    """
    if is_bin(target):
        return [{"bin": target.strip(), "address": "", "borough": ""}]
    house, street = split_address(target)
    if not house:
        raise SystemExit("error: give a street address that starts with a house number (for example "
                         "'50 W 36th St') or a 7-digit BIN")
    like = "%" + "%".join(re.sub(r"[^A-Z0-9]", "", w) for w in street) + "%"
    want = norm_address(target)
    found = {}
    for dataset, hf, bf, sf in ((DS_NOW_FILINGS, "house_no", "bin", "street_name"),
                                (DS_BIS_FILINGS, "house__", "bin__", "street_name")):
        where = ["%s=%s" % (hf, q(house)), "upper(%s) like %s" % (sf, q(like)), "%s IS NOT NULL" % bf]
        if borough_names:
            where.append("upper(borough) in (%s)" % ",".join(q(b) for b in borough_names))
        rows, truncated = fetch_all(
            dataset, {"$where": " AND ".join(where), "$select": "%s as bin, %s as house, %s as street, borough" % (bf, hf, sf),
                      "$group": "%s, %s, %s, borough" % (bf, hf, sf)}, bf, max_rows)
        if truncated and warnings is not None:
            warnings.append("%s address lookup truncated at %d rows; the building list may be incomplete" % (dataset, max_rows))
        for row in rows:
            b = _clean(row.get("bin"))
            address = _join_nonempty(row.get("house"), row.get("street"))
            if norm_address(address) != want:
                continue
            if b and b != "0" and not re.fullmatch(r"[1-5]0{6}", b):    # x000000 is the "no BIN yet" placeholder
                found.setdefault(b, {"bin": b, "address": address, "borough": _clean(row.get("borough")).upper()})
    return sorted(found.values(), key=lambda c: (c["borough"], c["bin"]))


_NOW_WORK_FLAGS = [("mechanical_systems_work_type_", "Mechanical Systems (MS)"), ("general_construction_work_type_", "General Construction"),
                   ("plumbing_work_type", "Plumbing"), ("sprinkler_work_type", "Sprinkler"), ("boiler_equipment_work_type_", "Boiler Equipment"),
                   ("structural_work_type_", "Structural"), ("full_demolition_work_type_", "Full Demolition"),
                   ("standpipe", "Standpipe"), ("solar_work_type_", "Solar")]
_BIS_WORK_FLAGS = [("mechanical", "Mechanical (MS)"), ("plumbing", "Plumbing"), ("equipment", "Equipment"), ("other", "Other")]


def work_types_of(row, source):
    flags = _NOW_WORK_FLAGS if source == "dob_now" else _BIS_WORK_FLAGS
    on = ("YES",) if source == "dob_now" else ("X",)
    return [label for key, label in flags if _clean(row.get(key)).upper() in on]


def filing_view(rec, row):
    """The building-page record for one filing: every field a rep reads off the portal, MS flagged."""
    types = work_types_of(row, rec["source"])
    keep = ["source", "job_id", "bin", "filing_suffix", "filing_date", "status", "status_date", "job_type", "cost",
            "applicant_name", "applicant_title", "applicant_license", "engineer_firm", "applicant_address",
            "owner_business", "owner", "owner_type", "filing_rep", "scope", "work_on_floor", "description"]
    out = {k: rec.get(k, "") for k in keep}
    out["applicant_business"] = out.pop("engineer_firm")
    out["filing_representative"] = out.pop("filing_rep")
    out["work_types"] = types
    out["mechanical_systems"] = any("(MS)" in t for t in types)
    return out


def permit_view(p, source):
    return {"source": source, "bin": p.get("bin", ""), "job_id": p["key"] + ("-" + p["doc"] if p.get("doc") else ""), "permit": p.get("permit_id", ""),
            "work_type": p["work_type"], "mechanical": p["kind"] == "mechanical", "status": p["status"], "issued": p["issued"],
            "permittee_business": p["permittee"], "permittee_license": p["license_type"], "phone": p.get("phone", "")}


def build_building(target, borough, max_rows=5000, ms_only=False):
    """Look up one building across all four datasets. Returns the result dict (never raises on a source outage)."""
    warnings = []
    boroughs = parse_boroughs(borough)
    try:
        candidates = resolve_bins(target, boroughs, warnings=warnings)
    except FetchError as exc:
        raise FetchError("could not resolve the address: %s" % exc)
    if not candidates:
        return {"found": False, "target": target, "candidates": [], "warnings": warnings + ["no filings found for this "
                "address; check the spelling, add --borough, or pass the 7-digit BIN"]}
    # the same street address can exist in several boroughs: never merge them into one building
    spanned = sorted({c["borough"] for c in candidates if c["borough"]})
    if len(spanned) > 1:
        return {"found": False, "needs_borough": True, "target": target, "candidates": candidates, "warnings": warnings + [
            "this address exists in %d boroughs (%s); re-run with --borough <name>, or pass the 7-digit BIN of the one "
            "you want" % (len(spanned), ", ".join(b.title() for b in spanned))]}
    bins = [c["bin"] for c in candidates]     # one address can carry several BINs (for example a condo lot)
    bin_ = ", ".join(bins)
    terms = build_terms([])
    filings, permits = [], []
    for source, dataset, field, norm in (("dob_now", DS_NOW_FILINGS, "bin", normalize_now),
                                         ("dob_bis", DS_BIS_FILINGS, "bin__", normalize_bis)):
        try:
            rows, truncated = fetch_all(dataset, {"$where": _in_clause(field, bins)},
                                        "job_filing_number" if source == "dob_now" else "job__, doc__", max_rows)
        except FetchError as exc:
            warnings.append("%s filings unavailable: %s" % (source, exc))
            continue
        if truncated:
            warnings.append("%s filings truncated at %d rows" % (source, max_rows))
        for row in rows:
            rec = norm(row, terms)
            if rec["job_id"]:
                filings.append(filing_view(rec, row))
    for source, dataset, field, norm in (("dob_now", DS_NOW_PERMITS, "bin", normalize_now_permit),
                                         ("dob_bis", DS_BIS_PERMITS, "bin__", normalize_bis_permit)):
        try:
            rows, truncated = fetch_all(dataset, {"$where": _in_clause(field, bins)},
                                        "job_filing_number" if source == "dob_now" else "job__, permit_sequence__", max_rows)
        except FetchError as exc:
            warnings.append("%s permits unavailable: %s" % (source, exc))
            continue
        if truncated:
            warnings.append("%s permits truncated at %d rows" % (source, max_rows))
        permits.extend(permit_view(norm(r), source) for r in rows)
    if ms_only:
        filings = [f for f in filings if f["mechanical_systems"]]
        permits = [x for x in permits if x["mechanical"]]
    filings.sort(key=lambda f: (f["filing_date"] or "", f["job_id"]), reverse=True)
    permits.sort(key=lambda x: (x["issued"] or "", x["permit"]), reverse=True)
    return {"found": True, "target": target, "bin": bin_, "bins": bins, "address": candidates[0]["address"],
            "borough": candidates[0]["borough"], "filing_count": len(filings),
            "mechanical_filing_count": sum(1 for f in filings if f["mechanical_systems"]),
            "permit_count": len(permits), "filings": filings, "permits": permits, "warnings": warnings}


def render_building(result):
    lines = []
    for w in result["warnings"]:
        lines.append("WARNING: " + w)
    if not result["found"]:
        for c in result["candidates"]:
            lines.append("  BIN %s  %s, %s" % (c["bin"], c["address"], c["borough"].title()))
        return "\n".join(lines)
    lines.append("%s, %s  BIN %s: %d filings (%d with mechanical systems, marked [MS]), %d permits. Newest first." % (
        result["address"] or result["target"], (result["borough"] or "").title(), result["bin"],
        result["filing_count"], result["mechanical_filing_count"], result["permit_count"]))
    lines.append("")
    lines.append("FILINGS")
    for f in result["filings"]:
        lines.append("%s%s  [%s %s]  filed %s | status: %s | %s | %s" % (
            "[MS] " if f["mechanical_systems"] else "", f["job_id"], f["source"], f["job_type"] or "job", f["filing_date"] or "n/a",
            f["status"] or "n/a", money(f["cost"]), ", ".join(f["work_types"]) or "work types n/a"))
        lines.append("     applicant: %s%s%s | firm: %s%s" % (
            f["applicant_name"] or "n/a", (" (%s)" % f["applicant_title"]) if f["applicant_title"] else "",
            (", license %s" % f["applicant_license"]) if f["applicant_license"] else "", f["applicant_business"] or "n/a",
            (" | " + f["applicant_address"]) if f["applicant_address"] else ""))
        lines.append("     owner: %s%s" % (f["owner_business"] or f["owner"] or "n/a",
                                          (" | filing rep: " + f["filing_representative"]) if f["filing_representative"] else ""))
        text = f["description"]
        lines.append("     " + (text if len(text) <= 240 else text[:237] + "..."))
    lines.append("")
    lines.append("PERMITS")
    for x in result["permits"]:
        lines.append("%s%s  %s  [%s] issued %s | status: %s | %s%s%s" % (
            "[MS] " if x["mechanical"] else "", x["permit"] or x["job_id"], x["job_id"], x["source"], x["issued"] or "n/a",
            x["status"] or "n/a", x["permittee_business"] or "permittee n/a",
            (" (license %s)" % x["permittee_license"]) if x["permittee_license"] else "", (", " + x["work_type"]) if x["work_type"] else ""))
    return "\n".join(lines)


# ---------------------------------------------------------------------------------------------------------------
# company lookup (who is behind an owner LLC): NY State active corporations
# ---------------------------------------------------------------------------------------------------------------

# an entity suffix only counts as a whole trailing word ("CO-OP" is not "CO")
_ENTITY_SUFFIX_END = re.compile(
    r"\s+(L\s*L\s*C|L\s*P|L\s*L\s*P|INC|INCORPORATED|CORP|CORPORATION|CO|COMPANY|LTD|LIMITED|PLLC|PC)$")


def entity_core(name):
    """'100 Example Associates, L.L.C.' -> '100 EXAMPLE ASSOCIATES' (punctuation and trailing entity suffixes dropped).

    A trailing CO / PC that is part of the name is kept: 'Smith & Co PC' -> 'SMITH & CO', 'Riverside Co-Op' ->
    'RIVERSIDE CO OP'. Stripping never leaves nothing or a dangling '&' / 'AND'.
    """
    text = re.sub(r"\s+", " ", re.sub(r"[.,]", "", (name or "").upper())).strip()
    steps = [text]
    while True:
        m = _ENTITY_SUFFIX_END.search(steps[-1])
        if not m:
            break
        steps.append(steps[-1][:m.start()].strip())
    chosen = text
    for cand in reversed(steps):
        if cand and cand.split()[-1] not in ("&", "AND"):
            chosen = cand
            break
    return re.sub(r"[^A-Z0-9&]+", " ", chosen).strip()


def company_view(row, core):
    name = _clean(row.get("current_entity_name"))
    found = entity_core(name)
    match = "exact" if found == core else "starts with" if found.startswith(core) else "contains"
    return {
        "entity_name": name, "dos_id": _clean(row.get("dos_id")), "filing_date": iso(row.get("initial_dos_filing_date")),
        "entity_type": _clean(row.get("entity_type")).title(), "county": _clean(row.get("county")),
        "jurisdiction": _clean(row.get("jurisdiction")),
        "process_name": _clean(row.get("dos_process_name")),
        "process_address": _join_nonempty(row.get("dos_process_address_1"), row.get("dos_process_address_2"),
                                          row.get("dos_process_city"), row.get("dos_process_state"),
                                          row.get("dos_process_zip"), sep=", "),
        "registered_agent": _clean(row.get("registered_agent_name")),
        "chairman": _clean(row.get("chairman_name")),
        "match": match,
    }


def build_company(name, limit=10, max_rows=200):
    core = entity_core(name)
    if len(core) < 3:
        raise SystemExit("error: give at least 3 characters of an entity name")
    words = [w for w in re.split(r"\s+", core) if w]
    like = ("%" + "%".join(words) + "%").replace("&", "%")
    prefix = ("%".join(words) + "%").replace("&", "%")
    typed = (name or "").upper().strip()
    exact = [v for v in dict.fromkeys([typed, re.sub(r"[.,]", "", typed)]) if v]
    # an exact-name query first, then names that start with the core, then anything containing its words: a common
    # word in the broad query can fill the limit, so the exact and prefix matches are fetched on their own
    queries = [
        {"$where": "upper(current_entity_name) in (%s)" % ",".join(q(v) for v in exact),
         "$order": "current_entity_name", "$limit": 50},
        {"$where": "upper(current_entity_name) like %s" % q(prefix),
         "$order": "current_entity_name", "$limit": max_rows},
        {"$where": "upper(current_entity_name) like %s" % q(like),
         "$order": "current_entity_name", "$limit": max_rows},
    ]
    rows, seen_ids = [], set()
    for params in queries:
        for row in fetch_json(DS_NY_CORPS, params):
            ident = _clean(row.get("dos_id")) or _clean(row.get("current_entity_name"))
            if ident not in seen_ids:
                seen_ids.add(ident)
                rows.append(row)
    results = [company_view(r, core) for r in rows]
    rank = {"exact": 0, "starts with": 1, "contains": 2}
    results.sort(key=lambda r: (rank[r["match"]], len(r["entity_name"]), r["entity_name"]))
    return {"query": name, "searched_as": core, "count": len(results), "results": results[:limit] if limit else results,
            "note": "best-effort name match against the NY State active corporations list; the process address is "
                    "where the state forwards legal papers (often a lawyer or manager), not necessarily the owner. "
                    "Inactive or dissolved entities and out-of-state entities are not in this dataset."}


def render_company(result):
    lines = ["NY State active corporations matching %r (searched as %r). Best-effort name match." % (result["query"], result["searched_as"])]
    if not result["results"]:
        lines.append("No active NY entity found. It may be dissolved, out of state, or named differently.")
        return "\n".join(lines)
    for n, r in enumerate(result["results"], 1):
        lines.append("%d. %s  [%s match]" % (n, r["entity_name"], r["match"]))
        lines.append("   DOS id %s | %s | filed %s | county %s" % (r["dos_id"], r["entity_type"] or "type n/a", r["filing_date"] or "n/a", r["county"] or "n/a"))
        lines.append("   process: %s%s" % (r["process_name"] or "n/a", (", " + r["process_address"]) if r["process_address"] else ""))
        if r["registered_agent"]:
            lines.append("   registered agent: " + r["registered_agent"])
    lines.append("")
    lines.append("%d shown of %d. %s" % (len(result["results"]), result["count"], result["note"]))
    return "\n".join(lines)


# ---------------------------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------------------------

def _arg_date(text):
    d = parse_date(text)
    if d is None:
        raise argparse.ArgumentTypeError("%r is not a date (use YYYY-MM-DD)" % text)
    return d


def make_parser():
    parser = argparse.ArgumentParser(
        prog="dob_scan",
        description="Find early-stage NYC mechanical/HVAC projects from NYC Open Data (DOB filings + permits).")
    parser.add_argument("--version", action="version", version="dob_scan " + __version__)
    sub = parser.add_subparsers(dest="verb", required=True)

    def common(p, default_days):
        p.add_argument("--days", type=int, default=default_days,
                       help="look back this many days (default %d; fresh is best, 7-30 for daily work, up to ~%d)"
                       % (default_days, MAX_DAYS))
        p.add_argument("--since", type=_arg_date, default=None, help="window start YYYY-MM-DD (replaces --days)")
        p.add_argument("--until", type=_arg_date, default=None, help="window end YYYY-MM-DD (default: today)")
        p.add_argument("--borough", default="", help="comma list: manhattan, bronx, brooklyn, queens, staten island "
                       "(default or 'all': every borough)")
        p.add_argument("--owner", default="", help="owner name contains (comma list = any)")
        p.add_argument("--applicant", default="", help="engineer / applicant or firm name contains (comma list = any)")
        p.add_argument("--address", default="", help="exact house number and street, e.g. '50 W 36th St' "
                       "(50 never matches 150); words only (no number) match whole street words")
        p.add_argument("--max-cost", type=float, default=0.0, help="drop filings with a known cost above this (unknown cost is kept)")
        p.add_argument("--keywords", default="", help="comma list that REPLACES the default equipment keywords")
        p.add_argument("--min-cost", type=float, default=0.0, help="drop filings with a known cost below this (unknown cost is kept)")
        p.add_argument("--basis", choices=("activity", "filed"), default="activity",
                       help="activity: filed or changed status in the window (default); filed: filed in the window")
        p.add_argument("--include-public", action="store_true", help="keep public owners (NYCHA, SCA, CUNY, agencies)")
        p.add_argument("--include-closed", action="store_true", help="also show completed and withdrawn jobs")
        p.add_argument("--no-permits", action="store_true", help="skip the permit join (faster; contractor status unknown)")
        p.add_argument("--scope", choices=("building", "multi", "single"), default="",
                       help="keep only this scope: building (whole building), multi (several units), single (one apartment)")
        p.add_argument("--engineers", action="store_true",
                       help="roll the rows up by engineer / applicant firm (jobs, latest filing, total cost) for outreach")
        p.add_argument("--export", choices=("csv",), default="",
                       help="also write the rows to a small CSV file (see --out); with --engineers the file holds the "
                       "engineer / firm rollup instead; replaces the huge portal download")
        p.add_argument("--out", default="", help="path for --export (default ./nyc-dob-<verb>-<date>.csv)")
        p.add_argument("--limit", type=int, default=0, help="show at most this many rows (0 = all)")
        p.add_argument("--max-rows", type=int, default=20000, help="safety cap per dataset query")
        fmt = p.add_mutually_exclusive_group()
        fmt.add_argument("--json", action="store_true", help="JSON output")
        fmt.add_argument("--csv", action="store_true", help="CSV output")

    scan = sub.add_parser("scan", help="recent mechanical filings, joined to permits and ranked by scope, cost and recency")
    common(scan, 14)
    new = sub.add_parser("new", help="only NEW filings and STATUS CHANGES since the last run")
    common(new, 7)
    new.add_argument("--state", default=DEFAULT_STATE, help="seen-state file (default %s)" % DEFAULT_STATE)
    new.add_argument("--dry-run", action="store_true", help="report but do not update the state file")
    bld = sub.add_parser("building", help="every filing and permit at one building (address or BIN), mechanical filings marked")
    bld.add_argument("target", help="street address with house number (e.g. '50 W 36th St') or a 7-digit BIN")
    bld.add_argument("--borough", default="", help="narrow an address to one borough")
    bld.add_argument("--ms-only", action="store_true", help="only mechanical-systems (MS) filings and permits")
    bld.add_argument("--limit", type=int, default=0, help="show at most this many filings and permits each (0 = all)")
    bld.add_argument("--max-rows", type=int, default=5000, help="safety cap per dataset query")
    bld.add_argument("--json", action="store_true", help="JSON output")
    co = sub.add_parser("company", help="best-effort NY State active-corporation lookup for an owner entity name")
    co.add_argument("name", help="entity name, e.g. the owner on a filing")
    co.add_argument("--limit", type=int, default=10, help="show at most this many matches (default 10; 0 = all)")
    co.add_argument("--json", action="store_true", help="JSON output")
    return parser


def run(argv=None):
    args = make_parser().parse_args(argv)
    if args.verb == "building":
        result = build_building(args.target, args.borough, args.max_rows, args.ms_only)
        if result["found"] and args.limit:
            result = dict(result, filings=result["filings"][:args.limit], permits=result["permits"][:args.limit])
        print(json.dumps(result, indent=2) if args.json else render_building(result))
        return 0 if result["found"] else 2
    if args.verb == "company":
        result = build_company(args.name, args.limit)
        print(json.dumps(result, indent=2) if args.json else render_company(result))
        return 0
    if args.days < 1:
        raise SystemExit("error: --days must be at least 1")

    args.keyword_list = [k for k in (x.strip() for x in args.keywords.split(",")) if k]
    health = {}
    records, warnings = build_records(args, health=health)

    if args.verb == "scan":
        emit(records, warnings, args, "NYC DOB mechanical filings, last %d days (%s), whole buildings first"
             % (args.days, args.basis))
        return 0

    state, existed = load_state(args.state)
    reported, new_state = diff_against_state(records, state, limit=args.limit)
    # more changes than --limit: the rest are neither shown nor recorded, so the next run reports them
    all_news, _ = diff_against_state([dict(r) for r in records], state)
    deferred = len(all_news) - len(reported)
    # a partial or permit-less result must not move the baseline: stages computed from it could be wrong
    skip = []
    if health["incomplete"]:
        skip.append("; ".join(health["incomplete"]))
    if health["no_permits"]:
        skip.append("permit join skipped (--no-permits), so stages are unverified")
    extra = {"baseline": not existed, "state": os.path.expanduser(args.state), "new_count": sum(
        1 for r in reported if r["change"] == "NEW"), "changed_count": sum(
        1 for r in reported if r["change"] == "STATUS_CHANGE"), "total_matching": len(records),
        "deferred_count": deferred, "total_before_limit": len(reported) + deferred,
        "state_saved": not (args.dry_run or skip)}
    lines = []
    if not existed:
        lines.append("First check: no state file yet, so everything matching is reported as NEW. "
                     "From the next run only new filings and status changes appear.")
    lines.append("%d new, %d status changes, %d matching in total." % (
        extra["new_count"], extra["changed_count"], len(records)))
    if deferred:
        lines.append("%d more new or changed filings were held back by --limit; they are not marked seen and will "
                     "be reported on the next run." % deferred)
    emit(reported, warnings, args, "NYC DOB mechanical filings: new and changed, last %d days" % args.days,
         extra, lines)
    if args.dry_run:
        return 0
    if skip:
        print("WARNING: the state file was not updated (%s)." % "; ".join(skip), file=sys.stderr)
        return 0
    save_state(args.state, new_state)
    return 0


def main():
    try:
        sys.exit(run())
    except FetchError as exc:
        print("error: %s" % exc, file=sys.stderr)
        sys.exit(1)
    except BrokenPipeError:
        sys.exit(0)


if __name__ == "__main__":
    main()
