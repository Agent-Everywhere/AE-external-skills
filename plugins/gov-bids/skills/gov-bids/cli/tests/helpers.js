import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const tmpDir = () => mkdtempSync(join(tmpdir(), "gov-bids-test-"));
export const fixture = (name) => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));

/** Fake clock: sleep advances time instantly. */
export function fakeClock() {
  const c = { t: Date.parse("2026-12-02T15:00:00Z"), sleeps: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.sleeps.push(ms); c.t += ms; };
  return c;
}

export function res(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    async text() { return text; },
    async json() { return JSON.parse(text); },
  };
}

/** Mock fetch driven by handler(url, init, n, body) -> response. Records calls with the parsed JSON body. */
export function mockFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => {
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { /* not json */ }
    calls.push({ url: String(url), init, body });
    return handler(String(url), init, calls.length, body);
  };
  f.calls = calls;
  return f;
}

const EMPTY_ESBD = (page) => ({ lines: [], page, recordsPerPage: 24, totalRecordsFound: 0 });

/**
 * A mock of all three services, routed by URL.
 *   esbd:      { keyword: fixtureJson }          (ESBD POST)
 *   sam:       { q: fixtureJson }                (SAM search GET)
 *   samDetail: { idPrefix: fixtureJson }         (SAM detail GET)
 *   bonfire:   { org: fixtureJson }              (Bonfire GET; an org that is missing answers an empty list)
 * Any value may be a function (url, n) => response to simulate a failure.
 */
export function govFetch({ esbd = {}, sam = {}, samDetail = {}, bonfire = {} } = {}) {
  const hits = { esbd: 0, sam: 0, detail: 0, bonfire: 0 };
  const f = mockFetch((url, init, n, body) => {
    const u = new URL(url);
    const answer = (v, fallback) => (typeof v === "function" ? v(url, n) : res(v ?? fallback));
    if (u.hostname === "www.txsmartbuy.gov") { hits.esbd++; return answer(esbd[body.keyword], EMPTY_ESBD(body.page)); }
    if (u.hostname === "sam.gov" && u.pathname.startsWith("/api/prod/sgs/v1/search")) {
      hits.sam++;
      return answer(sam[u.searchParams.get("q").replace(/"/g, "")], { _embedded: { results: [] }, page: { size: 100, totalElements: 0 } });
    }
    if (u.hostname === "sam.gov" && u.pathname.startsWith("/api/prod/opps/v2/opportunities/")) {
      hits.detail++;
      const id = u.pathname.split("/").pop();
      const key = Object.keys(samDetail).find((k) => id.startsWith(k));
      return key ? answer(samDetail[key]) : res("not found", { status: 404 });
    }
    if (u.hostname.endsWith(".bonfirehub.com")) {
      hits.bonfire++;
      const org = u.hostname.split(".")[0];
      return answer(bonfire[org], { success: 1, message: "Success", payload: { projects: [], departments: [] } });
    }
    return res("unexpected host " + u.hostname, { status: 500 });
  });
  f.hits = hits;
  return f;
}

/** An io object for main(). */
export function makeIo(fetchImpl, extra = {}) {
  const clock = fakeClock();
  const out = [];
  const err = [];
  return {
    io: { fetchImpl, now: clock.now, sleep: clock.sleep, stdout: (s) => out.push(s), stderr: (s) => err.push(s), env: {}, ...extra },
    out: () => out.join(""),
    err: () => err.join(""),
    clock,
  };
}

/** The standard world: ESBD has janitorial/tank bids, SAM has the diesel fixture, two Bonfire portals have lists. */
export function standardWorld(overrides = {}) {
  return govFetch({
    esbd: { janitorial: fixture("open-janitorial.json"), tank: fixture("open-tank.json") },
    sam: { generator: fixture("sam-search-mixed.json"), "cylinder head": fixture("sam-search-mixed.json") },
    samDetail: { bc22c7b8: fixture("sam-detail-bc22c7b8.json"), "632d9ba5": fixture("sam-detail-632d9ba5.json") },
    bonfire: { harriscountytx: fixture("bonfire-harriscountytx.json"), ridemetro: fixture("bonfire-ridemetro.json") },
    ...overrides,
  });
}
