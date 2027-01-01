// Spokane County (WA) sources and codes for the parcel index (docs/explore-index.md sections 1-2;
// handoff/findings.md "2026-11-23: Parcel index sources"). County field names stay in this file.
//
//   attributes  ISDSDE/LandCapacityAnalysis/MapServer/0 (the fast assessor layer, ~0.3 s per
//               query): PID_NUM, prop_use_code (WA DOR land use code), exmp_code, acreage, values.
//               The named fields of src/counties/spokane-assessor.js SPOKANE_ASSESSOR_FIELDS plus
//               vacant_land_flag (the index's improved fallback, below); the layer has no owner,
//               taxpayer or mailing field at all.
//   outlines    Assessor/Parcels/MapServer/0, the layer the live parcel search reads
//               (src/counties/spokane-parcels.js), with its named fields and outSR 4326, by PID.
//   city limits SCOUT/PermittingLookup/MapServer/0 "Jurisdictions" (src/counties/spokane-cities.js):
//               NAME 'Spokane County' is unincorporated; Fairchild Air Force Base (MUNITYP
//               'Other') counts as outside city limits.
//   public land PAD-US 4.1 Fee polygons (src/services/padus-easements.js's service), Category='Fee'.
import { SPOKANE_PARCEL_LAYER, SPOKANE_PARCEL_FIELDS, mapSpokaneParcel } from '../../src/counties/spokane-parcels.js';
import { SPOKANE_ASSESSOR, SPOKANE_ASSESSOR_FIELDS, SPOKANE_PERSONAL_EXEMPTION_CODES, mapSpokaneAssessorRecord } from '../../src/counties/spokane-assessor.js';
import { SPOKANE_JURISDICTIONS, decideJurisdiction } from '../../src/counties/spokane-cities.js';
import { PADUS_EASEMENTS } from '../../src/services/padus-easements.js';
import { esriPolygonToGeoJSON } from '../../src/counties/kootenai-parcels.js';
import { queryJson, pageAll, countRows, sqlString } from '../arcgis.mjs';
import { preparePolygons, sharesByKey, coverOf } from '../overlay.mjs';
import { PUBLIC_OWNER_TYPES, PUBLIC_LAND_MIN_SHARE } from '../config.mjs';
import { SPOKANE_WATER_DISTRICTS, SPOKANE_CITY_WATER_MAINS, SPOKANE_CITY_SEWER_MAINS, SPOKANE_COUNTY_SEWER_MAINS } from '../../src/counties/spokane-utilities.js';
import { SPOKANE_OVERLAY_LAYERS } from '../../src/counties/spokane-overlays.js';
import { DETAIL, PRECISION_6, WEEKLY } from '../store/sources.mjs';

export const COUNTY_KEY = 'spokane';
export const STATE = 'WA';
export const WHERE = Object.freeze({ state: 'WA', county: 'Spokane' }); // the page's selects
// The county's extent with a margin, for the PAD-US query when the city-limits layer (whose
// polygons give the exact extent) did not answer. [xmin, ymin, xmax, ymax], WGS84.
export const COUNTY_BBOX = Object.freeze([-117.9, 47.2, -117.0, 48.1]);
export const LABELS = Object.freeze({
  parcel: 'Spokane County GIS (Assessor/Parcels layer)',
  assessment: 'Spokane County Assessor (LandCapacityAnalysis layer)',
  cityLimits: 'Spokane County GIS Jurisdictions (SCOUT/PermittingLookup/0)'
});
export const SOURCES = Object.freeze({
  attributes: SPOKANE_ASSESSOR, outlines: SPOKANE_PARCEL_LAYER, cityLimits: SPOKANE_JURISDICTIONS, publicLand: PADUS_EASEMENTS
});
// No owner_*, taxpayer_* or mailing field is ever requested (assert in test/index-pipeline.test.js).
// vacant_land_flag is read by the index only (attributeRow), not by /api/property-assessment.
export const ATTRIBUTE_FIELDS = `${SPOKANE_ASSESSOR_FIELDS},vacant_land_flag`;
export const OUTLINE_FIELDS = SPOKANE_PARCEL_FIELDS;
export { PADUS_FEE_FIELDS } from '../public-land.mjs';
const OUTLINE_BATCH = 100;

