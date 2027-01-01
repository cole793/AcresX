// Offline tests for the parcel index batch job (pipeline/, docs/explore-index.md Phase 1 step 2):
// the inclusion rule and exclusion codes, the city-limits overlay, degraded layers, resume/skip
// and that the stored score is score-core.js's score. globalThis.fetch is stubbed (the county
// layers answer from synthetic parcels below; every other host fails), and the in-process report
// calls answer from a recorded fixture (test/fixtures/index-spokane-23123.9051.json, recorded
// 2026-11-24 from the live handlers with well project names, permits and the situs removed).
// Nothing here touches the network.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { decide, needsOutline, preExclusion, smallWithoutOutline, INCLUSION_REASONS } from '../pipeline/inclusion.mjs';
import { MIN_VACANT_ACRES } from '../pipeline/config.mjs';
import * as spokane from '../pipeline/counties/spokane.mjs';
import { preparePolygons, parcelSamples, pointInIndexed, sharesByKey } from '../pipeline/overlay.mjs';
import { pointInRings, coverageShares, ringsFromGeometry } from '../src/shared/polygon-coverage.js';
import { openIndexDb } from '../pipeline/db.mjs';
import { runIndex, plan, parseArgs } from '../pipeline/build-index.mjs';
import { scoreParcel, sourceHash } from '../pipeline/score-parcel.mjs';
import { createHash } from 'node:crypto';
import { SPOKANE_ASSESSOR_FIELDS } from '../src/counties/spokane-assessor.js';
import { rehydrateInputs, scoreOf, useFlag, SINGLE_FAMILY_USE, MANUFACTURED_HOME_USE } from '../pipeline/columns.mjs';
import { politeFetch, requestScope, newCounter, MemoryCache } from '../pipeline/runtime.mjs';
import { setPageRetry } from '../pipeline/arcgis.mjs';
import { INCLUDE_MIN_ACRES, USER_AGENT } from '../pipeline/config.mjs';
import worker from '../src/index.js';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/index-spokane-23123.9051.json', import.meta.url), 'utf8'));

// An independent copy of the score core (its own vm context), to check the pipeline's numbers.
const core = (() => { const c = vm.createContext({}); vm.runInContext(readFileSync(new URL('../public/score-core.js', import.meta.url), 'utf8'), c); return c.AcresXScoreCore; })();

const realFetch = globalThis.fetch;
setPageRetry({ retries: 1, backoffMs: [0] });
beforeEach(() => { globalThis.fetch = async () => { throw new Error('network disabled in tests'); }; });
afterEach(() => { globalThis.fetch = realFetch; });

// ---- 1. Inclusion rule

test('INCLUDE_MIN_ACRES comes from pipeline/config.mjs and is 1 acre', () => {
  assert.equal(INCLUDE_MIN_ACRES, 1);
  assert.deepEqual([...INCLUSION_REASONS], ['rural_acreage', 'rural_improved', 'rural_vacant_small', 'city_acreage']);
});

test('inclusion rule: the four inclusion reasons', () => {
  const base = { id: 'X', codeReason: null, hasGeometry: true, publicLand: { coversMost: false, touches: false } };
  assert.deepEqual(decide({ ...base, acres: 10, inCity: 0, improved: 0 }), { included: true, reason: 'rural_acreage' });
  assert.deepEqual(decide({ ...base, acres: 10, inCity: 0, improved: 1 }), { included: true, reason: 'rural_improved' });
  assert.deepEqual(decide({ ...base, acres: 10, inCity: 0, improved: null }), { included: true, reason: 'rural_acreage' }, 'unknown improvement: acreage test only');
  assert.deepEqual(decide({ ...base, acres: 0.3, inCity: 0, improved: 0 }), { included: true, reason: 'rural_vacant_small' });
  assert.deepEqual(decide({ ...base, acres: 1, inCity: 1, improved: 1 }), { included: true, reason: 'city_acreage' }, 'exactly the cutoff counts');
  assert.deepEqual(decide({ ...base, acres: 5, inCity: 1, improved: 0 }), { included: true, reason: 'city_acreage' });
});

test('inclusion rule: small parcels, the cutoff and a failed city layer', () => {
  const base = { id: 'X', codeReason: null, hasGeometry: true, publicLand: null };
  assert.equal(decide({ ...base, acres: 0.99, inCity: 1, improved: 0 }).reason, 'city_small');
  assert.equal(decide({ ...base, acres: 0.5, inCity: 0, improved: 1 }).reason, 'small_improved');
  assert.equal(decide({ ...base, acres: 0.5, inCity: 0, improved: null }).reason, 'small_unknown_improvement');
  // City-limits layer down: kept on acreage, never dropped for being "maybe in a city".
  assert.deepEqual(decide({ ...base, acres: 3, inCity: null, improved: 1 }), { included: true, reason: 'rural_improved' });
  assert.equal(decide({ ...base, acres: 0.5, inCity: null, improved: 0 }).reason, 'city_unknown_small');
  assert.equal(decide({ ...base, acres: 3, inCity: 0, improved: 0 }, 5).reason, 'rural_vacant_small', 'the cutoff is a parameter');
  assert.equal(decide({ ...base, acres: 10, inCity: 0, improved: 0, hasGeometry: false }).reason, 'no_geometry');
  assert.equal(decide({ ...base, id: '', acres: 10, inCity: 0, improved: 0 }).reason, 'no_id');
});

test('only parcels that can still be included need an outline', () => {
  assert.equal(needsOutline({ acres: 2, improved: 1 }), true);
  assert.equal(needsOutline({ acres: 0.3, improved: 0 }), true, 'small vacant: the city test decides');
  assert.equal(needsOutline({ acres: 0.3, improved: 1 }), false);
  assert.equal(needsOutline({ acres: 0.3, improved: null }), false);
  assert.equal(needsOutline({ acres: null, improved: 1 }), true, 'no assessor acres: the outline area decides');
  assert.equal(smallWithoutOutline({ improved: 1 }), 'small_improved');
  assert.equal(preExclusion({ id: 'A', codeReason: 'condo' }).excluded, 'condo');
});

// ---- 2. Exclusion codes

test('Spokane exclusion codes follow docs/explore-index.md section 1', () => {
  const reason = code => spokane.codeExclusion({ propUseCode: code });
  for (const c of ['14', '50']) assert.equal(reason(c), 'condo', c);
  for (const c of ['16', '21', '26', '39', '51', '53', '59', '61', '64', '66', '43', '44', '46']) assert.equal(reason(c), 'commercial_industrial', c);
  for (const c of ['41', '42', '45', '47', '48', '49']) assert.equal(reason(c), 'right_of_way', c);
  assert.equal(reason('67'), 'public_land');
  // Kept: residential, resource and undeveloped land (decided by the acreage and city rules).
  // 68-77 institutional (2027-01-01): see 'Spokane non-buildable land' below.
  for (const c of ['68', '69', '71', '72', '76', '77']) assert.equal(reason(c), 'institutional', c);
  for (const c of ['11', '12', '13', '15', '17', '18', '19', '73', '74', '81', '83', '88', '91', '94', null]) assert.equal(reason(c), null, String(c));
  assert.equal(reason('9'), null, 'a one-digit code is read as 09');
});

test('public land: PAD-US Fee covering most of a parcel, or an exempt-government code with Fee land touching it', () => {
  const base = { id: 'X', codeReason: null, hasGeometry: true, acres: 20, inCity: 0, improved: 0 };
  assert.equal(decide({ ...base, publicLand: { coversMost: true, touches: true } }).reason, 'public_land');
  assert.equal(decide({ ...base, publicLand: { coversMost: false, touches: true }, publicHint: true }).reason, 'public_land');
  assert.equal(decide({ ...base, publicLand: { coversMost: false, touches: false }, publicHint: true }).reason, 'rural_acreage', 'an unconfirmed exemption code alone does not exclude');
  assert.equal(decide({ ...base, publicLand: { coversMost: false, touches: true }, publicHint: false }).reason, 'rural_acreage');
  for (const code of ['GOVT', 'WATD', 'CEM', 'govt']) assert.equal(spokane.publicHint({ exmpCode: code }), true, code);
  for (const code of ['SA', 'DOR', 'OPER', null]) assert.equal(spokane.publicHint({ exmpCode: code }), false, String(code));
});

test('no owner, taxpayer or mailing field is ever requested', () => {
  for (const fields of [spokane.ATTRIBUTE_FIELDS, spokane.OUTLINE_FIELDS, spokane.PADUS_FEE_FIELDS]) {
    assert.doesNotMatch(fields, /owner|taxpayer|mail|Own_Name|Mang_Name|\*/i, fields);
  }
});

// ---- Synthetic county layers for the stubbed fetch

