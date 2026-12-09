// Regression tests for the grokbot bug-fix pass (create --section, strict delete resolution, section refetch,
// nudgeRenderer policy gate, send --wait anchoring, and timeouts). Everything runs against stubs: _isolate.js points the
// app-support dir at an empty temp dir, so no test can reach the live host, the Cursor control plane, or real settings.
import "./_isolate.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Cdp, CdpError, MAX_TIMER_MS, SLOW_CALL_TIMEOUT_MS } from "../src/cdp.js";
import { Gateway } from "../src/gateway.js";
import { resolveAgent, resolveMany } from "../src/agents.js";
import { WAIT_TRANSCRIPT_WINDOW, entriesSince, nudgeDeps, run, setCursorForTests, setGatewayForTests } from "../src/cli.js";

// ---------------------------------------------------------------- helpers
const A1 = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A2 = "abcd2222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const A3 = "33333333-cccc-4ccc-8ccc-cccccccccccc";

function mockGateway({ roster = [], sections = [], createResult = { id: "new-agent" }, transcript = [], withCursor = false } = {}) {
  const calls = [];
  let secs = sections;
  const live = roster.map((a) => a.id);
  const gw = {
    calls,
    // Stub control plane (agents delete goes through it); absent unless a test asks, so send falls back to the gateway.
    cursorClient: withCursor
      ? {
          async deleteAgent(id) { calls.push(["deleteAgent", id]); live.splice(live.indexOf(id), 1); return {}; },
          async listAgents() { return { agents: live.map((agentId) => ({ agentId })), slackConnections: [], truncated: false }; },
        }
      : null,
    async listAgents() { return roster; },
    async getSections() { calls.push(["getSections"]); return typeof secs === "function" ? secs() : secs; },
    async setSections(next) { calls.push(["setSections", next]); return next; },
    async createAgent(p) { calls.push(["createAgent", p]); return createResult; },
    async deleteAgents(ids) { calls.push(["deleteAgents", ids]); return { ok: true }; },
    async sendPrompt(id, prompt) { calls.push(["sendPrompt", id, prompt]); return { accepted: true, clientNonce: "n", sentAt: Date.now() }; },
    async transcriptTail(id, limit) { calls.push(["transcriptTail", id, limit]); return transcript; },
    async health() { return { ok: true }; },
  };
  return gw;
}

