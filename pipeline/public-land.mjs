// Public land for the inclusion rule (docs/explore-index.md section 1): PAD-US 4.1 Fee polygons
// (src/services/padus-easements.js's service, Category='Fee') inside a county box, downloaded once
// per run, and how much of a parcel they cover. County-agnostic.
import { PADUS_EASEMENTS } from '../src/services/padus-easements.js';
import { queryJson } from './arcgis.mjs';
import { preparePolygons, coverOf } from './overlay.mjs';
import { PUBLIC_OWNER_TYPES, PUBLIC_LAND_MIN_SHARE } from './config.mjs';

export const PADUS_FEE_FIELDS = 'OBJECTID,Category,Own_Type,Mang_Type,Des_Tp,Unit_Nm,GIS_Acres';
const str = v => String(v ?? '').trim();

export async function fetchPublicLand(countyBbox) {
  const [xmin, ymin, xmax, ymax] = countyBbox;
  const features = [];
  for (let offset = 0; ; offset += 2000) {
    const data = await queryJson(PADUS_EASEMENTS, {
      where: "Category='Fee'", geometry: JSON.stringify({ xmin, ymin, xmax, ymax, spatialReference: { wkid: 4326 } }),
      geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields: PADUS_FEE_FIELDS,
      returnGeometry: 'true', outSR: '4326', geometryPrecision: '6', orderByFields: 'OBJECTID', resultOffset: offset, resultRecordCount: 2000
    }, { label: 'padus-fee' });
    const page = data?.features || [];
    features.push(...page);
    if (page.length < 2000 && !data?.exceededTransferLimit) break;
    if (!page.length) break;
  }
  return { polygons: preparePolygons(features), features: features.length };
}

const isPublicOwner = a => PUBLIC_OWNER_TYPES.includes(str(a.Own_Type).toUpperCase());

// { share, touches, coversMost }
export function publicLandOf(parcel, publicLand) {
  const cover = coverOf(parcel, publicLand.polygons, isPublicOwner);
  return { share: cover.share, touches: cover.touches, coversMost: cover.share >= PUBLIC_LAND_MIN_SHARE };
}
