// Explore (docs/explore-index.md, Phase 1 step 3): the hidden /explore page and its read-only
// search API over the parcel index database acresx-index (binding INDEX_DB).
//
// - Everything here is gated by env.EXPLORE_ENABLED === "true". When it is off, handleExplore()
//   answers the page and its own assets with a plain 404 and returns null for /api/explore/*, so
//   those fall through to the legacy router's "API route not found" 404 like any unknown API.
// - Read-only: every statement is a SELECT. The index is written by the GitHub Actions job
//   (pipeline/push-d1.mjs), never by the Worker. Previews share INDEX_DB with production, which is
//   why previews may turn the flag on (.github/workflows/preview.yml).
// - Values are always bound parameters (?NNN, reused where a value appears twice); only fixed
//   column names and operators from the tables below are written into the SQL text.
// - Degraded-layer rule (section 6): a filter on a layer never matches a row whose layer is unknown
//   (NULL, or a status that means "not measured"). unknownCounts says, per active filter, how many
//   rows matched every other filter and were left out only because that layer was unknown.
// - Nothing county-specific beyond the default county: the county whitelist comes from the data.
// - Vacant land only (owner, 2026-12-03): a search never lists or ranks a parcel with a building
//   (improved = 1). Rows whose building status is NULL are left out too and counted in
//   unknownCounts.improved. Each result carries land_type (see LAND_TYPE_SQL).
import { json } from '../shared/http.js';
import { OSM_COST_MAX_FT } from './power-intelligence.js';

export const DEFAULT_COUNTY = 'kootenai';
export const MAX_LIMIT = 500;
export const DEFAULT_LIMIT = 200;
export const MAX_OFFSET = 100000;
export const MAX_SHAPE_IDS = 200;
// /pins answers every match up to this many rows (Spokane has about 19,800 vacant parcels).
export const MAX_PINS = 40000;
export const PIN_FIELDS = ['id', 'lat', 'lng', 'score', 'land_type'];

const PAGE_PATHS = new Set(['/explore', '/explore/', '/explore.html', '/explore.js', '/explore.css']);
const API_PREFIX = '/api/explore/';
const NOINDEX = 'noindex, nofollow';

// Same pattern as public/deep-link.js PARCEL (what the main app accepts as a parcel id).
const PARCEL_ID = /^[A-Za-z0-9](?:[A-Za-z0-9 .\-]{0,38}[A-Za-z0-9])?$/;
const COUNTY_KEY = /^[a-z][a-z_]{1,39}$/;

const ZONING_STATUSES = ['permitted', 'limited', 'conditional'];
// rural_improved means "has a building per the assessor", which Explore never lists.
const INCLUSION_REASONS = ['rural_acreage', 'rural_vacant_small', 'city_acreage'];
const LAND_TYPES = ['raw', 'improved'];
const SLOPE_COLUMNS = { median: 'slope_median_pct', p90: 'slope_p90_pct', max: 'slope_max_pct', mean: 'slope_mean_pct' };
const SORTS = { score: 'score', acres: 'acres', buildable: 'buildable_acres' };

const RESULT_COLUMNS = [
  'parcel_id', 'lat', 'lng', 'acres', 'buildable_acres', 'score', 'score_rating', 'score_provisional',
  'zoning_code', 'zoning_name', 'flood_share_pct', 'wetlands_category', 'slope_median_pct', 'slope_max_pct',
  'septic_grade', 'well_depth_ft', 'public_water', 'power_provider', 'power_line_distance_ft', 'power_line_source', 'improved',
  'inclusion_reason', 'layers_missing', 'situs_city'
];

