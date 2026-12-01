// U.S. Census Bureau TIGERweb "Incorporated Places" (city and town limits), used as a BACKUP for a
// county's own jurisdiction / city-limits layer when that layer does not answer (first use:
// Spokane County, incident 2026-12-01, src/counties/spokane-backups.js). Never the primary source.
//
// Checked live, read-only (`?f=json` and point queries), 2026-12-01:
//   https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Places_CouSub_ConCity_SubMCD/MapServer/4
//   "Incorporated Places", description "Incorporated Places; January 1, 2026 vintage", copyright
//   "Source: U.S. Census Bureau", maxRecordCount 100000. Fields used: BASENAME ('Spokane Valley'),
//   NAME ('Spokane Valley city'), LSADC ('25' city, '43' town), STATE ('53'), GEOID ('5367167').
//   Point -117.331914,47.642933 (parcel 35234.0602) -> Spokane Valley, LSADC 25. All 12 Spokane
//   validation parcels gave the same city / unincorporated answer as the county layer expects.
//   Census designated places (layer 5) are not cities and are not read. Military bases are not
//   incorporated places, so Fairchild Air Force Base reads as unincorporated here.
// A whole city outline generalized to ~1 m is small (City of Spokane: about 23 KB).
import { arcgisQuery, spatialParams } from '../shared/arcgis.js';
import { coverageShares } from '../shared/polygon-coverage.js';
import { withoutPersonalFields } from '../shared/personal-fields.js';

export const CENSUS_PLACES_LAYER = 'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Places_CouSub_ConCity_SubMCD/MapServer/4';
export const CENSUS_PLACES_SOURCE = 'U.S. Census Bureau TIGERweb Incorporated Places (January 1, 2026 vintage)';
export const CENSUS_PLACES_AS_OF = '2026-01-01';

const BACKUP_QUERY = { timeoutMs: 8000, retries: 0 };
const text = value => (value == null ? '' : String(value).trim());
const round3 = n => Math.round(n * 1000) / 1000;

// LSADC (legal/statistical area code) -> the word the county layers use.
export function placeType(lsadc) {
  const code = text(lsadc);
  return code === '25' ? 'City' : code === '43' ? 'Town' : '';
}

// Incorporated places of one state across the parcel, as coverage shares:
// [{ key: BASENAME (or null where no place covers the sample), share, attributes: { BASENAME, NAME, LSADC, GEOID, type } }].
// Throws on failure.
export async function queryIncorporatedPlaceShares(stateFips, where, samples, opts = {}) {
  const features = await arcgisQuery(CENSUS_PLACES_LAYER, { ...spatialParams(where), where: `STATE='${String(stateFips).replace(/\D/g, '')}'`, outFields: 'BASENAME,NAME,LSADC,STATE,GEOID' }, {
    ...BACKUP_QUERY, agency: 'U.S. Census Bureau TIGERweb', label: 'census-incorporated-places', ...opts
  });
  return coverageShares(samples, withoutPersonalFields(features), a => text(a.BASENAME)).map(s => ({
    key: s.key, share: round3(s.share),
    attributes: s.attributes ? { BASENAME: text(s.attributes.BASENAME), NAME: text(s.attributes.NAME), LSADC: text(s.attributes.LSADC), GEOID: text(s.attributes.GEOID), type: placeType(s.attributes.LSADC) } : null
  }));
}

// Point lookup (public-utilities sources ask one point): the incorporated places there.
export async function queryIncorporatedPlacesAt(stateFips, { lon, lat }, opts = {}) {
  const features = await arcgisQuery(CENSUS_PLACES_LAYER, { ...spatialParams({ lon, lat }), where: `STATE='${String(stateFips).replace(/\D/g, '')}'`, outFields: 'BASENAME,NAME,LSADC,STATE,GEOID' }, {
    ...BACKUP_QUERY, agency: 'U.S. Census Bureau TIGERweb', label: 'census-incorporated-places', ...opts
  });
  return withoutPersonalFields(features).map(f => f?.attributes || {}).map(a => ({ BASENAME: text(a.BASENAME), NAME: text(a.NAME), LSADC: text(a.LSADC), GEOID: text(a.GEOID), type: placeType(a.LSADC) }));
}
