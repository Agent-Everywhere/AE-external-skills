// Daily watch: run the same search, report only bids not seen in the state file, then update the state.
// The state is written only after everything that must happen with the new rows (such as a Teams post) succeeded, so a
// failed delivery is simply reported again on the next run. Bids are keyed per source ("esbd:123", "sam:<id>",
// "bonfire:<portal>:<id>"); `sources` lists the sources, and each Bonfire portal ("bonfire:<portal>"), that have been
// checked successfully at least once, so a source or portal added later (or one that was down or rate limited on the
// first run) gets its own first check.
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const STATE_VERSION = 1;
const KEEP_DAYS = 120; // forget a bid 120 days after its due date once it no longer shows up in the results

export class StateError extends Error {}

const plain = (e) => (e && e.code ? `${e.code}` : "failed");

export async function loadState(path) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; // nothing there yet (a blocked folder is reported by ensureWritable)
    throw new StateError(`cannot read the state file ${path} (${plain(e)})`);
  }
  let s;
  try { s = JSON.parse(text); } catch { throw new StateError(`the state file ${path} is not valid JSON; move it aside and run again to start fresh`); }
  if (!s || typeof s !== "object" || s.version !== STATE_VERSION || typeof s.seen !== "object" || !s.seen) {
    throw new StateError(`the state file ${path} is not a gov-bids state file; move it aside and run again to start fresh`);
  }
  return s;
}

/** Fail early, before anything is posted: can a state file be written here? (creates the folder, writes and removes a temp file) */
export async function ensureWritable(path) {
  const probe = `${path}.${process.pid}.probe`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(probe, "");
    await unlink(probe);
  } catch (e) {
    throw new StateError(`cannot write the state file ${path} (${plain(e)}): check that the folder exists and is writable, or pass a different --state; nothing was posted`);
  }
}

/** Atomic write: a half-written state file would make the next run look like a first run. Errors are plain messages. */
export async function saveState(path, state) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n");
    await rename(tmp, path);
  } catch (e) {
    throw new StateError(`could not save the state file ${path} (${plain(e)}): the next run will report these bids again`);
  }
}

/** The unit that gets its own first check: the source, or for Bonfire the portal. */
export const unitOf = (r) => (r.source === "bonfire" ? `bonfire:${String(r.key).split(":")[1] || ""}` : r.source);

/**
 * Split the current rows into new and already-seen, and build the next state. Pure.
 * `checked` = sources and Bonfire portals ("bonfire:<portal>") that answered this run. `mark` (default: all new rows) is
 * what gets recorded as seen; new rows not in `mark` are reported again next run.
 * New rows from a source or portal that has never answered before are not "new": they come back as `firstRows` (the
 * whole open list of that unit, listed once) and are recorded as seen. On the very first run (`baseline`) every row is
 * in `fresh`.
 */
export function diff({ prev, rows, today, mark, checked = [] }) {
  const baseline = !prev;
  const seen = prev ? prev.seen : {};
  const known = new Set(prev && Array.isArray(prev.sources) ? prev.sources : []);
  // A state file from before portals were tracked knows "bonfire" but no portal: count the portals that answer as known.
  if (known.has("bonfire") && ![...known].some((k) => k.startsWith("bonfire:"))) for (const c of checked) if (c.startsWith("bonfire:")) known.add(c);
  const unknown = checked.filter((s) => !known.has(s));
  // "bonfire" first check already covers all its portals; list the portals only when the source itself is not new.
  const firstFor = baseline ? [] : unknown.filter((s) => !(s.startsWith("bonfire:") && unknown.includes("bonfire")));
  const firstUnits = new Set(baseline ? [] : unknown);
  const isNew = rows.filter((r) => !seen[r.key]);
  const firstRows = isNew.filter((r) => firstUnits.has(unitOf(r)));
  const fresh = isNew.filter((r) => !firstUnits.has(unitOf(r)));
  const next = {};
  const current = new Set(rows.map((r) => r.key));
  const cutoff = new Date(Date.parse(today) - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  for (const [k, v] of Object.entries(seen)) {
    if (current.has(k)) { next[k] = v; continue; }
    // gone from the results: keep until KEEP_DAYS after the due date (or, with no due date, after it was first seen)
    if (v.due ? v.due >= cutoff : (v.first_seen || "") >= cutoff) next[k] = v;
  }
  for (const r of [...(mark || fresh), ...firstRows]) next[r.key] = { source: r.source, id: r.id, title: r.title.slice(0, 120), due: r.due, first_seen: today };
  return {
    baseline,
    firstFor,
    fresh,
    firstRows,
    state: { version: STATE_VERSION, updated: today, sources: [...new Set([...known, ...checked])].sort(), seen: next },
  };
}

/** Bids (new or not) whose response is due within `days` days from today, soonest first. */
export function closingSoon(rows, today, days = 7) {
  const end = new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  return rows.filter((r) => r.due && r.due >= today && r.due <= end).sort((a, b) => a.due.localeCompare(b.due) || a.key.localeCompare(b.key));
}
