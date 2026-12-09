// Washington well records: only water-supply well reports feed the nearby-well list and the
// depth estimates (2026-12-09, owner bug report on Spokane 53331.9018: "average well depth about
// 10 ft" from shallow sampling and geotechnical borings, while the water wells around the parcel
// are about 300 ft). The mapping lives in src/states/washington/wells.js; public/index.html keeps
// a one-line copy (waWellKind) for the browser's findWells, and pipeline/report-inputs.mjs uses the
// Worker's. Offline: Ecology answers come from a recording, filtered by the request's where clause
// with the local store's SQL evaluator (pipeline/store/where.mjs), so NULL semantics match.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as turf from '@turf/turf';
import { washingtonWellKind, findWashingtonWellCandidates, WA_WELL_WHERE, ECOLOGY_WELLS } from '../src/states/washington/wells.js';
import { wellDepthTerrain, median } from '../src/services/well-depth-terrain.js';
import { TERRAIN_TILES_URL, clearTerrainTileMemo } from '../src/services/terrain-tiles.js';
import { ELEVATION_IMAGE_SERVICE } from '../src/services/elevation.js';
import { compileWhere } from '../pipeline/store/where.mjs';
import * as R from '../pipeline/report-inputs.mjs';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/wa-wells-spokane-53331.9018.json', import.meta.url), 'utf8'));
const HOME = FIXTURE.home;
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const plain = v => JSON.parse(JSON.stringify(v));
const realFetch = globalThis.fetch;
const realCaches = globalThis.caches;
beforeEach(() => { clearTerrainTileMemo(); delete globalThis.caches; globalThis.fetch = async () => { throw new Error('network disabled in tests'); }; });
afterEach(() => { globalThis.fetch = realFetch; if (realCaches === undefined) delete globalThis.caches; else globalThis.caches = realCaches; });

// Every (WellProjectType, WellSubType) pair in the layer (statewide distinct-values query, 2026-12-09).
const DISTINCT = [
  ['Water', 'Water (Cased)', 'water'], ['Water', null, 'water'], ['Water', 'Water (Dug)', 'water'], ['Water', 'Monitoring', 'other'],
  [null, null, 'unknown'],
  ['Resource Protection', 'Resource Protection (Other)', 'other'], ['Resource Protection', 'Monitoring', 'other'], ['Resource Protection', 'Injection', 'other'],
  ['Resource Protection', 'Piezometer', 'other'], ['Resource Protection', 'Vapor Extraction', 'other'], ['Resource Protection', 'Vibrating Wire Piezometer', 'other'],
  ['Resource Protection', 'Remediation', 'other'], ['Resource Protection', 'Instrumentation', 'other'], ['Resource Protection', null, 'other'], ['Resource Protection', 'Geotechnical', 'other'],
  ['Environmental Boring', 'Water Sampling', 'other'],
  ['Soil Boring', 'Geotechnical', 'other'], ['Soil Boring', 'Soil Sampling', 'other'], ['Soil Boring', 'Vapor Sampling', 'other'],
  ['Dewatering', 'Dewatering', 'other'], ['Ground Source', 'Ground Source Heat Pump', 'other'], ['Ground Source', 'Grounding', 'other'],
  ...['Geotechnical', 'Dewatering', 'Soil Sampling', 'Unknown', 'Monitoring', 'Water Sampling', 'Water (Cased)', 'Remediation', 'Vapor Sampling', 'Resource Protection (Other)',
    'Piezometer', 'Injection', 'Ground Source Heat Pump', 'Water (Dug)', 'Instrumentation', 'Grounding'].map(s => ['Decommissioning', s, 'decommissioned'])
];
// Edge cases: blank strings, case, a project type Ecology might add later.
const EDGES = [['', '', 'unknown'], ['  water ', 'water (cased)', 'water'], [null, 'Unknown', 'unknown'], [null, 'Water (Cased)', 'water'], [null, 'Geotechnical', 'other'], ['Decommission', null, 'decommissioned'], ['Some New Type', 'X', 'unknown']];

