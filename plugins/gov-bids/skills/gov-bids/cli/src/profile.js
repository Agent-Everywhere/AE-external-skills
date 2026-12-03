// Fit profiles: what a seller does (core), what is worth a look but may need a partner or a capability check
// (adjacent), and what to ignore (exclude). Every bid gets tier "core" or "adjacent", or is dropped.
//
// A profile is a JSON file: { "core": [...], "adjacent": [...], "exclude": [...], "exclude_agency": [...] }, plus optional
// "search" (the broad words sent to the bid boards; default: core + adjacent).
//
// Term rules (applied to the bid title): a term of several words matches when every word is in the title as a whole word,
// in any order (plurals allowed). "tire" does not match "retirement". A word written "!line" after a term means "not when
// that word comes right after": "transmission !line !tower" matches "transmission rebuild" but not "transmission line".
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, resolve, sep } from "node:path";
import { clean, has, wordRx } from "./util.js";

export class ProfileError extends Error {}

const cache = new Map();

function compile(term) {
  const raw = clean(term).toLowerCase();
  if (!raw) return null;
  if (cache.has(raw)) return cache.get(raw);
  const words = [], nots = [];
  for (const t of raw.split(" ")) (t.startsWith("!") ? nots : words).push(t.replace(/^!/, ""));
  if (!words.length) return null;
  const last = words[words.length - 1];
  const rest = words.slice(0, -1).map((w) => new RegExp(wordRx(w)));
  const lastRx = new RegExp(nots.length ? `${wordRx(last)}(?!\\s+(?:${nots.map((n) => wordRx(n).replace(/^\(\?<!\[a-z0-9\]\)/, "")).join("|")}))` : wordRx(last));
  const c = { term: clean(term), test: (t) => rest.every((r) => r.test(t)) && lastRx.test(t) };
  cache.set(raw, c);
  return c;
}

/** Does the term (see the rules above) match the text? */
export function termMatch(text, term) {
  const c = compile(term);
  return !!c && c.test(clean(text).toLowerCase());
}

const list = (v, name) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ProfileError(`profile: "${name}" must be a list of text values`);
  return [...new Set(v.map(clean).filter(Boolean))];
};

export function normalizeProfile(json, label = "profile") {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new ProfileError(`${label}: must be a JSON object with core, adjacent, exclude and exclude_agency lists`);
  const p = {
    name: typeof json.name === "string" ? clean(json.name) : "",
    core: list(json.core, "core"),
    adjacent: list(json.adjacent, "adjacent"),
    exclude: list(json.exclude, "exclude"),
    exclude_agency: list(json.exclude_agency, "exclude_agency"),
    search: list(json.search, "search"),
  };
  if (!p.core.length && !p.adjacent.length) throw new ProfileError(`${label}: needs at least one term in "core" or "adjacent"`);
  if (!p.search.length) p.search = [...new Set([...p.core, ...p.adjacent].map((t) => t.split(" ").filter((w) => !w.startsWith("!")).join(" ")))];
  return p;
}

/** Where bundled profiles live (a bare name like "heavy-truck-repair" is looked up there). */
export function bundledDir() { return new URL("../../profiles/", import.meta.url); }

export async function loadProfile(arg) {
  let path = resolve(arg);
  if (!existsSync(path) && !arg.includes(sep) && !arg.includes("/")) {
    const bundled = new URL(`${basename(arg, ".json")}.json`, bundledDir());
    if (existsSync(bundled)) path = fileURLToPath(bundled);
  }
  let text;
  try { text = await readFile(path, "utf8"); } catch (e) { throw new ProfileError(`cannot read the profile file ${arg} (${e.code || "failed"})`); }
  let json;
  try { json = JSON.parse(text); } catch { throw new ProfileError(`the profile file ${arg} is not valid JSON`); }
  return normalizeProfile(json, `profile ${arg}`);
}

/** A profile made only of --keywords: everything is core. */
export const keywordProfile = (keywords) => normalizeProfile({ core: keywords });

/** --keywords added to a loaded profile count as core terms. */
export function withKeywords(profile, keywords) {
  if (!keywords.length) return profile;
  return { ...profile, core: [...new Set([...profile.core, ...keywords])], search: [...new Set([...profile.search, ...keywords])] };
}

/**
 * Tier of a title: { tier: "core"|"adjacent"|null, hits: [term...], excluded: bool }.
 * No term hit = null. An exclude term drops the title unless a core term also hits.
 */
export function classify(title, profile) {
  const coreHits = profile.core.filter((t) => termMatch(title, t));
  const adjHits = coreHits.length ? [] : profile.adjacent.filter((t) => termMatch(title, t));
  if (!coreHits.length && !adjHits.length) return { tier: null, hits: [], excluded: false };
  const ex = profile.exclude.find((t) => termMatch(title, t));
  if (ex && !coreHits.length) return { tier: null, hits: [], excluded: true, excluded_by: ex };
  return { tier: coreHits.length ? "core" : "adjacent", hits: coreHits.length ? coreHits : adjHits, excluded: false };
}

export const agencyExcluded = (agency, profile) => profile.exclude_agency.some((t) => has(agency, t));

/** Keep the bids the profile accepts, with `tier`, `matched` and `matched_in` set from the profile; core first. */
export function applyProfile(rows, profile) {
  const out = [];
  for (const r of rows) {
    if (agencyExcluded(r.agency, profile)) continue;
    const c = classify(r.title, profile);
    if (!c.tier) continue;
    out.push({ ...r, tier: c.tier, matched: c.hits, matched_in: Object.fromEntries(c.hits.map((h) => [h, "title"])) });
  }
  return out;
}
