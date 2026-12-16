// A store layer on a county host that fails to download gets no per-parcel live fallback (run
// 48948121380: spokane-water-districts, gismo SCOUT/DistrictLookup/6, answered its ids query with
// "Unable to complete operation." on every try, and the live fallback, one gismo request per
// parcel, used up the whole 1,500 gismo budget in 1,153 parcels). Those queries are answered as
// unavailable, the parcel's layer is recorded as not ok, and the next run redoes the parcel
// ('layer_retry'). A failed layer on a federal host still goes live, as before.
// Offline: every fetch is a stub; the county and federal answers below are synthetic.
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openStore, layerKey } from '../pipeline/store/store.mjs';
import { storeFetch, newStoreStats, STORE_UNAVAILABLE } from '../pipeline/store/interceptor.mjs';
import { refreshStore } from '../pipeline/store/bulk.mjs';
import { sourcesFor } from '../pipeline/store/sources.mjs';
import { openIndexDb } from '../pipeline/db.mjs';
import { runIndex, parseArgs, storeFailureNotes, previousStoreFailures, COUNTIES } from '../pipeline/build-index.mjs';
import { markStoreUnavailable } from '../pipeline/score-parcel.mjs';
import { requestScope, newCounter } from '../pipeline/runtime.mjs';
import { setPageRetry, resetPageRetry } from '../pipeline/arcgis.mjs';
import { LOCAL_GOVERNMENT_HOSTS, NO_LIVE_FALLBACK_HOSTS, STOP_RUN_HOSTS, BULK_LAYER_RETRIES, BULK_LAYER_RETRY_BACKOFF_MS, PAGE_RETRIES } from '../pipeline/config.mjs';
import { SPOKANE_WATER_DISTRICTS, SPOKANE_UTILITIES } from '../src/counties/spokane-utilities.js';
import { SPOKANE_ASSESSOR } from '../src/counties/spokane-assessor.js';
import { NWI_LAYER } from '../src/services/wetlands.js';
import { lookupPublicUtilities } from '../src/services/public-utilities.js';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/index-spokane-23123.9051.json', import.meta.url), 'utf8'));
const GISMO = 'gismo.spokanecounty.org';
const UNABLE = { error: { code: 500, message: 'Unable to complete operation.', details: [] } };
const ok = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const lower = u => String(u).toLowerCase();

const realFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = async () => { throw new Error('network disabled in tests'); }; setPageRetry({ retries: 0, jsonRetries: 0, backoffMs: [0], wait: async () => {}, log: () => {} }); });
afterEach(() => { globalThis.fetch = realFetch; resetPageRetry(); });

test('county hosts get no live fallback; the retry schedule is unchanged', () => {
  assert.deepEqual([...NO_LIVE_FALLBACK_HOSTS], [...LOCAL_GOVERNMENT_HOSTS]);
  for (const h of STOP_RUN_HOSTS) assert.ok(NO_LIVE_FALLBACK_HOSTS.includes(h), h);
  assert.equal(BULK_LAYER_RETRIES, 2);
  assert.deepEqual(BULK_LAYER_RETRY_BACKOFF_MS, [15000, 60000]);
  // Worst case for one failed layer: (description + ids query with its retries) per attempt.
  assert.equal((1 + (1 + PAGE_RETRIES)) * (1 + BULK_LAYER_RETRIES), 15);
});

test('every county-host store source names the index layer it feeds (or null)', () => {
  for (const [name, county] of Object.entries(COUNTIES)) {
    for (const s of county.BULK_SOURCES || []) {
      if (!NO_LIVE_FALLBACK_HOSTS.includes(new URL(s.url).host.toLowerCase())) continue;
      assert.ok('layer' in s, `${name} ${s.id}`);
      assert.ok(s.layer === null || ['zoning', 'public_utilities', 'road'].includes(s.layer), `${name} ${s.id}: ${s.layer}`);
    }
  }
  assert.equal(COUNTIES.spokane.BULK_SOURCES.find(s => s.id === 'spokane-water-districts').layer, 'public_utilities');
});

