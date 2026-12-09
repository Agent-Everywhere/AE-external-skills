"""nyc-dob-mechanical-filings plugin: manifests agree, the CLI's pure logic is correct, and the text stays neutral.

Offline: the NYC Open Data calls are replaced with fixture rows modeled on the live datasets (DOB NOW filings
w9ak-ipjd, legacy BIS filings ic3t-wcy2, DOB NOW permits rbx6-tga4, legacy BIS permits ipu4-2q9a). No network.
Run from the repo root:  python3 -m pytest -q tests
"""
import contextlib
import csv
import datetime as dt
import importlib.util
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "build"))
import sync_runtime  # noqa: E402

PLUGIN = ROOT / "plugins" / "nyc-dob-mechanical-filings"
SKILL = PLUGIN / "skills" / "nyc-dob-mechanical-filings"
SCRIPT = SKILL / "scripts" / "dob_scan.py"

spec = importlib.util.spec_from_file_location("dob_scan", SCRIPT)
dob = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dob)
dob.SLEEP_BETWEEN = 0

TODAY = dt.date(2026, 12, 9)


def now_row(**kw):
    row = {
        "job_filing_number": "M01000001-I1", "filing_status": "Plan Examiner Review", "house_no": "100",
        "street_name": "EXAMPLE STREET", "borough": "Manhattan", "bin": "1000001", "bbl": "1001230001",
        "applicant_first_name": "Pat", "applicant_last_name": "Engineer", "applicant_professional_title": "PE",
        "applicant_business_name": "EXAMPLE ENGINEERING PC", "owner_s_business_name": "100 EXAMPLE ASSOCIATES LLC",
        "owner_first_name": "Sam", "owner_last_name": "Owner", "owner_type": "Corporation",
        "filing_representative_business_name": "EXAMPLE EXPEDITING", "initial_cost": "120000",
        "filing_date": "2026-12-01T00:00:00.000", "current_status_date": "2026-12-04T10:00:00.000",
        "mechanical_systems_work_type_": "YES", "job_type": "Alteration",
        "job_description": "Install new PTAC units in 12 apartments. No change to use, egress or occupancy.",
    }
    row.update(kw)
    return row


def bis_row(**kw):
    row = {
        "job__": "123456789", "doc__": "01", "borough": "BROOKLYN", "house__": "55", "street_name": "SAMPLE AVENUE",
        "bin__": "3000001", "bbl": "3001230001", "job_type": "A2", "job_status": "P",
        "job_status_descrp": "PLAN EXAM - APPROVED", "latest_action_date": "12/03/2026", "mechanical": "X",
        "applicant_s_first_name": "LEE", "applicant_s_last_name": "DESIGNER", "applicant_professional_title": "RA",
        "pre__filing_date": "11/20/2026", "approved": "12/02/2026", "initial_cost": "$85000.00",
        "owner_type": "CORPORATION", "owner_s_business_name": "SAMPLE REALTY CORP", "city_owned": "N",
        "withdrawal_flag": "0", "job_description": "REPLACE EXISTING FAN COIL UNITS WITH NEW, 3 TONS EACH.",
    }
    row.update(kw)
    return row


def now_permit(job, work_type="Mechanical Systems", business="EXAMPLE MECHANICAL INC", lic="GC", issued="2026-12-05T00:00:00.000"):
    return {"job_filing_number": job, "work_type": work_type, "permit_status": "Permit Issued", "issued_date": issued,
            "applicant_business_name": business, "permittee_s_license_type": lic}


def bis_permit(job, ptype="EW", sub="MH", business="SAMPLE AIR INC", lic="GC", doc="01", issued="12/04/2026"):
    return {"job__": job, "job_doc___": doc, "permit_type": ptype, "permit_subtype": sub, "permit_status": "ISSUED",
            "issuance_date": issued, "permittee_s_business_name": business, "permittee_s_license_type": lic,
            "permittee_s_phone__": "5550100"}


TERMS = dob.build_terms([])


def classified(rec, permits=None, failed=False):
    return dob.attach_permits(rec, permits or [], failed)


class Normalization(unittest.TestCase):
    def test_dob_now_row_maps_to_the_common_record(self):
        rec = dob.normalize_now(now_row(), TERMS)
        self.assertEqual(rec["source"], "dob_now")
        self.assertEqual(rec["job_id"], "M01000001-I1")
        self.assertEqual(rec["address"], "100 EXAMPLE STREET")
        self.assertEqual(rec["borough"], "MANHATTAN")
        self.assertEqual(rec["bin"], "1000001")
        self.assertEqual(rec["filing_date"], "2026-12-01")
        self.assertEqual(rec["status_date"], "2026-12-04")
        self.assertEqual(rec["cost"], 120000.0)
        self.assertEqual(rec["owner"], "100 EXAMPLE ASSOCIATES LLC")
        self.assertEqual(rec["engineer"], "Pat Engineer (PE)")
        self.assertEqual(rec["engineer_firm"], "EXAMPLE ENGINEERING PC")
        self.assertEqual(rec["matched_terms"], ["PTAC"])
        self.assertFalse(rec["plans_approved"])
        self.assertFalse(rec["work_permit_issued"])

    def test_owner_falls_back_to_the_person_when_the_business_is_not_applicable(self):
        rec = dob.normalize_now(now_row(owner_s_business_name="Not Applicable"), TERMS)
        self.assertEqual(rec["owner"], "Sam Owner")

    def test_dob_now_dates_and_status_drive_the_answers(self):
        rec = dob.normalize_now(now_row(filing_status="Approved", approved_date="2026-12-02T09:00:00.000"), TERMS)
        self.assertTrue(rec["plans_approved"])
        self.assertFalse(rec["work_permit_issued"])
        rec = dob.normalize_now(now_row(filing_status="Permit Entire", first_permit_date="2026-12-05T00:00:00.000"), TERMS)
        self.assertTrue(rec["work_permit_issued"])

    def test_legacy_bis_row_maps_to_the_common_record(self):
        rec = dob.normalize_bis(bis_row(), TERMS)
        self.assertEqual(rec["source"], "dob_bis")
        self.assertEqual(rec["job_id"], "123456789-01")
        self.assertEqual(rec["address"], "55 SAMPLE AVENUE")
        self.assertEqual(rec["borough"], "BROOKLYN")
        self.assertEqual(rec["filing_date"], "2026-11-20")
        self.assertEqual(rec["status_date"], "2026-12-03")
        self.assertEqual(rec["cost"], 85000.0)
        self.assertEqual(rec["engineer"], "LEE DESIGNER (RA)")
        self.assertEqual(rec["matched_terms"], ["fan coil"])
        self.assertTrue(rec["plans_approved"])
        self.assertFalse(rec["work_permit_issued"])

    def test_cost_text_is_cast_locally_and_zero_is_unknown(self):
        self.assertEqual(dob.parse_cost("$29500.00"), 29500.0)
        self.assertEqual(dob.parse_cost("37850"), 37850.0)
        self.assertEqual(dob.parse_cost("1,250,000"), 1250000.0)
        for blank in ("", None, "$0.00", "0", "n/a"):
            self.assertIsNone(dob.parse_cost(blank))

    def test_both_date_formats_parse(self):
        self.assertEqual(dob.parse_date("2026-12-01T00:00:00.000"), dt.date(2026, 12, 1))
        self.assertEqual(dob.parse_date("12/03/2026"), dt.date(2026, 12, 3))
        self.assertIsNone(dob.parse_date(""))
        self.assertIsNone(dob.parse_date("not a date"))


class Keywords(unittest.TestCase):
    def match(self, text):
        return dob.match_terms(text, TERMS)

    def test_each_default_term_matches(self):
        cases = {
            "PTAC": "Replace PTACs in all units",
            "packaged terminal": "new packaged terminal air conditioners",
            "water source heat pump": "water source heat pump loop",
            "fan coil": "install fan-coil units and FCUs",
            "heat pump": "ductless split heat pumps",
            "VRF/VRV": "VRF system with outdoor condensing units",
            "HVAC replacement": "Replacement of existing HVAC equipment on roof",
            "mechanical upgrade": "Upgrade of mechanical systems throughout",
            "heating/cooling alteration": "alteration to the heating and cooling plant",
        }
        for label, text in cases.items():
            with self.subTest(term=label):
                self.assertIn(label, self.match(text))

    def test_short_acronyms_need_a_word_boundary(self):
        self.assertEqual(self.match("PROVIDE ELECTRICAL, STRUCTURAL AND PLUMBING WORK AS PER PLANS"), [])
        self.assertNotIn("PTAC", self.match("PTACTICS"))
        self.assertNotIn("fan coil", self.match("a scarcu unit"))

    def test_nothing_matches_an_empty_or_unrelated_description(self):
        self.assertEqual(self.match(""), [])
        self.assertEqual(self.match(None), [])
        self.assertEqual(self.match("Interior partitions and new egress stair."), [])

    def test_custom_keywords_replace_the_defaults(self):
        terms = dob.build_terms(["chiller", "cooling tower"])
        self.assertEqual([t[0] for t in terms], ["chiller", "cooling tower"])
        self.assertEqual(dob.match_terms("Replace roof CHILLER and Cooling-Tower", terms), ["chiller", "cooling tower"])
        self.assertEqual(dob.match_terms("Install PTAC units", terms), [])

    def test_server_filter_is_a_quoted_like_clause(self):
        clause = dob.like_clause("job_description", dob.build_terms(["o'neil unit"]))
        self.assertEqual(clause, "(upper(job_description) like '%O''NEIL UNIT%' OR upper(job_description) like "
                                 "'%O''NEIL-UNIT%' OR upper(job_description) like '%O''NEILUNIT%')")
        self.assertIn("like '%PTAC%'", dob.like_clause("job_description", TERMS))

    def test_server_filter_covers_spacing_variants_for_defaults_and_custom_keywords(self):
        default = dob.like_clause("job_description", TERMS)
        for frag in ("FAN COIL", "FAN-COIL", "FANCOIL", "HEAT PUMP", "HEAT-PUMP", "HEATPUMP", "PACKAGED TERMINAL",
                     "PACKAGEDTERMINAL", "WATER-SOURCE", "WATERSOURCE", "VARIABLE REFRIGERANT", "VARIABLE-REFRIGERANT"):
            self.assertIn("like '%" + frag + "%'", default)
        custom = dob.like_clause("job_description", dob.build_terms(["cooling  tower", "chiller"]))
        for frag in ("COOLING TOWER", "COOLING-TOWER", "COOLINGTOWER", "CHILLER"):
            self.assertIn("like '%" + frag + "%'", custom)
        self.assertEqual(custom.count("CHILLER"), 1)
        # the local regex stays the judge of what really matches
        terms = dob.build_terms(["cooling tower"])
        for text in ("COOLINGTOWER replaced", "cooling-tower", "Cooling   Tower"):
            self.assertEqual(dob.match_terms(text, terms), ["cooling tower"])

    def test_equipment_hints(self):
        self.assertIn("existing", dob.equipment_hints("Replace existing units"))
        self.assertIn("in kind", dob.equipment_hints("PTAC replacement, in-kind"))
        self.assertIn("capacity", dob.equipment_hints("two 5 ton heat pumps"))
        self.assertIn("model number", dob.equipment_hints("Install unit model RAC-12K1"))
        self.assertEqual(dob.equipment_hints("Install new PTAC units in 12 apartments."), [])
        # a job number or a refrigerant name is not a model number
        self.assertEqual(dob.equipment_hints("filed with ALT CO M01482806-I1 using R-410A"), [])