// ---- Local data store (pipeline/store/, docs/explore-index.md "Local data store"): the county's
// and cities' layers the Worker handlers query per parcel, downloaded whole (extent 'all').
// The state and federal layers come from pipeline/store/sources.mjs.
const GIS = 'https://gismo.spokanecounty.org/arcgis/rest/services';
// layer: the index layer (pipeline/columns.mjs layerStatuses) a parcel's answer from this source
// feeds, recorded as not ok when the source's download failed and a parcel's query to it was
// answered as unavailable (pipeline/score-parcel.mjs markStoreUnavailable). null: nothing to mark
// (parcel search falls back to the bulk outline from the same layer).
const county = (id, url, variants = [{}], extra = {}) => ({ id, url, variants, extent: 'all', ttlDays: WEEKLY, ...extra });
const feeds = (layer, sources) => sources.map(s => ({ ...s, layer }));
export const BULK_SOURCES = Object.freeze([
  // /api/parcel-search and the outline batches: by PID_NUM, full geometry, outSR 4326.
  county('spokane-parcels', SPOKANE_PARCEL_LAYER, [{}], { keyFields: ['PID_NUM'], fields: SPOKANE_PARCEL_FIELDS.split(','), layer: null }),
  // /api/zoning-permits: jurisdiction, zoning, comprehensive plan, UGA, permits, overlays.
  ...feeds('zoning', [
  county('spokane-jurisdictions', SPOKANE_JURISDICTIONS, [DETAIL]),
  county('spokane-zoning', `${GIS}/SCOUT/ZoningLookup/MapServer/3`, [DETAIL]),
  county('spokane-uga', `${GIS}/SCOUT/ZoningLookup/MapServer/2`),
  county('spokane-comp-plan', `${GIS}/SCOUT/ZoningLookup/MapServer/4`),
  county('spokane-permits', `${GIS}/BPPublic/BPPublic/MapServer/5`),
  ...SPOKANE_OVERLAY_LAYERS.map(l => county(`spokane-overlay-${l.label}`, l.url, [DETAIL]))]),
  // /api/public-utilities
  ...feeds('public_utilities', [
  county('spokane-water-districts', SPOKANE_WATER_DISTRICTS),
  county('spokane-city-water-mains', SPOKANE_CITY_WATER_MAINS, [PRECISION_6]),
  county('spokane-city-sewer-mains', SPOKANE_CITY_SEWER_MAINS, [PRECISION_6]),
  county('spokane-county-sewer-mains', SPOKANE_COUNTY_SEWER_MAINS, [PRECISION_6]),
  county('cheney-water-mains', 'https://services.arcgis.com/yP5WvH3YqutU0LDh/arcgis/rest/services/Cheney_WA_All_Utilities_2026/FeatureServer/52', [PRECISION_6]),
  county('cheney-sewer-mains', 'https://services.arcgis.com/yP5WvH3YqutU0LDh/arcgis/rest/services/Cheney_WA_All_Utilities_2026/FeatureServer/36', [PRECISION_6])]),
  // /api/cost-context (road access, 330 ft around the homesite point)
  ...feeds('road', [
  county('spokane-road-centerlines', `${GIS}/OpenData/Transportation/MapServer/0`, [PRECISION_6]),
  county('spokane-road-segments', `${GIS}/OpenData/Transportation/MapServer/1`, [PRECISION_6])]),
  // City zoning (parcels inside a city; src/counties/spokane-cities.js CITIES)
  ...feeds('zoning', [
  county('spokane-city-zoning', 'https://services.arcgis.com/3PDwyTturHqnGCu0/arcgis/rest/services/Zoning/FeatureServer/5', [DETAIL]),
  county('spokane-valley-zoning', 'https://arcgis.spokanevalley.org/arcgis/rest/services/ViewerV3/LandUse/MapServer/1', [DETAIL]),
  county('cheney-zoning', 'https://services.arcgis.com/yP5WvH3YqutU0LDh/arcgis/rest/services/Cheney__WA___Zoning_Map___2025_WFL1/FeatureServer/4', [DETAIL]),
  county('cheney-pud-overlay', 'https://services.arcgis.com/yP5WvH3YqutU0LDh/arcgis/rest/services/Cheney__WA___Zoning_Map___2025_WFL1/FeatureServer/3', [DETAIL]),
  county('airway-heights-zoning', 'https://services6.arcgis.com/yrsL3gWPR8ZySnTr/arcgis/rest/services/Current_Zoning_Districts/FeatureServer/0', [DETAIL]),
  county('liberty-lake-zoning', 'https://services.arcgis.com/sAiTgWHcD4FbRdCu/arcgis/rest/services/Liberty_Lake_Zoning/FeatureServer/0', [DETAIL])])
]);

