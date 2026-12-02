// Kootenai County for the parcel index (pipeline/counties/kootenai.mjs): property_class
// exclusions, the inclusion rule with MIN_VACANT_ACRES, city limits, outlines in the
// /api/parcel-search shape, and the store's field lists. Offline: fetch is stubbed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as kootenai from '../pipeline/counties/kootenai.mjs';
import { decide, preExclusion } from '../pipeline/inclusion.mjs';
import { parcelSamples } from '../pipeline/overlay.mjs';
import { setPageRetry } from '../pipeline/arcgis.mjs';
import { sourcesFor } from '../pipeline/store/sources.mjs';
import { COUNTIES } from '../pipeline/counties/index.mjs';
import { findKootenaiCountyParcel } from '../src/counties/kootenai-parcels.js';
import { PERSONAL_FIELD } from '../src/shared/personal-fields.js';

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const row = (cls, extra = {}) => ({ pid: 'X', propUseCode: cls, ...extra });

test('Kootenai property_class exclusions follow the design table', () => {
  assert.equal(kootenai.codeExclusion(row('526')), 'condo');
  assert.equal(kootenai.codeExclusion(row('527')), 'condo');
  for (const c of ['413', '416', '421', '435', '438', '442', '451', '441', '314', '317', '322', '336', '339', '343']) assert.equal(kootenai.codeExclusion(row(c)), 'commercial_industrial', c);
  assert.equal(kootenai.codeExclusion(row('667')), 'right_of_way');
  for (const c of ['512', '515', '534', '537', '541', '520', '525', '681', '548', null, '']) assert.equal(kootenai.codeExclusion(row(c)), null, String(c));
  // 681 / 548 are hints only: public land when a PAD-US Fee polygon also touches the parcel.
  assert.equal(kootenai.publicHint(row('681')), true);
  assert.equal(kootenai.publicHint(row('548')), true);
  assert.equal(kootenai.publicHint(row('512')), false);
  assert.deepEqual(preExclusion({ id: 'X', codeReason: kootenai.codeExclusion(row('526')) }), { excluded: 'condo' });
});

test('Kootenai assessor attributes -> the rule row (fixture 47N03W052200)', () => {
  const attrs = fixture('kootenai-assessor-47N03W052200.json').hit.features[0].attributes;
  const r = kootenai.attributeRow(attrs, 6);
  assert.equal(r.pid, String(attrs.PIN).toUpperCase());
  assert.equal(r.propUseCode, String(attrs.property_class).match(/^\d{3}/)[0]);
  assert.equal(r.acreage, Number(attrs.PclArea_Acres));
  assert.equal(r.improved, Number(attrs.AssessValue_Imp) > 0 ? 1 : 0);
  assert.equal(r.exmpCode, null);
  assert.equal(kootenai.attributeRow({ PIN: 'a', property_class: '512', AssessValue_Land: 1000 }).improved, null, 'missing improvement value is unknown');
  assert.equal(kootenai.attributeRow({ PIN: 'a', property_class: '512', AssessValue_Land: 1000, AssessValue_Imp: 0 }).improved, 0);
});

test('Kootenai rows through the inclusion rule, with the 0.25 ac vacant floor', () => {
  const base = { id: 'X', hasGeometry: true, publicLand: { coversMost: false, touches: false } };
  const go = (cls, acres, inCity, improved, publicLand = base.publicLand) => decide({ ...base, codeReason: kootenai.codeExclusion(row(cls)), acres, inCity, improved, publicLand, publicHint: kootenai.publicHint(row(cls)) });
  assert.deepEqual(go('512', 5, 0, 1), { included: true, reason: 'rural_improved' });
  assert.deepEqual(go('512', 5, 0, 0), { included: true, reason: 'rural_acreage' });
  assert.deepEqual(go('534', 0.4, 0, 0), { included: true, reason: 'rural_vacant_small' });
  assert.deepEqual(go('534', 0.2, 0, 0), { included: false, reason: 'vacant_under_min' });
  assert.deepEqual(go('541', 0.5, 1, 0), { included: false, reason: 'city_small' });
  assert.deepEqual(go('541', 2, 1, 1), { included: true, reason: 'city_acreage' });
  assert.deepEqual(go('451', 20, 0, 1), { included: false, reason: 'commercial_industrial' });
  assert.deepEqual(go('527', 3, 0, 1), { included: false, reason: 'condo' });
  assert.deepEqual(go('667', 3, 0, 0), { included: false, reason: 'right_of_way' });
  assert.deepEqual(go('681', 40, 0, 0, { coversMost: false, touches: true }), { included: false, reason: 'public_land' }, 'exempt class + PAD-US touch');
  assert.deepEqual(go('681', 40, 0, 0), { included: true, reason: 'rural_acreage' }, 'exempt class alone does not exclude');
  assert.deepEqual(go('512', 40, 0, 0, { coversMost: true, touches: true }), { included: false, reason: 'public_land' });
});