class Stages(unittest.TestCase):
    def test_filed_open(self):
        rec = classified(dob.normalize_now(now_row(), TERMS))
        self.assertEqual(rec["stage"], "filed_open")
        self.assertEqual(rec["stage_priority"], 1)
        self.assertFalse(rec["verify"])
        self.assertFalse(rec["mech_contractor_named"])

    def test_approved_no_permit(self):
        rec = classified(dob.normalize_now(now_row(filing_status="Approved", approved_date="2026-12-02T00:00:00.000"), TERMS))
        self.assertEqual(rec["stage"], "approved_no_permit")
        self.assertTrue(rec["plans_approved"])
        self.assertFalse(rec["work_permit_issued"])

    def test_permit_without_a_mechanical_permittee(self):
        row = now_row(filing_status="Permit Entire", approved_date="2026-12-02T00:00:00.000")
        permits = [dob.normalize_now_permit(now_permit("M01000001-I1", "General Construction", "EXAMPLE BUILDERS", "GC"))]
        rec = classified(dob.normalize_now(row, TERMS), permits)
        self.assertEqual(rec["stage"], "permitted_no_mech_contractor")
        self.assertTrue(rec["gc_named"])
        self.assertEqual(rec["general_contractor"], "EXAMPLE BUILDERS")
        self.assertFalse(rec["mech_contractor_named"])
        self.assertTrue(rec["verify"])

    def test_a_named_contractor_lowers_priority_but_never_marks_the_job_lost(self):
        row = now_row(filing_status="Permit Entire", approved_date="2026-12-02T00:00:00.000")
        permits = [dob.normalize_now_permit(now_permit("M01000001-I1"))]
        rec = classified(dob.normalize_now(row, TERMS), permits)
        self.assertEqual(rec["stage"], "permitted_contractor_named")
        self.assertEqual(rec["mechanical_contractor"], "EXAMPLE MECHANICAL INC")
        self.assertEqual(rec["mechanical_permit_date"], "2026-12-05")
        self.assertTrue(rec["verify"])
        self.assertTrue(any("procurement" in r for r in rec["verify_reasons"]))
        self.assertNotIn(rec["stage"], dob.HIDDEN_STAGES)
        self.assertGreater(rec["stage_priority"], dob.STAGES["filed_open"])
        self.assertGreater(rec["stage_priority"], dob.STAGES["approved_no_permit"])
        self.assertLess(rec["stage_priority"], dob.STAGES["completed"])

    def test_stage_order_is_filed_then_approved_then_permitted(self):
        s = dob.STAGES
        self.assertLess(s["filed_open"], s["approved_no_permit"])
        self.assertLess(s["approved_no_permit"], s["permitted_no_mech_contractor"])
        self.assertLess(s["permitted_no_mech_contractor"], s["permitted_contractor_named"])

    def test_closed_and_withdrawn_filings_get_hidden_stages(self):
        self.assertEqual(classified(dob.normalize_now(now_row(filing_status="LOC Issued"), TERMS))["stage"], "completed")
        self.assertEqual(classified(dob.normalize_now(now_row(filing_status="Filing Withdrawn"), TERMS))["stage"], "withdrawn")
        self.assertEqual(classified(dob.normalize_bis(bis_row(job_status="X"), TERMS))["stage"], "completed")

    def test_a_failed_permit_lookup_sets_verify(self):
        rec = classified(dob.normalize_now(now_row(), TERMS), failed=True)
        self.assertEqual(rec["stage"], "filed_open")
        self.assertTrue(rec["verify"])
        self.assertTrue(any("permit lookup failed" in r for r in rec["verify_reasons"]))

    def test_equipment_hint_flags_verify(self):
        rec = classified(dob.normalize_now(now_row(job_description="Replace existing PTAC units in kind."), TERMS))
        self.assertTrue(rec["verify"])
        self.assertIn("in kind", rec["equipment_hints"])

    def test_legacy_mechanical_permit_is_ew_mh_and_prefers_the_same_doc(self):
        permits = [dob.normalize_bis_permit(p) for p in (
            bis_permit("123456789", business="OTHER DOC AIR", doc="02", issued="12/06/2026"),
            bis_permit("123456789", business="SAME DOC AIR", doc="01", issued="12/01/2026"),
            bis_permit("123456789", ptype="PL", sub="", business="PLUMBER", lic="MP"),
        )]
        rec = classified(dob.normalize_bis(bis_row(job_status="R", job_status_descrp="PERMIT ISSUED - ENTIRE JOB/WORK"), TERMS), permits)
        self.assertEqual(rec["mechanical_contractor"], "SAME DOC AIR")
        self.assertEqual(rec["stage"], "permitted_contractor_named")
        plumbing = dob.normalize_bis_permit(bis_permit("1", ptype="PL", sub=""))
        self.assertEqual(plumbing["kind"], "other")

    def test_general_contractor_is_never_read_off_a_mechanical_permit(self):
        row = now_row(filing_status="Permit Entire", approved_date="2026-12-02T00:00:00.000")
        only_mech = [dob.normalize_now_permit(now_permit("M01000001-I1", lic="GC", business="MECH CO"))]
        rec = classified(dob.normalize_now(row, TERMS), only_mech)
        self.assertEqual(rec["mechanical_contractor"], "MECH CO")
        self.assertFalse(rec["gc_named"])
        self.assertEqual(rec["general_contractor"], "")
        both = only_mech + [dob.normalize_now_permit(now_permit("M01000001-I1", "General Construction", "BUILD CO", "GC"))]
        rec = classified(dob.normalize_now(row, TERMS), both)
        self.assertEqual((rec["general_contractor"], rec["mechanical_contractor"]), ("BUILD CO", "MECH CO"))
        by_work_type = [dob.normalize_now_permit(now_permit("M01000001-I1", "General Construction", "BUILD CO", "R"))]
        self.assertTrue(classified(dob.normalize_now(row, TERMS), by_work_type)["gc_named"])
        bis = [dob.normalize_bis_permit(bis_permit("123456789", business="AIR CO", lic="GC"))]
        rec = classified(dob.normalize_bis(bis_row(job_status="R"), TERMS), bis)
        self.assertFalse(rec["gc_named"])

    def test_legacy_other_doc_mechanical_permit_is_only_a_related_hint(self):
        permits = [dob.normalize_bis_permit(bis_permit("123456789", business="OTHER DOC AIR", doc="02"))]
        rec = classified(dob.normalize_bis(bis_row(), TERMS), permits)   # plan approved, doc 01
        self.assertFalse(rec["mech_contractor_named"])
        self.assertFalse(rec["work_permit_issued"])
        self.assertEqual(rec["mechanical_contractor"], "")
        self.assertEqual(rec["stage"], "approved_no_permit")
        self.assertEqual(rec["related_mechanical_contractor"], "OTHER DOC AIR")
        self.assertTrue(any("another document" in r and "OTHER DOC AIR" in r for r in rec["verify_reasons"]))

    def test_legacy_permit_must_be_issued_to_count(self):
        def stage_for(status):
            p = bis_permit("123456789", business="SAME DOC AIR")
            p["permit_status"] = status
            rec = classified(dob.normalize_bis(bis_row(), TERMS), [dob.normalize_bis_permit(p)])
            return rec["stage"], rec["work_permit_issued"]
        self.assertEqual(stage_for("IN PROCESS"), ("approved_no_permit", False))
        self.assertEqual(stage_for("REVOKED"), ("approved_no_permit", False))
        self.assertEqual(stage_for("ISSUED"), ("permitted_contractor_named", True))
        self.assertEqual(stage_for("RE-ISSUED"), ("permitted_contractor_named", True))

    def test_legacy_status_e_is_approved(self):
        rec = classified(dob.normalize_bis(bis_row(job_status="E", approved="", job_status_descrp="APPLICATION PROCESSED - NO PLAN EXAM"), TERMS))
        self.assertTrue(rec["plans_approved"])
        self.assertEqual(rec["stage"], "approved_no_permit")

    def test_dob_now_permit_ties_break_on_the_work_permit_number(self):
        def mech(seq, business):
            row = now_permit("M01000001-I1", business=business)
            row["work_permit"] = seq
            return dob.normalize_now_permit(row)
        row = now_row(filing_status="Permit Entire", approved_date="2026-12-02T00:00:00.000")
        for order in ([mech("M01000001-I1-MH", "FIRST"), mech("M01000001-I1-MH2", "SECOND")],
                      [mech("M01000001-I1-MH2", "SECOND"), mech("M01000001-I1-MH", "FIRST")]):
            self.assertEqual(classified(dob.normalize_now(row, TERMS), order)["mechanical_contractor"], "SECOND")

    def test_boiler_equipment_counts_as_mechanical_but_is_noted(self):
        row = now_row(filing_status="Permit Entire", approved_date="2026-12-02T00:00:00.000")
        rec = classified(dob.normalize_now(row, TERMS), [dob.normalize_now_permit(now_permit("M01000001-I1", "Boiler Equipment", "BOILER CO", "OB"))])
        self.assertTrue(rec["mech_contractor_named"])
        self.assertEqual(rec["stage"], "permitted_contractor_named")
        self.assertTrue(any("Boiler Equipment" in r for r in rec["verify_reasons"]))

    def test_sort_is_scope_then_cost_then_recency_and_stage_is_only_a_tiebreak(self):
        a = classified(dob.normalize_now(now_row(job_filing_number="A1", initial_cost="10000"), TERMS))
        b = classified(dob.normalize_now(now_row(job_filing_number="B1", initial_cost="900000"), TERMS))
        c = classified(dob.normalize_now(now_row(job_filing_number="C1", filing_status="Approved",
                                                 approved_date="2026-12-02T00:00:00.000", initial_cost="5000000"), TERMS))
        d = classified(dob.normalize_now(now_row(job_filing_number="D1", initial_cost=""), TERMS))
        ordered = [r["job_id"] for r in sorted([a, b, d, c], key=dob.sort_key)]
        self.assertEqual(ordered, ["C1", "B1", "A1", "D1"])   # all multi-unit: an approved job is not demoted below filed
        e = classified(dob.normalize_now(now_row(job_filing_number="E1", initial_cost="1000", filing_date="2026-12-08T00:00:00.000"), TERMS))
        f = classified(dob.normalize_now(now_row(job_filing_number="F1", initial_cost="1000", filing_date="2026-12-01T00:00:00.000"), TERMS))
        self.assertEqual([r["job_id"] for r in sorted([f, e], key=dob.sort_key)], ["E1", "F1"])   # recency after cost


class PublicOwners(unittest.TestCase):
    def test_owner_types_and_names_are_public(self):
        yes = [("NYCHA/HHC Owned and Operated", "x"), ("School Construction Authority", "x"), ("NYC Agency", "x"),
               ("Corporation", "NYCHA HARBORVIEW HOUSES"), ("Corporation", "NEW YORK CITY SCHOOL CONSTRUCTION AUTHORITY"),
               ("Corporation", "CUNY - BARUCH"), ("Corporation", "DCAS"), ("Individual", "DEPARTMENT OF EDUCATION"),
               ("Other Government Owned and Operated", "x"), ("OTHER GOV'T AGENCY", "x"), ("NYCHA", "x")]
        for owner_type, name in yes:
            with self.subTest(owner_type=owner_type, name=name):
                self.assertTrue(dob.is_public_owner(name, owner_type))
        self.assertTrue(dob.is_public_owner("Anyone", "CORPORATION", city_owned=True))

    def test_private_owners_are_kept(self):
        for owner_type, name in [("Corporation", "100 EXAMPLE ASSOCIATES LLC"), ("Individual", "Sam Owner"),
                                 ("Partnership", "SCARSDALE PARTNERS"), ("Non-Profit Organization Owned and Operated", "EXAMPLE FOUNDATION")]:
            with self.subTest(name=name):
                self.assertFalse(dob.is_public_owner(name, owner_type))


