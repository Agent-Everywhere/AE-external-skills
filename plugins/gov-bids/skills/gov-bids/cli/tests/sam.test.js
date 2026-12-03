import test from "node:test";
import assert from "node:assert/strict";
import { SamError, applyDetail, matchField, normalizeHit, parseDeadline, parseSearchResponse, queryFor, searchSam, searchUrl, viewUrl } from "../src/sam.js";
import { createHttp } from "../src/http.js";
import { fakeClock, fixture, govFetch, res } from "./helpers.js";

// Real notices trimmed from live SAM.gov replies. Bastrop is a true positive for "generator" (TX). The five "junk" ones
// were returned by SAM.gov's loose text search for "truck repair" / "fleet maintenance" but are about something else.
const search = fixture("sam-search-mixed.json");
const hit = (word) => search._embedded.results.find((h) => h.title.includes(word));
const JUNK = ["WatchPat Direct Program Service", "Harpoon SLEP Seeker Sustainment", "LANTIRN", "Jadwin HVAC", "Signage Replacement"];
const details = { bc22c7b8: fixture("sam-detail-bc22c7b8.json"), "632d9ba5": fixture("sam-detail-632d9ba5.json") };
const mkHttp = (f) => { const c = fakeClock(); return createHttp({ fetchImpl: f, sleep: c.sleep, now: c.now, minIntervalMs: 1000, label: "SAM.gov" }); };
const keys = (...ks) => Object.fromEntries(ks.map((k) => [k, search]));
const world = (extra = {}) => govFetch({ sam: keys("generator", "cylinder head", "fuel", "ring piston", "diesel", "truck repair", "fleet maintenance"), samDetail: details, ...extra });
const run = (f, keywords, o = {}) => searchSam({ http: mkHttp(f), keywords, stateCode: "TX", today: "2026-12-02", ...o });

test("the search URL is the documented public one; a multi-word keyword is sent as a quoted phrase", () => {
  const u = new URL(searchUrl("fleet maintenance"));
  assert.equal(u.origin + u.pathname, "https://sam.gov/api/prod/sgs/v1/search/");
  assert.equal(u.searchParams.get("index"), "opp");
  assert.equal(u.searchParams.get("q"), '"fleet maintenance"');
  assert.equal(u.searchParams.get("is_active"), "true");
  assert.equal(u.searchParams.get("sort"), "-modifiedDate");
  assert.equal(u.searchParams.get("size"), "100");
  assert.equal(queryFor("diesel"), "diesel");
  assert.equal(new URL(searchUrl("diesel")).searchParams.get("q"), "diesel");
});

test("a response deadline keeps the local date and time, with the offset", () => {
  assert.deepEqual(parseDeadline("2026-12-09T11:00:00+09:00", "2026-12-09T02:00:00+00:00"), { date: "2026-12-09", time: "11:00 (UTC+09:00)" });
  assert.deepEqual(parseDeadline("", "2026-12-09T02:00:00+00:00"), { date: "2026-12-09", time: "02:00 UTC" });
  assert.deepEqual(parseDeadline(null, null), { date: "", time: "" });
});

