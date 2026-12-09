// Offline tests: findWells (public/index.html) and the non-WA findWells in public/state-selector.js
// work for MultiPolygon parcels. turf.polygonToLine returns a FeatureCollection for a MultiPolygon,
// which pointToLineDistance rejects, so the lookup used to fail and water showed as "not checked".
// Runs the real browser code in node:vm with a small turf stand-in that is strict the same way
// (planar math is enough here). Polygon parcels must behave as before. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeClock, makeContext, readPublic } from './ui-harness.js';

const MI = 69; // the stand-in treats degrees as planar and scales by miles per degree
const feat = (geometry, properties = {}) => ({ type: 'Feature', properties, geometry });
const ring = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
};
const inRing = (p, r) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < (r[j][0] - r[i][0]) * (p[1] - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; return c; };
const turf = {
  centroid: f => {
    const geoms = f.type === 'FeatureCollection' ? f.features.map(x => x.geometry) : [f.geometry];
    const pts = geoms.flatMap(g => g.type === 'Polygon' ? g.coordinates[0] : g.coordinates.flat().flat()); return feat({ type: 'Point', coordinates: [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length] }); },
  lineString: coordinates => feat({ type: 'LineString', coordinates }),
  polygon: coordinates => feat({ type: 'Polygon', coordinates }),
  // Like turf 7: a Polygon gives a Feature, a MultiPolygon gives a FeatureCollection.
  polygonToLine: f => {
    const g = f.geometry || f;
    if (g.type === 'Polygon') return feat(g.coordinates.length === 1 ? { type: 'LineString', coordinates: g.coordinates[0] } : { type: 'MultiLineString', coordinates: g.coordinates });
    if (g.type === 'MultiPolygon') return { type: 'FeatureCollection', features: g.coordinates.map(c => turf.polygonToLine(turf.polygon(c))) };
    throw new Error('geometry must be Polygon or MultiPolygon');
  },
  pointToLineDistance: (pt, line) => {
    const g = line.geometry;
    if (line.type !== 'Feature' || !g?.type === 'LineString') throw new Error('line must be a LineString Feature');
    const lines = [g.coordinates];
    let best = Infinity;
    for (const l of lines) for (let i = 0; i < l.length - 1; i++) best = Math.min(best, segDist(pt.geometry.coordinates, l[i], l[i + 1]));
    return best * MI;
  },
  booleanPointInPolygon: (pt, poly) => {
    const g = poly.geometry;
    if (!['Polygon', 'MultiPolygon'].includes(g?.type)) throw new Error('polygon must be Polygon or MultiPolygon');
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
    return polys.some(c => inRing(pt.geometry.coordinates, c[0]) && !c.slice(1).some(h => inRing(pt.geometry.coordinates, h)));
  }
};

const polygonParcel = feat({ type: 'Polygon', coordinates: [ring(-117.40, 47.60, -117.39, 47.61)] });
const multiParcel = feat({ type: 'MultiPolygon', coordinates: [[ring(-117.40, 47.60, -117.39, 47.61)], [ring(-117.38, 47.60, -117.37, 47.61)]] });
const holeParcel = feat({ type: 'Polygon', coordinates: [ring(-117.40, 47.60, -117.39, 47.61), ring(-117.397, 47.603, -117.393, 47.607)] });
const holeMulti = feat({ type: 'MultiPolygon', coordinates: [[ring(-117.40, 47.60, -117.39, 47.61), ring(-117.397, 47.603, -117.393, 47.607)], [ring(-117.38, 47.60, -117.37, 47.61)]] });
const well = (id, lon, lat) => feat({ type: 'Point', coordinates: [lon, lat] }, { ID: id, CompletedDepth: 120 });
const WELLS = [well('inside-b', -117.375, 47.605), well('gap', -117.385, 47.605), well('far', -117.30, 47.605), well('inside-a', -117.395, 47.605)];

const indexLines = readPublic('index.html').split('\n');
const pickIndex = (...names) => names.map(name => indexLines.find(l => l.startsWith(`function ${name}(`) || l.startsWith(`async function ${name}(`) || l.startsWith(`const ${name}=`)) || '').join('\n');
const names = ['PARCEL_URL', 'WELL_URL', 'arcQuery', 'parcelPolygons', 'parcelDistanceMiles', 'parcelContainsPoint', 'waWellKind', 'findWells'];
const clone = x => JSON.parse(JSON.stringify(x));
const arcFetch = async () => ({ ok: true, status: 200, json: async () => ({ features: clone(WELLS) }) });
const summarize = list => Object.fromEntries(list.map(w => [w.properties.ID, [Number(w.properties._distance.toFixed(6)), w.properties._insideParcelBoundary]]));