const LAT = 47.8;
const square = (lon, lat, acres) => {
  const side = Math.sqrt(acres * 4046.8564224);
  const dy = side / 111320 / 2, dx = side / (111320 * Math.cos(lat * Math.PI / 180)) / 2;
  return { x0: lon - dx, x1: lon + dx, y0: lat - dy, y1: lat + dy };
};
const esriRect = ({ x0, x1, y0, y1 }) => ({ rings: [[[x0, y0], [x0, y1], [x1, y1], [x1, y0], [x0, y0]]] }); // clockwise = outer
const CHENEY = { x0: -117.60, x1: -117.56, y0: 47.47, y1: 47.51 };
const FAIRCHILD = { x0: -117.68, x1: -117.62, y0: 47.60, y1: 47.64 };

// pid, assessor acres, code, exemption, improved, centre
const PARCELS = [
  ['10001.0001', 10, '91', null, 0, [-117.30, LAT]],
  ['10001.0002', 0.3, '91', null, 0, [-117.28, LAT]],
  ['10001.0003', 0.3, '11', null, 1, [-117.58, 47.49]],
  ['10001.0004', 5, '11', null, 1, [-117.585, 47.495]],
  ['10001.0005', 0.5, '91', null, 0, [-117.575, 47.485]],
  ['10001.0006', 2, '14', null, 1, [-117.26, LAT]],
  ['10001.0007', 3, '45', null, 0, [-117.24, LAT]],
  ['10001.0008', 3, '53', null, 1, [-117.22, LAT]],
  ['10001.0009', 3, '67', null, 1, [-117.20, LAT]],
  ['10001.0010', 20, '91', 'GOVT', 0, [-117.18, LAT]],
  ['10001.0011', 40, '91', null, 0, [-117.16, LAT]],
  ['10001.0012', 20, '91', 'GOVT', 0, [-117.14, LAT]],
  ['10001.0013', 3, '11', null, 1, [-117.12, LAT]],
  ['10001.0014', 2, '91', null, 0, [-117.10, LAT]], // no outline on the parcel layer
  ['10001.0015', 10, '91', null, 0, [-117.65, 47.62]] // Fairchild AFB: outside city limits
];
const EXPECTED = {
  '10001.0001': 'rural_acreage', '10001.0002': 'rural_vacant_small', '10001.0004': 'city_acreage', '10001.0012': 'rural_acreage',
  '10001.0013': 'rural_improved', '10001.0015': 'rural_acreage'
};
const box = Object.fromEntries(PARCELS.map(([pid, acres, , , , [lon, lat]]) => [pid, square(lon, lat, acres)]));
// PAD-US Fee: state land over 80% of 10001.0011 (x from its west edge), local land over 20% of 10001.0010.
const fee = (b, share, ownType) => ({ attributes: { OBJECTID: 1, Category: 'Fee', Own_Type: ownType, Unit_Nm: 'Test unit' }, geometry: esriRect({ x0: b.x0 - 0.001, x1: b.x0 + (b.x1 - b.x0) * share, y0: b.y0 - 0.001, y1: b.y1 + 0.001 }) });
const PADUS = [fee(box['10001.0011'], 0.8, 'STAT'), fee(box['10001.0010'], 0.2, 'LOC'), fee(box['10001.0012'], 1.0, 'NGO')];

let assessedExtra = {};
let attrOverride = {}; // pid -> attributes replacing the synthetic ones (e.g. a current-use code and vacant_land_flag)
function attributesOf([pid, acres, code, exmp, improved]) {
  const land = 100000, assessed = (improved ? 300000 : land) + (assessedExtra[pid] || 0);
  return { PID_NUM: pid, prop_use_code: code, exmp_code: exmp, acreage: acres, land_value: land, assessed_amt: assessed, taxable_amt: assessed, asmt_year: 2027, ...(attrOverride[pid] || {}) };
}

// Stubbed county servers. Records every request body (to check the fields asked for).
// forbid: a regex on the path answered with an ArcGIS-style JSON HTTP 403 (gismo refusing the job).
function countyFetch({ failCity = false, forbid = null } = {}) {
  const seen = [];
  const fn = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const params = new URLSearchParams(init.body ? String(init.body) : url.search);
    seen.push({ host: url.host, path: url.pathname, outFields: params.get('outFields'), userAgent: new Headers(init.headers).get('User-Agent') });
    const ok = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (forbid && forbid.test(url.pathname)) return new Response('{"error":{"code":403,"message":"Forbidden"}}', { status: 403, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname.includes('/ISDSDE/LandCapacityAnalysis/MapServer/0/query')) {
      if (params.get('returnCountOnly')) return ok({ count: PARCELS.length });
      const where = params.get('where') || '';
      const rows = PARCELS.filter(p => where === '1=1' || where.includes(`'${p[0]}'`));
      const offset = Number(params.get('resultOffset') || 0), size = Number(params.get('resultRecordCount') || 2000);
      return ok({ features: rows.slice(offset, offset + size).map(p => ({ attributes: attributesOf(p) })) });
    }
    if (url.pathname.includes('/Assessor/Parcels/MapServer/0/query')) {
      const where = params.get('where') || '';
      const rows = PARCELS.filter(p => where.includes(`'${p[0]}'`) && p[0] !== '10001.0014');
      return ok({ features: rows.map(([pid, acres]) => ({ attributes: { PID_NUM: pid, acreage: acres, site_city: 'CHENEY', site_zip: '99004', site_address: '' }, geometry: esriRect(box[pid]) })) });
    }
    if (url.pathname.includes('/SCOUT/PermittingLookup/MapServer/0/query')) {
      if (failCity) return new Response('Service Unavailable', { status: 500 });
      return ok({ features: [
        { attributes: { NAME: 'Cheney', MUNITYP: 'City' }, geometry: esriRect(CHENEY) },
        { attributes: { NAME: 'Fairchild Air Force Base', MUNITYP: 'Other' }, geometry: esriRect(FAIRCHILD) },
        { attributes: { NAME: 'Spokane County', MUNITYP: 'Other' }, geometry: esriRect({ x0: -117.9, x1: -117.0, y0: 47.2, y1: 48.1 }) }
      ] });
    }
    if (url.pathname.includes('/Protection_Mechanism_Category_PADUS/FeatureServer/0/query')) return ok({ features: PADUS });
    throw new Error(`network disabled in tests (${url.host})`);
  };
  fn.seen = seen;
  return fn;
}

// In-process report calls from the recorded fixture. parcel-search answers with the synthetic
// parcel itself; failing: paths (or 'hazards:flood') answered with HTTP 502.
function fixtureApi({ failing = [], parcelFor } = {}) {
  const calls = [];
  const api = async (path, body) => {
    calls.push({ path, body });
    const key = body?.kind ? `${path.replace('/api/', '')}:${body.kind}` : path.replace('/api/', '');
    if (failing.includes(key)) return { ok: false, status: 502, data: { error: `${key} down (test)` } };
    if (path === '/api/parcel-search') {
      const parcel = parcelFor?.(body.parcelId);
      if (parcel) return { ok: true, status: 200, data: { available: true, state: 'WA', county: 'Spokane', parcel } };
    }
    const hit = FIXTURE.calls.find(c => c.path === path && (c.kind || null) === (body?.kind || body?.service || null));
    if (!hit) return { ok: false, status: 404, data: { error: 'not recorded' } };
    return { ok: hit.ok, status: hit.status, data: JSON.parse(JSON.stringify(hit.data)) };
  };
  api.calls = calls;
  return api;
}

const FAST = { retries: 0 };
const ISO = '2026-11-24T08:00:00.000Z';
let tick = 0;
const clock = () => new Date(Date.parse(ISO) + (tick++) * 1000).toISOString();

async function run(db, { fetchImpl = countyFetch(), api, ...rest } = {}) {
  const options = { ...parseArgs([]), db, fetchImpl, api: api || fixtureApi({ parcelFor: syntheticParcel }), assembleOptions: FAST, log: () => {}, now: clock, gitSha: 'test', cache: true, hostIntervals: {} /* no gismo pacing in tests */, ...rest };
  return runIndex(options);
}
async function syntheticParcelAsync(pid) { return (await spokane.fetchOutlines([pid])).get(pid); }
const PARCEL_FEATURES = new Map();
function syntheticParcel(pid) { return PARCEL_FEATURES.get(pid) || null; }
async function loadParcelFeatures() {
  globalThis.fetch = countyFetch();
  for (const [pid] of PARCELS) { const f = await syntheticParcelAsync(pid); if (f) PARCEL_FEATURES.set(pid, f); }
}

// ---- 3. City-limits overlay