test('interceptor: a parcel query to a failed county layer is answered as unavailable, never sent live', async () => {
  const store = openStore(':memory:');
  store.markFailed({ key: layerKey(SPOKANE_WATER_DISTRICTS), url: SPOKANE_WATER_DISTRICTS, variant: {}, error: 'ids: Unable to complete operation.', now: '2026-12-12T07:40:00Z' });
  const live = [];
  const liveFetch = async input => { live.push(String(input)); return ok({ features: [] }); };
  const stats = newStoreStats();
  const noLive = new Map([[lower(SPOKANE_WATER_DISTRICTS), { id: 'spokane-water-districts', layer: 'public_utilities' }]]);
  const fetch = storeFetch(store, liveFetch, { stats, noLive });
  const q = `${SPOKANE_WATER_DISTRICTS}/query?f=json&where=1%3D1&geometry=%7B%22x%22%3A-117.3%2C%22y%22%3A47.6%7D&geometryType=esriGeometryPoint&inSR=4326&returnGeometry=false&outFields=NAME`;
  const counter = newCounter();
  const answer = await requestScope.run(counter, () => fetch(q));
  const body = await answer.json();
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('X-AcresX-Store'), 'unavailable');
  assert.equal(body.error.code, 400, 'a 4xx ArcGIS code: the handlers do not retry it');
  assert.equal(body.error.message, `spokane-water-districts: ${STORE_UNAVAILABLE}`);
  assert.deepEqual(live, [], 'nothing sent live');
  assert.deepEqual(counter.storeUnavailable, { 'spokane-water-districts': { layer: 'public_utilities', n: 1 } });
  assert.equal(stats.unavailable, 1);
  assert.equal(stats.fallthrough, 0, 'not counted as a fallthrough: nothing went to the network');
  // Outside a parcel (the parcel list, outline batches, overlays) the request still goes live.
  await fetch(q);
  assert.equal(live.length, 1);
  // A layer not in noLive (a federal one) goes live inside a parcel too.
  store.markFailed({ key: layerKey(NWI_LAYER), url: NWI_LAYER, variant: {}, error: 'x', now: '2026-12-12T07:40:00Z' });
  await requestScope.run(newCounter(), () => fetch(`${NWI_LAYER}/query?f=json&where=1%3D1`));
  assert.equal(live.length, 2);
  store.close();
});

test('the whole-layer retry asks a failed ids query again after 15 s and 60 s, then marks it failed', async () => {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, body: String(init.body || '') });
    if (url.endsWith('?f=json')) return ok({ objectIdField: 'OBJECTID', geometryType: 'esriGeometryPolygon', maxRecordCount: 1000, fields: [{ name: 'OBJECTID', type: 'esriFieldTypeOID' }, { name: 'NAME', type: 'esriFieldTypeString' }] });
    return ok(UNABLE);
  };
  const waits = [];
  const store = openStore(':memory:');
  const source = COUNTIES.spokane.BULK_SOURCES.find(s => s.id === 'spokane-water-districts');
  const [r] = await refreshStore(store, [source], { extentBbox: COUNTIES.spokane.COUNTY_BBOX, fetchImpl, now: () => '2026-12-12T07:40:00Z', delayMs: 0, wait: async ms => { waits.push(ms); } });
  assert.equal(r.action, 'failed');
  assert.equal(r.attempts, 3);
  assert.match(r.error, /spokane-water-districts ids: Unable to complete operation\./);
  assert.deepEqual(waits, [15000, 60000]);
  assert.equal(r.host, GISMO);
  assert.equal(r.layer, 'public_utilities');
  assert.equal(r.previousError, null);
  // The ids query: where 1=1, returnIdsOnly, no spatial filter (extent 'all').
  const ids = calls.filter(c => /returnIdsOnly=true/.test(c.body));
  assert.equal(ids.length, 3);
  assert.ok(ids.every(c => c.url === `${SPOKANE_WATER_DISTRICTS}/query` && /where=1%3D1/.test(c.body) && !/geometry=/.test(c.body)));
  // A second run that fails again knows it failed last time (the store's record).
  const [again] = await refreshStore(store, [source], { extentBbox: COUNTIES.spokane.COUNTY_BBOX, fetchImpl, now: () => '2026-12-13T07:40:00Z', delayMs: 0, layerRetries: 0, wait: async () => {} });
  assert.match(again.previousError, /Unable to complete operation/);
  store.close();
});

test('run notes: county layers not asked live, others live, and a repeat failure is called out', () => {
  const layers = [
    { id: 'spokane-water-districts', action: 'failed', url: SPOKANE_WATER_DISTRICTS, host: GISMO, layer: 'public_utilities', previousError: null },
    { id: 'nwi-wetlands', action: 'failed', url: NWI_LAYER, host: new URL(NWI_LAYER).host, layer: null, previousError: null },
    { id: 'spokane-zoning', action: 'downloaded' }
  ];
  const noLive = new Map();
  const notes = storeFailureNotes(layers, { noLive });
  assert.deepEqual(notes, [
    'data store: 2 layers failed to download: spokane-water-districts, nwi-wetlands',
    'data store: county-host layers not asked live this run (parcel queries answered as unavailable, the parcels redone next run): spokane-water-districts',
    'data store: their queries go live: nwi-wetlands'
  ]);
  assert.deepEqual([...noLive.keys()], [lower(SPOKANE_WATER_DISTRICTS)]);
  assert.deepEqual(previousStoreFailures(notes.join('; ')), ['spokane-water-districts', 'nwi-wetlands']);
  const previous = { run_id: '2026-12-12T07:40:31Z-spokane', notes: `${notes[0]}; stopped: budget` };
  const repeat = storeFailureNotes(layers.slice(0, 1), { previous });
  assert.equal(repeat.at(-1), 'data store: REPEAT FAILURE, failed to download on 2 consecutive runs (previous run 2026-12-12T07:40:31Z-spokane): spokane-water-districts');
  const fromStore = storeFailureNotes([{ ...layers[0], previousError: 'ids: Unable to complete operation.' }], { previous: { run_id: 'old', notes: 'data store: 1 layers failed to download (their queries go live)' } });
  assert.match(fromStore.at(-1), /REPEAT FAILURE.*spokane-water-districts$/);
  assert.equal(storeFailureNotes([{ id: 'a', action: 'downloaded' }]).length, 0);
});

