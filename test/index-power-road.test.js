// Offline tests for the index's stricter power line and road access columns (data-checker spot
// check, 2027-01): power_line_distance_ft only from a usable distribution line (pipeline/columns.mjs
// indexPowerLine, power_line_source codes), road columns from the parcel BOUNDARY
// (src/services/road-access.js lookupRoadFrontage via /api/cost-context with the outline), the
// land type Explore computes from them, and the rules bump that makes the next run recompute them.
// Network stubbed: county road layers answer from in-test features, filtered by distance the way
// the server would.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { chooseNearestLine } from '../src/services/power-intelligence.js';
import { lookupRoadAccess, lookupRoadFrontage, boundaryDistanceFt, outlineRings, ROAD_FRONTAGE_FT, ROAD_FRONTAGE_MAX_VERTICES } from '../src/services/road-access.js';
import { nearestDistanceFt } from '../src/utilities/avista-distribution.js';
import { KOOTENAI_ROADS_LAYER } from '../src/counties/kootenai-roads.js';
import { indexPowerLine, indexRoad, layerColumns, layerStatuses } from '../pipeline/columns.mjs';
import { costContextBody } from '../pipeline/report-inputs.mjs';
import { followupFailed, makeApi } from '../pipeline/assemble.mjs';
import { rulesFor, inputsKey, PIPELINE_INPUTS_VERSION } from '../pipeline/rules.mjs';
import { plan } from '../pipeline/build-index.mjs';
import { fakeD1 } from './fake-d1.js';
import { INDEX_JOB } from '../src/services/cost-context.js';

const realFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = async () => { throw new Error('network disabled in tests'); }; });
afterEach(() => { globalThis.fetch = realFetch; });

// ---- Power: what the index stores from the report's nearestLine

const HIFLD = { available: true, distanceFt: 3797, source: 'HIFLD Electric Power Transmission Lines', sourceUrl: 'https://hifld', voltageKv: 115 };
const AVISTA = { status: 'utility_published_proximity', estimatedDistanceFt: 1, infrastructure: 'utility_distribution_line', source: 'Avista DER map', sourceLabel: 'Avista map', sourceUrl: 'https://avista', usableForCost: true, confidence: 'moderate' };
const OSM_FAR = { available: true, estimatedDistanceFt: 2400, infrastructure: 'distribution', nearest: { type: 'minor_line' } };
const OSM_NEAR = { status: 'osm_mapped_proximity', estimatedDistanceFt: 240, featureType: 'pole', usableForCost: true, confidence: 'low' };
const pi = (distribution, proximity, transmission) => ({ available: true, provider: 'X', distribution, nearestLine: chooseNearestLine(distribution, proximity, transmission) });

