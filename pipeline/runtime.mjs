// Runtime for the in-process Worker calls (docs/explore-index.md section 3, "In-process"):
//   - a fetch wrapper: adds the job's polite User-Agent where a handler sets none, waits and
//     retries once on HTTP 429/503 (Retry-After when given), and counts requests per parcel and
//     per host through AsyncLocalStorage (parcels run concurrently in one process), and reads
//     every answer into memory before handing it on (inMemory below);
//   - a bounded in-memory Cache API standing in for caches.default, so /api/buildable-area reuses
//     the flood, wetlands and slope answers of the same parcel as it does in production. In Node
//     `caches` is otherwise undefined and every handler fetches again (src/shared/edge-cache.js).
import { AsyncLocalStorage } from 'node:async_hooks';
import { USER_AGENT, RATE_LIMIT_BACKOFF_MS, MEMORY_CACHE_ENTRIES, HOST_BUDGET_DEFAULT, HOST_BUDGETS, HOST_MIN_INTERVAL_MS, LOCAL_GOVERNMENT_HOSTS, NEVER_FETCH_HOSTS, SKIP_HOSTS, MAX_RESPONSE_BYTES } from './config.mjs';

export const requestScope = new AsyncLocalStorage();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const hostUrl = input => (typeof input === 'string' || input instanceof URL ? String(input) : input?.url || '');
function hostOf(input) {
  try { return new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url).host; } catch { return 'unknown'; }
}

// A per-parcel counter: { requests, byHost: {host: n}, rateLimited }. Pass it to requestScope.run().
// budgetRefused / budgetRefusedByHost: requests not sent because the host's budget was used up;
// skipped: requests to SKIP_HOSTS (answered "not fetched", never sent).
export function newCounter() { return { requests: 0, byHost: {}, rateLimited: 0, errors: 0, refused: 0, skipped: 0, budgetRefused: 0, budgetRefusedByHost: {}, challenged: 0, local: 0, localByHost: {}, fallthrough: 0, fallthroughReasons: {} }; }

function countRefused(counter, error) {
  if (!(error instanceof HostRefused)) return;
  if (error.skipped) { counter.skipped = (counter.skipped || 0) + 1; return; }
  counter.refused = (counter.refused || 0) + 1;
  if (!error.budget) return;
  counter.budgetRefused = (counter.budgetRefused || 0) + 1;
  counter.budgetRefusedByHost ||= {};
  counter.budgetRefusedByHost[error.host] = (counter.budgetRefusedByHost[error.host] || 0) + 1;
}

function count(counter, host) {
  if (!counter) return;
  counter.requests++;
  counter.byHost[host] = (counter.byHost[host] || 0) + 1;
}

function withUserAgent(input, init = {}) {
  const base = init.headers ?? (input instanceof Request ? input.headers : undefined);
  const headers = new Headers(base);
  if (!headers.has('User-Agent')) headers.set('User-Agent', USER_AGENT);
  return { ...init, headers };
}

function retryAfterMs(response) {
  const value = response.headers.get('Retry-After');
  if (!value) return RATE_LIMIT_BACKOFF_MS;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(60000, Math.max(0, seconds * 1000));
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(60000, Math.max(0, date - Date.now())) : RATE_LIMIT_BACKOFF_MS;
}

// Cancels a response body nobody will read (a no-op for a read, locked or missing body).
export async function discardBody(response) {
  try { if (response?.body && !response.bodyUsed && !response.body.locked) await response.body.cancel(); } catch { /* already closed */ }
}

// ---- Bodies are always read (run 46790988560, 2026-12-02): Node's built-in fetch (undici 6.29)
// pauses its HTTP parser when a response body is not being read, and when the server then closes
// a `Connection: close` connection it throws `assert(!this.paused)` from a socket event, an
// uncaught exception that ends the process. Any body left unread does it: a 429/503 answer
// dropped before a retry, a handler that checks the status and returns, a handler whose own
// timeout race (src/shared/upstream.js) wins while fetch() is still pending. So the job's fetch
// reads the whole body at once and hands on an equivalent in-memory Response; nothing the
// handlers do afterwards can leave a socket paused. Responses that are not real Response objects
// (test stubs) and bodiless ones pass through unchanged.
const NULL_BODY_STATUS = new Set([204, 205, 304]);
export async function inMemory(response, { maxBytes = MAX_RESPONSE_BYTES } = {}) {
  if (!(response instanceof Response) || !response.body || response.bodyUsed) return response;
  const declared = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) { await discardBody(response); throw new Error(`answer larger than ${maxBytes} bytes`); }
  const reader = response.body.getReader();
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(`answer larger than ${maxBytes} bytes`);
      parts.push(value);
    }
  } catch (error) {
    try { await reader.cancel(error); } catch { /* already errored */ }
    throw error;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  // The body is decoded already: the encoding and the wire length no longer describe it.
  const headers = new Headers(response.headers);
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  const copy = new Response(NULL_BODY_STATUS.has(response.status) ? null : bytes, { status: response.status, statusText: response.statusText, headers });
  Object.defineProperty(copy, 'url', { value: response.url, enumerable: true });
  Object.defineProperty(copy, 'redirected', { value: response.redirected, enumerable: true });
  return copy;
}

