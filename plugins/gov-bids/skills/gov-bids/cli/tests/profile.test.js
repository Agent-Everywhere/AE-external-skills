import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProfileError, applyProfile, classify, loadProfile, normalizeProfile, termMatch, withKeywords } from "../src/profile.js";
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
  for (const t of ["Heavy Duty Truck Repair", "Semi-Tractor Bus Maintenance", "Fleet Maintenance and Repair Services", "Allison Transmission Service RFP", "Vehicle & Generator Preventive Maintenance (truck fleet)", "Maintenance and Repair, Heavy Trucks"]) {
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
