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

// ---- review round: turn-state signal, anchor paging, never-started bail-out, delete fallback, resolve preference ----

test("agents send --wait: an interim send-message while ListGrokBotAgentStatuses says running does not end the wait; the final reply does", async () => {
  setWaitTimingForTests({ pollMs: 5, settleMs: 100000, runningSettleMs: 0 });
  const h = cpHarness();
  const base = h.cursor.sendUserMessage;
  const state = { running: true, polls: 0 };
  h.cursor.sendUserMessage = async (id, text) => {
    const r = await base(id, text); // transcript now: user(3), reply "pong"(4) -> treat 4 as an interim message
    setTimeout(() => {
      state.final = true;
    }, 60);
    return r;
  };
  const list = h.cursor.listTranscriptEntries;
  h.cursor.listTranscriptEntries = async (id, o) => {
    const rows = await list(id, o);
    return state.final ? [replyEntry(5, "finished"), ...rows] : rows;
  };
  h.cursor.agentRunning = async () => (state.polls++, !state.final);
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", NEW_ID, "x", "--wait", "--timeout", "30"]);
  assert.equal(r.error, undefined, r.err);
  const tail = JSON.parse(r.out).tail;
  assert.deepEqual(tail.map((e) => e.seq), [3, 4, 5]);
  assert.equal(tail[2].message.content, "finished");
  assert.ok(state.polls >= 2, "status polled while running");
});

test("agents send --wait without a running flag: a tool/progress entry after the last reply is 'still running' (3x settle)", async () => {
  setWaitTimingForTests({ pollMs: 5, settleMs: 60 });
  const h = cpHarness();
  const toolEntry = { seq: "5", entryKind: "tool-call", entryId: "t5", body: b64({ kind: "tool-call", id: "t5" }) };
  const list = h.cursor.listTranscriptEntries;
  h.cursor.listTranscriptEntries = async (id, o) => [toolEntry, ...(await list(id, o))];
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const t0 = Date.now();
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", NEW_ID, "x", "--wait", "--timeout", "30"]);
  assert.equal(r.error, undefined, r.err);
  assert.ok(Date.now() - t0 >= 150, "waited ~3x the settle window, not 1x");
  assert.deepEqual(JSON.parse(r.out).tail.map((e) => e.seq), [3, 4, 5]);
});

test("agents send --wait: our message beyond the newest 200 entries is found by paging backwards (no false timeout)", async () => {
  setWaitTimingForTests({ pollMs: 1, settleMs: 0 });
  const h = cpHarness();
  const base = h.cursor.sendUserMessage;
  const pages = [];
  const list = h.cursor.listTranscriptEntries;
  h.cursor.sendUserMessage = async (id, text) => {
    await base(id, text);
    h.extra = Array.from({ length: 450 }, (_, i) => ({ seq: String(10 + i), entryKind: "tool-call", entryId: `x${i}`, body: b64({ kind: "tool-call" }) }));
    return { dispatched: true, mode: "SEND_MODE_ACCEPTED_TEMPORAL", messageId: "m-1" };
  };
  h.cursor.listTranscriptEntries = async (id, o = {}) => {
    pages.push(o.beforeSeq ?? null);
    const rows = [...(h.extra ?? []), ...(await list(id, { limit: 100000 }))].sort((a, b) => Number(b.seq) - Number(a.seq));
    return rows.filter((e) => o.beforeSeq === undefined || Number(e.seq) < Number(o.beforeSeq)).slice(0, o.limit);
  };
  h.cursor.agentRunning = async () => false;
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", NEW_ID, "x", "--wait", "--timeout", "30"]);
  assert.equal(r.error, undefined, r.err);
  const tail = JSON.parse(r.out).tail;
  assert.equal(tail[0].seq, 3, "anchored on our message");
  assert.ok(tail.some((e) => e.seq === 4 && e.message?.content === "pong"));
  assert.ok(pages.some((p) => p !== null), "paged backwards with beforeSeq");
  assert.doesNotMatch(r.err, /no reply/);
});