// power_line_source (pipeline/columns.mjs indexPowerLine): where the stored power line distance
// comes from, or why there is none. Only the first two carry a distance.
export const POWER_LINE_SOURCES = Object.freeze(['utility_map', 'osm_mapped', 'utility_map_none_within', 'transmission_only', 'unconfirmed_osm', 'no_line_data']);
export const POWER_LINE_MEASURED = Object.freeze(['utility_map', 'osm_mapped']);
// Rows written before the stricter rule stored "<lineType> · <source label>" and a distance for any
// line (a HIFLD transmission line, an OSM line of unknown voltage, an OSM distribution line too far
// to trust). Read as the codes above until the next index run rewrites them. An old OSM
// distribution distance counts only within OSM_COST_MAX_FT (power-intelligence.js), as the report's
// cost model uses it; a farther one was the report's "distance not confirmed" line.
const LEGACY_OSM = /\bOSM\b|OpenStreetMap/i;
export function powerLineSourceCode(value, distanceFt = null) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  if (POWER_LINE_SOURCES.includes(v)) return v;
  if (/^transmission\b/i.test(v)) return 'transmission_only';
  if (/^unknown\b/i.test(v)) return 'unconfirmed_osm';
  if (/^distribution\b/i.test(v)) {
    if (!LEGACY_OSM.test(v)) return 'utility_map';
    const ft = distanceFt === null || distanceFt === undefined ? NaN : Number(distanceFt);
    return Number.isFinite(ft) && ft <= OSM_COST_MAX_FT ? 'osm_mapped' : 'unconfirmed_osm';
  }
  return null;
}
// The power line distance a search may use: NULL for an old row whose line was a transmission line,
// of unknown voltage, or an OSM line farther than OSM_COST_MAX_FT (new rows already store NULL).
export const POWER_FT_SQL = "(CASE WHEN power_line_source LIKE 'transmission%' OR power_line_source LIKE 'unknown%'"
  + " OR (power_line_source LIKE 'distribution%' AND (power_line_source LIKE '%OSM%' OR power_line_source LIKE '%OpenStreetMap%')"
  + ` AND (power_line_distance_ft IS NULL OR power_line_distance_ft > ${Number(OSM_COST_MAX_FT)}))`
  + ' THEN NULL ELSE power_line_distance_ft END)';
const SELECT_COLUMNS = RESULT_COLUMNS.map(c => (c === 'power_line_distance_ft' ? `${POWER_FT_SQL} AS power_line_distance_ft` : c)).join(', ');

// Land type of a vacant parcel (no building), from columns the pipeline fills
// (pipeline/columns.mjs indexPowerLine / indexRoad): the usable power line distance (POWER_FT_SQL),
// road_distance_ft (from the parcel boundary) and road_public (a public road fronts the parcel).
//   improved: usable power line within 300 ft AND road access (a road within 100 ft of the
//             boundary, or public road frontage).
//   raw:      a known value fails: the usable power line is over 300 ft away, or the road lookup
//             answered and no road is within 100 ft and no public road fronts the parcel.
//   unknown:  anything else (power distance NULL: no usable line map, only a transmission line; or
//             no road answer). Never counted as raw or improved.
// Computed in SQL; the thresholds are fixed numbers from this module, never user input.
export const IMPROVED_LAND_POWER_FT = 300;
export const IMPROVED_LAND_ROAD_FT = 100;
const POWER_NEAR = `${POWER_FT_SQL} <= ${Number(IMPROVED_LAND_POWER_FT)}`;
const POWER_FAR = `${POWER_FT_SQL} > ${Number(IMPROVED_LAND_POWER_FT)}`;
const ROAD_OK = `(road_distance_ft <= ${Number(IMPROVED_LAND_ROAD_FT)} OR road_public = 1)`;
const ROAD_FAIL = `(road_public = 0 AND (road_distance_ft IS NULL OR road_distance_ft > ${Number(IMPROVED_LAND_ROAD_FT)}))`;
export const LAND_TYPE_SQL = `(CASE WHEN ${POWER_NEAR} AND ${ROAD_OK} THEN 'improved'`
  + ` WHEN ${POWER_FAR} OR ${ROAD_FAIL} THEN 'raw'`
  + " ELSE 'unknown' END)";

export class ExploreInputError extends Error {}
const bad = message => { throw new ExploreInputError(message); };

// ---- Query-string parsing (every filter optional, validated and bounded)

