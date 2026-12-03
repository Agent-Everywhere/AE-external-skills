import test from "node:test";
import assert from "node:assert/strict";
import { USER_AGENT, createHttp } from "../src/http.js";
import { fakeClock, mockFetch, res } from "./helpers.js";

const mk = (f, extra = {}) => { const c = fakeClock(); return { c, http: createHttp({ fetchImpl: f, sleep: c.sleep, now: c.now, label: "the test service", ...extra }) }; };

test("sends a plain user agent, no redirects and a timeout signal; POST carries a JSON body, GET does not", async () => {
  const f = mockFetch(() => res({ ok: 1 }));
  const { http } = mk(f);
  assert.deepEqual(await http.postJson("https://example.test/x", { a: 1 }), { ok: 1 });
  assert.deepEqual(await http.getJson("https://example.test/y"), { ok: 1 });
  const [post, get] = f.calls.map((c) => c.init);
  assert.equal(post.headers["user-agent"], USER_AGENT);
  assert.match(USER_AGENT, /^gov-bids-cli\/\d/);
  assert.doesNotMatch(USER_AGENT, /@/, "no personal contact details in the user agent");
  assert.equal(post.redirect, "manual");
  assert.ok(post.signal);
  assert.equal(post.method, "POST");
  assert.equal(post.body, '{"a":1}');
  assert.equal(get.method, "GET");
  assert.equal(get.body, undefined);
});

test("paces requests at least minIntervalMs apart", async () => {
  const f = mockFetch(() => res({}));
  const { http, c } = mk(f, { minIntervalMs: 6000 });
  await http.getJson("https://example.test/x");
  const t0 = c.t;
  await http.getJson("https://example.test/x");
  assert.ok(c.t - t0 >= 6000);
});

test("retries 5xx and 429 with backoff, honouring Retry-After, then succeeds", async () => {
  const f = mockFetch((u, i, n) => (n === 1 ? res("busy", { status: 503 }) : n === 2 ? res("slow", { status: 429, headers: { "retry-after": "5" } }) : res({ ok: true })));
  const { http, c } = mk(f, { maxRetries: 3 });
  assert.deepEqual(await http.getJson("https://example.test/x"), { ok: true });
  assert.equal(f.calls.length, 3);
  assert.ok(c.sleeps.some((s) => s >= 5000));
});

test("with maxRetries 0 a 429 fails at once with status 429 (the Bonfire path)", async () => {
  const f = mockFetch(() => res("", { status: 429 }));
  const { http } = mk(f, { maxRetries: 0 });
  await assert.rejects(http.getJson("https://example.test/x"), (e) => e.status === 429 && /rate limiting/.test(e.message));
  assert.equal(f.calls.length, 1);
});

test("a 4xx is a clear error and is not retried; persistent 5xx gives up", async () => {
  const a = mockFetch(() => res("nope", { status: 403 }));
  await assert.rejects(mk(a).http.getJson("https://example.test/x"), /the test service answered HTTP 403/);
  assert.equal(a.calls.length, 1);
  const b = mockFetch(() => res("", { status: 502 }));
  await assert.rejects(mk(b, { maxRetries: 2 }).http.getJson("https://example.test/x"), /HTTP 502 after 3 attempts/);
  assert.equal(b.calls.length, 3);
});

test("a timeout is retried and then reported as no answer; an empty body is retried then reported as not JSON", async () => {
  const t = mockFetch(() => { const e = new Error("t"); e.name = "TimeoutError"; throw e; });
  await assert.rejects(mk(t, { maxRetries: 1, timeoutMs: 45000 }).http.getJson("https://example.test/x"), /no answer from the test service after 45s/);
  const e = mockFetch(() => res("", { status: 200 }));
  await assert.rejects(mk(e, { maxRetries: 1 }).http.getJson("https://example.test/x"), /not JSON \(0 bytes\).*overloaded/);
  assert.equal(e.calls.length, 2);
});

test("a redirect is an error, not followed", async () => {
  const f = mockFetch(() => res("", { status: 302, headers: { location: "https://elsewhere.test/" } }));
  await assert.rejects(mk(f).http.getJson("https://example.test/x"), /unexpected redirect/);
});

test("Retry-After up to 60 seconds is waited out; a longer one fails that request at once, without sleeping", async () => {
  const f60 = mockFetch((u, i, n) => (n === 1 ? res("slow", { status: 429, headers: { "retry-after": "60" } }) : res({ ok: true })));
  const a = mk(f60);
  assert.deepEqual(await a.http.getJson("https://example.test/x"), { ok: true });
  assert.ok(a.c.sleeps.some((s) => s === 60000));
  const f = mockFetch(() => res("slow", { status: 503, headers: { "retry-after": "3600" } }));
  const { http, c } = mk(f);
  await assert.rejects(http.getJson("https://example.test/x"), (e) => e.status === 503 && /asked us to wait 3600 seconds.*more than the 60/.test(e.message));
  assert.equal(f.calls.length, 1, "no retry");
  assert.ok(c.sleeps.every((s) => s <= 60000), "never sleeps longer than the cap");
});