test('findWells on a MultiPolygon parcel finds wells inside and nearby, not "lookup failed"', async () => {
  const page = makeContext({ body: [], clock: makeClock(), extra: { turf }, fetch: arcFetch });
  page.run(`${pickIndex(...names)}\nwindow.findWells = findWells;`, 'index-inline.js');
  page.ctx.__p = multiParcel;
  const wells = await page.run('findWells(__p)');
  assert.notEqual(wells.lookupFailed, true, 'the lookup must not fail for a MultiPolygon');
  assert.equal(wells.length, 4);
  const byId = summarize(wells);
  assert.deepEqual([byId['inside-a'][1], byId['inside-b'][1], byId.gap[1], byId.far[1]], [true, true, false, false]);
  assert.ok(Math.abs(byId.gap[0] - 0.005 * MI) < 1e-6, 'gap well is measured to the nearest part of the parcel');
  assert.ok(byId.far[0] > byId.gap[0], 'far well is farther than the gap well');
  assert.ok(wells.every((w, i) => i === 0 || wells[i - 1].properties._distance <= w.properties._distance), 'sorted by distance');
  page.ctx.__p = { type: 'FeatureCollection', features: [multiParcel] };
  assert.notEqual((await page.run('findWells(__p)')).lookupFailed, true, 'a FeatureCollection parcel works too');
});

test('findWells on a Polygon parcel is unchanged', async () => {
  const page = makeContext({ body: [], clock: makeClock(), extra: { turf }, fetch: arcFetch });
  page.run(`${pickIndex(...names)}\nwindow.findWells = findWells;`, 'index-inline.js');
  page.ctx.__p = polygonParcel;
  const wells = await page.run('findWells(__p)');
  assert.notEqual(wells.lookupFailed, true);
  const byId = summarize(wells);
  for (const w of WELLS) {
    const id = w.properties.ID;
    assert.deepEqual(byId[id], [Number(turf.pointToLineDistance(w, turf.polygonToLine(polygonParcel)).toFixed(6)), turf.booleanPointInPolygon(w, polygonParcel)], id);
  }
  assert.deepEqual([byId['inside-a'][1], byId['inside-b'][1]], [true, false]);
});

test('state-selector.js findWells (non-WA) measures a MultiPolygon parcel', async () => {
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ available: true, wells: clone(WELLS) }) });
  const page = makeContext({ body: [['form', { id: 'searchForm' }, '', [['select', { id: 'county' }], ['input', { id: 'parcel' }], ['button', { id: 'searchBtn' }]]]], clock: makeClock(), extra: { turf, Option: class { constructor(text, value) { this.text = text; this.value = value; } } }, fetch });
  page.document.getElementById('county').options = [{ value: 'Spokane' }];
  page.document.getElementById('county').add = () => {};
  page.run(`${pickIndex(...names)}\nwindow.findWells = findWells;`, 'index-inline.js');
  page.run(readPublic('state-selector.js'), 'state-selector.js');
  page.document.getElementById('state').value = 'MT';
  page.ctx.__p = multiParcel;
  const wells = await page.run('findWells(__p)');
  assert.notEqual(wells.lookupFailed, true);
  assert.ok(wells.every(w => Number.isFinite(w.properties._distance)), 'every well has a finite distance');
  const gap = wells.find(w => w.properties.ID === 'gap');
  assert.ok(Math.abs(gap.properties._distance - 0.005 * MI) < 1e-6);
});

test('findWells on a Polygon with a hole, and a MultiPolygon part with a hole, measures every ring', async () => {
  const hw = [well('in-hole', -117.395, 47.605), well('ring-body', -117.3985, 47.605), well('gap', -117.385, 47.605)];
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ features: clone(hw) }) });
  for (const parcel of [holeParcel, holeMulti]) {
    const page = makeContext({ body: [], clock: makeClock(), extra: { turf }, fetch });
    page.run(`${pickIndex(...names)}\nwindow.findWells = findWells;`, 'index-inline.js');
    page.ctx.__p = parcel;
    const wells = await page.run('findWells(__p)');
    assert.notEqual(wells.lookupFailed, true, parcel.geometry.type);
    const byId = summarize(wells);
    assert.equal(byId['in-hole'][1], false, 'a point inside a hole is outside the parcel');
    assert.ok(Math.abs(byId['in-hole'][0] - 0.002 * MI) < 1e-6, 'distance to the hole edge');
    assert.equal(byId['ring-body'][1], true);
    assert.ok(Math.abs(byId['ring-body'][0] - 0.0015 * MI) < 1e-6, 'distance to the outer edge');
    if (parcel === holeMulti) assert.ok(Math.abs(byId.gap[0] - 0.005 * MI) < 1e-6);
  }
});