test('markStoreUnavailable: the fed layer becomes unavailable and layers_missing names it', () => {
  const out = { row: { layers_missing: null }, layers: { public_utilities: { status: 'ok', source: null }, zoning: { status: 'ok' } } };
  assert.deepEqual(markStoreUnavailable(out, { 'spokane-water-districts': { layer: 'public_utilities', n: 1 }, 'spokane-parcels': { layer: null, n: 2 } }), ['public_utilities']);
  assert.equal(out.layers.public_utilities.status, 'unavailable');
  assert.match(out.layers.public_utilities.error, /^spokane-water-districts: not in the local data store this run/);
  assert.equal(out.layers.zoning.status, 'ok');
  assert.equal(out.row.layers_missing, 'public_utilities');
  assert.deepEqual(markStoreUnavailable(out, undefined), []);
});

// ---- A Spokane run on the local store: one 10-acre vacant parcel, every store layer failing to
// download. The gismo water-district layer and the federal NWI layer answer their ids query with
// "Unable to complete operation." (the run 48948121380 error); every other host is unreachable.

const PID = '10001.0001';
const RING = [[-117.302, 47.798], [-117.302, 47.802], [-117.298, 47.802], [-117.298, 47.798], [-117.302, 47.798]];
const META = { objectIdField: 'OBJECTID', geometryType: 'esriGeometryPolygon', maxRecordCount: 1000, fields: [{ name: 'OBJECTID', type: 'esriFieldTypeOID' }, { name: 'NAME', type: 'esriFieldTypeString' }, { name: 'SUBNAME', type: 'esriFieldTypeString' }, { name: 'SYSTEMTYPE', type: 'esriFieldTypeString' }] };

function servers() {
  const seen = [];
  const fn = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const body = String(init.body || '');
    const params = new URLSearchParams(body || url.search);
    const layer = lower(`${url.origin}${url.pathname}`.replace(/\/query$/i, ''));
    const kind = url.searchParams.get('f') === 'json' && !/\/query$/i.test(url.pathname) ? 'meta' : params.get('returnIdsOnly') === 'true' ? 'ids' : 'query';
    seen.push({ host: url.host, layer, kind });
    if (layer === lower(SPOKANE_WATER_DISTRICTS) || layer === lower(NWI_LAYER)) {
      if (kind === 'meta') return ok(META);
      if (kind === 'ids') return ok(UNABLE);
      return ok({ features: layer === lower(SPOKANE_WATER_DISTRICTS) ? [{ attributes: { NAME: 'Test Water District', SUBNAME: null, SYSTEMTYPE: 'Public' } }] : [] });
    }
    if (url.pathname.includes('/ISDSDE/LandCapacityAnalysis/MapServer/0/query') || layer === lower(SPOKANE_ASSESSOR)) {
      if (params.get('returnCountOnly')) return ok({ count: 1 });
      return ok({ features: [{ attributes: { PID_NUM: PID, prop_use_code: '91', exmp_code: null, acreage: 10, land_value: 100000, assessed_amt: 100000, taxable_amt: 100000, asmt_year: 2027 } }] });
    }
    if (url.pathname.includes('/Assessor/Parcels/MapServer/0/query')) return ok({ features: [{ attributes: { PID_NUM: PID, acreage: 10, site_city: '', site_zip: '', site_address: '' }, geometry: { rings: [RING] } }] });
    throw new Error(`network disabled in tests (${url.host})`);
  };
  fn.seen = seen;
  return fn;
}

