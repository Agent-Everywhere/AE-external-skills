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
  assert.deepEqual(d.fresh, [], "the first list of a new source is not reported as new");
  assert.deepEqual(d.firstRows.map((r) => r.id), ["A", "B"]);
  assert.ok(d.state.seen["sam:A"] && d.state.seen["sam:B"], "but it is remembered");
  assert.deepEqual(d.state.sources, ["esbd", "sam"]);
});

const bf = (org, id, due = "2026-12-20") => makeBid({ source: "bonfire", key: `bonfire:${org}:${id}`, id, title: `Bonfire ${org} ${id}`, due });

test("a Bonfire portal that never answered gets its own first check, while the others report only new bids", () => {
  const first = diff({ prev: null, rows: [bf("dart", "1")], today: "2026-12-02", checked: ["bonfire", "bonfire:dart"] });
  assert.deepEqual(first.state.sources, ["bonfire", "bonfire:dart"]);
  // next run: dart has one new bid; ridemetro answers for the first time with its whole list
  const d = diff({ prev: first.state, rows: [bf("dart", "1"), bf("dart", "2"), bf("ridemetro", "10"), bf("ridemetro", "11")], today: "2026-12-03", checked: ["bonfire", "bonfire:dart", "bonfire:ridemetro"] });
  assert.deepEqual(d.firstFor, ["bonfire:ridemetro"]);
  assert.deepEqual(d.fresh.map((r) => r.id), ["2"]);
  assert.deepEqual(d.firstRows.map((r) => r.id), ["10", "11"]);
  assert.deepEqual(d.state.sources, ["bonfire", "bonfire:dart", "bonfire:ridemetro"]);
  assert.ok(d.state.seen["bonfire:ridemetro:10"]);
  // and the run after that, ridemetro is an ordinary portal
  const e = diff({ prev: d.state, rows: [bf("dart", "1"), bf("dart", "2"), bf("ridemetro", "10"), bf("ridemetro", "11"), bf("ridemetro", "12")], today: "2026-12-04", checked: ["bonfire", "bonfire:dart", "bonfire:ridemetro"] });
  assert.deepEqual(e.firstFor, []);
  assert.deepEqual(e.fresh.map((r) => r.id), ["12"]);
});

test("a portal skipped on the first run (rate limited) is a first check when it finally answers", () => {
  const first = diff({ prev: null, rows: [bf("dart", "1")], today: "2026-12-02", checked: ["bonfire", "bonfire:dart"] });
  assert.ok(!first.state.sources.includes("bonfire:ridemetro"));
  const d = diff({ prev: first.state, rows: [bf("dart", "1"), bf("ridemetro", "10")], today: "2026-12-03", checked: ["bonfire", "bonfire:dart", "bonfire:ridemetro"] });
  assert.deepEqual(d.firstFor, ["bonfire:ridemetro"]);
  assert.equal(d.fresh.length, 0);
});

test("a state file from before portals were tracked does not turn every portal into a first check", () => {
  const old = { version: STATE_VERSION, updated: "2026-12-01", sources: ["bonfire"], seen: { "bonfire:dart:1": { source: "bonfire", id: "1", title: "t", due: "2026-12-20", first_seen: "2026-12-01" } } };
  const d = diff({ prev: old, rows: [bf("dart", "1"), bf("dart", "2")], today: "2026-12-03", checked: ["bonfire", "bonfire:dart"] });
  assert.deepEqual(d.firstFor, []);
  assert.deepEqual(d.fresh.map((r) => r.id), ["2"]);
  assert.ok(d.state.sources.includes("bonfire:dart"));
});

test("a new Bonfire source lists itself once in firstFor, not once per portal", () => {
  const first = diff({ prev: null, rows: [], today: "2026-12-02", checked: ["esbd"] });
  const d = diff({ prev: first.state, rows: [bf("dart", "1"), bf("ridemetro", "2")], today: "2026-12-03", checked: ["esbd", "bonfire", "bonfire:dart", "bonfire:ridemetro"] });
  assert.deepEqual(d.firstFor, ["bonfire"]);
  assert.equal(d.fresh.length, 0);
  assert.equal(d.firstRows.length, 2);
});

test("seen bids with no due date are forgotten 120 days after they were first seen, once gone from the results", () => {
  const nodue = (id) => makeBid({ source: "esbd", key: `esbd:${id}`, id, title: `No due ${id}`, due: "" });
  const first = diff({ prev: null, rows: [nodue("1")], today: "2026-12-02", checked: ["esbd"] });
  const soon = diff({ prev: first.state, rows: [], today: "2027-03-01", checked: ["esbd"] }); // 89 days
  assert.ok(soon.state.seen["esbd:1"], "still remembered");
  const later = diff({ prev: first.state, rows: [], today: "2027-04-15", checked: ["esbd"] }); // 134 days
  assert.equal(later.state.seen["esbd:1"], undefined, "forgotten");
  const stillListed = diff({ prev: first.state, rows: [nodue("1")], today: "2027-04-15", checked: ["esbd"] });
  assert.ok(stillListed.state.seen["esbd:1"], "kept while the bid is still in the results");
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
