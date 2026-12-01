// Public water and sewer screening for POST /api/public-utilities { state, county, lat, lon, geometry }.
//
// Owner decision (2026-11-09, "Swap to hookups"), narrowed by the owner bug of 2026-11-15: only a
// "served" finding swaps the well and/or septic cost line for a connection and scores that factor
// as favorable. A "likely" finding keeps the private well/septic as the primary estimate and the
// connection is shown as an alternative line (public/public-utilities.js). Water and sewer are
// independent.
//
// Answer (always HTTP 200 for a well-formed request):
//   { available, state, county,
//     water: Finding, sewer: Finding,
//     sources: [{ id, name, url, services, ok, error? }],   // every layer asked, in order
//     cityLimits?: { status: 'inside' | 'outside' | 'unknown', city?, source: { name, url } },
//     note, checkedAt }
//   A source may name a `backup` (fields that replace the source's url, name, agency, where,
//   outFields, read, query): asked once only when the source itself fails. Its entry in `sources`
//   then has ok: true plus backup: { name, url, primaryError } (additive), and the answer is not
//   cached (isComplete). First use: Spokane city limits from Census TIGERweb when
//   gismo.spokanecounty.org refuses the Worker (incident 2026-12-01).
//   cityLimits (added 2026-11-15): the county's city-limits layer answer, also used by the cost
//   model to pick the building-permit jurisdiction (public/local-cost-model.js); omitted when the
//   county has no city-limits layer.
//   Finding = { status, provider, basis, source: { name, url }, distanceM?, asOf?, others?, cityLimits? }
//   cityLimits (served/likely only, added 2026-11-15): 'inside' | 'outside' | 'unknown' (the
//   county's city-limits layer did not answer), so the page can say that city service outside
//   city limits usually needs annexation or an extension agreement.
//   status:
//     served       inside an official service-area / district polygon AND inside city/town limits,
//                  or an official main within SERVED_MAX_M of the parcel outline (a city or town
//                  system's main only when the parcel is inside that city's limits, 2026-11-15)
//     likely       a main SERVED_MAX_M..LIKELY_MAX_M from the outline; a district polygon outside
//                  city limits ("inside <district> service area; confirm a main reaches the
//                  parcel"); inside city/town limits where that city publishes no map for that
//                  utility; or a planning-only or stale layer (Gallatin's planning areas, Spokane
//                  County's 2021 sewer mains)
//   Inside a city that publishes its own map, no main within LIKELY_MAX_M stays not_found (a line
//   extension can be costly, so the private well/septic cost is kept).
//     not_found    every layer for that service answered and none matched
//     unavailable  nothing matched and at least one layer for that service failed, or the county
//                  has no sources configured
//   A served/likely answer stays served/likely even when another layer failed (it carries
//   `incomplete: true` then, and the answer is not cached).
//
// Thresholds (checked live on 2026-11-09 against the 60 validation parcels, nearest main measured
// from the parcel outline): every in-town lot with a mapped main in the fronting street had one
// within 3.3-12.8 m (City of Spokane 9.1 sewer / 6.6 water, Cheney 9.5 / 6.2, Spokane County
// sewer 4.7 in Spokane Valley, Coeur d'Alene 6.9 and 11.4 sewer / 12.8 and 4.2 water, Bozeman
// 3.3 and 12.6 sewer / 12.0 and 8.5 water), and no rural parcel had any main within 300 m. A
// main in the street a lot fronts sits about half the right-of-way width from the lot line
// (60 ft ROW ~9 m, 100 ft arterial ~15 m), so 30 m is more than twice the largest observed
// value and still covers wide arterials plus a few metres of GIS offset. 30-100 m is a main at
// the end of the block or across an intersection: a connection is plausible but may need a line
// extension, so "likely". Past 100 m an extension is a project of its own (City of Spokane mains
// were 233 m from the Spokane Valley test lot, across the city line), so it does not count.
//
// Requests: one query per configured layer, all in parallel, through the shared upstream client
// (src/shared/arcgis.js: per-host cap, one retry, log line per attempt, no `cf` caching), named
// outFields only (never contact, owner or address fields), and the answer still passes through
// withoutPersonalFields(). At most 8 layers per county (Spokane), so at most 16 subrequests with
// retries. Main queries ask the server for mains within MAINS_QUERY_M of the outline (more than
// LIKELY_MAX_M, because some servers buffer in Web Mercator, where 100 "metres" is about 67 m on
// the ground at 48 N), then measure the real distance here. Answers where every layer answered
// are cached for a day (Cache API, keyed by the rounded request); others are not.
import { json } from '../shared/http.js';
import { arcgisQuery } from '../shared/arcgis.js';
import { cachedJson } from '../shared/upstream.js';
import { withoutPersonalFields } from '../shared/personal-fields.js';
import { ringsFromGeometry, pointInRings } from '../shared/polygon-coverage.js';
import { SPOKANE_UTILITIES } from '../counties/spokane-utilities.js';
import { STEVENS_UTILITIES } from '../counties/stevens-utilities.js';
import { KOOTENAI_UTILITIES } from '../counties/kootenai-utilities.js';
import { GALLATIN_UTILITIES } from '../counties/gallatin-utilities.js';
import { YELLOWSTONE_UTILITIES } from '../counties/yellowstone-utilities.js';

