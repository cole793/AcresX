// Statewide backups for Spokane County layers on gismo.spokanecounty.org (incident 2026-12-01:
// HTTP 403 + Cloudflare "Just a moment..." bot challenge to the Worker). src/counties/spokane-backups.js,
// src/services/wa-zoning-atlas.js, src/services/census-places.js (the bot-challenge skip itself:
// test/upstream-bot-challenge.test.js).
// Offline: globalThis.fetch is stubbed. Atlas, TIGERweb and Current_Parcels answers come from
// test/fixtures/spokane-statewide-backups.json (live read-only point queries, 2026-12-01).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { configureUpstream, resetUpstreamBlocks } from '../src/shared/upstream.js';
import { getSpokaneCountyIntelligence } from '../src/counties/spokane.js';
import { getZoningProfile } from '../src/zoning-counties.js';
import { spokaneCodeFromAtlas, mapStatewideSpokaneRecord, GISMO_UNAVAILABLE } from '../src/counties/spokane-backups.js';
import { mapSpokaneAssessorRecord } from '../src/counties/spokane-assessor.js';
import { lookupPublicUtilities, isComplete } from '../src/services/public-utilities.js';
import { PERSONAL_FIELD } from '../src/shared/personal-fields.js';

const FX = JSON.parse(readFileSync(new URL('./fixtures/spokane-statewide-backups.json', import.meta.url), 'utf8'));
const profile = getZoningProfile('Spokane');
const realFetch = globalThis.fetch;
const realCaches = globalThis.caches;
const realWarn = console.warn;
const env = { ASSETS: { fetch: async () => new Response('', { status: 404 }) } };
let calls, restoreUpstream;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
// What gismo.spokanecounty.org sent on 2026-12-01 (shortened).
const challenge = () => new Response('<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>', {
  status: 403, headers: { 'Content-Type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' }
});

const GISMO = 'gismo.spokanecounty.org';
const isAtlas = url => url.hostname === 'services6.arcgis.com' && /WAZA_Prototype_Layers\/FeatureServer\/0\/query$/.test(url.pathname);
const isTiger = url => url.hostname === 'tigerweb.geo.census.gov' && /Places_CouSub_ConCity_SubMCD\/MapServer\/4\/query$/.test(url.pathname);
const isStateParcels = url => url.hostname === 'services.arcgis.com' && /Current_Parcels\/FeatureServer\/0\/query$/.test(url.pathname);

// Primary county answers (a working gismo), keyed by layer.
function gismoWorking(url, zone = { ZONECLASS: 'FZ', ZONEDESC: 'Forest Lands' }) {
  const p = url.pathname;
  if (/PermittingLookup\/MapServer\/0\/query$/.test(p)) return json({ features: [{ attributes: { NAME: 'Spokane County', MUNITYP: 'Other' } }] });
  if (/ZoningLookup\/MapServer\/3\/query$/.test(p)) return json({ features: [{ attributes: zone }] });
  if (/ZoningLookup\/MapServer\/4\/query$/.test(p)) return json({ features: [{ attributes: { LANDUSECODE: 'RR', LANDUSEDESC: 'Rural' } }] });
  if (/BPPublic\/MapServer\/5\/query$/.test(p)) return json({ features: [] });
  return json({ features: [] }); // UGA, overlays
}

// Every request recorded; `routes` is a list of [predicate(url), handler(url)]. Anything else is an
// unexpected request (a network error).
function stub(routes) {
  calls = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (init?.body && /x-www-form-urlencoded/.test(String(init?.headers?.['Content-Type'] || ''))) for (const [k, v] of new URLSearchParams(String(init.body))) url.searchParams.set(k, v);
    calls.push(url);
    for (const [match, handle] of routes) if (match(url)) return handle(url);
    throw new TypeError(`unexpected request ${url.hostname}${url.pathname}`);
  };
}
const asked = predicate => calls.filter(predicate);
const fromFixture = (part, pid) => () => json({ features: FX[part][pid].features });

function fakeCache() {
  const map = new Map();
  globalThis.caches = { default: {
    async match(req) { const hit = map.get(req.url); return hit ? new Response(hit) : undefined; },
    async put(req, res) { map.set(req.url, await res.text()); }
  } };
  return map;
}