test('power: only a usable distribution line gives a distance; anything else stores NULL and a reason', () => {
  // The report's card still names the transmission line (unchanged); the index does not use it.
  const tx = pi({ status: 'no_verified_distance', estimatedDistanceFt: null }, { available: false }, HIFLD);
  assert.equal(tx.nearestLine.lineType, 'transmission');
  assert.equal(tx.nearestLine.distanceFt, 3797);
  assert.deepEqual(indexPowerLine(tx), { distanceFt: null, source: 'transmission_only' });

  assert.deepEqual(indexPowerLine(pi(AVISTA, { available: false }, HIFLD)), { distanceFt: 1, source: 'utility_map' });
  assert.deepEqual(indexPowerLine(pi(OSM_NEAR, { available: false }, HIFLD)), { distanceFt: 240, source: 'osm_mapped' });
  // A far OSM line: the card names it (usableForCost false), the index does not.
  const far = pi({ status: 'osm_distance_not_confirmed', estimatedDistanceFt: null }, OSM_FAR, null);
  assert.equal(far.nearestLine.usableForCost, false);
  assert.deepEqual(indexPowerLine(far), { distanceFt: null, source: 'unconfirmed_osm' });
  // OSM power=line of unknown voltage.
  const unknown = pi({ estimatedDistanceFt: null }, { available: true, estimatedDistanceFt: null, nearestOtherLine: { distanceFt: 150, lineType: 'unknown' } }, null);
  assert.deepEqual(indexPowerLine(unknown), { distanceFt: null, source: 'unconfirmed_osm' });
  // Avista's map answered with no line within its last ring (the card falls back to HIFLD).
  assert.deepEqual(indexPowerLine(pi({ status: 'no_published_line_nearby', estimatedDistanceFt: null }, { available: false }, HIFLD)), { distanceFt: null, source: 'utility_map_none_within' });
  // No line map at all (Cheney: no utility map, OSM not asked, no HIFLD line within 5 miles).
  assert.deepEqual(indexPowerLine(pi({ status: 'no_verified_distance', estimatedDistanceFt: null }, { available: false }, { available: true, distanceFt: null })), { distanceFt: null, source: 'no_line_data' });
  // No answer: nothing known.
  assert.deepEqual(indexPowerLine(null), { distanceFt: null, source: null });
  assert.deepEqual(indexPowerLine({ available: false, error: 'timed out' }), { distanceFt: null, source: null });

  // Through layerColumns, with power_provider kept.
  const cols = layerColumns({ parcel: { properties: {} }, utility: ['City of Cheney'], powerIntelligence: tx, wells: [] });
  assert.deepEqual([cols.power_provider, cols.power_line_distance_ft, cols.power_line_source], ['City of Cheney', null, 'transmission_only']);
});

// ---- Road: from the parcel boundary

const LAT = 47.7, LON = -116.8;
const FT_LAT = 364000;
// A 0.004 x 0.003 deg parcel (about 980 x 1,090 ft) around the point.
const PARCEL = { type: 'Polygon', coordinates: [[[LON - 0.002, LAT - 0.0015], [LON + 0.002, LAT - 0.0015], [LON + 0.002, LAT + 0.0015], [LON - 0.002, LAT + 0.0015], [LON - 0.002, LAT - 0.0015]]] };
const northLat = ft => LAT + 0.0015 + ft / FT_LAT;
// Public Lancaster Rd along the north edge, its centerline 30 ft outside the lot line.
const LANCASTER = { attributes: { ST_NAME: 'LANCASTER', ST_TYPE: 'RD', STATUS: 'PUBLIC', CARTO_TYPE: 'LOCAL ROAD' }, geometry: { paths: [[[LON - 0.01, northLat(30)], [LON + 0.01, northLat(30)]]] } };
const PRIVATE_FAR = { attributes: { ST_NAME: 'BACK', ST_TYPE: 'LN', STATUS: 'PRIVATE', CARTO_TYPE: 'LOCAL ROAD' }, geometry: { paths: [[[LON - 0.01, northLat(400)], [LON + 0.01, northLat(400)]]] } };
const CROSSING = { attributes: { ST_NAME: 'THRU', ST_TYPE: 'RD', STATUS: 'PRIVATE', CARTO_TYPE: 'LOCAL ROAD' }, geometry: { paths: [[[LON, LAT - 0.01], [LON, LAT + 0.01]]] } };