export const SERVED_MAX_M = 30;
export const LIKELY_MAX_M = 100;
export const MAINS_QUERY_M = 160;
export const SERVICES = Object.freeze(['water', 'sewer']);
// v2 (2026-11-15): Yellowstone city limits from the county City Limits layer, and cityLimits added;
// v1 answers built from the Billings zoning jurisdiction must not be served after the deploy.
export const PUBLIC_UTILITIES_CACHE_PREFIX = 'https://acresx.internal/cache/public-utilities/v2/';
const CACHE_TTL_SECONDS = 86400;
const QUERY_TIMEOUTS = { timeoutMs: 8000, retryTimeoutMs: 6000 };
const MAINS_RECORD_LIMIT = 200;

export const COUNTY_UTILITIES = {
  'WA:SPOKANE': SPOKANE_UTILITIES,
  'WA:STEVENS': STEVENS_UTILITIES,
  'ID:KOOTENAI': KOOTENAI_UTILITIES,
  'MT:GALLATIN': GALLATIN_UTILITIES,
  'MT:YELLOWSTONE': YELLOWSTONE_UTILITIES
};

export const SCREENING_NOTE = 'Public water/sewer screening from official service-area, district and main maps. Public water/sewer likely available where shown — verify availability, capacity and connection fees with the city or district.';

const text = value => (value == null ? '' : String(value).replace(/\s+/g, ' ').trim());
const RANK = { served: 2, likely: 1 };

// ---- Distance from a main (polyline) to the parcel outline, in metres.

function projector(lat0) {
  const k = Math.cos(lat0 * Math.PI / 180);
  return ([x, y]) => [x * 111320 * k, y * 110540];
}

function pointSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function segmentsCross(a, b, c, d) {
  const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
}

// paths: Esri polyline paths ([[lon, lat], ...] lists). target: { rings } (parcel outline) or
// { point: [lon, lat] }. 0 when the main crosses or lies inside the parcel.
export function distanceToParcelM(paths, target) {
  const lat0 = target.point ? target.point[1] : target.rings[0][0][1];
  const P = projector(lat0);
  const lines = (paths || []).map(path => (path || []).filter(p => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1])).map(P)).filter(path => path.length);
  if (!lines.length) return null;
  if (target.point) {
    const q = P(target.point);
    let best = Infinity;
    for (const path of lines) {
      if (path.length === 1) best = Math.min(best, Math.hypot(path[0][0] - q[0], path[0][1] - q[1]));
      for (let i = 1; i < path.length; i++) best = Math.min(best, pointSegment(q, path[i - 1], path[i]));
    }
    return best;
  }
  const rings = target.rings.map(ring => ring.map(P));
  let best = Infinity;
  for (const path of lines) {
    for (const p of path) {
      if (pointInRings(p[0], p[1], rings)) return 0;
      for (const ring of rings) for (let i = 1; i < ring.length; i++) best = Math.min(best, pointSegment(p, ring[i - 1], ring[i]));
    }
    for (let i = 1; i < path.length; i++) {
      for (const ring of rings) {
        for (let j = 1; j < ring.length; j++) {
          if (segmentsCross(path[i - 1], path[i], ring[j - 1], ring[j])) return 0;
        }
        for (const v of ring) best = Math.min(best, pointSegment(v, path[i - 1], path[i]));
      }
    }
  }
  return Number.isFinite(best) ? best : null;
}

