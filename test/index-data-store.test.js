// The parcel index's local data store (pipeline/store/): the where-clause evaluator, the bulk
// download etiquette, and the fetch interceptor's parity with the live service. Offline: the
// "live service" is a stub that answers each representative query with the features a real
// ArcGIS server returns for it (hand-computed below), never with the store's own code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileWhere, parseWhere, WhereUnsupported } from '../pipeline/store/where.mjs';
import { openStore, layerKey } from '../pipeline/store/store.mjs';
import { refreshStore, storedFields } from '../pipeline/store/bulk.mjs';
import { storeFetch, newStoreStats } from '../pipeline/store/interceptor.mjs';
import { parseQueryGeometry, distanceMetres, queryPolygonToGeoJSON } from '../pipeline/store/geometry.mjs';
import { installRuntime, requestScope, newCounter } from '../pipeline/runtime.mjs';
import { sourcesFor, FEDERAL_SOURCES } from '../pipeline/store/sources.mjs';
import * as spokane from '../pipeline/counties/spokane.mjs';
import { PERSONAL_FIELD, withoutPersonalFields } from '../src/shared/personal-fields.js';
import worker from '../src/index.js';

// ---- where

test('where: comparisons, IN, IS NULL, LIKE and SQL NULL logic', () => {
  const f = ['ZONE', 'Type', 'N', 'Note'];
  const t = (sql, a) => compileWhere(sql, f)(a);
  assert.equal(t('1=1', {}), true);
  assert.equal(t("ZONE = 'R-5'", { ZONE: 'R-5' }), true);
  assert.equal(t("zone = 'R-5'", { ZONE: 'R-5' }), true, 'field names ignore case');
  assert.equal(t("ZONE = 'r-5'", { ZONE: 'R-5' }), false, 'values do not');
  assert.equal(t("FLD_ZONE NOT IN ('X','C')".replace('FLD_ZONE', 'ZONE'), { ZONE: 'AE' }), true);
  assert.equal(t("ZONE NOT IN ('X','C')", { ZONE: 'X' }), false);
  assert.equal(t("ZONE NOT IN ('X','C')", { ZONE: null }), false, 'NULL NOT IN is unknown, so not returned');
  assert.equal(t("ZONE <> 'Decommission'", { ZONE: null }), false, 'NULL <> x is unknown');
  assert.equal(t("Type IS NULL OR Type NOT IN ('Hydrant','Hydrant Main')", { Type: null }), true);
  assert.equal(t("Type IS NULL OR Type NOT IN ('Hydrant','Hydrant Main')", { Type: 'Hydrant' }), false);
  assert.equal(t("Note IS NOT NULL AND Note NOT IN ('Proposed or projected; not true')", { Note: 'x' }), true);
  assert.equal(t('N >= 10 AND N < 20', { N: 15 }), true);
  assert.equal(t("Note LIKE 'Ab%'", { Note: 'Abc' }), true);
  assert.equal(t("NOT (ZONE = 'X')", { ZONE: 'Y' }), true);
  assert.equal(t("Note = 'it''s'", { Note: "it's" }), true);
  assert.equal(t("UPPER(ZONE) = 'R-5' OR UPPER(Type) = 'R-5'", { ZONE: 'r-5', Type: null }), true, 'UPPER as Kootenai parcel search sends it');
  assert.equal(t("LOWER(ZONE) = 'r-5'", { ZONE: null }), false);
  assert.throws(() => compileWhere("TRIM(ZONE) = 'X'", f), WhereUnsupported);
  assert.throws(() => compileWhere("Missing = 'X'", f), WhereUnsupported);
  assert.throws(() => parseWhere("ZONE BETWEEN 1 AND 2"), WhereUnsupported);
});

// ---- geometry