test('city limits: the majority of the parcel decides; Fairchild AFB and no polygon are outside', () => {
  const polygons = preparePolygons([
    { attributes: { NAME: 'Cheney', MUNITYP: 'City' }, geometry: esriRect(CHENEY) },
    { attributes: { NAME: 'Fairchild Air Force Base', MUNITYP: 'Other' }, geometry: esriRect(FAIRCHILD) }
  ]);
  const limits = { polygons };
  const at = b => parcelSamples({ type: 'Polygon', coordinates: [[[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1], [b.x0, b.y0]]] });
  const inside = spokane.cityOf(at({ x0: -117.59, x1: -117.585, y0: 47.49, y1: 47.495 }), limits);
  assert.equal(inside.inCity, 1);
  assert.equal(inside.cityName, 'City of Cheney');
  // 70% inside the city: inside.
  const mostly = spokane.cityOf(at({ x0: -117.567, x1: -117.557, y0: 47.49, y1: 47.495 }), limits);
  assert.equal(mostly.inCity, 1);
  // 30% inside: outside (unincorporated land covers more of it).
  const edge = spokane.cityOf(at({ x0: -117.557, x1: -117.547, y0: 47.49, y1: 47.495 }), limits);
  assert.equal(edge.inCity, 0);
  assert.equal(edge.cityName, null);
  assert.equal(spokane.cityOf(at({ x0: -117.66, x1: -117.64, y0: 47.61, y1: 47.62 }), limits).inCity, 0, 'Fairchild AFB is not a city');
  assert.equal(spokane.cityOf(at({ x0: -117.3, x1: -117.29, y0: 47.8, y1: 47.81 }), limits).inCity, 0);
});

test('the indexed point test is polygon-coverage.js pointInRings, and the shares are coverageShares', () => {
  // A star with a hole and a second part: concave edges, many vertices, even-odd parts.
  const star = [];
  for (let k = 0; k <= 400; k++) { const a = (k % 400) / 400 * 2 * Math.PI, r = k % 2 ? 0.01 : 0.02; star.push([-117.3 + r * Math.cos(a), 47.8 + r * Math.sin(a)]); }
  const hole = [[-117.302, 47.798], [-117.298, 47.798], [-117.298, 47.802], [-117.302, 47.802], [-117.302, 47.798]];
  const part = [[-117.25, 47.78], [-117.24, 47.78], [-117.24, 47.79], [-117.25, 47.79], [-117.25, 47.78]];
  const features = [{ attributes: { NAME: 'A' }, geometry: { rings: [star, hole, part] } }, { attributes: { NAME: 'B' }, geometry: esriRect({ x0: -117.31, x1: -117.29, y0: 47.79, y1: 47.81 }) }];
  const [prepared] = preparePolygons(features);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < 3000; k++) {
    const x = -117.33 + rnd() * 0.1, y = 47.77 + rnd() * 0.05;
    assert.equal(pointInIndexed(x, y, prepared.indexed), pointInRings(x, y, ringsFromGeometry(features[0].geometry)), `${x},${y}`);
  }
  const parcel = parcelSamples({ type: 'Polygon', coordinates: [[[-117.315, 47.795], [-117.285, 47.795], [-117.285, 47.805], [-117.315, 47.805], [-117.315, 47.795]]] });
  const keyOf = a => a.NAME;
  assert.deepEqual(sharesByKey(parcel, preparePolygons(features), keyOf), coverageShares(parcel.samples, features, keyOf));
});

// ---- 4-6. The run: rule, degraded layers, resume/skip, stored score

test('a run applies the rule with the stubbed county layers and records the run', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  const fetchImpl = countyFetch();
  const result = await run(db, { fetchImpl });
  assert.equal(result.status, 'succeeded', result.notes.join('; '));
  const rows = db.raw.prepare('SELECT parcel_id, inclusion_reason, in_city, city_name, acres, acres_source, improved FROM parcels ORDER BY parcel_id').all();
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.parcel_id, r.inclusion_reason])), EXPECTED);
  const city = rows.find(r => r.parcel_id === '10001.0004');
  assert.equal(city.in_city, 1);
  assert.equal(city.city_name, 'City of Cheney');
  assert.equal(rows.find(r => r.parcel_id === '10001.0015').in_city, 0);
  assert.equal(rows.find(r => r.parcel_id === '10001.0001').acres_source, 'assessor');
  const runRow = db.raw.prepare('SELECT * FROM index_runs').get();
  assert.equal(runRow.status, 'succeeded');
  assert.equal(runRow.min_acres, 1);
  assert.equal(runRow.pulled_count, PARCELS.length);
  assert.equal(runRow.included_count, Object.keys(EXPECTED).length);
  assert.deepEqual(JSON.parse(runRow.excluded_json), {
    condo: 1, right_of_way: 1, commercial_industrial: 1, public_land: 3, small_improved: 1, city_small: 1, no_geometry: 1
  });
  assert.equal(JSON.parse(runRow.rules_json).score_rules_version, core.SCORE_RULES_VERSION);
  // Bulk requests: named fields only, and the job's User-Agent.
  for (const r of fetchImpl.seen) {
    assert.doesNotMatch(String(r.outFields || ''), /owner|taxpayer|mail|Own_Name|\*/i, r.path);
    assert.equal(r.userAgent, USER_AGENT);
  }
  db.close();
});

test('a failed city-limits layer keeps parcels on the acreage test with in_city NULL', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  const result = await run(db, { fetchImpl: countyFetch({ failCity: true }) });
  assert.match(result.notes.join(' '), /city limits unavailable/);
  const rows = db.raw.prepare('SELECT parcel_id, inclusion_reason, in_city FROM parcels').all();
  assert.ok(rows.length >= 5);
  for (const r of rows) assert.equal(r.in_city, null, r.parcel_id);
  assert.equal(rows.find(r => r.parcel_id === '10001.0004').inclusion_reason, 'rural_improved', 'acreage test only');
  assert.equal(rows.some(r => r.parcel_id === '10001.0002'), false, 'small parcels need the city test');
  const layer = db.raw.prepare("SELECT status FROM parcel_layers WHERE layer = 'city_limits' AND parcel_id = '10001.0001'").get();
  assert.equal(layer.status, 'unavailable');
  db.close();
});

test('a gismo 403 before scoring stops the run: nothing scored, nothing removed, recorded as stopped', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  const fetchImpl = countyFetch({ forbid: /\/SCOUT\/PermittingLookup\/MapServer\/0\/query$/ });
  const result = await run(db, { fetchImpl });
  assert.equal(result.status, 'stopped', result.notes.join('; '));
  assert.match(result.notes.join('; '), /stopped: gismo\.spokanecounty\.org answered HTTP 403 \(county_403\)/);
  assert.equal(result.stats.hosts.stopped['gismo.spokanecounty.org'].status, 403);
  const gismo = fetchImpl.seen.filter(r => r.host === 'gismo.spokanecounty.org');
  assert.match(gismo.at(-1).path, /PermittingLookup/, 'nothing was sent to gismo after the 403');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM parcels').get().n, 0);
  assert.equal(db.raw.prepare('SELECT status FROM index_runs').get().status, 'stopped');
  db.close();
});

test('a gismo 403 while scoring stops the run after the parcels in flight', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  const fetchImpl = countyFetch({ forbid: /\/SCOUT\/ZoningLookup\/MapServer\/3\/query$/ });
  const inner = fixtureApi({ parcelFor: syntheticParcel });
  // The zoning handler asks gismo (as /api/zoning-permits does when the store cannot answer).
  const api = async (path, body) => {
    if (path === '/api/zoning-permits') { try { await globalThis.fetch('https://gismo.spokanecounty.org/arcgis/rest/services/SCOUT/ZoningLookup/MapServer/3/query', { method: 'POST' }); } catch { /* degraded */ } }
    return inner(path, body);
  };
  const result = await run(db, { fetchImpl, api, concurrency: 1 });
  assert.equal(result.status, 'stopped', result.notes.join('; '));
  assert.match(result.notes.join('; '), /gismo\.spokanecounty\.org answered HTTP 403/);
  assert.equal(result.stats.scored, 1, 'only the parcel in flight is written');
  assert.ok(Object.keys(EXPECTED).length > 1);
  assert.equal(fetchImpl.seen.filter(r => /ZoningLookup/.test(r.path)).length, 1, 'the 403 was not retried');
  assert.equal(result.stats.removed, 0);
  db.close();
});

