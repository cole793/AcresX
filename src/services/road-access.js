// Road access, the `roadAccess` part of POST /api/cost-context (src/services/cost-context.js):
// straight-line distance from the parcel's interior point to the nearest mapped road centerline
// (and to the nearest public one), for the driveway line of the development-cost estimate (public/local-cost-model.js).
// Counties with an official road layer are configured in src/counties/*-roads.js (Spokane,
// Kootenai, Yellowstone, Gallatin); any other county answers { available: false, status: 'not_configured' }.
//
// lookupRoadAccess({ state, county, lat, lon, geometry? }) (lat/lon: the parcel's interior point, the
// same point the browser sends to /api/zoning-permits) answers:
//   { available: true, status: 'found', distanceFt, road: { name, kind, public, ownership? },
//     nearestPublic: { distanceFt, road } | null (none within searchedFt), searchedFt, method, source }
//   { available: true, status: 'none_within', distanceFt: null, nearestPublic: null, searchedFt, method, source }
//   { available: false, status: 'not_configured' | 'source_unavailable' | 'invalid_location', error? }
// ownership ('public' | 'private' | 'unknown', Montana counties) tells a road mapped as private
// from one whose public status the county has not mapped; both have public: false.
// distanceFt is to the nearest road of any kind (public or private), which is what a driveway
// most likely connects to.
// A failed layer makes the whole answer unavailable (a partial answer could name a farther road),
// and the cost estimate then shows its labeled length range. Read-only queries; never throws.
//
// Frontage (additive, only when the body carries the parcel outline `geometry`; the browser never
// sends one, so the report's answer is unchanged): `frontage` measures from the parcel BOUNDARY
// instead of the interior point (lookupRoadFrontage below). The parcel index (pipeline/) sends the
// outline and stores this, so a parcel fronting a road is not judged by how far its middle is.

import { arcgisQuery } from '../shared/upstream.js';
import { nearestDistanceFt } from '../utilities/avista-distribution.js';
import { SPOKANE_ROADS } from '../counties/spokane-roads.js';
import { KOOTENAI_ROADS } from '../counties/kootenai-roads.js';
import { YELLOWSTONE_ROADS } from '../counties/yellowstone-roads.js';
import { GALLATIN_ROADS } from '../counties/gallatin-roads.js';

// Search rings, nearest first. The first ring with any road gives the nearest road of any kind;
// the search goes on until a public road is found or the rings run out.
export const ROAD_SEARCH_RINGS_FT = [330, 1320, 2640];
const RECORD_LIMIT = 1000;
export const ROAD_METHOD = 'Straight line from the parcel interior point (assumed homesite) to the nearest mapped road centerline (public or private). Not a surveyed driveway route.';

const CONFIGS = [SPOKANE_ROADS, KOOTENAI_ROADS, YELLOWSTONE_ROADS, GALLATIN_ROADS];
export function roadConfig(state, county) {
  const s = String(state || '').toUpperCase().trim();
  const c = String(county || '').replace(/\s+County$/i, '').trim().toLowerCase();
  return CONFIGS.find(cfg => cfg.state === s && cfg.county.toLowerCase() === c) || null;
}