// ---- Queries

function pointParams({ lon, lat }) {
  return {
    geometry: JSON.stringify({ x: lon, y: lat, spatialReference: { wkid: 4326 } }), geometryType: 'esriGeometryPoint',
    inSR: '4326', spatialRel: 'esriSpatialRelIntersects', returnGeometry: 'false'
  };
}

function mainsParams(target) {
  const geometry = target.rings
    ? { geometry: JSON.stringify({ rings: target.rings, spatialReference: { wkid: 4326 } }), geometryType: 'esriGeometryPolygon' }
    : { geometry: JSON.stringify({ x: target.point[0], y: target.point[1], spatialReference: { wkid: 4326 } }), geometryType: 'esriGeometryPoint' };
  return {
    ...geometry, inSR: '4326', spatialRel: 'esriSpatialRelIntersects', distance: String(MAINS_QUERY_M), units: 'esriSRUnit_Meter',
    returnGeometry: 'true', outSR: '4326', geometryPrecision: '6', resultRecordCount: String(MAINS_RECORD_LIMIT)
  };
}

const sourceRef = source => ({ name: source.name, url: source.url });

// One finding for a mains layer: the nearest main within LIKELY_MAX_M, or none.
export function mainsFinding(source, features, target) {
  let nearest = null;
  for (const f of features || []) {
    const d = distanceToParcelM(f?.geometry?.paths, target);
    if (d != null && (nearest == null || d < nearest)) nearest = d;
  }
  if (nearest == null || nearest > LIKELY_MAX_M) return [];
  const distanceM = Math.round(nearest);
  let status = nearest <= SERVED_MAX_M ? 'served' : 'likely';
  if (source.maxStatus === 'likely') status = 'likely';
  const where = distanceM === 0 ? 'crosses or touches the parcel' : `${distanceM} m from the parcel${target.rings ? '' : ' point'}`;
  const basis = `${source.mainLabel} ${where}${source.asOf ? ` (map as of ${source.asOf}${source.maxStatus === 'likely' ? '; older map, so not counted as served' : ''})` : ''}`;
  return [{ service: source.services[0], status, provider: source.provider, basis, source: sourceRef(source), distanceM, ...(source.asOf ? { asOf: source.asOf } : {}), ...(isCitySystem(source) ? { citySystem: true } : {}) }];
}

// A city or town utility (City of Spokane, City of Bozeman, ...), as opposed to a district or a
// county utility (Spokane County Utilities). Its mains serve parcels inside that city.
export const isCitySystem = source => source.citySystem ?? /^(city|town) of /i.test(text(source.provider));
const placeKey = name => text(name).toLowerCase().replace(/\s*\(.*?\)\s*/g, ' ').replace(/^(city|town) of /, '').replace(/[^a-z0-9]+/g, ' ').trim();

async function runSource(source, ctx) {
  const opts = { ...QUERY_TIMEOUTS, ...(source.query || {}), agency: source.agency, label: `utilities:${source.id}` };
  if (source.kind === 'mains') {
    const features = await arcgisQuery(source.url, { where: source.where || '1=1', outFields: source.outFields, ...mainsParams(ctx.target) }, opts);
    return mainsFinding(source, withoutPersonalFields(features), ctx.target);
  }
  const features = await arcgisQuery(source.url, { where: source.where || '1=1', outFields: source.outFields, ...pointParams(ctx) }, opts);
  const attrs = withoutPersonalFields(features).map(f => f?.attributes || {});
  return (source.read(attrs, ctx) || []).map(f => ({ source: sourceRef(source), ...f, ...(f.status === 'served' ? { fromArea: true } : {}) }));
}