function one(params, key) {
  const all = params.getAll(key);
  if (all.length > 1) bad(`${key} given more than once`);
  const v = all.length ? String(all[0]).trim() : '';
  return v === '' ? null : v;
}
function number(params, key, min, max) {
  const v = one(params, key);
  if (v === null) return null;
  if (!/^-?\d{1,9}(\.\d{1,6})?$/.test(v)) bad(`${key} must be a number`);
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) bad(`${key} must be between ${min} and ${max}`);
  return n;
}
function choice(params, key, allowed, fallback = null) {
  const v = one(params, key);
  if (v === null) return fallback;
  const lower = v.toLowerCase();
  if (!allowed.includes(lower)) bad(`${key} must be one of ${allowed.join(', ')}`);
  return lower;
}
function list(params, key, allowed) {
  const v = one(params, key);
  if (v === null) return null;
  const items = [...new Set(v.toLowerCase().split(',').map(s => s.trim()).filter(Boolean))];
  if (!items.length || items.some(i => !allowed.includes(i))) bad(`${key} must be a comma list of ${allowed.join(', ')}`);
  return items;
}

export function parseSearchParams(params) {
  const county = one(params, 'county');
  if (county !== null && !COUNTY_KEY.test(county.toLowerCase())) bad('county is not a known county');
  const f = {
    county: county ? county.toLowerCase() : null,
    minAcres: number(params, 'min_acres', 0, 100000),
    maxAcres: number(params, 'max_acres', 0, 100000),
    minBuildableAcres: number(params, 'min_buildable_acres', 0, 100000),
    minScore: number(params, 'min_score', 0, 10),
    maxSlope: number(params, 'max_slope', 0, 1000),
    slopeStat: choice(params, 'slope_stat', Object.keys(SLOPE_COLUMNS), 'max'),
    flood: choice(params, 'flood', ['none', 'any'], 'any'),
    wetlands: choice(params, 'wetlands', ['exclude_present', 'any'], 'any'),
    homeAllowed: list(params, 'home_allowed', ZONING_STATUSES),
    manufacturedHomeAllowed: list(params, 'manufactured_home_allowed', ZONING_STATUSES),
    landType: list(params, 'land_type', LAND_TYPES),
    inclusionReason: list(params, 'inclusion_reason', INCLUSION_REASONS),
    publicWater: choice(params, 'public_water', ['served', 'served_or_likely', 'any'], 'any'),
    publicSewer: choice(params, 'public_sewer', ['served', 'served_or_likely', 'any'], 'any'),
    maxPowerLineFt: number(params, 'max_power_line_ft', 0, 1000000),
    bbox: null,
    sort: choice(params, 'sort', Object.keys(SORTS), 'score'),
    dir: choice(params, 'dir', ['asc', 'desc'], 'desc'),
    limit: DEFAULT_LIMIT,
    offset: 0
  };
  // Explore lists vacant land only: improved=no is accepted (it is what every search does), any
  // other value is refused rather than silently showing something else.
  const improved = one(params, 'improved');
  if (improved !== null && improved.toLowerCase() !== 'no') bad('Explore lists vacant land only; improved must be no or left out');
  // Both land types (the default) is no filter.
  if (f.landType && f.landType.length === LAND_TYPES.length) f.landType = null;
  if (f.minAcres !== null && f.maxAcres !== null && f.minAcres > f.maxAcres) bad('min_acres is larger than max_acres');

  const bbox = one(params, 'bbox');
  if (bbox !== null) {
    const parts = bbox.split(',');
    if (parts.length !== 4 || parts.some(p => !/^-?\d{1,3}(\.\d{1,8})?$/.test(p.trim()))) bad('bbox must be minLat,minLng,maxLat,maxLng');
    const [minLat, minLng, maxLat, maxLng] = parts.map(Number);
    if ([minLat, maxLat].some(v => v < -90 || v > 90) || [minLng, maxLng].some(v => v < -180 || v > 180) || minLat > maxLat || minLng > maxLng) bad('bbox is out of range');
    f.bbox = { minLat, minLng, maxLat, maxLng };
  }

  // limit and offset: digits only; a huge limit is clamped to MAX_LIMIT, anything else is refused.
  const limit = one(params, 'limit');
  if (limit !== null) {
    if (!/^\d{1,12}$/.test(limit)) bad('limit must be a whole number');
    f.limit = Math.min(MAX_LIMIT, Math.max(1, Number(limit)));
  }
  const offset = one(params, 'offset');
  if (offset !== null) {
    if (!/^\d{1,12}$/.test(offset)) bad('offset must be a whole number');
    f.offset = Number(offset);
    if (f.offset > MAX_OFFSET) bad(`offset must be at most ${MAX_OFFSET}`);
  }
  return f;
}