export async function lookupRoadAccess({ state, county, lat, lon, geometry = null } = {}, { rings = ROAD_SEARCH_RINGS_FT, timeoutMs = 6000 } = {}) {
  const cfg = roadConfig(state, county);
  if (!cfg) return { available: false, status: 'not_configured', note: 'No official road centerline layer is configured for this county.' };
  if (geometry) {
    // An outline that is not a usable Polygon / MultiPolygon is ignored: the point answer alone,
    // exactly as without one.
    const outline = outlineRings(geometry);
    if (!outline) return lookupRoadAccess({ state, county, lat, lon }, { rings, timeoutMs });
    const [answer, frontage] = await Promise.all([
      lookupRoadAccess({ state, county, lat, lon }, { rings, timeoutMs }),
      lookupRoadFrontage({ state, county, geometry }, { timeoutMs })
    ]);
    return { ...answer, frontage };
  }
  lat = Number(lat); lon = Number(lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { available: false, status: 'invalid_location' };
  const base = { method: ROAD_METHOD, source: cfg.source, county: cfg.county, state: cfg.state };
  try {
    let any = null, pub = null, searchedFt = 0;
    for (const ringFt of rings) {
      searchedFt = ringFt;
      const answers = await Promise.all(cfg.layers.map(layer => arcgisQuery(layer.url, {
        where: layer.where, geometry: `${lon},${lat}`, geometryType: 'esriGeometryPoint', inSR: '4326',
        spatialRel: 'esriSpatialRelIntersects', distance: String(ringFt), units: 'esriSRUnit_Foot',
        outFields: layer.outFields, returnGeometry: 'true', outSR: '4326', geometryPrecision: '6',
        resultRecordCount: String(RECORD_LIMIT)
      }, { timeoutMs, retries: 0, label: layer.id, agency: `${cfg.county} County GIS` }).then(features => ({ layer, features }))));
      for (const { layer, features } of answers) {
        for (const feature of features) {
          const ft = nearestDistanceFt([feature], { lat, lon });
          if (!Number.isFinite(ft)) continue;
          const road = layer.describe(feature.attributes || {});
          if (!any || ft < any.ft) any = { ft, road };
          if (road.public && (!pub || ft < pub.ft)) pub = { ft, road };
        }
      }
      if (pub) break;
    }
    const nearestPublic = pub ? { distanceFt: Math.round(pub.ft), road: pub.road } : null;
    if (any) return { available: true, status: 'found', distanceFt: Math.round(any.ft), road: any.road, nearestPublic, searchedFt, ...base };
    return { available: true, status: 'none_within', distanceFt: null, nearestPublic: null, searchedFt, ...base };
  } catch (error) {
    return { available: false, status: 'source_unavailable', error: error?.message || 'Road centerline layer unavailable', source: cfg.source };
  }
}

// ---- Frontage: distance from the parcel boundary (outline) to the nearest road centerline.
//
// lookupRoadFrontage({ state, county, geometry }) (geometry: the parcel's GeoJSON Polygon or
// MultiPolygon, WGS84) answers:
//   { available: true, status: 'found', distanceFt, road, publicFrontage, nearestPublicFt, searchedFt, method }
//   { available: true, status: 'none_within', distanceFt: null, road: null, publicFrontage: false, nearestPublicFt: null, searchedFt, method }
//   { available: false, status: 'not_configured' | 'invalid_geometry' | 'source_unavailable', error? }
// distanceFt is 0 when a centerline touches, crosses or runs inside the outline. publicFrontage is
// true when a public road's centerline is within ROAD_FRONTAGE_FT of the outline (the centerline
// sits in a right-of-way strip next to the lot line, and outlines and centerlines are digitised
// separately). Each ring asks the layers for roads within ringFt of the outline's bounding box
// (the same query shape as the point search, served by the index job's local data store) and is
// accepted only when its nearest road is within ringFt of the outline itself.
export const ROAD_FRONTAGE_FT = 50;
export const ROAD_FRONTAGE_RINGS_FT = [100, 660, 1320];
export const ROAD_FRONTAGE_METHOD = 'Straight line from the parcel boundary to the nearest mapped road centerline (0 when the centerline touches or crosses the parcel). A public road within 50 ft of the boundary counts as frontage. Not a surveyed access.';

const FT_PER_DEG_LAT = 364000;

// Polygon rings ([[lon, lat], ...]) of a GeoJSON Polygon / MultiPolygon (or a Feature of one), or
// null when the outline is not one: wrong type or nesting, a coordinate that is not a WGS84
// longitude/latitude pair, no ring of 3+ points, or more than ROAD_FRONTAGE_MAX_VERTICES
// vertices (the measure is O(vertices x road vertices); parcel outlines are far smaller).
export const ROAD_FRONTAGE_MAX_VERTICES = 5000;
export function outlineRings(geometry) {
  const g = geometry?.type === 'Feature' ? geometry.geometry : geometry;
  if (!g || typeof g !== 'object' || !Array.isArray(g.coordinates)) return null;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : null;
  if (!polys) return null;
  const rings = [];
  let vertices = 0;
  for (const poly of polys) {
    if (!Array.isArray(poly)) return null;
    for (const ring of poly) {
      if (!Array.isArray(ring)) return null;
      vertices += ring.length;
      if (vertices > ROAD_FRONTAGE_MAX_VERTICES) return null;
      const pts = [];
      for (const p of ring) {
        if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number') return null;
        const [x, y] = p;
        if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) return null;
        pts.push([x, y]);
      }
      if (pts.length >= 3) rings.push(pts);
    }
  }
  return rings.length ? rings : null;
}

