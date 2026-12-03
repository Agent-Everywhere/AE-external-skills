import test from "node:test";
import assert from "node:assert/strict";
import { CARD_SIZE, MAX_CARD_BYTES, MAX_POSTED, TeamsError, buildPayloads, postToTeams, selectForTeams } from "../src/teams.js";
import { parseListResponse } from "../src/esbd.js";
import { fixture, mockFetch, res } from "./helpers.js";

const buildPayload = (o) => buildPayloads(o)[0];
const allText = (pls) => pls.flatMap((p) => p.attachments[0].content.body.map((b) => b.text)).join("\n");
const rows = parseListResponse(fixture("open-page1.json")).rows;
const URL_SECRET = "https://prod-00.westus.logic.azure.com/workflows/SECRETSECRET/triggers/manual/paths/invoke?sig=TOPSECRET";

test("payload is a Teams message carrying one Adaptive Card, with source, agency, dates and the link", () => {
  const p = buildPayload({ rows: rows.slice(0, 2), keywords: ["HVAC", "fuel"] });
  assert.equal(p.type, "message");
  const a = p.attachments[0];
  assert.equal(a.contentType, "application/vnd.microsoft.card.adaptive");
  assert.equal(a.content.version, "1.4");
  const text = a.content.body.map((b) => b.text).join("\n");
  assert.match(text, /Government bids: 2 new bids match your keywords/);
  assert.match(text, /Keywords: HVAC, fuel/);
  assert.ok(text.includes("(https://www.txsmartbuy.gov/esbd/802-27-86722)"));
  assert.match(text, /ESBD \|/);
  assert.match(text, /due 2026-12-07 2:00 PM/);
});

test("a federal bid's place and contact are on its line, and a bid without them has no empty fields", () => {
  const fed = { source: "sam", key: "sam:1", id: "FA1", title: "Generator", agency: "DEPT", posted: "2026-12-01", due: "2026-12-10", due_time: "", url: "https://sam.gov/opp/1/view", place: "Bastrop, TX 78602", location_note: "", contact: { name: "Pat Buyer", email: "pat@example.gov", phone: "" } };
  const text = buildPayload({ rows: [fed] }).attachments[0].content.body.map((b) => b.text).join("\n");
  assert.match(text, /SAM \| DEPT \| ID FA1 \| posted 2026-12-01 \| due 2026-12-10 \| Bastrop, TX 78602 \| contact Pat Buyer pat@example.gov/);
  const bare = buildPayload({ rows: [{ ...fed, place: "", location_note: "location not stated", contact: { name: "", email: "", phone: "" }, posted: "" }] }).attachments[0].content.body.map((b) => b.text).join("\n");
  assert.match(bare, /location not stated/);
  assert.doesNotMatch(bare, /contact|posted| \| \|/);
});

test("first-check payload says so", () => {
  const text = allText(buildPayloads({ rows: rows.slice(0, 3), baseline: true }));
  assert.match(text, /3 open bids match your keywords \(first check\)/);
  assert.match(text, /From now on only new bids are sent/);
});

const many = (n) => Array.from({ length: n }, (_, i) => ({ ...rows[0], id: `X${i}`, key: `esbd:${i}`, due: `2026-12-${String(1 + (i % 28)).padStart(2, "0")}`, url: `https://www.txsmartbuy.gov/esbd/X${i}` }));

test("every new bid is listed: 25 bids become 3 cards of at most 10, each under the size limit", () => {
  const pls = buildPayloads({ rows: many(25), keywords: ["a"] });
  assert.equal(pls.length, 3);
  const counts = pls.map((p) => p.attachments[0].content.body.filter((b) => b.separator).length);
  assert.deepEqual(counts, [CARD_SIZE, CARD_SIZE, 5]);
  for (const p of pls) assert.ok(JSON.stringify(p).length < MAX_CARD_BYTES);
});

test("worst-case long titles and contacts still fit a card", () => {
  const long = Array.from({ length: 10 }, (_, i) => ({ ...rows[0], id: `L${i}`, title: "T".repeat(5000), agency: "A".repeat(5000), place: "P".repeat(5000), contact: { name: "N".repeat(5000), email: "e", phone: "p" } }));
  for (const p of buildPayloads({ rows: long })) assert.ok(JSON.stringify(p).length < MAX_CARD_BYTES);
});

test("more than 50 new bids: the 50 due soonest are listed, the rest only counted in a summary card", () => {
  const { listed, unlisted } = selectForTeams(many(120), "2026-12-01");
  assert.equal(listed.length, MAX_POSTED);
  assert.equal(unlisted.length, 70);
  const pls = buildPayloads({ rows: listed, unlisted: unlisted.length, baseline: true });
  assert.equal(pls.length, 6);
  assert.match(allText(pls), /70 more new bids were NOT listed individually/);
});

test("selection puts bids already past due or without a due date last", () => {
  const rs = [{ ...rows[0], key: "k1", due: "2026-01-01" }, { ...rows[0], key: "k2", due: "" }, { ...rows[0], key: "k3", due: "2026-12-05" }];
  assert.deepEqual(selectForTeams(rs, "2026-12-02").listed.map((r) => r.key), ["k3", "k1", "k2"]);
});

test("postToTeams POSTs the payload and accepts 202; errors never contain the webhook URL", async () => {
  const f = mockFetch(() => res("", { status: 202 }));
  const payload = buildPayload({ rows });
  assert.deepEqual(await postToTeams({ url: URL_SECRET, payload, fetchImpl: f }), { status: 202 });
  assert.equal(f.calls[0].url, URL_SECRET);
  assert.deepEqual(f.calls[0].body, payload);
  for (const status of [400, 401, 404, 500]) {
    const bad = mockFetch(() => res("", { status }));
    await assert.rejects(postToTeams({ url: URL_SECRET, payload: {}, fetchImpl: bad }), (e) => e instanceof TeamsError && e.message.includes(`HTTP ${status}`) && !e.message.includes("SECRET"));
  }
  const boom = mockFetch(() => { throw new Error(`connect failed to ${URL_SECRET}`); });
  await assert.rejects(postToTeams({ url: URL_SECRET, payload: {}, fetchImpl: boom }), (e) => !e.message.includes("SECRET"));
  await assert.rejects(postToTeams({ url: "http://insecure.test/x", payload: {}, fetchImpl: boom }), /must start with https/);
});
