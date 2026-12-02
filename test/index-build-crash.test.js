// The parcel index job never leaves a response body unread and survives a failed layer download
// (run 46790988560: Node's built-in fetch threw `assert(!this.paused)` from a socket event when a
// server closed a connection whose body nobody read, and the uncaught exception ended the build).
// Offline: every fetch is a stub; bodies are streams that record whether they were read or cancelled.
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { politeFetch, hostGuard, newCounter, requestScope, inMemory, discardBody, HostRefused } from '../pipeline/runtime.mjs';
import { queryJson, setPageRetry } from '../pipeline/arcgis.mjs';
import { refreshStore, retryableLayerError } from '../pipeline/store/bulk.mjs';
import { openStore } from '../pipeline/store/store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { runIndex, parseArgs, handleFatal, resetFatalForTests } from '../pipeline/build-index.mjs';

const realFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = async () => { throw new Error('network disabled in tests'); }; });
afterEach(() => { globalThis.fetch = realFetch; });

// A Response whose body is a stream of chunks that records how it ended: read to the end,
// cancelled, or errored after `failAfter` chunks.
function tracked(text, { status = 200, headers = { 'Content-Type': 'application/json' }, chunks = 4, failAfter = null } = {}) {
  const state = { pulled: 0, done: false, cancelled: false, errored: false };
  const size = Math.ceil(text.length / chunks) || 1;
  const parts = [];
  for (let i = 0; i < text.length; i += size) parts.push(new TextEncoder().encode(text.slice(i, i + size)));
  const body = new ReadableStream({
    pull(controller) {
      if (failAfter != null && state.pulled >= failAfter) { state.errored = true; controller.error(new TypeError('terminated: other side closed')); return; }
      const part = parts[state.pulled++];
      if (part) controller.enqueue(part); else { state.done = true; controller.close(); }
    },
    cancel() { state.cancelled = true; }
  }, { highWaterMark: 0 });
  return { response: new Response(body, { status, headers }), state };
}
const settled = s => s.done || s.cancelled || s.errored;

