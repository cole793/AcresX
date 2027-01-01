// Kootenai County (ID) sources and codes for the parcel index (docs/explore-index.md sections 1-2;
// handoff/findings.md "2026-11-23: Parcel index sources"). County field names stay in this file.
//
//   attributes  Assessor_Layers/MapServer 5-11 (tax parcels by appraisal district, 1000 per page):
//               PIN, property_class, values and acres, the named fields of
//               src/counties/kootenai-assessor.js KC_ASSESSOR_FIELDS (no owner or mailing field).
//   outlines    NewServices/Ownership_Display/MapServer/0, the layer /api/parcel-search reads
//               (src/counties/kootenai-parcels.js), with its named fields. That layer also has the
//               owner's name in `Name`, which PERSONAL_FIELD does not catch, so every Kootenai
//               store source below lists its fields explicitly.
//   city limits CAD_Map_Polygons/MapServer/3 "City Limits" (15 rows; OBJECTID 1 with a blank CITY
//               is unincorporated land), not Data_Layers/18 (tax code areas).
//   public land PAD-US 4.1 Fee polygons (pipeline/public-land.mjs).
import { KC_PARCEL_LAYER, KC_PARCEL_SEARCH_FIELDS, mapKootenaiParcel, esriPolygonToGeoJSON } from '../../src/counties/kootenai-parcels.js';
import { KC_ASSESSOR, KC_ASSESSOR_LAYERS, KC_ASSESSOR_FIELDS, mapKootenaiAssessorRecord } from '../../src/counties/kootenai-assessor.js';
import { KC_CITY_LIMITS, KC_CITY_IMPACT } from '../../src/counties/kootenai-cities.js';
import { KOOTENAI_ROADS_LAYER } from '../../src/counties/kootenai-roads.js';
import { CDA_WATER_DISTRICTS, CDA_WATER_MAINS, CDA_SEWER_PIPES, POST_FALLS_WATER_PURVEYORS, POST_FALLS_SEWER_MAINS, KC_TAX_DISTRICTS } from '../../src/counties/kootenai-utilities.js';
import { PADUS_EASEMENTS } from '../../src/services/padus-easements.js';
import { queryJson, pageAll, countRows, sqlString } from '../arcgis.mjs';
import { preparePolygons, sharesByKey } from '../overlay.mjs';
import { DETAIL, PRECISION_6, WEEKLY } from '../store/sources.mjs';
export { fetchPublicLand, publicLandOf } from '../public-land.mjs';

export const COUNTY_KEY = 'kootenai';
export const STATE = 'ID';
export const WHERE = Object.freeze({ state: 'ID', county: 'Kootenai' }); // the page's selects
// The county's extent with a margin, [xmin, ymin, xmax, ymax], WGS84.
export const COUNTY_BBOX = Object.freeze([-117.15, 47.2, -116.25, 48.1]);
export const CITY_LIMITS_LAYER = 'https://map.kcgov.us/arcgis/rest/services/CAD_Map_Polygons/MapServer/3';
export const LABELS = Object.freeze({
  parcel: 'Kootenai County GIS (Ownership_Display parcel layer)',
  assessment: 'Kootenai County Assessor (Assessor_Layers 5-11)',
  cityLimits: 'Kootenai County GIS City Limits (CAD_Map_Polygons/3)'
});
export const SOURCES = Object.freeze({ attributes: KC_ASSESSOR, outlines: KC_PARCEL_LAYER, cityLimits: CITY_LIMITS_LAYER, publicLand: PADUS_EASEMENTS });
export const ATTRIBUTE_FIELDS = KC_ASSESSOR_FIELDS;
export const OUTLINE_FIELDS = KC_PARCEL_SEARCH_FIELDS;
const OUTLINE_BATCH = 100;

