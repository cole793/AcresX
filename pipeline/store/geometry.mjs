// Geometry for the local data store (docs/explore-index.md "Local data store"): the ArcGIS
// query geometry a handler sends, the Esri JSON features the services return, and the two tests
// the interceptor needs, intersects and "within distance". WGS84 (wkid 4326) only.
import * as turf from '@turf/turf';
import { esriPolygonToGeoJSON } from '../../src/counties/kootenai-parcels.js';

export class GeometryUnsupported extends Error {}

const R = 6371008.8; // mean Earth radius, m
const RAD = Math.PI / 180;
const WGS84 = new Set([4326, 4269, 104199]);

// ArcGIS linear units -> metres (esriSRUnit_*; 9001-9036 codes too).
export const UNIT_METRES = Object.freeze({
  esriSRUnit_Meter: 1, esriSRUnit_Kilometer: 1000, esriSRUnit_Foot: 0.3048, esriSRUnit_SurveyFoot: 1200 / 3937,
  esriSRUnit_StatuteMile: 1609.344, esriSRUnit_NauticalMile: 1852, 9001: 1, 9036: 1000, 9002: 0.3048, 9003: 1200 / 3937, 9093: 1609.344
});

export function bboxOf(geojson) {
  const [a, b, c, d] = turf.bbox(geojson);
  return [a, b, c, d];
}
export const bboxContains = (outer, inner) => inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
export const bboxIntersects = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

// Expands a [xmin, ymin, xmax, ymax] box by `metres` on every side.
export function expandBbox(box, metres) {
  if (!(metres > 0)) return box;
  const dLat = metres / (R * RAD);
  const lat = Math.max(Math.abs(box[1]), Math.abs(box[3]));
  const dLon = metres / (R * RAD * Math.max(0.01, Math.cos(Math.min(89, lat) * RAD)));
  return [box[0] - dLon, box[1] - dLat, box[2] + dLon, box[3] + dLat];
}

