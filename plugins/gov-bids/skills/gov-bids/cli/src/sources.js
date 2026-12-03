// Run the selected sources, merge their bids, apply the shared filters. A source that fails is reported and skipped;
// it never fails the run.
import { searchEsbd } from "./esbd.js";
import { searchSam } from "./sam.js";
import { DEFAULT_ORGS, searchBonfire } from "./bonfire.js";
import { searchBeaconbid } from "./beaconbid.js";
import { has } from "./util.js";
import { applyProfile } from "./profile.js";

export const SOURCE_NAMES = ["esbd", "sam", "bonfire", "beaconbid"];

/**
 * @param {object} o
 * @param {{esbd:object, sam:object, bonfire:object}} o.https  one paced http client per source (beaconbid has none: it reads `beaconbidFile`)
 * @returns {{rows:object[], sources:object, warnings:string[], notes:string[]}}
 */
export async function gather({ https, sources = SOURCE_NAMES, keywords, since, stateCode = "TX", orgs = DEFAULT_ORGS, today, sleep, exclude = [], agencies = [], excludeAgencies = [], hideUnknown = false, profile = null, beaconbidFile = "", now = Date.now() }) {
  const jobs = {
    esbd: () => searchEsbd({ http: https.esbd, keywords, since }),
    sam: () => searchSam({ http: https.sam, keywords, since, stateCode, today }),
    bonfire: () => searchBonfire({ http: https.bonfire, keywords, orgs, sleep }),
    beaconbid: () => searchBeaconbid({ file: beaconbidFile, keywords, today, now }),
  };
  // Different hosts, so the sources run side by side; each keeps its own pacing.
  const settled = await Promise.all(sources.map(async (name) => {
    try { return { name, ok: true, ...(await jobs[name]()) }; } catch (e) { return { name, ok: false, error: e && e.message ? e.message : String(e) }; }
  }));
  const warnings = [];
  const notes = [];
  const report = {};
  const portals = []; // Bonfire portals that answered
  let rows = [];
  for (const r of settled) {
    if (!r.ok) {
      report[r.name] = { ok: false, error: r.error };
      warnings.push(`WARNING: ${r.name} did not answer, so it was left out of this check: ${r.error}`);
      continue;
    }
    report[r.name] = { ok: true, count: r.rows.length };
    if (r.name === "bonfire" && r.meta.per_org) portals.push(...Object.keys(r.meta.per_org));
    warnings.push(...r.meta.warnings);
    notes.push(...r.meta.notes);
    rows.push(...r.rows);
  }
  // With a profile the bid titles decide (tier core or adjacent, or dropped); without one every bid is core.
  rows = profile ? applyProfile(rows, profile) : rows.map((r) => ({ ...r, tier: "core" }));
  if (exclude.length) rows = rows.filter((r) => !exclude.some((t) => has(r.title, t)));
  if (agencies.length) rows = rows.filter((r) => agencies.some((t) => has(r.agency, t) || has(r.agency_number, t)));
  if (excludeAgencies.length) rows = rows.filter((r) => !excludeAgencies.some((t) => has(r.agency, t) || has(r.agency_number, t)));
  if (hideUnknown) rows = rows.filter((r) => !r.location_note);
  for (const name of Object.keys(report)) if (report[name].ok) report[name].count = rows.filter((r) => r.source === name).length;
  // Newest posted first (Bonfire lists no posting date, so its bids sort after the dated ones), then soonest due.
  rows.sort((a, b) => (a.tier === b.tier ? 0 : a.tier === "core" ? -1 : 1) || b.posted.localeCompare(a.posted) || (a.due || "9999").localeCompare(b.due || "9999") || a.key.localeCompare(b.key));
  return { rows, sources: report, warnings, notes, answered: Object.entries(report).filter(([, v]) => v.ok).map(([k]) => k), portals };
}