// ---- Exclusion codes (docs/explore-index.md section 1). WA DOR land use codes, WAC 458-53-030(5).
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));
export const EXCLUDED_USE_CODES = Object.freeze({
  condo: Object.freeze(['14', '50']),
  // "16, 21-39, 51-59, 61-66 (list to finish against the WAC), plus 43 aircraft, 44 marine, 46 parking"
  commercial_industrial: Object.freeze(['16', ...range(21, 39), ...range(51, 59), ...range(61, 66), '43', '44', '46']),
  right_of_way: Object.freeze(['41', '42', '45', '47', '48', '49']),
  // 67 governmental services (a WAC code, used on its own).
  public_land: Object.freeze(['67']),
  // Institutional and public-use land (2027-01-01, data-checker spot check of Explore: Cheney
  // school fields, buildings and parking, and the EWU campus were listed as vacant land). WAC:
  // 68 educational services, 69 miscellaneous services (WAC's home of religious, welfare and
  // charitable uses), 71 cultural activities and nature exhibitions, 72 public assembly, 76 parks.
  // 77 is not a WAC code: Spokane uses it for "Churches" (test/fixtures/spokane-assessor.json,
  // 35204.2729).
  institutional: Object.freeze(['68', '69', '71', '72', '76', '77'])
});
// The county's words for the use code (prop_use_desc), a backstop in case Spokane files a school,
// church, cemetery or storage/parking yard under a code whose number differs from the WAC's.
// Only words no home-site class uses (Spokane descriptions seen: Single Unit, Other Residential,
// Vacant Land, 91 Undeveloped Land, Cur - Use - Ag, Designated Forest Lnd, Mining, Churches).
export const EXCLUDED_USE_WORDS = Object.freeze([
  Object.freeze({ reason: 'institutional', pattern: /\b(schools?|educat\w*|colleges?|universit\w*|church\w*|relig\w*|cemeter\w*)\b/i }),
  Object.freeze({ reason: 'commercial_industrial', pattern: /\b(storage|parking|warehous\w*|material yards?|equipment yards?)\b/i })
]);
// Common areas, roads, ponds and tracts: assessor market land value (land_value) at or under this
// with no building (improved 0). 1,446 of 19,787 Explore parcels (7.3%) had land <= $100 and no
// improvements on 2027-01-01; 8 of 8 checked on imagery were roads, open space, slivers or tracts.
export const NOMINAL_LAND_VALUE_MAX = 100;
// Spokane exmp_code hints (meanings unconfirmed, Q2): public land only together with PAD-US Fee
// land touching the parcel.
export const PUBLIC_EXEMPTION_HINTS = Object.freeze(['GOVT', 'WATD', 'CEM']);
// The inclusion rules of this file, recorded in index_runs.rules_json (pipeline/rules.mjs). Bump
// version when the exclusions change. Not part of the stored inputs' version: every run applies
// the rule to every assessor row again, and a complete full run marks the parcels that no longer
// qualify removed (build-index.mjs), so a change here rescores nothing.
export const INCLUSION_RULES = Object.freeze({
  version: 2,
  nominal_land_value_max: NOMINAL_LAND_VALUE_MAX,
  institutional_codes: EXCLUDED_USE_CODES.institutional,
  use_words: EXCLUDED_USE_WORDS.map(w => `${w.reason}:${w.pattern.source}`),
  tax_exempt: 'taxable_amt 0, assessed_amt > 0, a non-personal exmp_code'
});

const str = v => String(v ?? '').trim();
const useCode = v => { const s = str(v); return /^\d$/.test(s) ? `0${s}` : s; };
const isNum = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

