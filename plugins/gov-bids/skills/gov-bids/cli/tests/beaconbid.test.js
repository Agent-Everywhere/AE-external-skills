import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { main } from "../src/cli.js";
import { localParts, parseCapture, searchBeaconbid } from "../src/beaconbid.js";
import { fixture, makeIo, mockFetch, res, tmpDir } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "fixtures", "beaconbid-capture.json");
const noNet = () => mockFetch(() => { throw new Error("no network"); });
// fake clock "now" is 2026-12-02T15:00Z, so today in Chicago is 2026-12-02
const run = async (args, extra = {}) => { const t = makeIo(noNet(), extra); const code = await main(args, t.io); return { code, out: t.out(), err: t.err() }; };
const json = async (args) => { const r = await run([...args, "--json"]); assert.equal(r.code, 0, r.err); return JSON.parse(r.out); };

test("due dates become the local date and time in the row's own time zone", () => {
  assert.deepEqual(localParts("2026-12-10T16:00:00.000Z", "America/Chicago"), { date: "2026-12-10", time: "10:00" });
  assert.deepEqual(localParts("2026-12-11T04:30:00.000Z", "America/Chicago"), { date: "2026-12-10", time: "22:30" }, "late evening stays on the local day");
  assert.deepEqual(localParts("2026-12-10T16:00:00.000Z", "Nowhere/Land"), { date: "2026-12-10", time: "10:00" }, "an unknown zone falls back to America/Chicago");
  assert.deepEqual(localParts(null, null), { date: "", time: "" });
});

test("search with a profile tiers by title, drops unrelated and past-due bids, keeps a bid with no due date", async () => {
  const b = await json(["search", "--profile", "heavy-truck-repair", "--sources", "beaconbid", "--beaconbid-file", FIXTURE]);
  assert.deepEqual(b.sources_answered, ["beaconbid"]);
  assert.deepEqual(b.rows.map((r) => r.id).sort(), ["ITB-2026-0034", "RFQ-2026-0077"]);
  const tire = b.rows.find((r) => r.id === "ITB-2026-0034");
  assert.equal(tire.source, "beaconbid");
  assert.equal(tire.key, "beaconbid:5001");
  assert.equal(tire.tier, "core", "the bundled profile's core term fleet service matches this title");
  assert.ok(tire.matched.includes("fleet service") && tire.matched_in["fleet service"] === "title");
  assert.equal(tire.agency, "City of Houston");
  assert.equal(tire.due, "2026-12-10");
  assert.equal(tire.due_time, "10:00");
  assert.equal(tire.url, "https://www.beaconbid.com/solicitations/city-of-houston/5001");
  const mobile = b.rows.find((r) => r.id === "RFQ-2026-0077");
  assert.equal(mobile.tier, "core");
  assert.equal(mobile.due, "", "a null due date is kept, shown as not listed");
  assert.deepEqual(b.by_tier, { core: 2, adjacent: 0 });
  assert.equal(b.sources.beaconbid.count, 2);
  assert.ok(!b.rows.some((r) => /land/i.test(r.title)), "a land sale matches no term");
  assert.ok(!b.rows.some((r) => r.id === "ITB-2026-0001"), "a bid due before today is dropped");
  assert.equal(b.rows[0].id, "ITB-2026-0034", "soonest due first, a bid with no due date last");
});

test("a profile can make the tire bid adjacent; adjacent sorts after core", async () => {
  const profile = join(tmpDir(), "p.json");
  await writeFile(profile, JSON.stringify({ name: "t", core: ["mobile truck repair"], adjacent: ["tire repair"], exclude: ["land"] }));
  const b = await json(["search", "--profile", profile, "--sources", "beaconbid", "--beaconbid-file", FIXTURE]);
  assert.deepEqual(b.rows.map((r) => [r.id, r.tier]), [["RFQ-2026-0077", "core"], ["ITB-2026-0034", "adjacent"]]);
  assert.deepEqual(b.by_tier, { core: 1, adjacent: 1 });
});

test("search with plain keywords matches the title and prints the text view", async () => {
  const r = await run(["search", "--keywords", "tire repair,land", "--sources", "beaconbid", "--beaconbid-file", FIXTURE]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /2 open bids match/);
  assert.match(r.out, /Sources: beaconbid 2\./);
  assert.match(r.out, /\[beaconbid\] Tire Repair Services for the Fleet Management Department \(FMD\)/);
  assert.match(r.out, /City of Houston \| ITB-2026-0034 \| posted n\/a \| due 2026-12-10 10:00/);
  assert.match(r.out, /matched: tire repair \(title\)/);
});