// ---- SQL

// Numbered parameters (?1, ?2, ...): each value is bound once even when the unknown-count
// aggregate repeats the condition that uses it, which keeps far under D1's 100-parameter limit.
function paramList() {
  const values = [];
  return { values, p: v => { values.push(v); return `?${values.length}`; } };
}

// filters -> { values, p, where, allPass, layers }: the one place filter conditions are written.
// /search and /pins both build on it, so the same filters always select the same rows.
// Base conditions (county, active, acres, bbox, inclusion reason) never involve an unknown layer.
// Each layer filter has `pass` (matches) and `unknown` (layer not measured) SQL.
const and = parts => (parts.length ? parts.map(s => `(${s})`).join(' AND ') : '1');
function buildFilter(f, county) {
  const { values, p } = paramList();
  const base = ['county_key = ' + p(county), "index_status = 'active'"];
  if (f.minAcres !== null) base.push(`acres >= ${p(f.minAcres)}`);
  if (f.maxAcres !== null) base.push(`acres <= ${p(f.maxAcres)}`);
  if (f.inclusionReason) base.push(`inclusion_reason IN (${f.inclusionReason.map(p).join(', ')})`);
  if (f.bbox) {
    // The outline's bbox overlaps the view, so a large parcel crossing the edge is found; a row
    // without a bbox falls back to its pin.
    base.push(`COALESCE(bbox_max_lat, lat) >= ${p(f.bbox.minLat)}`, `COALESCE(bbox_min_lat, lat) <= ${p(f.bbox.maxLat)}`,
      `COALESCE(bbox_max_lng, lng) >= ${p(f.bbox.minLng)}`, `COALESCE(bbox_min_lng, lng) <= ${p(f.bbox.maxLng)}`);
  }

  const layers = [];
  const add = (key, pass, unknown) => layers.push({ key, pass, unknown });
  // Always on: vacant land only. A NULL building status is unknown, never listed.
  add('improved', 'improved = 0', 'improved IS NULL');
  if (f.minBuildableAcres !== null) add('buildable', `buildable_acres >= ${p(f.minBuildableAcres)}`, 'buildable_acres IS NULL');
  if (f.minScore !== null) add('score', `score >= ${p(f.minScore)}`, 'score IS NULL');
  if (f.maxSlope !== null) { const c = SLOPE_COLUMNS[f.slopeStat]; add('slope', `${c} <= ${p(f.maxSlope)}`, `${c} IS NULL`); }
  if (f.flood === 'none') add('flood', 'flood_share_pct IS NOT NULL AND flood_share_pct = 0', 'flood_share_pct IS NULL');
  if (f.wetlands === 'exclude_present') add('wetlands', "wetlands_category IN ('none', 'nearby')", "(wetlands_category IS NULL OR wetlands_category NOT IN ('present', 'none', 'nearby'))");
  if (f.homeAllowed) add('home_allowed', `home_allowed_status IN (${f.homeAllowed.map(p).join(', ')})`, "(home_allowed_status IS NULL OR home_allowed_status = 'not_mapped')");
  if (f.manufacturedHomeAllowed) add('manufactured_home_allowed', `manufactured_home_status IN (${f.manufacturedHomeAllowed.map(p).join(', ')})`, "(manufactured_home_status IS NULL OR manufactured_home_status = 'not_mapped')");
  if (f.landType) add('land_type', `${LAND_TYPE_SQL} = ${p(f.landType[0])}`, `${LAND_TYPE_SQL} = 'unknown'`);
  for (const [key, col, v] of [['public_water', 'public_water', f.publicWater], ['public_sewer', 'public_sewer', f.publicSewer]]) {
    if (v === 'any') continue;
    add(key, v === 'served' ? `${col} = 'served'` : `${col} IN ('served', 'likely')`, `(${col} IS NULL OR ${col} NOT IN ('served', 'likely', 'none'))`);
  }
  if (f.maxPowerLineFt !== null) add('power_line', `${POWER_FT_SQL} <= ${p(f.maxPowerLineFt)}`, `${POWER_FT_SQL} IS NULL`);

  return { values, p, where: and(base), allPass: and(layers.map(l => l.pass)), layers };
}

