// Source "sam": federal opportunities on SAM.gov, through the public JSON services the sam.gov search page itself uses
// (no login, no API key). One search per keyword; the notices whose place of performance is in the wanted state get one
// detail request each (buyer contact and a readable place of performance). A notice that states no place of performance
// is kept and flagged "location not stated" (or "state not stated" when only a zip code is given). Read-only.
import { SourceError, allWordsMatch, clean, htmlText, makeBid, phraseSnippet } from "./util.js";

export const BASE = "https://sam.gov";
export const SEARCH_URL = `${BASE}/api/prod/sgs/v1/search/`;
export const detailUrl = (id) => `${BASE}/api/prod/opps/v2/opportunities/${encodeURIComponent(id)}`;
export const viewUrl = (id) => `${BASE}/opp/${encodeURIComponent(id)}/view`;
export const PAGE_SIZE = 100;     // one page of the most recently modified notices per keyword
export const MAX_DETAIL = 40;     // detail requests per run (about one per second)
// Notice types that are not something to bid on: a = Award Notice, u = Justification, g = Sale of Surplus Property,
// i = Intent to Bundle Requirements. Everything else (solicitations, combined synopsis/solicitations, presolicitations,
// sources sought, special notices) is kept.
const NOT_BIDDABLE = new Set(["a", "u", "g", "i"]);

export class SamError extends SourceError {}

/** A keyword of several words is sent as a quoted phrase. */
export const queryFor = (kw) => (/\s/.test(clean(kw)) ? `"${clean(kw).replace(/"/g, "")}"` : clean(kw));

export function searchUrl(q) {
  const u = new URL(SEARCH_URL);
  u.searchParams.set("index", "opp");
  u.searchParams.set("q", queryFor(q));
  u.searchParams.set("is_active", "true");
  u.searchParams.set("sort", "-modifiedDate");
  u.searchParams.set("size", String(PAGE_SIZE));
  return u.toString();
}

/** Response deadline -> { date, time }. The local ISO form ("2026-12-09T11:00:00+09:00") is preferred over UTC. */
export function parseDeadline(local, utc) {
  const s = clean(local) || clean(utc);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?/);
  if (!m) return { date: "", time: "" };
  const off = !m[3] ? "" : m[3] === "Z" || m[3] === "+00:00" ? " UTC" : ` (UTC${m[3]})`;
  return { date: m[1], time: m[2] ? `${m[2]}${off}` : "" };
}

/** One place-of-performance entry from either shape (search: flat strings; detail: { code, name } objects). */
function popEntry(p) {
  if (!p || typeof p !== "object") return null;
  const pick = (v) => (v && typeof v === "object" ? { code: clean(v.code), name: clean(v.name) } : { code: clean(v), name: "" });
  const city = pick(p.city), state = pick(p.state), country = pick(p.country);
  return {
    city: city.name || (/^\d+$/.test(city.code) ? "" : city.code), // the search index only has a numeric city code
    state: state.code.toUpperCase(),
    zip: clean(p.zip),
    country: country.code.toUpperCase(),
  };
}

const popList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(popEntry).filter(Boolean);