// ---- Local data store (pipeline/store/): the county and city layers the Worker handlers query
// per parcel (recorded 2026-12-01 from parcel 0L8210010030 plus the adapters), downloaded whole,
// each with the fields the handlers ask for. State and federal layers: pipeline/store/sources.mjs.
const KC = 'https://map.kcgov.us/arcgis/rest/services';
// layer: the index layer a parcel's answer from this source feeds (see pipeline/counties/spokane.mjs).
const county = (id, url, variants, fields, extra = {}) => ({ id, url, variants, fields, extent: 'all', ttlDays: WEEKLY, ...extra });
export const BULK_SOURCES = Object.freeze([
  // /api/parcel-search (PIN or PID), /api/zoning-permits (UPPER(PIN) or UPPER(PID)), outline batches.
  county('kootenai-parcels', KC_PARCEL_LAYER, [{}], ['PIN', 'PID', 'Acres', 'Legal', 'Loc_Addr', 'Loc_City', 'Ex_Value', 'Net_Val', 'Gross_Val', 'KTCA'], { keyFields: ['PIN', 'PID'], layer: 'zoning' }),
  // /api/zoning-permits: county zoning, city impact areas, city (tax code area) limits.
  county('kootenai-zoning', `${KC}/NewServices/Data_Layers/MapServer/21`, [DETAIL], ['ZONE_NAME', 'LABEL', 'ACRES'], { layer: 'zoning' }),
  county('kootenai-city-impact', KC_CITY_IMPACT, [DETAIL], ['CITY', 'ORDINANCE'], { layer: 'zoning' }),
  county('kootenai-city-tca', KC_CITY_LIMITS, [DETAIL], ['CITY'], { layer: 'zoning' }),
  // /api/cost-context: roads within 330 / 1,320 ft.
  county('kootenai-roads', KOOTENAI_ROADS_LAYER, [PRECISION_6], ['PRE_DIR', 'ST_NAME', 'ST_TYPE', 'CARTO_TYPE', 'STATUS'], { layer: 'road' }),
  // /api/public-utilities
  county('kootenai-tax-districts', KC_TAX_DISTRICTS, [{}], ['CITY', 'WATER', 'SEWER'], { layer: 'public_utilities' }),
  county('cda-water-districts', CDA_WATER_DISTRICTS, [{}], ['Water_Dist'], { layer: 'public_utilities' }),
  county('cda-water-mains', CDA_WATER_MAINS, [PRECISION_6], ['Category', 'Status'], { layer: 'public_utilities' }),
  county('cda-sewer-pipes', CDA_SEWER_PIPES, [PRECISION_6], ['PIPE_SIZE', 'Forcemain'], { layer: 'public_utilities' }),
  county('post-falls-water-purveyors', POST_FALLS_WATER_PURVEYORS, [{}], ['Name', 'Status'], { layer: 'public_utilities' }),
  county('post-falls-sewer-mains', POST_FALLS_SEWER_MAINS, [PRECISION_6], ['Diameter'], { layer: 'public_utilities' }),
  // City zoning (parcels inside Coeur d'Alene or Post Falls; src/counties/kootenai-cities.js).
  county('cda-zoning', 'https://gis.cdaid.org/server/rest/services/Share/Planning/MapServer/8', [DETAIL], ['ZONING', 'ZoningInfo', 'PUD', 'Notes', 'last_edited_date'], { layer: 'zoning' }),
  county('post-falls-zoning', 'https://gis.postfalls.gov/server/rest/services/GIS2/LandUse/MapServer/5', [DETAIL], ['ZONING', 'LAST_UPDATED'], { layer: 'zoning' })
]);

// ---- Exclusion codes (docs/explore-index.md section 1, Kootenai `property_class` column).
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));
export const EXCLUDED_CLASSES = Object.freeze({
  condo: Object.freeze(['526', '527']),
  // 3xx industrial, 4xx commercial (441 mixed included).
  commercial_industrial: Object.freeze([...range(300, 399), ...range(400, 499)]),
  // 667 operating property (likely utility or rail; unconfirmed, Q1).
  right_of_way: Object.freeze(['667'])
});
// 681 and 548 "NREV" (exempt / public?, unconfirmed, Q1): public land only together with a PAD-US
// Fee polygon touching the parcel, as the design table says.
export const PUBLIC_CLASS_HINTS = Object.freeze(['681', '548']);

const str = v => String(v ?? '').trim();
const classOf = v => (str(v).match(/^\d{3}/) || [''])[0];

export function codeExclusion(row) {
  const code = classOf(row.propUseCode);
  for (const [reason, codes] of Object.entries(EXCLUDED_CLASSES)) if (codes.includes(code)) return reason;
  return null;
}
export const publicHint = row => PUBLIC_CLASS_HINTS.includes(classOf(row.propUseCode));