async function runCli(gw, ...args) {
  setGatewayForTests(gw);
  setCursorForTests(gw.cursorClient ?? null);
  const buf = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (s) => (buf.push(String(s)), true);
  process.stderr.write = () => true;
  try {
    await run(["node", "grokbot", "--json", ...args]);
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    setGatewayForTests(null);
    setCursorForTests(null);
  }
  // The test runner's own reporter may write to stdout while it is patched; keep only our JSON payloads.
  return buf.filter((c) => /^[\[{]/.test(c)).join("");
}

// ---------------------------------------------------------------- fix 1: agents create --section
test("create --section validates the section BEFORE createAgent", async () => {
  const gw = mockGateway({ sections: [{ id: "s1", name: "Swarm", agentIds: [] }] });
  await assert.rejects(runCli(gw, "agents", "create", "Bot", "--section", "Nope"), /No section matches/);
  assert.ok(!gw.calls.some((c) => c[0] === "createAgent"), "no agent may be created for a bad section");
});

test("create --section assigns the new agent and reports the resolved section", async () => {
  const gw = mockGateway({ sections: [{ id: "s1", name: "Swarm", agentIds: [] }] });
  await runCli(gw, "agents", "create", "Bot", "--section", "swarm");
  const set = gw.calls.find((c) => c[0] === "setSections");
  assert.deepEqual(set[1].find((s) => s.id === "s1").agentIds, ["new-agent"]);
});

test("create --section errors (does not claim success) when the create response has no id", async () => {
  const gw = mockGateway({ sections: [{ id: "s1", name: "Swarm", agentIds: [] }], createResult: {} });
  await assert.rejects(runCli(gw, "agents", "create", "Bot", "--section", "Swarm"), /NOT placed in section "Swarm"/);
  assert.ok(!gw.calls.some((c) => c[0] === "setSections"));
});

test("create routes through the control plane under operator policy and never calls the gateway createAgent", async () => {
  const gw = mockGateway({ sections: [{ id: "s1", name: "Swarm", agentIds: [] }] });
  const created = [];
  gw.cursorClient = { async createAgent(p) { created.push(p); return { id: "uuid-1", agentId: "uuid-1", serverId: "42" }; } };
  const out = await withEnv({ GROKBOT_POLICY: "operator" }, () => runCli(gw, "agents", "create", "Bot", "--no-intro", "--section", "swarm"));
  assert.equal(created.length, 1);
  assert.equal(created[0].name, "Bot");
  assert.equal(created[0].isIntroductionSuppressed, true);
  assert.ok(!gw.calls.some((c) => c[0] === "createAgent"), "gateway createAgent must not be used");
  assert.equal(JSON.parse(out).id, "uuid-1");
  assert.deepEqual(gw.calls.find((c) => c[0] === "setSections")[1].find((s) => s.id === "s1").agentIds, ["uuid-1"], "--section uses the UUID");
});

test("create falls back to the gateway under agent (box) policy even with a Cursor client present", async () => {
  const gw = mockGateway();
  const created = [];
  gw.cursorClient = { async createAgent(p) { created.push(p); return { id: "nope" }; } };
  await withEnv({ GROKBOT_POLICY: "agent" }, () => runCli(gw, "agents", "create", "Bot"));
  assert.equal(created.length, 0);
  assert.ok(gw.calls.some((c) => c[0] === "createAgent"));
});

// ---------------------------------------------------------------- fix 2: resolveAgent precedence + strict
const roster = [
  { id: A1, name: "Researcher" },
  { id: A2, name: "Writer" },
  { id: A3, name: "abcd" }, // name collides with A2's id prefix
];

test("exact name beats id-prefix match; full id beats everything", () => {
  assert.equal(resolveAgent(roster, "abcd").id, A3, "exact name wins over id prefix");
  assert.equal(resolveAgent(roster, A2).id, A2);
  assert.equal(resolveAgent(roster, "abcd2222").id, A2, "non-colliding prefix still works in loose mode");
});

test("strict mode: full id or exact name only", () => {
  assert.equal(resolveAgent(roster, A1, { strict: true }).id, A1);
  assert.equal(resolveAgent(roster, "writer", { strict: true }).id, A2);
  assert.throws(() => resolveAgent(roster, "1111", { strict: true }), /exact id or name/);
  assert.throws(() => resolveAgent(roster, "abcd2222", { strict: true }), /exact id or name/);
  assert.throws(() => resolveAgent(roster, "Writ", { strict: true }), /exact id or name/);
  assert.throws(() => resolveMany(roster, [A1, "1111"], { strict: true }), /exact id or name/);
});

test("agents delete refuses an id prefix and deletes nothing", async () => {
  const gw = mockGateway({ roster, withCursor: true });
  await assert.rejects(runCli(gw, "agents", "delete", "1111", "--yes"), /exact id or name/);
  assert.ok(!gw.calls.some((c) => c[0] === "deleteAgent" || c[0] === "deleteAgents"));
});

test("agents delete --ids-file refuses prefixes too", async () => {
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const f = join(mkdtempSync(join(tmpdir(), "grokbot-")), "ids.txt");
  writeFileSync(f, `${A1}\n3333\n`);
  const gw = mockGateway({ roster, withCursor: true });
  await assert.rejects(runCli(gw, "agents", "delete", "--ids-file", f, "--yes", "--confirm-count", "2"), /exact id or name/);
  assert.ok(!gw.calls.some((c) => c[0] === "deleteAgent" || c[0] === "deleteAgents"));
});

test("agents delete accepts full id and exact name", async () => {
  const gw = mockGateway({ roster, withCursor: true });
  await runCli(gw, "agents", "delete", A1, "Writer", "--yes", "--confirm-count", "2");
  assert.deepEqual(gw.calls.filter((c) => c[0] === "deleteAgent").map((c) => c[1]), [A1, A2]);
});

// ---------------------------------------------------------------- fix 3: refetch sections before cleanup write
test("agents delete refetches sections right before the cleanup write", async () => {
  let n = 0;
  const stale = [{ id: "s1", name: "S", agentIds: [A1] }];
  const fresh = [{ id: "s1", name: "S", agentIds: [A1] }, { id: "s2", name: "Added meanwhile", agentIds: [A3] }];
  const gw = mockGateway({ roster, sections: () => (++n === 1 ? stale : fresh), withCursor: true });
  await runCli(gw, "agents", "delete", A1, "--yes", "--section", "S");
  const write = gw.calls.find((c) => c[0] === "setSections");
  assert.ok(write, "cleanup write happened");
  const idx = (name) => gw.calls.findIndex((c) => c[0] === name);
  assert.ok(gw.calls.findLastIndex((c) => c[0] === "getSections") > idx("deleteAgent"), "getSections called after the delete");
  assert.deepEqual(write[1].map((s) => s.id), ["s1", "s2"], "concurrently-added section survives the write");
  assert.deepEqual(write[1].find((s) => s.id === "s1").agentIds, []);
  assert.deepEqual(write[1].find((s) => s.id === "s2").agentIds, [A3]);
});

// ---------------------------------------------------------------- fix 4: nudgeRenderer policy gate
async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
  }
}