class FakeApi:
    """Stands in for fetch_json: filings by dataset, permits filtered by the job keys in the $where."""

    def __init__(self, now=(), bis=(), now_permits=(), bis_permits=(), fail=()):
        self.data = {dob.DS_NOW_FILINGS: list(now), dob.DS_BIS_FILINGS: list(bis),
                     dob.DS_NOW_PERMITS: list(now_permits), dob.DS_BIS_PERMITS: list(bis_permits)}
        self.fail = set(fail)
        self.calls = []

    def __call__(self, dataset, params):
        self.calls.append((dataset, dict(params)))
        if dataset in self.fail:
            raise dob.FetchError("%s: simulated outage" % dataset)
        rows = self.data[dataset]
        offset, limit = int(params.get("$offset", 0)), int(params.get("$limit", 1000))
        if dataset in (dob.DS_NOW_PERMITS, dob.DS_BIS_PERMITS):
            keys = set(re.findall(r"'([^']*)'", params["$where"]))
            rows = [r for r in rows if (r.get("job_filing_number") or r.get("job__")) in keys]
        return rows[offset:offset + limit]


def parse(*argv):
    args = dob.make_parser().parse_args(list(argv))
    args.keyword_list = [k for k in (x.strip() for x in args.keywords.split(",")) if k]
    return args


def run_cli(api, *argv):
    out, err = io.StringIO(), io.StringIO()
    with mock.patch.object(dob, "fetch_json", api), mock.patch.object(dob, "_today", return_value=TODAY), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = dob.run(list(argv))
    return code, out.getvalue(), err.getvalue()


class EndToEnd(unittest.TestCase):
    def build(self, api, *argv):
        with mock.patch.object(dob, "fetch_json", api):
            return dob.build_records(parse(*argv), today=TODAY)

    def fixtures(self):
        return FakeApi(
            now=[
                now_row(job_filing_number="M01000001-I1"),                                    # filed_open
                now_row(job_filing_number="M01000002-I1", filing_status="Permit Entire",      # contractor named
                        approved_date="2026-11-20T00:00:00.000", initial_cost="400000"),
                now_row(job_filing_number="M01000003-I1", owner_type="NYCHA/HHC Owned and Operated"),   # public
                now_row(job_filing_number="M01000004-I1", job_description="Interior partitions only."),  # no keyword hit
                now_row(job_filing_number="M01000005-I1", filing_status="Filing Withdrawn"),  # withdrawn
            ],
            bis=[bis_row(),
                 bis_row(job__="999000111", latest_action_date="01/05/2026", pre__filing_date="01/02/2026")],  # outside the window
            now_permits=[now_permit("M01000002-I1", lic="R"), now_permit("M01000002-I1", "General Construction", "EXAMPLE BUILDERS")],
        )

    def test_scan_joins_ranks_and_drops(self):
        recs, warnings = self.build(self.fixtures(), "scan", "--days", "7")
        self.assertEqual(warnings, [])
        ids = [r["job_id"] for r in recs]
        self.assertEqual(ids, ["M01000002-I1", "M01000001-I1", "123456789-01"])   # same scope: cost, then recency
        self.assertEqual([r["stage"] for r in recs], ["permitted_contractor_named", "filed_open", "approved_no_permit"])
        named = recs[0]
        self.assertEqual(named["mechanical_contractor"], "EXAMPLE MECHANICAL INC")
        self.assertEqual(named["general_contractor"], "EXAMPLE BUILDERS")
        self.assertTrue(named["verify"])

    def test_the_legacy_text_dates_are_filtered_locally(self):
        api = self.fixtures()
        recs, _ = self.build(api, "scan", "--days", "7")
        self.assertNotIn("999000111-01", [r["job_id"] for r in recs])
        where = [p["$where"] for ds, p in api.calls if ds == dob.DS_BIS_FILINGS][0]
        self.assertIn("latest_action_date like '12/%/2026'", where)
        self.assertNotIn(">=", where)   # never a string comparison on the text dates

    def test_public_owners_are_dropped_unless_asked(self):
        recs, _ = self.build(self.fixtures(), "scan", "--days", "7", "--include-public")
        self.assertIn("M01000003-I1", [r["job_id"] for r in recs])

    def test_closed_are_hidden_unless_asked(self):
        recs, _ = self.build(self.fixtures(), "scan", "--days", "7", "--include-closed")
        self.assertIn("M01000005-I1", [r["job_id"] for r in recs])

    def test_min_cost_drops_known_low_cost_but_keeps_unknown(self):
        api = FakeApi(now=[now_row(job_filing_number="A1", initial_cost="1000"),
                           now_row(job_filing_number="B1", initial_cost="500000"),
                           now_row(job_filing_number="C1", initial_cost="")])
        recs, _ = self.build(api, "scan", "--days", "7", "--min-cost", "50000")
        self.assertEqual(sorted(r["job_id"] for r in recs), ["B1", "C1"])

    def test_filters_are_sent_to_the_server(self):
        api = self.fixtures()
        self.build(api, "scan", "--days", "7", "--borough", "queens,staten island", "--basis", "filed")
        where = [p["$where"] for ds, p in api.calls if ds == dob.DS_NOW_FILINGS][0]
        self.assertIn("mechanical_systems_work_type_='YES'", where)
        self.assertIn("filing_date >= '2026-12-02T00:00:00'", where)
        self.assertNotIn("current_status_date", where)
        self.assertIn("upper(borough) in ('QUEENS','STATEN ISLAND')", where)
        self.assertIn("like '%PTAC%'", where)

    def test_a_source_outage_is_a_warning_not_a_crash(self):
        recs, warnings = self.build(FakeApi(now=[now_row()], fail=[dob.DS_BIS_FILINGS]), "scan", "--days", "7")
        self.assertEqual([r["job_id"] for r in recs], ["M01000001-I1"])
        self.assertTrue(any("DOB BIS filings unavailable" in w for w in warnings))

    def test_a_permit_outage_flags_verify_on_every_row(self):
        recs, warnings = self.build(FakeApi(now=[now_row()], fail=[dob.DS_NOW_PERMITS]), "scan", "--days", "7")
        self.assertTrue(recs[0]["verify"])
        self.assertTrue(any("permit lookup" in w for w in warnings))

    def test_paging_collects_every_page(self):
        many = [now_row(job_filing_number="J%04d-I1" % i) for i in range(2500)]
        with mock.patch.object(dob, "fetch_json", FakeApi(now=many)):
            rows, truncated = dob.fetch_all(dob.DS_NOW_FILINGS, {}, "job_filing_number")
        self.assertEqual(len(rows), 2500)
        self.assertFalse(truncated)

    def test_fetch_all_reports_truncation_only_when_more_rows_exist(self):
        many = [now_row(job_filing_number="J%04d-I1" % i) for i in range(30)]
        with mock.patch.object(dob, "fetch_json", FakeApi(now=many)):
            rows, truncated = dob.fetch_all(dob.DS_NOW_FILINGS, {}, "job_filing_number", max_rows=20)
            self.assertEqual((len(rows), truncated), (20, True))
            rows, truncated = dob.fetch_all(dob.DS_NOW_FILINGS, {}, "job_filing_number", max_rows=30)
            self.assertEqual((len(rows), truncated), (30, False))   # an exact fit is not a cut-off

    def test_a_truncated_source_warns_and_marks_the_result_incomplete(self):
        api = FakeApi(now=[now_row(job_filing_number="J%d-I1" % i) for i in range(5)])
        health = {}
        with mock.patch.object(dob, "fetch_json", api):
            recs, warnings = dob.build_records(parse("scan", "--days", "7", "--max-rows", "3"), today=TODAY, health=health)
        self.assertEqual(len(recs), 3)
        self.assertTrue(any("DOB NOW filings truncated" in w for w in warnings))
        self.assertIn("DOB NOW filings truncated", health["incomplete"])

    def test_truncated_permit_rows_count_as_a_failed_lookup(self):
        api = FakeApi(now=[now_row()], now_permits=[now_permit("M01000001-I1", "General Construction", "B%d" % i, "GC")
                                                    for i in range(4)])
        health = {}
        with mock.patch.object(dob, "fetch_json", api):
            recs, warnings = dob.build_records(parse("scan", "--days", "7", "--max-rows", "2"), today=TODAY, health=health)
        self.assertTrue(any("permit lookup problem" in w and "truncated" in w for w in warnings))
        self.assertIn("permit lookup failed", health["incomplete"])
        self.assertTrue(recs[0]["verify"])

    def run_cli(self, api, *argv):
        return run_cli(api, *argv)

    def test_scan_json_has_rows_counts_and_stage(self):
        code, out, _ = self.run_cli(self.fixtures(), "scan", "--days", "7", "--json")
        self.assertEqual(code, 0)
        doc = json.loads(out)
        self.assertEqual(doc["count"], 3)
        self.assertEqual(doc["by_source"], {"dob_now": 2, "dob_bis": 1})
        self.assertEqual(doc["by_stage"]["filed_open"], 1)
        self.assertTrue(all(r["stage"] for r in doc["rows"]))
        self.assertFalse(any(k.startswith("_") for r in doc["rows"] for k in r))

    def test_scan_csv_and_text(self):
        _, out, _ = self.run_cli(self.fixtures(), "scan", "--days", "7", "--csv")
        lines = out.strip().splitlines()
        self.assertTrue(lines[0].startswith("source,job_id,scope,stage"))
        for column in ("applicant_name", "applicant_title", "applicant_license", "applicant_business", "owner_business",
                       "filing_representative", "work_on_floor", "portal_url"):
            self.assertIn(column, lines[0].split(","))
        self.assertEqual(len(lines), 4)
        _, text, _ = self.run_cli(self.fixtures(), "scan", "--days", "7")
        self.assertIn("== multi-unit ==", text)
        self.assertIn("stage: filed_open", text)
        self.assertIn("[VERIFY]", text)


