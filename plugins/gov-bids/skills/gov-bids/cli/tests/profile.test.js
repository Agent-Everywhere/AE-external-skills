import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProfileError, applyProfile, classify, loadProfile, normalizeProfile, reachable, termMatch, unreachableTerms, withKeywords } from "../src/profile.js";
import { makeBid } from "../src/util.js";
import { tmpDir } from "./helpers.js";

const here = new URL("../../profiles/heavy-truck-repair.json", import.meta.url).pathname;
const bid = (title, agency = "Some Agency") => makeBid({ source: "esbd", key: `esbd:${title}`, title, agency });

test("terms match whole words in any order; plurals are fine; a word inside another word is not a match", () => {
  assert.ok(termMatch("Heavy Duty Truck Repair Services", "truck repair"));
  assert.ok(termMatch("Repair of trucks", "truck repair"));
  assert.ok(termMatch("Backup Generators", "generator"));
  assert.ok(!termMatch("City Retirement System", "tire"));
  assert.ok(termMatch("Tire Services", "tire"));
  assert.ok(!termMatch("Business license", "bus"));
});

test("'transmission !line !tower' matches a truck transmission but not a transmission line or tower", () => {
  const t = "transmission !line !lines !tower !towers !electron";
  assert.ok(termMatch("Allison Transmission Service", t));
  assert.ok(termMatch("Transmission rebuild for buses", t));
  assert.ok(!termMatch("Electric Transmission Line Maintenance", t));
  assert.ok(!termMatch("Transmission Towers Painting", t));
  assert.ok(!termMatch("Transmission Electron Microscope", t));
  assert.ok(termMatch("Transmission Line Repair truck transmission", t), "another, clean occurrence still counts");
});

const p = (o) => normalizeProfile({ core: ["truck repair"], adjacent: ["towing", "generator maintenance"], exclude: ["software", "generator installation"], exclude_agency: ["retirement"], ...o });

test("tier: core beats adjacent; no hit is dropped; an exclude term drops unless a core term also hits", () => {
  const prof = p();
  assert.equal(classify("Heavy truck repair and towing", prof).tier, "core");
  assert.equal(classify("Towing services", prof).tier, "adjacent");
  assert.equal(classify("Office furniture", prof).tier, null);
  const ex = classify("Towing software", prof);
  assert.equal(ex.tier, null);
  assert.equal(ex.excluded, true);
  assert.equal(classify("Truck repair tracking software", prof).tier, "core", "core hit overrides an exclude term");
  assert.equal(classify("Generator installation at the depot", prof).tier, null);
  assert.equal(classify("Generator maintenance", prof).tier, "adjacent");
});

test("applyProfile sets tier, matched terms and the matching field; exclude_agency drops even core bids", () => {
  const rows = applyProfile([bid("Truck Repair Services"), bid("Towing contract"), bid("Parking software"), bid("Truck repair", "Teacher Retirement System")], p());
  assert.deepEqual(rows.map((r) => [r.title, r.tier, r.matched, r.matched_in]), [
    ["Truck Repair Services", "core", ["truck repair"], { "truck repair": "title" }],
    ["Towing contract", "adjacent", ["towing"], { towing: "title" }],
  ]);
});

test("a profile needs a core or adjacent term, lists must be text, and --keywords become core terms", () => {
  assert.throws(() => normalizeProfile({ exclude: ["x"] }), ProfileError);
  assert.throws(() => normalizeProfile({ core: "truck" }), /"core" must be a list/);
  assert.throws(() => normalizeProfile([]), ProfileError);
  const w = withKeywords(p(), ["diesel"]);
  assert.ok(w.core.includes("diesel") && w.search.includes("diesel"));
  assert.deepEqual(normalizeProfile({ core: ["a b"], adjacent: ["transmission !line"] }).search, ["a b", "transmission"], "default search words drop the ! parts");
});

test("loadProfile reads a file, or a bundled profile by bare name; bad files are clear errors", async () => {
  const dir = tmpDir();
  const file = join(dir, "p.json");
  await writeFile(file, JSON.stringify({ core: ["x"] }));
  assert.deepEqual((await loadProfile(file)).core, ["x"]);
  assert.ok((await loadProfile("heavy-truck-repair")).core.length > 20);
  await writeFile(file, "{nope");
  await assert.rejects(loadProfile(file), /not valid JSON/);
  await assert.rejects(loadProfile(join(dir, "missing.json")), /cannot read the profile file/);
});