test('geometry: query rings are classified by containment, distance is in metres', () => {
  const g = queryPolygonToGeoJSON([[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]], [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8], [0.2, 0.2]]]);
  assert.equal(g.type, 'Polygon');
  assert.equal(g.coordinates.length, 2, 'the inner ring is a hole whatever its winding');
  assert.deepEqual(parseQueryGeometry('-117.4,47.5', 'esriGeometryPoint', '4326'), { type: 'Point', coordinates: [-117.4, 47.5] });
  assert.throws(() => parseQueryGeometry('{"x":1,"y":2}', 'esriGeometryPoint', '2926'));
  const d = distanceMetres({ type: 'Point', coordinates: [-117.5, 47.5] }, { type: 'LineString', coordinates: [[-117.49, 47.4], [-117.49, 47.6]] });
  // 0.01 degree of longitude at 47.5 N on the WGS84 ellipsoid: 751.9 m (a sphere gives 751.2 m).
  const phi = 47.5 * Math.PI / 180, e2 = 0.00669437999014;
  const expected = 0.01 * Math.PI / 180 * 6378137 * Math.cos(phi) / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
  assert.ok(Math.abs(d - expected) < 0.05, `${d} vs ${expected}`);
});

// ---- A stub ArcGIS service.

const BASE = [-117.5, 47.5], U = 0.01;
const P = (x, y) => [Number((BASE[0] + x * U).toFixed(6)), Number((BASE[1] + y * U).toFixed(6))];
const square = (x0, y0, x1, y1) => ({ rings: [[P(x0, y0), P(x0, y1), P(x1, y1), P(x1, y0), P(x0, y0)]] }); // clockwise, as servers return
const ZONING_URL = 'https://gis.example.gov/arcgis/rest/services/Zoning/MapServer/3';
const WELLS_URL = 'https://services.example.com/ArcGIS/rest/services/WR/FeatureServer/9';
const ZONING = {
  meta: { name: 'Zoning', objectIdField: 'OBJECTID', geometryType: 'esriGeometryPolygon', maxRecordCount: 2,
    fields: [{ name: 'OBJECTID', type: 'esriFieldTypeOID' }, { name: 'ZONE', type: 'esriFieldTypeString' }, { name: 'NOTE', type: 'esriFieldTypeString' }, { name: 'OWNER_NAME', type: 'esriFieldTypeString' }, { name: 'Shape', type: 'esriFieldTypeGeometry' }] },
  features: [
    { attributes: { OBJECTID: 1, ZONE: 'R-5', NOTE: null, OWNER_NAME: 'never stored' }, geometry: square(0, 0, 1, 1) },
    { attributes: { OBJECTID: 2, ZONE: 'R-10', NOTE: 'n', OWNER_NAME: 'never stored' }, geometry: square(1, 0, 2, 1) },
    { attributes: { OBJECTID: 3, ZONE: 'X', NOTE: null, OWNER_NAME: 'never stored' }, geometry: square(3, 0, 4, 1) },
    { attributes: { OBJECTID: 4, ZONE: 'AE', NOTE: 'n', OWNER_NAME: 'never stored' }, geometry: square(0, 2, 1, 3) }
  ]
};
const WELLS = {
  meta: { name: 'Wells', objectIdField: 'OBJECTID', geometryType: 'esriGeometryPoint', maxRecordCount: 2000,
    fields: [{ name: 'OBJECTID', type: 'esriFieldTypeOID' }, { name: 'CompletedDepth', type: 'esriFieldTypeDouble' }, { name: 'WellProjectType', type: 'esriFieldTypeString' }, { name: 'WellAddress', type: 'esriFieldTypeString' }] },
  features: [
    { attributes: { OBJECTID: 10, CompletedDepth: 120, WellProjectType: 'New', WellAddress: 'personal' }, geometry: { x: P(0.5, 0.5)[0], y: P(0.5, 0.5)[1] } },
    { attributes: { OBJECTID: 11, CompletedDepth: 300, WellProjectType: 'Decommission', WellAddress: 'personal' }, geometry: { x: P(0.6, 0.5)[0], y: P(0.6, 0.5)[1] } },
    { attributes: { OBJECTID: 12, CompletedDepth: 80, WellProjectType: null, WellAddress: 'personal' }, geometry: { x: P(5, 5)[0], y: P(5, 5)[1] } }
  ]
};
const LAYERS = { [ZONING_URL.toLowerCase()]: ZONING, [WELLS_URL.toLowerCase()]: WELLS };