test("nudgeRenderer is skipped under agent policy, runs under operator policy", async () => {
  const orig = { ...nudgeDeps };
  let probes = 0;
  nudgeDeps.appState = async () => (probes++, { cdpReachable: false });
  try {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const audit = join(mkdtempSync(join(tmpdir(), "grokbot-")), "audit.jsonl");
    const sections = () => [{ id: "s1", name: "S", agentIds: [] }];
    await withEnv({ GROKBOT_POLICY: "agent", GROKBOT_AUDIT_LOG: audit }, () => runCli(mockGateway({ sections }), "sections", "rename", "S", "T"));
    assert.equal(probes, 0, "no CDP probe under agent policy");
    await withEnv({ GROKBOT_POLICY: "operator" }, () => runCli(mockGateway({ sections }), "sections", "rename", "S", "T"));
    assert.equal(probes, 1, "operator policy still nudges");
  } finally {
    Object.assign(nudgeDeps, orig);
  }
});

// ---------------------------------------------------------------- fix 5: timeouts
test("gateway.health times out instead of hanging", async () => {
  const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const gw = new Gateway({ baseUrl: "https://host", token: "T", headers: {} }, { fetchImpl, timeoutMs: 20 });
  await assert.rejects(gw.health(), (e) => e.name === "GatewayError" && /health: timed out after 20ms/.test(e.message));
});