// The recorded report answers, except: public utilities runs the real handler with the county's
// water-district source only (so its query goes through the interceptor), and the wetlands
// section first asks the NWI layer per parcel, as the handler does.
function api() {
  const calls = [];
  const fn = async (path, body) => {
    calls.push(path);
    if (path === '/api/parcel-search') return { ok: false, status: 404, data: { error: 'not recorded' } };
    if (path === '/api/public-utilities') {
      const config = { ...SPOKANE_UTILITIES, sources: SPOKANE_UTILITIES.sources.filter(s => s.id === 'spokane-water-districts') };
      const data = await lookupPublicUtilities({ state: 'WA', county: 'Spokane', lat: 47.8, lon: -117.3, geometry: { type: 'Polygon', coordinates: [RING] } }, { config });
      return { ok: true, status: 200, data };
    }
    if (path === '/api/hazards' && body?.kind === 'wetlands') {
      await globalThis.fetch(`${NWI_LAYER}/query`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ f: 'json', where: '1=1', geometry: '-117.31,47.79,-117.29,47.81', geometryType: 'esriGeometryEnvelope', inSR: '4326', outSR: '4326', outFields: '*' }) });
    }
    const hit = FIXTURE.calls.find(c => c.path === path && (c.kind || null) === (body?.kind || body?.service || null));
    if (!hit) return { ok: false, status: 404, data: { error: 'not recorded' } };
    return { ok: hit.ok, status: hit.status, data: JSON.parse(JSON.stringify(hit.data)) };
  };
  fn.calls = calls;
  return fn;
}

let tick = 0;
const clock = () => new Date(Date.parse('2026-12-12T07:40:00.000Z') + (tick++) * 1000).toISOString();
const run = (db, store, fetchImpl) => runIndex({ ...parseArgs(['--county', 'spokane']), db, store, fetchImpl, api: api(), assembleOptions: { retries: 0 }, log: () => {}, now: clock, gitSha: 'test', cache: true, hostIntervals: {}, layerRetries: 0, layerBackoffMs: [0] });

test('a failed gismo store layer: 0 live gismo queries for it, the layer unavailable, layer_retry next run; a failed federal layer still goes live', async () => {
  const db = openIndexDb(':memory:');
  const store = openStore(':memory:');
  const fetchImpl = servers();
  const first = await run(db, store, fetchImpl);
  const notes = first.notes.join('; ');
  assert.notEqual(first.status, 'failed', notes);
  assert.equal(first.stats.scored, 1, notes);
  const byLayer = (layer, kind) => fetchImpl.seen.filter(s => s.layer === lower(layer) && s.kind === kind).length;
  // The bulk download tried the water-district layer once (layerRetries 0): description + ids.
  assert.equal(byLayer(SPOKANE_WATER_DISTRICTS, 'ids'), 1);
  assert.equal(byLayer(SPOKANE_WATER_DISTRICTS, 'query'), 0, 'no per-parcel live gismo query for the failed layer');
  assert.equal(fetchImpl.seen.filter(s => s.host === GISMO && s.kind === 'query' && s.layer.includes('districtlookup')).length, 0);
  // The federal layer that failed the same way still goes live per parcel.
  assert.equal(byLayer(NWI_LAYER, 'query'), 1, 'NWI asked live once for the parcel');
  assert.match(notes, /data store: \d+ layers failed to download: .*spokane-water-districts/);
  assert.match(notes, /county-host layers not asked live this run .*spokane-water-districts/);
  assert.match(notes, /their queries go live: .*nwi-wetlands/);
  assert.doesNotMatch(notes, /their queries go live: [^;]*spokane-water-districts/);
  assert.match(notes, /1 parcels written with a layer missing: 1 queries to failed county-host store layers answered as unavailable, not sent live/);
  assert.equal(first.stats.store.interceptor.unavailableByLayer['spokane-water-districts'], 1);

  const row = db.getParcel('spokane', PID);
  assert.ok(row, 'the parcel is still written');
  assert.ok(row.score != null || row.score_rating, 'and scored');
  assert.ok(row.layers_missing.split(',').includes('public_utilities'), row.layers_missing);
  const layers = Object.fromEntries(db.getLayers('spokane', PID).map(l => [l.layer, l]));
  assert.equal(layers.public_utilities.status, 'unavailable');
  assert.match(layers.public_utilities.error, /spokane-water-districts: not in the local data store this run/);
  const inputs = JSON.parse(db.getInputs('spokane', PID).inputs_json);
  assert.ok(inputs, 'inputs stored');

  // The next run plans the parcel again for the missing layer, and says the layer failed twice.
  const second = await run(db, store, fetchImpl);
  assert.equal(second.stats.plans['score:layer_retry'], 1, JSON.stringify(second.stats.plans));
  assert.match(second.notes.join('; '), /REPEAT FAILURE, failed to download on 2 consecutive runs \(previous run [^)]+\): .*spokane-water-districts/);
  assert.equal(byLayer(SPOKANE_WATER_DISTRICTS, 'query'), 0, 'still no live gismo query for it');
  store.close();
  db.close();
});