// ---- Improved (has a building). Kootenai property_class is the Idaho State Tax Commission
// category with a leading use digit (3 industrial, 4 commercial, 5 residential/other): land
// categories 12 / 15 / 20 ("512- Rural residential tract", "515- Rural residential sub",
// "520- Res lot/tract in city") and their improvement categories 34 / 37 / 41 ("534- Imp res rural
// tract", "537- Imp res rural sub", "541- Imp res lot/tract in city"); 46 manufactured housing.
// Codes and descriptions: Property_ClassDescr on Assessor_Layers 5-11, read 2026-12-31
// (handoff/findings.md 2027-01-01). The county assigns the improved class to a parcel with a
// building even when AssessValue_Imp is 0 (new construction not yet valued, a house on the roll
// at $0), and the homeowner exemption (HO_Exemption, Idaho Code 63-602G) is granted only for an
// owner-occupied dwelling, so either one means a building is there.
export const IMPROVED_CLASSES = Object.freeze({
  '534': 'Imp res rural tract', '537': 'Imp res rural sub', '541': 'Imp res lot/tract in city', '546': 'MH personal property',
  // Excluded anyway as commercial_industrial; listed so improved reads right if that ever changes.
  '336': 'Ind Imp rural tract', '339': 'Ind Imp rural subdiv', '343': 'Ind Imp lot/tract in city',
  '435': 'Com Imp rural tracts', '438': 'Com Imp rural subdiv', '442': 'Com Imp lot/tract in city', '451': 'Comm-Ind imps leased land'
});

// improved, first signal that answers (improvedSource names it; null when none):
//   1. improvement_value: AssessValue_Imp > 0 (the report's /api/property-assessment record,
//      mapKootenaiAssessorRecord, and its "Assessor lists improvements" test).
//   2. property_class: an IMPROVED_CLASSES code, whatever the improvement value.
//   3. homeowner_exemption: HO_Exemption > 0, whatever the improvement value.
//   4. improvement_value again: AssessValue_Imp 0 -> vacant (0). No value at all -> null.
// sourceHash (pipeline/score-parcel.mjs) hashes improved and its source when it is not
// improvement_value, so the parcels signals 2-3 change get a new hash and the next run redoes
// only them; every other parcel keeps its stored hash.
export function improvedOf(attrs = {}, assessment = mapKootenaiAssessorRecord(attrs)) {
  const imp = assessment.improvementValue;
  const known = imp != null && Number.isFinite(Number(imp));
  if (known && Number(imp) > 0) return { improved: 1, improvedSource: 'improvement_value' };
  if (Object.prototype.hasOwnProperty.call(IMPROVED_CLASSES, classOf(attrs.property_class))) return { improved: 1, improvedSource: 'property_class' };
  const ho = Number(assessment.homeownerExemption);
  if (assessment.homeownerExemption != null && Number.isFinite(ho) && ho > 0) return { improved: 1, improvedSource: 'homeowner_exemption' };
  if (known) return { improved: 0, improvedSource: 'improvement_value' };
  return { improved: null, improvedSource: null };
}

// Layer attributes -> the row the rule and the index read.
export function attributeRow(attrs = {}, layerId = null) {
  const assessment = mapKootenaiAssessorRecord(attrs, layerId);
  return {
    pid: str(attrs.PIN).toUpperCase(),
    acreage: assessment.assessorAcres,
    propUseCode: classOf(attrs.property_class) || null,
    exmpCode: null,
    ...improvedOf(attrs, assessment),
    assessment
  };
}

export const countAttributes = async () => (await Promise.all(KC_ASSESSOR_LAYERS.map(id => countRows(`${KC_ASSESSOR}/${id}`)))).reduce((a, b) => a + b, 0);

// Every assessor row of layers 5-11 (attributes only). Duplicate PINs keep the first row.
export async function pullAttributes({ maxRows, onPage } = {}) {
  const rows = new Map();
  for (const id of KC_ASSESSOR_LAYERS) {
    const features = await pageAll(`${KC_ASSESSOR}/${id}`, { outFields: ATTRIBUTE_FIELDS, pageSize: 1000, label: `kootenai-assessor-${id}`, maxRows, onPage });
    for (const f of features) { const row = attributeRow(f.attributes || {}, id); if (row.pid && !rows.has(row.pid)) rows.set(row.pid, row); }
  }
  return [...rows.values()];
}