test('Kootenai city limits: the city covering most of the parcel wins; blank CITY is unincorporated', () => {
  const sq = (x0, y0, x1, y1) => ({ rings: [[[x0, y0], [x0, y1], [x1, y1], [x1, y0], [x0, y0]]] });
  const features = [
    { attributes: { OBJECTID: 1, CITY: ' ' }, geometry: sq(-117, 47.5, -116.5, 48) },
    { attributes: { OBJECTID: 3, CITY: 'Coeur d Alene' }, geometry: sq(-116.8, 47.6, -116.7, 47.7) }
  ];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const p = new URLSearchParams(String(init.body));
    assert.equal(String(url), `${kootenai.CITY_LIMITS_LAYER}/query`);
    assert.equal(p.get('outSR'), '4326');
    return new Response(JSON.stringify({ features }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return kootenai.fetchCityLimits().then(limits => {
    assert.equal(limits.polygons.length, 1, 'only the named city polygons');
    const inside = parcelSamples({ type: 'Polygon', coordinates: [[[-116.79, 47.61], [-116.78, 47.61], [-116.78, 47.62], [-116.79, 47.62], [-116.79, 47.61]]] });
    const outside = parcelSamples({ type: 'Polygon', coordinates: [[[-116.6, 47.61], [-116.59, 47.61], [-116.59, 47.62], [-116.6, 47.62], [-116.6, 47.61]]] });
    const straddle = parcelSamples({ type: 'Polygon', coordinates: [[[-116.71, 47.61], [-116.68, 47.61], [-116.68, 47.62], [-116.71, 47.62], [-116.71, 47.61]]] });
    assert.deepEqual(kootenai.cityOf(inside, limits).inCity, 1);
    assert.equal(kootenai.cityOf(inside, limits).cityName, 'COEUR D ALENE');
    assert.equal(kootenai.cityOf(outside, limits).inCity, 0);
    assert.equal(kootenai.cityOf(straddle, limits).inCity, 0, 'a third inside the city: unincorporated land covers more');
  }).finally(() => { globalThis.fetch = original; });
});

test('Kootenai outlines match the /api/parcel-search Feature for the same rows', async () => {
  const answer = fixture('kootenai-parcel-47N03W052200.json');
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), body: init.body ? String(init.body) : null });
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    setPageRetry({ retries: 0, backoffMs: [0] });
    const outlines = await kootenai.fetchOutlines(['47N03W052200']);
    const pin = String(answer.features[0].attributes.PIN).toUpperCase();
    const bulk = outlines.get(pin);
    const search = await findKootenaiCountyParcel('47N03W052200');
    assert.deepEqual(bulk, search);
    const body = new URLSearchParams(seen[0].body);
    assert.equal(body.get('where'), "PIN IN ('47N03W052200')");
    assert.equal(body.get('outFields'), 'PIN,PID,Acres,Loc_Addr,Loc_City');
  } finally { globalThis.fetch = original; setPageRetry({ retries: 3, backoffMs: [2000, 6000, 15000] }); }
});

test('Kootenai never asks for owner or mailing fields, and every store source names its fields', async () => {
  for (const f of kootenai.ATTRIBUTE_FIELDS.split(',')) assert.doesNotMatch(f, PERSONAL_FIELD);
  for (const s of kootenai.BULK_SOURCES) {
    assert.ok(Array.isArray(s.fields) && s.fields.length, `${s.id}: explicit fields (the parcel layer's owner field is called Name)`);
    for (const f of s.fields) assert.doesNotMatch(f, PERSONAL_FIELD, `${s.id}.${f}`);
  }
  const parcels = kootenai.BULK_SOURCES.find(s => s.id === 'kootenai-parcels');
  assert.ok(!parcels.fields.includes('Name'));
  assert.deepEqual(parcels.keyFields, ['PIN', 'PID']);
  for (const s of sourcesFor(kootenai)) for (const f of s.fields || []) assert.doesNotMatch(f, PERSONAL_FIELD, `${s.id}.${f}`);
  assert.ok(sourcesFor(kootenai).some(s => s.id === 'id-idwr-wells'));
  assert.equal(COUNTIES.kootenai, kootenai);
  // The attribute pull pages layers 5-11 with named fields, 1000 per page.
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init = {}) => { bodies.push(new URLSearchParams(String(init.body))); return new Response(JSON.stringify({ features: [{ attributes: { PIN: `P${bodies.length}`, property_class: '512', AssessValue_Imp: 0 } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  try {
    const rows = await kootenai.pullAttributes();
    assert.equal(rows.length, 7);
    assert.equal(bodies.length, 7);
    for (const b of bodies) { assert.equal(b.get('resultRecordCount'), '1000'); assert.doesNotMatch(b.get('outFields'), /\*|owner|mail|name_primary/i); }
  } finally { globalThis.fetch = original; }
});

test('the wells layer names its source by state (IDWR for Kootenai)', async () => {
  const { layerStatuses } = await import('../pipeline/columns.mjs');
  const wells = [{ type: 'Feature', properties: {} }];
  const label = state => layerStatuses({ parcel: { properties: { _stateCode: state } }, wells }, { sections: { wells: 'done' } }).wells.source;
  assert.equal(label('ID'), 'IDWR well database');
  assert.equal(label('WA'), 'WA Ecology well reports');
  assert.equal(label('MT'), 'MBMG GWIC wells');
});
