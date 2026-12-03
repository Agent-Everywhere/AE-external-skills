import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { main, parseArgs, pickToday } from "../src/cli.js";
import { localDay } from "../src/util.js";
import { fixture, govFetch, makeIo, mockFetch, res, standardWorld, tmpDir } from "./helpers.js";

const KW = "janitorial,generator,cylinder head,irrigation,laboratory";
const noNet = () => mockFetch(() => { throw new Error("no network"); });

test("parseArgs handles --flag value, --flag=value, booleans and unknown flags", () => {
  const { flags, positional } = parseArgs(["search", "--keywords", "a,b", "--limit=5", "--json", "--hide-unknown-location"]);
  assert.deepEqual(flags, { keywords: "a,b", limit: "5", json: true, "hide-unknown-location": true });
  assert.deepEqual(positional, ["search"]);
  assert.throws(() => parseArgs(["search", "--bogus"]), /unknown option --bogus/);
  assert.throws(() => parseArgs(["search", "--keywords"]), /needs a value/);
});

test("--version and --help work without the network", async () => {
  const t = makeIo(noNet());
  assert.equal(await main(["--version"], t.io), 0);
  assert.equal(t.out().trim(), "0.2.0");
  const h = makeIo(noNet());
  assert.equal(await main(["--help"], h.io), 0);
  assert.match(h.out(), /gov-bids search/);
  assert.match(h.out(), /--bonfire-orgs/);
  assert.equal(await main([], makeIo(noNet()).io), 2);
});

test("search queries all three sources and prints every field", async () => {
  const f = standardWorld();
  const t = makeIo(f);
  assert.equal(await main(["search", "--keywords", KW], t.io), 0);
  const out = t.out();
  assert.match(out, /7 open bids match your keywords/);
  assert.match(out, /Sources: esbd 3, sam 2, bonfire 2\./);
  assert.match(out, /\[esbd\] Parking Operations Janitorial Services/);
  assert.match(out, /\[sam\] Install Generator- FCI Bastrop/);
  assert.match(out, /place: Bastrop, TX 78602/);
  assert.match(out, /matched: generator \(title\)/);
  assert.match(out, /matched: irrigation \(project name\)/);
  assert.match(out, /matched: janitorial \(posting text \(ESBD search\)\)/);
  assert.doesNotMatch(out, /WatchPat|Harpoon|LANTIRN|Jadwin|Signage/, "loose SAM.gov matches never reach the output");
  assert.match(out, /contact: Buyer Name 1 \| buyer1@example\.gov/);
  assert.match(out, /place: location not stated/);
  assert.match(out, /\[bonfire\] ITB - Irrigation Parts and Related Items for Harris County/);
  assert.match(out, /Harris County \| 26\/0328 \| posted n\/a \| due 2026-12-07 20:00/);
  assert.match(out, /https:\/\/harriscountytx\.bonfirehub\.com\/opportunities\/254629/);
  assert.equal(f.hits.esbd, 5, "one ESBD request per keyword");
  assert.equal(f.hits.sam, 5, "one SAM search per keyword");
  assert.equal(f.hits.bonfire, 13, "one Bonfire call per default portal, not per keyword");
  assert.ok(f.calls.filter((c) => c.url.startsWith("https://sam.gov/")).every((c) => c.init.headers.accept === "*/*"), "SAM.gov answers 406 to a strict JSON Accept header");
  assert.ok(f.calls.filter((c) => c.url.includes("bonfirehub")).every((c) => c.init.headers.accept === "application/json"));
});

test("search --json lists which sources answered and keeps the per-bid fields", async () => {
  const t = makeIo(standardWorld());
  assert.equal(await main(["search", "--keywords", KW, "--json"], t.io), 0);
  const body = JSON.parse(t.out());
  assert.deepEqual(body.sources_answered, ["esbd", "sam", "bonfire"]);
  assert.deepEqual(Object.fromEntries(Object.entries(body.sources).map(([k, v]) => [k, v.count])), { esbd: 3, sam: 2, bonfire: 2 });
  assert.equal(body.count, 7);
  for (const k of ["source", "agency", "title", "id", "posted", "due", "url", "place", "contact", "key", "matched"]) assert.ok(k in body.rows[0], k);
  const sam = body.rows.find((r) => r.source === "sam");
  assert.deepEqual(Object.keys(sam.contact).sort(), ["email", "name", "phone"]);
});