test('the job fetch reads every body at once and hands on an equivalent in-memory answer', async () => {
  const { response, state } = tracked('{"features":[1,2,3]}', { headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': '999' } });
  const copy = await inMemory(response);
  assert.equal(state.done, true, 'the network body was read to the end before the caller sees it');
  assert.equal(copy.status, 200);
  assert.equal(copy.headers.get('Content-Type'), 'application/json');
  assert.equal(copy.headers.get('Content-Encoding'), null, 'already decoded');
  assert.deepEqual(await copy.json(), { features: [1, 2, 3] });
  const empty = await inMemory(new Response(null, { status: 204 }));
  assert.equal(empty.status, 204);
  const stub = { ok: true, status: 200, json: async () => ({}) };
  assert.equal(await inMemory(stub), stub, 'non-Response stubs pass through');
});

test('an oversized answer is cancelled, not left on the socket', async () => {
  const declared = tracked('x'.repeat(50), { headers: { 'Content-Length': '50' } });
  await assert.rejects(inMemory(declared.response, { maxBytes: 10 }), /larger than 10 bytes/);
  assert.equal(declared.state.cancelled, true, 'Content-Length over the cap: cancelled unread');
  const streamed = tracked('x'.repeat(50), { headers: {}, chunks: 5 });
  await assert.rejects(inMemory(streamed.response, { maxBytes: 25 }), /larger than 25 bytes/);
  assert.equal(streamed.state.cancelled, true, 'passing the cap while reading: cancelled');
});

test('a non-OK answer with a body is consumed before the 429/503 retry, and on a stopped host', async () => {
  const bodies = [];
  const inner = async () => {
    const t = bodies.length === 0 ? tracked('{"error":"busy"}'.repeat(500), { status: 503 }) : tracked('{"ok":true}');
    bodies.push(t.state);
    return t.response;
  };
  const fetch = politeFetch(inner, { backoff: () => 0 });
  const counter = newCounter();
  const response = await requestScope.run(counter, () => fetch('https://gis.example.gov/x/query'));
  assert.equal(response.status, 200);
  assert.equal(counter.rateLimited, 1);
  assert.equal(bodies.length, 2);
  assert.ok(bodies.every(settled), 'the dropped 503 body and the returned one were both read');
  assert.deepEqual(await response.json(), { ok: true });

  // The retry refused by the host budget: the 503 body was still consumed, the refusal counted.
  const states = [];
  const once = politeFetch(async () => { const t = tracked('busy'.repeat(1000), { status: 503 }); states.push(t.state); return t.response; }, { backoff: () => 0, guard: hostGuard({ budgets: {}, defaultBudget: 1 }) });
  const c2 = newCounter();
  await assert.rejects(requestScope.run(c2, () => once('https://gis.example.gov/y/query')), HostRefused);
  assert.equal(states.length, 1);
  assert.ok(settled(states[0]));
  assert.equal(c2.refused, 1);

  // A county 403 stops the host; the body handed back is in memory (nothing left on the socket).
  const forbidden = tracked('<html>denied</html>', { status: 403, headers: { 'Content-Type': 'text/html' } });
  const stop = politeFetch(async () => forbidden.response, { guard: hostGuard({ localHosts: ['gis.example.gov'] }) });
  const r403 = await stop('https://gis.example.gov/z/query');
  assert.equal(r403.status, 403);
  assert.ok(settled(forbidden.state));
});

test('a body that errors mid-stream fails that request as a network error, and queryJson retries it', async () => {
  setPageRetry({ retries: 2, backoffMs: [0] });
  try {
    const states = [];
    const inner = async () => {
      const t = states.length === 0 ? tracked('{"features":[' + '1,'.repeat(200) + '1]}', { failAfter: 2 }) : tracked('{"features":[]}');
      states.push(t.state);
      return t.response;
    };
    const fetch = politeFetch(inner);
    const counter = newCounter();
    const data = await requestScope.run(counter, () => queryJson('https://gis.example.gov/L/0', { where: '1=1' }, { fetchImpl: fetch }));
    assert.deepEqual(data, { features: [] });
    assert.equal(states[0].errored, true);
    assert.equal(counter.errors, 1, 'counted as a network error');
    assert.ok(states.every(settled));
  } finally { setPageRetry({ retries: 3, backoffMs: [2000, 6000, 15000] }); }
});

test('discardBody cancels an unread body and ignores read or missing ones', async () => {
  const t = tracked('abc');
  await discardBody(t.response);
  assert.equal(t.state.cancelled, true);
  const read = new Response('x'); await read.text();
  await discardBody(read);
  await discardBody(null);
});

// A tiny ArcGIS layer service for refreshStore.
const LAYER = 'https://gis.example.gov/arcgis/rest/services/Zoning/MapServer/3';
const OTHER = 'https://services.example.com/arcgis/rest/services/Wells/FeatureServer/0';
const META = { name: 'L', objectIdField: 'OBJECTID', geometryType: 'esriGeometryPoint', maxRecordCount: 1000, fields: [{ name: 'OBJECTID', type: 'esriFieldTypeOID' }, { name: 'ZONE', type: 'esriFieldTypeString' }] };
const FEATURES = [{ attributes: { OBJECTID: 1, ZONE: 'R-5' }, geometry: { x: -117.4, y: 47.6 } }, { attributes: { OBJECTID: 2, ZONE: 'R-10' }, geometry: { x: -117.41, y: 47.61 } }];
const COUNTY = [-117.6, 47.4, -117.2, 47.8];
function layerService({ fail = () => null } = {}) {
  const states = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const params = new URLSearchParams(init.body ? String(init.body) : url.search);
    const base = `${url.origin}${url.pathname}`.replace(/\/query$/, '');
    const kind = !url.pathname.endsWith('/query') ? 'meta' : params.get('returnIdsOnly') === 'true' ? 'ids' : 'page';
    const failure = fail({ base, kind });
    let t;
    if (failure === 'midstream') t = tracked(JSON.stringify({ features: FEATURES }), { failAfter: 1 });
    else if (failure) t = tracked('<html>' + 'unavailable '.repeat(800) + '</html>', { status: failure, headers: { 'Content-Type': 'text/html' } });
    else if (kind === 'meta') t = tracked(JSON.stringify(META));
    else if (kind === 'ids') t = tracked(JSON.stringify({ objectIdFieldName: 'OBJECTID', objectIds: [1, 2] }));
    else t = tracked(JSON.stringify({ features: FEATURES }));
    states.push(t.state);
    return t.response;
  };
  fetch.states = states;
  return fetch;
}
const SOURCES = [
  { id: 'zoning', url: LAYER, variants: [{}], extent: 'all', ttlDays: 7 },
  { id: 'wells', url: OTHER, variants: [{}], extent: 'county', marginKm: 0, ttlDays: 7 }
];

test('a failed layer download is retried with backoff, then marked failed; the other layers still download', async () => {
  setPageRetry({ retries: 1, backoffMs: [0] });
  try {
    // zoning: pages always cut off mid-stream; wells: the first layer description is a 502, then fine.
    let wellsMetaCalls = 0;
    const live = layerService({ fail: ({ base, kind }) => {
      if (base === LAYER && kind === 'page') return 'midstream';
      if (base === OTHER && kind === 'meta' && wellsMetaCalls++ === 0) return 502;
      return null;
    } });
    const fetch = politeFetch(live, { backoff: () => 0 });
    const waits = [];
    const store = openStore(':memory:');
    const results = await refreshStore(store, SOURCES, { extentBbox: COUNTY, fetchImpl: fetch, now: () => '2026-12-02T00:00:00Z', delayMs: 0, layerRetries: 2, layerBackoffMs: [15000, 60000], wait: async ms => { waits.push(ms); } });
    const byId = Object.fromEntries(results.map(r => [r.id, r]));
    assert.equal(byId.zoning.action, 'failed');
    assert.equal(byId.zoning.attempts, 3, 'first try plus two layer retries');
    assert.match(byId.zoning.error, /terminated/);
    assert.equal(byId.wells.action, 'downloaded');
    assert.equal(byId.wells.attempts, 2);
    assert.equal(byId.wells.features, 2);
    assert.deepEqual(waits.sort((a, b) => a - b), [15000, 15000, 60000], 'backoff between layer attempts');
    assert.ok(live.states.every(settled), 'every body read, cancelled or errored; none left unread');
    assert.equal(store.layersFor(LAYER)[0]?.status, 'failed', 'recorded unavailable: its queries go live');
    store.close();
  } finally { setPageRetry({ retries: 3, backoffMs: [2000, 6000, 15000] }); }
});

test('a refused host or a 403 is not downloaded again', async () => {
  assert.equal(retryableLayerError(new HostRefused('map.kcgov.us', 'paused')), false);
  assert.equal(retryableLayerError(new Error('zoning @0/2: HTTP 403')), false);
  assert.equal(retryableLayerError(new Error('layer description: HTTP 502')), true);
  setPageRetry({ retries: 0, backoffMs: [0] });
  try {
    const live = layerService({ fail: ({ base }) => (base === LAYER ? 403 : null) });
    const waits = [];
    const store = openStore(':memory:');
    const results = await refreshStore(store, SOURCES.slice(0, 1), { extentBbox: COUNTY, fetchImpl: politeFetch(live), now: () => '2026-12-02T00:00:00Z', delayMs: 0, wait: async ms => { waits.push(ms); } });
    assert.equal(results[0].action, 'failed');
    assert.equal(results[0].attempts, 1);
    assert.deepEqual(waits, []);
    assert.ok(live.states.every(settled));
    store.close();
  } finally { setPageRetry({ retries: 3, backoffMs: [2000, 6000, 15000] }); }
});

test('an uncaught exception mid-run records the run as failed, closes the files, writes the summary and exits 1', async () => {
  resetFatalForTests();
  const dir = mkdtempSync(join(tmpdir(), 'acresx-crash-'));
  const dbPath = join(dir, 'kootenai.sqlite');
  const store = openStore(':memory:');
  // Every store download hangs until the "crash"; then the requests fail.
  const pending = [];
  let sent = 0, crashed = false;
  const fetchImpl = (input, init = {}) => new Promise((resolve, reject) => { sent++; if (crashed) return reject(new Error('socket closed')); pending.push(reject); init.signal?.addEventListener('abort', () => reject(init.signal.reason)); });
  const options = { ...parseArgs(['--county', 'kootenai']), db: dbPath, store, fetchImpl, log: () => {}, gitSha: 'test', layerRetries: 0, summary: join(dir, 'build-full.json') };
  const before = globalThis.fetch;
  const running = runIndex(options);
  while (!sent) await new Promise(r => setTimeout(r, 5));
  const exits = [], out = [];
  const result = handleFatal(new Error('assert(!this.paused)'), { kind: 'uncaughtException', options, exit: code => exits.push(code), out: text => out.push(text), log: () => {} });
  assert.deepEqual(exits, [1]);
  assert.equal(result.status, 'failed');
  const printed = JSON.parse(out.join(''));
  assert.equal(printed.status, 'failed');
  assert.match(printed.error, /uncaughtException: assert\(!this\.paused\)/);
  assert.match(printed.notes.join(' '), /crashed: assert/);
  const full = JSON.parse(readFileSync(options.summary, 'utf8'));
  assert.equal(full.status, 'failed');
  assert.equal(globalThis.fetch, before, 'the job fetch was removed from globalThis');
  // The index SQLite was closed by the handler: it opens, and the run row says what happened.
  const check = new DatabaseSync(dbPath);
  const row = check.prepare('SELECT status, notes FROM index_runs WHERE run_id = ?').get(result.runId);
  check.close();
  assert.equal(row.status, 'failed');
  assert.match(row.notes, /crashed: assert/);
  crashed = true;
  for (const reject of pending) reject(new Error('socket closed'));
  const after = await running;
  assert.equal(after, result, 'the run finishes with the recorded result, once');
  // A second fatal error while exiting exits at once.
  const again = [];
  handleFatal(new Error('again'), { exit: code => again.push(code), out: () => {}, log: () => {} });
  assert.deepEqual(again, [1]);
  resetFatalForTests();
  store.close();
});

// Over a real socket (127.0.0.1 only), in a child process so a crash cannot take the test runner
// with it: a 503 dropped before the retry and a 200 nobody reads, both with ~100 KB bodies on
// `Connection: close` connections, the case that killed run 46790988560 under Node 22's fetch.
test('unread bodies on Connection: close sockets do not crash the job (child process, localhost)', async () => {
  const { spawnSync } = await import('node:child_process');
  const runtimeUrl = new URL('../pipeline/runtime.mjs', import.meta.url).href;
  const script = `
    import http from 'node:http';
    import { politeFetch } from ${JSON.stringify(runtimeUrl)};
    let n = 0;
    const server = http.createServer((req, res) => {
      const status = n++ === 0 ? 503 : 200;
      res.writeHead(status, { Connection: 'close', 'Content-Type': 'text/plain', 'Content-Length': 100000, 'Retry-After': '0' });
      res.end(Buffer.alloc(100000, 'x'));
    }).listen(0, '127.0.0.1', async () => {
      const fetch = politeFetch(globalThis.fetch, { backoff: () => 0 });
      const url = 'http://127.0.0.1:' + server.address().port + '/';
      const first = await fetch(url);
      const second = await fetch(url);
      await new Promise(r => setTimeout(r, 400));
      console.log('ok', first.status, second.status, n);
      server.close();
    });`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20000, env: { ...process.env, NODE_USE_ENV_PROXY: '', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '', NO_PROXY: '127.0.0.1' } });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^ok 200 200 3$/m, 'the 503 was retried; the unread 200 bodies were read by the job fetch');
});