// filters -> { countSql, countParams, listSql, params (for listSql), unknownKeys }.
export function buildSearchQuery(f, county) {
  const { values, p, where, allPass, layers } = buildFilter(f, county);
  const unknownCols = layers.map((l, i) => `SUM(CASE WHEN ${and([l.unknown, ...layers.filter((_, j) => j !== i).map(o => o.pass)])} THEN 1 ELSE 0 END) AS u${i}`);
  const countSql = `SELECT SUM(CASE WHEN ${allPass} THEN 1 ELSE 0 END) AS total${unknownCols.map(c => `, ${c}`).join('')} FROM parcels WHERE ${where}`;

  const sortCol = SORTS[f.sort];
  const dir = f.dir === 'asc' ? 'ASC' : 'DESC';
  // NULLs sort last both ways (SQLite puts them first in ASC, last in DESC); written without an
  // `IS NULL` term so the (county_key, <sort column>) index can serve the default order.
  // Ties on the score (many parcels share a top score) go to the larger buildable area, then the
  // larger parcel, and only then to the parcel id, so the top of the list is not just the lowest ids.
  const tieBreak = f.sort === 'score' ? 'buildable_acres DESC, acres DESC, ' : '';
  const listSql = `SELECT state, ${SELECT_COLUMNS}, ${LAND_TYPE_SQL} AS land_type FROM parcels WHERE ${where} AND ${allPass} ORDER BY ${sortCol} ${dir}${dir === 'ASC' ? ' NULLS LAST' : ''}, ${tieBreak}parcel_id ASC LIMIT ${p(f.limit)} OFFSET ${p(f.offset)}`;
  // limit and offset are the last two values and only the list query uses them.
  return { countSql, listSql, countParams: values.slice(0, -2), params: values, unknownKeys: layers.map(l => l.key) };
}

// filters -> { sql, params } for /pins: every matching row in a compact form, one statement.
// COUNT(*) OVER () is the full match count (the window is computed before LIMIT), so the cap can
// be reported without a second query. Highest scores first, so a capped answer keeps the best.
// sort, dir, limit and offset are validated by parseSearchParams but do not apply to pins.
export function buildPinsQuery(f, county, cap = MAX_PINS) {
  const { values, p, where, allPass } = buildFilter(f, county);
  const sql = `SELECT parcel_id, ROUND(lat, 5) AS lat, ROUND(lng, 5) AS lng, score, ${LAND_TYPE_SQL} AS land_type, COUNT(*) OVER () AS total`
    + ` FROM parcels WHERE ${where} AND ${allPass} ORDER BY score DESC, parcel_id ASC LIMIT ${p(Math.max(1, Math.floor(cap)))}`;
  return { sql, params: values };
}

// ---- Responses

function apiJson(body, status = 200) {
  const response = json(body, status, 'no-store');
  response.headers.set('X-Robots-Tag', NOINDEX);
  return response;
}
const unavailable = () => apiJson({ error: 'The parcel index is unavailable right now. Try again later.' }, 503);
const all = async (db, sql, params = []) => (await db.prepare(sql).bind(...params).all())?.results || [];
const titleCase = key => key.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