// The reason a row is out before any outline is fetched, or null. In order:
//   1. the use code (EXCLUDED_USE_CODES);
//   2. the use description (EXCLUDED_USE_WORDS);
//   3. tax_exempt: fully exempt (taxable 0 of an assessed value > 0) under an exemption code that
//      says nothing about the owner (not SA/SB/SC; e.g. DOR, GOVT, CEM, WATD): public or
//      nonprofit land (schools, churches, cemeteries, districts);
//   4. nominal_land_value: market land value <= NOMINAL_LAND_VALUE_MAX and no building.
// Rows without values (all zero or missing) are left to the other rules.
export function codeExclusion(row) {
  const code = useCode(row.propUseCode);
  for (const [reason, codes] of Object.entries(EXCLUDED_USE_CODES)) if (codes.includes(code)) return reason;
  const words = str(row.assessment?.propertyClassDescription ?? row.propUseDesc);
  if (words) for (const { reason, pattern } of EXCLUDED_USE_WORDS) if (pattern.test(words)) return reason;
  const a = row.assessment || {};
  const exmp = str(row.exmpCode).toUpperCase();
  if (exmp && !SPOKANE_PERSONAL_EXEMPTION_CODES.includes(exmp) && isNum(a.taxableValue) && Number(a.taxableValue) === 0 && isNum(a.totalValue) && Number(a.totalValue) > 0) return 'tax_exempt';
  if (row.improved === 0 && isNum(a.marketLandValue) && Number(a.marketLandValue) <= NOMINAL_LAND_VALUE_MAX) return 'nominal_land_value';
  return null;
}
export const publicHint = row => PUBLIC_EXEMPTION_HINTS.includes(str(row.exmpCode).toUpperCase());

// Layer attributes -> the row the rule and the index read. improved, first signal that answers:
//   1. improvement_value: assessor improvement value > 0 (the report's "Assessor lists
//      improvements" test, public/coverage-trust.js existingStructure, on the
//      /api/property-assessment record mapSpokaneAssessorRecord builds). Null when the values
//      cannot be split: land in a current-use or forest program (prop_use_code 83, 88, 94, 95, or
//      assessed below market land) or no values.
//   2. vacant_land_flag: the assessor's own flag on the same row, 'Y' vacant (0), 'N' not vacant
//      (1). Agrees with signal 1 on every parcel where both answer (all 202,383 rows on
//      2026-12-08: 175,700 N/improved, 26,683 Y/vacant, 0 disagreements); it is what resolves the
//      current-use parcels, whose improvement value is unknown (handoff/findings.md 2026-12-08).
//   3. otherwise null (unknown). Any other flag value (blank, null) is never read as vacant.
// improvedSource names the signal used (null when none); sourceHash reads it so a parcel whose
// improved comes from the flag is rescored when the flag changes.
export const VACANT_LAND_FLAG = Object.freeze({ Y: 0, N: 1 });
export function improvedOf(attrs = {}, assessment = mapSpokaneAssessorRecord(attrs)) {
  const imp = assessment.improvementValue;
  if (imp != null && Number.isFinite(Number(imp))) return { improved: Number(imp) > 0 ? 1 : 0, improvedSource: 'improvement_value' };
  const flag = str(attrs.vacant_land_flag).toUpperCase();
  if (Object.prototype.hasOwnProperty.call(VACANT_LAND_FLAG, flag)) return { improved: VACANT_LAND_FLAG[flag], improvedSource: 'vacant_land_flag' };
  return { improved: null, improvedSource: null };
}

export function attributeRow(attrs = {}) {
  const assessment = mapSpokaneAssessorRecord(attrs);
  return {
    pid: str(attrs.PID_NUM),
    acreage: Number.isFinite(Number(attrs.acreage)) && attrs.acreage !== null ? Number(attrs.acreage) : null,
    propUseCode: useCode(attrs.prop_use_code) || null,
    exmpCode: str(attrs.exmp_code) || null,
    ...improvedOf(attrs, assessment),
    assessment
  };
}

export const countAttributes = () => countRows(SPOKANE_ASSESSOR);

// Every assessor row (attributes only). Duplicate PIDs keep the first row.
export async function pullAttributes({ maxRows, onPage } = {}) {
  const features = await pageAll(SPOKANE_ASSESSOR, { outFields: ATTRIBUTE_FIELDS, label: 'spokane-assessor', maxRows, onPage });
  const rows = new Map();
  for (const f of features) { const row = attributeRow(f.attributes || {}); if (!rows.has(row.pid)) rows.set(row.pid, row); }
  return [...rows.values()];
}