class SeenState(unittest.TestCase):
    def rec(self, job, status="Plan Examiner Review", **kw):
        return classified(dob.normalize_now(now_row(job_filing_number=job, filing_status=status, **kw), TERMS))

    def test_first_run_reports_everything_as_new_and_records_it(self):
        reported, state = dob.diff_against_state([self.rec("A1"), self.rec("B1")], {"seen": {}}, TODAY)
        self.assertEqual([r["change"] for r in reported], ["NEW", "NEW"])
        self.assertEqual(sorted(state["seen"]), ["dob_now:A1", "dob_now:B1"])
        self.assertEqual(state["seen"]["dob_now:A1"]["first_seen"], "2026-12-09")

    def test_second_run_reports_only_new_and_status_changes(self):
        _, state = dob.diff_against_state([self.rec("A1"), self.rec("B1")], {"seen": {}}, TODAY)
        later = TODAY + dt.timedelta(days=1)
        batch = [self.rec("A1"),                                       # unchanged: silent
                 self.rec("B1", "Approved", approved_date="2026-12-08T00:00:00.000"),   # status and stage changed
                 self.rec("C1")]                                       # new
        reported, state2 = dob.diff_against_state(batch, state, later)
        by = {r["job_id"]: r for r in reported}
        self.assertEqual(sorted(by), ["B1", "C1"])
        self.assertEqual(by["C1"]["change"], "NEW")
        self.assertEqual(by["B1"]["change"], "STATUS_CHANGE")
        self.assertEqual(by["B1"]["previous_status"], "Plan Examiner Review")
        self.assertEqual(by["B1"]["previous_stage"], "filed_open")
        self.assertEqual(state2["seen"]["dob_now:A1"]["first_seen"], "2026-12-09")
        self.assertEqual(state2["seen"]["dob_now:A1"]["last_seen"], "2026-12-10")
        self.assertEqual(state2["seen"]["dob_now:B1"]["stage"], "approved_no_permit")

    def test_keys_are_per_source(self):
        a = classified(dob.normalize_now(now_row(job_filing_number="123456789-01"), TERMS))
        b = classified(dob.normalize_bis(bis_row(), TERMS))
        _, state = dob.diff_against_state([a, b], {"seen": {}}, TODAY)
        self.assertEqual(sorted(state["seen"]), ["dob_bis:123456789-01", "dob_now:123456789-01"])

    def test_old_entries_expire(self):
        old = {"seen": {"dob_now:OLD": {"status": "x", "stage": "filed_open", "last_seen": "2024-01-01"}}}
        _, state = dob.diff_against_state([], old, TODAY)
        self.assertEqual(state["seen"], {})

    def test_state_file_round_trip_and_bad_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "sub" / "seen.json")
            state, existed = dob.load_state(path)
            self.assertFalse(existed)
            dob.save_state(path, {"version": 1, "seen": {"k": {"status": "s"}}})
            state, existed = dob.load_state(path)
            self.assertTrue(existed)
            self.assertEqual(state["seen"]["k"]["status"], "s")
            Path(path).write_text("not json")
            with self.assertRaises(SystemExit):
                dob.load_state(path)

    def test_new_verb_end_to_end(self):
        api = FakeApi(now=[now_row(job_filing_number="A1")])
        with tempfile.TemporaryDirectory() as tmp:
            state = str(Path(tmp) / "seen.json")
            _, out, _ = run_cli(api, "new", "--days", "7", "--state", state, "--json")
            doc = json.loads(out)
            self.assertTrue(doc["baseline"])
            self.assertEqual((doc["new_count"], doc["changed_count"]), (1, 0))
            _, out, _ = run_cli(api, "new", "--days", "7", "--state", state, "--json")
            doc = json.loads(out)
            self.assertFalse(doc["baseline"])
            self.assertEqual(doc["count"], 0)
            api.data[dob.DS_NOW_FILINGS] = [now_row(job_filing_number="A1", filing_status="Approved",
                                                    approved_date="2026-12-08T00:00:00.000")]
            _, out, _ = run_cli(api, "new", "--days", "7", "--state", state, "--json")
            doc = json.loads(out)
            self.assertEqual((doc["new_count"], doc["changed_count"]), (0, 1))
            self.assertEqual(doc["rows"][0]["previous_status"], "Plan Examiner Review")

    def test_diff_with_a_limit_records_only_the_rows_it_reports(self):
        batch = [self.rec("A1"), self.rec("B1"), self.rec("C1")]
        reported, state = dob.diff_against_state(batch, {"seen": {}}, TODAY, limit=2)
        self.assertEqual([r["job_id"] for r in reported], ["A1", "B1"])
        self.assertEqual(sorted(state["seen"]), ["dob_now:A1", "dob_now:B1"])
        # a changed row past the limit keeps its old entry, so it is reported again next time
        _, base = dob.diff_against_state([self.rec("A1"), self.rec("B1")], {"seen": {}}, TODAY)
        changed = [self.rec("A1", "Approved", approved_date="2026-12-08T00:00:00.000"),
                   self.rec("B1", "Approved", approved_date="2026-12-08T00:00:00.000")]
        reported, state = dob.diff_against_state(changed, base, TODAY, limit=1)
        self.assertEqual([r["job_id"] for r in reported], ["A1"])
        self.assertEqual(state["seen"]["dob_now:A1"]["status"], "Approved")
        self.assertEqual(state["seen"]["dob_now:B1"]["status"], "Plan Examiner Review")

    def test_new_with_a_limit_saves_only_the_emitted_rows(self):
        api = FakeApi(now=[now_row(job_filing_number="A%d-I1" % i) for i in range(5)])
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "seen.json"
            _, out, _ = run_cli(api, "new", "--days", "7", "--limit", "2", "--state", str(state), "--json")
            doc = json.loads(out)
            self.assertEqual((doc["count"], doc["new_count"], doc["deferred_count"], doc["total_before_limit"]), (2, 2, 3, 5))
            self.assertEqual(len(json.loads(state.read_text())["seen"]), 2)
            _, out, _ = run_cli(api, "new", "--days", "7", "--limit", "10", "--state", str(state), "--json")
            doc = json.loads(out)
            self.assertEqual((doc["count"], doc["deferred_count"]), (3, 0))   # the held-back three, nothing lost
            self.assertEqual(len(json.loads(state.read_text())["seen"]), 5)

    def test_new_does_not_baseline_after_a_failed_permit_lookup_or_with_no_permits(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "seen.json"
            _, out, err = run_cli(FakeApi(now=[now_row()], fail=[dob.DS_NOW_PERMITS]), "new", "--state", str(state), "--json")
            self.assertFalse(state.exists())
            self.assertIn("state file was not updated", err)
            self.assertIn("permit lookup failed", err)
            self.assertFalse(json.loads(out)["state_saved"])
            _, out, err = run_cli(FakeApi(now=[now_row()]), "new", "--state", str(state), "--no-permits", "--json")
            self.assertFalse(state.exists())
            self.assertIn("--no-permits", err)
            run_cli(FakeApi(now=[now_row()]), "new", "--state", str(state), "--json")
            self.assertTrue(state.exists())

    def test_new_does_not_baseline_a_truncated_fetch(self):
        api = FakeApi(now=[now_row(job_filing_number="A%d-I1" % i) for i in range(5)])
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "seen.json"
            _, out, err = run_cli(api, "new", "--days", "7", "--max-rows", "3", "--state", str(state), "--json")
            self.assertFalse(state.exists())
            self.assertIn("truncated", err)
            self.assertTrue(any("truncated" in w for w in json.loads(out)["warnings"]))

    def test_dry_run_and_outage_leave_the_state_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "seen.json"
            run_cli(FakeApi(now=[now_row()]), "new", "--state", str(state), "--dry-run", "--json")
            self.assertFalse(state.exists())
            _, _, err = run_cli(FakeApi(now=[now_row()], fail=[dob.DS_BIS_FILINGS]), "new", "--state", str(state), "--json")
            self.assertFalse(state.exists())
            self.assertIn("state file was not updated", err)


class Helpers(unittest.TestCase):
    def test_month_patterns_span_the_window(self):
        self.assertEqual(dob.month_patterns(dt.date(2026, 11, 25), dt.date(2026, 12, 9)), ["11/%/2026", "12/%/2026"])
        self.assertEqual(dob.month_patterns(dt.date(2025, 12, 20), dt.date(2026, 1, 3)), ["12/%/2025", "01/%/2026"])

    def test_boroughs(self):
        self.assertEqual(dob.parse_boroughs("Manhattan, SI,staten island"), ["MANHATTAN", "STATEN ISLAND"])
        self.assertEqual(dob.parse_boroughs(""), [])
        with self.assertRaises(SystemExit):
            dob.parse_boroughs("narnia")

    def test_fetch_retries_with_backoff_then_succeeds(self):
        calls = []

        class Resp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b'[{"a": 1}]'

        def fake_urlopen(req, timeout=None):
            calls.append(req)
            if len(calls) < 3:
                raise urllib.error.HTTPError(req.full_url, 503, "busy", {}, None)
            return Resp()

        with mock.patch.object(dob.urllib.request, "urlopen", fake_urlopen), mock.patch.object(dob.time, "sleep") as sleep:
            self.assertEqual(dob.fetch_json(dob.DS_NOW_FILINGS, {"$limit": 1}), [{"a": 1}])
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(calls[0].get_header("User-agent"), "nyc-dob-mechanical-filings/0.2")
        self.assertTrue(calls[0].full_url.startswith("https://data.cityofnewyork.us/resource/w9ak-ipjd.json?"))

    def test_fetch_gives_up_and_does_not_retry_a_client_error(self):
        def always_503(req, timeout=None):
            raise urllib.error.HTTPError(req.full_url, 503, "busy", {}, None)

        with mock.patch.object(dob.urllib.request, "urlopen", always_503), mock.patch.object(dob.time, "sleep"):
            with self.assertRaises(dob.FetchError):
                dob.fetch_json("x", {})
        seen = []

        def bad_request(req, timeout=None):
            seen.append(1)
            raise urllib.error.HTTPError(req.full_url, 400, "bad", {}, io.BytesIO(b"query.soql.no-such-column"))

        with mock.patch.object(dob.urllib.request, "urlopen", bad_request), mock.patch.object(dob.time, "sleep"):
            with self.assertRaises(dob.FetchError):
                dob.fetch_json("x", {})
        self.assertEqual(len(seen), 1)

    def test_the_script_uses_only_the_standard_library_and_one_host(self):
        text = SCRIPT.read_text()
        self.assertNotRegex(text, r"(?m)^\s*(import|from)\s+(requests|httpx|aiohttp|pandas|numpy|bs4|lxml)\b")
        # two open-data hosts are fetched; the DOB NOW portal address is only printed for the user to click
        self.assertEqual(sorted(set(re.findall(r"https?://([a-z0-9.\-]+)", text))),
                         ["a810-dobnow.nyc.gov", "data.cityofnewyork.us", "data.ny.gov"])
        self.assertEqual(dob.BASE % "x", "https://data.cityofnewyork.us/resource/x.json")


class ScopeClassification(unittest.TestCase):
    def test_description_cues(self):
        cases = [
            ("Install PTAC units in APT 7C on the 7th floor.", "single-unit"),
            ("Interior renovation of apartment PH4. PTAC replacement.", "single-unit"),
            ("Replace heat pump at unit 12B", "single-unit"),
            ("Replace PTAC on floors 2 to 17.", "building"),
            ("Install fan coil units in all guest rooms.", "building"),
            ("Building-wide PTAC replacement.", "building"),
            ("Replace the hotel's PTAC units", "building"),
            ("Replace existing risers and fan coils.", "building"),
            ("Install new PTAC units in 12 apartments.", "multi-unit"),
            ("Install PTAC in 60 apartments.", "building"),
            ("Replace fan coil units, 3 tons each.", "multi-unit"),
        ]
        for text, want in cases:
            with self.subTest(text=text):
                self.assertEqual(dob.classify_scope(text)[0], want)

    def test_a_named_apartment_beats_a_weak_building_word_but_not_a_strong_one(self):
        self.assertEqual(dob.classify_scope("Replace fan coil in apartment 4F and relocate riser")[0], "single-unit")
        self.assertEqual(dob.classify_scope("PTAC in apartment 4F and all units on the roof")[0], "building")

    def test_the_word_phase_is_not_a_penthouse(self):
        self.assertNotEqual(dob.classify_scope("New fan coils, Phase 2 of the renovation")[0], "single-unit")

    def test_floors_text_and_unit_counts_are_hints(self):
        self.assertEqual(dob.classify_scope("Install PTAC", "Floor Number(s) 2 through 17")[0], "building")
        self.assertEqual(dob.classify_scope("Install PTAC", "Floor Number(s) 2 through 3")[0], "multi-unit")
        self.assertEqual(dob.classify_scope("Install PTAC", "Floor Number(s) 7 through 7")[0], "multi-unit")
        self.assertEqual(dob.classify_scope("Install PTAC in 40 units", "", 45)[0], "building")
        self.assertEqual(dob.classify_scope("Install PTAC in 6 units", "", 45)[0], "multi-unit")

    def test_owner_type_only_decides_when_the_text_is_silent(self):
        self.assertEqual(dob.classify_scope("Install PTAC", "", None, "Condo Unit Owner or Co-Op Tenant-shareholder")[0], "single-unit")
        self.assertEqual(dob.classify_scope("Install PTAC", "", None, "Individual")[0], "single-unit")
        self.assertEqual(dob.classify_scope("Install PTAC", "Floor Number(s) 2 through 5", 80, "Partnership")[0], "building")
        self.assertEqual(dob.classify_scope("Install PTAC", "", None, "Corporation")[0], "multi-unit")
        self.assertEqual(dob.classify_scope("Install PTAC in apartments 2A and 3B", "", None, "Individual")[0], "multi-unit")
        self.assertEqual(dob.classify_scope("Replace PTAC on floors 2 to 17", "", None, "Individual")[0], "building")

    def test_records_carry_scope_floor_and_unit_fields(self):
        rec = dob.normalize_now(now_row(work_on_floor="Floor Number(s) 2 through 17", existing_dwelling_units="120",
                                        proposed_dwelling_units="118", job_description="Replace PTAC units."), TERMS)
        self.assertEqual((rec["scope"], rec["work_on_floor"], rec["existing_dwelling_units"], rec["proposed_dwelling_units"]),
                         ("building", "Floor Number(s) 2 through 17", 120, 118))
        self.assertEqual(rec["portal_url"], dob.PORTAL_URL)
        self.assertIsNone(rec["equipment"])


class ScopeRanking(unittest.TestCase):
    def fixtures(self):
        return FakeApi(now=[
            now_row(job_filing_number="S1-I1", initial_cost="900000", job_description="Install PTAC in APT 7C."),
            now_row(job_filing_number="B1-I1", initial_cost="20000", job_description="Replace PTAC on floors 2 to 17.",
                    filing_status="Permit Entire", approved_date="2026-12-02T00:00:00.000"),
            now_row(job_filing_number="M1-I1", initial_cost="500000", job_description="Install PTAC in 12 apartments."),
            now_row(job_filing_number="B2-I1", initial_cost="800000", job_description="PTAC in all guest rooms."),
        ])

    def build(self, *argv):
        with mock.patch.object(dob, "fetch_json", self.fixtures()):
            return dob.build_records(parse("scan", "--days", "7", *argv), today=TODAY)[0]

    def test_buildings_rank_before_single_units_and_single_units_are_kept(self):
        recs = self.build()
        self.assertEqual([r["job_id"] for r in recs], ["B2-I1", "B1-I1", "M1-I1", "S1-I1"])
        self.assertEqual([r["scope"] for r in recs], ["building", "building", "multi-unit", "single-unit"])
        # a permitted building job still outranks the bigger single-unit job
        self.assertEqual(recs[1]["stage"], "permitted_no_mech_contractor")

    def test_scope_filter(self):
        for flag, want in (("building", ["B2-I1", "B1-I1"]), ("multi", ["M1-I1"]), ("single", ["S1-I1"])):
            with self.subTest(scope=flag):
                self.assertEqual([r["job_id"] for r in self.build("--scope", flag)], want)

    def test_json_counts_by_scope_and_text_headings(self):
        code, out, _ = run_cli(self.fixtures(), "scan", "--days", "7", "--json")
        self.assertEqual(json.loads(out)["by_scope"], {"building": 2, "multi-unit": 1, "single-unit": 1})
        _, text, _ = run_cli(self.fixtures(), "scan", "--days", "7")
        self.assertLess(text.index("== building =="), text.index("== single-unit =="))
        self.assertIn("status: Permit Entire", text)   # the filing status is shown verbatim


class JobGrouping(unittest.TestCase):
    def test_filings_with_one_base_number_become_one_row(self):
        api = FakeApi(now=[
            now_row(job_filing_number="M01320833-P2", filing_status="Approved", approved_date="2026-12-02T00:00:00.000",
                    initial_cost="50000"),
            now_row(job_filing_number="M01320833-S1", filing_status="Permit Entire", approved_date="2026-12-02T00:00:00.000",
                    initial_cost="70000"),
            now_row(job_filing_number="M09999999-I1"),
        ])
        with mock.patch.object(dob, "fetch_json", api):
            recs, _ = dob.build_records(parse("scan", "--days", "7"), today=TODAY)
        self.assertEqual(len(recs), 2)
        job = next(r for r in recs if r["base_job"] == "M01320833")
        self.assertEqual(job["filing_count"], 2)
        self.assertEqual(job["job_id"], "M01320833-S1")          # the furthest-along filing represents the job
        self.assertEqual(job["status"], "Permit Entire")
        self.assertEqual(job["cost"], 70000.0)
        by_number = {f["job_filing_number"]: f for f in job["filings"]}
        self.assertEqual(by_number["M01320833-P2"]["status"], "Approved")
        self.assertEqual(by_number["M01320833-S1"]["kind"], "subsequent")
        self.assertEqual(by_number["M01320833-P2"]["kind"], "post-approval amendment")
        self.assertTrue(all(f["mechanical_systems"] for f in job["filings"]))

    def test_a_withdrawn_filing_does_not_represent_a_live_job(self):
        api = FakeApi(now=[now_row(job_filing_number="M01-I1", filing_status="Filing Withdrawn"),
                           now_row(job_filing_number="M01-P1")])
        with mock.patch.object(dob, "fetch_json", api):
            recs, _ = dob.build_records(parse("scan", "--days", "7"), today=TODAY)
        self.assertEqual([(r["job_id"], r["filing_count"]) for r in recs], [("M01-P1", 1)])

    def test_state_is_keyed_by_filing_and_reads_the_0_1_state(self):
        rec = classified(dob.normalize_now(now_row(job_filing_number="M01320833-S1"), TERMS))
        self.assertEqual(dob.state_key(rec), "dob_now:M01320833-S1")
        old = {"version": 1, "seen": {"dob_now:M01320833-S1": {"status": rec["status"], "stage": rec["stage"],
                                                                "first_seen": "2026-12-01"}}}
        reported, state = dob.diff_against_state([rec], old, TODAY)
        self.assertEqual(reported, [])
        self.assertEqual(state["version"], 2)
        self.assertEqual(state["migrated_from"], 1)
        self.assertEqual(state["seen"]["dob_now:M01320833-S1"]["first_seen"], "2026-12-01")


class MechanicalScope(unittest.TestCase):
    def test_only_the_mechanical_systems_part_is_kept(self):
        api = FakeApi(now=[now_row(job_filing_number="A1-I1"),
                           now_row(job_filing_number="A1-S1", mechanical_systems_work_type_="NO")],
                      bis=[bis_row(job__="555", mechanical="")])
        with mock.patch.object(dob, "fetch_json", api):
            recs, _ = dob.build_records(parse("scan", "--days", "7"), today=TODAY)
        self.assertEqual([f["job_filing_number"] for r in recs for f in r["filings"]], ["A1-I1"])

    def test_an_ms_permit_suffix_counts_as_a_mechanical_permit(self):
        row = now_permit("M01000001-I1", "General Construction", "SUFFIX CO")
        row["work_permit"] = "M01000001-I1-MS"
        self.assertEqual(dob.normalize_now_permit(row)["kind"], "mechanical")


class FlexibleSearch(unittest.TestCase):
    def fixtures(self):
        return FakeApi(now=[
            now_row(job_filing_number="A1-I1", owner_s_business_name="ALPHA REALTY LLC", initial_cost="900000",
                    house_no="50", street_name="WEST 36 STREET", applicant_business_name="ACME ENGINEERING PC"),
            now_row(job_filing_number="B1-I1", owner_s_business_name="BETA HOLDINGS", initial_cost="30000",
                    house_no="7", street_name="BROADWAY", applicant_last_name="Zed", applicant_business_name="ZED PE"),
        ])

    def ids(self, *argv):
        with mock.patch.object(dob, "fetch_json", self.fixtures()):
            recs, warnings = dob.build_records(parse("scan", "--days", "7", *argv), today=TODAY)
        return [r["job_id"] for r in recs]

    def test_owner_applicant_address_and_cost_filters(self):
        self.assertEqual(self.ids("--owner", "alpha"), ["A1-I1"])
        self.assertEqual(self.ids("--owner", "gamma, beta"), ["B1-I1"])
        self.assertEqual(self.ids("--applicant", "acme eng"), ["A1-I1"])
        self.assertEqual(self.ids("--applicant", "Zed"), ["B1-I1"])
        self.assertEqual(self.ids("--address", "50 W 36th St"), ["A1-I1"])
        self.assertEqual(self.ids("--max-cost", "100000"), ["B1-I1"])
        self.assertEqual(self.ids("--min-cost", "100000", "--max-cost", "1000000"), ["A1-I1"])

    def test_since_and_until_replace_days_and_reach_the_server(self):
        api = self.fixtures()
        with mock.patch.object(dob, "fetch_json", api):
            dob.build_records(parse("scan", "--since", "2026-11-01", "--until", "2026-11-30", "--basis", "filed"), today=TODAY)
        where = [p["$where"] for ds, p in api.calls if ds == dob.DS_NOW_FILINGS][0]
        self.assertIn("filing_date >= '2026-11-01T00:00:00'", where)
        self.assertIn("filing_date < '2026-12-01T00:00:00'", where)
        bis_where = [p["$where"] for ds, p in api.calls if ds == dob.DS_BIS_FILINGS][0]
        self.assertIn("pre__filing_date like '11/%/2026'", bis_where)
        self.assertNotIn("12/%/2026", bis_where)

    def test_the_legacy_window_is_cut_at_until(self):
        api = FakeApi(bis=[bis_row(job__="1", pre__filing_date="11/20/2026", latest_action_date="11/20/2026"),
                           bis_row(job__="2", pre__filing_date="12/05/2026", latest_action_date="12/05/2026")])
        with mock.patch.object(dob, "fetch_json", api):
            recs, _ = dob.build_records(parse("scan", "--since", "2026-11-01", "--until", "2026-11-30"), today=TODAY)
        self.assertEqual([r["base_job"] for r in recs], ["1"])

    def test_bad_windows(self):
        with self.assertRaises(SystemExit):
            parse("scan", "--since", "not-a-date")
        with self.assertRaises(SystemExit), mock.patch.object(dob, "fetch_json", FakeApi()):
            dob.build_records(parse("scan", "--since", "2026-12-08", "--until", "2026-12-01"), today=TODAY)

    def test_all_boroughs_and_a_long_window_warns_but_runs(self):
        self.assertEqual(dob.parse_boroughs("all"), [])
        api = self.fixtures()
        with mock.patch.object(dob, "fetch_json", api):
            _, warnings = dob.build_records(parse("scan", "--days", "400", "--borough", "all"), today=TODAY)
        self.assertTrue(any("engineer-partnership" in w for w in warnings))
        where = [p["$where"] for ds, p in api.calls if ds == dob.DS_NOW_FILINGS][0]
        self.assertNotIn("borough", where)

    def test_keywords_replace_the_defaults(self):
        api = FakeApi(now=[now_row(job_description="Install PTAC units."), now_row(job_filing_number="X1-I1", job_description="Install ductless split.")])
        with mock.patch.object(dob, "fetch_json", api):
            recs, _ = dob.build_records(parse("scan", "--days", "7", "--keywords", "ductless split"), today=TODAY)
        self.assertEqual([r["job_id"] for r in recs], ["X1-I1"])


class EngineerRollup(unittest.TestCase):
    def rows(self):
        return FakeApi(now=[
            now_row(job_filing_number="A1-I1", initial_cost="100000", filing_date="2026-12-01T00:00:00.000",
                    job_description="Replace PTAC on floors 2 to 17."),
            now_row(job_filing_number="B1-I1", initial_cost="50000", filing_date="2026-12-06T00:00:00.000",
                    applicant_business_name="Example Engineering, P.C.", job_description="PTAC in APT 3C."),
            now_row(job_filing_number="C1-I1", initial_cost="", applicant_first_name="Una", applicant_last_name="Other",
                    applicant_business_name="OTHER ENGINEERS LLC", applicant_license="999", owner_s_business_name="C OWNER LLC"),
        ])

    def test_rolls_up_by_firm_with_counts_dates_and_cost(self):
        code, out, _ = run_cli(self.rows(), "scan", "--days", "7", "--engineers", "--json")
        doc = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual(doc["engineer_count"], 2)
        top = doc["engineers"][0]
        self.assertEqual(top["jobs"], 2)
        self.assertEqual(top["latest_filing"], "2026-12-06")
        self.assertEqual(top["total_cost"], 150000.0)
        self.assertEqual((top["building_jobs"], top["single_unit_jobs"]), (1, 1))
        self.assertEqual(top["applicant_name"], "Pat Engineer")
        self.assertEqual(doc["engineers"][1]["applicant_license"], "999")

    def test_text_csv_and_limit(self):
        _, text, _ = run_cli(self.rows(), "scan", "--days", "7", "--engineers")
        self.assertIn("2 jobs", text)
        _, out, _ = run_cli(self.rows(), "scan", "--days", "7", "--engineers", "--csv", "--limit", "1")
        lines = out.strip().splitlines()
        self.assertTrue(lines[0].startswith("applicant_business,applicant_name,applicant_title,applicant_license,jobs"))
        self.assertEqual(len(lines), 2)

    def test_rows_without_an_applicant_are_skipped(self):
        rec = classified(dob.normalize_now(now_row(applicant_first_name="", applicant_last_name="", applicant_business_name=""), TERMS))
        self.assertEqual(dob.rollup_engineers([rec]), [])


class Export(unittest.TestCase):
    def test_export_csv_writes_a_small_recent_only_file(self):
        api = FakeApi(now=[now_row()])
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "sub" / "rows.csv")
            code, out, err = run_cli(api, "scan", "--days", "7", "--export", "csv", "--out", path)
            self.assertEqual(code, 0)
            self.assertIn("exported 1 rows", err)
            lines = Path(path).read_text().splitlines()
            self.assertEqual(len(lines), 2)
            self.assertIn("applicant_license", lines[0])
            self.assertIn("EXAMPLE ENGINEERING PC", lines[1])


