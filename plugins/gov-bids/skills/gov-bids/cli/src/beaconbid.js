// Source "beaconbid": open solicitations on BeaconBid, the portal City of Houston, City of Port Arthur, Dallas ISD and
// about 15 other Texas agencies use. BeaconBid sits behind an AWS WAF bot check, so this CLI never calls it. Instead the
// agent opens a BeaconBid page in a real browser, runs browser/beaconbid.js there (it calls the site's own list query),
// and saves the JSON it returns to a file. This module reads that file and turns each row into the same bid shape the
// other sources produce, so profile tiers, filters and watch state work the same way.
import { readFile } from "node:fs/promises";
import { DEFAULT_TZ, SourceError, allWordsMatch, clean, localDay, makeBid } from "./util.js";

export class BeaconbidError extends SourceError {}

const STALE_DAYS = 2;

/** The file's text -> the capture object. Browser tools often return the JSON as a quoted string, so unwrap up to twice. */
export function parseCapture(text, label = "the BeaconBid file") {
  let v = String(text ?? "").replace(/^﻿/, "").trim();
  try {
    for (let i = 0; i < 3 && typeof v === "string"; i++) v = JSON.parse(v);
  } catch { throw new BeaconbidError(`${label} is not valid JSON (save exactly what the browser snippet returned)`); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new BeaconbidError(`${label} is not a BeaconBid capture (expected an object with a "rows" list)`);
  if (v.source !== undefined && v.source !== "beaconbid") throw new BeaconbidError(`${label} is not a BeaconBid capture (its source is "${clean(v.source).slice(0, 20)}")`);
  if (!Array.isArray(v.rows)) throw new BeaconbidError(`${label} has no "rows" list: run browser/beaconbid.js again and save its whole result`);
  return v;
}

/** { date: "YYYY-MM-DD", time: "HH:MM" } of a UTC moment in a time zone (an unknown zone falls back to America/Chicago). */
export function localParts(utc, zone) {
  const ms = Date.parse(utc);
  if (!utc || Number.isNaN(ms)) return { date: "", time: "" };
  for (const tz of [clean(zone), DEFAULT_TZ]) {
    try {
      const time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
      return { date: localDay(ms, tz), time };
    } catch { /* unknown zone name: try the default */ }
  }
  return { date: "", time: "" };
}

export function normalizeRow(r) {
  const due = localParts(r.due_utc, r.due_zone);
  return makeBid({
    source: "beaconbid",
    key: `beaconbid:${clean(r.id)}`,
    id: clean(r.refnum),
    title: clean(r.title),
    agency: clean(r.agency),
    status: "Open",
    posted: "",
    due: due.date,
    due_time: due.time,
    url: typeof r.url === "string" ? r.url.trim() : "",
    place: "TX",
  });
}

/**
 * Read the capture file and keep the open bids whose title matches a keyword and whose due date has not passed (a bid
 * with no due date is kept). Throws BeaconbidError when the file is missing or unreadable, so gather reports the source
 * as not answering.
 */
export async function searchBeaconbid({ file, keywords, today, now = Date.now() }) {
  if (!file) throw new BeaconbidError("it needs a capture file from the browser: pass --beaconbid-file FILE (see the skill for the steps)");
  let text;
  try { text = await readFile(file, "utf8"); } catch (e) { throw new BeaconbidError(`cannot read the BeaconBid file ${file} (${e.code || "failed"})`); }
  const cap = parseCapture(text, `the BeaconBid file ${file}`);
  const warnings = [];
  const notes = [];
  const captured = Date.parse(cap.fetched_at);
  if (!Number.isNaN(captured)) {
    notes.push(`beaconbid list was captured ${new Date(captured).toISOString().slice(0, 16).replace("T", " ")} UTC from ${cap.rows.length} Texas bid${cap.rows.length === 1 ? "" : "s"} (${Number.isFinite(cap.total_open) ? cap.total_open : "?"} open in all).`);
    if (now - captured > STALE_DAYS * 86400000) warnings.push(`WARNING: beaconbid: the file was captured ${Math.floor((now - captured) / 86400000)} days ago, so it may be out of date. Run the browser step again.`);
  }
  if (cap.truncated) warnings.push("WARNING: beaconbid: the capture stopped before the end of BeaconBid's list, so some open bids are missing.");
  const rows = [];
  for (const r of cap.rows) {
    if (!r || typeof r !== "object" || !clean(r.id) || !clean(r.title)) continue;
    const matched = keywords.filter((k) => allWordsMatch(r.title, k));
    if (!matched.length) continue;
    const b = normalizeRow(r);
    if (today && b.due && b.due < today) continue;
    rows.push({ ...b, matched, matched_in: Object.fromEntries(matched.map((k) => [k, "title"])) });
  }
  return { rows, meta: { warnings, notes, per_keyword: {} } };
}

/** doctor: is the file there and readable? */
export async function pingBeaconbid({ file }) {
  if (!file) throw new BeaconbidError("no --beaconbid-file given");
  let text;
  try { text = await readFile(file, "utf8"); } catch (e) { throw new BeaconbidError(`cannot read the BeaconBid file ${file} (${e.code || "failed"})`); }
  const cap = parseCapture(text, `the BeaconBid file ${file}`);
  return `file read OK: ${cap.rows.length} Texas bid${cap.rows.length === 1 ? "" : "s"}${cap.fetched_at ? `, captured ${clean(cap.fetched_at)}` : ""} (this source never contacts BeaconBid itself)`;
}