test("agents send --wait: a control-plane-only agent that never shows our nonce bails after the never-seen window with a stderr note", async () => {
  setWaitTimingForTests({ pollMs: 5, settleMs: 0, neverSeenMs: 40 });
  const h = cpHarness();
  h.cursor.sendUserMessage = async () => ({ dispatched: true, mode: "SEND_MODE_ACCEPTED_TEMPORAL", messageId: "m-1" }); // never lands on the transcript
  h.cursor.agentRunning = async () => false;
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const t0 = Date.now();
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", NEW_ID, "x", "--wait", "--timeout", "30"]);
  assert.equal(r.error, undefined, r.err);
  assert.ok(Date.now() - t0 < 5000, "did not spin to the 30s timeout");
  assert.match(r.err, /never saw our message/);
  assert.deepEqual(JSON.parse(r.out).tail, []);
});

test("agents send --wait: host-roster agent with an empty host transcript bails the same way, and a running agent keeps the wait alive", async () => {
  setWaitTimingForTests({ pollMs: 5, settleMs: 0, neverSeenMs: 40 });
  const h = cpHarness();
  h.cursor.sendUserMessage = async () => ({ dispatched: true, mode: "SEND_MODE_ACCEPTED_TEMPORAL", messageId: "m-1" });
  h.cursor.agentRunning = async () => false;
  const gw = { listAgents: async () => HOST, transcriptTail: async () => ({ entries: [] }), sendPrompt: async () => assert.fail("no sendPrompt") };
  setGatewayForTests(gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", "Alpha", "x", "--wait", "--timeout", "30"]);
  assert.match(r.err, /never saw our message[\s\S]*host transcript is empty/);
  // running: the same missing nonce does not bail
  setWaitTimingForTests({ pollMs: 5, settleMs: 0, neverSeenMs: 20 });
  const h2 = cpHarness();
  let n = 0;
  h2.cursor.sendUserMessage = async () => ({ dispatched: true, mode: "SEND_MODE_ACCEPTED_TEMPORAL", messageId: "m-1" });
  h2.cursor.agentRunning = async () => n++ < 15; // running for ~75ms (> neverSeenMs)
  setGatewayForTests({ ...gw });
  setCursorForTests(h2.cursor);
  const r2 = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", "Alpha", "x", "--wait", "--timeout", "1"]);
  assert.ok(n >= 15, "kept polling for the whole running stretch before bailing");
  assert.match(r2.err, /never saw our message/, "bailed once the agent stopped running");
});

test("agents send --wait: a failing host transcript probe is noted and the host path is kept (no control-plane wait)", async () => {
  const h = cpHarness();
  const gw = {
    listAgents: async () => HOST.map((a) => ({ ...a, isRunningTurn: false })),
    transcriptTail: async () => {
      throw new Error("host 502");
    },
    sendPrompt: async () => assert.fail("no sendPrompt"),
  };
  setGatewayForTests(gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "send", "Alpha", "x", "--wait", "--timeout", "30"]);
  assert.match(r.err, /host transcript probe failed \(host 502\)/);
  assert.ok(!h.log.some((x) => x[0] === "transcript"), "control plane transcript not read");
});

