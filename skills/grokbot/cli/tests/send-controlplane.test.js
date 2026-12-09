import "./_isolate.js";
import { captureIo } from "./_io.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProgram, setCursorForTests, setGatewayForTests, setWaitTimingForTests } from "../src/cli.js";
import { decodeTranscriptEntry, resolveControlPlaneAgent } from "../src/agents.js";

process.env.GROKBOT_SECTIONS_SYNC_FILE = join(mkdtempSync(join(tmpdir(), "grokbot-sendcp-snap-")), "default.json");

const HOST = [{ id: "11111111-1111-1111-1111-111111111111", name: "Alpha" }];
const NEW_ID = "081fe7a5-66c3-442d-a026-78a1c9b69662";
const CP_AGENTS = [
  { id: "46414447", legacyAgentId: NEW_ID, agentId: NEW_ID, name: "test-nyc-dob-skill" },
  { id: "1", legacyAgentId: HOST[0].id, agentId: HOST[0].id, name: "Alpha" },
];
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const userEntry = (seq, text, clientNonce) => ({ seq: String(seq), entryKind: "message", entryId: `u${seq}`, body: b64({ kind: "message", id: `u${seq}`, role: "user", content: text, ...(clientNonce ? { clientNonce } : {}) }) });
const replyEntry = (seq, text) => ({ seq: String(seq), entryKind: "send-message", entryId: `r${seq}`, body: b64({ kind: "send-message", id: `r${seq}`, message: { type: "text", content: text }, timestampMs: 1796846631013 }) });

async function withEnv(env, fn) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
  }
}
async function runCli(env, argv) {
  const io = captureIo();
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  let error;
  try {
    await withEnv({ GROKBOT_AUDIT_LOG: join(mkdtempSync(join(tmpdir(), "grokbot-aud-")), "a.jsonl"), ...env }, () => buildProgram().parseAsync(argv, { from: "user" }));
  } catch (e) {
    error = e;
  } finally {
    process.exitCode = prevExit;
    io.restore();
    setGatewayForTests(null);
    setCursorForTests(null);
    setWaitTimingForTests(null);
  }
  return { out: io.out.join(""), err: io.err.join(""), error };
}

/** Control plane mock: a transcript that grows when a message is sent; `log` records the calls in order. */
function cpHarness({ agents = CP_AGENTS, transcript: initial = [userEntry(1, "earlier"), replyEntry(2, "earlier reply")] } = {}) {
  const log = [];
  let transcript = [...initial];
  const cursor = {
    listAgents: async () => (log.push("listAgents"), { agents, truncated: false }),
    sendUserMessage: async (id, text) => {
      log.push(["send", id, text]);
      transcript = [...transcript, userEntry(3, text, "m-1"), replyEntry(4, "pong")];
      return { dispatched: true, mode: "SEND_MODE_ACCEPTED_TEMPORAL", messageId: "m-1" };
    },
    listTranscriptEntries: async (id, { limit, beforeSeq } = {}) => {
      log.push(["transcript", id, limit, beforeSeq ?? null]);
      return [...transcript].sort((a, b) => Number(b.seq) - Number(a.seq)).filter((e) => beforeSeq === undefined || Number(e.seq) < Number(beforeSeq)).slice(0, limit);
    },
  };
  const gw = {
    listAgents: async () => HOST,
    sendPrompt: async () => assert.fail("operator send must not touch sendPrompt"),
    transcriptTail: async () => assert.fail("control-plane agent must not read the host transcript"),
  };
  return { cursor, gw, log };
}