test("--agency and --exclude-agency apply to BeaconBid rows", async () => {
  const base = ["search", "--profile", "heavy-truck-repair", "--sources", "beaconbid", "--beaconbid-file", FIXTURE];
  assert.deepEqual((await json([...base, "--agency", "dallas isd"])).rows.map((r) => r.id), ["RFQ-2026-0077"]);
  assert.deepEqual((await json([...base, "--exclude-agency", "dallas isd"])).rows.map((r) => r.id), ["ITB-2026-0034"]);
});

test("the file may hold the capture as a JSON string (browser tools return a quoted string)", async () => {
  const dir = tmpDir();
  const once = join(dir, "once.json");
  const twice = join(dir, "twice.json");
  const text = readFileSync(FIXTURE, "utf8");
  await writeFile(once, JSON.stringify(text));
  await writeFile(twice, JSON.stringify(JSON.stringify(text)));
  for (const f of [once, twice]) {
    const b = await json(["search", "--profile", "heavy-truck-repair", "--sources", "beaconbid", "--beaconbid-file", f]);
    assert.deepEqual(b.rows.map((r) => r.id).sort(), ["ITB-2026-0034", "RFQ-2026-0077"]);
  }
});

test("a missing or bad file is a warning, and the source is not counted as answered", async () => {
  const dir = tmpDir();
  const bad = join(dir, "bad.json");
  await writeFile(bad, "<html>Request blocked</html>");
  const wrong = join(dir, "wrong.json");
  await writeFile(wrong, JSON.stringify({ source: "other", rows: [] }));
  const norows = join(dir, "norows.json");
  await writeFile(norows, JSON.stringify({ source: "beaconbid" }));
  for (const [file, msg] of [[join(dir, "missing.json"), /cannot read the BeaconBid file .*missing\.json \(ENOENT\)/], [bad, /is not valid JSON/], [wrong, /not a BeaconBid capture/], [norows, /no "rows" list/]]) {
    // alone: nothing answered, exit 1
    const alone = await run(["search", "--keywords", "tire", "--sources", "beaconbid", "--beaconbid-file", file]);
    assert.equal(alone.code, 1);
    assert.match(alone.err, /no source answered/);
    assert.match(alone.err, /WARNING: beaconbid did not answer/);
    assert.match(alone.err, msg);
  }
  // with the file giving no answer the other sources still carry on
  const f = mockFetch((url) => res(url.includes("bonfirehub") ? { success: 1, payload: { projects: [], departments: [] } } : { lines: [], page: 1, recordsPerPage: 24, totalRecordsFound: 0, _embedded: { results: [] }, page_: {} }));
  const t = makeIo(f);
  assert.equal(await main(["search", "--keywords", "tire", "--sources", "bonfire,beaconbid", "--beaconbid-file", bad, "--json", "--bonfire-orgs", "dart"], t.io), 0);
  const body = JSON.parse(t.out());
  assert.deepEqual(body.sources_answered, ["bonfire"]);
  assert.equal(body.sources.beaconbid.ok, false);
  assert.match(body.warnings.join("\n"), /beaconbid did not answer/);
});

test("naming beaconbid in --sources without a file is a clear failure, not a network call", async () => {
  const f = noNet();
  const t = makeIo(f);
  assert.equal(await main(["search", "--keywords", "tire", "--sources", "beaconbid"], t.io), 1);
  assert.match(t.err(), /beaconbid did not answer.*--beaconbid-file/);
  assert.equal(f.calls.length, 0);
});

test("without the flag nothing changes; a --sources list that omits beaconbid ignores the file", async () => {
  const f = mockFetch(() => res({ success: 1, payload: { projects: [], departments: [] } }));
  const t = makeIo(f);
  assert.equal(await main(["search", "--keywords", "tire", "--sources", "bonfire", "--bonfire-orgs", "dart", "--beaconbid-file", "/nonexistent/file.json", "--json"], t.io), 0);
  const body = JSON.parse(t.out());
  assert.deepEqual(body.sources_answered, ["bonfire"]);
  assert.deepEqual(Object.keys(body.sources), ["bonfire"]);
  assert.deepEqual(body.warnings, []);
  // default sources: beaconbid is only added when the flag is given
  const h = makeIo(noNet());
  await main(["search", "--keywords", "tire", "--json"], h.io);
  assert.doesNotMatch(h.err() + h.out(), /beaconbid/);
});