test("gateway.health still returns the parsed body and still surfaces HTTP errors", async () => {
  const ok = new Gateway({ baseUrl: "https://host", token: "T", headers: {} }, { fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"ok":true}' }) });
  assert.deepEqual(await ok.health(), { ok: true });
  const bad = new Gateway({ baseUrl: "https://host", token: "T", headers: {} }, { fetchImpl: async () => ({ ok: false, status: 503, text: async () => "down" }) });
  await assert.rejects(bad.health(), (e) => e.status === 503 && /health failed: 503/.test(e.message));
});

function fakeWs() {
  return { sent: [], send(d) { this.sent.push(JSON.parse(d)); }, close() { this.onclose?.(); } };
}

test("Cdp.send times out", async () => {
  const cdp = new Cdp(fakeWs(), { timeoutMs: 20 });
  await assert.rejects(cdp.send("Runtime.evaluate"), (e) => e instanceof CdpError && /timed out after 20ms/.test(e.message));
  assert.equal(cdp.pending.size, 0);
});

test("Cdp.send rejects pending calls when the socket closes or errors, and refuses new ones", async () => {
  const ws = fakeWs();
  const cdp = new Cdp(ws, { timeoutMs: 5000 });
  const p1 = cdp.send("A");
  const p2 = cdp.send("B");
  ws.onclose();
  await assert.rejects(p1, /websocket closed/);
  await assert.rejects(p2, /websocket closed/);
  await assert.rejects(cdp.send("C"), /closed/);

  const ws2 = fakeWs();
  const cdp2 = new Cdp(ws2, { timeoutMs: 5000 });
  const p3 = cdp2.send("D");
  ws2.onerror({ message: "boom" });
  await assert.rejects(p3, /websocket error: boom/);
});

test("Cdp.send still resolves normal replies and CDP error replies", async () => {
  const ws = fakeWs();
  const cdp = new Cdp(ws);
  const ok = cdp.send("A");
  ws.onmessage({ data: JSON.stringify({ id: 1, result: { v: 1 } }) });
  assert.deepEqual(await ok, { v: 1 });
  const bad = cdp.send("B");
  ws.onmessage({ data: JSON.stringify({ id: 2, error: { message: "nope" } }) });
  await assert.rejects(bad, /B: nope/);
});

test("send --wait rejects a non-positive or non-numeric --timeout before sending", async () => {
  for (const bad of ["0", "-5", "abc", ""]) {
    const gw = mockGateway({ roster });
    await assert.rejects(runCli(gw, "agents", "send", A1, "hi", "--wait", "--timeout", bad), /--timeout must be a positive number/, `timeout=${JSON.stringify(bad)}`);
    assert.ok(!gw.calls.some((c) => c[0] === "sendPrompt"), "must not send when --timeout is invalid");
  }
});

test("send --wait fetches a wide transcript window and keeps entries since the sent message", async () => {
  const now = Date.now();
  const transcript = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: `old${i}`, role: "assistant", text: `old ${i}`, createdAt: now - 3_600_000 })),
    { id: "u", role: "user", text: "hi", createdAt: now },
    ...Array.from({ length: 12 }, (_, i) => ({ id: `tool${i}`, role: "tool", text: `tool ${i}`, createdAt: now + i })),
    { id: "reply", role: "assistant", text: "the reply", createdAt: now + 100 },
  ];
  const gw = mockGateway({ roster, transcript });
  // Agent never starts running -> send --wait gives up after 20s unless sentAt is old; use a stubbed sentAt far in the past.
  gw.sendPrompt = async (id, prompt) => ({ accepted: true, clientNonce: "n", sentAt: now - 1000 - 25_000 });
  const output = JSON.parse(await runCli(gw, "agents", "send", A1, "hi", "--wait", "--timeout", "5"));
  const req = gw.calls.find((c) => c[0] === "transcriptTail");
  assert.equal(req[2], WAIT_TRANSCRIPT_WINDOW);
  assert.ok(WAIT_TRANSCRIPT_WINDOW > 6);
  assert.ok(output.tail.some((e) => e.id === "reply"), "reply found even though 12 tool entries sit between");
  assert.ok(!output.tail.some((e) => e.id === "old0"), "pre-send history excluded");
});

test("entriesSince: timestamp filter, fallback without timestamps", () => {
  const e = [{ id: 1, createdAt: 100 }, { id: 2, createdAt: 10_000 }, { id: 3, createdAt: 10_001 }];
  assert.deepEqual(entriesSince(e, 10_000).map((x) => x.id), [2, 3]);
  const noTs = Array.from({ length: 30 }, (_, i) => ({ id: i }));
  assert.equal(entriesSince(noTs, 10_000).length, 20);
  assert.deepEqual(entriesSince([{ id: 1, createdAt: 100 }], 10_000).map((x) => x.id), [1], "nothing newer: fall back rather than return empty");
});

