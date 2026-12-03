// Polite HTTP: a plain User-Agent, a minimum gap between requests (per instance; each source gets its own), a timeout on
// every request, and retries with backoff on 429/5xx, timeouts, network errors and empty/non-JSON bodies. Anything else
// non-200 is a clear error. Redirects are never followed.

export const VERSION = "0.2.0";
export const MAX_RETRY_AFTER_S = 60; // a longer Retry-After is not waited out: that source fails with a warning instead
export const USER_AGENT = `gov-bids-cli/${VERSION} (read-only public bid check; +https://github.com/Agent-Everywhere/AE-external-skills)`;

export class HttpError extends Error {
  constructor(message, status, url) { super(message); this.name = "HttpError"; this.status = status; this.url = url; }
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createHttp({
  fetchImpl = globalThis.fetch,
  sleep = realSleep,
  now = () => Date.now(),
  label = "the bid service",
  accept = "application/json", // SAM.gov answers 406 to a strict application/json, so its client sends */*
  minIntervalMs = 750,
  timeoutMs = 45000,
  maxRetries = 2,
  backoffMs = 2000,
} = {}) {
  let last = -Infinity;
  let chain = Promise.resolve();
  const stats = { requests: 0, retries: 0 };

  /** Reserve the next request slot (serialised, so concurrent callers still obey the pacing). */
  function slot() {
    const p = chain.then(async () => {
      const wait = last + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      last = now();
    });
    chain = p.catch(() => {});
    return p;
  }

  async function requestJson(url, init) {
    let attempt = 0;
    for (;;) {
      await slot();
      stats.requests++;
      let res = null;
      let err = null;
      try {
        res = await fetchImpl(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          ...init,
          headers: { "user-agent": USER_AGENT, accept, ...(init.headers || {}) },
        });
      } catch (e) { err = e; }
      const retryable = err || res.status === 429 || res.status >= 500;
      if (retryable) {
        if (attempt >= maxRetries) {
          if (err) {
            const timedOut = err.name === "TimeoutError" || err.name === "AbortError";
            throw new HttpError(timedOut ? `no answer from ${label} after ${Math.round(timeoutMs / 1000)}s (${attempt + 1} attempts)` : `network error after ${attempt + 1} attempts: ${err.message}`, 0, url);
          }
          throw new HttpError(res.status === 429 ? `${label} is rate limiting us (HTTP 429)` : `${label} answered HTTP ${res.status} after ${attempt + 1} attempts`, res.status, url);
        }
        attempt++;
        stats.retries++;
        let delay = backoffMs * 2 ** (attempt - 1);
        const ra = res && res.headers && res.headers.get && res.headers.get("retry-after");
        if (ra && Number.isFinite(Number(ra))) {
          if (Number(ra) > MAX_RETRY_AFTER_S) throw new HttpError(`${label} asked us to wait ${Math.round(Number(ra))} seconds before trying again (more than the ${MAX_RETRY_AFTER_S} we will wait); try again later`, res.status, url);
          delay = Math.max(delay, Number(ra) * 1000);
        }
        await sleep(delay);
        continue;
      }
      if (res.status >= 300 && res.status < 400) throw new HttpError(`unexpected redirect (HTTP ${res.status}) from ${label}; it may have moved`, res.status, url);
      if (!res.ok) throw new HttpError(`${label} answered HTTP ${res.status}`, res.status, url);
      const text = await res.text();
      try { return JSON.parse(text); } catch {
        // Some services answer 200 with an empty body when overloaded, or an HTML challenge page: retry, then report.
        if (attempt >= maxRetries) throw new HttpError(`${label} sent a reply that is not JSON (${text.length} bytes)${text.length === 0 ? ": it is probably overloaded, try again in a few minutes" : ""}`, res.status, url);
        attempt++;
        stats.retries++;
        await sleep(backoffMs * 2 ** (attempt - 1));
      }
    }
  }

  const postJson = (url, body) => requestJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const getJson = (url) => requestJson(url, { method: "GET" });

  return { postJson, getJson, stats };
}