test("resolveControlPlaneAgent: full uuid (agentId or legacyAgentId), exact name ci, no partial/prefix, ambiguity throws", () => {
  assert.deepEqual(resolveControlPlaneAgent(CP_AGENTS, NEW_ID.toUpperCase()), { id: NEW_ID, name: "test-nyc-dob-skill", controlPlane: true });
  assert.equal(resolveControlPlaneAgent([{ legacyAgentId: NEW_ID, name: "x" }], NEW_ID).id, NEW_ID, "legacyAgentId alone addresses the agent");
  assert.equal(resolveControlPlaneAgent([{ id: "46414447", name: "x" }], "x"), null, "a row with no uuid cannot be sent to");
  assert.equal(resolveControlPlaneAgent([{ agentId: NEW_ID, legacyAgentId: NEW_ID, name: "x" }], NEW_ID).id, NEW_ID);
  assert.equal(resolveControlPlaneAgent(CP_AGENTS, "Test-NYC-DOB-Skill").id, NEW_ID);
  assert.equal(resolveControlPlaneAgent(CP_AGENTS, "test-nyc"), null, "no partial name");
  assert.equal(resolveControlPlaneAgent(CP_AGENTS, NEW_ID.slice(0, 8)), null, "no id prefix");
  const dup = [{ agentId: "a".repeat(8) + "-0000-0000-0000-000000000000", name: "Same" }, { agentId: "b".repeat(8) + "-0000-0000-0000-000000000000", name: "same" }];
  assert.throws(() => resolveControlPlaneAgent(dup, "same"), /matches 2 agents/);
});

test("decodeTranscriptEntry: base64 body flattened with seq, entryId and createdAt", () => {
  const e = decodeTranscriptEntry(replyEntry(7, "hi"));
  assert.equal(e.seq, 7);
  assert.equal(e.entryId, "r7");
  assert.equal(e.kind, "send-message");
  assert.equal(e.message.content, "hi");
  assert.equal(e.createdAt, 1796846631013);
  assert.equal(decodeTranscriptEntry({ seq: "3", entryKind: "x", body: "!!notjson" }).kind, "x");
});

test("agents send <uuid>: host roster miss -> control-plane resolve -> send through the control plane", async () => {
  const h = cpHarness();
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", NEW_ID, "Reply", "with", "pong"]);
  assert.equal(r.error, undefined, r.err);
  assert.deepEqual(h.log.filter((x) => x[0] === "send"), [["send", NEW_ID, "Reply with pong"]]);
  assert.equal(JSON.parse(r.out).via, "control-plane");
});

test("agents send <exact name>: resolved from the control-plane list when the host roster misses", async () => {
  const h = cpHarness();
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "send", "TEST-NYC-DOB-SKILL", "hi"]);
  assert.equal(r.error, undefined, r.err);
  assert.deepEqual(h.log.filter((x) => x[0] === "send"), [["send", NEW_ID, "hi"]]);
  assert.match(r.out, /sent to test-nyc-dob-skill \(081fe7a5\) via control-plane dispatched=true/);
});

test("agents send --wait for a control-plane-only agent reads the control-plane transcript and prints the reply", async () => {
  setWaitTimingForTests({ pollMs: 1, settleMs: 0 });
  const h = cpHarness();
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", NEW_ID, "Reply with just the word pong.", "--wait", "--timeout", "30"]);
  assert.equal(r.error, undefined, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.tail.map((e) => e.seq), [3, 4], "our message (found by clientNonce = messageId) and what follows, not the earlier turn");
  assert.equal(res.tail[1].message.content, "pong");
  // human output prints the reply text
  const h2 = cpHarness();
  setGatewayForTests(h2.gw);
  setCursorForTests(h2.cursor);
  setWaitTimingForTests({ pollMs: 1, settleMs: 0 });
  const r2 = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "send", NEW_ID, "ping", "--wait", "--timeout", "30"]);
  assert.match(r2.out, /pong/);
});

test("agents send --wait settles: keeps polling until the transcript is quiet after the first reply", async () => {
  setWaitTimingForTests({ pollMs: 5, settleMs: 40 });
  const h = cpHarness();
  const send = h.cursor.sendUserMessage;
  let extra = false;
  const list = h.cursor.listTranscriptEntries;
  h.cursor.sendUserMessage = async (...a) => (setTimeout(() => (extra = true), 15), send(...a));
  h.cursor.listTranscriptEntries = async (id, o) => {
    const rows = await list(id, o);
    return extra ? [replyEntry(5, "second reply"), ...rows] : rows;
  };
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", NEW_ID, "x", "--wait", "--timeout", "30"]);
  assert.equal(r.error, undefined, r.err);
  assert.deepEqual(JSON.parse(r.out).tail.map((e) => e.seq), [3, 4, 5]);
});