// Only these ids (--ids, the parity check): same fields, by PID.
export async function pullAttributesById(pids) {
  const rows = new Map();
  for (let i = 0; i < pids.length; i += OUTLINE_BATCH) {
    const batch = pids.slice(i, i + OUTLINE_BATCH);
    const data = await queryJson(SPOKANE_ASSESSOR, { where: `PID_NUM IN (${batch.map(sqlString).join(',')})`, outFields: ATTRIBUTE_FIELDS, returnGeometry: 'false' }, { label: 'spokane-assessor-ids' });
    for (const f of data?.features || []) { const row = attributeRow(f.attributes || {}); if (!rows.has(row.pid)) rows.set(row.pid, row); }
  }
  return [...rows.values()];
}

// Duplicate rows (the same outline stored twice): identical parts kept once
// (src/counties/spokane-parcels.js mergeGeometries, same rule).
function mergeGeometries(geometries) {
  const polygons = [], seen = new Set();
  for (const g of geometries) {
    const parts = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
    for (const p of parts) { const key = JSON.stringify(p); if (!seen.has(key)) { seen.add(key); polygons.push(p); } }
  }
  if (!polygons.length) return null;
  return polygons.length === 1 ? { type: 'Polygon', coordinates: polygons[0] } : { type: 'MultiPolygon', coordinates: polygons };
}

// pid -> the Feature /api/parcel-search would answer (mapSpokaneParcel), from the parcel layer.
export async function fetchOutlines(pids) {
  const out = new Map();
  for (let i = 0; i < pids.length; i += OUTLINE_BATCH) {
    const batch = pids.slice(i, i + OUTLINE_BATCH).filter(Boolean);
    if (!batch.length) continue;
    const data = await queryJson(SPOKANE_PARCEL_LAYER, {
      where: `PID_NUM IN (${batch.map(sqlString).join(',')})`, outFields: OUTLINE_FIELDS, returnGeometry: 'true', outSR: '4326'
    }, { label: 'spokane-outlines' });
    const byPid = new Map();
    for (const f of data?.features || []) {
      const pid = str(f?.attributes?.PID_NUM);
      if (!byPid.has(pid)) byPid.set(pid, []);
      byPid.get(pid).push(f);
    }
    for (const [pid, rows] of byPid) {
      const geometry = mergeGeometries(rows.map(f => esriPolygonToGeoJSON(f.geometry)));
      if (geometry) out.set(pid, mapSpokaneParcel(rows[0].attributes, geometry));
    }
  }
  return out;
}

// ---- City limits

const jurisdictionKey = value => str(value).replace(/\s+/g, ' ').toUpperCase();
const UNINCORPORATED = 'SPOKANE COUNTY';

// { polygons (cities, towns and Fairchild AFB only), countyBbox }.
export async function fetchCityLimits() {
  const data = await queryJson(SPOKANE_JURISDICTIONS, { where: '1=1', outFields: 'NAME,MUNITYP', returnGeometry: 'true', outSR: '4326' }, { label: 'spokane-jurisdictions' });
  const all = preparePolygons(data?.features || []);
  if (!all.length) throw new Error('spokane-jurisdictions: no polygons');
  const bbox = all.reduce((b, p) => [Math.min(b[0], p.bbox[0]), Math.min(b[1], p.bbox[1]), Math.max(b[2], p.bbox[2]), Math.max(b[3], p.bbox[3])], [Infinity, Infinity, -Infinity, -Infinity]);
  // The county polygon has the cities cut out, so "no city polygon" is unincorporated; leaving it
  // out keeps each test to the city polygons near the parcel.
  return { polygons: all.filter(p => jurisdictionKey(p.attributes.NAME) !== UNINCORPORATED), countyBbox: bbox, features: all.length };
}

// { inCity: 0 | 1, cityName, share } by the majority rule of src/counties/spokane-cities.js
// (decideJurisdiction). Fairchild Air Force Base is outside city limits.
export function cityOf(parcel, cityLimits) {
  const shares = sharesByKey(parcel, cityLimits.polygons, a => jurisdictionKey(a.NAME));
  const decision = decideJurisdiction(shares);
  const city = decision.city;
  if (!city || city.federal) return { inCity: 0, cityName: null, share: decision.share, jurisdiction: city?.name || 'unincorporated Spokane County' };
  return { inCity: 1, cityName: city.name, share: decision.share, jurisdiction: city.name };
}

// ---- Public land (PAD-US Fee): pipeline/public-land.mjs, shared by every county.
export { fetchPublicLand, publicLandOf } from '../public-land.mjs';