test("--sources limits which services are called; --exclude, --limit, --hide-unknown-location and --state-code apply", async () => {
  const f = standardWorld();
  const a = makeIo(f);
  assert.equal(await main(["search", "--keywords", KW, "--sources", "sam", "--json"], a.io), 0);
  assert.equal(f.hits.esbd + f.hits.bonfire, 0);
  const b = makeIo(standardWorld());
  await main(["search", "--keywords", KW, "--sources", "sam", "--hide-unknown-location", "--json"], b.io);
  assert.deepEqual(JSON.parse(b.out()).rows.map((r) => r.id), ["15BBNF27Q50100001"]);
  const c = makeIo(standardWorld());
  await main(["search", "--keywords", KW, "--exclude", "irrigation,parking", "--json"], c.io);
  assert.ok(JSON.parse(c.out()).rows.every((r) => !/irrigation|parking/i.test(r.title)));
  const d = makeIo(standardWorld());
  await main(["search", "--keywords", KW, "--json", "--limit", "2"], d.io);
  const dj = JSON.parse(d.out());
  assert.equal(dj.count, 2);
  assert.equal(dj.total, 7);
  const sam = fixture("sam-search-mixed.json");
  const e = makeIo(standardWorld({ sam: { "ring piston": sam, "cylinder head": sam } }));
  await main(["search", "--keywords", "ring piston,cylinder head", "--sources", "sam", "--state-code", "md", "--json"], e.io);
  assert.deepEqual(JSON.parse(e.out()).rows.map((r) => r.title), ["RING PISTON", "CYLINDER HEAD,DIESE"]);
});

test("a source that fails is a warning, not a failed run: the others still answer", async () => {
  const f = standardWorld({ sam: { generator: () => res("boom", { status: 500 }) } });
  const t = makeIo(f);
  assert.equal(await main(["search", "--keywords", KW, "--json"], t.io), 0);
  const body = JSON.parse(t.out());
  assert.deepEqual(body.sources_answered, ["esbd", "bonfire"]);
  assert.equal(body.sources.sam.ok, false);
  assert.match(body.sources.sam.error, /SAM\.gov answered HTTP 500/);
  assert.ok(body.warnings.some((w) => /sam did not answer/.test(w)));
  assert.equal(body.count, 5);
  const h = makeIo(standardWorld({ sam: { generator: () => res("boom", { status: 500 }) } }));
  await main(["search", "--keywords", KW], h.io);
  assert.match(h.out(), /Sources: esbd 3, sam FAILED, bonfire 2\./);
  assert.match(h.out(), /WARNING: sam did not answer/);
});

test("Bonfire rate limiting (429) skips portals with a warning and never fails the run", async () => {
  const f = standardWorld({ bonfire: { harriscountytx: () => res("", { status: 429 }), ridemetro: fixture("bonfire-ridemetro.json") } });
  const t = makeIo(f);
  assert.equal(await main(["search", "--keywords", KW, "--json", "--sources", "bonfire"], t.io), 0);
  const body = JSON.parse(t.out());
  assert.ok(body.warnings.some((w) => /harriscountytx skipped, Bonfire answered 429/.test(w)));
  assert.deepEqual(body.rows.map((r) => r.agency), ["METRO (Houston)"]);
  assert.ok(t.clock.sleeps.some((s) => s >= 6000), "calls are spaced at least 6 s apart");
});