// ---- Host guard (coordinator rule, 2026-12-01, after gismo.spokanecounty.org started answering
// the job and the production Worker with a Cloudflare "Just a moment" challenge):
//   - a hard request budget per host for the run (HOST_BUDGETS, else HOST_BUDGET_DEFAULT);
//   - the first challenge page (HTTP 403/429/503 with `cf-mitigated: challenge`, an HTML 403, or
//     an HTTP 200 challenge: the header or Cloudflare's challenge markup) from a host stops every further request to that host for the run; from a county or city
//     host (LOCAL_GOVERNMENT_HOSTS) any HTTP 403 does, JSON 403s included (coordinator,
//     2026-12-01); federal and shared hosts keep the challenge-only rule;
//   - paused hosts (pipeline/config.mjs PAUSED_HOSTS, applied by the command lines) get no request;
//   - link-only hosts (NEVER_FETCH_HOSTS, always applied, no override) get no request;
//   - paced hosts (HOST_MIN_INTERVAL_MS) get at most one request per interval, process-wide
//     (guard.pace(), called before admit()).
// A refused request throws HostRefused before anything is sent, so the handler degrades that one
// layer exactly as it does on a network error. guard.report() lists what was stopped and why.
//
// A spent budget is not a degraded layer (run 48392678761, 2026-12-09: the 3DEP, USFS canopy, SDA,
// EPQS and Overpass budgets ran out after ~17,800 of 21,424 parcels; the refused calls fell back to
// the terrain tiles, the Esri soil copy and so on, and every layer still read 'ok'). guard.spent()
// names the first host whose budget is used up; the run stops handing out parcels then
// (pipeline/build-index.mjs, 'stopped: budget'), and a parcel that had a request refused for
// budget is not written (counter.budgetRefused), so the next run scores it with every source.
// The text of a Cloudflare challenge page (also read by pipeline/arcgis.mjs queryJson).
export const CHALLENGE_TEXT = /just a moment|challenge-platform|cf-chl/i;
// A challenge served with HTTP 200 needs Cloudflare's own markup (its /cdn-cgi/challenge-platform/
// script or cf-chl names), or the cf-mitigated header: "Just a moment" alone may be an ordinary
// page's loading text.
export const CHALLENGE_MARKUP = /challenge-platform|cf-chl/i;

export class HostRefused extends Error {
  constructor(host, reason, { budget = false, skipped = false } = {}) { super(`${host}: request not sent (${reason})`); this.name = 'HostRefused'; this.host = host; this.reason = reason; this.budget = budget; this.skipped = skipped; }
}

