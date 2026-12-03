#!/usr/bin/env node

// src/cli.js
import { homedir } from "node:os";
import { join, resolve as resolve2 } from "node:path";

// src/util.js
var clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
var splitList = (s) => String(s || "").split(",").map(clean).filter(Boolean);
var has = (text, term) => clean(text).toLowerCase().includes(String(term).toLowerCase());
var DEFAULT_TZ = "America/Chicago";
function localDay(ms, tz = DEFAULT_TZ) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}
var encodePath = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
function makeBid(fields) {
  return {
    source: "",
    key: "",
    id: "",
    title: "",
    agency: "",
    status: "",
    posted: "",
    due: "",
    due_time: "",
    url: "",
    place: "",
    location_note: "",
    contact: { name: "", email: "", phone: "" },
    matched: [],
    ...fields
  };
}
var SourceError = class extends Error {
};
var escRx = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
var wordRx = (w) => `(?<![a-z0-9])${escRx(w)}(?:s|es)?(?![a-z0-9])`;
var kwWords = (kw) => clean(kw).toLowerCase().split(" ").filter(Boolean);
function allWordsMatch(text, kw) {
  const words = kwWords(kw);
  const t = clean(text).toLowerCase();
  return words.length > 0 && words.every((w) => new RegExp(wordRx(w)).test(t));
}
function phraseSnippet(text, kw) {
  const words = kwWords(kw);
  if (!words.length) return "";
  const t = clean(text);
  const m = new RegExp(words.map(wordRx).join("\\s+"), "i").exec(t);
  if (!m) return "";
  const from = Math.max(0, m.index - 30);
  const to = m.index + m[0].length + 30;
  return `${from > 0 ? "..." : ""}${t.slice(from, to)}${to < t.length ? "..." : ""}`;
}
function htmlText(s) {
  return clean(String(s ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
}

// src/esbd.js
var BASE = "https://www.txsmartbuy.gov";
var SERVICE_URL = `${BASE}/app/extensions/CPA/CPAMain/1.0.0/services/ESBD.Service.ss`;
var PER_PAGE = 24;
var MAX_PAGES = 40;
var FIELD = "posting text (ESBD search)";
var OPEN = "1";
var EsbdError = class extends SourceError {
};
function usDateToIso(s) {
  const m = clean(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return "";
  return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}
function isoToUsDate(iso) {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new EsbdError("date must look like YYYY-MM-DD");
  return `${m[2]}/${m[3]}/${m[1]}`;
}
function agencyLabel(name, number) {
  const n = clean(name);
  const suffix = ` - ${clean(number)}`;
  return number && n.endsWith(suffix) ? n.slice(0, -suffix.length) : n;
}
function normalizeLine(l) {
  const id = clean(l.solicitationId);
  const internal = clean(l.internalid);
  return makeBid({
    source: "esbd",
    key: `esbd:${internal || id}`,
    id,
    title: clean(l.title),
    agency: agencyLabel(l.agencyName, l.agencyNumber),
    agency_number: clean(l.agencyNumber),
    status: clean(l.statusName),
    posted: usDateToIso(l.postingDate),
    due: usDateToIso(l.responseDue),
    due_time: clean(l.responseTime),
    url: `${BASE}/esbd/${encodePath(id)}`,
    place: "",
    location_note: "",
    class_codes: String(l.nigpCodes ?? "").split(";").map(clean).filter(Boolean)
  });
}
function parseListResponse(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new EsbdError("unexpected reply from the Texas bid board (not an object)");
  if (json.errorCode) throw new EsbdError(`the Texas bid board refused the request: ${json.errorCode}${json.errorMessage ? ` (${json.errorMessage})` : ""}`);
  if (!Array.isArray(json.lines)) throw new EsbdError("unexpected reply from the Texas bid board (no result list): the site layout may have changed");
  const total = Number(json.totalRecordsFound);
  return {
    rows: json.lines.map(normalizeLine),
    page: Number(json.page) || 1,
    perPage: Number(json.recordsPerPage) || PER_PAGE,
    total: Number.isFinite(total) ? total : json.lines.length
  };
}
async function fetchAll({ http, keyword, since }) {
  const rows = [];
  let total = 0;
  let truncated = false;
  for (let page = 1; ; page++) {
    const body = { keyword, status: OPEN, page };
    if (since) body.startDate = isoToUsDate(since);
    const r = parseListResponse(await http.postJson(SERVICE_URL, body));
    total = r.total;
    rows.push(...r.rows);
    if (!r.rows.length || page * r.perPage >= r.total) break;
    if (page >= MAX_PAGES) {
      truncated = true;
      break;
    }
  }
  return { rows, total, truncated, incomplete: !truncated && rows.length < total };
}
async function searchEsbd({ http, keywords, since }) {
  const merged = /* @__PURE__ */ new Map();
  const truncated = [];
  const incomplete = [];
  const perKeyword = {};
  for (const kw of keywords) {
    perKeyword[kw] = 0;
    const r = await fetchAll({ http, keyword: kw, since });
    if (r.truncated) truncated.push(kw);
    if (r.incomplete) incomplete.push(`${kw}: got ${r.rows.length} of ${r.total}`);
    perKeyword[kw] += r.rows.length;
    for (const row of r.rows) {
      const prev = merged.get(row.key);
      if (prev) {
        if (!prev.matched.includes(kw)) {
          prev.matched.push(kw);
          prev.matched_in[kw] = FIELD;
        }
      } else merged.set(row.key, { ...row, matched: [kw], matched_in: { [kw]: FIELD } });
    }
  }
  const warnings = [];
  if (truncated.length) warnings.push(`WARNING: esbd: too many matches, the list was cut off at ${MAX_PAGES * PER_PAGE} for: ${truncated.join(", ")}. Some bids are missing; use more specific keywords.`);
  if (incomplete.length) warnings.push(`WARNING: esbd: the bid board stopped returning rows before its reported total for: ${incomplete.join("; ")}. This check may be incomplete; run it again later.`);
  return { rows: [...merged.values()], meta: { warnings, notes: [], per_keyword: perKeyword } };
}
async function pingEsbd({ http }) {
  const r = parseListResponse(await http.postJson(SERVICE_URL, { keyword: "", status: OPEN, page: 1 }));
  return `${r.total} open solicitations in total`;
}

// src/sam.js
var BASE2 = "https://sam.gov";
var SEARCH_URL = `${BASE2}/api/prod/sgs/v1/search/`;
var detailUrl = (id) => `${BASE2}/api/prod/opps/v2/opportunities/${encodeURIComponent(id)}`;
var viewUrl = (id) => `${BASE2}/opp/${encodeURIComponent(id)}/view`;
var PAGE_SIZE = 100;
var MAX_DETAIL = 40;
var NOT_BIDDABLE = /* @__PURE__ */ new Set(["a", "u", "g", "i"]);
var SamError = class extends SourceError {
};
var queryFor = (kw) => /\s/.test(clean(kw)) ? `"${clean(kw).replace(/"/g, "")}"` : clean(kw);
function searchUrl(q) {
  const u = new URL(SEARCH_URL);
  u.searchParams.set("index", "opp");
  u.searchParams.set("q", queryFor(q));
  u.searchParams.set("is_active", "true");
  u.searchParams.set("sort", "-modifiedDate");
  u.searchParams.set("size", String(PAGE_SIZE));
  return u.toString();
}
function parseDeadline(local, utc) {
  const s = clean(local) || clean(utc);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?/);
  if (!m) return { date: "", time: "" };
  const off = !m[3] ? "" : m[3] === "Z" || m[3] === "+00:00" ? " UTC" : ` (UTC${m[3]})`;
  return { date: m[1], time: m[2] ? `${m[2]}${off}` : "" };
}
function popEntry(p) {
  if (!p || typeof p !== "object") return null;
  const pick = (v) => v && typeof v === "object" ? { code: clean(v.code), name: clean(v.name) } : { code: clean(v), name: "" };
  const city = pick(p.city), state = pick(p.state), country = pick(p.country);
  return {
    city: city.name || (/^\d+$/.test(city.code) ? "" : city.code),
    // the search index only has a numeric city code
    state: state.code.toUpperCase(),
    zip: clean(p.zip),
    country: country.code.toUpperCase()
  };
}
var popList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(popEntry).filter(Boolean);
function placeText(e) {
  if (!e) return "";
  const loc = [e.city, [e.state, e.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  if (e.country && e.country !== "USA" && e.country !== "US") return [loc, e.country].filter(Boolean).join(", ");
  return loc;
}
function contactOf(list2) {
  const arr = Array.isArray(list2) ? list2 : [];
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
function normalizeHit(h) {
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
    canceled: !!h.isCanceled
  });
}
function applyDetail(bid, d) {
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
    ...dl.date ? { due: dl.date, due_time: dl.time } : {}
  };
}
function matchField(h, kw) {
  if (allWordsMatch(h.title, kw)) return "title";
  const desc = (Array.isArray(h.descriptions) ? h.descriptions : []).map((d) => htmlText(d && d.content)).join(" ");
  const snip = phraseSnippet(desc, kw);
  return snip ? `description: "${snip}"` : "";
}
function parseSearchResponse(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new SamError("unexpected reply from SAM.gov (not an object)");
  if (!json._embedded && json.page && Number(json.page.totalElements) === 0) return { hits: [], total: 0 };
  const results = json._embedded && json._embedded.results;
  if (!Array.isArray(results)) throw new SamError("unexpected reply from SAM.gov (no result list): the site layout may have changed");
  const total = Number(json.page && json.page.totalElements);
  return { hits: results, total: Number.isFinite(total) ? total : results.length };
}
async function searchSam({ http, keywords, since, stateCode = "TX", today }) {
  const want = String(stateCode).toUpperCase();
  const merged = /* @__PURE__ */ new Map();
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
      if (!field) {
        loose++;
        continue;
      }
      const bid = normalizeHit(h);
      const prev = merged.get(bid.key);
      if (prev) {
        if (!prev.matched.includes(kw)) {
          prev.matched.push(kw);
          prev.matched_in[kw] = field;
        }
      } else merged.set(bid.key, { ...bid, matched: [kw], matched_in: { [kw]: field } });
    }
  }
  if (loose) notes.push(`sam: ${loose} loosely matching federal notice${loose === 1 ? "" : "s"} left out because the keyword is not in their title or description.`);
  let rows = [...merged.values()].filter((b) => !b.canceled && !NOT_BIDDABLE.has(b.notice_type) && !(today && b.due && b.due < today));
  if (since) rows = rows.filter((b) => !b.posted || b.posted >= since);
  const inState = rows.filter((b) => b.pop_states.includes(want));
  const unknown = rows.filter((b) => !b.pop_states.length && !b.pop_foreign);
  const warnings = [];
  const detailed = /* @__PURE__ */ new Map();
  let failed = 0;
  for (const b of inState.slice(0, MAX_DETAIL)) {
    try {
      detailed.set(b.key, applyDetail(b, await http.getJson(detailUrl(b.notice_id))));
    } catch {
      failed++;
    }
  }
  if (failed) warnings.push(`WARNING: sam: could not read the detail of ${failed} notice${failed === 1 ? "" : "s"}; shown with the search data only (contact or place may be missing).`);
  if (inState.length > MAX_DETAIL) warnings.push(`WARNING: sam: ${inState.length - MAX_DETAIL} notices in ${want} were shown without detail (limit ${MAX_DETAIL} detail requests per run).`);
  const kept = [];
  for (const b of inState) {
    const d = detailed.get(b.key) || b;
    if (d.pop_states.length && !d.pop_states.includes(want)) continue;
    if (today && d.due && d.due < today) continue;
    kept.push(d);
  }
  for (const b of unknown) kept.push({ ...b, location_note: b.pop_count ? "state not stated" : "location not stated" });
  const out = kept.map(({ notice_type, pop_states, pop_count, pop_foreign, canceled, ...rest }) => rest);
  return { rows: out, meta: { warnings, notes, per_keyword: perKeyword } };
}
async function pingSam({ http }) {
  const u = new URL(SEARCH_URL);
  u.searchParams.set("index", "opp");
  u.searchParams.set("q", "generator");
  u.searchParams.set("is_active", "true");
  u.searchParams.set("size", "1");
  const r = parseSearchResponse(await http.getJson(u.toString()));
  return `${r.total} active notices match "generator"`;
}