// The source, then (only when it fails and names one) its backup. { findings, backup? }; a failing
// backup rethrows the source's own error, so the answer reads as before.
async function runWithBackup(source, ctx) {
  try {
    return { findings: await runSource(source, ctx) };
  } catch (error) {
    if (!source.backup || error?.kind === 'cancelled') throw error;
    const b = { ...source, ...source.backup, id: `${source.id}-backup`, backup: null };
    let findings;
    try { findings = await runSource(b, ctx); } catch { throw error; }
    return { findings: findings.map(f => ({ ...f, source: sourceRef(b) })), backup: { name: b.name, url: b.url, primaryError: text(error?.message) || 'request failed' } };
  }
}

// Coordinator refinement (2026-11-10): a service-area or district polygon is "served" only inside
// city limits. Outside them (Whitworth Water District #2, Moab and Pasadena Park irrigation
// districts, Stevens PUD Suncrest, the Montana districts) the polygon says the district covers the
// parcel, not that a main reaches it, so it is "likely". Main distances are not affected. When the
// city-limits layer failed, the parcel is treated as outside (the answer is incomplete anyway).
//
// Owner bug (2026-11-15): a city system's main within SERVED_MAX_M counts as "served" only inside
// that city's limits. Outside them (or when the city-limits layer did not answer) the city usually
// requires annexation or an extension agreement first, so it is "likely". Every served/likely
// finding carries cityLimits: 'inside' | 'outside' | 'unknown'.
// citiesChecked: whether the county's city-limits layer (source.cityLimits) answered; null when the
// county has no such layer.
export function cityLimitsRule(findings, { citiesChecked = true } = {}) {
  const cities = findings.filter(f => f.inCity).map(f => f.inCity);
  const inCity = cities.length > 0;
  const where = inCity ? 'inside' : citiesChecked === false ? 'unknown' : 'outside';
  return findings.filter(f => f.service).map(f => {
    const { fromArea: _a, citySystem, ...rest } = f;
    const out = { ...rest, cityLimits: where };
    if (f.fromArea && !inCity) return { ...out, status: 'likely', basis: `inside ${f.provider} service area; confirm a main reaches the parcel` };
    if (citySystem && f.status === 'served' && !cities.some(c => placeKey(c) === placeKey(f.provider))) {
      const city = text(f.provider).replace(/\s*\(.*?\)\s*$/, '');
      const outside = inCity ? `outside ${city} limits` : where === 'unknown' ? `${city} limits not checked` : `outside ${city} limits`;
      return { ...out, status: 'likely', basis: `${f.basis}; ${outside}, so city service usually needs annexation or an extension agreement` };
    }
    return out;
  });
}

// Best finding per service: served over likely; then the nearest main (a measured main says more
// than an area polygon); then a current map over a dated one (asOf).
export function decideService(service, findings, sources, results) {
  const relevant = sources.map((s, i) => ({ s, r: results[i] })).filter(x => x.s.services.includes(service));
  const failed = relevant.filter(x => x.r.status !== 'fulfilled');
  const hits = findings.filter(f => f.service === service && RANK[f.status]);
  if (hits.length) {
    const dist = f => (f.distanceM == null ? Infinity : f.distanceM);
    hits.sort((a, b) => RANK[b.status] - RANK[a.status] || dist(a) - dist(b) || Number(Boolean(a.asOf)) - Number(Boolean(b.asOf)));
    const [best, ...rest] = hits;
    const { service: _s, ...finding } = best;
    const others = rest.filter(o => o.provider && o.provider !== best.provider).map(o => ({ status: o.status, provider: o.provider, basis: o.basis }));
    return { ...finding, ...(others.length ? { others } : {}), ...(failed.length ? { incomplete: true } : {}) };
  }
  if (!relevant.length) return { status: 'unavailable', provider: null, basis: `No public ${service} source is configured for this county.`, source: null };
  if (failed.length) {
    return {
      status: 'unavailable', provider: null,
      basis: `${failed.map(x => x.s.name).join(', ')} did not answer, so public ${service} could not be checked.`,
      source: sourceRef(failed[0].s)
    };
  }
  return {
    status: 'not_found', provider: null,
    basis: `No public ${service} service area, district or main found near the parcel (checked: ${relevant.map(x => x.s.name).join('; ')}).`,
    source: sourceRef(relevant[0].s)
  };
}