test("agents tail <uuid> falls back to the control-plane transcript for an agent the host roster lacks", async () => {
  const h = cpHarness();
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "tail", NEW_ID, "-n", "10"]);
  assert.equal(r.error, undefined, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.entries.map((e) => e.seq), [1, 2], "ascending, decoded");
  assert.equal(res.entries[1].message.content, "earlier reply");
  assert.ok(h.log.some((x) => x[0] === "transcript" && x[1] === NEW_ID && x[2] === 10));
});

test("host-roster agents are unchanged: no control-plane list, host transcript used for --wait", async () => {
  const h = cpHarness();
  const calls = [];
  let polls = 0;
  const gw = {
    listAgents: async () => (polls++ === 0 ? HOST : HOST.map((a) => ({ ...a, isRunningTurn: polls === 2 }))),
    transcriptTail: async () => (calls.push("tail"), { entries: [{ kind: "send-message", message: { type: "text", content: "pong" }, timestampMs: 1 }] }),
    sendPrompt: async () => assert.fail("operator send must not touch sendPrompt"),
  };
  setGatewayForTests(gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", "Alpha", "hi", "--wait", "--timeout", "30"]);
  assert.equal(r.error, undefined, r.err);
  assert.ok(!h.log.includes("listAgents"), "roster hit never consults the control-plane list");
  assert.ok(!h.log.some((x) => x[0] === "transcript"), "host agents never read the control-plane transcript");
  assert.ok(calls.length >= 1 && calls.every((c) => c === "tail"), "host transcript read (once to probe, once for the tail)");
  assert.deepEqual(h.log.filter((x) => x[0] === "send"), [["send", HOST[0].id, "hi"]]);
});

test("agent policy: a roster miss stays an error; the control plane is never consulted and nothing is sent", async () => {
  const h = cpHarness();
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "agent" }, ["agents", "send", NEW_ID, "hi"]);
  assert.match(String(r.error?.message), new RegExp(`No agent with id ${NEW_ID}`));
  assert.deepEqual(h.log, [], "no control-plane call under the agent policy");
});

test("operator policy: a ref missing from both rosters keeps the original not-found error and sends nothing", async () => {
  const h = cpHarness();
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const missing = "99999999-9999-9999-9999-999999999999";
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "send", missing, "hi"]);
  assert.match(String(r.error?.message), new RegExp(`No agent with id ${missing}`));
  assert.ok(!h.log.some((x) => x[0] === "send"));
});

test("agents send --wait: a host-roster agent whose host transcript is empty (server-hosted) waits on the control-plane transcript", async () => {
  setWaitTimingForTests({ pollMs: 1, settleMs: 0 });
  const h = cpHarness();
  const gw = { listAgents: async () => HOST, transcriptTail: async () => ({ entries: [] }), sendPrompt: async () => assert.fail("operator send must not touch sendPrompt") };
  setGatewayForTests(gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", "Alpha", "ping", "--wait", "--timeout", "30"]);
  assert.equal(r.error, undefined, r.err);
  assert.deepEqual(JSON.parse(r.out).tail.map((e) => e.seq), [3, 4]);
  assert.ok(!h.log.includes("listAgents"), "roster hit: the control-plane agent list is not consulted");
});

test("agents tail: a host-roster agent with an empty host transcript reads the control-plane transcript; a non-empty host transcript wins", async () => {
  const h = cpHarness();
  setGatewayForTests({ listAgents: async () => HOST, transcriptTail: async () => ({ entries: [] }) });
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "tail", "Alpha"]);
  assert.deepEqual(JSON.parse(r.out).entries.map((e) => e.seq), [1, 2]);
  const h2 = cpHarness();
  setGatewayForTests({ listAgents: async () => HOST, transcriptTail: async () => ({ entries: [{ kind: "send-message", message: { content: "host" } }] }) });
  setCursorForTests(h2.cursor);
  const r2 = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "tail", "Alpha"]);
  assert.equal(JSON.parse(r2.out).entries[0].message.content, "host");
  assert.deepEqual(h2.log, [], "no control-plane call when the host has the transcript");
});