// ---------------------------------------------------------------- Mac fixes: send --wait anchor + CDP timeouts
test("entriesSince anchors on the user entry matching the prompt, ignoring clock skew", () => {
  const skewed = Date.now() + 3_600_000; // host clock an hour ahead
  const e = [
    { id: "old", role: "assistant", text: "earlier", createdAt: skewed - 5000 },
    { id: "u", role: "user", text: "do the thing", createdAt: skewed },
    { id: "t1", role: "tool", text: "tool" }, // untimestamped
    { id: "r", role: "assistant", text: "done" },
  ];
  assert.deepEqual(entriesSince(e, Date.now(), { prompt: "do the thing" }).map((x) => x.id), ["u", "t1", "r"]);
  // A host clock far behind the local one makes a timestamped text match look stale; the entry id / nonce anchors stay exact.
  const behind = e.map((x) => (x.createdAt ? { ...x, createdAt: 1000 } : x));
  assert.deepEqual(entriesSince(behind, Date.now(), { prompt: "do the thing", entryIds: ["u"] }).map((x) => x.id), ["u", "t1", "r"], "host clock far behind, anchored by id");
});

test("entriesSince does not anchor a repeated prompt on an older turn", () => {
  const sentAt = 1_000_000;
  const e = [
    { id: "u1", role: "user", text: "ping", createdAt: sentAt - 600_000 },
    { id: "r1", role: "assistant", text: "pong", createdAt: sentAt - 599_000 },
    { id: "r2", role: "assistant", text: "fresh", createdAt: sentAt + 500 },
  ];
  // The new send is not in the window yet: the stale "ping" must not anchor, so only the post-send entry is returned.
  assert.deepEqual(entriesSince(e, sentAt, { prompt: "ping" }).map((x) => x.id), ["r2"]);
  // Once the new send appears it anchors, within the 2s slack of sentAt.
  const withNew = [...e.slice(0, 2), { id: "u2", role: "user", text: "ping", createdAt: sentAt - 1500 }, e[2]];
  assert.deepEqual(entriesSince(withNew, sentAt, { prompt: "ping" }).map((x) => x.id), ["u2", "r2"]);
  // An untimestamped matching entry is still accepted.
  const untimed = [{ id: "u0", role: "user", text: "ping" }, { id: "r0", role: "assistant", text: "pong" }];
  assert.deepEqual(entriesSince(untimed, sentAt, { prompt: "ping" }).map((x) => x.id), ["u0", "r0"]);
});

test("entriesSince recognises user entries marked by kind or type", () => {
  const byKind = [{ id: "u", kind: "user", text: "ping" }, { id: "a", kind: "assistant", text: "ping" }, { id: "r", kind: "assistant", text: "pong" }];
  assert.deepEqual(entriesSince(byKind, 0, { prompt: "ping" }).map((x) => x.id), ["u", "a", "r"], "an assistant echo of the prompt is not a user entry");
  const byType = [{ id: "u", type: "user", text: "ping" }, { id: "t", type: "tool", text: "ping" }, { id: "r", type: "assistant", text: "pong" }];
  assert.deepEqual(entriesSince(byType, 0, { prompt: "ping" }).map((x) => x.id), ["u", "t", "r"]);
});

test("Cdp.send clamps timeouts above the setTimeout limit instead of firing immediately", async () => {
  assert.equal(MAX_TIMER_MS, 2 ** 31 - 1);
  const realSet = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => (delays.push(ms), realSet(fn, 5, ...rest));
  try {
    const cdp = new Cdp(fakeWs(), { timeoutMs: 30_000 });
    await assert.rejects(cdp.send("A", {}, { timeoutMs: 10 ** 12 }), /timed out after 2147483647ms/);
    await assert.rejects(cdp.send("B", {}, { timeoutMs: 2 ** 31 }), /timed out after 2147483647ms/);
  } finally {
    globalThis.setTimeout = realSet;
  }
  assert.ok(delays.every((d) => d <= MAX_TIMER_MS), "no delay above the setTimeout limit");
  assert.equal(delays.filter((d) => d === MAX_TIMER_MS).length, 2);
});

test("cdp eval/call reject a --timeout above the setTimeout limit", async () => {
  for (const cmd of [["cdp", "eval", "1"], ["cdp", "desktop", "app.x"]]) {
    await assert.rejects(runCli(mockGateway({ roster }), ...cmd, "--timeout", "3000000"), /--timeout is too large/, cmd.join(" "));
  }
});