// The county layer, answering like ArcGIS: features within `distance` ft of the query geometry.
function stubRoads(features) {
  const calls = [];
  globalThis.fetch = async input => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    assert.ok(!/spokanecounty\.org$/.test(url.host), 'never a Spokane County host');
    const layer = `${url.origin}${url.pathname.replace(/\/query$/, '')}`;
    assert.equal(layer, KOOTENAI_ROADS_LAYER);
    const p = url.searchParams;
    const ring = Number(p.get('distance'));
    calls.push({ type: p.get('geometryType'), geometry: p.get('geometry'), ring });
    let near;
    if (p.get('geometryType') === 'esriGeometryPoint') {
      const [lon, lat] = p.get('geometry').split(',').map(Number);
      near = f => nearestDistanceFt([f], { lat, lon }) <= ring;
    } else {
      const [x0, y0, x1, y1] = p.get('geometry').split(',').map(Number);
      const box = outlineRings({ type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] });
      near = f => boundaryDistanceFt(box, f) <= ring;
    }
    return new Response(JSON.stringify({ features: features.filter(near) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return calls;
}

test('road frontage: measured from the parcel boundary, not the interior point', async () => {
  const calls = stubRoads([LANCASTER, PRIVATE_FAR]);
  const point = await lookupRoadAccess({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON });
  assert.ok(point.distanceFt > 550, `the interior point is ${point.distanceFt} ft from the road`);
  const fr = await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: PARCEL });
  assert.equal(fr.status, 'found');
  assert.ok(Math.abs(fr.distanceFt - 30) <= 1, `${fr.distanceFt} ft from the lot line`);
  assert.equal(fr.road.name, 'LANCASTER RD');
  assert.equal(fr.publicFrontage, true);
  assert.equal(fr.searchedFt, 100, 'the first ring answered');
  assert.ok(calls.some(c => c.type === 'esriGeometryEnvelope'), 'the outline is asked as its bounding box');

  // A centerline crossing the parcel: 0 ft.
  stubRoads([CROSSING]);
  const through = await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: PARCEL });
  assert.deepEqual([through.distanceFt, through.publicFrontage], [0, false]);

  // Only a private road 400 ft away: found at the 660 ft ring, no frontage.
  stubRoads([PRIVATE_FAR]);
  const far = await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: PARCEL });
  assert.equal(far.status, 'found');
  assert.ok(Math.abs(far.distanceFt - 400) <= 2);
  assert.equal(far.publicFrontage, false);

  // A public road farther than ROAD_FRONTAGE_FT is not frontage.
  const off = { ...LANCASTER, geometry: { paths: [[[LON - 0.01, northLat(ROAD_FRONTAGE_FT + 20)], [LON + 0.01, northLat(ROAD_FRONTAGE_FT + 20)]]] } };
  stubRoads([off]);
  assert.equal((await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: PARCEL })).publicFrontage, false);

  stubRoads([]);
  const none = await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: PARCEL });
  assert.deepEqual([none.status, none.distanceFt, none.publicFrontage, none.searchedFt], ['none_within', null, false, 1320]);

  globalThis.fetch = async () => new Response('down', { status: 500 });
  assert.equal((await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: PARCEL })).status, 'source_unavailable');
  assert.equal((await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: null })).status, 'invalid_geometry');
  assert.equal((await lookupRoadFrontage({ state: 'MT', county: 'Stevens', geometry: PARCEL })).status, 'not_configured');
});