async function paramsOf(input, init = {}) {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const params = Object.fromEntries(url.searchParams);
  const body = init.body ?? (input instanceof Request ? await input.clone().text() : null);
  if (body) Object.assign(params, Object.fromEntries(new URLSearchParams(String(body))));
  return { url, params };
}

// A real server's answer for a query whose matching ids are `oids` (computed by hand per test).
function serverAnswer(layer, oids, params) {
  const fields = params.outFields === '*' ? layer.meta.fields.filter(f => f.type !== 'esriFieldTypeGeometry').map(f => f.name) : String(params.outFields || 'OBJECTID').split(',');
  const geometry = String(params.returnGeometry ?? 'true') !== 'false';
  const rows = layer.features.filter(f => oids.includes(f.attributes.OBJECTID)).sort((a, b) => a.attributes.OBJECTID - b.attributes.OBJECTID);
  const attrs = f => Object.fromEntries(fields.map(n => [n, f.attributes[n] ?? null]));
  if (params.f === 'geojson') return { type: 'FeatureCollection', features: rows.map(f => ({ type: 'Feature', id: f.attributes.OBJECTID, geometry: geometry ? { type: 'Point', coordinates: [f.geometry.x, f.geometry.y] } : null, properties: attrs(f) })) };
  return { objectIdFieldName: 'OBJECTID', features: rows.map(f => (geometry ? { attributes: attrs(f), geometry: f.geometry } : { attributes: attrs(f) })) };
}

// The stub: layer descriptions, returnIdsOnly and objectIds pages for the bulk pull; any other
// query is answered from `expect` (the hand-computed id list for the query being tested).
function stubService({ expect = null } = {}) {
  const calls = [];
  let inFlight = 0;
  const fetch = async (input, init = {}) => {
    const { url, params } = await paramsOf(input, init);
    const path = `${url.origin}${url.pathname}`.toLowerCase();
    calls.push({ path, params });
    inFlight++; fetch.maxInFlight = Math.max(fetch.maxInFlight, inFlight);
    await new Promise(r => setTimeout(r, 2));
    inFlight--;
    if (/\.png$/.test(path)) return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } });
    const layer = LAYERS[path.replace(/\/query$/, '')];
    if (!layer) return new Response('{"error":{"code":404,"message":"not found"}}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (!path.endsWith('/query')) return json(layer.meta);
    if (params.returnIdsOnly === 'true') return json({ objectIdFieldName: 'OBJECTID', objectIds: layer.features.map(f => f.attributes.OBJECTID) });
    if (params.objectIds) {
      const ids = params.objectIds.split(',').map(Number).slice(0, layer.meta.maxRecordCount);
      return json(serverAnswer(layer, ids, params));
    }
    return json(serverAnswer(layer, expect || [], params));
  };
  fetch.calls = calls; fetch.maxInFlight = 0;
  return fetch;
}

const SOURCES = [
  { id: 'zoning', url: ZONING_URL, variants: [{}], extent: 'all', ttlDays: 7 },
  { id: 'wells', url: WELLS_URL, variants: [{}], extent: 'county', marginKm: 0, ttlDays: 7 }
];
const COUNTY = [P(-1, -1)[0], P(-1, -1)[1], P(10, 10)[0], P(10, 10)[1]];

async function filledStore(now = () => '2026-12-01T00:00:00Z') {
  const store = openStore(':memory:');
  const live = stubService();
  const results = await refreshStore(store, SOURCES, { extentBbox: COUNTY, fetchImpl: live, now, delayMs: 0 });
  return { store, live, results };
}