// County keys the index holds: index_meta "county:<key>" rows (written after each run), else the
// distinct county_key of parcels.
async function knownCounties(db) {
  const meta = await all(db, "SELECT key FROM index_meta WHERE key LIKE 'county:%'");
  const keys = meta.map(r => String(r.key).slice(7)).filter(k => COUNTY_KEY.test(k));
  if (keys.length) return keys;
  return (await all(db, 'SELECT DISTINCT county_key FROM parcels')).map(r => String(r.county_key)).filter(k => COUNTY_KEY.test(k));
}

const toNumber = v => (v === null || v === undefined ? null : Number(v));
function resultRow(r, state, countyName) {
  const row = {};
  for (const c of RESULT_COLUMNS) row[c] = r[c] ?? null;
  row.score_provisional = row.score_provisional === null ? null : Boolean(Number(row.score_provisional));
  row.improved = row.improved === null ? null : Boolean(Number(row.improved));
  row.land_type = ['raw', 'improved'].includes(r.land_type) ? r.land_type : 'unknown';
  row.power_line_source = powerLineSourceCode(r.power_line_source, r.power_line_distance_ft);
  if (row.power_line_distance_ft !== null && !POWER_LINE_MEASURED.includes(row.power_line_source) && row.power_line_source !== null) row.power_line_distance_ft = null;
  row.state = state ?? null;
  row.county = countyName;
  return row;
}

// The county a search runs on: the one asked for if the index holds it, else the default.
// Returns { county } or { error: Response }.
async function resolveCounty(db, f) {
  const counties = await knownCounties(db);
  const county = f.county || (counties.includes(DEFAULT_COUNTY) ? DEFAULT_COUNTY : counties[0]);
  if (!county || !counties.includes(county)) return { error: apiJson({ error: 'county is not a known county', counties }, 400) };
  return { county };
}
function parseOr400(url) {
  try { return { f: parseSearchParams(url.searchParams) }; }
  catch (error) { if (error instanceof ExploreInputError) return { error: apiJson({ error: error.message }, 400) }; throw error; }
}

export async function handleExploreSearch(url, env) {
  const db = env.INDEX_DB;
  if (!db || typeof db.prepare !== 'function') return unavailable();
  const parsed = parseOr400(url);
  if (parsed.error) return parsed.error;
  const { f } = parsed;
  try {
    const resolved = await resolveCounty(db, f);
    if (resolved.error) return resolved.error;
    const { county } = resolved;
    const q = buildSearchQuery(f, county);
    const [countRows, rows] = await Promise.all([all(db, q.countSql, q.countParams), all(db, q.listSql, q.params)]);
    const c = countRows[0] || {};
    const unknownCounts = {};
    q.unknownKeys.forEach((key, i) => { unknownCounts[key] = Number(c[`u${i}`] || 0); });
    const state = rows[0]?.state ?? (await all(db, 'SELECT state FROM parcels WHERE county_key = ?1 LIMIT 1', [county]))[0]?.state ?? null;
    const countyName = titleCase(county);
    return apiJson({
      county, countyName, state,
      total: Number(c.total || 0),
      unknownCounts,
      results: rows.map(r => resultRow({ ...r, lat: toNumber(r.lat), lng: toNumber(r.lng) }, state, countyName)),
      limit: f.limit, offset: f.offset
    });
  } catch (error) {
    console.warn('Explore search failed', error?.message);
    return unavailable();
  }
}