test("default sources include beaconbid when the flag is given", async () => {
  const f = mockFetch((url) => {
    if (url.includes("bonfirehub")) return res({ success: 1, payload: { projects: [], departments: [] } });
    if (url.includes("txsmartbuy")) return res({ lines: [], page: 1, recordsPerPage: 24, totalRecordsFound: 0 });
    return res({ _embedded: { results: [] }, page: { size: 100, totalElements: 0 } });
  });
  const t = makeIo(f);
  assert.equal(await main(["search", "--keywords", "tire repair", "--beaconbid-file", FIXTURE, "--bonfire-orgs", "dart", "--json"], t.io), 0);
  const body = JSON.parse(t.out());
  assert.deepEqual(body.sources_answered, ["esbd", "sam", "bonfire", "beaconbid"]);
  assert.deepEqual(body.rows.map((r) => r.source), ["beaconbid"]);
  assert.ok(!f.calls.some((c) => /beaconbid/.test(c.url)), "the CLI never calls BeaconBid");
});

test("an old capture warns that it may be out of date; a cut-off capture warns too", async () => {
  const dir = tmpDir();
  const old = join(dir, "old.json");
  const cap = fixture("beaconbid-capture.json");
  await writeFile(old, JSON.stringify({ ...cap, fetched_at: "2026-11-25T00:00:00.000Z", truncated: true }));
  const b = await json(["search", "--keywords", "tire repair", "--sources", "beaconbid", "--beaconbid-file", old]);
  assert.equal(b.sources_answered[0], "beaconbid");
  assert.match(b.warnings.join("\n"), /captured 7 days ago/);
  assert.match(b.warnings.join("\n"), /stopped before the end/);
  const fresh = await json(["search", "--keywords", "tire repair", "--sources", "beaconbid", "--beaconbid-file", FIXTURE]);
  assert.deepEqual(fresh.warnings, []);
  assert.match(fresh.notes.join("\n"), /captured 2026-12-02 14:30 UTC/);
});

test("watch: first run is its own first check, the second run lists only a new bid", async () => {
  const dir = tmpDir();
  const state = join(dir, "state.json");
  const args = ["watch", "--profile", "heavy-truck-repair", "--sources", "beaconbid", "--state", state, "--json"];
  const w1 = await json([...args, "--beaconbid-file", FIXTURE]);
  assert.equal(w1.baseline, true);
  assert.deepEqual(w1.new.map((r) => r.id).sort(), ["ITB-2026-0034", "RFQ-2026-0077"]);
  assert.deepEqual(w1.sources_answered, ["beaconbid"]);
  const w2 = await json([...args, "--beaconbid-file", FIXTURE]);
  assert.equal(w2.baseline, false);
  assert.equal(w2.new_count, 0);
  // a new bid appears in the next capture
  const next = join(dir, "next.json");
  const cap = fixture("beaconbid-capture.json");
  cap.rows.push({ id: "5005", refnum: "ITB-2026-0099", title: "Diesel Engine Repair for Refuse Trucks", agency: "City of Port Arthur", agency_tag: "city-of-port-arthur", due_utc: "2026-12-20T16:00:00.000Z", due_zone: "America/Chicago", type: "ITB", url: "https://www.beaconbid.com/solicitations/city-of-port-arthur/5005" });
  await writeFile(next, JSON.stringify(cap));
  const w3 = await json([...args, "--beaconbid-file", next]);
  assert.deepEqual(w3.new.map((r) => r.id), ["ITB-2026-0099"]);
  assert.equal(w3.total_matching, 3);
  assert.deepEqual(w3.first_check_for, []);
  const saved = JSON.parse(readFileSync(state, "utf8"));
  assert.deepEqual(saved.sources, ["beaconbid"]);
  assert.ok(saved.seen["beaconbid:5001"] && saved.seen["beaconbid:5005"]);
});