beforeEach(() => {
  fakeCache(); console.warn = () => {}; resetUpstreamBlocks();
  restoreUpstream = configureUpstream({ backoffMs: 0, log: () => {} });
});
afterEach(() => {
  globalThis.fetch = realFetch; console.warn = realWarn; restoreUpstream(); resetUpstreamBlocks();
  if (realCaches === undefined) delete globalThis.caches; else globalThis.caches = realCaches;
});

const parcel = pid => ({ county: 'Spokane', parcelId: pid, lat: FX.atlas[pid].point[1], lon: FX.atlas[pid].point[0] });

// ---- Zoning and jurisdiction

test('zoning: gismo challenge -> city limits from TIGERweb and county zoning from the WA Zoning Atlas (F -> FZ, rules apply)', async () => {
  stub([
    [url => url.hostname === GISMO, challenge],
    [isAtlas, fromFixture('atlas', '48121.9001')],
    [isTiger, fromFixture('tiger', '48121.9001')]
  ]);
  const result = await getSpokaneCountyIntelligence(parcel('48121.9001'), profile);
  const z = result.zoning;
  assert.equal(z.status, 'gis_match');
  assert.equal(z.code, 'FZ');
  assert.equal(z.atlasZoneId, 'F');
  assert.equal(z.name, 'Forest Land');
  assert.equal(z.source, 'backup');
  assert.equal(z.sourceName, 'Washington State Zoning Atlas (WA Department of Commerce)');
  assert.equal(z.sourceAsOf, '2024-09-26');
  assert.match(z.label, /WA Zoning Atlas statewide copy \(2024\), verify with the county/);
  assert.ok(z.note.startsWith(GISMO_UNAVAILABLE));
  assert.match(z.note, /City limits come from the U\.S\. Census Bureau/);
  assert.equal(z.rules, undefined, 'a matched code gets the county rules table');
  assert.equal(z.jurisdictionSource, 'backup');
  assert.match(z.sourceUrl, /WAZA_Prototype_Layers\/FeatureServer\/0$/);
  assert.match(z.primarySourceUrl, /ZoningLookup\/MapServer\/3$/);
  assert.equal(result.jurisdiction, 'Spokane County');
  assert.equal(result.permitJurisdiction.source, 'backup');
  assert.match(result.permitJurisdiction.sourceUrl, /tigerweb\.geo\.census\.gov/);
  assert.deepEqual(result.zoningMatch.backupLayers, ['jurisdiction', 'countyZoning']);
  assert.deepEqual(result.zoningMatch.unavailableLayers.sort(), ['comprehensivePlan', 'countyZoning', 'jurisdiction', 'permits', 'urbanGrowthArea']);
  assert.equal(result.urbanGrowthArea.status, 'unavailable');
  assert.equal(result.urbanGrowthArea.error, GISMO_UNAVAILABLE);
  assert.equal(result.comprehensivePlan.status, 'unavailable');
  assert.equal(result.permitHistoryStatus, 'unavailable');
  assert.ok(result.permitHistoryError.startsWith(GISMO_UNAVAILABLE));
  assert.ok(result.permits.length > 0, 'the planning checklist stays');
  // No retry storm: the layers go out together, each once (a 403 is never retried) ...
  const paths = asked(url => url.hostname === GISMO).map(url => url.pathname);
  assert.equal(new Set(paths).size, paths.length, `a gismo layer was asked twice: ${paths.join(', ')}`);
  // ... and the next report inside the skip window sends no request to gismo at all.
  calls.length = 0;
  const again = await getSpokaneCountyIntelligence(parcel('48121.9001'), profile);
  assert.equal(again.zoning.code, 'FZ');
  assert.equal(asked(url => url.hostname === GISMO).length, 0);
});

test('zoning: the backup answer has the shape of the primary county answer', async () => {
  stub([[url => url.hostname === GISMO, gismoWorking]]);
  const primary = await getSpokaneCountyIntelligence(parcel('48121.9001'), profile);
  resetUpstreamBlocks();
  stub([
    [url => url.hostname === GISMO, challenge],
    [isAtlas, fromFixture('atlas', '48121.9001')],
    [isTiger, fromFixture('tiger', '48121.9001')]
  ]);
  const backup = await getSpokaneCountyIntelligence(parcel('48121.9001'), profile);
  assert.equal(primary.zoning.code, backup.zoning.code);
  for (const key of Object.keys(primary)) assert.ok(key in backup, `top-level ${key}`);
  for (const key of Object.keys(primary.zoning)) assert.ok(key in backup.zoning, `zoning.${key}`);
  for (const key of Object.keys(primary.permitJurisdiction)) assert.ok(key in backup.permitJurisdiction, `permitJurisdiction.${key}`);
  assert.equal(typeof backup.urbanGrowthArea.intersects, 'boolean');
});