const postCost = (body, env = {}) => worker.fetch(new Request('https://acresx.test/api/cost-context', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env, { waitUntil() {} });
const JOB_ENV = { [INDEX_JOB]: true };

test('POST /api/cost-context: frontage only for the index job with an outline; the report body answers as before', async () => {
  const calls = stubRoads([LANCASTER]);
  const report = await (await postCost({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON })).json();
  assert.equal('frontage' in report.roadAccess, false, 'the browser body gets the same answer as before');
  const index = await (await postCost({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON, geometry: PARCEL }, JOB_ENV)).json();
  assert.equal(index.roadAccess.distanceFt, report.roadAccess.distanceFt, 'the driveway distance is unchanged');
  assert.equal(index.roadAccess.frontage.publicFrontage, true);

  // An HTTP caller sending an outline: ignored, no extra county queries, the point answer.
  calls.length = 0;
  const http = await postCost({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON, geometry: PARCEL }, { EXPLORE_ENABLED: 'true', INDEX_JOB: 'true' });
  assert.equal(http.status, 200);
  assert.deepEqual(await http.json(), report);
  assert.ok(calls.length > 0 && calls.every(c => c.type === 'esriGeometryPoint'), 'only the point search was asked');

  // The pipeline's body carries the outline, and its in-process env is the job's.
  const body = costContextBody({ parcel: { type: 'Feature', properties: { _stateCode: 'ID', _countyDisplay: 'Kootenai' }, geometry: PARCEL } }, { state: 'ID', county: 'Kootenai' });
  assert.deepEqual(body.geometry, PARCEL);
  const seen = [];
  await makeApi({ handler: { fetch: async (request, env) => { seen.push(env?.[INDEX_JOB]); return new Response('{}'); } } })('/api/cost-context', body);
  assert.deepEqual(seen, [true]);
});

test('POST /api/cost-context: a malformed or huge outline degrades to the point answer (200), never throws', async () => {
  const calls = stubRoads([LANCASTER]);
  const report = await (await postCost({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON })).json();
  const ring = n => Array.from({ length: n }, (_, i) => [LON + 0.001 * Math.cos(i), LAT + 0.001 * Math.sin(i)]);
  const bad = [
    { type: 'MultiPolygon', coordinates: {} },
    { type: 'Polygon', coordinates: 'x' },
    { type: 'Polygon', coordinates: [[['a', 'b'], [1, 2], [3, 4]]] },
    { type: 'Polygon', coordinates: [[[LON, LAT], [LON, 400], [LON + 1, LAT]]] },
    { type: 'MultiPolygon', coordinates: [[null]] },
    { type: 'Point', coordinates: [LON, LAT] },
    { type: 'Polygon', coordinates: [ring(200000)] }
  ];
  for (const geometry of bad) {
    calls.length = 0;
    const r = await postCost({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON, geometry }, JOB_ENV);
    assert.equal(r.status, 200, JSON.stringify(geometry).slice(0, 60));
    assert.deepEqual(await r.json(), report, 'the old-shape body');
    assert.ok(calls.every(c => c.type === 'esriGeometryPoint'), 'no frontage queries');
  }
  assert.equal((await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: { type: 'Polygon', coordinates: [ring(200000)] } })).status, 'invalid_geometry');
  // Just under the cap is measured.
  assert.equal((await lookupRoadFrontage({ state: 'ID', county: 'Kootenai', geometry: { type: 'Polygon', coordinates: [ring(ROAD_FRONTAGE_MAX_VERTICES)] } })).available, true);
});

test('road columns: from the frontage answer; a failed frontage lookup is a missing road layer', () => {
  const ra = frontage => ({ available: true, status: 'found', distanceFt: 576, road: { name: 'LANCASTER RD', public: true }, nearestPublic: null, source: { name: 'Kootenai roads' }, frontage });
  assert.deepEqual(indexRoad(ra({ available: true, status: 'found', distanceFt: 30, publicFrontage: true })), { distanceFt: 30, public: 1 });
  assert.deepEqual(indexRoad(ra({ available: true, status: 'none_within', distanceFt: null, publicFrontage: false })), { distanceFt: null, public: 0 });
  // No frontage answer: unknown, never the interior-point distance.
  assert.deepEqual(indexRoad(ra(undefined)), { distanceFt: null, public: null });
  const failed = ra({ available: false, status: 'source_unavailable', error: 'Road centerline layer unavailable' });
  assert.deepEqual(indexRoad(failed), { distanceFt: null, public: null });
  const last = { parcel: { properties: {} }, wells: [], costContext: { roadAccess: failed } };
  assert.equal(layerStatuses(last, { sections: {}, followups: { costContext: 'done' } }).road.status, 'unavailable');
  assert.equal(followupFailed('costContext', last.costContext), true, 'asked again like a failed road layer');
  assert.equal(followupFailed('costContext', { roadAccess: ra({ available: true, status: 'found', distanceFt: 0, publicFrontage: true }) }), false);
});

// ---- Explore's land type from the stored columns (the reported parcels)