test("when no source answers the run fails with the reasons", async () => {
  const t = makeIo(mockFetch(() => res("down", { status: 500 })), { backoffMs: 1 });
  assert.equal(await main(["search", "--keywords", KW], t.io), 1);
  assert.match(t.err(), /no source answered/);
  assert.match(t.err(), /esbd did not answer/);
});

test("usage errors exit 2 with a message", async () => {
  const run = async (args) => { const t = makeIo(standardWorld()); return { code: await main(args, t.io), err: t.err() }; };
  assert.match((await run(["search"])).err, /--keywords or --profile is required/);
  assert.equal((await run(["search"])).code, 2);
  assert.equal((await run(["search", "--keywords", "x", "--since", "yesterday"])).code, 2);
  assert.match((await run(["search", "--keywords", "x", "--sources", "sam,nope"])).err, /unknown source "nope"/);
  assert.match((await run(["search", "--keywords", "x", "--state-code", "Texas"])).err, /two-letter state code/);
  assert.match((await run(["search", "--keywords", "x", "--bonfire-orgs", "evil.com/x"])).err, /not a Bonfire portal name/);
  assert.equal((await run(["watch", "--keywords", "x", "--limit", "3"])).code, 2);
  assert.equal((await run(["frobnicate"])).code, 2);
});

test("watch: first run is a baseline, second run reports 0 new; both show the closing-in-7-days block", async () => {
  const state = join(tmpDir(), "s.json");
  const first = makeIo(standardWorld());
  assert.equal(await main(["watch", "--keywords", KW, "--state", state], first.io), 0);
  assert.match(first.out(), /First check: no earlier results are saved, so all 7 open bids/);
  assert.match(first.out(), /Closing in the next 7 days \(2\):/);
  assert.match(first.out(), /due 2026-12-07 20:00 \| \[bonfire\] Harris County \| ITB - Irrigation Parts/);
  const second = makeIo(standardWorld());
  assert.equal(await main(["watch", "--keywords", KW, "--state", state], second.io), 0);
  assert.match(second.out(), /0 new bids since the last check \(7 open and matching in total\)/);
  assert.doesNotMatch(second.out(), /Parking Operations/);
  assert.match(second.out(), /Closing in the next 7 days \(2\):/, "still-open bids closing soon are repeated as a reminder");
  const js = makeIo(standardWorld());
  await main(["watch", "--keywords", KW, "--state", state, "--json"], js.io);
  const body = JSON.parse(js.out());
  assert.equal(body.baseline, false);
  assert.equal(body.new_count, 0);
  assert.equal(body.closing_in_7_days.length, 2);
  const saved = JSON.parse(await readFile(state, "utf8"));
  assert.deepEqual(saved.sources.filter((x) => !x.startsWith("bonfire:")), ["bonfire", "esbd", "sam"]);
  assert.ok(saved.sources.includes("bonfire:harriscountytx"), "answered portals are remembered one by one");
  assert.ok(Object.keys(saved.seen).some((k) => k.startsWith("bonfire:harriscountytx:")));
});

test("watch: a source that is down is left out, its bids are not re-reported when it returns, and nothing is lost", async () => {
  const state = join(tmpDir(), "s.json");
  await main(["watch", "--keywords", KW, "--state", state], makeIo(standardWorld()).io);
  const down = makeIo(standardWorld({ sam: { generator: () => res("", { status: 503 }) } }));
  assert.equal(await main(["watch", "--keywords", KW, "--state", state], down.io), 0);
  assert.match(down.out(), /0 new bids/);
  assert.match(down.out(), /WARNING: sam did not answer/);
  const back = makeIo(standardWorld());
  await main(["watch", "--keywords", KW, "--state", state], back.io);
  assert.match(back.out(), /0 new bids/);
});

test("watch: a new keyword's matches show up as new on the next run", async () => {
  const state = join(tmpDir(), "s.json");
  await main(["watch", "--keywords", "janitorial", "--state", state], makeIo(standardWorld()).io);
  const t = makeIo(standardWorld());
  await main(["watch", "--keywords", "janitorial,irrigation", "--state", state, "--json"], t.io);
  assert.deepEqual(JSON.parse(t.out()).new.map((r) => r.source), ["bonfire"]);
});