test('zoning: primary still preferred; no statewide request when gismo answers', async () => {
  stub([[url => url.hostname === GISMO, gismoWorking]]);
  const result = await getSpokaneCountyIntelligence(parcel('48121.9001'), profile);
  assert.equal(result.zoning.code, 'FZ');
  assert.equal(result.zoning.source, undefined);
  assert.equal(result.zoning.label, 'Official mapped zoning');
  assert.equal(result.zoningMatch.backupLayers, undefined);
  assert.equal(result.zoningMatch.unavailableLayers, undefined);
  assert.equal(asked(url => isAtlas(url) || isTiger(url)).length, 0);
});

test('zoning: only county zoning fails (jurisdiction answers) -> atlas zone, county jurisdiction kept', async () => {
  stub([
    [url => url.hostname === GISMO && /ZoningLookup\/MapServer\/3\/query$/.test(url.pathname), () => new Response('bad gateway', { status: 502 })],
    [url => url.hostname === GISMO, gismoWorking],
    [isAtlas, fromFixture('atlas', '57344.0125')]
  ]);
  const result = await getSpokaneCountyIntelligence(parcel('57344.0125'), profile);
  assert.equal(result.zoning.code, 'RCV');
  assert.equal(result.zoning.source, 'backup');
  assert.equal(result.zoning.jurisdictionSource, undefined);
  assert.equal(result.permitJurisdiction.source, undefined);
  assert.deepEqual(result.zoningMatch.backupLayers, ['countyZoning']);
  assert.equal(asked(isTiger).length, 0, 'the county jurisdiction layer answered');
});

test('zoning: TIGERweb puts the parcel in a city -> that city\'s own zoning layer, county zoning not used', async () => {
  stub([
    [url => url.hostname === GISMO, challenge],
    [isAtlas, fromFixture('atlas', '35234.0602')],
    [isTiger, fromFixture('tiger', '35234.0602')],
    [url => url.hostname === 'arcgis.spokanevalley.org', () => json({ features: [{ attributes: { Zoning: 'R-3', Zoning_Desg: 'Single-Family Residential (R-3)' } }] })]
  ]);
  const result = await getSpokaneCountyIntelligence({ ...parcel('35234.0602'), lat: FX.tiger['35234.0602'].point[1], lon: FX.tiger['35234.0602'].point[0] }, profile);
  assert.equal(result.jurisdiction, 'City of Spokane Valley');
  assert.equal(result.zoning.code, 'R-3');
  assert.equal(result.zoning.jurisdictionType, 'city');
  assert.equal(result.zoning.source, undefined, 'the city layer itself answered');
  assert.equal(result.zoning.jurisdictionSource, 'backup');
  assert.deepEqual(result.zoningMatch.backupLayers, ['jurisdiction']);
});

test('zoning: an atlas code with no rules match shows the atlas name with "rules not matched; check with the county"', async () => {
  assert.deepEqual(spokaneCodeFromAtlas('F'), { code: 'FZ', matched: true });
  assert.deepEqual(spokaneCodeFromAtlas('M'), { code: 'MZ', matched: true });
  assert.deepEqual(spokaneCodeFromAtlas('RCV'), { code: 'RCV', matched: true });
  assert.deepEqual(spokaneCodeFromAtlas('PO'), { code: 'PO', matched: false });
  stub([
    [url => url.hostname === GISMO, challenge],
    [isAtlas, () => json({ features: [{ attributes: { Jurisdiction: 'Unincorporated Spokane County', COUNTYFP: '063', ZoneID: 'PO', ZoneName: 'Parks and Open Space', WAZAZoneGeneral: 'OS', WAZASpatialNormalizationDate: '2024-09-26' } }] })],
    [isTiger, fromFixture('tiger', '57344.0125')]
  ]);
  const result = await getSpokaneCountyIntelligence(parcel('57344.0125'), profile);
  assert.equal(result.zoning.code, 'PO');
  assert.equal(result.zoning.name, 'Parks and Open Space');
  assert.equal(result.zoning.rules, 'not_mapped');
  assert.equal(result.zoning.rulesNote, 'Rules not matched; check with the county.');
  assert.match(result.zoning.label, /^Parks and Open Space – WA Zoning Atlas .*rules not matched, check with the county$/);
});