// The page's inline definitions (one line each), run in a vm with a fetch that answers /api/arcgis
// wells requests from `rows` filtered by the request's where clause and envelope.
function pageContext(rows) {
  const sent = [];
  const fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    sent.push(body);
    return new Response(JSON.stringify(ecologyAnswer(rows, body.params)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const names = ['WELL_URL', 'PARCEL_URL', 'arcQuery', 'parcelPolygons', 'parcelDistanceMiles', 'parcelContainsPoint', 'waWellKind', 'findWells'];
  const lines = names.map(n => html.split('\n').find(l => new RegExp(`^(?:async )?function ${n}\\(|^const ${n}=`).test(l)));
  assert.ok(lines.every(Boolean), 'public/index.html defines each of these on one line');
  const context = vm.createContext({ turf, fetch, console: { warn() {}, log() {} }, JSON, Math, Number, String, Array, Error, Response, Object, Promise, isFinite });
  vm.runInContext(`${lines.join('\n')}\n;globalThis.__page={${names.join(',')}};`, context);
  return { page: context.__page, sent };
}

const FIELDS = ['ID', 'CompletedDepth', 'WorkCompletionDate', 'WellProjectType', 'WellSubType', 'StaticWaterLvl'];
function ecologyAnswer(rows, params) {
  const where = compileWhere(params.where || '1=1', FIELDS);
  const env = params.geometry ? JSON.parse(params.geometry) : null;
  const inside = ([x, y]) => !env || (x >= env.xmin && x <= env.xmax && y >= env.ymin && y <= env.ymax);
  return { type: 'FeatureCollection', features: plain(rows.features.filter(f => where(f.properties) && inside(f.geometry.coordinates))) };
}

// Ecology + flat ground (every point at the homesite's 2,393 ft), for the terrain service.
function stubTerrain(rows, { ignoreWhere = false } = {}) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url ?? String(input);
    calls.push(url);
    if (url.startsWith(ECOLOGY_WELLS)) {
      const params = Object.fromEntries(new URL(url).searchParams);
      return new Response(JSON.stringify(ecologyAnswer(rows, ignoreWhere ? { ...params, where: '1=1' } : params)), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith(TERRAIN_TILES_URL)) return new Response('', { status: 404 });
    if (url.startsWith(`${ELEVATION_IMAGE_SERVICE}/getSamples`)) {
      const body = init.body ?? (typeof input === 'object' && input.body ? await input.clone().text() : '');
      const points = JSON.parse(new URLSearchParams(String(body)).get('geometry')).points;
      return new Response(JSON.stringify({ samples: points.map((p, i) => ({ locationId: i, value: String(2393 * 0.3048) })) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('not stubbed', { status: 404 });
  };
  return calls;
}

const miles = (f, home = HOME) => turf.distance(turf.point([home.lon, home.lat]), f, { units: 'miles' });
const typedWater = FIXTURE.wells.features.filter(f => washingtonWellKind(f.properties) === 'water');

test('WellProjectType/WellSubType mapping: every value in the layer, and the browser copy agrees', () => {
  const { page } = pageContext({ features: [] });
  for (const [t, s, kind] of [...DISTINCT, ...EDGES]) {
    const p = { WellProjectType: t, WellSubType: s };
    assert.equal(washingtonWellKind(p), kind, `${t} / ${s}`);
    assert.equal(page.waWellKind(p), kind, `index.html waWellKind: ${t} / ${s}`);
  }
  assert.equal(R.waWellKind, washingtonWellKind, 'the pipeline uses the Worker mapping');
  // The query asks Ecology for exactly the water and untyped records.
  const where = compileWhere(WA_WELL_WHERE, FIELDS);
  for (const [t, s, kind] of DISTINCT) assert.equal(where({ WellProjectType: t, WellSubType: s }), kind === 'water' || kind === 'unknown' || (t === 'Water'), `${t} / ${s}`);
});

test('53331.9018: the recorded box holds the shallow sampling and geotechnical borings of the bug report', () => {
  const kinds = FIXTURE.wells.features.map(f => washingtonWellKind(f.properties));
  assert.ok(kinds.filter(k => k === 'other').length >= 30);
  const sampling = FIXTURE.wells.features.filter(f => f.properties.WellProjectType === 'Environmental Boring');
  assert.ok(sampling.length >= 3 && sampling.every(f => Number(f.properties.CompletedDepth) <= 13 && new Date(f.properties.WorkCompletionDate).getUTCFullYear() === 2003));
  // The water wells nearest the homesite are about 300 ft.
  const nearest = typedWater.sort((a, b) => miles(a) - miles(b)).slice(0, 5).map(f => Number(f.properties.CompletedDepth));
  assert.ok(median(nearest) >= 240 && median(nearest) <= 360, `nearest water wells ${nearest}`);
});

test('53331.9018 browser list: five water wells, no sampling or geotechnical borings; the pipeline copy agrees', async () => {
  const { page, sent } = pageContext(FIXTURE.wells);
  const wells = await page.findWells(plain(FIXTURE.parcel));
  assert.notEqual(wells.lookupFailed, true);
  assert.equal(wells.length, 5);
  assert.equal(sent[0].params.where, WA_WELL_WHERE);
  for (const w of wells) {
    assert.equal(w.properties.WellProjectType, 'Water');
    assert.equal(w.properties._waterSupplyWell, true);
  }
  const depths = wells.map(w => Number(w.properties.CompletedDepth));
  assert.ok(Math.min(...depths) >= 150, `depths ${depths}`);
  // The pipeline copy sends the same request and returns the same list.
  const api = async (path, body) => ({ ok: true, status: 200, data: ecologyAnswer(FIXTURE.wells, body.params) });
  assert.deepEqual(plain(await R.findWellsWA(plain(FIXTURE.parcel), api)), plain(wells));
});

test('53331.9018 terrain estimate: about 300 ft from the water wells, not 10 ft from borings', async () => {
  stubTerrain(FIXTURE.wells);
  const a = await wellDepthTerrain({ state: 'WA', lat: HOME.lat, lon: HOME.lon }, { budgetMs: 8000 });
  assert.equal(a.available, true, JSON.stringify(a).slice(0, 300));
  const e = a.estimate;
  assert.equal(e.confidence, 'moderate');
  const expected = median(typedWater.sort((a, b) => miles(a) - miles(b)).slice(0, 8).map(f => Number(f.properties.CompletedDepth)));
  assert.equal(e.depthFt, Math.round(expected / 10) * 10);
  assert.ok(e.depthFt >= 200, `estimate ${e.depthFt} ft`);
  const ids = new Set(typedWater.map(f => String(f.properties.ID)));
  assert.ok(e.wells.every(w => ids.has(w.id)), 'only typed water wells (5+ found, so the untyped are left out)');
});

test('the adapter drops non-water records even if the server returns every type', async () => {
  stubTerrain(FIXTURE.wells, { ignoreWhere: true });
  const rows = await findWashingtonWellCandidates({ lat: HOME.lat, lon: HOME.lon, miles: 2 });
  assert.ok(rows.length > 0);
  assert.ok(rows.every(r => ['water', 'unknown'].includes(washingtonWellKind(r.properties))));
  assert.ok(rows.some(r => r.properties._waterSupplyWell === true) && rows.some(r => r.properties._waterSupplyWell === null));
  assert.ok(!rows.some(r => /Decommission/.test(r.properties.WellProjectType)));
  const a = await wellDepthTerrain({ state: 'WA', lat: HOME.lat, lon: HOME.lon }, { budgetMs: 8000 });
  assert.ok(a.estimate.depthFt >= 200, `estimate ${a.estimate.depthFt} ft`);
});

// Synthetic records around a point: typed water wells farther out, untyped records closer in.
const at = (dMi, bearing, props) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: turf.destination(turf.point([HOME.lon, HOME.lat]), dMi, bearing, { units: 'miles' }).geometry.coordinates.map(c => Number(c.toFixed(7))) }, properties: { ID: Math.round(dMi * 1000 + bearing), StaticWaterLvl: null, WorkCompletionDate: null, ...props } });
const water = (dMi, depth, b = 0) => at(dMi, b, { WellProjectType: 'Water', WellSubType: 'Water (Cased)', CompletedDepth: String(depth) });
const untyped = (dMi, depth, b = 90) => at(dMi, b, { WellProjectType: null, WellSubType: null, CompletedDepth: String(depth) });
const boring = (dMi, depth, b = 180) => at(dMi, b, { WellProjectType: 'Soil Boring', WellSubType: 'Geotechnical', CompletedDepth: String(depth) });
const decommissioned = (dMi, depth, b = 270) => at(dMi, b, { WellProjectType: 'Decommissioning', WellSubType: 'Unknown', CompletedDepth: String(depth) });
const box = features => ({ type: 'FeatureCollection', features });
const square = (() => { const d = 0.0003; const { lon, lat } = HOME; return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d], [lon - d, lat - d]]] } }; })();