const INDEX_SCHEMA = new URL('../migrations-index/0001_parcel_index.sql', import.meta.url);
test('land type: a frontage parcel with usable power is improved; no usable power is unknown, not raw', async () => {
  const inner = fakeD1({ migration: INDEX_SCHEMA });
  inner.sqlite.prepare("INSERT INTO index_meta (key, value, updated_at) VALUES ('county:kootenai', '{}', '2027-01-01')").run();
  const add = (id, last) => {
    const c = layerColumns({ parcel: { properties: {} }, wells: [], ...last });
    const row = { county_key: 'kootenai', parcel_id: id, parcel_id_norm: id, state: 'ID', inclusion_reason: 'rural_acreage', lat: LAT, lng: LON, acres: 5, improved: 0, source_hash: 'h', first_seen_at: 'x', pulled_at: 'x',
      power_line_distance_ft: c.power_line_distance_ft, power_line_source: c.power_line_source, road_distance_ft: c.road_distance_ft, road_public: c.road_public };
    const cols = Object.keys(row);
    inner.sqlite.prepare(`INSERT INTO parcels (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(k => row[k]));
  };
  const frontage = { available: true, status: 'found', distanceFt: 30, publicFrontage: true };
  const roads = fr => ({ costContext: { roadAccess: { available: true, status: 'found', distanceFt: 576, road: { public: false }, frontage: fr } } });
  // 0661000A001A: power 1 ft (Avista map), public Lancaster Rd along the north edge.
  add('0661000A001A', { utility: ['AVISTA CORP'], powerIntelligence: pi(AVISTA, { available: false }, HIFLD), ...roads(frontage) });
  // 51N05W191200: only a HIFLD line 3,797 ft away.
  add('51N05W191200', { utility: ['KOOTENAI ELECTRIC'], powerIntelligence: pi({ status: 'no_verified_distance', estimatedDistanceFt: null }, { available: false }, HIFLD), ...roads(frontage) });
  // Usable power 1 ft, but the nearest road is a private lane 400 ft from the boundary.
  add('RAW1', { utility: ['AVISTA CORP'], powerIntelligence: pi(AVISTA, { available: false }, HIFLD), ...roads({ available: true, status: 'found', distanceFt: 400, publicFrontage: false }) });
  const res = await worker.fetch(new Request('https://acresx.test/api/explore/search?limit=50'), { EXPLORE_ENABLED: 'true', INDEX_DB: inner }, { waitUntil() {} });
  const body = await res.json();
  const by = Object.fromEntries(body.results.map(r => [r.parcel_id, [r.land_type, r.power_line_distance_ft, r.power_line_source]]));
  assert.deepEqual(by, {
    '0661000A001A': ['improved', 1, 'utility_map'],
    '51N05W191200': ['unknown', null, 'transmission_only'],
    RAW1: ['raw', 1, 'utility_map']
  });
});

// ---- The rules bump re-plans every stored parcel

test('rules: the inputs version bump makes every stored parcel score again (not skip, not a rescore)', () => {
  assert.equal(PIPELINE_INPUTS_VERSION, 2);
  for (const county of ['spokane', 'kootenai']) {
    const rules = rulesFor(county);
    assert.equal(rules.pipeline_inputs_version, 2);
    const before = inputsKey({ ...rules, pipeline_inputs_version: 1 });
    const now = inputsKey(rules);
    assert.notEqual(before, now, county);
    const existing = { index_status: 'active', source_hash: 'h', layers_missing: null, scored_at: '2026-12-30T00:00:00Z', score_version: 'same' };
    const opts = { sourceHash: 'h', inputsVersion: now, scoreVersion: 'same', now: '2027-01-01T00:00:00Z' };
    assert.deepEqual(plan(existing, { inputs_version: before }, opts), { action: 'score', why: 'rules_version' }, county);
    assert.deepEqual(plan(existing, { inputs_version: now }, opts), { action: 'skip', why: 'current' });
  }
});