// Run 48392678761 (2026-12-09): the 3DEP, SDA, USFS canopy, EPQS and Overpass budgets ran out
// after ~17,800 of 21,424 parcels. The handlers fall back on a refused request (terrain tiles, the
// Esri soil copy, fewer wells), so the layers read 'ok' and nothing showed the gap.
test('a spent host budget stops the run; a parcel with a request refused for budget is not written, and the next run scores it', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  const inner = fixtureApi({ parcelFor: syntheticParcel });
  // Each parcel's land analysis asks 3DEP twice (as getSamples and its retry do) and, like the
  // handlers, carries on with a backup when a request fails.
  const api = async (path, body) => {
    if (path === '/api/land-analysis') {
      for (let i = 0; i < 2; i++) { try { await globalThis.fetch('https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/getSamples', { method: 'POST' }); } catch { /* degraded */ } }
    }
    return inner(path, body);
  };
  const ok = async () => new Response('{"samples":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  const county = countyFetch();
  const fetchImpl = async (input, init) => (String(typeof input === 'string' ? input : input.url).includes('elevation.nationalmap.gov') ? ok() : county(input, init));
  const logs = [];
  const result = await run(db, { fetchImpl, api, concurrency: 1, hostBudgets: { 'elevation.nationalmap.gov': 3 }, log: line => logs.push(line) });
  assert.equal(result.status, 'stopped', result.notes.join('; '));
  assert.match(result.notes.join('; '), /stopped: budget: elevation\.nationalmap\.gov used its 3 requests/);
  assert.match(result.notes.join('; '), /1 parcels not written/);
  // Parcel 1 used two requests; parcel 2 got one and had one refused; nothing after that started.
  assert.equal(result.stats.scored, 1);
  assert.equal(result.stats.deferred, 1);
  assert.equal(result.stats.included, 2);
  assert.equal(result.stats.hosts.used['elevation.nationalmap.gov'], 3);
  assert.equal(result.stats.hosts.refused['elevation.nationalmap.gov'], 1);
  assert.ok(result.stats.hosts.spent['elevation.nationalmap.gov']);
  assert.equal(result.summary.deferred, 1);
  const written = db.raw.prepare('SELECT parcel_id FROM parcels').all().map(r => r.parcel_id);
  assert.equal(written.length, 1);
  const deferred = result.stats.perParcel.find(p => p.deferred);
  assert.ok(deferred && !written.includes(deferred.pid));
  assert.deepEqual(deferred.budgetRefused, { 'elevation.nationalmap.gov': 1 });
  assert.ok(logs.some(l => l.includes(`${deferred.pid} `) && /not written: 1 requests to elevation\.nationalmap\.gov refused for budget/.test(l)));
  assert.equal(result.stats.removed, 0);
  // The next run has a fresh budget: the deferred parcel and the rest are scored, the written one skipped.
  const next = await run(db, { fetchImpl, api, concurrency: 1 });
  assert.equal(next.status, 'succeeded', next.notes.join('; '));
  assert.equal(next.stats.deferred, 0);
  assert.equal(next.stats.skipped, 1);
  assert.equal(next.stats.plans['score:new'], Object.keys(EXPECTED).length - 1);
  assert.ok(db.getParcel('spokane', deferred.pid), 'the deferred parcel is scored by the next run');
  db.close();
});

test('degraded layers: a failed layer is a NULL column and a status row, never a dropped parcel', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  const api = fixtureApi({ parcelFor: syntheticParcel, failing: ['hazards:flood', 'land-analysis'] });
  await run(db, { api });
  const row = db.getParcel('spokane', '10001.0001');
  assert.ok(row, 'parcel kept');
  assert.equal(row.flood_share_pct, null);
  assert.equal(row.flood_high, null);
  assert.equal(row.flood_zones, null);
  assert.equal(row.slope_mean_pct, null);
  assert.equal(row.septic_grade, null);
  assert.equal(row.layers_missing.split(',').sort().join(','), 'flood,land,slope');
  const layers = Object.fromEntries(db.getLayers('spokane', '10001.0001').map(l => [l.layer, l.status]));
  assert.equal(layers.flood, 'unavailable');
  assert.equal(layers.land, 'unavailable');
  assert.equal(layers.wetlands, 'ok');
  assert.equal(layers.tax, 'not_checked');
  // The score leaves the missing factors out, exactly as the report does.
  const factors = JSON.parse(row.score_factors_json);
  assert.equal(factors.flood.measured, false);
  assert.equal(factors.terrain.measured, false);
  assert.equal(factors.soil.measured, false);
  assert.equal(row.score_factors_measured, 4);
  assert.equal(row.score_rating === 'Provisional' || ['Excellent', 'Good', 'Moderate', 'Challenging'].includes(row.score_rating), true);
  const runRow = db.raw.prepare('SELECT partial_count, layer_failures_json FROM index_runs').get();
  assert.equal(runRow.partial_count, Object.keys(EXPECTED).length);
  assert.equal(JSON.parse(runRow.layer_failures_json).flood, Object.keys(EXPECTED).length);
  db.close();
});

test('every report layer down: the parcel is still stored, Not scored, with each layer flagged', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  const all = ['arcgis', 'utility-territory', 'hazards:flood', 'hazards:wetlands', 'zoning-permits', 'land-analysis', 'public-utilities', 'well-depth-terrain', 'cost-context'];
  await run(db, { api: fixtureApi({ parcelFor: syntheticParcel, failing: all }) });
  const row = db.getParcel('spokane', '10001.0013');
  assert.equal(row.score, null);
  assert.equal(row.score_rating, 'Not scored');
  assert.equal(row.score_factors_measured, 0);
  for (const key of ['flood', 'wetlands', 'land', 'slope', 'zoning', 'wells', 'utility', 'public_utilities']) assert.ok(row.layers_missing.split(',').includes(key), key);
  db.close();
});

test('resume: a second run skips current parcels; a changed source, score version or failed layer is redone', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  await run(db);
  const firstWrites = { ...db.writes };
  assert.equal(firstWrites.parcels, Object.keys(EXPECTED).length);

  const api = fixtureApi({ parcelFor: syntheticParcel });
  const second = await run(db, { api });
  assert.equal(second.stats.skipped, Object.keys(EXPECTED).length);
  assert.equal(second.stats.scored, 0);
  assert.equal(api.calls.length, 0, 'no in-process calls for current parcels');
  assert.deepEqual(second.stats.plans, { 'skip:current': Object.keys(EXPECTED).length });

  // Assessor value changed -> source hash differs -> that parcel only is scored again.
  assessedExtra = { '10001.0013': 5000 };
  try {
    const third = await run(db);
    assert.equal(third.stats.plans['score:source_changed'], 1);
    assert.equal(third.stats.scored, 1);
  } finally { assessedExtra = {}; }
  // Same values again: unchanged layer rows are not rewritten.
  const before = { ...db.writes };
  const fourth = await run(db);
  assert.equal(fourth.stats.plans['score:source_changed'], 1);
  assert.ok(db.writes.layersUnchanged > before.layersUnchanged, 'unchanged layer rows skipped by the change hash');

  // Score rules newer than the stored score: rescored from the stored inputs, no network.
  db.raw.prepare("UPDATE parcels SET score_version = '0', score = 1 WHERE parcel_id = '10001.0001'").run();
  const api5 = fixtureApi({ parcelFor: syntheticParcel });
  const fifth = await run(db, { api: api5 });
  assert.equal(fifth.stats.rescored, 1);
  assert.equal(api5.calls.length, 0);
  const rescored = db.getParcel('spokane', '10001.0001');
  assert.equal(rescored.score_version, String(core.SCORE_RULES_VERSION));
  assert.notEqual(rescored.score, 1);

  // A parcel with a missing layer is asked again on the next run.
  db.raw.prepare("UPDATE parcels SET layers_missing = 'flood' WHERE parcel_id = '10001.0002'").run();
  const sixth = await run(db);
  assert.equal(sixth.stats.plans['score:layer_retry'], 1);
  db.close();
});

test('removal: a parcel gone from the pull is marked removed, but never after a short pull', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  await run(db);
  const saved = PARCELS.splice(PARCELS.findIndex(p => p[0] === '10001.0013'), 1);
  try {
    const second = await run(db);
    assert.equal(second.stats.removed, 1);
    assert.equal(db.getParcel('spokane', '10001.0013').index_status, 'removed');
    assert.equal(db.getParcel('spokane', '10001.0001').index_status, 'active');
  } finally { PARCELS.push(...saved); }
  // A pull with under 90% of the previous count marks nothing.
  const kept = PARCELS.splice(0, 4);
  try {
    const third = await run(db);
    assert.equal(third.stats.removed, 0);
    assert.match(third.notes.join(' '), /nothing marked removed/);
    assert.equal(db.getParcel('spokane', '10001.0002').index_status, 'active');
  } finally { PARCELS.unshift(...kept); }
  db.close();
});

test('plan(): the refresh order', () => {
  const base = { source_hash: 'h', score_version: '1', scored_at: ISO, layers_missing: null, index_status: 'active', inclusion_reason: 'rural_acreage' };
  const opts = { sourceHash: 'h', inputsVersion: 'v', scoreVersion: '1', now: ISO };
  assert.equal(plan(null, null, opts).why, 'new');
  assert.equal(plan(base, { inputs_version: 'v' }, opts).action, 'skip');
  assert.equal(plan(base, { inputs_version: 'v' }, { ...opts, force: true }).why, 'forced');
  assert.equal(plan({ ...base, source_hash: 'x' }, { inputs_version: 'v' }, opts).why, 'source_changed');
  assert.equal(plan(base, { inputs_version: 'old' }, opts).why, 'rules_version');
  assert.equal(plan({ ...base, layers_missing: 'flood' }, { inputs_version: 'v' }, opts).why, 'layer_retry');
  assert.equal(plan({ ...base, scored_at: '2026-01-01T00:00:00Z' }, { inputs_version: 'v' }, opts).why, 'age');
  assert.deepEqual(plan({ ...base, score_version: '0' }, { inputs_version: 'v' }, opts), { action: 'rescore', why: 'score_version' });
  assert.equal(plan({ ...base, index_status: 'removed' }, { inputs_version: 'v' }, opts).why, 'reactivated');
});