// src/beaconbid.js
import { readFile } from "node:fs/promises";
var BeaconbidError = class extends SourceError {
};
var STALE_DAYS = 2;
var FUTURE_SLACK_MS = 36e5;
var BASE3 = "https://www.beaconbid.com/solicitations";
function bidUrl(tag, id) {
  const t = clean(tag);
  const i = clean(id);
  return /^[a-z0-9-]+$/.test(t) && /^[A-Za-z0-9-]+$/.test(i) ? `${BASE3}/${encodeURIComponent(t)}/${encodeURIComponent(i)}` : "";
}
function parseCapture(text, label = "the BeaconBid file") {
  let v = String(text ?? "").replace(/^﻿/, "").trim();
  try {
    for (let i = 0; i < 3 && typeof v === "string"; i++) v = JSON.parse(v);
  } catch {
    throw new BeaconbidError(`${label} is not valid JSON (save exactly what the browser snippet returned)`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new BeaconbidError(`${label} is not a BeaconBid capture (expected an object with a "rows" list)`);
  if (v.source !== void 0 && v.source !== "beaconbid") throw new BeaconbidError(`${label} is not a BeaconBid capture (its source is "${clean(v.source).slice(0, 20)}")`);
  if (!Array.isArray(v.rows)) throw new BeaconbidError(`${label} has no "rows" list: run browser/beaconbid.js again and save its whole result`);
  return v;
}
function localParts(utc, zone) {
  const ms = Date.parse(utc);
  if (!utc || Number.isNaN(ms)) return { date: "", time: "" };
  for (const tz of [clean(zone), DEFAULT_TZ]) {
    try {
      const time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
      return { date: localDay(ms, tz), time };
    } catch {
    }
  }
  return { date: "", time: "" };
}
function normalizeRow(r, state = "TX") {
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
    url: bidUrl(r.agency_tag, r.id),
    place: state
  });
}
async function searchBeaconbid({ file, keywords, today, now = Date.now() }) {
  if (!file) throw new BeaconbidError("it needs a capture file from the browser: pass --beaconbid-file FILE (see the skill for the steps)");
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    throw new BeaconbidError(`cannot read the BeaconBid file ${file} (${e.code || "failed"})`);
  }
  const cap = parseCapture(text, `the BeaconBid file ${file}`);
  const warnings = [];
  const notes = [];
  const state = /^[A-Za-z]{2}$/.test(clean(cap.state)) ? clean(cap.state).toUpperCase() : "TX";
  const captured = Date.parse(cap.fetched_at);
  if (Number.isNaN(captured)) warnings.push("WARNING: beaconbid: capture time unknown; it may be out of date. Run the browser step again.");
  else {
    notes.push(`beaconbid list was captured ${new Date(captured).toISOString().slice(0, 16).replace("T", " ")} UTC from ${cap.rows.length} Texas bid${cap.rows.length === 1 ? "" : "s"} (${Number.isFinite(cap.total_open) ? cap.total_open : "?"} open in all).`);
    if (captured - now > FUTURE_SLACK_MS) warnings.push("WARNING: beaconbid: the file's capture time is in the future, so it cannot be trusted to be current. Run the browser step again.");
    else if (now - captured > STALE_DAYS * 864e5) warnings.push(`WARNING: beaconbid: the file was captured ${Math.floor((now - captured) / 864e5)} days ago, so it may be out of date. Run the browser step again.`);
  }
  if (cap.truncated) warnings.push("WARNING: beaconbid: the capture stopped before the end of BeaconBid's list, so some open bids are missing.");
  const rows = [];
  const seen = /* @__PURE__ */ new Set();
  for (const r of cap.rows) {
    if (!r || typeof r !== "object" || !clean(r.id) || !clean(r.title)) continue;
    const key = clean(r.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const matched = keywords.filter((k) => allWordsMatch(r.title, k));
    if (!matched.length) continue;
    const b = normalizeRow(r, state);
    if (today && b.due && b.due < today) continue;
    rows.push({ ...b, matched, matched_in: Object.fromEntries(matched.map((k) => [k, "title"])) });
  }
  return { rows, meta: { warnings, notes, per_keyword: {} } };
}
async function pingBeaconbid({ file }) {
  if (!file) throw new BeaconbidError("no --beaconbid-file given");
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    throw new BeaconbidError(`cannot read the BeaconBid file ${file} (${e.code || "failed"})`);
  }
  const cap = parseCapture(text, `the BeaconBid file ${file}`);
  return `file read OK: ${cap.rows.length} Texas bid${cap.rows.length === 1 ? "" : "s"}${cap.fetched_at ? `, captured ${clean(cap.fetched_at)}` : ""} (this source never contacts BeaconBid itself)`;
}