const esriParcel = (x0, y0, x1, y1) => JSON.stringify({ rings: [[P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1), P(x0, y0)]], spatialReference: { wkid: 4326 } }); // CCW, as handlers send GeoJSON rings
const envelope = (x0, y0, x1, y1) => JSON.stringify({ xmin: P(x0, y0)[0], ymin: P(x0, y0)[1], xmax: P(x1, y1)[0], ymax: P(x1, y1)[1], spatialReference: { wkid: 4326 } });
const queryUrl = (base, params) => { const u = new URL(`${base}/query`); for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v); return u.href; };

// Representative queries, each with the ids a real server returns (worked out by hand from the
// squares above: P1 x 0-1, P2 x 1-2, P3 x 3-4 (zone X), P4 y 2-3; 0.01 degree = 1 unit).
const CASES = [
  { name: 'envelope intersects', layer: ZONING_URL, expect: [1], params: { f: 'json', where: '1=1', geometry: envelope(0.5, 0.2, 0.8, 0.4), geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields: 'ZONE', returnGeometry: 'false' } },
  { name: 'envelope across a shared edge', layer: ZONING_URL, expect: [1, 2], params: { f: 'json', geometry: envelope(0.9, 0.2, 1.5, 0.4), geometryType: 'esriGeometryEnvelope', inSR: '4326', outFields: 'ZONE,NOTE', returnGeometry: 'false' } },
  { name: 'parcel polygon intersects, geometry returned (outSR 4326, precision 6)', layer: ZONING_URL, expect: [2], params: { f: 'json', where: '1=1', geometry: esriParcel(1.2, 0.2, 1.8, 0.8), geometryType: 'esriGeometryPolygon', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields: 'ZONE', returnGeometry: 'true', outSR: '4326', geometryPrecision: '6' } },
  { name: 'parcel touching a zone edge counts (intersects includes boundaries)', layer: ZONING_URL, expect: [2], params: { f: 'json', geometry: esriParcel(2, 0.2, 2.5, 0.8), geometryType: 'esriGeometryPolygon', inSR: '4326', outFields: 'ZONE', returnGeometry: 'false' } },
  { name: 'point in polygon (x,y string)', layer: ZONING_URL, expect: [1], params: { f: 'json', where: '1=1', geometry: `${P(0.5, 0.5)[0]},${P(0.5, 0.5)[1]}`, geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields: 'ZONE,NOTE', returnGeometry: 'false', resultRecordCount: '100' } },
  { name: 'point in polygon (JSON point), outFields=* without personal fields', layer: ZONING_URL, expect: [4], params: { f: 'json', geometry: JSON.stringify({ x: P(0.5, 2.5)[0], y: P(0.5, 2.5)[1], spatialReference: { wkid: 4326 } }), geometryType: 'esriGeometryPoint', inSR: '4326', outFields: '*', returnGeometry: 'false' }, star: ['OBJECTID', 'ZONE', 'NOTE'] },
  { name: "where NOT IN with a polygon", layer: ZONING_URL, expect: [1, 2], params: { f: 'json', where: "ZONE NOT IN ('X','C')", geometry: esriParcel(0.1, 0.1, 3.9, 0.9), geometryType: 'esriGeometryPolygon', inSR: '4326', outFields: 'ZONE', returnGeometry: 'false', resultRecordCount: '100' } },
  { name: 'where IS NULL AND <>, where only (whole-layer copy)', layer: ZONING_URL, expect: [1, 3], params: { f: 'json', where: "NOTE IS NULL AND ZONE <> 'R-10'", outFields: 'ZONE', returnGeometry: 'false' } },
  { name: 'point with distance (metres): two zones 375 m away', layer: ZONING_URL, expect: [2, 3], params: { f: 'json', geometry: `${P(2.5, 0.5)[0]},${P(2.5, 0.5)[1]}`, geometryType: 'esriGeometryPoint', inSR: '4326', distance: '400', units: 'esriSRUnit_Meter', outFields: 'ZONE', returnGeometry: 'false' } },
  { name: 'point with distance (feet): nothing within 984 ft', layer: ZONING_URL, expect: [], params: { f: 'json', geometry: `${P(2.5, 0.5)[0]},${P(2.5, 0.5)[1]}`, geometryType: 'esriGeometryPoint', inSR: '4326', distance: '984', units: 'esriSRUnit_Foot', outFields: 'ZONE', returnGeometry: 'false' } },
  { name: 'wells envelope, f=geojson, where <>', layer: WELLS_URL, expect: [10], params: { f: 'geojson', where: "WellProjectType <> 'Decommission'", geometry: envelope(0, 0, 2, 2), geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outSR: '4326', returnGeometry: 'true', outFields: 'OBJECTID,CompletedDepth,WellProjectType', resultRecordCount: '2000' } },
  { name: 'returnCountOnly', layer: WELLS_URL, expect: null, count: 2, params: { f: 'json', geometry: envelope(0, 0, 2, 2), geometryType: 'esriGeometryEnvelope', inSR: '4326', returnCountOnly: 'true' } }
];

