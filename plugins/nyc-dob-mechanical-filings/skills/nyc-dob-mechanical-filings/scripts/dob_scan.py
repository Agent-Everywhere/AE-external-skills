#!/usr/bin/env python3
"""dob_scan: find early-stage NYC mechanical / HVAC projects from NYC Open Data (DOB), stdlib only.

Sources (NYC Open Data, Socrata, no key needed):
  w9ak-ipjd  DOB NOW: Build - Job Application Filings   (filings, current system)
  ic3t-wcy2  DOB Job Application Filings                (legacy BIS filings)
  rbx6-tga4  DOB NOW: Build - Approved Permits          (work permits and permittee, current system)
  ipu4-2q9a  DOB Permit Issuance                        (work permits and permittee, legacy BIS)

Verbs:
  scan  recent mechanical filings matching equipment keywords, joined to permits, ranked by stage
  new   the same, diffed against a local state file: only NEW filings and STATUS CHANGES (daily run)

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

__version__ = "0.1.0"

USER_AGENT = "nyc-dob-mechanical-filings/0.1"
BASE = "https://data.cityofnewyork.us/resource/%s.json"
DS_NOW_FILINGS = "w9ak-ipjd"
DS_BIS_FILINGS = "ic3t-wcy2"
DS_NOW_PERMITS = "rbx6-tga4"
DS_BIS_PERMITS = "ipu4-2q9a"

PAGE_SIZE = 1000
ID_BATCH = 40          # job numbers per permit lookup (keeps the URL short)
SLEEP_BETWEEN = 0.15   # seconds between requests; tests set this to 0
RETRIES = 4
TIMEOUT = 60
DEFAULT_STATE = os.path.join("~", ".nyc-dob-mechanical-filings", "seen.json")
STATE_KEEP_DAYS = 365

# stage name -> priority (lower is better; sorted ascending)
STAGES = {
    "filed_open": 1,                    # filed, no approval, no permit, no contractor
    "approved_no_permit": 2,            # plans approved, no work permit yet
    "permitted_no_mech_contractor": 3,  # a work permit exists but no mechanical permittee is on record
    "permitted_contractor_named": 4,    # a mechanical permittee is on record (lower priority, NOT lost)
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
    url = BASE % dataset + "?" + urllib.parse.urlencode(params)
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    token = os.environ.get("NYC_OPEN_DATA_APP_TOKEN")
    if token:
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
        "kind": "mechanical" if work_type.lower() in ("mechanical systems", "boiler equipment") else "other",
        "work_type": work_type,
        "boiler": work_type.lower() == "boiler equipment",
        "permittee": _clean(row.get("applicant_business_name")),
        "license_type": _clean(row.get("permittee_s_license_type")).upper(),
        "issued": iso(row.get("issued_date")),
        "status": status,
        "is_issued": status.lower() in NOW_PERMIT_ISSUED,
        "seq": _clean(row.get("work_permit")),   # tiebreaker for permits issued on the same day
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


def sort_key(rec):
    cost = rec["cost"] if rec["cost"] is not None else -1.0
    return (rec["stage_priority"], -cost, rec["borough"], rec["address"])


def public_record(rec):
    """Drop the internal underscore fields; keep a stable column order."""
    order = ["source", "job_id", "stage", "stage_priority", "verify", "verify_reasons",
             "address", "borough", "bin", "bbl", "job_type", "filing_date", "status", "status_date",
             "approved_date", "first_permit_date", "cost", "owner", "owner_type", "engineer", "engineer_firm",
             "filing_rep", "matched_terms", "equipment_hints", "plans_approved", "work_permit_issued",
             "gc_named", "general_contractor", "general_contractor_permit_date", "mech_contractor_named",
             "mechanical_contractor", "mechanical_contractor_license", "mechanical_permit_date",
             "related_mechanical_contractor", "permits_found", "description"]
    out = {k: rec[k] for k in order if k in rec}
    for k in ("change", "previous_status", "previous_stage"):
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
        if key not in BOROUGHS:
            raise SystemExit("error: unknown borough %r (use manhattan, bronx, brooklyn, queens, staten island)" % part)
        if BOROUGHS[key] not in out:
            out.append(BOROUGHS[key])
    return out


def collect_now(since, terms, boroughs, basis, max_rows):
    stamp = since.isoformat() + "T00:00:00"
    if basis == "filed":
        date_clause = "filing_date >= %s" % q(stamp)
    else:
        date_clause = "(filing_date >= %s OR current_status_date >= %s)" % (q(stamp), q(stamp))
    where = ["mechanical_systems_work_type_='YES'", date_clause, like_clause("job_description", terms)]
    if boroughs:
        where.append("upper(borough) in (%s)" % ",".join(q(b) for b in boroughs))
    return fetch_all(DS_NOW_FILINGS, {"$where": " AND ".join(where)}, "job_filing_number", max_rows)   # (rows, truncated)


def collect_bis(since, today, terms, boroughs, basis, max_rows):
    field = "pre__filing_date" if basis == "filed" else "latest_action_date"
    months = " OR ".join("%s like %s" % (field, q(m)) for m in month_patterns(since, today))
    where = ["mechanical='X'", "(%s)" % months, like_clause("job_description", terms)]
    if boroughs:
        where.append("upper(borough) in (%s)" % ",".join(q(b) for b in boroughs))
    rows, truncated = fetch_all(DS_BIS_FILINGS, {"$where": " AND ".join(where)}, "job__, doc__", max_rows)
    # the text dates cannot be compared on the server, so the window is applied here
    return [r for r in rows if (parse_date(r.get(field)) or dt.date.min) >= since], truncated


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
    since = today - dt.timedelta(days=args.days)
    terms = build_terms(args.keyword_list)
    boroughs = parse_boroughs(args.borough)
    records = []
    for name, loader, norm in (
        ("DOB NOW", lambda: collect_now(since, terms, boroughs, args.basis, args.max_rows), normalize_now),
        ("DOB BIS", lambda: collect_bis(since, today, terms, boroughs, args.basis, args.max_rows), normalize_bis),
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
            if rec["matched_terms"] and rec["job_id"]:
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
    records.sort(key=sort_key)
    return records, warnings


# ---------------------------------------------------------------------------------------------------------------
# state (new)
# ---------------------------------------------------------------------------------------------------------------

def load_state(path):
    path = os.path.expanduser(path)
    if not os.path.exists(path):
        return {"version": 1, "seen": {}}, False
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        raise SystemExit("error: cannot read state file %s (%s). Fix or delete it." % (path, exc))
    if not isinstance(data, dict) or not isinstance(data.get("seen"), dict):
        raise SystemExit("error: state file %s is not a seen-state file. Fix or delete it." % path)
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


def state_key(rec):
    return "%s:%s" % (rec["source"], rec["job_id"])


def diff_against_state(records, state, today=None, limit=0):
    """Return (reported, new_state). reported = records flagged change=NEW or STATUS_CHANGE (original order).

    With limit > 0 at most that many rows are reported, and only those rows are written to the new state: a NEW row
    past the limit is not recorded and a changed row past the limit keeps its old entry, so the next run reports it.
    """
    today = today or _today()
    seen = dict(state.get("seen", {}))
    reported = []
    for rec in records:
        key = state_key(rec)
        prev = seen.get(key)
        is_news = prev is None or prev.get("status") != rec["status"] or prev.get("stage") != rec["stage"]
        if is_news and limit and len(reported) >= limit:
            continue
        if prev is None:
            rec["change"] = "NEW"
            reported.append(rec)
            first = today.isoformat()
        else:
            first = prev.get("first_seen", today.isoformat())
            if prev.get("status") != rec["status"] or prev.get("stage") != rec["stage"]:
                rec["change"] = "STATUS_CHANGE"
                rec["previous_status"] = prev.get("status", "")
                rec["previous_stage"] = prev.get("stage", "")
                reported.append(rec)
        seen[key] = {"status": rec["status"], "stage": rec["stage"], "address": rec["address"],
                     "first_seen": first, "last_seen": today.isoformat()}
    cutoff = (today - dt.timedelta(days=STATE_KEEP_DAYS)).isoformat()
    seen = {k: v for k, v in seen.items() if v.get("last_seen", "9999") >= cutoff}
    return reported, {"version": 1, "updated": today.isoformat(), "seen": seen}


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
        "by_stage": counts(records, "stage"),
        "verify_count": sum(1 for r in records if r["verify"]),
        "warnings": warnings,
        "rows": [public_record(r) for r in records],
    }
    if extra:
        doc.update(extra)
    return json.dumps(doc, indent=2, sort_keys=False)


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
            flat[k] = "; ".join(v) if isinstance(v, list) else v
        writer.writerow(flat)
    return buf.getvalue()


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
    stage = None
    for n, r in enumerate(records, 1):
        if r["stage"] != stage:
            stage = r["stage"]
            lines.append("== %s ==" % stage)
        flag = "  [VERIFY]" if r["verify"] else ""
        tag = ""
        if r.get("change") == "NEW":
            tag = "NEW  "
        elif r.get("change") == "STATUS_CHANGE":
            tag = "CHANGED (was: %s)  " % (r.get("previous_status") or "?")
        lines.append("%d. %s%s, %s  [%s %s]%s" % (n, tag, r["address"] or "(no address)", r["borough"].title(),
                                                  r["source"], r["job_id"], flag))
        lines.append("   %s | filed %s | status: %s | %s" % (
            money(r["cost"]), r["filing_date"] or "n/a", r["status"] or "n/a", ", ".join(r["matched_terms"])))
        lines.append("   owner: %s | engineer: %s%s" % (
            r["owner"] or "n/a", r["engineer"] or "n/a", (" / " + r["engineer_firm"]) if r["engineer_firm"] else ""))
        lines.append("   approved: %s | work permit: %s | GC: %s | mechanical contractor: %s" % (
            "yes" if r["plans_approved"] else "no", "yes" if r["work_permit_issued"] else "no",
            r["general_contractor"] or "not on record", r["mechanical_contractor"] or "not on record"))
        for reason in r["verify_reasons"]:
            lines.append("   verify: " + reason)
        text = r["description"]
        lines.append("   " + (text if len(text) <= 240 else text[:237] + "..."))
    lines.append("")
    lines.append("%d rows. by source: %s. by stage: %s." % (
        len(records), json.dumps(counts(records, "source")), json.dumps(counts(records, "stage"))))
    return "\n".join(lines)


def emit(records, warnings, args, title, extra=None, extra_lines=None):
    shown = records[:args.limit] if args.limit else records
    if args.json:
        print(render_json(shown, warnings, dict({"total_before_limit": len(records)}, **(extra or {}))))
    elif args.csv:
        sys.stdout.write(render_csv(shown))
        for w in warnings:
            print("WARNING: " + w, file=sys.stderr)
    else:
        print(render_text(shown, warnings, title, extra_lines))


# ---------------------------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------------------------

def make_parser():
    parser = argparse.ArgumentParser(
        prog="dob_scan",
        description="Find early-stage NYC mechanical/HVAC projects from NYC Open Data (DOB filings + permits).")
    parser.add_argument("--version", action="version", version="dob_scan " + __version__)
    sub = parser.add_subparsers(dest="verb", required=True)

    def common(p, default_days):
        p.add_argument("--days", type=int, default=default_days, help="look back this many days (default %d)" % default_days)
        p.add_argument("--borough", default="", help="comma list: manhattan, bronx, brooklyn, queens, staten island")
        p.add_argument("--keywords", default="", help="comma list that REPLACES the default equipment keywords")
        p.add_argument("--min-cost", type=float, default=0.0, help="drop filings with a known cost below this (unknown cost is kept)")
        p.add_argument("--basis", choices=("activity", "filed"), default="activity",
                       help="activity: filed or changed status in the window (default); filed: filed in the window")
        p.add_argument("--include-public", action="store_true", help="keep public owners (NYCHA, SCA, CUNY, agencies)")
        p.add_argument("--include-closed", action="store_true", help="also show completed and withdrawn jobs")
        p.add_argument("--no-permits", action="store_true", help="skip the permit join (faster; contractor status unknown)")
        p.add_argument("--limit", type=int, default=0, help="show at most this many rows (0 = all)")
        p.add_argument("--max-rows", type=int, default=20000, help="safety cap per dataset query")
        fmt = p.add_mutually_exclusive_group()
        fmt.add_argument("--json", action="store_true", help="JSON output")
        fmt.add_argument("--csv", action="store_true", help="CSV output")

    scan = sub.add_parser("scan", help="recent mechanical filings, joined to permits and ranked by stage")
    common(scan, 14)
    new = sub.add_parser("new", help="only NEW filings and STATUS CHANGES since the last run")
    common(new, 7)
    new.add_argument("--state", default=DEFAULT_STATE, help="seen-state file (default %s)" % DEFAULT_STATE)
    new.add_argument("--dry-run", action="store_true", help="report but do not update the state file")
    return parser


def run(argv=None):
    args = make_parser().parse_args(argv)
    if args.days < 1:
        raise SystemExit("error: --days must be at least 1")
    args.keyword_list = [k for k in (x.strip() for x in args.keywords.split(",")) if k]
    health = {}
    records, warnings = build_records(args, health=health)

    if args.verb == "scan":
        emit(records, warnings, args, "NYC DOB mechanical filings, last %d days (%s)" % (args.days, args.basis))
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