test('records with no type are kept but never ahead of typed water wells (browser list)', async () => {
  // Three typed water wells and nearer untyped records: the three typed ones, plus the two nearest untyped.
  const few = box([water(1.2, 300, 0), water(1.4, 320, 30), water(1.6, 280, 60), untyped(0.2, 40), untyped(0.3, 50, 100), untyped(0.4, 60, 110), boring(0.1, 8), decommissioned(0.1, 12)]);
  let { page } = pageContext(few);
  let wells = await page.findWells(plain(square));
  assert.deepEqual(wells.map(w => w.properties._waterSupplyWell === true).sort(), [false, false, true, true, true]);
  assert.deepEqual(wells.filter(w => !w.properties._waterSupplyWell).map(w => w.properties.CompletedDepth), ['40', '50']);
  assert.ok(wells.every((w, i) => i === 0 || w.properties._distance >= wells[i - 1].properties._distance), 'shown nearest first');
  // Five typed water wells: the untyped are left out, however close.
  const enough = box([...few.features, water(1.7, 310, 90), water(1.8, 330, 120)]);
  ({ page } = pageContext(enough));
  wells = await page.findWells(plain(square));
  assert.equal(wells.length, 5);
  assert.ok(wells.every(w => w.properties._waterSupplyWell === true));
  // Only untyped records: they are used (better than nothing).
  ({ page } = pageContext(box([untyped(0.5, 200), untyped(0.6, 220, 100), untyped(0.7, 240, 110), untyped(0.8, 260, 120), untyped(0.9, 280, 130), boring(0.1, 8)])));
  wells = await page.findWells(plain(square));
  assert.equal(wells.length, 5);
  assert.ok(wells.every(w => w.properties._waterSupplyWell === null));
});