export function hostGuard({ budgets = HOST_BUDGETS, defaultBudget = HOST_BUDGET_DEFAULT, paused = [], localHosts = LOCAL_GOVERNMENT_HOSTS, neverFetch = NEVER_FETCH_HOSTS, skip = SKIP_HOSTS, intervals = HOST_MIN_INTERVAL_MS, sleepImpl = sleep, nowImpl = () => Date.now() } = {}) {
  const local = new Set(localHosts.map(h => String(h).toLowerCase()));
  const used = {}, stopped = {}, refused = {}, paced = {}, skipped = {};
  const skipSet = new Set(skip.map(h => String(h).toLowerCase()));
  const pausedSet = new Set(paused.map(h => String(h).toLowerCase()));
  const neverSet = new Set(neverFetch.map(h => String(h).toLowerCase()));
  const budgetOf = host => (Object.prototype.hasOwnProperty.call(budgets, host) ? budgets[host] : defaultBudget);
  const intervalOf = host => (Object.prototype.hasOwnProperty.call(intervals, host) ? Number(intervals[host]) || 0 : 0);
  const nextAt = {};
  // Hosts whose budget is used up, in the order they ran out: { host: { budget, at } }.
  const spentHosts = {};
  const markSpent = h => { if (!spentHosts[h]) spentHosts[h] = { budget: budgetOf(h), at: new Date(nowImpl()).toISOString() }; };
  return {
    used, stopped, refused, paced,
    // The first host whose request budget is used up ({ host, budget }), or null. Paused and
    // never-fetch hosts have no budget to spend.
    spent() { const h = Object.keys(spentHosts)[0]; return h ? { host: h, budget: spentHosts[h].budget } : null; },
    // Waits for the host's next free slot (HOST_MIN_INTERVAL_MS). Slots are reserved in call
    // order, so concurrent callers are spaced out too. No wait for a host that will be refused.
    async pace(host) {
      const h = String(host).toLowerCase();
      const ms = intervalOf(h);
      if (!ms || pausedSet.has(h) || neverSet.has(h) || skipSet.has(h) || stopped[h]) return;
      const now = nowImpl();
      const at = Math.max(now, nextAt[h] || 0);
      nextAt[h] = at + ms;
      if (at > now) { paced[h] = (paced[h] || 0) + 1; await sleepImpl(at - now); }
    },
    // Throws HostRefused when the host may not be asked; else counts the request.
    admit(host) {
      const h = String(host).toLowerCase();
      let reason = null, budget = false;
      // SKIP_HOSTS: answered "not fetched", counted apart from refusals (not a budget, no stop).
      if (skipSet.has(h)) { skipped[h] = (skipped[h] || 0) + 1; throw new HostRefused(h, 'not fetched by the index job (SKIP_HOSTS)', { skipped: true }); }
      if (neverSet.has(h)) reason = 'link-only host, never fetched';
      else if (pausedSet.has(h)) reason = 'paused';
      else if (stopped[h]) reason = `stopped after ${stopped[h].status} challenge`;
      else if ((used[h] || 0) >= budgetOf(h)) { reason = `budget of ${budgetOf(h)} requests used`; budget = true; markSpent(h); }
      if (reason) { refused[h] = (refused[h] || 0) + 1; throw new HostRefused(h, reason, { budget }); }
      used[h] = (used[h] || 0) + 1;
      if (used[h] >= budgetOf(h)) markSpent(h);
    },
    // Looks at an answer; a challenge stops the host. Returns true when it did.
    // A challenge page served with HTTP 200 (the cf-mitigated header, or an HTML page with
    // Cloudflare's challenge markup) stops the host too (coordinator, 2026-12-10).
    async inspect(host, response, url) {
      const h = String(host).toLowerCase();
      const mitigated = String(response.headers.get('cf-mitigated') || '').toLowerCase() === 'challenge';
      const html = /text\/html/i.test(response.headers.get('Content-Type') || '');
      if (response.status === 200) {
        let markup = false;
        if (!mitigated && html) { try { markup = CHALLENGE_MARKUP.test(await response.clone().text()); } catch { /* unreadable */ } }
        if (!(mitigated || markup)) return false;
        if (!stopped[h]) stopped[h] = { status: 200, at: new Date().toISOString(), url: String(url || '').split('?')[0], mitigated, rule: 'challenge' };
        return true;
      }
      if (![403, 429, 503].includes(response.status)) return false;
      let challengeText = false;
      if (!mitigated && html) { try { challengeText = CHALLENGE_TEXT.test(await response.clone().text()); } catch { /* unreadable */ } }
      const localForbidden = response.status === 403 && local.has(h);
      if (!(mitigated || challengeText || (response.status === 403 && html) || localForbidden)) return false;
      if (!stopped[h]) stopped[h] = { status: response.status, at: new Date().toISOString(), url: String(url || '').split('?')[0], mitigated, rule: mitigated || challengeText ? 'challenge' : localForbidden && !html ? 'county_403' : 'html_403' };
      return true;
    },
    report() { return { used: { ...used }, stopped: { ...stopped }, refused: { ...refused }, paused: [...pausedSet], paced: { ...paced }, spent: { ...spentHosts }, skipped: { ...skipped } }; }
  };
}

// Wraps fetchImpl. global: the counter for requests outside any parcel scope (bulk paging).
// guard: hostGuard() (budgets, challenge stop, paused hosts); one is made when none is given.
export function politeFetch(fetchImpl, { global = newCounter(), backoff = retryAfterMs, guard = hostGuard() } = {}) {
  const send = async (input, options, counter, host) => {
    await guard.pace?.(host);
    guard.admit(host);
    count(counter, host);
    let response;
    try { response = await inMemory(await fetchImpl(input, options)); } catch (error) { counter.errors++; throw error; }
    if (await guard.inspect(host, response, hostUrl(input))) counter.challenged = (counter.challenged || 0) + 1;
    return response;
  };
  const wrapped = async function (input, init) {
    const counter = requestScope.getStore() || global;
    const host = hostOf(input);
    const options = withUserAgent(input, init);
    let response;
    try { response = await send(input, options, counter, host); } catch (error) { countRefused(counter, error); throw error; }
    if (guard.stopped[String(host).toLowerCase()]) return response;
    // A request with a Request body cannot be sent twice; urls with init bodies can.
    const resendable = !(input instanceof Request);
    if ((response.status === 429 || response.status === 503) && resendable && !options.signal?.aborted) {
      counter.rateLimited++;
      const wait = backoff(response);
      await discardBody(response);
      await sleep(wait);
      try { response = await send(input, options, counter, host); } catch (error) { countRefused(counter, error); throw error; }
    }
    return response;
  };
  wrapped.counter = global;
  wrapped.guard = guard;
  return wrapped;
}