test('the stored score is score-core.js\'s score for the recorded Spokane parcel', async () => {
  const parcel = FIXTURE.calls.find(c => c.path === '/api/parcel-search').data.parcel;
  const row = spokane.attributeRow({ PID_NUM: '23123.9051', prop_use_code: '91', acreage: 20.48, land_value: 100000, assessed_amt: 100000, taxable_amt: 100000, asmt_year: 2027 });
  const cand = { pid: '23123.9051', row, bulk: parcel, reason: 'rural_acreage', inCity: 0, cityName: null, acres: 20.48, sourceHash: 'h', cityLayer: { status: 'ok' } };
  const out = await scoreParcel(cand, { api: fixtureApi(), where: spokane.WHERE, county: 'spokane', state: 'WA', labels: spokane.LABELS, now: ISO, runId: 'r', inputsVersion: 'v', assembleOptions: FAST });
  const expected = core.calculate(out.last, { sectionStatus: name => out.sections[name] });
  assert.equal(typeof expected.score, 'number');
  assert.equal(out.row.score, expected.score);
  assert.equal(out.row.score_rating, expected.rating);
  assert.equal(out.row.score_factors_measured, expected.completeness.measured);
  assert.equal(out.row.score_why, expected.why);
  assert.deepEqual(JSON.parse(out.row.score_factors_json), JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(expected.factors).map(([k, f]) => [k, { score: f.score, measured: f.measured }])))));
  assert.equal(out.inputsMatch, true);

  // Written and read back.
  const db = openIndexDb(':memory:');
  db.writeParcel({ row: out.row, layers: out.layers, shape: out.shape, inputs: out.inputs, inputsVersion: 'v', now: ISO, runId: 'r' });
  const stored = db.getParcel('spokane', '23123.9051');
  assert.equal(stored.score, expected.score);
  // The trimmed inputs re-score to the same number without the network.
  const again = rehydrateInputs(JSON.parse(db.getInputs('spokane', '23123.9051').inputs_json));
  assert.equal(core.calculate(again.last, { sectionStatus: n => again.sections[n] }).score, expected.score);
  assert.equal(scoreOf(again.last, again.sections).score, expected.score);
  // The trimmed inputs hold no well project names or addresses.
  assert.doesNotMatch(db.getInputs('spokane', '23123.9051').inputs_json, /ProjectName"\s*:\s*"(?!irrigat|agricultur|industrial|monitor|observation|injection|dewater|geothermal|environmental|remediation|municipal)/i);
  // Columns from the recorded answers.
  assert.equal(stored.zoning_code, 'RT');
  assert.equal(stored.zoning_status, 'gis_match');
  assert.equal(stored.flood_zones.split(',')[0], 'A');
  assert.equal(stored.flood_high, 1);
  assert.ok(stored.flood_share_pct > 0 && stored.flood_share_pct < 100);
  assert.ok(stored.buildable_acres > 0 && stored.buildable_acres < 20.48);
  assert.equal(stored.home_allowed, 1);
  assert.equal(stored.home_allowed_status, 'permitted');
  assert.equal(stored.slope_median_pct, null, 'R7 not done: no median yet');
  const shape = JSON.parse(db.raw.prepare('SELECT geojson FROM parcel_shapes').get().geojson);
  assert.ok(['Polygon', 'MultiPolygon'].includes(shape.type));
  db.close();
});

test('zoning use flags: permitted / not permitted / not mapped', () => {
  const zdp = { available: true, uses: [{ label: 'Single-family dwelling', status: 'permitted' }, { label: 'Manufactured home', status: 'not_permitted' }, { label: 'Manufactured home park', status: 'permitted' }] };
  assert.deepEqual(useFlag(zdp, SINGLE_FAMILY_USE), { allowed: 1, status: 'permitted' });
  assert.deepEqual(useFlag(zdp, MANUFACTURED_HOME_USE), { allowed: 0, status: 'not_permitted' }, 'the park is not the home');
  assert.deepEqual(useFlag({ available: true, uses: [{ label: 'Manufactured home park', status: 'permitted' }] }, MANUFACTURED_HOME_USE), { allowed: null, status: 'not_mapped' });
  assert.deepEqual(useFlag({ available: false, status: 'zone_not_mapped' }, SINGLE_FAMILY_USE), { allowed: null, status: 'not_mapped' });
  assert.deepEqual(useFlag({ available: true, uses: [{ label: 'Single-family dwelling', status: 'conditional' }] }, SINGLE_FAMILY_USE), { allowed: null, status: 'conditional' });
});

// ---- Runtime and parity helpers

test('the fetch wrapper adds the polite User-Agent, counts per parcel and waits out a 429', async () => {
  const sent = [];
  let first = true;
  const inner = async (input, init) => {
    sent.push(new Headers(init.headers).get('User-Agent'));
    if (first) { first = false; return new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }); }
    return new Response('{}', { status: 200 });
  };
  const fetch = politeFetch(inner, { backoff: () => 0 });
  const counter = newCounter();
  const response = await requestScope.run(counter, () => fetch('https://example.test/a', {}));
  assert.equal(response.status, 200);
  assert.equal(counter.requests, 2);
  assert.equal(counter.rateLimited, 1);
  assert.deepEqual(counter.byHost, { 'example.test': 2 });
  assert.deepEqual(sent, [USER_AGENT, USER_AGENT]);
  assert.doesNotMatch(USER_AGENT, /@|https?:/, 'no email or personal link');
  await fetch('https://example.test/b', { headers: { 'User-Agent': 'AcresX/0.5.2' } });
  assert.equal(sent.at(-1), 'AcresX/0.5.2', 'a handler\'s own User-Agent is kept');
  assert.equal(fetch.counter.requests, 1, 'outside a parcel scope: the bulk counter');
});

test('the in-memory Cache API keeps cacheable answers only', async () => {
  const cache = new MemoryCache(2);
  await cache.put('https://x/1', new Response('a', { headers: { 'Cache-Control': 'public, max-age=60' } }));
  await cache.put('https://x/2', new Response('b', { headers: { 'Cache-Control': 'no-store' } }));
  assert.equal(await (await cache.match('https://x/1')).text(), 'a');
  assert.equal(await cache.match('https://x/2'), undefined);
  await cache.put('https://x/3', new Response('c', { headers: { 'Cache-Control': 's-maxage=60' } }));
  await cache.put('https://x/4', new Response('d', { headers: { 'Cache-Control': 's-maxage=60' } }));
  assert.equal(await cache.match('https://x/1'), undefined, 'least recently used first out');
});

test('vacant rural lots under MIN_VACANT_ACRES (0.25 ac, owner 2026-12-01) are excluded', () => {
  const base = { id: '1', codeReason: null, hasGeometry: true, publicLand: null };
  assert.equal(MIN_VACANT_ACRES, 0.25);
  assert.deepEqual(decide({ ...base, acres: 0.25, inCity: 0, improved: 0 }), { included: true, reason: 'rural_vacant_small' }, 'exactly the floor is in');
  assert.deepEqual(decide({ ...base, acres: 0.249, inCity: 0, improved: 0 }), { included: false, reason: 'vacant_under_min' });
  assert.deepEqual(decide({ ...base, acres: 0.05, inCity: 0, improved: 0 }), { included: false, reason: 'vacant_under_min' });
  assert.deepEqual(decide({ ...base, acres: null, inCity: 0, improved: 0 }), { included: false, reason: 'vacant_under_min' }, 'unknown acres cannot pass the floor');
  assert.equal(decide({ ...base, acres: 0.1, inCity: 0, improved: 0 }, 1, 0.05).reason, 'rural_vacant_small', 'the floor is a parameter');
  // The floor touches only small vacant rural lots: big parcels, improved lots and city lots keep their reasons.
  assert.equal(decide({ ...base, acres: 0.1, inCity: 0, improved: 1 }).reason, 'small_improved');
  assert.equal(decide({ ...base, acres: 0.1, inCity: 1, improved: 0 }).reason, 'city_small');
  assert.equal(decide({ ...base, acres: 2, inCity: 0, improved: 0 }).reason, 'rural_acreage');
});

test('the run records the vacant-lot floor in its rules', async () => {
  const { rulesFor } = await import('../pipeline/rules.mjs');
  assert.equal(rulesFor('spokane').min_vacant_acres, 0.25);
});