test("the shipped heavy-truck-repair profile: real titles land in the right tier", async () => {
  const prof = await loadProfile(here);
  const tier = (t) => classify(t, prof).tier;
  for (const t of ["Heavy Duty Truck Repair", "Semi-Tractor Bus Maintenance", "Fleet Maintenance and Repair Services", "Allison Transmission Service RFP", "Vehicle & Generator Preventive Maintenance (truck fleet)", "Maintenance and Repair, Heavy Trucks", "LRE Department, Warehouse and Transportation- Commercial White Fleet Repairs, Equipment, OEM Parts and Services for Food and Child Nutrition Services"]) {
    assert.equal(tier(t), "core", t);
  }
  for (const t of ["Towing and Wrecker Services", "Tire Service for Fleet Vehicles", "Heavy Equipment Repair, Maintenance and Parts", "Emergency Generator Preventive Maintenance and Inspection", "Hydraulic repair of dump bodies"]) {
    assert.ok(["adjacent", "core"].includes(tier(t)), t);
  }
  assert.equal(tier("Towing and Wrecker Services"), "adjacent");
  assert.equal(tier("Heavy Equipment Repair, Maintenance and Parts"), "adjacent");
  assert.equal(tier("Emergency Generator Preventive Maintenance and Inspection"), "adjacent");
  // noise: dropped
  for (const t of ["Install Generator- FCI Bastrop", "Generator Switchgear Replacement", "Replacement of Generator Switchgear and ATS", "Transmission Line Maintenance", "Purchase of Tires for Retirement System", "Fleet management software subscription", "Automatic transfer switch installation", "Vehicle purchase: pickup trucks", "Full Synthetic Transmission Fluid", "HVAC maintenance and repair", "Janitorial Services"]) {
    assert.equal(tier(t), null, t);
  }
  assert.equal(tier("Retirement planning seminar"), null);
});

test("every core and adjacent term of the shipped profile is reachable: some search entry has only words of that term", async () => {
  const raw = JSON.parse(await readFile(here, "utf8"));
  const prof = await loadProfile(here);
  assert.deepEqual(unreachableTerms({ ...prof, search: raw.search }), [], "the search list in the file itself covers every term");
  assert.deepEqual(prof.search, [...new Set(raw.search)], "so loading adds nothing");
  for (const t of [...prof.core, ...prof.adjacent]) assert.ok(reachable(t, raw.search), t);
  assert.ok(raw.search.length <= 60, `keep the live request count sane (${raw.search.length} search words)`);
});

test("a profile whose search list misses a term gets that term added, so it can never be silently unreachable", () => {
  const prof = normalizeProfile({ core: ["brake repair", "truck repair"], adjacent: ["hydraulic", "transmission !line"], search: ["truck repair"] });
  assert.deepEqual(unreachableTerms({ ...prof, search: ["truck repair"] }), ["brake repair", "hydraulic", "transmission !line"]);
  assert.deepEqual(prof.search, ["truck repair", "brake repair", "hydraulic", "transmission"]);
  assert.equal(reachable("heavy duty truck repair", ["truck repair"]), true);
  assert.equal(reachable("brake repair", ["truck repair"]), false);
});

test("an exclude term made only of words of the term that hit does not contradict it", () => {
  const prof = normalizeProfile({ core: ["truck repair"], adjacent: ["body upfit repair", "towing"], exclude: ["upfit", "towing software"] });
  assert.equal(classify("Body upfit repair services", prof).tier, "adjacent", "exclude 'upfit' cannot kill adjacent 'body upfit repair'");
  assert.equal(classify("Towing software", prof).tier, null, "an exclude with a word beyond the hit still applies");
  assert.equal(classify("Truck upfit and towing", prof).tier, null, "and so does one that is unrelated to the hit");
});

test("shipped profile: each core/adjacent term, used as a title, is kept and never killed by an exclude", async () => {
  const prof = await loadProfile(here);
  for (const t of prof.core) assert.equal(classify(t, prof).tier, "core", t);
  for (const t of prof.adjacent) assert.ok(["core", "adjacent"].includes(classify(t, prof).tier), `${t} (${JSON.stringify(classify(t, prof))})`);
});

test("shipped profile: adjacent bids the broad excludes used to kill are kept, the real noise is still dropped", async () => {
  const prof = await loadProfile(here);
  const tier = (t) => classify(t, prof).tier;
  for (const t of ["Body Upfit Repair Services for Public Works", "Towing Services - Paint and Body Work Included", "Tire Service Training Included", "Hydraulic repair, parts and filters included", "Wrecker Service with Rental Car Reimbursement", "Towing of vehicles and chassis"]) {
    assert.equal(tier(t), "adjacent", t);
  }
  for (const t of ["Hydraulic Fluid Purchase", "Towing Dispatch Software", "Vehicle Rental Services for Tire Program", "New Chassis Purchase for Towing Fleet", "Cab and Chassis Purchase, Wrecker", "Truck Upfit for Light Bars and Tire Racks", "Generator Installation and Hydraulic Lift", "Local Let Maintenance Contract, Hydraulic Cement", "Annual Contract for Custodial Equipment Repairs", "Parking Garage Operations", "48--VALVE,HYDRAULIC,RELIEF", "PUMP,HYDRAULIC", "43--RESERVOIR,HYDRAULIC, IN REPAIR/MODIFICATION OF", "RFP - Wide Area Network Refresh, Maintenance and Support Services for the Harris County Toll Road Authority", "Door Frame Repair"]) {
    assert.equal(tier(t), null, t);
  }
});
