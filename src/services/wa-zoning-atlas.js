// Washington State Zoning Atlas (WA Department of Commerce): one statewide zoning layer, used as a
// BACKUP when a county's own zoning map does not answer (first use: Spokane County, incident
// 2026-12-01, src/counties/spokane-backups.js). Never the primary source.
//
// Checked live, read-only (`?f=json`, counts, distinct values, point queries), 2026-12-01:
//   Item 743c0f2e1c1b4a438452c4d40ff53d74 "Washington State Zoning Atlas", owner
//   teddy.davenport@commerce.wa.gov_WACommerce, access public. Snippet: "The Washington State
//   Zoning Atlas ("WAZA" or "Atlas") is a centralized database of spatial zoning data, hosted by the
//   Washington Department of Commerce. It provides simplified and accessible zoning information for
//   Washington's 39 counties and 281 cities (320 jurisdictions total) to the public."
//   License: "All maps, data, and information set forth herein ("Data"), are provided for
//   illustrative purposes only and shall not be considered an official citation to, or
//   representation of, any jurisdiction's code." (So an atlas zone is always labelled as a
//   statewide copy to verify with the county.)
//   Service: https://services6.arcgis.com/tboeqGwETr5ppr5Q/arcgis/rest/services/WAZA_Prototype_Layers/FeatureServer
//   layers 0 "Zones", 1 "Overlays", 2 "Jurisdictions"; maxRecordCount 2000; wkid 102100.
//   Layer 0 "Zones": 470,130 features (returnCountOnly), editingInfo lastEditDate 2025-10-21.
//   Fields used: Jurisdiction ("Jurisdiction Name": 'Unincorporated Spokane County', 'Spokane
//   Valley', 'Cheney', ...), COUNTYFP ('063'), ZoneID ("Zone ID/Abbreviation": 'RCV', 'LTA', 'F'),
//   ZoneName ('Rural Conservation'), WAZAZoneGeneral (coded: 'RUR', 'NRL', 'LIR', 'MR', 'MXU',
//   'IND', ...), WAZASpatialNormalizationDate (DateOnly, '2024-09-26' for every unincorporated
//   Spokane County zone). Other fields (uses, heights, densities, parking) are not read.
//   Layer 2 "Jurisdictions" (320 features): for 'Unincorporated Spokane County' (GEOID 53063)
//   ZoningGISURL is gismo.spokanecounty.org OpenData/Planning/MapServer/0 with ZoneIDField
//   ZONECLASS, so the atlas copies the county's own codes (two exceptions, mapped in
//   spokane-backups.js: atlas 'F' Forest Land = county 'FZ', 'M' Mineral Lands = county 'MZ').
//
// Requests: one polygon (or point) query through the shared client, named fields only, outlines
// generalized to ~1 m so coverage can be sampled (src/shared/arcgis.js spatialParams). The atlas
// layer has no owner or address fields; withoutPersonalFields is still applied.
import { arcgisQuery, spatialParams } from '../shared/arcgis.js';
import { coverageShares } from '../shared/polygon-coverage.js';
import { withoutPersonalFields } from '../shared/personal-fields.js';

export const WA_ZONING_ATLAS_SERVICE = 'https://services6.arcgis.com/tboeqGwETr5ppr5Q/arcgis/rest/services/WAZA_Prototype_Layers/FeatureServer';
export const WA_ZONING_ATLAS_ZONES = `${WA_ZONING_ATLAS_SERVICE}/0`;
export const WA_ZONING_ATLAS_ITEM = 'https://www.arcgis.com/home/item.html?id=743c0f2e1c1b4a438452c4d40ff53d74';
export const WA_ZONING_ATLAS_SOURCE = 'Washington State Zoning Atlas (WA Department of Commerce)';
export const WA_ZONING_ATLAS_FIELDS = 'Jurisdiction,COUNTYFP,ZoneID,ZoneName,WAZAZoneGeneral,WAZASpatialNormalizationDate';

// A backup is asked after the primary already spent its time: one short attempt.
const ATLAS_QUERY = { timeoutMs: 8000, retries: 0 };

const text = value => (value == null ? '' : String(value).trim());
const round3 = n => Math.round(n * 1000) / 1000;
const quote = value => `'${String(value).replace(/'/g, "''")}'`;

// Zones of one atlas jurisdiction ('Unincorporated Spokane County') across the parcel, as coverage
// shares: [{ key: ZoneID, share, attributes: { ZoneID, ZoneName, WAZAZoneGeneral, asOf } }],
// largest first (same shape as src/counties/spokane-cities.js layerShares). Throws on failure.
export async function queryAtlasZoneShares({ jurisdiction, countyFips }, where, samples, opts = {}) {
  const filter = [jurisdiction ? `Jurisdiction=${quote(jurisdiction)}` : '', countyFips ? `COUNTYFP=${quote(countyFips)}` : ''].filter(Boolean).join(' AND ') || '1=1';
  const features = await arcgisQuery(WA_ZONING_ATLAS_ZONES, { ...spatialParams(where), where: filter, outFields: WA_ZONING_ATLAS_FIELDS }, {
    ...ATLAS_QUERY, agency: 'WA Zoning Atlas', label: 'wa-zoning-atlas', ...opts
  });
  return coverageShares(samples, withoutPersonalFields(features), a => text(a.ZoneID)).map(s => ({
    key: s.key, share: round3(s.share),
    attributes: s.attributes ? {
      ZoneID: text(s.attributes.ZoneID), ZoneName: text(s.attributes.ZoneName),
      WAZAZoneGeneral: text(s.attributes.WAZAZoneGeneral), asOf: text(s.attributes.WAZASpatialNormalizationDate) || null
    } : null
  }));
}