test('the interceptor answers representative queries exactly as the live service does', async () => {
  const { store } = await filledStore();
  for (const c of CASES) {
    const live = stubService({ expect: c.expect });
    const stats = newStoreStats();
    const fetch = storeFetch(store, live, { stats, now: () => Date.parse('2026-12-02T00:00:00Z') });
    const url = queryUrl(c.layer, c.params);
    const local = await (await fetch(url)).json();
    assert.equal(live.calls.length, 0, `${c.name}: answered locally (fallthrough ${JSON.stringify(stats.fallthroughByReason)})`);
    if (c.count != null) { assert.deepEqual(local, { count: c.count }, c.name); continue; }
    const remote = await (await live(url)).json();
    if (local.objectIdFieldName) assert.equal(local.objectIdFieldName, remote.objectIdFieldName, c.name);
    // outFields=* is answered with the stored, non-personal fields: the handlers drop personal
    // fields from any * answer (src/shared/personal-fields.js), so they see the same.
    assert.deepEqual(local.features, c.star ? withoutPersonalFields(remote.features) : remote.features, c.name);
    if (c.star) assert.deepEqual(Object.keys(local.features[0].attributes), c.star, `${c.name}: * is the stored non-personal fields`);
    // POST form bodies (long parcel polygons) answer the same.
    const posted = await (await fetch(`${c.layer}/query`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(c.params) })).json();
    assert.deepEqual(posted, local, `${c.name} (POST)`);
  }
});