// Only these PINs (--ids, the parity check).
export async function pullAttributesById(pids) {
  const rows = new Map();
  for (let i = 0; i < pids.length; i += OUTLINE_BATCH) {
    const batch = pids.slice(i, i + OUTLINE_BATCH).map(p => String(p).toUpperCase());
    for (const id of KC_ASSESSOR_LAYERS) {
      const data = await queryJson(`${KC_ASSESSOR}/${id}`, { where: `PIN IN (${batch.map(sqlString).join(',')})`, outFields: ATTRIBUTE_FIELDS, returnGeometry: 'false' }, { label: `kootenai-assessor-${id}-ids` });
      for (const f of data?.features || []) { const row = attributeRow(f.attributes || {}, id); if (row.pid && !rows.has(row.pid)) rows.set(row.pid, row); }
    }
  }
  return [...rows.values()];
}

// Identical parts kept once (src/counties/kootenai-parcels.js mergeGeometries, same rule).
function mergeGeometries(geometries) {
  const polygons = [], seen = new Set();
  for (const g of geometries) {
    const parts = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
    for (const p of parts) { const key = JSON.stringify(p); if (!seen.has(key)) { seen.add(key); polygons.push(p); } }
  }
  if (!polygons.length) return null;
  return polygons.length === 1 ? { type: 'Polygon', coordinates: polygons[0] } : { type: 'MultiPolygon', coordinates: polygons };
}

// PIN -> the Feature /api/parcel-search would answer (mapKootenaiParcel), from the parcel layer.
export async function fetchOutlines(pids) {
  const out = new Map();
  for (let i = 0; i < pids.length; i += OUTLINE_BATCH) {
    const batch = pids.slice(i, i + OUTLINE_BATCH).filter(Boolean);
    if (!batch.length) continue;
    const data = await queryJson(KC_PARCEL_LAYER, { where: `PIN IN (${batch.map(sqlString).join(',')})`, outFields: OUTLINE_FIELDS, returnGeometry: 'true', outSR: '4326' }, { label: 'kootenai-outlines' });
    const byPin = new Map();
    for (const f of data?.features || []) {
      const pin = str(f?.attributes?.PIN).toUpperCase();
      if (!byPin.has(pin)) byPin.set(pin, []);
      byPin.get(pin).push(f);
    }
    for (const [pin, rows] of byPin) {
      const geometry = mergeGeometries(rows.map(f => esriPolygonToGeoJSON(f.geometry)));
      if (geometry) out.set(pin, mapKootenaiParcel(rows[0].attributes, geometry));
    }
  }
  return out;
}

// ---- City limits

const cityKey = value => str(value).replace(/[^A-Za-z ]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();

export async function fetchCityLimits() {
  const data = await queryJson(CITY_LIMITS_LAYER, { where: '1=1', outFields: 'OBJECTID,CITY', returnGeometry: 'true', outSR: '4326' }, { label: 'kootenai-city-limits' });
  const all = preparePolygons(data?.features || []);
  if (!all.length) throw new Error('kootenai-city-limits: no polygons');
  const cities = all.filter(p => cityKey(p.attributes.CITY));
  if (!cities.length) throw new Error('kootenai-city-limits: no city polygons');
  return { polygons: cities, countyBbox: COUNTY_BBOX, features: all.length };
}

// The city covering most of the parcel wins, against unincorporated land and other cities (the
// rule of src/counties/kootenai-cities.js findCityJurisdiction).
export function cityOf(parcel, cityLimits) {
  const merged = new Map();
  for (const s of sharesByKey(parcel, cityLimits.polygons, a => cityKey(a.CITY))) merged.set(s.key || '', (merged.get(s.key || '') || 0) + s.share);
  const [topKey, topShare] = [...merged.entries()].sort((a, b) => b[1] - a[1])[0] || ['', 1];
  if (!topKey) return { inCity: 0, cityName: null, share: topShare, jurisdiction: 'unincorporated Kootenai County' };
  return { inCity: 1, cityName: topKey, share: topShare, jurisdiction: topKey };
}