test("watch: BeaconBid added to an existing state gets its own first check and is not reported as new", async () => {
  const state = join(tmpDir(), "state.json");
  const world = mockFetch((url) => (url.includes("bonfirehub")
    ? res({ success: 1, payload: { projects: [], departments: [] } })
    : url.includes("txsmartbuy") ? res({ lines: [], page: 1, recordsPerPage: 24, totalRecordsFound: 0 }) : res({ _embedded: { results: [] }, page: { size: 100, totalElements: 0 } })));
  const base = ["watch", "--keywords", "tire repair,mobile truck repair", "--state", state, "--bonfire-orgs", "dart", "--json"];
  const t1 = makeIo(world);
  assert.equal(await main(base, t1.io), 0);
  const t2 = makeIo(world);
  assert.equal(await main([...base, "--beaconbid-file", FIXTURE], t2.io), 0);
  const b = JSON.parse(t2.out());
  assert.deepEqual(b.first_check_for, ["beaconbid"]);
  assert.equal(b.new_count, 0);
  assert.equal(b.first_check_count, 2);
  const t3 = makeIo(world);
  await main(["watch", "--keywords", "tire repair,mobile truck repair", "--state", state, "--bonfire-orgs", "dart", "--beaconbid-file", FIXTURE, "--json"], t3.io);
  assert.deepEqual(JSON.parse(t3.out()).first_check_for, []);
});

test("the browser snippet pages through the list, keeps Texas, and its output feeds the CLI", async () => {
  const code = readFileSync(join(here, "..", "..", "browser", "beaconbid.js"), "utf8");
  const mk = (i, region) => ({ id: String(7000 + i), refnum: `R-${i}`, title: i % 2 ? "Truck Repair Services" : "Park Benches", dueDate: i === 3 ? null : { utcDate: "2026-12-20T16:00:00.000Z", specifiedZone: "America/Chicago" }, type: "ITB", agency: { name: "City of Houston", tag: "city-of-houston", location: { region: { abbr: region } } } });
  const all = Array.from({ length: 450 }, (_, i) => mk(i, i === 5 ? "LA" : "TX"));
  const calls = [];
  const fetchStub = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const { start, pageSize } = body.variables;
    return { ok: true, status: 200, json: async () => ({ data: { solicitations: { total: all.length, data: all.slice(start, start + pageSize) } } }) };
  };
  const out = await vm.runInNewContext(code, { fetch: fetchStub, JSON, Date, Error, Array });
  assert.equal(typeof out, "string", "the snippet returns JSON text");
  const cap = JSON.parse(out);
  assert.equal(calls.length, 3, "450 rows at 200 a page is three calls");
  assert.deepEqual(calls.map((c) => c.body.variables.start), [0, 200, 400]);
  assert.ok(calls.every((c) => c.url === "/api/gql?operation=L" && c.body.operationName === "L" && c.body.variables.status === "open" && c.body.variables.pageSize === 200));
  assert.equal(cap.source, "beaconbid");
  assert.equal(cap.total_open, 450);
  assert.equal(cap.rows.length, 449, "the Louisiana row is dropped");
  assert.deepEqual(Object.keys(cap.rows[0]), ["id", "refnum", "title", "agency", "agency_tag", "due_utc", "due_zone", "type", "url"]);
  assert.equal(cap.rows[0].url, "https://www.beaconbid.com/solicitations/city-of-houston/7000");
  assert.equal(cap.rows.find((r) => r.id === "7003").due_utc, null);
  assert.ok(!("truncated" in cap));
  const file = join(tmpDir(), "snippet.json");
  await writeFile(file, JSON.stringify(out)); // saved as a quoted string
  const r = await searchBeaconbid({ file, keywords: ["truck repair"], today: "2026-12-02" });
  assert.equal(r.rows.length, 224);
  assert.equal(parseCapture(out).rows.length, 449);
});

test("the browser snippet reports an HTTP error plainly", async () => {
  const code = readFileSync(join(here, "..", "..", "browser", "beaconbid.js"), "utf8");
  await assert.rejects(vm.runInNewContext(code, { fetch: async () => ({ ok: false, status: 403 }), JSON, Date, Error, Array }), /HTTP 403/);
});

test("doctor reads the file and never contacts BeaconBid", async () => {
  const r = await run(["doctor", "--sources", "beaconbid", "--beaconbid-file", FIXTURE]);
  assert.equal(r.code, 0);
  assert.match(r.out, /ok     beaconbid: file read OK: 4 Texas bids/);
  const none = await run(["doctor", "--sources", "beaconbid"]);
  assert.equal(none.code, 1);
  assert.match(none.out, /FAILED beaconbid: no --beaconbid-file given/);
});

const capFile = async (mutate) => {
  const cap = fixture("beaconbid-capture.json");
  mutate(cap);
  const f = join(tmpDir(), "c.json");
  await writeFile(f, JSON.stringify(cap));
  return f;
};
const kw = (file) => json(["search", "--keywords", "tire repair,truck repair", "--sources", "beaconbid", "--beaconbid-file", file]);