// src/http.js
var VERSION = "0.2.0";
var MAX_RETRY_AFTER_S = 60;
var USER_AGENT = `gov-bids-cli/${VERSION} (read-only public bid check; +https://github.com/Agent-Everywhere/AE-external-skills)`;
var HttpError = class extends Error {
  constructor(message, status, url) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
  }
};
var realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
function createHttp({
  fetchImpl = globalThis.fetch,
  sleep = realSleep,
  now = () => Date.now(),
  label = "the bid service",
  accept = "application/json",
  // SAM.gov answers 406 to a strict application/json, so its client sends */*
  minIntervalMs = 750,
  timeoutMs = 45e3,
  maxRetries = 2,
  backoffMs = 2e3
} = {}) {
  let last = -Infinity;
  let chain = Promise.resolve();
  const stats = { requests: 0, retries: 0 };
  function slot() {
    const p = chain.then(async () => {
      const wait = last + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      last = now();
    });
    chain = p.catch(() => {
    });
    return p;
  }
  async function requestJson(url, init) {
    let attempt = 0;
    for (; ; ) {
      await slot();
      stats.requests++;
      let res = null;
      let err = null;
      try {
        res = await fetchImpl(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          ...init,
          headers: { "user-agent": USER_AGENT, accept, ...init.headers || {} }
        });
      } catch (e) {
        err = e;
      }
      const retryable = err || res.status === 429 || res.status >= 500;
      if (retryable) {
        if (attempt >= maxRetries) {
          if (err) {
            const timedOut = err.name === "TimeoutError" || err.name === "AbortError";
            throw new HttpError(timedOut ? `no answer from ${label} after ${Math.round(timeoutMs / 1e3)}s (${attempt + 1} attempts)` : `network error after ${attempt + 1} attempts: ${err.message}`, 0, url);
          }
          throw new HttpError(res.status === 429 ? `${label} is rate limiting us (HTTP 429)` : `${label} answered HTTP ${res.status} after ${attempt + 1} attempts`, res.status, url);
        }
        attempt++;
        stats.retries++;
        let delay = backoffMs * 2 ** (attempt - 1);
        const ra = res && res.headers && res.headers.get && res.headers.get("retry-after");
        if (ra && Number.isFinite(Number(ra))) {
          if (Number(ra) > MAX_RETRY_AFTER_S) throw new HttpError(`${label} asked us to wait ${Math.round(Number(ra))} seconds before trying again (more than the ${MAX_RETRY_AFTER_S} we will wait); try again later`, res.status, url);
          delay = Math.max(delay, Number(ra) * 1e3);
        }
        await sleep(delay);
        continue;
      }
      if (res.status >= 300 && res.status < 400) throw new HttpError(`unexpected redirect (HTTP ${res.status}) from ${label}; it may have moved`, res.status, url);
      if (!res.ok) throw new HttpError(`${label} answered HTTP ${res.status}`, res.status, url);
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        if (attempt >= maxRetries) throw new HttpError(`${label} sent a reply that is not JSON (${text.length} bytes)${text.length === 0 ? ": it is probably overloaded, try again in a few minutes" : ""}`, res.status, url);
        attempt++;
        stats.retries++;
        await sleep(backoffMs * 2 ** (attempt - 1));
      }
    }
  }
  const postJson = (url, body) => requestJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const getJson = (url) => requestJson(url, { method: "GET" });
  return { postJson, getJson, stats };
}

// src/bonfire.js
var MIN_INTERVAL_MS = 7e3;
var BACKOFF_429_MS = 3e4;
var DEFAULT_ORGS = ["harriscountytx", "ridemetro", "dallascityhall", "dart", "fortworthtexas", "arlingtontx", "dentoncounty", "dallasisd", "garlandisd", "mesquiteisd", "galvestoncountytx", "fortbendcountytx", "txdot"];
var ORG_NAMES = {
  harriscountytx: "Harris County",
  ridemetro: "METRO (Houston)",
  dallascityhall: "City of Dallas",
  dart: "DART (Dallas Area Rapid Transit)",
  fortworthtexas: "City of Fort Worth",
  arlingtontx: "City of Arlington",
  dentoncounty: "Denton County",
  dallasisd: "Dallas ISD",
  garlandisd: "Garland ISD",
  mesquiteisd: "Mesquite ISD",
  galvestoncountytx: "Galveston County",
  fortbendcountytx: "Fort Bend County",
  txdot: "TxDOT"
};
var BonfireError = class extends SourceError {
};
var dataUrl = (org) => `https://${org}.bonfirehub.com/PublicPortal/getOpenPublicOpportunitiesSectionData`;
var portalUrl = (org) => `https://${org}.bonfirehub.com/portal/?tab=openOpportunities`;
var oppUrl = (org, projectId) => `https://${org}.bonfirehub.com/opportunities/${encodeURIComponent(projectId)}`;
function parseOrgs(list2) {
  const orgs = [...new Set(list2.map((o) => clean(o).toLowerCase()))].filter(Boolean);
  for (const o of orgs) if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(o)) throw new BonfireError(`--bonfire-orgs: "${o.length > 30 ? o.slice(0, 27) + "..." : o}" is not a Bonfire portal name (the part before .bonfirehub.com, for example harriscountytx)`);
  return orgs;
}
function closeParts(s) {
  const m = clean(s).match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/);
  return m ? { date: m[1], time: m[2] || "" } : { date: "", time: "" };
}
function parseSection(json, org) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new BonfireError(`unexpected reply from the ${org} Bonfire portal (not an object)`);
  if (json.success !== 1 && json.success !== true) throw new BonfireError(`the ${org} Bonfire portal did not return its list (${clean(json.message) || "no reason given"})`);
  const projects = json.payload && json.payload.projects;
  if (projects === void 0 || projects === null) return { projects: [], departments: {} };
  const list2 = Array.isArray(projects) ? projects : typeof projects === "object" ? Object.values(projects) : null;
  if (!list2) throw new BonfireError(`unexpected reply from the ${org} Bonfire portal (no project list): the site layout may have changed`);
  const dep = json.payload.departments;
  return { projects: list2, departments: dep && typeof dep === "object" && !Array.isArray(dep) ? dep : {} };
}
function normalizeProject(p, org, departments = {}) {
  const projectId = clean(p.ProjectID);
  const close = closeParts(p.DateClose);
  const dept = departments[p.DepartmentID] && clean(departments[p.DepartmentID].DepartmentName);
  const name = ORG_NAMES[org] || org;
  return makeBid({
    source: "bonfire",
    key: `bonfire:${org}:${projectId}`,
    id: clean(p.ReferenceID),
    title: clean(p.ProjectName),
    agency: dept && dept.toLowerCase() !== "purchasing" ? `${name} (${dept})` : name,
    status: "Open",
    posted: "",
    due: close.date,
    due_time: close.time,
    url: oppUrl(org, projectId),
    portal_url: portalUrl(org)
  });
}
var keywordMatches = allWordsMatch;
async function searchBonfire({ http, keywords, orgs = DEFAULT_ORGS, sleep, backoffMs = BACKOFF_429_MS }) {
  const rows = [];
  const warnings = [];
  const perOrg = {};
  const failedOrgs = [];
  let consecutive429 = 0;
  for (let i = 0; i < orgs.length; i++) {
    const org = orgs[i];
    if (consecutive429 >= 2) {
      warnings.push(`WARNING: bonfire: Bonfire rate-limited twice in a row; skipped ${orgs.slice(i).join(", ")}. Run again in a few minutes.`);
      failedOrgs.push(...orgs.slice(i));
      break;
    }
    if (consecutive429 === 1 && sleep) await sleep(backoffMs);
    let section;
    try {
      section = parseSection(await http.getJson(dataUrl(org)), org);
      consecutive429 = 0;
    } catch (e) {
      failedOrgs.push(org);
      if (e instanceof HttpError && e.status === 429) {
        consecutive429++;
        warnings.push(`WARNING: bonfire: ${org} skipped, Bonfire answered 429 (too many requests). It will be checked again next run.`);
      } else {
        consecutive429 = 0;
        warnings.push(`WARNING: bonfire: ${org} skipped: ${e.message}`);
      }
      continue;
    }
    perOrg[org] = section.projects.length;
    for (const p of section.projects) {
      if (!p || !p.ProjectID) continue;
      const matched = keywords.filter((k) => keywordMatches(p.ProjectName, k));
      if (!matched.length) continue;
      rows.push({ ...normalizeProject(p, org, section.departments), matched, matched_in: Object.fromEntries(matched.map((k) => [k, "project name"])) });
    }
  }
  if (orgs.length && failedOrgs.length === orgs.length) throw new BonfireError(`no Bonfire portal answered (${warnings.length ? warnings[0].replace(/^WARNING: bonfire: /, "") : "all skipped"})`);
  return { rows, meta: { warnings, notes: [], per_keyword: {}, per_org: perOrg, skipped_orgs: failedOrgs } };
}
async function pingBonfire({ http, orgs = DEFAULT_ORGS }) {
  const org = orgs[0];
  if (!org) throw new BonfireError("no Bonfire portals configured");
  const s = parseSection(await http.getJson(dataUrl(org)), org);
  return `${org} answered with ${s.projects.length} open opportunit${s.projects.length === 1 ? "y" : "ies"} (checked 1 of ${orgs.length} portals)`;
}