test('queries the store cannot answer faithfully go live and are counted with a reason', async () => {
  const { store } = await filledStore();
  const cases = [
    [{ f: 'json', where: '1=1', returnDistinctValues: 'true', outFields: 'ZONE', returnGeometry: 'false' }, 'param_returnDistinctValues', ZONING_URL],
    [{ f: 'json', where: "TRIM(ZONE) = 'X'", outFields: 'ZONE', returnGeometry: 'false' }, 'where', ZONING_URL],
    [{ f: 'json', where: '1=1', geometry: envelope(0, 0, 4, 1), geometryType: 'esriGeometryEnvelope', inSR: '4326', outFields: 'ZONE', returnGeometry: 'false', resultRecordCount: '2' }, 'exceeds_limit', ZONING_URL],
    [{ f: 'json', where: '1=1', geometry: envelope(0, 0, 4, 3), geometryType: 'esriGeometryEnvelope', inSR: '4326', outFields: 'ZONE', returnGeometry: 'false' }, 'exceeds_limit', ZONING_URL], // over maxRecordCount 2
    [{ f: 'json', geometry: esriParcel(0.1, 0.1, 0.9, 0.9), geometryType: 'esriGeometryPolygon', inSR: '4326', outFields: 'ZONE', returnGeometry: 'true', outSR: '4326', maxAllowableOffset: '0.00001', geometryPrecision: '6' }, 'geometry_variant', ZONING_URL],
    [{ f: 'json', geometry: esriParcel(0.1, 0.1, 0.9, 0.9), geometryType: 'esriGeometryPolygon', inSR: '2926', outFields: 'ZONE', returnGeometry: 'false' }, 'geometry', ZONING_URL],
    [{ f: 'json', geometry: esriParcel(0.1, 0.1, 0.9, 0.9), geometryType: 'esriGeometryPolygon', inSR: '4326', outFields: 'ZONE,NOPE', returnGeometry: 'false' }, 'fields', ZONING_URL],
    [{ f: 'json', geometry: esriParcel(0.1, 0.1, 0.9, 0.9), geometryType: 'esriGeometryPolygon', inSR: '4326', spatialRel: 'esriSpatialRelWithin', outFields: 'ZONE', returnGeometry: 'false' }, 'spatialRel_esriSpatialRelWithin', ZONING_URL],
    [{ f: 'json', geometry: envelope(20, 20, 21, 21), geometryType: 'esriGeometryEnvelope', inSR: '4326', outFields: 'CompletedDepth', returnGeometry: 'false' }, 'outside_extent', WELLS_URL],
    [{ f: 'json', where: "WellProjectType = 'New'", outFields: 'CompletedDepth', returnGeometry: 'false' }, 'where_only_on_extent_copy', WELLS_URL]
  ];
  for (const [params, reason, layer] of cases) {
    const live = stubService({ expect: [1] });
    const stats = newStoreStats();
    // A fixed clock inside the store copy's 7-day TTL (filled 2026-12-01), so the only reason is the case's own.
    const fetch = storeFetch(store, live, { stats, now: () => Date.parse('2026-12-02T00:00:00Z') });
    const counter = newCounter();
    await requestScope.run(counter, () => fetch(queryUrl(layer, params)));
    assert.equal(live.calls.length, 1, `${reason}: sent live`);
    assert.equal(stats.fallthrough, 1, reason);
    assert.deepEqual(Object.keys(stats.fallthroughByReason), [reason]);
    assert.equal(counter.fallthrough, 1);
    assert.equal(counter.fallthroughReasons[reason], 1);
  }
  // A layer the store does not hold is simply live, not a fallthrough.
  const live = stubService(); const stats = newStoreStats();
  await storeFetch(store, live, { stats, now: () => Date.parse('2026-12-02T00:00:00Z') })(queryUrl('https://other.example.gov/arcgis/rest/services/A/MapServer/0', { f: 'json', where: '1=1' }));
  assert.equal(live.calls.length, 1);
  assert.equal(stats.fallthrough, 0);
});

test('a stale copy is not used; refreshStore reuses fresh copies and downloads stale ones', async () => {
  const { store } = await filledStore(() => '2026-11-01T00:00:00Z');
  const live = stubService({ expect: [1] }); const stats = newStoreStats();
  await storeFetch(store, live, { stats, now: () => Date.parse('2026-12-01T00:00:00Z') })(queryUrl(ZONING_URL, CASES[0].params));
  assert.deepEqual(stats.fallthroughByReason, { stale: 1 });
  const again = stubService();
  const fresh = await refreshStore(store, SOURCES, { extentBbox: COUNTY, fetchImpl: again, now: () => '2026-11-10T00:00:00Z', delayMs: 0 });
  assert.equal(fresh.length, 2);
  assert.ok(fresh.every(r => r.action === 'downloaded'));
  const third = stubService();
  const reused = await refreshStore(store, SOURCES, { extentBbox: COUNTY, fetchImpl: third, now: () => '2026-11-12T00:00:00Z', delayMs: 0 });
  assert.ok(reused.every(r => r.action === 'fresh'), JSON.stringify(reused));
  assert.equal(third.calls.length, 0, 'a fresh copy costs no request');
});