test("the bid link is built by the CLI from the agency tag and id; a url in the file is ignored", async () => {
  const f = await capFile((c) => {
    c.rows[0].url = "javascript:alert(1)";
    c.rows[3].agency_tag = "Dallas/ISD";   // not a plain tag
    c.rows.push({ id: "A b", refnum: "X-1", title: "Truck Repair Parts and Labor", agency: "Odd City", agency_tag: "odd-city", due_utc: null, due_zone: null, url: "https://evil.example/x" });
    c.rows.push({ id: "5009", refnum: "X-2", title: "Truck Repair Shop Services", agency: "Odd City", agency_tag: "odd-city", due_utc: null, due_zone: null, url: "https://evil.example/y" });
  });
  const b = await kw(f);
  const byRef = Object.fromEntries(b.rows.map((r) => [r.id, r]));
  assert.equal(byRef["ITB-2026-0034"].url, "https://www.beaconbid.com/solicitations/city-of-houston/5001");
  assert.equal(byRef["RFQ-2026-0077"].url, "", "an unsafe tag gives no link, but the row is kept");
  assert.equal(byRef["X-1"].url, "", "an unsafe id gives no link, but the row is kept");
  assert.equal(byRef["X-2"].url, "https://www.beaconbid.com/solicitations/odd-city/5009");
  assert.ok(b.rows.every((r) => !/evil|javascript/.test(r.url)));
});

test("a bid listed twice is one bid", async () => {
  const f = await capFile((c) => { c.rows.push({ ...c.rows[0] }, { ...c.rows[0], title: "Tire Repair Again" }); });
  const b = await kw(f);
  assert.deepEqual(b.rows.filter((r) => r.key === "beaconbid:5001").length, 1);
  assert.equal(b.rows.find((r) => r.key === "beaconbid:5001").title, "Tire Repair Services for the Fleet Management Department (FMD)", "the first one wins");
});

test("a capture with no usable time, or a time in the future, warns", async () => {
  for (const at of [undefined, "not a date", ""]) {
    const b = await kw(await capFile((c) => { if (at === undefined) delete c.fetched_at; else c.fetched_at = at; }));
    assert.match(b.warnings.join("\n"), /capture time unknown; it may be out of date/);
  }
  const future = await kw(await capFile((c) => { c.fetched_at = "2026-12-02T17:00:00.000Z"; })); // fake now is 15:00Z
  assert.match(future.warnings.join("\n"), /capture time is in the future/);
  const slack = await kw(await capFile((c) => { c.fetched_at = "2026-12-02T15:30:00.000Z"; })); // 30 minutes ahead is fine
  assert.deepEqual(slack.warnings, []);
});

test("the place comes from the capture's state, TX when it is missing", async () => {
  assert.ok((await kw(FIXTURE)).rows.every((r) => r.place === "TX"));
  const la = await kw(await capFile((c) => { c.state = "la"; }));
  assert.ok(la.rows.every((r) => r.place === "LA"));
  const bad = await kw(await capFile((c) => { c.state = "<script>"; }));
  assert.ok(bad.rows.every((r) => r.place === "TX"));
});

test("the browser snippet drops repeated bids, encodes the link and reports its state", async () => {
  const code = readFileSync(join(here, "..", "..", "browser", "beaconbid.js"), "utf8");
  const row = (id, tag) => ({ id, refnum: "R", title: "Truck Repair", dueDate: null, type: "ITB", agency: { name: "A", tag, location: { region: { abbr: "TX" } } } });
  const data = [row("1", "city-a"), row("1", "city-a"), row("2/x y", "ci ty")];
  const fetchStub = async () => ({ ok: true, status: 200, json: async () => ({ data: { solicitations: { total: 3, data } } }) });
  const cap = JSON.parse(await vm.runInNewContext(code, { fetch: fetchStub, JSON, Date, Error, Array, Set, encodeURIComponent }));
  assert.equal(cap.state, "TX");
  assert.deepEqual(cap.rows.map((r) => r.id), ["1", "2/x y"]);
  assert.equal(cap.rows[0].url, "https://www.beaconbid.com/solicitations/city-a/1");
  assert.equal(cap.rows[1].url, "https://www.beaconbid.com/solicitations/ci%20ty/2%2Fx%20y");
});