// Every matching parcel for the map, compact: the same filters, validation and degraded-layer
// rules as /search (buildFilter), one query after the county check. Coordinates are rounded to 5
// decimals (about 1 m). capped is true when more rows matched than MAX_PINS; total is always the
// full match count.
export async function handleExplorePins(url, env) {
  const db = env.INDEX_DB;
  if (!db || typeof db.prepare !== 'function') return unavailable();
  const parsed = parseOr400(url);
  if (parsed.error) return parsed.error;
  const { f } = parsed;
  try {
    const resolved = await resolveCounty(db, f);
    if (resolved.error) return resolved.error;
    const { county } = resolved;
    const q = buildPinsQuery(f, county, MAX_PINS);
    const rows = await all(db, q.sql, q.params);
    const total = rows.length ? Number(rows[0].total || 0) : 0;
    const land = v => (v === 'raw' || v === 'improved' ? v : 'unknown');
    const num = v => (v === null || v === undefined ? null : Number(v));
    return apiJson({
      county, total, capped: total > rows.length, cap: MAX_PINS,
      fields: PIN_FIELDS,
      rows: rows.map(r => [String(r.parcel_id), num(r.lat), num(r.lng), num(r.score), land(r.land_type)])
    });
  } catch (error) {
    console.warn('Explore pins failed', error?.message);
    return unavailable();
  }
}

// One parcel for the map's summary card, in the same row shape as /search results. Only vacant,
// active parcels are answered (the same rule as every search), anything else is a 404.
export async function handleExploreParcel(url, env) {
  const db = env.INDEX_DB;
  if (!db || typeof db.prepare !== 'function') return unavailable();
  const params = url.searchParams;
  if (params.getAll('county').length > 1 || params.getAll('id').length > 1) return apiJson({ error: 'county and id may be given once' }, 400);
  const county = String(params.get('county') || DEFAULT_COUNTY).trim().toLowerCase();
  if (!COUNTY_KEY.test(county)) return apiJson({ error: 'county is not a known county' }, 400);
  const id = String(params.get('id') || '').trim();
  if (!id) return apiJson({ error: 'id is required' }, 400);
  if (!PARCEL_ID.test(id)) return apiJson({ error: 'id must be a parcel id' }, 400);
  try {
    const rows = await all(db, `SELECT state, ${SELECT_COLUMNS}, ${LAND_TYPE_SQL} AS land_type FROM parcels`
      + " WHERE county_key = ?1 AND parcel_id = ?2 AND index_status = 'active' AND improved = 0 LIMIT 1", [county, id]);
    const r = rows[0];
    if (!r) return apiJson({ error: 'parcel not found in the vacant land index' }, 404);
    const countyName = titleCase(county);
    return apiJson({ county, countyName, state: r.state ?? null, result: resultRow({ ...r, lat: toNumber(r.lat), lng: toNumber(r.lng) }, r.state, countyName) });
  } catch (error) {
    console.warn('Explore parcel failed', error?.message);
    return unavailable();
  }
}

export async function handleExploreShapes(url, env) {
  const db = env.INDEX_DB;
  if (!db || typeof db.prepare !== 'function') return unavailable();
  const params = url.searchParams;
  if (params.getAll('county').length > 1 || params.getAll('ids').length > 1) return apiJson({ error: 'county and ids may be given once' }, 400);
  const county = String(params.get('county') || DEFAULT_COUNTY).trim().toLowerCase();
  if (!COUNTY_KEY.test(county)) return apiJson({ error: 'county is not a known county' }, 400);
  const ids = [...new Set(String(params.get('ids') || '').split(',').map(s => s.trim()).filter(Boolean))];
  if (!ids.length) return apiJson({ error: 'ids is required' }, 400);
  if (ids.length > MAX_SHAPE_IDS) return apiJson({ error: `at most ${MAX_SHAPE_IDS} ids per request` }, 400);
  if (ids.some(id => !PARCEL_ID.test(id))) return apiJson({ error: 'ids must be parcel ids' }, 400);
  try {
    // One bound JSON array instead of 200 placeholders (D1 allows 100 parameters per statement).
    const rows = await all(db, 'SELECT parcel_id, geojson FROM parcel_shapes WHERE county_key = ?1 AND parcel_id IN (SELECT value FROM json_each(?2))', [county, JSON.stringify(ids)]);
    const features = [];
    for (const r of rows) {
      let geometry;
      try { geometry = JSON.parse(r.geojson); } catch { continue; }
      if (geometry?.type === 'Feature') geometry = geometry.geometry;
      if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) continue;
      features.push({ type: 'Feature', properties: { parcel_id: r.parcel_id }, geometry });
    }
    return apiJson({ type: 'FeatureCollection', county, features });
  } catch (error) {
    console.warn('Explore shapes failed', error?.message);
    return unavailable();
  }
}

