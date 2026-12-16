// Existing-well match for Kootenai (ID) and Stevens (WA) (POST /api/existing-well; owner request
// 2026-12-15, Kootenai 0J4290010040: the map shows a well inside the parcel, the report had no
// match). Offline: fetch is stubbed with answers recorded 2026-12-15 from IDWR Wells, the
// Kootenai parcel layer (owner query), Washington Ecology well reports and the Stevens assessor,
// owner names replaced with FIXTURE placeholders (test/fixtures/existing-well-*.json).
// Also: Spokane keeps its answer, other counties stay not_supported, the dashboard card names IDWR.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { configureUpstream } from '../src/shared/upstream.js';
import { idahoWellKind, idwrPrecision, IDAHO_WELL_WHERE, IDAHO_NON_WATER_USES } from '../src/services/existing-well-idaho.js';
import { WA_WELL_WHERE } from '../src/states/washington/wells.js';
import { makeClock, makeContext, makeFetch, readPublic } from './ui-harness.js';

const KC = JSON.parse(readFileSync(new URL('./fixtures/existing-well-kootenai-0J4290010040.json', import.meta.url), 'utf8'));
const ST = JSON.parse(readFileSync(new URL('./fixtures/existing-well-stevens-0434801.json', import.meta.url), 'utf8'));
const NAMES = /FIXTURE|PARCELOWNER|WELLOWNER/;
const PERSONAL_KEYS = /^(owner|ownerName|currentOwner|taxpayer\w*|Name|file_as_na|OwnerName|WellAddress|wellAddress)$/i;

const realFetch = globalThis.fetch;
let restoreUpstream, calls;
beforeEach(() => { restoreUpstream = configureUpstream({ backoffMs: 0, log: () => {} }); calls = []; });
afterEach(() => { globalThis.fetch = realFetch; restoreUpstream(); });