test("a search hit becomes a bid with agency, solicitation number, dates, place and the buyer contact", () => {
  const b = normalizeHit(hit("Bastrop"));
  assert.equal(b.source, "sam");
  assert.equal(b.id, "15BBNF27Q50100001");
  assert.equal(b.key, "sam:bc22c7b8a0a2423abde4a07f26b3437a");
  assert.equal(b.status, "Combined Synopsis/Solicitation");
  assert.equal(b.url, "https://sam.gov/opp/bc22c7b8a0a2423abde4a07f26b3437a/view");
  assert.equal(b.due, "2026-12-10");
  assert.equal(b.place, "TX 78602");
  assert.deepEqual(b.contact, { name: "Buyer Name 1", email: "buyer1@example.gov", phone: "" });
  assert.match(b.agency, /\//, "agency is department / office");
});

test("the detail reply adds the readable place of performance and the primary contact", () => {
  const b = applyDetail(normalizeHit(hit("Bastrop")), details.bc22c7b8);
  assert.equal(b.place, "Bastrop, TX 78602");
  assert.equal(b.contact.name, "Buyer Name 1");
  assert.equal(b.due_time, "11:00 (UTC-08:00)");
  assert.equal(viewUrl("a b"), "https://sam.gov/opp/a%20b/view");
});

test("matchField: every word in the title (any order, whole words, plurals ok), or the phrase in the description", () => {
  const h = (title, description = "") => ({ title, descriptions: [{ content: `<p>${description}</p>` }] });
  assert.equal(matchField(h("Install Generator- FCI Bastrop"), "generator"), "title");
  assert.equal(matchField(h("Backup generators for the depot"), "generator"), "title");
  assert.equal(matchField(h("Maintenance of Fleet Vehicles"), "fleet maintenance"), "title");
  assert.equal(matchField(h("Regenerator valve"), "generator"), "", "a word inside another word is not a match");
  assert.equal(matchField(h("Repair services", "We need a truck repair shop near the depot."), "truck repair"), 'description: "We need a truck repair shop near the depot."');
  assert.equal(matchField(h("Repair services", "The truck is old. Please quote repair of the roof."), "truck repair"), "", "words scattered in the description are not a phrase");
  assert.equal(matchField(h("x", "Diesel&nbsp;engine overhaul"), "diesel engine"), 'description: "Diesel engine overhaul"');
});

test("real junk that SAM.gov's loose search returns for 'truck repair' and 'fleet maintenance' is dropped; the true positive is kept", async () => {
  for (const word of JUNK) assert.ok(hit(word), `fixture has the junk notice ${word}`);
  const f = world();
  const r = await run(f, ["truck repair", "fleet maintenance", "generator"]);
  const titles = r.rows.map((b) => b.title);
  for (const word of JUNK) assert.ok(!titles.some((t) => t.includes(word)), `${word} must be dropped`);
  assert.deepEqual(titles, ["Install Generator- FCI Bastrop"]);
  assert.deepEqual(r.rows[0].matched, ["generator"]);
  assert.equal(r.rows[0].matched_in.generator, "title");
  assert.ok(f.calls.some((c) => new URL(c.url).searchParams.get("q") === '"truck repair"'), "the phrase was sent quoted");
  assert.ok(r.meta.notes.some((n) => /loosely matching federal notices left out/.test(n)));
  assert.equal(f.hits.detail, 1, "no detail request is spent on a dropped notice");
});

test("search keeps the wanted state (with detail) and unknown-location notices, drops other states, awards and past-due notices", async () => {
  const f = world();
  const r = await run(f, ["generator", "cylinder head", "fuel", "ring piston", "diesel"]);
  assert.deepEqual(r.rows.map((b) => b.title), ["Install Generator- FCI Bastrop", "CYLINDER HEAD,DIESE"]);
  const [tx, unknown] = r.rows;
  assert.equal(tx.place, "Bastrop, TX 78602");
  assert.equal(tx.location_note, "");
  assert.equal(unknown.location_note, "location not stated");
  assert.equal(unknown.place, "");
  assert.equal(f.hits.sam, 5);
  assert.equal(f.hits.detail, 1);
  assert.ok(f.calls.every((c) => c.init.method === "GET" && /^https:\/\/sam\.gov\//.test(c.url)));
  assert.ok(r.meta.notes.some((n) => /208 active federal notices match; only the \d+ most recently updated were checked/.test(n)));
  assert.ok(!("pop_states" in tx) && !("canceled" in tx));
});

test("a different --state-code keeps that state's notices", async () => {
  const r = await run(world(), ["ring piston", "cylinder head"], { stateCode: "MD" });
  assert.deepEqual(r.rows.map((b) => b.title), ["RING PISTON", "CYLINDER HEAD,DIESE"]);
});

test("a failed detail request is a warning, and the bid is kept with the search data", async () => {
  const f = world({ samDetail: { bc22c7b8: () => res("boom", { status: 404 }) } });
  const r = await run(f, ["generator", "cylinder head"]);
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0].place, "TX 78602");
  assert.match(r.meta.warnings[0], /could not read the detail of 1 notice/);
});

test("--since drops notices first posted before the date", async () => {
  const r = await run(world(), ["generator"], { since: "2099-01-01" });
  assert.deepEqual(r.rows, []);
});

test("a place with no state: abroad is dropped, a bare zip code is kept and flagged 'state not stated'", async () => {
  const base = hit("CYLINDER HEAD");
  const mk = (id, title, pop) => ({ ...base, _id: id, title, placeOfPerformance: pop });
  const body = { _embedded: { results: [
    mk("a1", "Abroad diesel", [{ country: "THA", city: "Bangkok" }]),
    mk("a2", "Zip only diesel", [{ country: "USA", zip: "08753" }]),
    mk("a3", "No place diesel", undefined),
  ] }, page: { size: 100, totalElements: 3 } };
  const r = await run(govFetch({ sam: { diesel: body } }), ["diesel"]);
  assert.deepEqual(r.rows.map((b) => [b.title, b.location_note]), [["Zip only diesel", "state not stated"], ["No place diesel", "location not stated"]]);
  assert.equal(r.rows[0].place, "08753");
});

test("a reply without a result list is a clear error, not an empty result", async () => {
  assert.throws(() => parseSearchResponse({ nope: 1 }), SamError);
  assert.throws(() => parseSearchResponse([]), SamError);
  await assert.rejects(run(govFetch({ sam: { diesel: { error: "x" } } }), ["diesel"]), /no result list/);
});

test("a deadline moved into the past by the detail reply drops the notice", async () => {
  const moved = JSON.parse(JSON.stringify(details.bc22c7b8));
  moved.data2.solicitation.deadlines.response = "2026-12-01T11:00:00-08:00";
  const f = world({ samDetail: { bc22c7b8: moved, "632d9ba5": details["632d9ba5"] } });
  const kept = await run(f, ["generator"]);
  assert.ok(!kept.rows.some((r) => /Bastrop/.test(r.title)), "listed with a due date in the past");
  const ok = await run(world(), ["generator"]);
  assert.ok(ok.rows.some((r) => /Bastrop/.test(r.title)), "still listed with the original deadline");
});

test("a keyword with no matches (SAM.gov sends no result list at all) is an empty result, not a failed source", async () => {
  const none = { _links: { self: { href: "x" } }, page: { size: 0, totalElements: 0, totalPages: 0, number: 0 } };
  assert.deepEqual(parseSearchResponse(none), { hits: [], total: 0 });
  assert.throws(() => parseSearchResponse({ page: { totalElements: 5 } }), SamError, "a missing list with matches is still a layout change");
  const r = await run(world({ sam: { generator: search, aftertreatment: none } }), ["aftertreatment", "generator"]);
  assert.ok(r.rows.some((x) => /Bastrop/.test(x.title)), "the keywords after the empty one still run");
});