test("watch with nothing answering saves no state", async () => {
  const state = join(tmpDir(), "s.json");
  const t = makeIo(mockFetch(() => res("down", { status: 500 })), { backoffMs: 1 });
  assert.equal(await main(["watch", "--keywords", KW, "--state", state], t.io), 1);
  await assert.rejects(readFile(state, "utf8"), /ENOENT/);
});

test("doctor reports each source and succeeds when at least one answers", async () => {
  const t = makeIo(standardWorld({ sam: { generator: () => res("nope", { status: 403 }) } }));
  assert.equal(await main(["doctor"], t.io), 0);
  assert.match(t.out(), /ok     esbd: /);
  assert.match(t.out(), /FAILED sam: SAM\.gov answered HTTP 403/);
  assert.match(t.out(), /ok     bonfire: harriscountytx answered with 5 open opportunities \(checked 1 of 13 portals\)/);
  assert.match(t.out(), /2 of 3 sources answered/);
  const all = makeIo(mockFetch(() => res("down", { status: 500 })), { backoffMs: 1 });
  assert.equal(await main(["doctor"], all.io), 1);
  assert.match(all.out(), /No source answered/);
});

test("Teams: new bids are posted, the state is saved only after the post, and the webhook never appears in output", async () => {
  const state = join(tmpDir(), "s.json");
  const secret = "https://prod-00.westus.logic.azure.com/workflows/SECRETSECRET/triggers/manual?sig=TOPSECRET";
  const posts = [];
  const teamsFetchImpl = async (url, init) => { posts.push(JSON.parse(init.body)); return res("", { status: 202 }); };
  const t = makeIo(standardWorld(), { teamsFetchImpl, env: { GOV_BIDS_TEAMS_WEBHOOK: secret } });
  assert.equal(await main(["watch", "--keywords", KW, "--state", state], t.io), 0);
  assert.equal(posts.length, 1);
  assert.match(posts[0].attachments[0].content.body.map((b) => b.text).join("\n"), /Government bids: 7 open bids match your keywords \(first check\)/);
  assert.doesNotMatch(t.out() + t.err(), /SECRET/);
  const again = makeIo(standardWorld(), { teamsFetchImpl, env: { GOV_BIDS_TEAMS_WEBHOOK: secret } });
  await main(["watch", "--keywords", KW, "--state", state], again.io);
  assert.equal(posts.length, 1, "nothing new, nothing posted");
  const bad = makeIo(standardWorld(), { teamsFetchImpl: async () => res("", { status: 400 }), env: { GOV_BIDS_TEAMS_WEBHOOK: secret } });
  const state2 = join(tmpDir(), "s2.json");
  assert.equal(await main(["watch", "--keywords", KW, "--state", state2], bad.io), 1);
  await assert.rejects(readFile(state2, "utf8"), /ENOENT/, "a failed post saves nothing");
  assert.doesNotMatch(bad.out() + bad.err(), /SECRET/);
});

test("today is the local date: evening in Texas is still today (default America/Chicago), --tz changes it, a bad zone is a usage error", async () => {
  const evening = Date.parse("2026-12-03T02:00:00Z"); // 8 pm on 2 December in Texas, already 3 December in UTC
  assert.equal(localDay(evening, "UTC"), "2026-12-03");
  assert.equal(localDay(evening), "2026-12-02");
  assert.equal(pickToday({}, evening), "2026-12-02");
  assert.equal(pickToday({ tz: "UTC" }, evening), "2026-12-03");
  assert.equal(pickToday({ tz: "Asia/Tokyo" }, evening), "2026-12-03");
  assert.throws(() => pickToday({ tz: "Mars/Base" }, evening), /not a time zone name/);
  const bad = makeIo(standardWorld());
  assert.equal(await main(["search", "--keywords", "x", "--tz", "Mars/Base"], bad.io), 2);
  assert.match(bad.err(), /--tz: "Mars\/Base" is not a time zone name/);
});