class BuildingApi:
    """Fake of the four datasets for the building drilldown, filtering by house/street and by BIN."""

    def __init__(self, fail=()):
        self.fail = set(fail)
        self.calls = []
        self.now = [
            now_row(job_filing_number="M1-I1", bin="1000001", filing_date="2026-11-01T00:00:00.000",
                    general_construction_work_type_="YES", mechanical_systems_work_type_="NO", job_description="Gut renovation."),
            now_row(job_filing_number="M1-S1", bin="1000001", filing_date="2026-12-01T00:00:00.000", filing_status="Permit Entire",
                    mechanical_systems_work_type_="YES", applicant_street_name="1 Main St", city="NEW YORK", state="NY", zip="10001"),
            now_row(job_filing_number="OTHER-I1", bin="1000002", house_no="9", street_name="OTHER STREET"),
        ]
        self.bis = [bis_row(job__="77", bin__="1000001", house__="100", street_name="EXAMPLE STREET", borough="MANHATTAN",
                            pre__filing_date="03/01/2019", latest_action_date="03/02/2019")]
        self.now_permits = [dict(now_permit("M1-S1"), bin="1000001", work_permit="M1-S1-MS"),
                            dict(now_permit("M1-I1", "General Construction", "EXAMPLE BUILDERS", issued="2026-11-20T00:00:00.000"),
                                 bin="1000001", work_permit="M1-I1-GC")]
        self.bis_permits = [dict(bis_permit("77"), bin__="1000001")]

    def __call__(self, dataset, params):
        self.calls.append((dataset, dict(params)))
        if dataset in self.fail:
            raise dob.FetchError("%s: simulated outage" % dataset)
        where = params.get("$where", "")
        if "$group" in params:   # address -> BIN resolution
            house = re.search(r"house(?:_no|__)='([^']*)'", where).group(1)
            want = "50" if "WEST" in where else house
            src = self.now if dataset == dob.DS_NOW_FILINGS else self.bis
            return [{"bin": r.get("bin") or r.get("bin__"), "house": r.get("house_no") or r.get("house__"),
                     "street": r["street_name"], "borough": r["borough"]} for r in src
                    if (r.get("house_no") or r.get("house__")) in (house,)] if want == house else []
        bins = set(re.findall(r"'([^']*)'", where))
        data = {dob.DS_NOW_FILINGS: self.now, dob.DS_BIS_FILINGS: self.bis, dob.DS_NOW_PERMITS: self.now_permits,
                dob.DS_BIS_PERMITS: self.bis_permits}[dataset]
        return [r for r in data if (r.get("bin") or r.get("bin__")) in bins]