// ---- Spokane improved: improvement value first, then the assessor's vacant_land_flag
// (handoff/findings.md 2026-12-08). Rows modelled on the live LandCapacityAnalysis/0 rows.

const SPK_ROW = { PID_NUM: '20001.0001', exmp_code: null, acreage: 12.5, asmt_year: 2027, tax_year: 2026 };

test('Spokane improved: the improvement value decides when the values split', () => {
  // Market land 100,000, assessed 340,000: improvements 240,000 -> improved.
  const built = spokane.attributeRow({ ...SPK_ROW, prop_use_code: '11', land_value: 100000, assessed_amt: 340000, taxable_amt: 340000, vacant_land_flag: 'N' });
  assert.equal(built.improved, 1); assert.equal(built.improvedSource, 'improvement_value');
  // Assessed equals market land: no improvements -> vacant.
  const bare = spokane.attributeRow({ ...SPK_ROW, prop_use_code: '91', land_value: 100000, assessed_amt: 100000, taxable_amt: 100000, vacant_land_flag: 'Y' });
  assert.equal(bare.improved, 0); assert.equal(bare.improvedSource, 'improvement_value');
  // The value wins over the flag when both answer (they never disagreed on the live rows).
  const valueWins = spokane.attributeRow({ ...SPK_ROW, prop_use_code: '11', land_value: 100000, assessed_amt: 340000, taxable_amt: 340000, vacant_land_flag: 'Y' });
  assert.equal(valueWins.improved, 1); assert.equal(valueWins.improvedSource, 'improvement_value');
});

test('Spokane improved: current-use land (no improvement value) takes vacant_land_flag', () => {
  // 83 agriculture current use: assessed is current-use land + structures, so the values do not split.
  const ag = { ...SPK_ROW, prop_use_code: '83', land_value: 412000, assessed_amt: 61500, taxable_amt: 61500 };
  assert.equal(spokane.attributeRow(ag).assessment.improvementValue, null, 'no value signal');
  const vacant = spokane.attributeRow({ ...ag, vacant_land_flag: 'Y' });
  assert.equal(vacant.improved, 0); assert.equal(vacant.improvedSource, 'vacant_land_flag');
  const improved = spokane.attributeRow({ ...ag, vacant_land_flag: 'N' });
  assert.equal(improved.improved, 1); assert.equal(improved.improvedSource, 'vacant_land_flag');
  assert.equal(spokane.attributeRow({ ...ag, prop_use_code: '88', vacant_land_flag: 'y' }).improved, 0, 'designated forest, case-insensitive');
  // Reduced land value (assessed below market land, no program code) is the same case.
  assert.equal(spokane.attributeRow({ ...SPK_ROW, prop_use_code: '91', land_value: 90000, assessed_amt: 4000, taxable_amt: 4000, vacant_land_flag: 'Y' }).improved, 0);
});

test('Spokane improved: no value and no usable flag stays unknown, never vacant', () => {
  const ag = { ...SPK_ROW, prop_use_code: '83', land_value: 412000, assessed_amt: 61500, taxable_amt: 61500 };
  for (const flag of [undefined, null, '', ' ', 'U', 'YES', 0]) {
    const row = spokane.attributeRow({ ...ag, vacant_land_flag: flag });
    assert.equal(row.improved, null, `flag ${JSON.stringify(flag)}`); assert.equal(row.improvedSource, null);
  }
  // Placeholder rows (PID_NUM UNKNOWN etc.) carry no values and no flag.
  assert.equal(spokane.attributeRow({ PID_NUM: 'UNKNOWN' }).improved, null);
});

test('Spokane: vacant_land_flag is requested by the index pull only, not by /api/property-assessment', () => {
  assert.ok(spokane.ATTRIBUTE_FIELDS.split(',').includes('vacant_land_flag'));
  assert.ok(!SPOKANE_ASSESSOR_FIELDS.split(',').includes('vacant_land_flag'));
  assert.ok(SPOKANE_ASSESSOR_FIELDS.split(',').every(f => spokane.ATTRIBUTE_FIELDS.split(',').includes(f)));
});

test('source hash: unchanged for value-derived rows, changed only where the flag gives improved', () => {
  const geometry = { type: 'Polygon', coordinates: [[[-117.3, 47.8], [-117.3, 47.81], [-117.29, 47.81], [-117.3, 47.8]]] };
  // The hash as it was before improvedSource existed.
  const before = ({ pid, row }) => createHash('sha256').update(JSON.stringify({
    id: pid, acres: row.acreage, outline: { type: geometry.type, coordinates: geometry.coordinates },
    values: ['landValue', 'improvementValue', 'totalValue', 'taxableValue', 'marketLandValue', 'taxYear'].map(k => row.assessment[k] ?? null),
    propertyClass: row.propUseCode ?? null, exemption: row.exmpCode ?? null
  })).digest('hex').slice(0, 32);
  const byValue = spokane.attributeRow({ ...SPK_ROW, prop_use_code: '11', land_value: 100000, assessed_amt: 340000, taxable_amt: 340000, vacant_land_flag: 'N' });
  assert.equal(sourceHash({ pid: byValue.pid, row: byValue, geometry }), before({ pid: byValue.pid, row: byValue }), 'stored hash still matches: not rescored');
  const ag = { ...SPK_ROW, prop_use_code: '83', land_value: 412000, assessed_amt: 61500, taxable_amt: 61500 };
  const unknown = spokane.attributeRow(ag);
  assert.equal(sourceHash({ pid: unknown.pid, row: unknown, geometry }), before({ pid: unknown.pid, row: unknown }), 'still unknown: not rescored');
  const yes = spokane.attributeRow({ ...ag, vacant_land_flag: 'Y' }), no = spokane.attributeRow({ ...ag, vacant_land_flag: 'N' });
  const hy = sourceHash({ pid: yes.pid, row: yes, geometry }), hn = sourceHash({ pid: no.pid, row: no, geometry });
  assert.notEqual(hy, before({ pid: yes.pid, row: yes }), 'newly resolved: rescored once');
  assert.notEqual(hy, hn, 'a flag change is a source change');
});

test('a run sets improved from vacant_land_flag on current-use land and redoes only that parcel when it changes', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  try {
    await run(db);
    const before = db.getParcel('spokane', '10001.0001');
    assert.equal(before.improved, 0); assert.equal(before.inclusion_reason, 'rural_acreage');

    // Agriculture current use with a structure: the values cannot be split, the flag says not vacant.
    attrOverride = { '10001.0001': { prop_use_code: '83', land_value: 412000, assessed_amt: 61500, taxable_amt: 61500, vacant_land_flag: 'N' } };
    const second = await run(db);
    assert.deepEqual(second.stats.plans, { 'skip:current': Object.keys(EXPECTED).length - 1, 'score:source_changed': 1 });
    let row = db.getParcel('spokane', '10001.0001');
    assert.equal(row.improved, 1); assert.equal(row.inclusion_reason, 'rural_improved');

    attrOverride['10001.0001'].vacant_land_flag = 'Y';
    const third = await run(db);
    assert.equal(third.stats.plans['score:source_changed'], 1);
    row = db.getParcel('spokane', '10001.0001');
    assert.equal(row.improved, 0); assert.equal(row.inclusion_reason, 'rural_acreage');

    // Same flag again: current, nothing redone.
    const fourth = await run(db);
    assert.deepEqual(fourth.stats.plans, { 'skip:current': Object.keys(EXPECTED).length });

    // Flag gone: unknown (NULL), still on the acreage test.
    delete attrOverride['10001.0001'].vacant_land_flag;
    await run(db);
    row = db.getParcel('spokane', '10001.0001');
    assert.equal(row.improved, null); assert.equal(row.inclusion_reason, 'rural_acreage');
  } finally { attrOverride = {}; db.close(); }
});

test('a small current-use lot flagged vacant becomes rural_vacant_small; unflagged it stays out', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  try {
    // 10001.0002 is 0.3 ac rural; as current-use land without a flag its improvement is unknown.
    attrOverride = { '10001.0002': { prop_use_code: '83', land_value: 9000, assessed_amt: 600, taxable_amt: 600 } };
    const first = await run(db);
    assert.equal(db.getParcel('spokane', '10001.0002'), null);
    assert.equal(first.stats.excluded.small_unknown_improvement, 1);
    attrOverride['10001.0002'].vacant_land_flag = 'Y';
    await run(db);
    const row = db.getParcel('spokane', '10001.0002');
    assert.equal(row.improved, 0); assert.equal(row.inclusion_reason, 'rural_vacant_small');
  } finally { attrOverride = {}; db.close(); }
});

// ---- Backup retries (plan 'backup_retry'): a parcel whose stored soil came from the Esri SSURGO
// copy (USDA Soil Data Access down) is scored again by a normal run once SDA answers, with no id
// list. The first retried parcel per layer is the probe: still on the backup -> no more retries.

