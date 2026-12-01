// What the local data store downloads (docs/explore-index.md "Local data store", inventory).
// A source is one ArcGIS layer the Worker handlers query per parcel:
//
//   id          short name for logs and measurements
//   url         the layer URL exactly as the handler uses it (matching ignores case)
//   variants    the geometry settings the handlers ask for with returnGeometry=true
//               ({ maxAllowableOffset, geometryPrecision }; {} = full geometry); one copy each
//   extent      'county': the county box plus marginKm (state and national layers);
//               'all': the whole layer (county and city layers), which also answers where-only
//               queries (parcel search by id)
//   marginKm    how far past the county box to download (the widest query a parcel inside the
//               county sends: wells' 8-mile envelope, the 5-mile transmission search)
//   ttlDays     freshness (owner, 2026-12-01: zoning and permits weekly, FEMA / NWI / soils
//               monthly, wells weekly)
//   fields      stored fields; default every field except personal ones (PERSONAL_FIELD) and
//               blobs, so `outFields=*` is answered with the same non-personal fields
//   keyFields   indexed attributes for where-only lookups (parcel id; = , IN, OR, UPPER())
//
// A county lists its own layers in pipeline/counties/<county>.mjs (BULK_SOURCES) and adds the
// state and federal ones from here, so adding a county is its box, its layer list and this
// file's state entry.
import { FEMA_NFHL_FLOOD_LAYER } from '../../src/services/flood.js';
import { NWI_LAYER } from '../../src/services/wetlands.js';
import { AVISTA_DISTRIBUTION_LAYER } from '../../src/utilities/avista-distribution.js';
import { HIFLD_TRANSMISSION_LAYER } from '../../src/utilities/hifld-transmission.js';

const DETAIL = { maxAllowableOffset: 0.00001, geometryPrecision: 6 }; // src/shared/arcgis.js spatialParams
const PRECISION_6 = { geometryPrecision: 6 };

export const WEEKLY = 7, MONTHLY = 30;

// National layers every county uses.
export const FEDERAL_SOURCES = Object.freeze([
  { id: 'fema-nfhl-flood', url: FEMA_NFHL_FLOOD_LAYER, variants: [DETAIL], extent: 'county', marginKm: 2, ttlDays: MONTHLY },
  { id: 'nwi-wetlands', url: NWI_LAYER, variants: [{}], extent: 'county', marginKm: 2, ttlDays: MONTHLY },
  { id: 'hifld-retail-territories', url: 'https://services3.arcgis.com/OYP7N6mAJJCyH6hd/arcgis/rest/services/Electric_Retail_Service_Territories_HIFLD/FeatureServer/0', variants: [{}], extent: 'county', marginKm: 2, ttlDays: MONTHLY },
  { id: 'hifld-transmission', url: HIFLD_TRANSMISSION_LAYER, variants: [{ maxAllowableOffset: 0.00005, geometryPrecision: 6 }], extent: 'county', marginKm: 10, ttlDays: MONTHLY }
]);

// State layers, by state code.
export const STATE_SOURCES = Object.freeze({
  WA: Object.freeze([
    // /api/arcgis wells and /api/well-depth-terrain: 2, 4, 8-mile envelopes around the parcel.
    { id: 'wa-ecology-wells', url: 'https://services.arcgis.com/6lCKYNJLvwTXqrmp/ArcGIS/rest/services/WR/FeatureServer/9', variants: [{}], extent: 'county', marginKm: 15, ttlDays: WEEKLY },
    { id: 'wa-ecology-wria', url: 'https://services.arcgis.com/6lCKYNJLvwTXqrmp/arcgis/rest/services/ECY/FeatureServer/11', variants: [{}], extent: 'county', marginKm: 2, ttlDays: MONTHLY },
    { id: 'wa-doh-water-service-areas', url: 'https://services8.arcgis.com/rGGrs6HCnw87OFOT/arcgis/rest/services/Drinking_Water_Service_Areas/FeatureServer/0', variants: [{}], extent: 'county', marginKm: 2, ttlDays: MONTHLY },
    { id: 'avista-distribution', url: AVISTA_DISTRIBUTION_LAYER, variants: [PRECISION_6], extent: 'county', marginKm: 2, ttlDays: WEEKLY }
  ]),
  ID: Object.freeze([
    // /api/well-search and /api/well-depth-terrain: point + 2 miles and wider (src/states/idaho/wells.js).
    // Named fields: the layer also has Owner and WellAddress, which are never requested.
    { id: 'id-idwr-wells', url: 'https://gis.idwr.idaho.gov/hosting/rest/services/Groundwater/Wells/FeatureServer/0', variants: [{}], extent: 'county', marginKm: 15, ttlDays: WEEKLY,
      fields: ['WellID', 'PermitID', 'MetalTagNumber', 'ConstructionDate', 'WellUse', 'CountyName', 'ProductionRate', 'StaticWaterLevel', 'CasingDepth', 'TotalDepth', 'WellDocs', 'Latitude', 'Longitude'] },
    { id: 'avista-distribution', url: AVISTA_DISTRIBUTION_LAYER, variants: [PRECISION_6], extent: 'county', marginKm: 2, ttlDays: WEEKLY }
  ])
});

// Terrain tiles: fetched on first use, then shared by every parcel (a tile cache, not a bulk pull).
export const TILE_SOURCES = Object.freeze([
  { id: 'terrarium', pattern: /^https:\/\/elevation-tiles-prod\.s3\.amazonaws\.com\/terrarium\/\d+\/\d+\/\d+\.png$/, ttlDays: 180 }
]);

export { DETAIL, PRECISION_6 };

// The full list for a county module: its own layers, then its state's, then the federal ones.
export function sourcesFor(county) {
  return [...(county.BULK_SOURCES || []), ...(STATE_SOURCES[county.STATE] || []), ...FEDERAL_SOURCES];
}