test("resolveSendTarget: an exact control-plane name beats a host partial-name match; an exact host match never consults the control plane", async () => {
  const host = [{ id: "11111111-1111-1111-1111-111111111111", name: "nyc-old-agent" }];
  const cpAgents = [{ id: "9", agentId: NEW_ID, legacyAgentId: NEW_ID, name: "nyc" }];
  const h = cpHarness({ agents: cpAgents });
  setGatewayForTests({ ...h.gw, listAgents: async () => host });
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "send", "nyc", "hi"]);
  assert.equal(r.error, undefined, r.err);
  assert.deepEqual(h.log.filter((x) => x[0] === "send"), [["send", NEW_ID, "hi"]], "sent to the exact control-plane agent, not nyc-old-agent");
  const h2 = cpHarness({ agents: cpAgents });
  setGatewayForTests({ ...h2.gw, listAgents: async () => host });
  setCursorForTests(h2.cursor);
  const r2 = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "send", "nyc-old-agent", "hi"]);
  assert.equal(r2.error, undefined, r2.err);
  assert.ok(!h2.log.includes("listAgents"));
  // host partial with no exact control-plane match stays on the host agent
  const h3 = cpHarness({ agents: [] });
  setGatewayForTests({ ...h3.gw, listAgents: async () => host });
  setCursorForTests(h3.cursor);
  const r3 = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "send", "old", "hi"]);
  assert.deepEqual(h3.log.filter((x) => x[0] === "send"), [["send", host[0].id, "hi"]]);
  assert.equal(r3.error, undefined, r3.err);
});

test("resolveSendTarget: a miss against a truncated control-plane list says so", async () => {
  const h = cpHarness();
  h.cursor.listAgents = async () => ({ agents: [], truncated: true });
  setGatewayForTests(h.gw);
  setCursorForTests(h.cursor);
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "send", NEW_ID, "hi"]);
  assert.match(String(r.error?.message), /No agent with id .*truncated/);
  assert.ok(!h.log.some((x) => x[0] === "send"));
});

function deleteCp() {
  const h = cpHarness();
  const live = [...CP_AGENTS];
  const calls = [];
  h.cursor.deleteAgent = async (id) => {
    calls.push(["deleteAgent", id]);
    live.splice(live.findIndex((a) => a.agentId === id), 1);
    return {};
  };
  h.cursor.listAgents = async () => ({ agents: [...live], truncated: false });
  const hostCalls = [];
  const gw = { ...h.gw, getSections: async () => [], setSections: async () => hostCalls.push("setSections"), deleteAgents: async (ids) => hostCalls.push(["deleteAgents", ids]) };
  return { cursor: h.cursor, gw, calls, hostCalls };
}

test("agents delete: a control-plane-only agent (full uuid or exact name) deletes via DeleteGrokBotAgent behind the --yes gate", async () => {
  const d = deleteCp();
  const arm = () => (setGatewayForTests(d.gw), setCursorForTests(d.cursor));
  arm();
  const dry = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "delete", NEW_ID, "--dry-run"]);
  assert.equal(dry.error, undefined, dry.err);
  assert.deepEqual(JSON.parse(dry.out).ids, [NEW_ID]);
  assert.deepEqual(d.calls, []);
  arm();
  const noYes = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "delete", NEW_ID]);
  assert.match(String(noYes.error?.message), /without --yes/);
  assert.deepEqual(d.calls, []);
  arm();
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["--json", "agents", "delete", "TEST-NYC-DOB-SKILL", "--yes"]);
  assert.equal(r.error, undefined, r.err);
  assert.deepEqual(d.calls, [["deleteAgent", NEW_ID]]);
  const res = JSON.parse(r.out);
  assert.equal(res.ok, true);
  assert.deepEqual(res.deleted, [NEW_ID]);
});

test("agents delete: the control-plane fallback stays strict (no prefix, no partial name) and the agent policy never consults it", async () => {
  const d = deleteCp();
  const arm = () => (setGatewayForTests(d.gw), setCursorForTests(d.cursor));
  for (const ref of [NEW_ID.slice(0, 8), "test-nyc"]) {
    arm();
  const r = await runCli({ GROKBOT_POLICY: "operator" }, ["agents", "delete", ref, "--yes"]);
    assert.match(String(r.error?.message), /No agent with exact id or name/);
  }
  arm();
  const ra = await runCli({ GROKBOT_POLICY: "agent" }, ["agents", "delete", NEW_ID, "--yes"]);
  assert.match(String(ra.error?.message), /No agent with exact id or name/);
  assert.deepEqual(d.calls, [], "nothing deleted");
});
