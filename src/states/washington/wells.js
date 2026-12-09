import { upstreamJson } from '../../shared/upstream.js';

// Washington Ecology well reports (WR/FeatureServer/9), the layer the browser's findWells reads
// through /api/arcgis (public/index.html). Used by the terrain-aware depth estimate
// (src/services/well-depth-terrain.js). Ecology records carry no land-surface elevation, and
// CompletedDepth / StaticWaterLvl are text fields ("120", "45.5", "").
// OwnerName and WellAddress are not requested (owner decision, 2026-10-29). ProjectName (free
// text, often the owner's surname) is requested only for the nonresidential check in
// src/services/well-depth-terrain.js candidateOf(); the route never returns record properties.
export const ECOLOGY_WELLS = 'https://services.arcgis.com/6lCKYNJLvwTXqrmp/ArcGIS/rest/services/WR/FeatureServer/9/query';

// Which Ecology well reports are water-supply wells (2026-12-09, owner bug report on Spokane
// 53331.9018: the estimate read about 10 ft from shallow geotechnical soil borings and 2003
// "Water Sampling" environmental borings 0.5-0.7 mi away, while the water wells around the parcel
// are 160-460 ft). The layer mixes every kind of well report Ecology receives. WellProjectType
// says what the hole is for; WellSubType refines it. Distinct values (statewide, 2026-12-09):
//   Water                 Water (Cased), Water (Dug), (none)           -> water-supply well
//                         Monitoring (1 record)                        -> not a water well
//   (none)                (none), 178k records, mostly older logs      -> type not recorded
//   Resource Protection   Resource Protection (Other), Monitoring, Injection, Piezometer,
//                         Vapor Extraction, Vibrating Wire Piezometer, Remediation, Instrumentation
//   Environmental Boring  Water Sampling
//   Soil Boring           Geotechnical, Soil Sampling, Vapor Sampling
//   Dewatering            Dewatering
//   Ground Source         Ground Source Heat Pump, Grounding             -> all not water wells
//   Decommissioning       (any subtype)                                  -> decommissioned, dropped
// The old filter (WellProjectType <> 'Decommission') matched no record: the value is
// 'Decommissioning'. As SQL, it also dropped every record with no type (NULL <> x is unknown).
// The browser's copy of this mapping is waWellKind() in public/index.html (one line, also used by
// pipeline/report-inputs.mjs through this module); test/wa-well-records.test.js keeps them equal.
// Bump when the mapping or WA_WELL_WHERE changes: the index pipeline keys WA parcels' stored
// inputs on it (pipeline/rules.mjs), so only WA parcels are fetched again.
//   1  2026-12-09  water-supply well reports only
export const WA_WELL_RECORDS_VERSION = 1;
export const WA_WATER_PROJECT_TYPES = Object.freeze(['Water']);
export const WA_NON_WATER_PROJECT_TYPES = Object.freeze(['Resource Protection', 'Environmental Boring', 'Soil Boring', 'Dewatering', 'Ground Source']);
export const WA_DECOMMISSION_PROJECT_TYPE = 'Decommissioning';
// Water-supply wells and records with no type; everything else stays on Ecology's server.
export const WA_WELL_WHERE = "WellProjectType = 'Water' OR WellProjectType IS NULL";

// 'water' (a water-supply well), 'unknown' (no type recorded, or a project type not in the lists
// above: kept, but never ahead of a typed water well), 'other' (sampling, monitoring,
// geotechnical, dewatering, heat-pump bores ...) or 'decommissioned'.
export function washingtonWellKind(p) {
  const t = String(p?.WellProjectType ?? '').trim().toLowerCase(), s = String(p?.WellSubType ?? '').trim().toLowerCase();
  const waterSub = !s || /^water \(/.test(s);
  if (t.startsWith('decommission')) return 'decommissioned';
  if (t === 'water') return waterSub ? 'water' : 'other';
  if (!t) return !s || s === 'unknown' ? 'unknown' : waterSub ? 'water' : 'other';
  return WA_NON_WATER_PROJECT_TYPES.some(v => v.toLowerCase() === t) ? 'other' : 'unknown';
}
// The property every WA well feature carries: true for a typed water-supply well, null when the
// record has no type (the other kinds are left out before this is set).
export const waterSupplyWellFlag = p => (washingtonWellKind(p) === 'water' ? true : null);
export const usableWashingtonWell = p => ['water', 'unknown'].includes(washingtonWellKind(p));

const number = value => {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(String(value).replace(/[^0-9.+-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

// Every Ecology water-supply well report (and every report with no type) with a completed depth
// within `miles` (a square envelope) of the point.
export async function findWashingtonWellCandidates({ lat, lon, miles, timeoutMs = 12000, retryTimeoutMs = 8000 }) {
  lat = Number(lat);
  lon = Number(lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('Washington well search requires parcel coordinates.');
  const latPad = miles / 69;
  const lonPad = miles / (69 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  const url = new URL(ECOLOGY_WELLS);
  url.searchParams.set('f', 'geojson');
  url.searchParams.set('where', WA_WELL_WHERE);
  url.searchParams.set('geometry', JSON.stringify({ xmin: lon - lonPad, ymin: lat - latPad, xmax: lon + lonPad, ymax: lat + latPad, spatialReference: { wkid: 4326 } }));
  url.searchParams.set('geometryType', 'esriGeometryEnvelope');
  url.searchParams.set('inSR', '4326');
  url.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  url.searchParams.set('outSR', '4326');
  url.searchParams.set('returnGeometry', 'true');
  url.searchParams.set('outFields', 'ID,WellTagNr,ProjectName,FileName,CompletedDepth,WorkCompletionDate,WellProjectType,WellSubType,StaticWaterLvl,FlowRateGPM');
  url.searchParams.set('resultRecordCount', '2000');
  const data = await upstreamJson(url, {
    timeoutMs, retryTimeoutMs, arcgis: true,
    label: 'wa-ecology-wells', agency: 'Washington Ecology well service', arcgisMessage: 'Washington Ecology well lookup failed'
  });
  return (data.features || [])
    .filter(f => f?.geometry?.type === 'Point' && usableWashingtonWell(f.properties) && Number.isFinite(Number(f.geometry.coordinates?.[0])) && Number.isFinite(Number(f.geometry.coordinates?.[1])))
    .map(f => {
      const p = f.properties || {};
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [Number(f.geometry.coordinates[0]), Number(f.geometry.coordinates[1])] },
        properties: {
          ID: p.ID ?? '', WellTagNr: p.WellTagNr || '', ProjectName: p.ProjectName || '', FileName: p.FileName || '',
          CompletedDepth: number(p.CompletedDepth), StaticWaterLvl: number(p.StaticWaterLvl), FlowRateGPM: p.FlowRateGPM ?? null,
          WorkCompletionDate: p.WorkCompletionDate ?? null, WellProjectType: p.WellProjectType || '', WellSubType: p.WellSubType || '',
          _waterSupplyWell: waterSupplyWellFlag(p),
          _source: 'Washington State Department of Ecology well reports'
        }
      };
    })
    .filter(f => f.properties.CompletedDepth > 0);
}