test('zoning: gismo and every backup down -> today\'s "jurisdiction unknown", no wrong zone', async () => {
  stub([[url => url.hostname === GISMO, challenge]]); // atlas and TIGERweb: network errors
  const result = await getSpokaneCountyIntelligence(parcel('57344.0125'), profile);
  assert.equal(result.zoning.status, 'unavailable');
  assert.equal(result.zoning.code, null);
  assert.match(result.zoning.note, /Spokane County GIS temporarily unavailable — verify with the county/);
  assert.equal(result.jurisdiction, 'Jurisdiction unknown');
  assert.equal(result.zoningMatch.backupLayers, undefined);
});

test('zoning route: a backup answer is no-store and never cached; a full primary answer is cacheable', async () => {
  const post = () => new Request('https://acresx.test/api/zoning-permits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parcel('48121.9001')) });
  stub([
    [url => url.hostname === GISMO, challenge],
    [isAtlas, fromFixture('atlas', '48121.9001')],
    [isTiger, fromFixture('tiger', '48121.9001')]
  ]);
  let res = await worker.fetch(post(), env, {});
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal((await res.json()).zoning.source, 'backup');
  resetUpstreamBlocks();
  stub([[url => url.hostname === GISMO, gismoWorking]]);
  res = await worker.fetch(post(), env, {});
  const body = await res.json();
  assert.equal(body.zoning.source, undefined, 'the backup answer was not cached');
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=3600, s-maxage=86400');
});

// ---- Assessor land use

const assess = async parcelId => {
  const res = await worker.fetch(new Request('https://acresx.test/api/property-assessment', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: 'WA', county: 'Spokane', parcelId }) }), env, {});
  return { status: res.status, body: await res.json() };
};

test('assessor: gismo challenge -> WA Current_Parcels land use mapped to the WA DOR table, labelled as the statewide backup', async () => {
  stub([[url => url.hostname === GISMO, challenge], [isStateParcels, fromFixture('parcels', '48121.9001')]]);
  const { status, body } = await assess('48121.9001');
  assert.equal(status, 200);
  assert.equal(body.available, true);
  assert.equal(body.backupUsed, true);
  assert.match(body.countySource, /^Washington statewide parcels/);
  assert.equal(body.source, body.countySource);
  assert.match(body.countySourceUrl, /Current_Parcels\/FeatureServer\/0$/);
  assert.match(body.primaryError, /^Spokane County Assessor/);
  assert.deepEqual(body.fallback, { mode: 'browser', kind: 'spokane-assessor', input: { parcelId: '48121.9001' } });
  const r = body.countyRecords[0];
  assert.equal(r.propertyClass, '88');
  assert.equal(r.propertyClassDescription, 'Designated forest land under chapter 84.33 RCW');
  assert.equal(r.marketLandValue, FX.parcels['48121.9001'].features[0].attributes.VALUE_LAND);
  assert.equal(r.taxableValue, null);
  assert.equal(r.taxYear, null);
  assert.equal(r.source, 'backup');
  assert.equal(r.propertySearchUrl, 'https://cp.spokanecounty.org/SCOUT/propertyinformation/Summary.aspx?PID=48121.9001');
  assert.ok(r.valuesNote.startsWith(GISMO_UNAVAILABLE));
  // Fail fast: the county backup layer on the same host is skipped after the challenge.
  assert.equal(asked(url => url.hostname === GISMO).length, 1);
});

test('assessor: the statewide record has every key of the county record', () => {
  const county = mapSpokaneAssessorRecord({ PID_NUM: '57344.0125', prop_use_code: '91', land_value: 390000, assessed_amt: 390000, taxable_amt: 390000 });
  const statewide = mapStatewideSpokaneRecord(FX.parcels['57344.0125'].features[0].attributes);
  for (const key of Object.keys(county)) assert.ok(key in statewide, key);
  assert.equal(statewide.propertyClass, '91');
  assert.equal(statewide.propertyClassDescription, 'Undeveloped land');
  assert.equal(statewide.landValue, 390000);
  assert.equal(statewide.totalValue, 390000);
});

test('assessor: primary still preferred; no statewide request when the county answers', async () => {
  stub([[url => url.hostname === GISMO, () => json({ features: [{ attributes: { PID_NUM: '57344.0125', prop_use_code: '91', prop_use_desc: 'Vacant Land', land_value: 390000, assessed_amt: 390000, taxable_amt: 390000, asmt_year: 2027 } }] })]]);
  const { body } = await assess('57344.0125');
  assert.equal(body.available, true);
  assert.equal(body.backupUsed, undefined);
  assert.equal(body.countySource, 'Spokane County Assessor (assessor parcel table, Spokane County GIS)');
  assert.equal(asked(isStateParcels).length, 0);
});