test('records with no type are kept but never ahead of typed water wells (terrain estimate)', async () => {
  // Fewer than 5 typed water wells: the untyped count too (all at similar elevation here).
  stubTerrain(box([water(1.2, 300, 0), water(1.4, 320, 30), untyped(0.2, 100), untyped(0.3, 120, 100), untyped(0.4, 140, 110), boring(0.1, 8), decommissioned(0.1, 12)]));
  let a = await wellDepthTerrain({ state: 'WA', lat: HOME.lat, lon: HOME.lon }, { budgetMs: 8000 });
  assert.equal(a.estimate.comparableCount, 5);
  assert.equal(a.estimate.depthFt, 140);
  // Five typed water wells: only they count.
  stubTerrain(box([water(1.2, 300, 0), water(1.4, 320, 30), water(1.5, 340, 60), water(1.6, 360, 90), water(1.7, 380, 120), untyped(0.2, 100), untyped(0.3, 120, 100), boring(0.1, 8)]));
  a = await wellDepthTerrain({ state: 'WA', lat: HOME.lat, lon: HOME.lon }, { budgetMs: 8000 });
  assert.equal(a.estimate.comparableCount, 5);
  assert.equal(a.estimate.depthFt, 340);
});

// ---- On-parcel well match (/api/existing-well, Spokane): the same mapping

const assessorStub = { features: [{ attributes: { PID_NUM: '53331.9018', owner_name: '', site_address: '' } }] };
async function existingWell(ecology) {
  const { handleExistingWell } = await import('../src/services/existing-well.js');
  const asked = [];
  globalThis.fetch = async input => {
    const url = typeof input === 'string' ? input : input.url ?? String(input);
    asked.push(url);
    // Everything but Ecology is the assessor query, answered here (never contacted).
    const body = url.startsWith(ECOLOGY_WELLS) ? ecology(Object.fromEntries(new URL(url).searchParams)) : assessorStub;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const res = await handleExistingWell(new Request('https://x/api/existing-well', { method: 'POST', body: JSON.stringify({ state: 'WA', county: 'Spokane', parcelId: '53331.9018', geometry: FIXTURE.parcel.geometry }) }));
  return { body: await res.json(), ecology: asked.find(u => u.startsWith(ECOLOGY_WELLS)) };
}
const onParcel = (id, props) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [HOME.lon, HOME.lat] }, properties: { ID: id, CompletedDepth: '12.0', ParcelNumber: '53331.9018', ...props } });
const BORINGS = [onParcel(1, { WellProjectType: 'Soil Boring', WellSubType: 'Geotechnical' }), onParcel(2, { WellProjectType: 'Decommissioning', WellSubType: 'Water (Cased)' }),
  onParcel(3, { WellProjectType: 'Environmental Boring', WellSubType: 'Water Sampling' }), onParcel(4, { WellProjectType: 'Resource Protection', WellSubType: 'Monitoring' })];