export function countyConfig(state, county) {
  return COUNTY_UTILITIES[`${text(state).toUpperCase()}:${text(county).replace(/\s+County$/i, '').toUpperCase()}`] || null;
}

function targetOf(geometry, lon, lat) {
  const rings = ringsFromGeometry(geometry);
  return rings ? { rings } : { point: [lon, lat] };
}

export async function lookupPublicUtilities({ state, county, lat, lon, geometry }, { config = countyConfig(state, county), now = Date.now() } = {}) {
  const base = { state: text(state).toUpperCase(), county: text(county).replace(/\s+County$/i, '') };
  if (!config) {
    const none = service => ({ status: 'unavailable', provider: null, basis: `Public ${service} screening is not configured for this county yet.`, source: null });
    return { available: false, ...base, water: none('water'), sewer: none('sewer'), sources: [], note: SCREENING_NOTE, checkedAt: new Date(now).toISOString() };
  }
  const ctx = { lat, lon, target: targetOf(geometry, lon, lat), now };
  const results = await Promise.allSettled(config.sources.map(source => runWithBackup(source, ctx)));
  const limits = config.sources.map((s, i) => (s.cityLimits ? results[i].status === 'fulfilled' : null)).filter(x => x != null);
  const raw = results.flatMap(r => (r.status === 'fulfilled' ? r.value.findings : []));
  const findings = cityLimitsRule(raw, { citiesChecked: limits.length ? limits.every(Boolean) : null });
  const cityLimits = cityLimitsSummary(raw, config.sources, results);
  const sources = config.sources.map((s, i) => ({
    id: s.id, name: s.name, url: s.url, services: s.services, ok: results[i].status === 'fulfilled',
    ...(results[i].status === 'fulfilled' ? {} : { error: text(results[i].reason?.message) || 'request failed' }),
    ...(results[i].status === 'fulfilled' && results[i].value.backup ? { backup: results[i].value.backup } : {})
  }));
  return withoutPersonalFields({
    available: true, ...base, county: config.county,
    water: decideService('water', findings, config.sources, results),
    sewer: decideService('sewer', findings, config.sources, results),
    sources, ...(cityLimits ? { cityLimits } : {}), note: SCREENING_NOTE, checkedAt: new Date(now).toISOString()
  });
}

// { status, city?, source } from the county's city-limits layer(s) (source.cityLimits), or null when
// the county has none. A city marker from any layer is "inside"; otherwise "outside" when every
// city-limits layer answered, else "unknown".
export function cityLimitsSummary(rawFindings, sources, results) {
  const layers = sources.map((s, i) => ({ s, ok: results[i].status === 'fulfilled', backup: results[i].status === 'fulfilled' ? results[i].value?.backup || null : null })).filter(x => x.s.cityLimits);
  if (!layers.length) return null;
  const city = rawFindings.find(f => f.inCity)?.inCity || '';
  const status = city ? 'inside' : layers.every(x => x.ok) ? 'outside' : 'unknown';
  const backup = layers[0].backup;
  return { status, ...(city ? { city } : {}), source: backup ? { name: backup.name, url: backup.url } : sourceRef(layers[0].s), ...(backup ? { backup: true } : {}) };
}

export const isComplete = answer => Boolean(answer?.available) && Array.isArray(answer.sources) && answer.sources.every(s => s.ok && !s.backup);

export async function handlePublicUtilities(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'A JSON body is required.' }, 400, 'no-store'); }
  const lat = Number(body?.lat), lon = Number(body?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: 'lat and lon are required.' }, 400, 'no-store');
  const input = { state: body.state, county: body.county, lat, lon, geometry: body.geometry || null };
  const config = countyConfig(input.state, input.county);
  if (!config) return json(await lookupPublicUtilities(input, { config: null }), 200, 'no-store');
  const key = { state: config.state, county: config.county, lat, lon, geometry: input.geometry };
  const answer = await cachedJson(PUBLIC_UTILITIES_CACHE_PREFIX, key, CACHE_TTL_SECONDS, () => lookupPublicUtilities(input, { config }), { isValid: isComplete, ctx });
  return json(answer, 200, isComplete(answer) ? 'public, max-age=3600' : 'no-store');
}
