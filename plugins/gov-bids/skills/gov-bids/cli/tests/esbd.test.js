import test from "node:test";
import assert from "node:assert/strict";
import { EsbdError, SERVICE_URL, isoToUsDate, normalizeLine, parseListResponse, searchEsbd, usDateToIso } from "../src/esbd.js";
import { createHttp } from "../src/http.js";
import { fakeClock, fixture, govFetch, res } from "./helpers.js";

const mkHttp = (f) => { const c = fakeClock(); return createHttp({ fetchImpl: f, sleep: c.sleep, now: c.now, label: "the Texas bid board" }); };

test("dates convert both ways and bad input is refused", () => {
  assert.equal(usDateToIso("11/7/2026"), "2026-11-07");
  assert.equal(usDateToIso(""), "");
  assert.equal(isoToUsDate("2026-11-07"), "11/07/2026");
  assert.throws(() => isoToUsDate("11/07/2026"), EsbdError);
});

test("a list line becomes a bid in the shared shape", () => {
  const b = parseListResponse(fixture("open-janitorial.json")).rows[0];
  assert.equal(b.source, "esbd");
  assert.equal(b.key, "esbd:575788");
  assert.equal(b.id, "FAC-01744-RFP");
  assert.equal(b.agency, "UT MD Anderson Cancer Center");
  assert.equal(b.posted, "2026-11-12");
  assert.equal(b.due, "2026-12-15");
  assert.equal(b.due_time, "1:00 PM");
  assert.equal(b.url, "https://www.txsmartbuy.gov/esbd/FAC-01744-RFP");
  assert.equal(b.place, "");
  assert.deepEqual(b.contact, { name: "", email: "", phone: "" });
  assert.equal(normalizeLine({ solicitationId: "a(b)'c" }).url, "https://www.txsmartbuy.gov/esbd/a%28b%29%27c");
});

test("search runs one request per keyword, merges and de-duplicates, and lists the matching keywords", async () => {
  const same = fixture("open-janitorial.json");
  const f = govFetch({ esbd: { janitorial: same, custodial: same, tank: fixture("open-tank.json") } });
  const r = await searchEsbd({ http: mkHttp(f), keywords: ["janitorial", "custodial", "tank"] });
  assert.equal(r.rows.length, 5);
  assert.deepEqual(r.rows.find((x) => x.id === "FAC-01744-RFP").matched, ["janitorial", "custodial"]);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((c) => c.url === SERVICE_URL && c.body.status === "1"));
  assert.deepEqual(r.meta.per_keyword, { janitorial: 3, custodial: 3, tank: 2 });
});

test("--since is sent as the posting-date window", async () => {
  const f = govFetch({ esbd: { janitorial: fixture("open-janitorial.json") } });
  await searchEsbd({ http: mkHttp(f), keywords: ["janitorial"], since: "2026-11-01" });
  assert.equal(f.calls[0].body.startDate, "11/01/2026");
});

test("a short result list is reported as a warning (the check may be incomplete)", async () => {
  const j = fixture("open-janitorial.json");
  const short = { ...j, totalRecordsFound: 30 };
  const f = govFetch({ esbd: { janitorial: (u, n) => res(n === 1 ? short : { lines: [], page: 2, recordsPerPage: 24, totalRecordsFound: 30 }) } });
  const r = await searchEsbd({ http: mkHttp(f), keywords: ["janitorial"] });
  assert.match(r.meta.warnings[0], /esbd: the bid board stopped returning rows before its reported total for: janitorial: got 3 of 30/);
});

test("a refusal or an unexpected reply is a clear error", () => {
  assert.throws(() => parseListResponse({ errorCode: "ERR_METHOD_NOT_ALLOWED" }), /refused the request: ERR_METHOD_NOT_ALLOWED/);
  assert.throws(() => parseListResponse({ nope: 1 }), /no result list/);
});
