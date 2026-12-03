import test from "node:test";
import assert from "node:assert/strict";
import { BACKOFF_429_MS, MIN_INTERVAL_MS, BonfireError, DEFAULT_ORGS, keywordMatches, normalizeProject, parseOrgs, parseSection, searchBonfire } from "../src/bonfire.js";
import { createHttp } from "../src/http.js";
import { fakeClock, fixture, govFetch, res } from "./helpers.js";

const harris = fixture("bonfire-harriscountytx.json");
const ride = fixture("bonfire-ridemetro.json");
const mk = (f) => { const c = fakeClock(); return { c, http: createHttp({ fetchImpl: f, sleep: c.sleep, now: c.now, minIntervalMs: 6000, maxRetries: 0, label: "Bonfire" }) }; };

test("the default portals are the Texas list from the brief", () => {
  assert.deepEqual(DEFAULT_ORGS, ["harriscountytx", "ridemetro", "dallascityhall", "dart", "fortworthtexas", "arlingtontx", "dentoncounty", "dallasisd", "garlandisd", "mesquiteisd", "galvestoncountytx", "fortbendcountytx", "txdot"]);
});

test("a project becomes a bid with the portal's agency name, reference number, close date and link", () => {
  const { projects, departments } = parseSection(ride, "ridemetro");
  const p = projects.find((x) => x.ProjectID === "257077");
  const b = normalizeProject(p, "ridemetro", departments);
  assert.equal(b.source, "bonfire");
  assert.equal(b.key, "bonfire:ridemetro:257077");
  assert.equal(b.id, "IFB 2027000002");
  assert.equal(b.agency, "METRO (Houston)", "the generic Purchasing department is not added");
  assert.equal(b.due, "2026-12-09");
  assert.equal(b.due_time, "20:00");
  assert.equal(b.url, "https://ridemetro.bonfirehub.com/opportunities/257077");
  assert.equal(b.portal_url, "https://ridemetro.bonfirehub.com/portal/?tab=openOpportunities");
  assert.equal(b.posted, "");
});

test("keywords match the project name: every word of the keyword, any order, any case", () => {
  assert.ok(keywordMatches("ITB - Irrigation Parts and Related Items", "irrigation"));
  assert.ok(keywordMatches("Maintenance of Fleet Vehicles", "fleet maintenance"));
  assert.ok(!keywordMatches("Fleet purchase", "fleet maintenance"));
  assert.ok(!keywordMatches("anything", ""));
  assert.ok(!keywordMatches("Regenerator valve", "generator"), "whole words only");
  assert.ok(keywordMatches("Backup Generators", "generator"), "plurals are fine");
});

test("search fetches each portal once, spaced 6 seconds apart, and keeps matching projects", async () => {
  const f = govFetch({ bonfire: { harriscountytx: harris, ridemetro: ride } });
  const { http, c } = mk(f);
  const t0 = c.t;
  const r = await searchBonfire({ http, keywords: ["irrigation", "laboratory", "fluids"], orgs: ["harriscountytx", "ridemetro"], sleep: c.sleep });
  assert.deepEqual(r.rows.map((b) => b.title).sort(), ["ITB - Irrigation Parts and Related Items for Harris County", "Laboratory Testing and Analysis of Fluids, Gases and Waste Liquids"]);
  assert.deepEqual(r.rows.find((b) => /Laboratory/.test(b.title)).matched, ["laboratory", "fluids"]);
  assert.equal(f.hits.bonfire, 2);
  assert.ok(c.t - t0 >= 6000, "second call waited for the 6 s gap");
  assert.ok(f.calls.every((x) => x.init.method === "GET" && /^https:\/\/[a-z0-9-]+\.bonfirehub\.com\/PublicPortal\/getOpenPublicOpportunitiesSectionData$/.test(x.url)));
});

test("a 429 skips that portal with a warning, waits before the next call, and the run goes on", async () => {
  const f = govFetch({ bonfire: { harriscountytx: () => res("slow down", { status: 429 }), ridemetro: ride } });
  const { http, c } = mk(f);
  const r = await searchBonfire({ http, keywords: ["laboratory"], orgs: ["harriscountytx", "ridemetro"], sleep: c.sleep });
  assert.equal(r.rows.length, 1);
  assert.match(r.meta.warnings[0], /harriscountytx skipped, Bonfire answered 429/);
  assert.deepEqual(r.meta.skipped_orgs, ["harriscountytx"]);
  assert.ok(c.sleeps.includes(BACKOFF_429_MS), "backed off after the 429");
  assert.equal(f.hits.bonfire, 2, "no retry of the 429");
});

test("two 429s in a row skip the remaining portals", async () => {
  const f = govFetch({ bonfire: { harriscountytx: ride, ridemetro: () => res("", { status: 429 }), dallascityhall: () => res("", { status: 429 }), dart: ride } });
  const { http, c } = mk(f);
  const r = await searchBonfire({ http, keywords: ["laboratory"], orgs: ["harriscountytx", "ridemetro", "dallascityhall", "dart", "fortworthtexas"], sleep: c.sleep });
  assert.equal(f.hits.bonfire, 3, "stopped calling after the second 429");
  assert.ok(r.meta.warnings.some((w) => /rate-limited twice in a row; skipped dart, fortworthtexas/.test(w)));
  assert.equal(r.rows.length, 1);
});

test("a portal that answers with an HTML challenge page or an error is skipped; all portals failing is a source error", async () => {
  const f = govFetch({ bonfire: { harriscountytx: () => res("<html>Just a moment...</html>"), ridemetro: ride } });
  const { http, c } = mk(f);
  const r = await searchBonfire({ http, keywords: ["laboratory"], orgs: ["harriscountytx", "ridemetro"], sleep: c.sleep });
  assert.equal(r.rows.length, 1);
  assert.match(r.meta.warnings[0], /harriscountytx skipped: Bonfire sent a reply that is not JSON/);
  const down = govFetch({ bonfire: { harriscountytx: () => res("", { status: 429 }), ridemetro: () => res("", { status: 500 }) } });
  const m = mk(down);
  await assert.rejects(searchBonfire({ http: m.http, keywords: ["x"], orgs: ["harriscountytx", "ridemetro"], sleep: m.c.sleep }), BonfireError);
});

test("a portal reply that says it failed is reported, not treated as an empty list", () => {
  assert.throws(() => parseSection({ success: 0, message: "Denied" }, "x"), /did not return its list \(Denied\)/);
  assert.deepEqual(parseSection({ success: 1, payload: { projects: [] } }, "x").projects, []);
});

test("--bonfire-orgs names must be plain portal names (they become part of a host name)", () => {
  assert.deepEqual(parseOrgs(["HarrisCountyTX", " dart ", "dart"]), ["harriscountytx", "dart"]);
  for (const bad of ["evil.com/x", "a b", "x?y", "http://x", "-x", ""]) {
    if (bad === "") continue;
    assert.throws(() => parseOrgs([bad]), BonfireError, bad);
  }
});

test("with the default portals no rolling 60 s window holds 10 or more Bonfire calls (Cloudflare 429s at about 10 a minute)", () => {
  // Calls are spaced start to start by MIN_INTERVAL_MS, so call i starts at i * MIN_INTERVAL_MS at the earliest.
  const starts = DEFAULT_ORGS.map((_, i) => i * MIN_INTERVAL_MS);
  let worst = 0;
  for (const s of starts) worst = Math.max(worst, starts.filter((t) => t >= s && t < s + 60000).length);
  assert.ok(worst < 10, `worst 60 s window holds ${worst} calls`);
  assert.ok(MIN_INTERVAL_MS >= 7000);
});
