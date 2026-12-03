import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { STATE_VERSION, StateError, closingSoon, diff, loadState, saveState } from "../src/watch.js";
import { parseListResponse } from "../src/esbd.js";
import { makeBid } from "../src/util.js";
import { fixture, tmpDir } from "./helpers.js";

const rows = () => parseListResponse(fixture("open-page1.json")).rows;
const sam = (id, due = "2026-12-20") => makeBid({ source: "sam", key: `sam:${id}`, id, title: `Federal ${id}`, due });

test("first run is a baseline: everything is new, and the checked sources are remembered", () => {
  const d = diff({ prev: null, rows: rows(), today: "2026-12-02", checked: ["esbd"] });
  assert.equal(d.baseline, true);
  assert.equal(d.fresh.length, 6);
  assert.equal(Object.keys(d.state.seen).length, 6);
  assert.equal(d.state.version, STATE_VERSION);
  assert.deepEqual(d.state.sources, ["esbd"]);
  assert.ok(Object.keys(d.state.seen).every((k) => k.startsWith("esbd:")), "keys are per source");
});

test("second run with no changes reports zero new", () => {
  const first = diff({ prev: null, rows: rows(), today: "2026-12-02", checked: ["esbd"] });
  const second = diff({ prev: first.state, rows: rows(), today: "2026-12-03", checked: ["esbd"] });
  assert.equal(second.baseline, false);
  assert.equal(second.fresh.length, 0);
  assert.deepEqual(second.firstFor, []);
});

test("only genuinely new bids are reported; an addendum on a seen one is not", () => {
  const first = diff({ prev: null, rows: rows(), today: "2026-12-02", checked: ["esbd"] });
  const next = rows();
  next[0] = { ...next[0], status: "Addendum Posted" };
  next.push({ ...next[1], id: "NEW-1", key: "esbd:999001", title: "A brand new bid" });
  const d = diff({ prev: first.state, rows: next, today: "2026-12-03", checked: ["esbd"] });
  assert.deepEqual(d.fresh.map((r) => r.id), ["NEW-1"]);
  assert.equal(d.state.seen["esbd:999001"].first_seen, "2026-12-03");
});

test("a source added later gets its own first check, without disturbing the others", () => {
  const first = diff({ prev: null, rows: rows(), today: "2026-12-02", checked: ["esbd"] });
  const d = diff({ prev: first.state, rows: [...rows(), sam("A"), sam("B")], today: "2026-12-03", checked: ["esbd", "sam"] });
  assert.deepEqual(d.firstFor, ["sam"]);
  assert.deepEqual(d.fresh.map((r) => r.id), ["A", "B"]);
  assert.deepEqual(d.state.sources, ["esbd", "sam"]);
});

test("a source that did not answer keeps its remembered bids, so they are not reported again when it comes back", () => {
  const all = [...rows(), sam("A")];
  const first = diff({ prev: null, rows: all, today: "2026-12-02", checked: ["esbd", "sam"] });
  const down = diff({ prev: first.state, rows: rows(), today: "2026-12-03", checked: ["esbd"] });
  assert.ok(down.state.seen["sam:A"], "still remembered");
  assert.deepEqual(down.state.sources, ["esbd", "sam"]);
  const back = diff({ prev: down.state, rows: all, today: "2026-12-04", checked: ["esbd", "sam"] });
  assert.equal(back.fresh.length, 0);
});

test("a seen bid that drops out of the results stays remembered until 120 days after its due date", () => {
  const first = diff({ prev: null, rows: rows(), today: "2026-12-02", checked: ["esbd"] });
  const gone = diff({ prev: first.state, rows: [], today: "2026-12-10", checked: ["esbd"] });
  assert.equal(Object.keys(gone.state.seen).length, 6);
  const later = diff({ prev: first.state, rows: [], today: "2030-01-01", checked: ["esbd"] });
  assert.equal(Object.keys(later.state.seen).length, 0);
});

test("closingSoon lists bids due in the next 7 days, soonest first, new or not", () => {
  const rs = [sam("late", "2026-12-20"), sam("today", "2026-12-02"), sam("past", "2026-12-01"), sam("edge", "2026-12-09"), sam("over", "2026-12-10"), sam("none", ""), sam("soon", "2026-12-04")];
  assert.deepEqual(closingSoon(rs, "2026-12-02", 7).map((r) => r.id), ["today", "soon", "edge"]);
});

test("state round-trips through a file, written atomically", async () => {
  const dir = tmpDir();
  const p = join(dir, "nested", "state.json");
  assert.equal(await loadState(p), null);
  const d = diff({ prev: null, rows: rows(), today: "2026-12-02", checked: ["esbd"] });
  await saveState(p, d.state);
  assert.deepEqual(await loadState(p), d.state);
  assert.equal(JSON.parse(await readFile(p, "utf8")).version, 1);
});

test("a corrupt or foreign state file is a clear error, never a silent reset", async () => {
  const dir = tmpDir();
  const p = join(dir, "state.json");
  await writeFile(p, "{not json");
  await assert.rejects(loadState(p), StateError);
  await writeFile(p, JSON.stringify({ hello: 1 }));
  await assert.rejects(loadState(p), /not a gov-bids state file/);
});