function pointSegmentFt(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
function segmentsCross(a, b, c, d) {
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
// Even-odd over every ring, so holes and multipart outlines count correctly.
function insideRings(p, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

// Distance in feet from the outline to one road feature (Esri paths), 0 when they touch or cross.
// Local flat projection around the outline (well under 1% error over a mile).
export function boundaryDistanceFt(rings, feature) {
  if (!rings?.length) return Infinity;
  const lat0 = rings[0][0][1];
  const kx = FT_PER_DEG_LAT * Math.cos(lat0 * Math.PI / 180);
  const project = ([x, y]) => [x * kx, y * FT_PER_DEG_LAT];
  const polys = rings.map(r => r.map(project));
  let best = Infinity;
  for (const path of feature?.geometry?.paths || []) {
    const pts = (Array.isArray(path) ? path : []).filter(p => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1])).map(project);
    for (const p of pts) if (insideRings(p, polys)) return 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[i + 1] || pts[i];
      for (const ring of polys) {
        for (let k = 0; k < ring.length; k++) {
          const c = ring[k], d = ring[(k + 1) % ring.length];
          if (segmentsCross(a, b, c, d)) return 0;
          best = Math.min(best, pointSegmentFt(a, c, d), pointSegmentFt(b, c, d), pointSegmentFt(c, a, b), pointSegmentFt(d, a, b));
        }
      }
    }
  }
  return best;
}

export async function lookupRoadFrontage({ state, county, geometry } = {}, { rings = ROAD_FRONTAGE_RINGS_FT, timeoutMs = 6000 } = {}) {
  const cfg = roadConfig(state, county);
  if (!cfg) return { available: false, status: 'not_configured' };
  const base = { method: ROAD_FRONTAGE_METHOD, source: cfg.source };
  try {
    const outline = outlineRings(geometry);
    if (!outline) return { available: false, status: 'invalid_geometry' };
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const ring of outline) for (const [x, y] of ring) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const envelope = [x0, y0, x1, y1].map(v => Number(v.toFixed(6))).join(',');
    let any = null, pub = null, searchedFt = 0;
    for (const ringFt of rings) {
      searchedFt = ringFt;
      const answers = await Promise.all(cfg.layers.map(layer => arcgisQuery(layer.url, {
        where: layer.where, geometry: envelope, geometryType: 'esriGeometryEnvelope', inSR: '4326',
        spatialRel: 'esriSpatialRelIntersects', distance: String(ringFt), units: 'esriSRUnit_Foot',
        outFields: layer.outFields, returnGeometry: 'true', outSR: '4326', geometryPrecision: '6',
        resultRecordCount: String(RECORD_LIMIT)
      }, { timeoutMs, retries: 0, label: layer.id, agency: `${cfg.county} County GIS` }).then(features => ({ layer, features }))));
      for (const { layer, features } of answers) {
        for (const feature of features) {
          const ft = boundaryDistanceFt(outline, feature);
          if (!Number.isFinite(ft)) continue;
          const road = layer.describe(feature.attributes || {});
          if (!any || ft < any.ft) any = { ft, road };
          if (road.public && (!pub || ft < pub.ft)) pub = { ft, road };
        }
      }
      if (any && any.ft <= ringFt) break;
    }
    const nearestPublicFt = pub ? Math.round(pub.ft) : null;
    const publicFrontage = Boolean(pub && pub.ft <= ROAD_FRONTAGE_FT);
    // A road only near the bounding box, farther than the last ring from the outline itself, may
    // not be the nearest one: none within the search.
    if (any && any.ft <= searchedFt) return { available: true, status: 'found', distanceFt: Math.round(any.ft), road: any.road, publicFrontage, nearestPublicFt, searchedFt, ...base };
    return { available: true, status: 'none_within', distanceFt: null, road: null, publicFrontage: false, nearestPublicFt: null, searchedFt, ...base };
  } catch (error) {
    return { available: false, status: 'source_unavailable', error: error?.message || 'Road centerline layer unavailable', source: cfg.source };
  }
}