test("a federal bid due today (local) is still listed in the evening; with --tz UTC it is past due", async () => {
  const detail = fixture("sam-detail-bc22c7b8.json");
  detail.data2.solicitation.deadlines.response = "2026-12-02T17:00:00-06:00";
  const search = fixture("sam-search-mixed.json");
  for (const h of search._embedded.results) if (/Bastrop/.test(h.title)) { h.responseDateActual = "2026-12-02T17:00:00-06:00"; h.responseDate = "2026-12-02T23:00:00+00:00"; }
  const world = () => standardWorld({ sam: { generator: search, "cylinder head": search }, samDetail: { bc22c7b8: detail, "632d9ba5": fixture("sam-detail-632d9ba5.json") } });
  const now = () => Date.parse("2026-12-03T02:00:00Z");
  const local = makeIo(world(), { now });
  await main(["search", "--keywords", "generator", "--sources", "sam", "--json"], local.io);
  assert.ok(JSON.parse(local.out()).rows.some((r) => /Bastrop/.test(r.title)), "due today in Texas time, still open");
  const utc = makeIo(world(), { now });
  await main(["search", "--keywords", "generator", "--sources", "sam", "--json", "--tz", "UTC"], utc.io);
  assert.ok(!JSON.parse(utc.out()).rows.some((r) => /Bastrop/.test(r.title)), "past due when 'today' is the UTC date");
  const w = makeIo(world(), { now });
  await main(["watch", "--keywords", "generator", "--sources", "sam", "--state", join(tmpDir(), "s.json"), "--json"], w.io);
  assert.ok(JSON.parse(w.out()).closing_in_7_days.some((r) => /Bastrop/.test(r.title)), "closing-soon uses local today too");
});

test("watch: a portal that first answers on a later run is a labelled first check, and is not posted to Teams as new", async () => {
  const state = join(tmpDir(), "s.json");
  const posts = [];
  const teamsFetchImpl = async (url, init) => { posts.push(JSON.parse(init.body)); return res("", { status: 202 }); };
  const env = { GOV_BIDS_TEAMS_WEBHOOK: "https://example.test/hook" };
  // first run: the Ride Metro portal is rate limited and does not answer
  const first = makeIo(standardWorld({ bonfire: { harriscountytx: fixture("bonfire-harriscountytx.json"), ridemetro: () => res("", { status: 429 }) } }), { backoffMs: 1 });
  assert.equal(await main(["watch", "--keywords", KW, "--state", state, "--sources", "bonfire", "--bonfire-orgs", "harriscountytx,ridemetro"], first.io), 0);
  const saved = JSON.parse(await readFile(state, "utf8"));
  assert.ok(saved.sources.includes("bonfire:harriscountytx") && !saved.sources.includes("bonfire:ridemetro"));
  // second run: both answer; ridemetro's whole list is a first check
  const second = makeIo(standardWorld(), { teamsFetchImpl, env });
  assert.equal(await main(["watch", "--keywords", KW, "--state", state, "--sources", "bonfire", "--bonfire-orgs", "harriscountytx,ridemetro"], second.io), 0);
  assert.match(second.out(), /0 new bids since the last check/);
  assert.match(second.out(), /First check for Bonfire portal ridemetro: this is the first time it answered, so the 1 bid already open is listed once below/);
  assert.match(second.out(), /== First check: already open at Bonfire portal ridemetro \(1\) ==/);
  assert.equal(posts.length, 0, "first-check bids are not posted to Teams as new");
  const js = makeIo(standardWorld(), { env: {} });
  await main(["watch", "--keywords", KW, "--state", state, "--sources", "bonfire", "--bonfire-orgs", "harriscountytx,ridemetro", "--json"], js.io);
  const body = JSON.parse(js.out());
  assert.deepEqual(body.first_check_for, [], "the third run is ordinary");
  assert.equal(body.new_count, 0);
});