// The fixture's land answer, with the soil from the backup copy (as src/services/soils.js labels it).
function soilBackupApi({ backupFor = () => true } = {}) {
  const inner = fixtureApi({ parcelFor: syntheticParcel });
  const api = async (path, body) => {
    const r = await inner(path, body);
    if (path === '/api/land-analysis' && r.ok && backupFor(body)) r.data.soil = { ...r.data.soil, backup: true, source: 'Esri SSURGO copy (backup)' };
    return r;
  };
  api.calls = inner.calls;
  return api;
}
const landBackup = (db, pid) => db.getLayers('spokane', pid).find(l => l.layer === 'land')?.backup;
const N_INCLUDED = Object.keys(EXPECTED).length;

test('backup retry: parcels stored on a backup soil answer are rescored once the primary answers; the rest skip:current', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  try {
    // First run: SDA down for one parcel only (its soil from the Esri copy).
    await run(db, { api: soilBackupApi({ backupFor: () => false }) });
    const pid = '10001.0001';
    db.raw.prepare("UPDATE parcel_layers SET backup = 1, source = 'Esri SSURGO copy (backup)' WHERE parcel_id = ? AND layer = 'land'").run(pid);
    assert.equal(landBackup(db, pid), 1);
    assert.deepEqual(db.backupCounts('spokane'), { land: 1 });

    const api = fixtureApi({ parcelFor: syntheticParcel });
    const second = await run(db, { api });
    assert.deepEqual(second.stats.plans, { 'skip:current': N_INCLUDED - 1, 'score:backup_retry': 1 });
    assert.equal(second.stats.scored, 1);
    assert.equal(landBackup(db, pid), 0, 'measured from SDA now');
    assert.ok(second.notes.includes('1 parcels planned to retry backup data (layers: land 1); 1 back on the primary source, 0 still on a backup'), second.notes.join(' | '));
    assert.deepEqual(second.summary.backupRetry.storedBefore, { land: 1 });
    assert.deepEqual(second.summary.backupRetry.remaining, {});
    assert.deepEqual(second.summary.backupRetry.primary, { land: 'up' });
    assert.equal(second.summary.backupRetry.planned, 1);

    // Nothing left on a backup: every parcel is current.
    const third = await run(db);
    assert.deepEqual(third.stats.plans, { 'skip:current': N_INCLUDED });
    assert.equal(third.summary.backupRetry.planned, 0);
    assert.ok(!third.notes.some(n => /backup/.test(n)), third.notes.join(' | '));
  } finally { db.close(); }
});

test('backup retry: primary still down -> the probe stays labelled backup and no other parcel is retried', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  try {
    await run(db, { api: soilBackupApi() });
    for (const pid of Object.keys(EXPECTED)) assert.equal(landBackup(db, pid), 1, pid);
    const scoredBefore = new Map(Object.keys(EXPECTED).map(pid => [pid, db.getParcel('spokane', pid).scored_at]));

    const api = soilBackupApi();
    const second = await run(db, { api, concurrency: 4 });
    assert.deepEqual(second.stats.plans, { 'score:backup_retry': 1, 'skip:backup_primary_down': N_INCLUDED - 1 });
    assert.equal(api.calls.filter(c => c.path === '/api/land-analysis').length, 1, 'only the probe asked for soil');
    assert.equal(second.stats.scored, 1);
    // Still on the backup: written as backup, never as measured.
    for (const pid of Object.keys(EXPECTED)) {
      const land = db.getLayers('spokane', pid).find(l => l.layer === 'land');
      assert.equal(land.backup, 1, pid);
      assert.equal(land.status, 'ok');
      assert.match(land.source, /backup/);
    }
    const changed = Object.keys(EXPECTED).filter(pid => db.getParcel('spokane', pid).scored_at !== scoredBefore.get(pid));
    assert.equal(changed.length, 1, 'only the probe parcel was rescored');
    const b = second.summary.backupRetry;
    assert.equal(b.planned, 1); assert.equal(b.stillBackup, 1); assert.equal(b.recovered, 0); assert.equal(b.skippedPrimaryDown, N_INCLUDED - 1);
    assert.deepEqual(b.primary, { land: 'down' });
    assert.deepEqual(b.remaining, { land: N_INCLUDED });
    const notes = second.notes.join(' | ');
    assert.match(notes, /1 parcels planned to retry backup data \(layers: land 1\); 0 back on the primary source, 1 still on a backup/);
    assert.match(notes, new RegExp(`backup retry: primary for land still down \\(parcel ${changed[0].replace('.', '\\.')}\\); no more land retries this run`));
    assert.match(notes, new RegExp(`${N_INCLUDED - 1} parcels left on backup data \\(primary still down\\)`));

    // The next run, with SDA back: all of them are retried and measured.
    const third = await run(db, { api: fixtureApi({ parcelFor: syntheticParcel }) });
    assert.deepEqual(third.stats.plans, { 'score:backup_retry': N_INCLUDED });
    for (const pid of Object.keys(EXPECTED)) assert.equal(landBackup(db, pid), 0, pid);
  } finally { db.close(); }
});

test('backup retry: at most backupRetryMax parcels per run, the rest wait for the next run', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  try {
    await run(db, { api: soilBackupApi() });
    const second = await run(db, { backupRetryMax: 2 });
    assert.deepEqual(second.stats.plans, { 'score:backup_retry': 2, 'skip:backup_cap': N_INCLUDED - 2 });
    assert.deepEqual(second.summary.backupRetry.remaining, { land: N_INCLUDED - 2 });
    assert.match(second.notes.join(' | '), new RegExp(`${N_INCLUDED - 2} parcels left on backup data \\(backup retry cap 2 reached`));
    const third = await run(db, { backupRetryMax: 2 });
    assert.equal(third.stats.plans['score:backup_retry'], 2);
    assert.deepEqual(third.summary.backupRetry.remaining, { land: N_INCLUDED - 4 });
  } finally { db.close(); }
});

test('backup retry: a newer score version still rescores a parcel left on backup; --mode rescore and pull_only plan no retries', async () => {
  await loadParcelFeatures();
  const db = openIndexDb(':memory:');
  try {
    await run(db, { api: soilBackupApi() });
    db.raw.prepare("UPDATE parcels SET score_version = '0'").run();
    const second = await run(db, { backupRetryMax: 0 });
    assert.deepEqual(second.stats.plans, { 'rescore:score_version': N_INCLUDED });
    const rescore = await run(db, { mode: 'rescore' });
    assert.deepEqual(rescore.stats.plans, { 'rescore:mode': N_INCLUDED });
    const pull = await run(db, { mode: 'pull_only' });
    assert.deepEqual(pull.stats.plans, { 'skip:current': N_INCLUDED });
  } finally { db.close(); }
});

// ---- Spokane non-buildable land (2027-01-01 data-checker spot check of Explore: 7 of the top 10
// Spokane parcels were a subdivision street, Cheney school fields, buildings and parking, and EWU
// campus lawn; a random sample held a stormwater pond, an equipment storage yard and a material
// yard). The rows below are modelled on those parcels: their ids and the land values the
// spot check read, with use codes and words as the assessor layer writes them (the codes of the
// sampled parcels themselves were not read offline). The church is the recorded live row.

const ASSESSOR_FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/spokane-assessor.json', import.meta.url), 'utf8'));
const NON_BUILDABLE = {
  // Cheney school athletic fields: educational services.
  school: { PID_NUM: '13123.0040', prop_use_code: '68', prop_use_desc: 'Educational Services', land_value: 1520000, assessed_amt: 1520000, taxable_amt: 0, exmp_code: 'GOVT', acreage: 18.4, vacant_land_flag: 'Y' },
  // A subdivision street tract: land value $100, no building.
  road: { PID_NUM: '13014.0418', prop_use_code: '91', prop_use_desc: 'Vacant Land', land_value: 100, assessed_amt: 100, taxable_amt: 100, exmp_code: null, acreage: 2.1, vacant_land_flag: 'Y' },
  // A stormwater pond tract: land value $100.
  pond: { PID_NUM: '24134.0417', prop_use_code: '91', prop_use_desc: 'Vacant Land', land_value: 100, assessed_amt: 100, taxable_amt: 100, exmp_code: null, acreage: 1.3, vacant_land_flag: 'Y' },
  // An equipment storage yard filed under a code the lists do not name: the county's words decide.
  storageYard: { PID_NUM: '24072.9044', prop_use_code: '18', prop_use_desc: 'Storage Yard', land_value: 64000, assessed_amt: 64000, taxable_amt: 64000, exmp_code: null, acreage: 4.8, vacant_land_flag: 'Y' },
  // A normal vacant rural lot: stays.
  lot: { PID_NUM: '20002.0001', prop_use_code: '91', prop_use_desc: 'Vacant Land', land_value: 85000, assessed_amt: 85000, taxable_amt: 85000, exmp_code: null, acreage: 10, vacant_land_flag: 'Y' }
};
const spkRow = attrs => spokane.attributeRow({ asmt_year: 2027, tax_year: 2026, ...attrs });