test('existing-well: a geotechnical boring or decommissioning record on the parcel is not "Possible existing well"', async () => {
  let { body, ecology } = await existingWell(params => ecologyAnswer(box(BORINGS), params));
  assert.equal(new URL(ecology).searchParams.get('where'), WA_WELL_WHERE);
  assert.equal(body.status, 'no_match');
  assert.equal(body.match, null);
  assert.equal(body.candidateCount, 0);
  // A typed water well, or an untyped record, on the parcel still matches.
  ({ body } = await existingWell(params => ecologyAnswer(box([...BORINGS, onParcel(5, { WellProjectType: 'Water', WellSubType: 'Water (Cased)', CompletedDepth: '300.0' })]), params)));
  assert.equal(body.status, 'strong_match');
  assert.equal(body.match.id, 5);
  assert.equal(body.match.waterSupplyWell, true);
  ({ body } = await existingWell(params => ecologyAnswer(box([...BORINGS, onParcel(6, { WellProjectType: null, WellSubType: null, CompletedDepth: '280.0' })]), params)));
  assert.equal(body.status, 'strong_match');
  assert.equal(body.match.id, 6);
  assert.equal(body.match.waterSupplyWell, null);
});

test('existing-well: non-water records are dropped even if Ecology ignores the where clause', async () => {
  const { body } = await existingWell(() => box(plain(BORINGS)));
  assert.equal(body.status, 'no_match');
  assert.equal(body.candidateCount, 0);
});

// ---- Re-index scope: only WA parcels are fetched again

test('re-index scope: Spokane (WA) parcels plan a re-score, Kootenai (ID) parcels plan none', async () => {
  const { rulesFor, inputsKey, stateOfCounty } = await import('../pipeline/rules.mjs');
  const { plan } = await import('../pipeline/build-index.mjs');
  const { WA_WELL_RECORDS_VERSION } = await import('../src/states/washington/wells.js');
  const { wellTerrainRulesVersion, wellTerrainCacheKey } = await import('../src/services/well-depth-terrain.js');
  assert.equal(stateOfCounty('spokane'), 'WA');
  assert.equal(stateOfCounty('kootenai'), 'ID');
  // The rules each county was keyed on before this change: well terrain rules 5 everywhere, no
  // WA well-records version.
  const before = county => { const r = { ...rulesFor(county), well_terrain_rules_version: 5 }; delete r.wa_well_records_version; return r; };
  assert.equal(rulesFor('spokane').wa_well_records_version, WA_WELL_RECORDS_VERSION);
  assert.equal(rulesFor('spokane').well_terrain_rules_version, wellTerrainRulesVersion('WA'));
  assert.equal('wa_well_records_version' in rulesFor('kootenai'), false);
  assert.deepEqual(rulesFor('kootenai'), before('kootenai'), 'Kootenai rules unchanged');

  const now = '2026-12-09T12:00:00Z', scoreVersion = 'v';
  const tally = (county, n) => {
    const stored = inputsKey(before(county)), inputsVersion = inputsKey(rulesFor(county));
    const out = {};
    for (let i = 0; i < n; i++) {
      const existing = { index_status: 'active', source_hash: `h${i}`, layers_missing: 0, scored_at: '2026-12-05T00:00:00Z', score_version: scoreVersion };
      const p = plan(existing, { inputs_version: stored }, { sourceHash: `h${i}`, inputsVersion, scoreVersion, now });
      out[p.why] = (out[p.why] || 0) + 1;
    }
    return out;
  };
  assert.deepEqual(tally('kootenai', 200), { current: 200 }, 'no Kootenai parcel is fetched again or re-scored');
  assert.deepEqual(tally('spokane', 200), { rules_version: 200 }, 'every stored Spokane parcel is fetched and scored again');

  // The Worker's terrain cache: ID and MT keep their keys (and cached answers); WA moves on.
  assert.equal(wellTerrainCacheKey('ID', 47.7, -116.8).rules, 5);
  assert.equal(wellTerrainCacheKey('MT', 45.7, -108.5).rules, 5);
  assert.equal(wellTerrainCacheKey('WA', 47.4, -117.1).rules, 6);
});