class BuildingDrilldown(unittest.TestCase):
    def test_bin_lists_filings_and_permits_newest_first_with_ms_marked(self):
        with mock.patch.object(dob, "fetch_json", BuildingApi()):
            result = dob.build_building("1000001", "")
        self.assertTrue(result["found"])
        self.assertEqual([f["job_id"] for f in result["filings"]], ["M1-S1", "M1-I1", "77-01"])
        ms = {f["job_id"]: f["mechanical_systems"] for f in result["filings"]}
        self.assertEqual(ms, {"M1-S1": True, "M1-I1": False, "77-01": True})
        self.assertEqual(result["mechanical_filing_count"], 2)
        first = result["filings"][0]
        self.assertEqual((first["applicant_name"], first["applicant_title"], first["applicant_license"] or "x"), ("Pat Engineer", "PE", "x"))
        self.assertEqual(first["applicant_business"], "EXAMPLE ENGINEERING PC")
        self.assertIn("1 Main St", first["applicant_address"])
        self.assertEqual(first["status"], "Permit Entire")
        self.assertIn("Mechanical Systems (MS)", first["work_types"])
        self.assertEqual([x["issued"] for x in result["permits"]], ["2026-12-05", "2026-12-04", "2026-11-20"])
        self.assertTrue(result["permits"][0]["mechanical"])
        self.assertEqual(result["permits"][0]["permittee_business"], "EXAMPLE MECHANICAL INC")

    def test_ms_only_hides_the_other_work_types(self):
        with mock.patch.object(dob, "fetch_json", BuildingApi()):
            result = dob.build_building("1000001", "", ms_only=True)
        self.assertEqual([f["job_id"] for f in result["filings"]], ["M1-S1", "77-01"])
        self.assertTrue(all(x["mechanical"] for x in result["permits"]))

    def test_address_is_normalized_and_resolved_to_a_bin(self):
        self.assertEqual(dob.norm_address("50 W 36th St."), "50 WEST 36 STREET")
        self.assertEqual(dob.split_address("623 5th Ave"), ("623", ["5", "AVENUE"]))
        self.assertEqual(dob.split_address("Empire State"), (None, None))
        api = BuildingApi()
        with mock.patch.object(dob, "fetch_json", api):
            result = dob.build_building("100 Example Street", "manhattan")
        self.assertTrue(result["found"])
        self.assertEqual(result["bin"], "1000001")
        where = [p["$where"] for ds, p in api.calls if "$group" in p and ds == dob.DS_NOW_FILINGS][0]
        self.assertIn("upper(borough) in ('MANHATTAN')", where)
        self.assertIn("like '%EXAMPLE%STREET%'", where)

    def test_an_unknown_address_or_a_source_outage_is_reported_not_raised(self):
        with mock.patch.object(dob, "fetch_json", BuildingApi()):
            self.assertFalse(dob.build_building("999 Nowhere Road", "")["found"])
        with mock.patch.object(dob, "fetch_json", BuildingApi(fail=[dob.DS_BIS_PERMITS])):
            result = dob.build_building("1000001", "")
        self.assertTrue(any("permits unavailable" in w for w in result["warnings"]))
        self.assertEqual(result["filing_count"], 3)

    def test_cli_text_and_json(self):
        code, out, _ = run_cli(BuildingApi(), "building", "1000001")
        self.assertEqual(code, 0)
        self.assertIn("[MS] M1-S1", out)
        self.assertIn("PERMITS", out)
        code, out, _ = run_cli(BuildingApi(), "building", "1000001", "--json", "--limit", "1")
        doc = json.loads(out)
        self.assertEqual((len(doc["filings"]), len(doc["permits"])), (1, 1))
        code, _, _ = run_cli(BuildingApi(), "building", "999 Nowhere Road")
        self.assertEqual(code, 2)


class CompanyLookup(unittest.TestCase):
    ROWS = [
        {"dos_id": "2", "current_entity_name": "100 EXAMPLE ASSOCIATES LLC EXTRA", "initial_dos_filing_date": "2010-01-01T00:00:00.000",
         "county": "Kings", "entity_type": "DOMESTIC LIMITED LIABILITY COMPANY", "dos_process_name": "C/O A LAWYER",
         "dos_process_address_1": "1 LAW PLZ", "dos_process_city": "NEW YORK", "dos_process_state": "NY", "dos_process_zip": "10001"},
        {"dos_id": "1", "current_entity_name": "100 EXAMPLE ASSOCIATES, L.L.C.", "initial_dos_filing_date": "2005-03-15T00:00:00.000",
         "county": "New York", "entity_type": "DOMESTIC LIMITED LIABILITY COMPANY", "dos_process_name": "THE LLC",
         "dos_process_address_1": "89 HARRISON AVENUE", "dos_process_city": "BROOKLYN", "dos_process_state": "NY", "dos_process_zip": "11206",
         "registered_agent_name": "AGENT CO"},
    ]

    def api(self):
        calls = []

        def fake(dataset, params):
            calls.append((dataset, dict(params)))
            return list(self.ROWS)
        fake.calls = calls
        return fake

    def test_entity_core_drops_punctuation_and_suffixes(self):
        self.assertEqual(dob.entity_core("100 Example Associates, L.L.C."), "100 EXAMPLE ASSOCIATES")
        self.assertEqual(dob.entity_core("Sample Realty Corp."), "SAMPLE REALTY")

    def test_results_are_ranked_exact_first_and_carry_the_state_fields(self):
        api = self.api()
        with mock.patch.object(dob, "fetch_json", api):
            result = dob.build_company("100 Example Associates LLC")
        self.assertEqual(api.calls[0][0], "n9v6-gdp6")
        self.assertIn("in ('100 EXAMPLE ASSOCIATES LLC')", api.calls[0][1]["$where"])      # the exact-name query goes first
        self.assertIn("like '%100%EXAMPLE%ASSOCIATES%'", api.calls[-1][1]["$where"])
        first = result["results"][0]
        self.assertEqual((first["match"], first["dos_id"], first["filing_date"], first["county"]), ("exact", "1", "2005-03-15", "New York"))
        self.assertEqual(first["entity_type"], "Domestic Limited Liability Company")
        self.assertEqual(first["process_address"], "89 HARRISON AVENUE, BROOKLYN, NY, 11206")
        self.assertEqual(first["registered_agent"], "AGENT CO")
        self.assertEqual(result["results"][1]["match"], "starts with")
        self.assertIn("best-effort", result["note"])

    def test_cli_text_json_and_the_ny_host(self):
        code, out, _ = run_cli(self.api(), "company", "100 Example Associates LLC")
        self.assertEqual(code, 0)
        self.assertIn("Best-effort", out)
        self.assertIn("DOS id 1", out)
        code, out, _ = run_cli(self.api(), "company", "100 Example Associates LLC", "--json", "--limit", "1")
        self.assertEqual(len(json.loads(out)["results"]), 1)
        with self.assertRaises(SystemExit):
            run_cli(self.api(), "company", "ab")

    def test_the_ny_state_dataset_uses_its_own_host_and_never_the_nyc_app_token(self):
        seen = []

        def fake_urlopen(req, timeout=None):
            seen.append(req)

            class Resp:
                def __enter__(self): return self
                def __exit__(self, *a): return False
                def read(self): return b"[]"
            return Resp()

        with mock.patch.dict(dob.os.environ, {"NYC_OPEN_DATA_APP_TOKEN": "tok"}), \
                mock.patch.object(dob.urllib.request, "urlopen", fake_urlopen):
            dob.fetch_json(dob.DS_NY_CORPS, {"$limit": 1})
            dob.fetch_json(dob.DS_NOW_FILINGS, {"$limit": 1})
        self.assertTrue(seen[0].full_url.startswith("https://data.ny.gov/resource/n9v6-gdp6.json?"))
        self.assertIsNone(seen[0].get_header("X-app-token"))
        self.assertEqual(seen[1].get_header("X-app-token"), "tok")