test('Spokane non-buildable land: schools, churches and public-use codes are institutional', () => {
  assert.equal(spokane.codeExclusion(spkRow(NON_BUILDABLE.school)), 'institutional');
  // The recorded live church row (77 "Churches", a Spokane code outside the WAC table).
  const church = ASSESSOR_FIXTURE.answers['35204.2729'].features[0].attributes;
  assert.equal(church.prop_use_code, '77'); assert.equal(church.prop_use_desc, 'Churches');
  assert.equal(spokane.codeExclusion(spokane.attributeRow(church)), 'institutional');
  // The county's words catch a school, church or cemetery under any other code.
  for (const desc of ['Schools', 'College', 'University', 'Church', 'Religious Activities', 'Cemetery', 'Educational Services']) {
    assert.equal(spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.lot, prop_use_code: '18', prop_use_desc: desc })), 'institutional', desc);
  }
  // Words of the home-site classes never match.
  for (const desc of ['Single Unit', 'Other Residential', 'Vacant Land', '91 Undeveloped Land', 'Cur - Use - Ag', 'Designated Forest Lnd', 'Mining', null]) {
    assert.equal(spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.lot, prop_use_desc: desc })), null, String(desc));
  }
});

test('Spokane non-buildable land: storage, parking and material yards are commercial', () => {
  assert.equal(spokane.codeExclusion(spkRow(NON_BUILDABLE.storageYard)), 'commercial_industrial');
  for (const desc of ['Material Yard', 'Equipment Yard', 'Parking', 'Warehousing']) {
    assert.equal(spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.lot, prop_use_code: '91', prop_use_desc: desc })), 'commercial_industrial', desc);
  }
});

test('Spokane non-buildable land: land value <= $100 with no building is a nominal tract', () => {
  assert.equal(spokane.NOMINAL_LAND_VALUE_MAX, 100);
  assert.equal(spokane.codeExclusion(spkRow(NON_BUILDABLE.road)), 'nominal_land_value');
  assert.equal(spokane.codeExclusion(spkRow(NON_BUILDABLE.pond)), 'nominal_land_value');
  assert.equal(spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.road, land_value: 0, assessed_amt: 0, taxable_amt: 1 })), 'nominal_land_value', '$0 land counts');
  assert.equal(spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.road, land_value: 101, assessed_amt: 101, taxable_amt: 101 })), null, 'just over the threshold stays');
  // A building on it: not a tract (the rule needs improved 0).
  assert.equal(spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.road, prop_use_code: '11', assessed_amt: 180100, taxable_amt: 180100 })), null);
  // Current-use land without a vacant flag: improvement unknown, never read as a bare tract.
  assert.equal(spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.road, prop_use_code: '83', vacant_land_flag: null })), null);
  // No values at all: left to the other rules.
  assert.equal(spokane.codeExclusion(spkRow({ PID_NUM: '20002.0009', prop_use_code: '91', acreage: 5 })), null);
  assert.equal(spokane.codeExclusion(spkRow(NON_BUILDABLE.lot)), null, 'a normal vacant rural lot stays');
});

test('Spokane non-buildable land: fully tax-exempt land is out; a personal exemption never decides', () => {
  const exempt = code => spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.lot, taxable_amt: 0, exmp_code: code }));
  for (const code of ['DOR', 'GOVT', 'CEM', 'WATD']) assert.equal(exempt(code), 'tax_exempt', code);
  for (const code of ['SA', 'SB', 'SC', null, '']) assert.equal(exempt(code), null, String(code));
  assert.equal(spokane.codeExclusion(spkRow({ ...NON_BUILDABLE.lot, taxable_amt: 40000, exmp_code: 'DOR' })), null, 'a partial exemption stays');
});

test('Spokane inclusion rules are recorded per run but leave the stored inputs current', async () => {
  const { rulesFor, inputsKey } = await import('../pipeline/rules.mjs');
  const rules = rulesFor('spokane');
  assert.equal(rules.inclusion_rules.version, 2);
  assert.equal(rules.inclusion_rules.nominal_land_value_max, 100);
  const { inclusion_rules, ...before } = rules;
  assert.equal(inputsKey(rules), inputsKey(before), 'kept parcels are not fetched again for an inclusion change');
  assert.equal(rulesFor('kootenai').inclusion_rules, undefined, 'Kootenai unchanged');
});

// A read-only D1 stand-in over the pipeline's local SQLite (same schema as acresx-index).
function d1Over(sqlite) {
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    async first() { assert.match(sql, /^\s*SELECT\b/i); const r = sqlite.prepare(sql).get(...params); return r ? { ...r } : null; },
    async all() { assert.match(sql, /^\s*SELECT\b/i); return { results: sqlite.prepare(sql).all(...params).map(r => ({ ...r })), success: true, meta: {} }; }
  });
  return { prepare: sql => statement(sql) };
}

test('the next full run removes non-buildable parcels the index already holds, rescores nothing, and Explore stops listing them', async () => {
  const added = Object.entries(NON_BUILDABLE).map(([, a], i) => [a.PID_NUM, a.acreage, a.prop_use_code, a.exmp_code, 0, [-117.08 + i * 0.02, LAT + 0.05]]);
  const church = ASSESSOR_FIXTURE.answers['35204.2729'].features[0].attributes;
  added.push([church.PID_NUM, 3, '77', 'DOR', 0, [-117.08, LAT + 0.08]]);
  for (const [pid, acres, , , , [lon, lat]] of added) box[pid] = square(lon, lat, acres);
  PARCELS.push(...added);
  attrOverride = Object.fromEntries([...Object.values(NON_BUILDABLE).map(a => [a.PID_NUM, a]), [church.PID_NUM, { ...church, acreage: 3 }]]);
  const gone = ['13123.0040', '13014.0418', '24134.0417', '24072.9044', '35204.2729'];
  const db = openIndexDb(':memory:');
  try {
    await loadParcelFeatures();
    const first = await run(db);
    assert.equal(first.status, 'succeeded', first.notes.join('; '));
    assert.equal(first.stats.excluded.institutional, 2);
    assert.equal(first.stats.excluded.nominal_land_value, 2);
    assert.equal(first.stats.excluded.commercial_industrial, 2, 'the storage yard and the synthetic 53');
    assert.equal(db.getParcel('spokane', '20002.0001').inclusion_reason, 'rural_acreage', 'the normal lot is in');
    assert.equal(JSON.parse(db.raw.prepare('SELECT rules_json FROM index_runs').get().rules_json).inclusion_rules.version, 2);

    // The index as the rules before this change left it: these parcels stored and active (a copy
    // of the normal lot's row under each id, as the D1 index holds them today).
    const cols = db.raw.prepare('PRAGMA table_info(parcels)').all().map(c => c.name);
    for (const pid of gone) {
      db.raw.prepare(`INSERT INTO parcels (${cols.join(', ')}) SELECT ${cols.map(c => (c === 'parcel_id' ? '?' : c === 'parcel_id_norm' ? '?' : c)).join(', ')} FROM parcels WHERE county_key = 'spokane' AND parcel_id = '20002.0001'`).run(pid, pid.replace('.', ''));
    }
    const explore = async () => {
      const env = { EXPLORE_ENABLED: 'true', INDEX_DB: d1Over(db.raw) };
      const res = await worker.fetch(new Request('https://acresx.test/api/explore/search?county=spokane&limit=100'), env, { waitUntil() {} });
      assert.equal(res.status, 200);
      return (await res.json()).results.map(r => r.parcel_id ?? r.id);
    };
    const listedBefore = await explore();
    for (const pid of gone) assert.ok(listedBefore.includes(pid), `${pid} listed before the run`);

    const second = await run(db);
    assert.equal(second.status, 'succeeded', second.notes.join('; '));
    assert.equal(second.stats.removed, gone.length);
    for (const pid of gone) assert.equal(db.getParcel('spokane', pid).index_status, 'removed', pid);
    assert.equal(second.stats.scored + second.stats.rescored, 0, 'no kept parcel is scored again');
    assert.deepEqual(second.stats.plans, { 'skip:current': Object.keys(EXPECTED).length + 1 });
    assert.equal(db.getParcel('spokane', '20002.0001').index_status, 'active');

    const listedAfter = await explore();
    for (const pid of gone) assert.ok(!listedAfter.includes(pid), `${pid} not listed after the run`);
    assert.ok(listedAfter.includes('20002.0001'), 'the normal lot is still listed');
  } finally {
    for (const [pid] of added) { PARCELS.splice(PARCELS.findIndex(p => p[0] === pid), 1); delete box[pid]; PARCEL_FEATURES.delete(pid); }
    attrOverride = {};
    db.close();
  }
});