// ---- In-memory Cache API (match / put / delete), least recently used first out.

function keyOf(request) { return typeof request === 'string' ? request : request?.url || String(request); }

function maxAgeSeconds(cacheControl) {
  const cc = String(cacheControl || '').toLowerCase();
  if (/\b(no-store|private|no-cache)\b/.test(cc)) return 0;
  const s = cc.match(/s-maxage=(\d+)/) || cc.match(/max-age=(\d+)/);
  return s ? Number(s[1]) : 0;
}

export class MemoryCache {
  constructor(maxEntries = MEMORY_CACHE_ENTRIES) { this.maxEntries = maxEntries; this.entries = new Map(); this.hits = 0; this.misses = 0; }
  async match(request) {
    const key = keyOf(request);
    const entry = this.entries.get(key);
    if (!entry || entry.expires < Date.now()) { if (entry) this.entries.delete(key); this.misses++; return undefined; }
    this.entries.delete(key); this.entries.set(key, entry);
    this.hits++;
    return new Response(entry.body.slice(0), { status: entry.status, headers: entry.headers });
  }
  async put(request, response) {
    const ttl = maxAgeSeconds(response.headers.get('Cache-Control'));
    if (!(ttl > 0) || response.status !== 200) return;
    const body = await response.arrayBuffer();
    const key = keyOf(request);
    this.entries.delete(key);
    this.entries.set(key, { body, status: response.status, headers: [...response.headers], expires: Date.now() + ttl * 1000 });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }
  async delete(request) { return this.entries.delete(keyOf(request)); }
}

// The handlers log one {"evt":"upstream",...} line per attempt (src/shared/upstream.js) and warn
// on degraded layers. For a batch of thousands of parcels these are summarised per host instead
// of printed: { hosts: { host: { attempts, failed, ms } }, warnings, restore }.
export function quietHandlerLogs({ verbose = false } = {}) {
  const log = console.log, warn = console.warn;
  const hosts = {};
  let warnings = 0;
  console.log = (...args) => {
    const first = args[0];
    if (typeof first === 'string' && first.startsWith('{"evt":"upstream"')) {
      try {
        const e = JSON.parse(first);
        const h = hosts[e.host] ||= { attempts: 0, failed: 0, ms: 0 };
        h.attempts++; if (!e.ok) h.failed++; h.ms += Number(e.ms) || 0;
      } catch { /* not ours */ }
      if (!verbose) return;
    }
    log(...args);
  };
  console.warn = (...args) => { warnings++; if (verbose) warn(...args); };
  return { hosts, get warnings() { return warnings; }, restore() { console.log = log; console.warn = warn; } };
}

// Installs the wrapper and the cache on globalThis; returns { counter, cache, restore }.
// pausedHosts / budgets: the host guard's settings (the command lines pass PAUSED_HOSTS).
// intercept(liveFetch): returns the fetch the handlers see, in front of the live one (the local
// data store, pipeline/store/interceptor.mjs); requests it answers are never counted as requests.
export function installRuntime({ fetchImpl = globalThis.fetch, cache = true, pausedHosts = [], budgets, defaultBudget, intervals, skipHosts, intercept } = {}) {
  const previousFetch = globalThis.fetch;
  const hadCaches = Object.prototype.hasOwnProperty.call(globalThis, 'caches');
  const previousCaches = globalThis.caches;
  const guard = hostGuard({ paused: pausedHosts, ...(budgets ? { budgets } : {}), ...(defaultBudget ? { defaultBudget } : {}), ...(intervals ? { intervals } : {}), ...(skipHosts ? { skip: skipHosts } : {}) });
  const fetch = politeFetch(fetchImpl, { guard });
  globalThis.fetch = intercept ? intercept(fetch) : fetch;
  const memory = cache ? new MemoryCache() : null;
  if (memory) globalThis.caches = { default: memory, open: async () => memory };
  return {
    counter: fetch.counter, cache: memory, guard, live: fetch, handlerFetch: globalThis.fetch,
    restore() {
      globalThis.fetch = previousFetch;
      if (hadCaches) globalThis.caches = previousCaches; else delete globalThis.caches;
    }
  };
}