test('assessor: a county "no record" answer is not replaced by the statewide layer', async () => {
  stub([[url => url.hostname === GISMO, () => json({ features: [] })]]);
  const { body } = await assess('57344.0125');
  assert.equal(body.available, false);
  assert.equal(asked(isStateParcels).length, 0);
});

// ---- Public utilities city limits

test('utilities: gismo challenge -> city limits from TIGERweb (labelled backup); answer not complete, so not cached', async () => {
  const point = FX.tiger['35234.0602'].point;
  stub([
    [url => url.hostname === GISMO, challenge],
    [isTiger, fromFixture('tiger', '35234.0602')],
    [() => true, () => json({ features: [] })]
  ]);
  const answer = await lookupPublicUtilities({ state: 'WA', county: 'Spokane', lat: point[1], lon: point[0], geometry: null });
  const limits = answer.sources.find(s => s.id === 'spokane-jurisdiction');
  assert.equal(limits.ok, true);
  assert.match(limits.backup.name, /Census TIGERweb/);
  assert.match(limits.backup.primaryError, /403/);
  assert.deepEqual([answer.cityLimits.status, answer.cityLimits.city, answer.cityLimits.backup], ['inside', 'City of Spokane Valley', true]);
  const districts = answer.sources.find(s => s.id === 'spokane-water-districts');
  assert.equal(districts.ok, false, 'the water-district layer has no backup and degrades');
  assert.equal(isComplete(answer), false);
});

// ---- Layers without a statewide backup degrade cleanly (no wrong values)

test('degrade only: roads and recorded restrictions say unavailable when gismo refuses the Worker', async () => {
  const { lookupRoadAccess } = await import('../src/services/road-access.js');
  const { getRecordedRestrictions } = await import('../src/services/recorded-restrictions.js');
  stub([
    [url => url.hostname === GISMO, challenge],
    [() => true, () => json({ features: [] })] // PAD-US easements answer: none
  ]);
  const { lat, lon } = parcel('57344.0125');
  const roads = await lookupRoadAccess({ state: 'WA', county: 'Spokane', lat, lon });
  assert.deepEqual([roads.available, roads.status, roads.distanceFt], [false, 'source_unavailable', undefined]);
  const r = await getRecordedRestrictions({ state: 'WA', county: 'Spokane', parcelId: '57344.0125', lat, lon });
  assert.equal(r.plat?.status === 'unplatted', false, 'a failed plat layer is never "not in a plat"');
  assert.equal(r.sources.find(s => s.key === 'spokane-plats').status, 'unavailable');
  assert.equal(r.sources.find(s => s.key === 'spokane-development-agreements').status, 'unavailable');
});

// ---- Privacy

test('no personal fields in any backup answer', async () => {
  const withOwner = { features: FX.parcels['57344.0125'].features.map(f => ({ attributes: { ...f.attributes, OWNER_NAME: 'SECRET PERSON', TAXPAYER_NAME: 'SECRET', MAILING_ADDRESS: '1 PRIVATE WAY' } })) };
  stub([
    [url => url.hostname === GISMO, challenge],
    [isStateParcels, () => json(withOwner)],
    [isAtlas, fromFixture('atlas', '57344.0125')],
    [isTiger, fromFixture('tiger', '57344.0125')]
  ]);
  const { body } = await assess('57344.0125');
  const zoningRes = await worker.fetch(new Request('https://acresx.test/api/zoning-permits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parcel('57344.0125')) }), env, {});
  const zoning = await zoningRes.json();
  for (const answer of [body, zoning]) {
    const text = JSON.stringify(answer);
    assert.doesNotMatch(text, /SECRET|PRIVATE WAY/);
    const keys = [];
    const walk = v => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.push(k); walk(x); } };
    walk(answer);
    assert.deepEqual(keys.filter(k => PERSONAL_FIELD.test(k)), []);
  }
  // Only named fields are requested from the statewide parcel layer.
  assert.equal(asked(isStateParcels)[0].searchParams.get('outFields'), 'ORIG_PARCEL_ID,FIPS_NR,LANDUSE_CD,VALUE_LAND,VALUE_BLDG');
});