test('bulk pulls: named non-personal fields, pages within maxRecordCount, 2 per host, metadata recorded', async () => {
  const store = openStore(':memory:');
  const live = stubService();
  const many = Array.from({ length: 5 }, (_, i) => ({ id: `z${i}`, url: ZONING_URL, variants: [{ geometryPrecision: i }], extent: 'all', ttlDays: 7 }));
  const results = await refreshStore(store, many, { extentBbox: COUNTY, fetchImpl: live, now: () => '2026-12-01T00:00:00Z', delayMs: 0 });
  assert.ok(results.every(r => r.action === 'downloaded'), JSON.stringify(results));
  assert.ok(live.maxInFlight <= 2, `at most 2 requests in flight to one host (saw ${live.maxInFlight})`);
  for (const c of live.calls) {
    assert.doesNotMatch(String(c.params.outFields || ''), /\*|owner/i);
    if (c.params.objectIds) assert.ok(c.params.objectIds.split(',').length <= 2, 'page size within maxRecordCount 2');
  }
  const layer = store.layer(layerKey(ZONING_URL, { geometryPrecision: 0 }));
  assert.equal(layer.feature_count, 4);
  assert.equal(layer.url, ZONING_URL.toLowerCase());
  assert.equal(layer.ttl_days, 7);
  assert.equal(layer.fetched_at, '2026-12-01T00:00:00Z');
  assert.deepEqual(layer.fields, ['OBJECTID', 'ZONE', 'NOTE']);
  assert.throws(() => storedFields({ id: 'x', fields: ['OBJECTID', 'OWNER_NAME'] }, { objectIdField: 'OBJECTID' }), /personal/);
});

test('no configured store source asks for owner or mailing fields', () => {
  for (const s of sourcesFor(spokane)) for (const f of s.fields || []) assert.doesNotMatch(f, PERSONAL_FIELD, `${s.id}.${f}`);
  assert.ok(sourcesFor(spokane).length >= FEDERAL_SOURCES.length + 25);
  for (const s of sourcesFor(spokane)) {
    assert.ok(s.ttlDays > 0 && ['all', 'county'].includes(s.extent), s.id);
    assert.ok(Array.isArray(s.variants) && s.variants.length, s.id);
  }
});

test('terrain tiles are fetched once and then served from the store', async () => {
  const store = openStore(':memory:');
  const live = stubService(); const stats = newStoreStats();
  const fetch = storeFetch(store, live, { stats });
  const url = 'https://elevation-tiles-prod.s3.amazonaws.com/terrarium/14/2846/5729.png';
  const a = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const b = new Uint8Array(await (await fetch(url)).arrayBuffer());
  assert.deepEqual(a, b);
  assert.equal(live.calls.length, 1);
  assert.equal(stats.tileHits, 1);
  assert.equal(stats.tileMisses, 1);
});