export function placeText(e) {
  if (!e) return "";
  const loc = [e.city, [e.state, e.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  if (e.country && e.country !== "USA" && e.country !== "US") return [loc, e.country].filter(Boolean).join(", ");
  return loc;
}

function contactOf(list) {
  const arr = Array.isArray(list) ? list : [];
  const p = arr.find((c) => c && c.type === "primary") || arr[0];
  if (!p) return { name: "", email: "", phone: "" };
  const name = clean(p.fullName);
  return { name: name.length > 80 ? name.slice(0, 77) + "..." : name, email: clean(p.email), phone: clean(p.phone) };
}

function agencyOf(hierarchy) {
  const names = (Array.isArray(hierarchy) ? hierarchy : []).slice().sort((a, b) => (a.level || 0) - (b.level || 0)).map((h) => clean(h.name)).filter(Boolean);
  const dedup = names.filter((n, i) => n !== names[i - 1]);
  if (dedup.length <= 2) return dedup.join(" / ");
  return `${dedup[0]} / ${dedup[dedup.length - 1]}`;
}

/** Turn one search hit into a bid (place of performance and contact as the search index has them). */
export function normalizeHit(h) {
  const id = clean(h._id);
  const sol = clean(h.cleanSolicitationNumber || h.solicitationNumber);
  const dl = parseDeadline(h.responseDateActual, h.responseDate);
  const pops = popList(h.placeOfPerformance);
  return makeBid({
    source: "sam",
    key: `sam:${id}`,
    id: sol || id,
    title: clean(h.title),
    agency: agencyOf(h.organizationHierarchy),
    status: clean(h.type && h.type.value),
    posted: clean(h.originalPublishDate || h.publishDate).slice(0, 10),
    due: dl.date,
    due_time: dl.time,
    url: viewUrl(id),
    place: pops.map(placeText).filter(Boolean).join("; "),
    contact: contactOf(h.pointOfContacts),
    notice_id: id,
    notice_type: clean(h.type && h.type.code),
    pop_states: pops.map((p) => p.state).filter(Boolean),
    pop_count: pops.length,
    pop_foreign: pops.length > 0 && pops.every((p) => !p.state && p.country && p.country !== "USA" && p.country !== "US"),
    canceled: !!h.isCanceled,
  });
}

/** Add what the detail reply knows: the readable place of performance and the buyer contact. */
export function applyDetail(bid, d) {
  const d2 = d && d.data2 && typeof d.data2 === "object" ? d.data2 : null;
  if (!d2) return bid;
  const pops = popList(d2.placeOfPerformance);
  const dl = parseDeadline(d2.solicitation && d2.solicitation.deadlines && d2.solicitation.deadlines.response, "");
  const contact = contactOf(d2.pointOfContact);
  return {
    ...bid,
    place: pops.length ? pops.map(placeText).filter(Boolean).join("; ") : bid.place,
    pop_states: pops.length ? pops.map((p) => p.state).filter(Boolean) : bid.pop_states,
    contact: contact.name || contact.email || contact.phone ? contact : bid.contact,
    ...(dl.date ? { due: dl.date, due_time: dl.time } : {}),
  };
}

/**
 * Where the keyword really appears in a hit, or "". SAM.gov's own text search is loose (it matches words anywhere in a
 * notice's text, and ignores quotes), so a hit is kept only if every word of the keyword is in the title, or the keyword
 * as a phrase is in the description that the search result carries.
 */
export function matchField(h, kw) {
  if (allWordsMatch(h.title, kw)) return "title";
  const desc = (Array.isArray(h.descriptions) ? h.descriptions : []).map((d) => htmlText(d && d.content)).join(" ");
  const snip = phraseSnippet(desc, kw);
  return snip ? `description: "${snip}"` : "";
}

export function parseSearchResponse(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new SamError("unexpected reply from SAM.gov (not an object)");
  // A search with no matches comes back with no "_embedded" at all, only page.totalElements = 0.
  if (!json._embedded && json.page && Number(json.page.totalElements) === 0) return { hits: [], total: 0 };
  const results = json._embedded && json._embedded.results;
  if (!Array.isArray(results)) throw new SamError("unexpected reply from SAM.gov (no result list): the site layout may have changed");
  const total = Number(json.page && json.page.totalElements);
  return { hits: results, total: Number.isFinite(total) ? total : results.length };
}

/**
 * Search SAM.gov. Keeps notices that can still be bid on whose place of performance is `stateCode`, or that state none.
 * `today` (YYYY-MM-DD) drops notices whose response date has passed.
 */
export async function searchSam({ http, keywords, since, stateCode = "TX", today }) {
  const want = String(stateCode).toUpperCase();
  const merged = new Map();
  const perKeyword = {};
  const notes = [];
  let loose = 0;
  for (const kw of keywords) {
    const { hits, total } = parseSearchResponse(await http.getJson(searchUrl(kw)));
    perKeyword[kw] = hits.length;
    if (total > hits.length) notes.push(`sam "${kw}": ${total} active federal notices match; only the ${hits.length} most recently updated were checked.`);
    for (const h of hits) {
      if (!h || !h._id) continue;
      const field = matchField(h, kw);
      if (!field) { loose++; continue; }
      const bid = normalizeHit(h);
      const prev = merged.get(bid.key);
      if (prev) { if (!prev.matched.includes(kw)) { prev.matched.push(kw); prev.matched_in[kw] = field; } } else merged.set(bid.key, { ...bid, matched: [kw], matched_in: { [kw]: field } });
    }
  }
  if (loose) notes.push(`sam: ${loose} loosely matching federal notice${loose === 1 ? "" : "s"} left out because the keyword is not in their title or description.`);
  let rows = [...merged.values()].filter((b) => !b.canceled && !NOT_BIDDABLE.has(b.notice_type) && !(today && b.due && b.due < today));
  if (since) rows = rows.filter((b) => !b.posted || b.posted >= since);
  const inState = rows.filter((b) => b.pop_states.includes(want));
  // No state given: a place that is plainly abroad is dropped; a bid with only a zip code, or no place at all, is kept and flagged.
  const unknown = rows.filter((b) => !b.pop_states.length && !b.pop_foreign);
  const warnings = [];
  const detailed = new Map();
  let failed = 0;
  for (const b of inState.slice(0, MAX_DETAIL)) {
    try { detailed.set(b.key, applyDetail(b, await http.getJson(detailUrl(b.notice_id)))); } catch { failed++; }
  }
  if (failed) warnings.push(`WARNING: sam: could not read the detail of ${failed} notice${failed === 1 ? "" : "s"}; shown with the search data only (contact or place may be missing).`);
  if (inState.length > MAX_DETAIL) warnings.push(`WARNING: sam: ${inState.length - MAX_DETAIL} notices in ${want} were shown without detail (limit ${MAX_DETAIL} detail requests per run).`);
  const kept = [];
  for (const b of inState) {
    const d = detailed.get(b.key) || b;
    if (d.pop_states.length && !d.pop_states.includes(want)) continue; // the detail put it elsewhere
    if (today && d.due && d.due < today) continue; // an amendment moved the deadline to a date that has passed
    kept.push(d);
  }
  for (const b of unknown) kept.push({ ...b, location_note: b.pop_count ? "state not stated" : "location not stated" });
  const out = kept.map(({ notice_type, pop_states, pop_count, pop_foreign, canceled, ...rest }) => rest);
  return { rows: out, meta: { warnings, notes, per_keyword: perKeyword } };
}

/** doctor: one cheap request. */
export async function pingSam({ http }) {
  const u = new URL(SEARCH_URL);
  u.searchParams.set("index", "opp");
  u.searchParams.set("q", "generator");
  u.searchParams.set("is_active", "true");
  u.searchParams.set("size", "1");
  const r = parseSearchResponse(await http.getJson(u.toString()));
  return `${r.total} active notices match "generator"`;
}
