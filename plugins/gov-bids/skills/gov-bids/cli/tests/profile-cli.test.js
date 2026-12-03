import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { makeIo, standardWorld, tmpDir } from "./helpers.js";

test("--profile: bids get a tier, Core is listed before Adjacent, excluded titles are dropped, --keywords-only runs stay all core", async () => {
  const file = join(tmpDir(), "profile.json");
  await writeFile(file, JSON.stringify({ name: "demo", core: ["irrigation"], adjacent: ["laboratory", "janitorial"], exclude: ["parking"], exclude_agency: ["retirement"] }));
  const t = makeIo(standardWorld());
  assert.equal(await main(["search", "--profile", file, "--limit", "0"], t.io), 0);
  const out = t.out();
  assert.match(out, /== Core \(1\) ==/);
  assert.match(out, /== Adjacent \(partner\/sub or confirm capability\) \(3\) ==/);
  assert.ok(out.indexOf("== Core") < out.indexOf("== Adjacent"));
  assert.match(out, /1\. \[bonfire\] ITB - Irrigation Parts/);
  assert.match(out, /\[esbd\] \[adjacent\] Janitorial Services – Seed Lab/);
  assert.doesNotMatch(out, /Parking Operations Janitorial/, "an exclude term drops a bid with no core hit");
  assert.match(out, /matched: irrigation \(title\)/);
  const j = makeIo(standardWorld());
  await main(["search", "--profile", file, "--json", "--limit", "0"], j.io);
  const body = JSON.parse(j.out());
  assert.deepEqual(body.by_tier, { core: 1, adjacent: 3 });
  assert.deepEqual(body.rows.map((r) => r.tier), ["core", "adjacent", "adjacent", "adjacent"]);
  assert.equal(body.profile, "demo");
  const plain = makeIo(standardWorld());
  await main(["search", "--keywords", "janitorial", "--json"], plain.io);
  assert.ok(JSON.parse(plain.out()).rows.every((r) => r.tier === "core"));
  const text = makeIo(standardWorld());
  await main(["search", "--keywords", "janitorial"], text.io);
  assert.doesNotMatch(text.out(), /== Core/, "no headings without a profile");
});

test("--profile also drives watch, and a bad profile is a usage error", async () => {
  const dir = tmpDir();
  const file = join(dir, "profile.json");
  await writeFile(file, JSON.stringify({ core: ["irrigation"], adjacent: ["laboratory"] }));
  const w = makeIo(standardWorld());
  assert.equal(await main(["watch", "--profile", file, "--state", join(dir, "s.json"), "--json"], w.io), 0);
  const body = JSON.parse(w.out());
  assert.deepEqual(body.by_tier, { core: 1, adjacent: 1 });
  assert.deepEqual(body.new.map((r) => r.tier), ["core", "adjacent"]);
  await writeFile(join(dir, "bad.json"), "{nope");
  const bad = makeIo(standardWorld());
  assert.equal(await main(["search", "--profile", join(dir, "bad.json")], bad.io), 2);
  assert.match(bad.err(), /not valid JSON/);
  assert.equal(await main(["search", "--profile", join(dir, "none.json")], makeIo(standardWorld()).io), 2);
});