// src/profile.js
import { readFile as readFile2 } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, resolve, sep } from "node:path";
var ProfileError = class extends Error {
};
var cache = /* @__PURE__ */ new Map();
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
function termMatch(text, term) {
  const c = compile(term);
  return !!c && c.test(clean(text).toLowerCase());
}
var list = (v, name) => {
  if (v === void 0) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ProfileError(`profile: "${name}" must be a list of text values`);
  return [...new Set(v.map(clean).filter(Boolean))];
};
var plainTerm = (t) => clean(t).split(" ").filter((w) => !w.startsWith("!")).join(" ");
var reachable = (term, search) => search.some((s) => allWordsMatch(plainTerm(term), s));
var unreachableTerms = (p) => [...p.core, ...p.adjacent].filter((t) => !reachable(t, p.search));
function normalizeProfile(json, label = "profile") {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new ProfileError(`${label}: must be a JSON object with core, adjacent, exclude and exclude_agency lists`);
  const p = {
    name: typeof json.name === "string" ? clean(json.name) : "",
    core: list(json.core, "core"),
    adjacent: list(json.adjacent, "adjacent"),
    exclude: list(json.exclude, "exclude"),
    exclude_agency: list(json.exclude_agency, "exclude_agency"),
    search: list(json.search, "search")
  };
  if (!p.core.length && !p.adjacent.length) throw new ProfileError(`${label}: needs at least one term in "core" or "adjacent"`);
  p.search = [.../* @__PURE__ */ new Set([...p.search, ...unreachableTerms(p).map(plainTerm)])];
  return p;
}
function bundledDir() {
  return new URL("../../profiles/", import.meta.url);
}
async function loadProfile(arg) {
  let path = resolve(arg);
  if (!existsSync(path) && !arg.includes(sep) && !arg.includes("/")) {
    const bundled = new URL(`${basename(arg, ".json")}.json`, bundledDir());
    if (existsSync(bundled)) path = fileURLToPath(bundled);
  }
  let text;
  try {
    text = await readFile2(path, "utf8");
  } catch (e) {
    throw new ProfileError(`cannot read the profile file ${arg} (${e.code || "failed"})`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ProfileError(`the profile file ${arg} is not valid JSON`);
  }
  return normalizeProfile(json, `profile ${arg}`);
}
function withKeywords(profile, keywords) {
  if (!keywords.length) return profile;
  return { ...profile, core: [.../* @__PURE__ */ new Set([...profile.core, ...keywords])], search: [.../* @__PURE__ */ new Set([...profile.search, ...keywords])] };
}
function classify(title, profile) {
  const coreHits = profile.core.filter((t) => termMatch(title, t));
  const adjHits = coreHits.length ? [] : profile.adjacent.filter((t) => termMatch(title, t));
  if (!coreHits.length && !adjHits.length) return { tier: null, hits: [], excluded: false };
  const hits = coreHits.length ? coreHits : adjHits;
  const ex = profile.exclude.find((t) => termMatch(title, t) && !hits.some((h) => allWordsMatch(plainTerm(h), plainTerm(t))));
  if (ex && !coreHits.length) return { tier: null, hits: [], excluded: true, excluded_by: ex };
  return { tier: coreHits.length ? "core" : "adjacent", hits: coreHits.length ? coreHits : adjHits, excluded: false };
}
var agencyExcluded = (agency, profile) => profile.exclude_agency.some((t) => has(agency, t));
function applyProfile(rows, profile) {
  const out = [];
  for (const r of rows) {
    if (agencyExcluded(r.agency, profile)) continue;
    const c = classify(r.title, profile);
    if (!c.tier) continue;
    out.push({ ...r, tier: c.tier, matched: c.hits, matched_in: Object.fromEntries(c.hits.map((h) => [h, "title"])) });
  }
  return out;
}

// src/sources.js
var SOURCE_NAMES = ["esbd", "sam", "bonfire", "beaconbid"];
async function gather({ https, sources = SOURCE_NAMES, keywords, since, stateCode = "TX", orgs = DEFAULT_ORGS, today, sleep, exclude = [], agencies = [], excludeAgencies = [], hideUnknown = false, profile = null, beaconbidFile = "", now = Date.now() }) {
  const jobs = {
    esbd: () => searchEsbd({ http: https.esbd, keywords, since }),
    sam: () => searchSam({ http: https.sam, keywords, since, stateCode, today }),
    bonfire: () => searchBonfire({ http: https.bonfire, keywords, orgs, sleep }),
    beaconbid: () => searchBeaconbid({ file: beaconbidFile, keywords, today, now })
  };
  const settled = await Promise.all(sources.map(async (name) => {
    try {
      return { name, ok: true, ...await jobs[name]() };
    } catch (e) {
      return { name, ok: false, error: e && e.message ? e.message : String(e) };
    }
  }));
  const warnings = [];
  const notes = [];
  const report = {};
  const portals = [];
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
  rows = profile ? applyProfile(rows, profile) : rows.map((r) => ({ ...r, tier: "core" }));
  if (exclude.length) rows = rows.filter((r) => !exclude.some((t) => has(r.title, t)));
  if (agencies.length) rows = rows.filter((r) => agencies.some((t) => has(r.agency, t) || has(r.agency_number, t)));
  if (excludeAgencies.length) rows = rows.filter((r) => !excludeAgencies.some((t) => has(r.agency, t) || has(r.agency_number, t)));
  if (hideUnknown) rows = rows.filter((r) => !r.location_note);
  for (const name of Object.keys(report)) if (report[name].ok) report[name].count = rows.filter((r) => r.source === name).length;
  rows.sort((a, b) => (a.tier === b.tier ? 0 : a.tier === "core" ? -1 : 1) || b.posted.localeCompare(a.posted) || (a.due || "9999").localeCompare(b.due || "9999") || a.key.localeCompare(b.key));
  return { rows, sources: report, warnings, notes, answered: Object.entries(report).filter(([, v]) => v.ok).map(([k]) => k), portals };
}

// src/output.js
var line = (s) => s + "\n";
var ADJACENT_HEADING = "Adjacent (partner/sub or confirm capability)";
function renderRow(r, i) {
  const due = r.due ? `due ${r.due}${r.due_time ? ` ${r.due_time}` : ""}` : "due date not listed";
  const contact = [r.contact && r.contact.name, r.contact && r.contact.email, r.contact && r.contact.phone].filter(Boolean).join(" | ");
  const place = r.place ? r.location_note ? `${r.place} (${r.location_note})` : r.place : r.location_note;
  return [
    `${i + 1}. [${r.source}]${r.tier === "adjacent" ? " [adjacent]" : ""} ${r.title}`,
    `   ${r.agency || "agency not listed"} | ${r.id || "no solicitation #"} | posted ${r.posted || "n/a"} | ${due}${r.status ? ` | ${r.status}` : ""}`,
    ...place ? [`   place: ${place}`] : [],
    ...contact ? [`   contact: ${contact}`] : [],
    `   ${r.url}`,
    ...r.matched && r.matched.length ? [`   matched: ${r.matched.map((k) => `${k} (${r.matched_in && r.matched_in[k] || "?"})`).join("; ")}`] : []
  ].join("\n") + "\n";
}
function renderRows(rows, grouped = false) {
  if (!grouped) return rows.map((r, i) => renderRow(r, i)).join("\n");
  const core = rows.filter((r) => r.tier !== "adjacent");
  const adj = rows.filter((r) => r.tier === "adjacent");
  let out = "";
  let n = 0;
  if (core.length) out += `== Core (${core.length}) ==

` + core.map((r) => renderRow(r, n++)).join("\n");
  if (adj.length) out += `${out ? "\n" : ""}== ${ADJACENT_HEADING} (${adj.length}) ==

` + adj.map((r) => renderRow(r, n++)).join("\n");
  return out;
}
function renderSources(sources) {
  const parts = Object.entries(sources).map(([name, s]) => s.ok ? `${name} ${s.count}` : `${name} FAILED`);
  return line(`Sources: ${parts.join(", ")}.`);
}
function renderClosing(rows) {
  if (!rows.length) return line("Closing in the next 7 days: none.");
  let out = line(`Closing in the next 7 days (${rows.length}):`);
  for (const r of rows) out += line(`  due ${r.due}${r.due_time ? ` ${r.due_time}` : ""} | [${r.source}] ${r.agency || "agency not listed"} | ${r.title} | ${r.url}`);
  return out;
}
function renderSearch({ rows, total, sources, warnings, notes, grouped = false }) {
  let out = line(`${total} open bid${total === 1 ? "" : "s"} match${total === 1 ? "es" : ""} your keywords${rows.length < total ? ` (showing ${rows.length})` : ""}.`);
  out += renderSources(sources);
  if (rows.length) out += "\n" + renderRows(rows, grouped);
  for (const m of warnings || []) out += line(`
${m}`);
  for (const m of notes || []) out += line(`NOTE: ${m}`);
  return out;
}
var unitLabel = (u) => u.startsWith("bonfire:") ? `Bonfire portal ${u.slice(8)}` : u;
function renderWatch(w) {
  const { baseline, firstFor = [], firstRows = [], fresh, totalMatching, statePath, teams, stateSaved = true, warnings = [], deferred = 0, sources = {}, closing = [], grouped = false } = w;
  let out = "";
  if (baseline) {
    out += line(`First check: no earlier results are saved, so all ${fresh.length} open bid${fresh.length === 1 ? "" : "s"} matching your keywords are reported as new. From the next run only new ones are listed.`);
  } else if (!fresh.length) {
    out += line(`0 new bids since the last check (${totalMatching} open and matching in total).`);
  } else {
    out += line(`${fresh.length} new bid${fresh.length === 1 ? "" : "s"} since the last check (${totalMatching} open and matching in total).`);
  }
  if (firstFor.length) out += line(`First check for ${firstFor.map(unitLabel).join(", ")}: this is the first time ${firstFor.length === 1 ? "it" : "they"} answered, so the ${firstRows.length} bid${firstRows.length === 1 ? "" : "s"} already open ${firstRows.length === 1 ? "is" : "are"} listed once below as the starting picture and not sent to Teams as new.`);
  out += renderSources(sources);
  for (const m of warnings) out += line(m);
  if (fresh.length) out += "\n" + renderRows(fresh, grouped);
  if (firstRows.length) out += `
== First check: already open at ${firstFor.map(unitLabel).join(", ")} (${firstRows.length}) ==

` + renderRows(firstRows, grouped);
  out += "\n" + renderClosing(closing);
  if (teams) out += line(`
Teams: ${teams}`);
  if (deferred) out += line(`${deferred} of these were not listed individually in Teams and are not marked as seen, so they will be reported again in the next check.`);
  out += line(stateSaved ? `
State saved to ${statePath}.` : "\nState NOT saved, so these bids will be reported again next run.");
  return out;
}

// src/teams.js
var ENV_VAR = "GOV_BIDS_TEAMS_WEBHOOK";
var TeamsError = class extends Error {
};
var mdEscape = (s) => String(s).replace(/([\\`*_{}\[\]()#+!|<>~])/g, "\\$1");
function dueText(r) {
  if (!r.due) return "due date not listed";
  return `due ${r.due}${r.due_time ? ` ${r.due_time}` : ""}`;
}
function contactText(r) {
  const c = r.contact || {};
  const s = [c.name, c.email, c.phone].filter(Boolean).join(" ");
  return s ? `contact ${mdEscape(clip(s, 120))}` : "";
}
var CARD_SIZE = 10;
var MAX_POSTED = 50;
var MAX_CARD_BYTES = 28e3;
var clip = (s, n) => String(s).length > n ? String(s).slice(0, n - 3) + "..." : String(s);
var card = (body) => ({
  type: "message",
  attachments: [{
    contentType: "application/vnd.microsoft.card.adaptive",
    contentUrl: null,
    content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", msteams: { width: "Full" }, body }
  }]
});
function selectForTeams(rows, today, max = MAX_POSTED) {
  const rank = (r) => r.due && r.due >= today ? 0 : 1;
  const ordered = [...rows].sort((a, b) => rank(a) - rank(b) || (a.due || "9999").localeCompare(b.due || "9999") || a.key.localeCompare(b.key));
  return { listed: ordered.slice(0, max), unlisted: ordered.slice(max) };
}
function buildPayloads({ rows, unlisted = 0, baseline = false, keywords = [], chunk = CARD_SIZE }) {
  const total = rows.length + unlisted;
  const heading = baseline ? `Government bids: ${total} open bid${total === 1 ? " matches" : "s match"} your keywords (first check)` : `Government bids: ${total} new bid${total === 1 ? " matches" : "s match"} your keywords`;
  const pages = Math.max(1, Math.ceil(rows.length / chunk));
  const payloads = [];
  for (let p = 0; p < pages; p++) {
    const part = rows.slice(p * chunk, (p + 1) * chunk);
    const body = [];
    if (p === 0) {
      body.push({ type: "TextBlock", text: heading, weight: "Bolder", size: "Medium", wrap: true });
      if (keywords.length) body.push({ type: "TextBlock", text: `Keywords: ${keywords.map(mdEscape).join(", ")}`, isSubtle: true, spacing: "None", wrap: true });
      if (unlisted) body.push({ type: "TextBlock", text: `Listing the ${rows.length} due soonest. ${unlisted} more are not listed here; they will be listed in the next checks.`, isSubtle: true, wrap: true });
      if (baseline) body.push({ type: "TextBlock", text: "This is the first check, so everything currently open is listed. From now on only new bids are sent.", isSubtle: true, wrap: true });
    } else {
      body.push({ type: "TextBlock", text: `Government bids, continued (${p * chunk + 1} to ${p * chunk + part.length} of ${rows.length})`, weight: "Bolder", wrap: true });
    }
    for (const r of part) {
      body.push({
        type: "TextBlock",
        separator: true,
        wrap: true,
        text: `**[${mdEscape(clip(r.title || r.id, 200))}](${r.url})**

${[r.source.toUpperCase(), mdEscape(clip(r.agency, 100)), r.id ? `ID ${mdEscape(clip(r.id, 60))}` : "", r.posted ? `posted ${r.posted}` : "", dueText(r), r.place ? mdEscape(clip(r.place, 80)) : "", r.location_note ? mdEscape(r.location_note) : "", contactText(r)].filter(Boolean).join(" | ")}`
      });
    }
    payloads.push(card(body));
  }
  if (unlisted) {
    payloads.push(card([
      { type: "TextBlock", text: `Government bids: ${unlisted} more new bid${unlisted === 1 ? " was" : "s were"} NOT listed individually`, weight: "Bolder", wrap: true },
      { type: "TextBlock", text: "Only the 50 due soonest are listed per check. The others stay unreported and are listed in the next checks, or ask Claude to search for them now.", wrap: true }
    ]));
  }
  for (const pl of payloads) {
    if (JSON.stringify(pl).length > MAX_CARD_BYTES) throw new TeamsError("internal error: a Teams card would exceed the size limit");
  }
  return payloads;
}
async function postToTeams({ url, payload, fetchImpl = globalThis.fetch, timeoutMs = 2e4 }) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new TeamsError("the Teams webhook value is not a valid URL");
  }
  if (u.protocol !== "https:") throw new TeamsError("the Teams webhook URL must start with https://");
  let res;
  try {
    res = await fetchImpl(u.toString(), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    throw new TeamsError(`could not reach Teams: ${e.name === "TimeoutError" ? "timed out" : "network error"}`);
  }
  if (res.status < 200 || res.status >= 300) {
    let hint = "";
    if (res.status === 400 || res.status === 404) hint = ": the webhook URL may be wrong, or the flow was deleted or turned off";
    if (res.status === 401 || res.status === 403) hint = ": Teams refused the URL; recreate the webhook";
    throw new TeamsError(`Teams answered HTTP ${res.status}${hint}`);
  }
  return { status: res.status };
}

// src/watch.js
import { mkdir, readFile as readFile3, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
var STATE_VERSION = 1;
var KEEP_DAYS = 120;
var StateError = class extends Error {
};
var plain = (e) => e && e.code ? `${e.code}` : "failed";
async function loadState(path) {
  let text;
  try {
    text = await readFile3(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw new StateError(`cannot read the state file ${path} (${plain(e)})`);
  }
  let s;
  try {
    s = JSON.parse(text);
  } catch {
    throw new StateError(`the state file ${path} is not valid JSON; move it aside and run again to start fresh`);
  }
  if (!s || typeof s !== "object" || s.version !== STATE_VERSION || typeof s.seen !== "object" || !s.seen) {
    throw new StateError(`the state file ${path} is not a gov-bids state file; move it aside and run again to start fresh`);
  }
  return s;
}
async function ensureWritable(path) {
  const probe = `${path}.${process.pid}.probe`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(probe, "");
    await unlink(probe);
  } catch (e) {
    throw new StateError(`cannot write the state file ${path} (${plain(e)}): check that the folder exists and is writable, or pass a different --state; nothing was posted`);
  }
}
async function saveState(path, state) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n");
    await rename(tmp, path);
  } catch (e) {
    throw new StateError(`could not save the state file ${path} (${plain(e)}): the next run will report these bids again`);
  }
}
var unitOf = (r) => r.source === "bonfire" ? `bonfire:${String(r.key).split(":")[1] || ""}` : r.source;
function diff({ prev, rows, today, mark, checked = [] }) {
  const baseline = !prev;
  const seen = prev ? prev.seen : {};
  const known = new Set(prev && Array.isArray(prev.sources) ? prev.sources : []);
  if (known.has("bonfire") && ![...known].some((k) => k.startsWith("bonfire:"))) {
    for (const c of checked) if (c.startsWith("bonfire:")) known.add(c);
  }
  const unknown = checked.filter((s) => !known.has(s));
  const firstFor = baseline ? [] : unknown.filter((s) => !(s.startsWith("bonfire:") && unknown.includes("bonfire")));
  const firstUnits = new Set(baseline ? [] : unknown);
  const isNew = rows.filter((r) => !seen[r.key]);
  const firstRows = isNew.filter((r) => firstUnits.has(unitOf(r)));
  const fresh = isNew.filter((r) => !firstUnits.has(unitOf(r)));
  const next = {};
  const current = new Set(rows.map((r) => r.key));
  const cutoff = new Date(Date.parse(today) - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
  for (const [k, v] of Object.entries(seen)) {
    if (current.has(k)) {
      next[k] = v;
      continue;
    }
    if (v.due ? v.due >= cutoff : (v.first_seen || "") >= cutoff) next[k] = v;
  }
  for (const r of [...mark || fresh, ...firstRows]) next[r.key] = { source: r.source, id: r.id, title: r.title.slice(0, 120), due: r.due, first_seen: today };
  return {
    baseline,
    firstFor,
    fresh,
    firstRows,
    state: { version: STATE_VERSION, updated: today, sources: [.../* @__PURE__ */ new Set([...known, ...checked])].sort(), seen: next }
  };
}
function closingSoon(rows, today, days = 7) {
  const end = new Date(Date.parse(today) + days * 864e5).toISOString().slice(0, 10);
  return rows.filter((r) => r.due && r.due >= today && r.due <= end).sort((a, b) => a.due.localeCompare(b.due) || a.key.localeCompare(b.key));
}

// src/cli.js
var HELP = `gov-bids ${VERSION}: check public government bid boards for new bids. Read-only, no login.

Sources (all public): esbd = Texas state agencies and many local agencies (Texas ESBD); sam = federal (SAM.gov);
bonfire = cities, counties and transit agencies on Bonfire portals;
beaconbid = City of Houston and other agencies on BeaconBid (needs --beaconbid-file, saved from a real browser; see the skill).

Usage:
  gov-bids search  --profile FILE | --keywords "diesel,fleet maintenance" [--sources esbd,sam,bonfire,beaconbid] [--state-code TX] [--since YYYY-MM-DD] [--beaconbid-file FILE] [--limit N] [--json]
  gov-bids watch   --profile FILE | --keywords "diesel,fleet maintenance" [--state FILE] [--beaconbid-file FILE] [--json] [--teams-webhook URL] [--always]
  gov-bids notify-teams --keywords "..." --webhook URL [--state FILE] [--always] [--dry-run]
  gov-bids notify-teams --webhook URL --test
  gov-bids doctor [--sources ...]

Options:
  --keywords LIST       comma-separated; a bid matches if it matches ANY keyword (each is searched separately); all are "core"
  --profile FILE        a fit profile (JSON: core, adjacent, exclude, exclude_agency lists; or the name of a bundled one such
                        as heavy-truck-repair). Every bid gets a tier: core or adjacent (partner/sub or confirm capability);
                        bids that hit only exclude terms are dropped. With --keywords, those words are added as core.
  --exclude LIST        drop bids whose title contains any of these words
  --sources LIST        ${SOURCE_NAMES.join(" | ")} (default: esbd, sam, bonfire, plus beaconbid when --beaconbid-file is given)
  --state-code XX       federal bids: keep only this place-of-performance state (default TX); a federal bid that states
                        no place of performance is kept and flagged "location not stated"
  --hide-unknown-location   drop the federal bids flagged "location not stated" / "state not stated"
  --bonfire-orgs LIST   Bonfire portal names (default: ${DEFAULT_ORGS.join(",")})
  --beaconbid-file FILE the JSON that browser/beaconbid.js returned on a BeaconBid page (BeaconBid blocks the CLI itself); its bids
                        are matched, tiered and watched like the other sources. Ignored if --sources leaves out beaconbid
  --tz ZONE             time zone that decides what "today" is for past-due, closing-soon and ordering (default ${DEFAULT_TZ})
  --since YYYY-MM-DD    only bids posted on or after this date (Bonfire lists no posting date, so it is not narrowed)
  --limit N             search only: show at most N rows (default 50; 0 = all)
  --agency LIST         keep only agencies whose name contains any of these
  --exclude-agency LIST drop agencies whose name contains any of these
  --state FILE          watch: where seen bids are remembered (default ~/.gov-bids/state.json)
  --teams-webhook URL   watch: also post new bids to a Microsoft Teams webhook
  --webhook URL         notify-teams: the Teams webhook URL
                        Prefer the environment variable ${ENV_VAR}: a flag value shows up in shell history and process lists.
  --always              post to Teams even when there is nothing new
  --dry-run             watch/notify-teams: print the Teams message, post nothing, save no state
  --json                machine-readable output
`;
var VALUE_FLAGS = /* @__PURE__ */ new Set(["keywords", "profile", "exclude", "sources", "state-code", "since", "tz", "limit", "agency", "exclude-agency", "bonfire-orgs", "beaconbid-file", "state", "teams-webhook", "webhook"]);
var BOOL_FLAGS = /* @__PURE__ */ new Set(["json", "always", "dry-run", "test", "help", "version", "hide-unknown-location"]);
var UsageError = class extends Error {
};
function pickToday(flags, nowMs) {
  const tz = flags.tz === void 0 ? DEFAULT_TZ : String(flags.tz);
  try {
    return localDay(nowMs, tz);
  } catch {
    throw new UsageError(`--tz: "${safe(tz)}" is not a time zone name (for example America/Chicago)`);
  }
}
function safe(v) {
  const t = String(v);
  return /[a-z][a-z0-9+.-]*:|\/\/|[?=&@%]/i.test(t) || t.length > 30 ? "[hidden]" : t;
}
function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") {
      flags.help = true;
      continue;
    }
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
    if (BOOL_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown option --${safe(name)} (see --help)`);
    let v = eq === -1 ? argv[++i] : a.slice(eq + 1);
    if (v === void 0 || eq === -1 && v.startsWith("--")) throw new UsageError(`--${name} needs a value`);
    flags[name] = v;
  }
  return { flags, positional };
}
async function needSearch(flags) {
  const keywords = [...new Set(splitList(flags.keywords))];
  if (flags.profile === void 0) {
    if (!keywords.length) throw new UsageError('--keywords or --profile is required, for example --keywords "diesel,fleet maintenance,generator"');
    return { keywords, profile: null };
  }
  const profile = withKeywords(await loadProfile(flags.profile), keywords);
  return { keywords: profile.search, profile };
}
var tierCounts = (rows) => ({ core: rows.filter((r) => r.tier !== "adjacent").length, adjacent: rows.filter((r) => r.tier === "adjacent").length });
function validateSince(since) {
  if (since !== void 0 && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new UsageError("--since must look like YYYY-MM-DD");
}
function pickSources(flags) {
  if (flags.sources === void 0) return SOURCE_NAMES.filter((s) => s !== "beaconbid" || flags["beaconbid-file"] !== void 0);
  const list2 = [...new Set(splitList(flags.sources).map((s) => s.toLowerCase()))];
  if (!list2.length) throw new UsageError(`--sources needs at least one of ${SOURCE_NAMES.join(", ")}`);
  for (const s of list2) if (!SOURCE_NAMES.includes(s)) throw new UsageError(`unknown source "${safe(s)}"; use ${SOURCE_NAMES.join(", ")}`);
  return SOURCE_NAMES.filter((s) => list2.includes(s));
}
function pickStateCode(flags) {
  const code = String(flags["state-code"] ?? "TX").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw new UsageError("--state-code must be a two-letter state code such as TX");
  return code;
}
function pickOrgs(flags) {
  if (flags["bonfire-orgs"] === void 0) return [...DEFAULT_ORGS];
  try {
    const orgs = parseOrgs(splitList(flags["bonfire-orgs"]));
    if (!orgs.length) throw new UsageError("--bonfire-orgs needs at least one Bonfire portal name");
    return orgs;
  } catch (e) {
    if (e instanceof BonfireError) throw new UsageError(e.message);
    throw e;
  }
}
async function main(argv, io = {}) {
  const stdout = io.stdout || ((s) => process.stdout.write(s));
  const stderr = io.stderr || ((s) => process.stderr.write(s));
  const env = io.env || process.env;
  const now = io.now || (() => Date.now());
  const sleep = io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const mk = (label, minIntervalMs, extra = {}) => createHttp({
    fetchImpl: io.fetchImpl,
    sleep: io.sleep,
    now,
    label,
    minIntervalMs: io.minIntervalMs !== void 0 ? io.minIntervalMs : minIntervalMs,
    ...io.backoffMs !== void 0 ? { backoffMs: io.backoffMs } : {},
    ...extra
  });
  const https = io.https || {
    esbd: mk("the Texas bid board", 750),
    sam: mk("SAM.gov", 1e3, { timeoutMs: 3e4, accept: "*/*" }),
    bonfire: mk("Bonfire", MIN_INTERVAL_MS, { timeoutMs: 3e4, maxRetries: 0 })
  };
  try {
    const { flags, positional } = parseArgs(argv);
    if (flags.version) {
      stdout(VERSION + "\n");
      return 0;
    }
    const cmd = positional[0];
    if (flags.help || !cmd || cmd === "help") {
      stdout(HELP);
      return cmd || flags.help ? 0 : 2;
    }
    if (positional.length > 1) throw new UsageError("unexpected extra argument (a value without its --option, or keywords that need quotes); see --help");
    if (cmd === "doctor") {
      const sources = pickSources(flags);
      const orgs = pickOrgs(flags);
      const pings = { esbd: () => pingEsbd({ http: https.esbd }), sam: () => pingSam({ http: https.sam }), bonfire: () => pingBonfire({ http: https.bonfire, orgs }), beaconbid: () => pingBeaconbid({ file: flags["beaconbid-file"] }) };
      const results = await Promise.all(sources.map(async (s) => {
        try {
          return { s, ok: true, text: await pings[s]() };
        } catch (e) {
          return { s, ok: false, text: e && e.message ? e.message : String(e) };
        }
      }));
      let out = `gov-bids ${VERSION} (node ${process.versions.node})
`;
      for (const r of results) out += `${r.ok ? "ok    " : "FAILED"} ${r.s}: ${r.text}
`;
      const okCount = results.filter((r) => r.ok).length;
      out += okCount === results.length ? "All sources answered.\n" : okCount ? `${okCount} of ${results.length} sources answered; a run still works with the ones that do.
` : "No source answered.\n";
      stdout(out);
      return okCount ? 0 : 1;
    }
    if (cmd === "search") {
      const { keywords, profile } = await needSearch(flags);
      validateSince(flags.since);
      const limit = flags.limit === void 0 ? 50 : Number(flags.limit);
      if (!Number.isInteger(limit) || limit < 0) throw new UsageError("--limit must be a whole number (0 = no limit)");
      const sources = pickSources(flags);
      const g = await gather({ https, sources, keywords, since: flags.since, stateCode: pickStateCode(flags), orgs: pickOrgs(flags), today: pickToday(flags, now()), sleep, exclude: splitList(flags.exclude), agencies: splitList(flags.agency), excludeAgencies: splitList(flags["exclude-agency"]), hideUnknown: !!flags["hide-unknown-location"], profile, beaconbidFile: flags["beaconbid-file"], now: now() });
      const total = g.rows.length;
      const rows = limit && total > limit ? g.rows.slice(0, limit) : g.rows;
      if (!g.answered.length) {
        stderr(`gov-bids: no source answered:
${g.warnings.join("\n")}
`);
        return 1;
      }
      if (flags.json) stdout(JSON.stringify({ count: rows.length, total, by_tier: tierCounts(g.rows), profile: profile ? profile.name || flags.profile : null, keywords, sources_answered: g.answered, sources: g.sources, warnings: g.warnings, notes: g.notes, rows }, null, 2) + "\n");
      else stdout(renderSearch({ rows, total, sources: g.sources, warnings: g.warnings, notes: g.notes, grouped: !!profile }));
      return 0;
    }
    if (cmd === "watch" || cmd === "notify-teams") {
      const isNotify = cmd === "notify-teams";
      const webhook = (isNotify ? flags.webhook || flags["teams-webhook"] : flags["teams-webhook"] || flags.webhook) || env[ENV_VAR] || "";
      if (isNotify && !webhook) throw new UsageError(`notify-teams needs a Teams webhook URL: pass --webhook URL or set ${ENV_VAR}`);
      if (flags.limit !== void 0) throw new UsageError("--limit is not used by watch (it must see every bid to know which are new)");
      if (isNotify && flags.test) {
        const payload = { type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", wrap: true, text: "Government bids: test message. If you can read this, the daily bid alert can post here." }] } }] };
        if (flags["dry-run"]) {
          stdout(JSON.stringify(payload, null, 2) + "\n");
          return 0;
        }
        await postToTeams({ url: webhook, payload, fetchImpl: io.teamsFetchImpl || io.fetchImpl });
        stdout("Teams accepted the test message.\n");
        return 0;
      }
      const { keywords, profile } = await needSearch(flags);
      validateSince(flags.since);
      const sources = pickSources(flags);
      const statePath = resolve2(flags.state || join(homedir(), ".gov-bids", "state.json"));
      const dry = !!flags["dry-run"];
      const prev = await loadState(statePath);
      if (!dry) await ensureWritable(statePath);
      const g = await gather({ https, sources, keywords, since: flags.since, stateCode: pickStateCode(flags), orgs: pickOrgs(flags), today: pickToday(flags, now()), sleep, exclude: splitList(flags.exclude), agencies: splitList(flags.agency), excludeAgencies: splitList(flags["exclude-agency"]), hideUnknown: !!flags["hide-unknown-location"], profile, beaconbidFile: flags["beaconbid-file"], now: now() });
      if (!g.answered.length) {
        stderr(`gov-bids: no source answered, so nothing was checked and no state was saved:
${g.warnings.join("\n")}
`);
        return 1;
      }
      const { warnings, notes } = g;
      const today = pickToday(flags, now());
      const checked = [...g.answered, ...g.portals.map((o) => `bonfire:${o}`)];
      const first = diff({ prev, rows: g.rows, today, checked });
      const { baseline, firstFor, fresh, firstRows } = first;
      const closing = closingSoon(g.rows, today, 7);
      const wantPost = !!webhook && (fresh.length > 0 || !!flags.always);
      const sel = wantPost ? selectForTeams(fresh, today) : { listed: fresh, unlisted: [] };
      const payloads = wantPost ? buildPayloads({ rows: sel.listed, unlisted: sel.unlisted.length, baseline, keywords: profile ? [profile.name || "your profile"] : keywords }) : [];
      const { state } = diff({ prev, rows: g.rows, today, mark: sel.listed, checked });
      if (dry) {
        if (payloads.length) stdout(JSON.stringify(payloads, null, 2) + "\n");
        else stdout("dry run: nothing would be posted to Teams.\n");
        for (const m of warnings) stdout(m + "\n");
        stdout(`dry run: ${fresh.length} new${baseline ? " (first check)" : ""}${firstRows.length ? `, ${firstRows.length} more from a first check of ${firstFor.join(", ")} (not posted to Teams)` : ""}${payloads.length ? `, ${payloads.length} Teams card${payloads.length === 1 ? "" : "s"}` : ""}; nothing posted, no state saved.
`);
        return 0;
      }
      let teams = "";
      let teamsError = null;
      if (wantPost) {
        let sent = 0;
        try {
          for (const pl of payloads) {
            if (sent) await sleep(1e3);
            await postToTeams({ url: webhook, payload: pl, fetchImpl: io.teamsFetchImpl || io.fetchImpl });
            sent++;
          }
          teams = `posted ${sel.listed.length} bid${sel.listed.length === 1 ? "" : "s"} in ${payloads.length} message${payloads.length === 1 ? "" : "s"}${sel.unlisted.length ? `, plus a note that ${sel.unlisted.length} more were not listed` : ""}.`;
        } catch (e) {
          teamsError = e;
          teams = `FAILED after ${sent} of ${payloads.length} message${payloads.length === 1 ? "" : "s"} (see error)`;
        }
      } else if (webhook) teams = "nothing new, nothing posted.";
      const base = { baseline, firstFor, fresh, firstRows, totalMatching: g.rows.length, statePath, teams, warnings, notes, deferred: sel.unlisted.length, sources: g.sources, closing, grouped: !!profile };
      const jsonCore = { by_tier: tierCounts(g.rows), baseline, new_count: fresh.length, first_check_for: firstFor, first_check_count: firstRows.length, total_matching: g.rows.length, sources_answered: g.answered, sources: g.sources, warnings, notes, new: fresh, first_check: firstRows, closing_in_7_days: closing };
      if (teamsError) {
        if (flags.json) stdout(JSON.stringify({ ...jsonCore, teams: "failed", state_saved: false }, null, 2) + "\n");
        else stdout(renderWatch({ ...base, stateSaved: false }));
        throw teamsError;
      }
      await saveState(statePath, state);
      if (flags.json) stdout(JSON.stringify({ ...jsonCore, ...webhook ? { teams: wantPost ? "posted" : "skipped", teams_not_listed: sel.unlisted.length } : {}, state: statePath }, null, 2) + "\n");
      else stdout(renderWatch(base));
      return 0;
    }
    throw new UsageError(`unknown command ${safe(cmd)} (see --help)`);
  } catch (e) {
    if (e instanceof ProfileError) {
      stderr(`gov-bids: ${e.message}
`);
      return 2;
    }
    if (e instanceof UsageError) {
      stderr(`gov-bids: ${e.message}
`);
      return 2;
    }
    if (e instanceof EsbdError || e instanceof SamError || e instanceof BonfireError || e instanceof BeaconbidError || e instanceof HttpError || e instanceof StateError || e instanceof TeamsError) {
      stderr(`gov-bids: ${e.message}
`);
      return 1;
    }
    stderr(`gov-bids: unexpected error: ${e && e.stack ? e.stack : e}
`);
    return 1;
  }
}

// bin/gov-bids.js
process.exitCode = await main(process.argv.slice(2));
