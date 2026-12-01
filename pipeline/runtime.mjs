// Runtime for the in-process Worker calls (docs/explore-index.md section 3, "In-process"):
//   - a fetch wrapper: adds the job's polite User-Agent where a handler sets none, waits and
//     retries once on HTTP 429/503 (Retry-After when given), and counts requests per parcel and
//     per host through AsyncLocalStorage (parcels run concurrently in one process);
//   - a bounded in-memory Cache API standing in for caches.default, so /api/buildable-area reuses
//     the flood, wetlands and slope answers of the same parcel as it does in production. In Node
//     `caches` is otherwise undefined and every handler fetches again (src/shared/edge-cache.js).
import { AsyncLocalStorage } from 'node:async_hooks';
import { USER_AGENT, RATE_LIMIT_BACKOFF_MS, MEMORY_CACHE_ENTRIES, HOST_BUDGET_DEFAULT, HOST_BUDGETS, LOCAL_GOVERNMENT_HOSTS } from './config.mjs';

export const requestScope = new AsyncLocalStorage();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const hostUrl = input => (typeof input === 'string' || input instanceof URL ? String(input) : input?.url || '');
function hostOf(input) {
  try { return new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url).host; } catch { return 'unknown'; }
}

// A per-parcel counter: { requests, byHost: {host: n}, rateLimited }. Pass it to requestScope.run().
export function newCounter() { return { requests: 0, byHost: {}, rateLimited: 0, errors: 0, refused: 0, challenged: 0, local: 0, localByHost: {}, fallthrough: 0, fallthroughReasons: {} }; }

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

// ---- Host guard (coordinator rule, 2026-12-01, after gismo.spokanecounty.org started answering
// the job and the production Worker with a Cloudflare "Just a moment" challenge):
//   - a hard request budget per host for the run (HOST_BUDGETS, else HOST_BUDGET_DEFAULT);
//   - the first challenge page (HTTP 403/429/503 with `cf-mitigated: challenge`, or an HTML 403)
//     from a host stops every further request to that host for the run; from a county or city
//     host (LOCAL_GOVERNMENT_HOSTS) any HTTP 403 does, JSON 403s included (coordinator,
//     2026-12-01); federal and shared hosts keep the challenge-only rule;
//   - paused hosts (pipeline/config.mjs PAUSED_HOSTS, applied by the command lines) get no request.
// A refused request throws HostRefused before anything is sent, so the handler degrades that one
// layer exactly as it does on a network error. guard.report() lists what was stopped and why.
export class HostRefused extends Error {
  constructor(host, reason) { super(`${host}: request not sent (${reason})`); this.name = 'HostRefused'; this.host = host; this.reason = reason; }
}

export function hostGuard({ budgets = HOST_BUDGETS, defaultBudget = HOST_BUDGET_DEFAULT, paused = [], localHosts = LOCAL_GOVERNMENT_HOSTS } = {}) {
  const local = new Set(localHosts.map(h => String(h).toLowerCase()));
  const used = {}, stopped = {}, refused = {};
  const pausedSet = new Set(paused.map(h => String(h).toLowerCase()));
  const budgetOf = host => (Object.prototype.hasOwnProperty.call(budgets, host) ? budgets[host] : defaultBudget);
  return {
    used, stopped, refused,
    // Throws HostRefused when the host may not be asked; else counts the request.
    admit(host) {
      const h = String(host).toLowerCase();
      let reason = null;
      if (pausedSet.has(h)) reason = 'paused';
      else if (stopped[h]) reason = `stopped after ${stopped[h].status} challenge`;
      else if ((used[h] || 0) >= budgetOf(h)) reason = `budget of ${budgetOf(h)} requests used`;
      if (reason) { refused[h] = (refused[h] || 0) + 1; throw new HostRefused(h, reason); }
      used[h] = (used[h] || 0) + 1;
    },
    // Looks at an answer; a challenge stops the host. Returns true when it did.
    async inspect(host, response, url) {
      const h = String(host).toLowerCase();
      if (![403, 429, 503].includes(response.status)) return false;
      const mitigated = String(response.headers.get('cf-mitigated') || '').toLowerCase() === 'challenge';
      const html = /text\/html/i.test(response.headers.get('Content-Type') || '');
      let challengeText = false;
      if (!mitigated && html) { try { challengeText = /just a moment|challenge-platform|cf-chl/i.test(await response.clone().text()); } catch { /* unreadable */ } }
      const localForbidden = response.status === 403 && local.has(h);
      if (!(mitigated || challengeText || (response.status === 403 && html) || localForbidden)) return false;
      if (!stopped[h]) stopped[h] = { status: response.status, at: new Date().toISOString(), url: String(url || '').split('?')[0], mitigated, rule: mitigated || challengeText ? 'challenge' : localForbidden && !html ? 'county_403' : 'html_403' };
      return true;
    },
    report() { return { used: { ...used }, stopped: { ...stopped }, refused: { ...refused }, paused: [...pausedSet] }; }
  };
}

// Wraps fetchImpl. global: the counter for requests outside any parcel scope (bulk paging).
// guard: hostGuard() (budgets, challenge stop, paused hosts); one is made when none is given.
export function politeFetch(fetchImpl, { global = newCounter(), backoff = retryAfterMs, guard = hostGuard() } = {}) {
  const send = async (input, options, counter, host) => {
    guard.admit(host);
    count(counter, host);
    let response;
    try { response = await fetchImpl(input, options); } catch (error) { counter.errors++; throw error; }
    if (await guard.inspect(host, response, hostUrl(input))) counter.challenged = (counter.challenged || 0) + 1;
    return response;
  };
  const wrapped = async function (input, init) {
    const counter = requestScope.getStore() || global;
    const host = hostOf(input);
    const options = withUserAgent(input, init);
    let response;
    try { response = await send(input, options, counter, host); } catch (error) { if (error instanceof HostRefused) counter.refused = (counter.refused || 0) + 1; throw error; }
    if (guard.stopped[String(host).toLowerCase()]) return response;
    // A request with a Request body cannot be sent twice; urls with init bodies can.
    const resendable = !(input instanceof Request);
    if ((response.status === 429 || response.status === 503) && resendable && !options.signal?.aborted) {
      counter.rateLimited++;
      await sleep(backoff(response));
      response = await send(input, options, counter, host);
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
export function installRuntime({ fetchImpl = globalThis.fetch, cache = true, pausedHosts = [], budgets, defaultBudget, intercept } = {}) {
  const previousFetch = globalThis.fetch;
  const hadCaches = Object.prototype.hasOwnProperty.call(globalThis, 'caches');
  const previousCaches = globalThis.caches;
  const guard = hostGuard({ paused: pausedHosts, ...(budgets ? { budgets } : {}), ...(defaultBudget ? { defaultBudget } : {}) });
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