const ringArea = ring => { let s = 0; for (let i = 0, n = ring.length - 1; i < n; i++) s += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1]; return s / 2; };
const closed = ring => (ring.length && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) ? [...ring, ring[0]] : ring);
function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Query polygon rings (a handler's parcel, GeoJSON rings sent as Esri rings, MultiPolygons
// flattened): the server simplifies the input, so rings are classified by containment, not by
// winding: a ring inside another ring is its hole.
export function queryPolygonToGeoJSON(rings) {
  const list = (Array.isArray(rings) ? rings : []).map(r => closed(r.map(p => [Number(p[0]), Number(p[1])]))).filter(r => r.length >= 4 && ringArea(r) !== 0);
  if (!list.length) throw new GeometryUnsupported('empty polygon');
  const sorted = list.map(r => ({ r, a: Math.abs(ringArea(r)) })).sort((x, y) => y.a - x.a);
  const polygons = [];
  for (const { r } of sorted) {
    const owner = polygons.find(p => pointInRing(r[0], p[0]) && !p.slice(1).some(h => pointInRing(r[0], h)));
    const ccw = ringArea(r) > 0 ? r : [...r].reverse();
    if (owner) owner.push([...ccw].reverse()); else polygons.push([ccw]);
  }
  return polygons.length === 1 ? { type: 'Polygon', coordinates: polygons[0] } : { type: 'MultiPolygon', coordinates: polygons };
}

const srOf = g => Number(g?.spatialReference?.latestWkid ?? g?.spatialReference?.wkid);

// The `geometry` + `geometryType` + `inSR` query params -> GeoJSON geometry (WGS84).
export function parseQueryGeometry(geometry, geometryType = 'esriGeometryEnvelope', inSR) {
  if (geometry == null || geometry === '') return null;
  let g = geometry;
  const text = String(geometry).trim();
  if (text.startsWith('{')) { try { g = JSON.parse(text); } catch { throw new GeometryUnsupported('geometry is not JSON'); } }
  else g = text.split(',').map(Number);
  const sr = Number(inSR) || srOf(g) || null;
  if (!sr || !WGS84.has(sr)) throw new GeometryUnsupported(`inSR ${inSR ?? 'missing'}`);
  if (Array.isArray(g) && g.some(n => !Number.isFinite(n))) throw new GeometryUnsupported('bad coordinates');
  switch (geometryType) {
    case 'esriGeometryPoint': {
      const [x, y] = Array.isArray(g) ? g : [Number(g.x), Number(g.y)];
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new GeometryUnsupported('bad point');
      return { type: 'Point', coordinates: [x, y] };
    }
    case 'esriGeometryEnvelope': {
      const [xmin, ymin, xmax, ymax] = Array.isArray(g) ? g : [g.xmin, g.ymin, g.xmax, g.ymax].map(Number);
      if (![xmin, ymin, xmax, ymax].every(Number.isFinite)) throw new GeometryUnsupported('bad envelope');
      return turf.bboxPolygon([Math.min(xmin, xmax), Math.min(ymin, ymax), Math.max(xmin, xmax), Math.max(ymin, ymax)]).geometry;
    }
    case 'esriGeometryPolygon':
      if (Array.isArray(g) || !Array.isArray(g.rings)) throw new GeometryUnsupported('polygon without rings');
      return queryPolygonToGeoJSON(g.rings);
    default: throw new GeometryUnsupported(`geometryType ${geometryType}`);
  }
}

// An Esri JSON feature geometry as the service returns it (wkid 4326) -> GeoJSON.
export function esriToGeoJSON(g) {
  if (!g || typeof g !== 'object') return null;
  if (Number.isFinite(g.x) && Number.isFinite(g.y)) return { type: 'Point', coordinates: [g.x, g.y] };
  if (Array.isArray(g.points)) return g.points.length ? { type: 'MultiPoint', coordinates: g.points.map(p => [p[0], p[1]]) } : null;
  if (Array.isArray(g.paths)) {
    const paths = g.paths.filter(p => p.length >= 2).map(p => p.map(q => [q[0], q[1]]));
    if (!paths.length) return null;
    return paths.length === 1 ? { type: 'LineString', coordinates: paths[0] } : { type: 'MultiLineString', coordinates: paths };
  }
  if (Array.isArray(g.rings)) return esriPolygonToGeoJSON({ rings: g.rings.map(r => r.map(q => [q[0], q[1]])) });
  return null;
}

// ArcGIS esriSpatialRelIntersects: boundaries count (a touch intersects).
export function intersects(feature, query) {
  if (!feature || !query) return false;
  return turf.booleanIntersects(feature, query);
}

// ---- Distance (metres), for queries with `distance` + `units`: a feature is returned when it lies
// within that distance of the query geometry. Planar per pair in a local frame around the measured
// point scaled by the WGS84 ellipsoid's radii there (close to geodesic at these distances).

function vertices(g) {
  switch (g.type) {
    case 'Point': return [g.coordinates];
    case 'MultiPoint': case 'LineString': return g.coordinates;
    case 'MultiLineString': case 'Polygon': return g.coordinates.flat();
    case 'MultiPolygon': return g.coordinates.flat(2);
    default: return [];
  }
}
function segments(g) {
  const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' || g.type === 'Polygon' ? g.coordinates : g.type === 'MultiPolygon' ? g.coordinates.flat() : [];
  const out = [];
  for (const line of lines) for (let i = 0; i + 1 < line.length; i++) out.push([line[i], line[i + 1]]);
  return out;
}
// WGS84 radii of curvature at a latitude: east-west (N cos phi) and north-south (M) metres per
// radian. Checked against IDWR's hosted wells layer (2026-12-01): a sphere put wells at 3.990 and
// 5.991 miles inside 4- and 6-mile searches the server left out; the ellipsoid frame matches it.
const A = 6378137, E2 = 0.00669437999014;
function frame(lat) {
  const s = Math.sin(lat * RAD), w = 1 - E2 * s * s;
  return { kx: (A / Math.sqrt(w)) * Math.cos(lat * RAD) * RAD, ky: (A * (1 - E2) / (w * Math.sqrt(w))) * RAD };
}
function pointSegmentMetres(p, a, b) {
  const { kx, ky } = frame(p[1]);
  const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky, bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
  const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  const x = ax + t * dx, y = ay + t * dy;
  return Math.sqrt(x * x + y * y);
}
const pointPointMetres = (p, q) => { const { kx, ky } = frame(p[1]); const dx = (q[0] - p[0]) * kx, dy = (q[1] - p[1]) * ky; return Math.sqrt(dx * dx + dy * dy); };

function minVertexToGeometry(points, g) {
  const segs = segments(g);
  let best = Infinity;
  for (const p of points) {
    if (segs.length) for (const [a, b] of segs) { const d = pointSegmentMetres(p, a, b); if (d < best) best = d; }
    else for (const q of vertices(g)) { const d = pointPointMetres(p, q); if (d < best) best = d; }
  }
  return best;
}

// Shortest distance between two geometries, 0 when they intersect. For non-crossing segments the
// closest pair always includes an endpoint, so vertex-to-segment both ways is exact.
export function distanceMetres(a, b) {
  if (intersects(a, b)) return 0;
  return Math.min(minVertexToGeometry(vertices(a), b), minVertexToGeometry(vertices(b), a));
}

// Coordinates rounded as geometryPrecision does on the server.
export function roundEsri(g, decimals) {
  if (decimals == null || !g) return g;
  const r = v => (typeof v === 'number' ? Number(v.toFixed(decimals)) : Array.isArray(v) ? v.map(r) : v);
  const out = {};
  for (const [k, v] of Object.entries(g)) out[k] = ['x', 'y', 'rings', 'paths', 'points'].includes(k) ? r(v) : v;
  return out;
}