export async function handleExploreMeta(env) {
  const db = env.INDEX_DB;
  if (!db || typeof db.prepare !== 'function') return unavailable();
  try {
    const [counts, runs, meta] = await Promise.all([
      all(db, "SELECT county_key, state, COUNT(*) AS parcels FROM parcels WHERE index_status = 'active' GROUP BY county_key, state"),
      all(db, "SELECT county_key, MAX(COALESCE(finished_at, started_at)) AS last_run_at FROM index_runs WHERE status IN ('succeeded', 'partial', 'stopped') GROUP BY county_key"),
      all(db, "SELECT key, value, updated_at FROM index_meta WHERE key LIKE 'county:%'")
    ]);
    const byKey = new Map();
    const entry = key => { if (!byKey.has(key)) byKey.set(key, { key, name: titleCase(key), state: null, parcels: 0, lastRunAt: null, lastRunStatus: null }); return byKey.get(key); };
    for (const r of counts) { const e = entry(String(r.county_key)); e.state = r.state ?? e.state; e.parcels += Number(r.parcels || 0); }
    for (const r of runs) entry(String(r.county_key)).lastRunAt = r.last_run_at ?? null;
    for (const r of meta) {
      const key = String(r.key).slice(7);
      if (!COUNTY_KEY.test(key)) continue;
      const e = entry(key);
      let value = null;
      try { value = JSON.parse(r.value); } catch { /* keep null */ }
      if (value?.finishedAt && (!e.lastRunAt || value.finishedAt > e.lastRunAt)) e.lastRunAt = value.finishedAt;
      if (value?.status) e.lastRunStatus = String(value.status);
    }
    const counties = [...byKey.values()].filter(e => e.parcels > 0).sort((a, b) => a.name.localeCompare(b.name));
    return apiJson({ counties, defaultCounty: counties.some(c => c.key === DEFAULT_COUNTY) ? DEFAULT_COUNTY : counties[0]?.key ?? null });
  } catch (error) {
    console.warn('Explore meta failed', error?.message);
    return unavailable();
  }
}

// The page and its own files, from the static assets, never through maybeInjectUiPolish().
async function servePage(url, env) {
  const path = url.pathname === '/explore.js' || url.pathname === '/explore.css' ? url.pathname : '/explore';
  // Assets' html_handling serves explore.html at /explore (and redirects /explore.html there).
  const asset = await env.ASSETS.fetch(new Request(new URL(path, url.origin)));
  const headers = new Headers(asset.headers);
  headers.set('X-Robots-Tag', NOINDEX);
  headers.set('Cache-Control', 'no-store');
  return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
}

const notFound = () => new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

// Router hook for src/index.js: a Response for explore paths, null for everything else (and for
// /api/explore/* while the flag is off, so the legacy router answers its usual 404).
export async function handleExplore(request, env, url) {
  const isPage = PAGE_PATHS.has(url.pathname);
  const isApi = url.pathname.startsWith(API_PREFIX);
  if (!isPage && !isApi) return null;
  const enabled = env?.EXPLORE_ENABLED === 'true';
  if (!enabled) return isPage ? notFound() : null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return isPage ? notFound() : null;
  if (isPage) return servePage(url, env);
  if (url.pathname === '/api/explore/search') return handleExploreSearch(url, env);
  if (url.pathname === '/api/explore/pins') return handleExplorePins(url, env);
  if (url.pathname === '/api/explore/parcel') return handleExploreParcel(url, env);
  if (url.pathname === '/api/explore/shapes') return handleExploreShapes(url, env);
  if (url.pathname === '/api/explore/meta') return handleExploreMeta(env);
  return null;
}