class PerFilingState(unittest.TestCase):
    """`new` keeps one state entry per filing, so the window can never change which filing stands for a job."""

    def job(self, i_status="Plan Examiner Review", s_status="Permit Entire", with_i=True, with_s=True, extra=()):
        rows = []
        if with_i:
            rows.append(now_row(job_filing_number="M77-I1", filing_status=i_status, filing_date="2026-12-01T00:00:00.000"))
        if with_s:
            rows.append(now_row(job_filing_number="M77-S1", filing_status=s_status, filing_date="2026-12-05T00:00:00.000",
                                approved_date="2026-12-04T00:00:00.000"))
        rows.extend(extra)
        return FakeApi(now=rows)

    def new(self, api, state):
        _, out, _ = run_cli(api, "new", "--days", "7", "--state", state, "--json")
        return json.loads(out)

    def test_a_job_whose_other_filing_leaves_the_window_is_not_reported_as_changed(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = str(Path(tmp) / "seen.json")
            first = self.new(self.job(), state)
            self.assertEqual((first["new_count"], first["changed_count"]), (1, 0))
            # the permitted -S1 filing drops out of the window: -I1 alone now represents the job
            doc = self.new(self.job(with_s=False), state)
            self.assertEqual((doc["new_count"], doc["changed_count"], doc["count"]), (0, 0, 0))
            # and it comes back: still not new, still not changed
            doc = self.new(self.job(), state)
            self.assertEqual((doc["new_count"], doc["changed_count"], doc["count"]), (0, 0, 0))
            keys = sorted(json.loads(Path(state).read_text())["seen"])
            self.assertEqual(keys, ["dob_now:M77-I1", "dob_now:M77-S1"])

    def test_a_status_change_names_the_filing_that_changed(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = str(Path(tmp) / "seen.json")
            self.new(self.job(), state)
            doc = self.new(self.job(i_status="Approved"), state)
            self.assertEqual((doc["new_count"], doc["changed_count"]), (0, 1))
            row = doc["rows"][0]
            self.assertEqual(row["change"], "STATUS_CHANGE")
            self.assertEqual([(c["job_filing_number"], c["previous_status"]) for c in row["change_filings"]],
                             [("M77-I1", "Plan Examiner Review")])
            self.assertEqual(row["previous_status"], "Plan Examiner Review")
            _, text, _ = run_cli(self.job(i_status="Plan Examiner Review"), "new", "--days", "7", "--state", state)
            self.assertIn("CHANGED [M77-I1]", text)

    def test_a_job_is_new_when_any_of_its_filings_is_new(self):
        old = {"version": 1, "seen": {"dob_now:M77-I1": {"status": "Plan Examiner Review", "stage": "filed_open",
                                                           "first_seen": "2026-12-01", "last_seen": "2026-12-08"}}}
        rec_i = classified(dob.normalize_now(now_row(job_filing_number="M77-I1"), TERMS))
        rec_p = classified(dob.normalize_now(now_row(job_filing_number="M77-P1"), TERMS))
        job = dob.group_jobs([rec_i, rec_p])
        reported, state = dob.diff_against_state(job, old, TODAY)
        self.assertEqual(len(reported), 1)
        self.assertEqual(reported[0]["change"], "NEW")
        self.assertEqual([c["job_filing_number"] for c in reported[0]["change_filings"]], ["M77-P1"])
        self.assertEqual(sorted(state["seen"]), ["dob_now:M77-I1", "dob_now:M77-P1"])
        self.assertEqual(state["seen"]["dob_now:M77-I1"]["first_seen"], "2026-12-01")

    def test_0_1_state_is_matched_and_saved_as_version_2(self):
        api = self.job()
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "seen.json"
            seen = {}
            for number, status, stage in (("M77-I1", "Plan Examiner Review", "filed_open"),
                                          ("M77-S1", "Permit Entire", "permitted_no_mech_contractor")):
                seen["dob_now:" + number] = {"status": status, "stage": stage, "first_seen": "2026-11-30", "last_seen": "2026-12-07"}
            state.write_text(json.dumps({"version": 1, "seen": seen}))
            doc = self.new(api, str(state))
            self.assertFalse(doc["baseline"])
            self.assertEqual((doc["new_count"], doc["changed_count"]), (0, 0))
            saved = json.loads(state.read_text())
            self.assertEqual(saved["version"], 2)
            self.assertEqual(saved["migrated_from"], 1)
            self.assertEqual(saved["seen"]["dob_now:M77-S1"]["first_seen"], "2026-11-30")
            self.assertNotIn("migrated_from", self.save_again(api, state))

    def save_again(self, api, state):
        self.new(api, str(state))
        return json.loads(state.read_text())

    def test_a_job_keyed_entry_from_an_early_build_is_adopted_silently_once(self):
        old = {"version": 1, "seen": {"dob_now:M77": {"status": "Permit Entire", "stage": "permitted_no_mech_contractor",
                                                       "first_seen": "2026-12-01", "last_seen": "2026-12-08"}}}
        job = dob.group_jobs([classified(dob.normalize_now(now_row(job_filing_number="M77-I1"), TERMS)),
                              classified(dob.normalize_now(now_row(job_filing_number="M77-S1", filing_status="Permit Entire"), TERMS))])
        reported, state = dob.diff_against_state(job, old, TODAY)
        self.assertEqual(reported, [])
        self.assertNotIn("dob_now:M77", state["seen"])
        self.assertEqual(sorted(state["seen"]), ["dob_now:M77-I1", "dob_now:M77-S1"])

    def test_a_state_file_from_a_newer_version_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "seen.json"
            path.write_text(json.dumps({"version": 3, "seen": {}}))
            with self.assertRaises(SystemExit):
                dob.load_state(str(path))

    def test_limit_counts_jobs_and_records_all_filings_of_a_reported_job(self):
        extra = [now_row(job_filing_number="M88-I1")]
        api = self.job(extra=extra)
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "seen.json"
            _, out, _ = run_cli(api, "new", "--days", "7", "--limit", "1", "--state", str(state), "--json")
            doc = json.loads(out)
            self.assertEqual((doc["count"], doc["deferred_count"]), (1, 1))
            self.assertEqual(len(json.loads(state.read_text())["seen"]), 2 if doc["rows"][0]["filing_count"] == 2 else 1)


class AddressMatching(unittest.TestCase):
    def test_house_number_and_street_words_must_match_exactly(self):
        yes = dob.address_matches
        self.assertTrue(yes("50 W 36th St", "50 WEST 36 STREET"))
        self.assertFalse(yes("50 W 36th St", "150 WEST 36 STREET"))
        self.assertFalse(yes("50 W 36th St", "500 WEST 36 STREET"))
        self.assertTrue(yes("5 Avenue", "5 AVENUE"))
        self.assertFalse(yes("5 Avenue", "15 AVENUE"))
        self.assertFalse(yes("50 W 36th St", "50 WEST 136 STREET"))
        self.assertTrue(yes("50 W 36", "50 WEST 36 STREET"))        # the street words may be a leading part
        self.assertTrue(yes("West 36th Street", "50 WEST 36 STREET"))  # no number: whole words, in order
        self.assertFalse(yes("West 36th Street", "50 WEST 136 STREET"))

    def test_scan_address_does_not_over_include(self):
        api = FakeApi(now=[
            now_row(job_filing_number="A1-I1", house_no="50", street_name="WEST 36 STREET"),
            now_row(job_filing_number="B1-I1", house_no="150", street_name="WEST 36 STREET"),
            now_row(job_filing_number="C1-I1", house_no="5", street_name="AVENUE"),
            now_row(job_filing_number="D1-I1", house_no="15", street_name="AVENUE"),
        ])
        for address, want in (("50 W 36th St", ["A1-I1"]), ("5 Avenue", ["C1-I1"]), ("15 Avenue", ["D1-I1"])):
            with self.subTest(address=address), mock.patch.object(dob, "fetch_json", api):
                recs, _ = dob.build_records(parse("scan", "--days", "7", "--address", address), today=TODAY)
                self.assertEqual([r["job_id"] for r in recs], want)


class BuildingAcrossBoroughs(unittest.TestCase):
    class Api(BuildingApi):
        """Address resolution with the same street address in two boroughs plus a noisy LIKE hit; pages by $offset/$limit."""
        ADDRESS_ROWS = [
            {"bin": "1000001", "house": "1", "street": "MAIN STREET", "borough": "MANHATTAN"},
            {"bin": "3000001", "house": "1", "street": "MAIN STREET", "borough": "BROOKLYN"},
            {"bin": "3000002", "house": "1", "street": "EAST MAIN STREET", "borough": "BROOKLYN"},   # LIKE %MAIN%STREET%
            {"bin": "3000003", "house": "1", "street": "MAIN STREET EXTENSION", "borough": "BROOKLYN"},
        ]

        def __call__(self, dataset, params):
            if "$group" in params:
                self.calls.append((dataset, dict(params)))
                if dataset != dob.DS_NOW_FILINGS:
                    return []
                rows = [r for r in self.ADDRESS_ROWS
                        if "upper(borough) in ('BROOKLYN')" not in params["$where"] or r["borough"] == "BROOKLYN"]
                offset, limit = int(params.get("$offset", 0)), int(params.get("$limit", 1000))
                return rows[offset:offset + limit]
            return super().__call__(dataset, params)

    def test_the_same_address_in_two_boroughs_asks_for_a_borough(self):
        with mock.patch.object(dob, "fetch_json", self.Api()):
            result = dob.build_building("1 Main Street", "")
        self.assertFalse(result["found"])
        self.assertTrue(result["needs_borough"])
        self.assertEqual(sorted((c["borough"], c["bin"]) for c in result["candidates"]),
                         [("BROOKLYN", "3000001"), ("MANHATTAN", "1000001")])   # neither the EAST nor the EXTENSION hit
        self.assertTrue(any("--borough" in w for w in result["warnings"]))
        code, out, _ = run_cli(self.Api(), "building", "1 Main Street")
        self.assertEqual(code, 2)
        self.assertIn("--borough", out)
        self.assertIn("BIN 3000001", out)

    def test_a_borough_resolves_it_and_the_loose_street_hits_are_dropped(self):
        with mock.patch.object(dob, "fetch_json", self.Api()):
            result = dob.build_building("1 Main Street", "brooklyn")
        self.assertTrue(result["found"])
        self.assertEqual(result["bins"], ["3000001"])
        self.assertEqual(result["borough"], "BROOKLYN")

    def test_a_truncated_address_lookup_warns(self):
        warnings = []
        with mock.patch.object(dob, "fetch_json", self.Api()):
            dob.resolve_bins("1 Main Street", [], max_rows=2, warnings=warnings)
            self.assertTrue(any("truncated" in w for w in warnings))
            warnings = []
            dob.resolve_bins("1 Main Street", [], max_rows=4, warnings=warnings)
        self.assertEqual(warnings, [])

    def test_one_address_with_two_bins_in_one_borough_stays_one_building(self):
        api = self.Api()
        api.ADDRESS_ROWS = [{"bin": "3000001", "house": "1", "street": "MAIN STREET", "borough": "BROOKLYN"},
                            {"bin": "3000009", "house": "1", "street": "MAIN STREET", "borough": "BROOKLYN"}]
        with mock.patch.object(dob, "fetch_json", api):
            result = dob.build_building("1 Main Street", "")
        self.assertTrue(result["found"])
        self.assertEqual(result["bins"], ["3000001", "3000009"])


class CompanyNames(unittest.TestCase):
    def test_a_co_or_pc_that_belongs_to_the_name_is_kept(self):
        self.assertEqual(dob.entity_core("Riverside Co-Op"), "RIVERSIDE CO OP")
        self.assertEqual(dob.entity_core("Riverside Co-Op Inc"), "RIVERSIDE CO OP")
        self.assertEqual(dob.entity_core("Smith & Co PC"), "SMITH & CO")
        self.assertEqual(dob.entity_core("Smith and Co."), "SMITH AND CO")
        self.assertEqual(dob.entity_core("Acme Realty Co"), "ACME REALTY")
        self.assertEqual(dob.entity_core("Acme Holdings L L C"), "ACME HOLDINGS")
        self.assertEqual(dob.entity_core("Co"), "CO")

    def test_the_exact_name_query_runs_first_and_is_never_cut_off_by_the_broad_one(self):
        exact_row = {"dos_id": "9", "current_entity_name": "RIVERSIDE CO-OP INC", "initial_dos_filing_date": "2001-01-01T00:00:00.000"}
        noise = [{"dos_id": str(100 + i), "current_entity_name": "A RIVERSIDE CO OP %d" % i} for i in range(200)]
        calls = []

        def fake(dataset, params):
            calls.append(params["$where"])
            if " in (" in params["$where"]:
                return [exact_row] if "RIVERSIDE CO-OP INC" in params["$where"] else []
            return noise                          # the broad query is full of noise and misses the exact row

        with mock.patch.object(dob, "fetch_json", fake):
            result = dob.build_company("Riverside Co-Op Inc", limit=5)
        self.assertIn(" in (", calls[0])
        self.assertEqual(result["searched_as"], "RIVERSIDE CO OP")
        self.assertEqual((result["results"][0]["entity_name"], result["results"][0]["match"]), ("RIVERSIDE CO-OP INC", "exact"))
        self.assertIn("like '%RIVERSIDE%CO%OP%'", calls[-1])
        calls.clear()
        with mock.patch.object(dob, "fetch_json", fake):
            dob.build_company("Smith & Co PC")
        self.assertIn("like '%SMITH%%%CO%'", calls[-1])


class SpreadsheetSafety(unittest.TestCase):
    EVIL = dict(owner_s_business_name="=HYPERLINK(\"http://x\")", job_description="@SUM PTAC replacement",
                applicant_business_name="+CMD", applicant_first_name="-Pat")

    def cells(self, text):
        return list(csv.DictReader(io.StringIO(text)))

    def test_scan_csv_and_export_prefix_formula_cells(self):
        api = FakeApi(now=[now_row(**self.EVIL)])
        _, out, _ = run_cli(api, "scan", "--days", "7", "--csv")
        row = self.cells(out)[0]
        self.assertTrue(row["owner_business"].startswith("'="))
        self.assertTrue(row["description"].startswith("'@SUM"))
        self.assertTrue(row["applicant_business"].startswith("'+"))
        self.assertTrue(row["applicant_name"].startswith("'-"))
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "rows.csv")
            run_cli(api, "scan", "--days", "7", "--export", "csv", "--out", path)
            self.assertTrue(self.cells(Path(path).read_text())[0]["owner_business"].startswith("'="))

    def test_engineer_csv_is_also_defused_and_ordinary_cells_are_untouched(self):
        api = FakeApi(now=[now_row(**self.EVIL)])
        _, out, _ = run_cli(api, "scan", "--days", "7", "--engineers", "--csv")
        row = self.cells(out)[0]
        self.assertTrue(row["applicant_business"].startswith("'+"))
        self.assertEqual(dob.csv_safe("PTAC"), "PTAC")
        self.assertEqual(dob.csv_safe(12.5), 12.5)
        self.assertEqual(dob.csv_safe(""), "")

    def test_export_with_engineers_writes_the_rollup(self):
        api = FakeApi(now=[now_row()])
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "eng.csv")
            code, out, err = run_cli(api, "scan", "--days", "7", "--engineers", "--export", "csv", "--out", path)
            self.assertEqual(code, 0)
            self.assertIn("exported 1 engineers", err)
            lines = Path(path).read_text().splitlines()
            self.assertTrue(lines[0].startswith("applicant_business,applicant_name,applicant_title,applicant_license,jobs"))
            self.assertIn("EXAMPLE ENGINEERING PC", lines[1])