const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const down = () => new Response('down', { status: 500 });
const clone = value => JSON.parse(JSON.stringify(value));
// routes: { idwr, kcOwner, ecology, stevens, spokane } -> a body, a Response, or a function(url).
function stub(routes) {
  globalThis.fetch = async input => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(url);
    const pick = url.host === 'gis.idwr.idaho.gov' ? routes.idwr
      : url.host === 'map.kcgov.us' ? routes.kcOwner
      : url.pathname.includes('/WR/FeatureServer/9/') ? routes.ecology
      : url.host === 'gis.stevenscountywa.gov' ? routes.stevens
      : url.host === 'gismo.spokanecounty.org' ? routes.spokane
      : undefined;
    if (pick === undefined) throw new Error(`unexpected request ${url.host}${url.pathname}`);
    const value = typeof pick === 'function' ? pick(url) : pick;
    return value instanceof Response ? value : json(value);
  };
}
async function post(body) {
  const response = await worker.fetch(new Request('https://acresx.test/api/existing-well', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), {}, { waitUntil() {} });
  return { response, body: await response.json() };
}
function keysDeep(value, out = []) {
  if (Array.isArray(value)) value.forEach(v => keysDeep(v, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { out.push(k); keysDeep(v, out); }
  return out;
}
function assertNoOwner(value, where) {
  assert.deepEqual(keysDeep(value).filter(k => PERSONAL_KEYS.test(k)), [], `${where}: no owner or well-address keys`);
  assert.doesNotMatch(JSON.stringify(value), NAMES, `${where}: neither the parcel owner nor a well owner name`);
}

const kootenaiRequest = (extra = {}) => post({ state: 'ID', county: 'Kootenai', parcelId: '0J4290010040', address: '', geometry: KC.parcel.geometry, ...extra });
const stevensRequest = () => post({ state: 'WA', county: 'Stevens', parcelId: '0434801', address: '2631 EAGLE LAMBERT RD, CHEWELAH, 99109', geometry: ST.parcel.geometry });
// The IDWR answer with record 477049 changed (or extra records added).
function idwrWith(change = {}, extra = []) {
  const body = clone(KC.idwr);
  const f = body.features.find(x => x.attributes.WellID === 477049);
  Object.assign(f.attributes, change.attributes || {});
  if (change.geometry) f.geometry = { ...f.geometry, ...change.geometry };
  body.features.push(...extra);
  return body;
}
const parcelMaxLat = Math.max(...KC.parcel.geometry.coordinates[0].map(p => p[1]));
// The parcel is L-shaped: north of well 477049 its edge runs at 47.793135.
const northEdgeAtWell = 47.793135;
const insidePoint = { x: -116.98309739697099, y: 47.792739511903434 };

// ---- Kootenai

test('Kootenai 0J4290010040: the IDWR well mapped inside the parcel is a recorded well on this parcel', async () => {
  stub({ idwr: KC.idwr, kcOwner: KC.owner });
  const { response, body } = await kootenaiRequest();
  assert.equal(response.status, 200);
  assert.equal(body.available, true);
  assert.equal(body.state, 'ID');
  assert.equal(body.county, 'Kootenai');
  assert.equal(body.status, 'strong_match');
  assert.equal(body.confidence, 'High');
  assert.equal(body.summary, 'Recorded well on this parcel (IDWR well #477049, 600 ft, 2023)');
  const m = body.match;
  assert.equal(m.wellId, '477049');
  assert.equal(m.wellUse, 'Domestic-Single Residence');
  assert.equal(m.completedDepth, 600);
  assert.equal(m.completionDate, '2023-11-03');
  assert.equal(m.locationMethod, 'DIGITIZED');
  assert.equal(m.recordUrl, 'https://research.idwr.idaho.gov/apps/Shared/LfRelatedDocs/Home/SearchWcGet?WellID=477049');
  assert.deepEqual([m.evidence.onParcel, m.evidence.insideParcel, m.evidence.distanceToParcelFt], [true, true, 0]);
  assert.deepEqual([m.evidence.ownerChecked, m.evidence.ownerMatch, m.evidence.ownerSimilarity], [true, true, 100]);
  assert.equal(body.candidateCount, 34);
  assert.equal(body.sourceStatus.assessor, 'checked');
  assert.equal(body.partial, false);
  assert.match(body.caution, /verify with the Idaho Department of Water Resources/);
  assert.equal(body.sources.wells, 'Idaho Department of Water Resources well records');
  // Owner names are compared server-side and never returned.
  assertNoOwner(body, 'Kootenai answer');
  const idwr = calls.find(u => u.host === 'gis.idwr.idaho.gov');
  assert.equal(idwr.searchParams.get('where'), IDAHO_WELL_WHERE);
  assert.match(idwr.searchParams.get('outFields'), /\bOwner\b/, 'requested for the comparison');
  const owner = calls.find(u => u.host === 'map.kcgov.us');
  assert.equal(owner.searchParams.get('outFields'), 'PIN,Name');
  assert.equal(owner.searchParams.get('returnGeometry'), 'false');
});

test('Kootenai: the owner lookup down (map.kcgov.us refuses) still matches on location, partial', async () => {
  stub({ idwr: KC.idwr, kcOwner: down });
  const { body } = await kootenaiRequest();
  assert.equal(body.status, 'strong_match');
  assert.equal(body.match.wellId, '477049');
  assert.equal(body.match.evidence.ownerChecked, false);
  assert.equal(body.sourceStatus.assessor, 'unavailable');
  assert.equal(body.partial, true);
  assert.equal(calls.filter(u => u.host === 'map.kcgov.us').length, 1, 'one short attempt, no retry');
});

test('Kootenai: a GPS well about 100 ft outside the parcel is "possible", not on the parcel (without an owner match)', async () => {
  const outside = { geometry: { y: northEdgeAtWell + 0.00028 }, attributes: { DataSource: 'GPS - Downloaded' } };
  stub({ idwr: idwrWith(outside), kcOwner: down });
  let { body } = await kootenaiRequest();
  assert.equal(body.status, 'possible_match');
  assert.equal(body.match.wellId, '477049');
  assert.equal(body.match.evidence.onParcel, false);
  assert.equal(body.match.evidence.insideParcel, false);
  assert.equal(body.match.evidence.nearParcel, true);
  assert.ok(body.match.evidence.distanceToParcelFt > 60 && body.match.evidence.distanceToParcelFt < 150, String(body.match.evidence.distanceToParcelFt));
  assert.ok(body.score <= 54);
  // The same point with the parcel owner's name on the well record counts as on the parcel.
  stub({ idwr: idwrWith(outside), kcOwner: KC.owner });
  ({ body } = await kootenaiRequest());
  assert.equal(body.status, 'strong_match');
  assert.equal(body.match.evidence.insideParcel, false);
  assert.equal(body.match.evidence.ownerMatch, true);
  assertNoOwner(body, 'owner-matched answer');
});

test('Kootenai: a quarter-quarter (40-acre) centre falling inside the 7-acre parcel is not "on this parcel"', async () => {
  stub({ idwr: idwrWith({ attributes: { DataSource: 'QQ' } }), kcOwner: down });
  const { body } = await kootenaiRequest();
  assert.notEqual(body.status, 'strong_match');
  assert.equal(body.available, true);
  assert.equal(body.candidateCount, 34);
  const m = body.match;
  if (m) { assert.equal(m.evidence.onParcel, false); assert.equal(m.evidence.pointInParcel, true); }
});

test('Kootenai: monitoring, test, injection and heat-pump records on the parcel are not existing wells', async () => {
  const onParcel = (id, use) => ({ attributes: { WellID: id, WellUse: use, TotalDepth: 40, DataSource: 'GPS', ConstructionDate: Date.UTC(2013, 0, 1), Owner: 'FIXTURE PARCELOWNER ALPHA' }, geometry: insidePoint });
  const nonWater = [onParcel(1, 'Monitoring'), onParcel(2, 'Test'), onParcel(3, 'Injection'), onParcel(4, 'Closed Loop Heat Pump'), onParcel(5, 'Cathodic Protection'), onParcel(6, 'Dewatering')];
  // IDWR ignoring the where clause: only non-water records anywhere -> nothing to match.
  stub({ idwr: { features: nonWater }, kcOwner: KC.owner });
  let { body } = await kootenaiRequest();
  assert.equal(body.status, 'no_match');
  assert.equal(body.match, null);
  assert.equal(body.candidateCount, 0);
  // With the real well moved far away, the monitoring wells on the parcel still do not match.
  stub({ idwr: idwrWith({ geometry: { y: parcelMaxLat + 0.02 } }, nonWater), kcOwner: KC.owner });
  ({ body } = await kootenaiRequest());
  assert.notEqual(body.status, 'strong_match');
  assert.ok(!body.match || !['1', '2', '3', '4', '5', '6'].includes(body.match.wellId));
  // An untyped record on the parcel is kept (most pre-2000 logs have no use).
  stub({ idwr: { features: [onParcel(7, null)] }, kcOwner: down });
  ({ body } = await kootenaiRequest());
  assert.equal(body.status, 'strong_match');
  assert.equal(body.match.waterSupplyWell, null);
});

test('IDWR well use and location method mapping', () => {
  for (const use of ['Monitoring', 'Test', 'Injection', 'Ground Source Heat Pump', 'Air-Sparge', 'Exploration', 'Cathodic Protection']) assert.equal(idahoWellKind(use), 'other', use);
  for (const use of ['Domestic-Single Residence', 'Domestic', 'Irrigation', 'Municipal', 'Stockwater', 'Domestic-Livestock', 'Public Water Supply']) assert.equal(idahoWellKind(use), 'water', use);
  for (const use of [null, '', 'Other', 'Something New']) assert.equal(idahoWellKind(use), 'unknown', String(use));
  for (const use of IDAHO_NON_WATER_USES) assert.ok(IDAHO_WELL_WHERE.includes(`'${use.toUpperCase()}'`), use);
  assert.equal(idwrPrecision('GPS - Manually Entered').kind, 'precise');
  assert.equal(idwrPrecision('Digitized').kind, 'precise');
  assert.deepEqual([idwrPrecision('QQ').kind, idwrPrecision('QQ').tractAcres], ['tract', 40]);
  assert.equal(idwrPrecision('QQQ').tractAcres, 10);
  assert.equal(idwrPrecision('WMIS QQ Crossover').tractAcres, 40);
  assert.equal(idwrPrecision('Section').kind, 'section');
  assert.equal(idwrPrecision('Online Claim').kind, 'unknown');
});

test('Kootenai: IDWR down -> available false, status unavailable, JSON 200 (only this layer)', async () => {
  stub({ idwr: down, kcOwner: KC.owner });
  const { response, body } = await kootenaiRequest();
  assert.equal(response.status, 200);
  assert.equal(body.available, false);
  assert.equal(body.status, 'unavailable');
  assert.equal(body.sourceStatus.wells, 'unavailable');
  assertNoOwner(body, 'unavailable answer');
});

test('Idaho outside Kootenai: IDWR location match, no owner lookup', async () => {
  stub({ idwr: KC.idwr });
  const { body } = await post({ state: 'ID', county: 'Bonner', parcelId: 'RP0000000', geometry: KC.parcel.geometry });
  assert.equal(body.status, 'strong_match');
  assert.equal(body.match.evidence.ownerChecked, false);
  assert.equal(body.sourceStatus.assessor, 'not_available');
  assert.equal(calls.some(u => u.host === 'map.kcgov.us'), false);
});

// ---- Stevens

test('Stevens 0434801: Ecology well BKB014 lists the parcel (no leading zero needed) and is a recorded well', async () => {
  stub({ ecology: ST.ecology, stevens: ST.assessor });
  const { body } = await stevensRequest();
  assert.equal(body.available, true);
  assert.equal(body.county, 'Stevens');
  assert.equal(body.state, 'WA');
  assert.equal(body.status, 'strong_match');
  assert.equal(body.summary, 'Recorded well on this parcel (Ecology well tag BKB014, 300 ft, 2018)');
  assert.equal(body.match.wellTag, 'BKB014');
  assert.equal(body.match.evidence.parcelMatch, true);
  assert.equal(body.match.evidence.onParcel, true);
  assert.equal(body.match.evidence.addressMatch, true);
  assert.equal(body.match.evidence.ownerMatch, true);
  assert.equal(body.siteAddress, '2631 EAGLE LAMBERT RD');
  assert.match(body.caution, /verify with Washington Ecology/);
  assertNoOwner(body, 'Stevens answer');
  const eco = calls.find(u => u.pathname.includes('/WR/FeatureServer/9/'));
  assert.equal(eco.searchParams.get('where'), WA_WELL_WHERE);
  const assessor = calls.find(u => u.host === 'gis.stevenscountywa.gov');
  assert.equal(assessor.searchParams.get('where'), "PARCELN='0434801'");
  assert.equal(assessor.searchParams.get('outFields'), 'PARCELN,file_as_na,situs_disp');
  // Ecology writes some Stevens parcels without the leading zero.
  const noZero = clone(ST.ecology);
  noZero.features.find(f => f.properties.ID === 1791424).properties.ParcelNumber = '434801';
  stub({ ecology: noZero, stevens: down });
  const r = await stevensRequest();
  assert.equal(r.body.status, 'strong_match');
  assert.equal(r.body.match.evidence.parcelMatch, true);
  assert.equal(r.body.partial, true, 'assessor down: matched without the owner');
  assert.equal(r.body.match.evidence.ownerChecked, false);
});

test('Stevens: a nearby well with no parcel, owner or address link is not on the parcel', async () => {
  const body0 = clone(ST.ecology);
  const f = body0.features.find(x => x.properties.ID === 1791424);
  Object.assign(f.properties, { ParcelNumber: null, OwnerName: 'FIXTURE WELLOWNER X', WellAddress: null });
  stub({ ecology: body0, stevens: ST.assessor });
  const { body } = await stevensRequest();
  assert.notEqual(body.status, 'strong_match');
  assert.equal(body.available, true);
  assert.equal(body.sourceStatus.assessor, 'checked');
  if (body.match) { assert.equal(body.match.evidence.onParcel, false); assert.ok(body.score <= 54); }
  assertNoOwner(body, 'Stevens no-match answer');
});

test('Stevens: Ecology down -> unavailable, JSON 200; geotechnical and decommissioning records are dropped', async () => {
  stub({ ecology: down, stevens: ST.assessor });
  let r = await stevensRequest();
  assert.equal(r.response.status, 200);
  assert.equal(r.body.available, false);
  assert.equal(r.body.status, 'unavailable');
  const borings = clone(ST.ecology);
  for (const f of borings.features) Object.assign(f.properties, { WellProjectType: 'Soil Boring', WellSubType: 'Geotechnical' });
  borings.features[0].properties.WellProjectType = 'Decommissioning';
  stub({ ecology: borings, stevens: ST.assessor });
  r = await stevensRequest();
  assert.equal(r.body.status, 'no_match');
  assert.equal(r.body.candidateCount, 0);
});

// ---- Spokane unchanged, other counties not supported

test('Spokane: still the Spokane matcher (Spokane assessor stub, no Stevens or IDWR request, no new fields)', async () => {
  const spokaneWell = clone(ST.ecology.features.find(x => x.properties.ID === 1791424));
  spokaneWell.properties.ParcelNumber = '53331.9018';
  stub({ ecology: { type: 'FeatureCollection', features: [spokaneWell] }, spokane: { features: [{ attributes: { PID_NUM: '53331.9018', owner_name: '', site_address: '' } }] } });
  const { body } = await post({ state: 'WA', county: 'Spokane', parcelId: '53331.9018', geometry: ST.parcel.geometry });
  assert.equal(body.county, 'Spokane');
  assert.equal(body.status, 'strong_match');
  assert.equal(body.sources.assessor, 'Spokane County Assessor SCOUT');
  assert.equal('onParcel' in body.match.evidence, false);
  assert.equal('summary' in body, false);
  assert.deepEqual([...new Set(calls.map(u => u.host))].sort(), ['gismo.spokanecounty.org', 'services.arcgis.com']);
});

test('counties without a matcher stay not_supported', async () => {
  stub({});
  for (const req of [{ state: 'WA', county: 'Pend Oreille' }, { state: 'OR', county: 'Union' }]) {
    const { body } = await post({ ...req, parcelId: 'X1', geometry: KC.parcel.geometry });
    assert.equal(body.available, false);
    assert.equal(body.status, 'not_supported');
  }
  assert.equal(calls.length, 0);
});

// ---- Dashboard card

test('dashboard card (public/existing-well.js): the Idaho line, IDWR record link and source wording', async () => {
  stub({ idwr: KC.idwr, kcOwner: KC.owner });
  const answer = (await kootenaiRequest()).body;
  globalThis.fetch = realFetch;
  const clock = makeClock();
  const { fetch, calls: browserCalls } = makeFetch(clock, { '/api/existing-well': { body: answer } });
  const h = makeContext({
    clock, fetch, extra: { console: { ...console, warn() {} } },
    body: [['div', { id: 'state' }], ['div', { id: 'county' }], ['div', { id: 'results' }],
      ['button', { class: 'card snapshot-card', 'data-detail': 'wells' }, '', [['div', { id: 'wellMetric' }, '400 ft'], ['div', { id: 'waterStatus' }], ['div', { id: 'wellNote' }]]]]
  });
  h.ctx.__parcel = { type: 'Feature', geometry: KC.parcel.geometry, properties: { ORIG_PARCEL_ID: '0J4290010040', _countyDisplay: 'Kootenai', _stateCode: 'ID' } };
  h.run('var last = { parcel: __parcel, wells: [] }; var activeTab = "wells"; function renderSummary() {} function renderResults() {}', 'index-inline.js');
  h.run(readPublic('existing-well.js'), 'existing-well.js');
  h.run('renderSummary(last.parcel); renderResults();');
  await clock.advance(100);
  assert.equal(browserCalls[0].body.state, 'ID');
  assert.equal(browserCalls[0].body.county, 'Kootenai');
  const card = h.document.querySelector('.existing-well-summary');
  assert.match(card.innerHTML, /Recorded well on this parcel \(IDWR well #477049, 600 ft, 2023\)/);
  assert.equal(h.document.getElementById('wellMetric').textContent, 'Existing well · 600 ft');
  const detail = h.document.querySelector('.existing-well-detail');
  assert.match(detail.innerHTML, /IDWR well record documents/);
  assert.match(detail.innerHTML, /Domestic-Single Residence/);
  assert.doesNotMatch(detail.innerHTML, /Parcel number match/);
  for (const html of [card.innerHTML, detail.innerHTML]) assert.doesNotMatch(html, NAMES);
  // No match: the Idaho source is named, not Ecology.
  h.run('last.existingWell = null;');
  h.ctx.last.existingWell = { available: true, state: 'ID', status: 'no_match', match: null };
  h.run('renderResults();');
  await clock.advance(100);
  assert.match(h.document.querySelector('.existing-well-detail').innerHTML, /Idaho Department of Water Resources well records/);
});