test('a Worker handler runs unchanged on the store: /api/arcgis wells answers the same with and without it', async () => {
  const { store } = await filledStore();
  const params = CASES.find(c => c.layer === WELLS_URL && c.params.f === 'geojson');
  // The Worker's wells endpoint is the real Ecology layer; point the test layer there.
  const REAL = 'https://services.arcgis.com/6lCKYNJLvwTXqrmp/ArcGIS/rest/services/WR/FeatureServer/9';
  LAYERS[REAL.toLowerCase()] = WELLS;
  try {
    await refreshStore(store, [{ id: 'wells', url: REAL, variants: [{}], extent: 'county', marginKm: 0, ttlDays: 7 }], { extentBbox: COUNTY, fetchImpl: stubService(), now: () => '2026-12-01T00:00:00Z', delayMs: 0 });
    const call = async intercept => {
      const live = stubService({ expect: params.expect });
      const runtime = installRuntime({ fetchImpl: live, cache: false, intercept });
      try {
        const r = await worker.fetch(new Request('https://acresx.index/api/arcgis', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ service: 'wells', params: params.params }) }), {}, { waitUntil() {} });
        return { body: await r.json(), status: r.status, liveCalls: live.calls.length };
      } finally { runtime.restore(); }
    };
    const without = await call(undefined);
    const withStore = await call(live => storeFetch(store, live, { now: () => Date.parse('2026-12-02T00:00:00Z') }));
    assert.equal(without.liveCalls, 1);
    assert.equal(withStore.liveCalls, 0, 'answered from the store');
    assert.equal(withStore.status, without.status);
    assert.deepEqual(withStore.body, without.body);
    assert.equal(withStore.body.features.length, 1);
    assert.equal(withStore.body.features[0].properties.WellAddress, undefined, 'personal well fields are not stored');
  } finally { delete LAYERS[REAL.toLowerCase()]; }
});

test('a where-only lookup by the key field (parcel search by id) uses the index', async () => {
  const store = openStore(':memory:');
  await refreshStore(store, [{ id: 'zoning', url: ZONING_URL, variants: [{}], extent: 'all', ttlDays: 7, keyFields: ['ZONE', 'NOTE'] }], { extentBbox: COUNTY, fetchImpl: stubService(), now: () => '2026-12-01T00:00:00Z', delayMs: 0 });
  const live = stubService({ expect: [2, 3] });
  const fetch = storeFetch(store, live, { now: () => Date.parse('2026-12-02T00:00:00Z') });
  for (const where of ["ZONE IN ('R-10','X')", "UPPER(ZONE)='R-10' OR UPPER(NOTE)='ZZZ' OR ZONE = 'X'"]) {
    const params = { f: 'json', where, outFields: 'ZONE', returnGeometry: 'true', outSR: '4326' };
    const before = live.calls.length;
    const local = await (await fetch(queryUrl(ZONING_URL, params))).json();
    assert.equal(live.calls.length, before, `${where}: answered locally`);
    assert.deepEqual(local.features, (await (await live(queryUrl(ZONING_URL, params))).json()).features, where);
  }
  const { keysFromWhere } = await import('../pipeline/store/interceptor.mjs');
  assert.deepEqual(keysFromWhere("PIN='A' OR PID='A'", ['PIN', 'PID']), [['PIN', 'A'], ['PID', 'A']]);
  assert.equal(keysFromWhere("PIN='A' OR Acres > 1", ['PIN', 'PID']), null, 'an unindexed OR branch needs a scan');
  assert.deepEqual(keysFromWhere("PIN IN ('A','B') AND Acres > 1", ['PIN']), [['PIN', 'A'], ['PIN', 'B']]);
});

test('store parity compares answers feature by feature after the personal-field filter', async () => {
  const { compareAnswers } = await import('../pipeline/store-parity.mjs');
  const a = { features: [{ attributes: { OBJECTID: 1, ZONE: 'R-5', OWNER_NAME: 'x' }, geometry: { x: 1, y: 2 } }] };
  assert.equal(compareAnswers(a, { features: [{ attributes: { OBJECTID: 1, ZONE: 'R-5' }, geometry: { x: 1, y: 2 } }] }).same, true);
  const moved = compareAnswers(a, { features: [{ attributes: { OBJECTID: 1, ZONE: 'R-10' }, geometry: { x: 1, y: 2.1 } }] });
  assert.equal(moved.same, false);
  assert.deepEqual(moved.details, ['feature 1 ZONE: "R-5" vs "R-10"', 'feature 1 geometry differs']);
  assert.match(compareAnswers(a, { features: [] }).details[0], /count 1 live vs 0 local/);
  assert.equal(compareAnswers({ count: 3 }, { count: 3 }).same, true);
});