class ReviewScopeAndWindow(unittest.TestCase):
    def test_penthouse_needs_a_unit_name(self):
        self.assertNotEqual(dob.classify_scope("Replace fan coils in the penthouse and the lobby")[0], "single-unit")
        self.assertNotEqual(dob.classify_scope("PTAC REPLACEMENT IN PENTHOUSE AND ROOF")[0], "single-unit")
        self.assertEqual(dob.classify_scope("Install PTAC in penthouse A")[0], "single-unit")
        self.assertEqual(dob.classify_scope("INSTALL PTAC IN PENTHOUSE 2B")[0], "single-unit")
        self.assertEqual(dob.classify_scope("Install PTAC in penthouse apartment")[0], "single-unit")

    def test_a_suite_is_multi_unit_not_one_apartment(self):
        self.assertEqual(dob.classify_scope("Install PTAC in suite 5B")[0], "multi-unit")
        self.assertEqual(dob.classify_scope("Install PTAC in Suite #12", "", None, "Individual")[0], "multi-unit")
        self.assertEqual(dob.classify_scope("Install PTAC in apartment 5B")[0], "single-unit")

    def test_until_alone_sets_since_from_days(self):
        since, until = dob.resolve_window(parse("scan", "--until", "2026-11-30", "--days", "10"), TODAY)
        self.assertEqual((since, until), (dt.date(2026, 11, 20), dt.date(2026, 11, 30)))
        since, until = dob.resolve_window(parse("scan", "--days", "10"), TODAY)
        self.assertEqual((since, until), (dt.date(2026, 11, 29), None))


class Manifests(unittest.TestCase):
    def test_manifests_agree_with_the_marketplace(self):
        market = {p["name"]: p for p in json.loads((ROOT / ".claude-plugin" / "marketplace.json").read_text())["plugins"]}
        entry = market["nyc-dob-mechanical-filings"]
        plugin = json.loads((PLUGIN / ".claude-plugin" / "plugin.json").read_text())
        skill = sync_runtime.load_manifest(SKILL)
        self.assertEqual(entry["source"], "./plugins/nyc-dob-mechanical-filings")
        self.assertEqual(entry["skills"], ["./skills/nyc-dob-mechanical-filings"])
        self.assertEqual(entry["category"], "sales")
        self.assertEqual(plugin["name"], "nyc-dob-mechanical-filings")
        self.assertEqual({entry["version"], plugin["version"], skill["version"], dob.__version__}, {"0.2.0"})
        self.assertEqual(skill["runtimes"], [])
        self.assertRegex((SKILL / "SKILL.md").read_text(), r"(?m)^name: nyc-dob-mechanical-filings$")

    def test_the_readme_lists_it_with_a_one_line_install(self):
        readme = (ROOT / "README.md").read_text()
        self.assertIn("Install the nyc-dob-mechanical-filings skill from https://github.com/Agent-Everywhere/AE-external-skills/tree/main/plugins/nyc-dob-mechanical-filings and set it up for me.", readme)
        self.assertRegex(readme, r"(?m)^/plugin install nyc-dob-mechanical-filings@ae-external-skills\s*$")

    def test_the_skill_documents_the_sources_stages_and_phase_two_todo(self):
        text = (SKILL / "SKILL.md").read_text()
        for needle in ("w9ak-ipjd", "ic3t-wcy2", "rbx6-tga4", "ipu4-2q9a", "filed_open", "approved_no_permit",
                       "permitted_contractor_named", "Phase 2", "TODO", "verify"):
            self.assertIn(needle, text)
        self.assertNotRegex(text, r"find\s+/(\s|\))")
        self.assertIn("-maxdepth", text)

    def test_no_email_address_or_secret_is_hardcoded_in_the_plugin(self):
        email = re.compile(r"[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}")
        for path in sorted(PLUGIN.rglob("*")):
            if path.is_file() and path.suffix in (".py", ".md", ".json", ".yaml"):
                text = re.sub(r"@ae-external-skills", "", path.read_text(encoding="utf-8", errors="ignore"))
                self.assertIsNone(email.search(text), str(path.relative_to(ROOT)))

    def test_the_cli_runs_help_and_version(self):
        out = subprocess.run([sys.executable, "-I", str(SCRIPT), "--version"], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn("0.2.0", out.stdout)
        out = subprocess.run([sys.executable, "-I", str(SCRIPT), "scan", "--help"], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn("--min-cost", out.stdout)

    def test_plugin_zip_builds_and_ships_the_script_without_tests(self):
        if not shutil.which("zip"):
            self.skipTest("zip not installed")
        proc = subprocess.run(["bash", str(ROOT / "scripts" / "build-plugin-zip.sh"), "nyc-dob-mechanical-filings", "0.2.0"],
                              capture_output=True, text=True, cwd=ROOT)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        listing = subprocess.run(["unzip", "-Z1", str(ROOT / "dist" / "nyc-dob-mechanical-filings.zip")],
                                 capture_output=True, text=True).stdout
        self.assertIn("skills/nyc-dob-mechanical-filings/scripts/dob_scan.py", listing)
        self.assertIn("skills/nyc-dob-mechanical-filings/SKILL.md", listing)
        self.assertNotIn("/tests/", listing)


if __name__ == "__main__":
    unittest.main()
