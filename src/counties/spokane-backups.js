// Statewide backups for Spokane County layers that live on gismo.spokanecounty.org.
//
// Incident 2026-12-01: gismo.spokanecounty.org answered the production Worker (and cloud sessions)
// with HTTP 403 and a Cloudflare "Just a moment..." bot challenge, so every Spokane layer on that
// host failed at once. The county host stays the primary source everywhere; these are asked only
// after it fails, are labelled as backups in the API and the page, and are never cached as if they
// were the county's answer.
//
//   layer                       primary (gismo)                          backup
//   jurisdiction / city limits  SCOUT/PermittingLookup/MapServer/0       Census TIGERweb Incorporated Places (src/services/census-places.js)
//   county zoning               SCOUT/ZoningLookup/MapServer/3           WA State Zoning Atlas, 'Unincorporated Spokane County' (src/services/wa-zoning-atlas.js)
//   assessor land use / values  ISDSDE/LandCapacityAnalysis/MapServer/0  WA statewide Current_Parcels (FIPS_NR='063'), LANDUSE_CD, VALUE_LAND, VALUE_BLDG
//
// Checked live 2026-12-01 against the 12 Spokane validation parcels (validation/counties/spokane.json,
// parcel centroids from Current_Parcels): the atlas zone equals the expected zone on all 7 parcels
// that name one (county RCV x2, LTA, and FZ via atlas 'F'; the city parcels' atlas city entries
// R1 / R-3 / R-1, not used here), and matches the label on the other 5 (RT, RCV x3, LTA); TIGERweb gives the
// expected city or unincorporated answer on all 12; Current_Parcels LANDUSE_CD equals the expected
// assessor property class on all 12. Statewide values can lag the county roll (48121.9001: statewide
// VALUE_LAND 475,950, SCOUT land 591,360), so they are labelled as such.
import { arcgisQuery } from '../shared/upstream.js';
import { withoutPersonalFields } from '../shared/personal-fields.js';
import { coverageNote } from '../shared/polygon-coverage.js';
import { SPOKANE_ZONE_RULES } from '../zoning/spokane-rules.js';
import { queryAtlasZoneShares, WA_ZONING_ATLAS_ZONES, WA_ZONING_ATLAS_SOURCE, WA_ZONING_ATLAS_ITEM } from '../services/wa-zoning-atlas.js';
import { queryIncorporatedPlaceShares, CENSUS_PLACES_LAYER, CENSUS_PLACES_SOURCE, CENSUS_PLACES_AS_OF } from '../services/census-places.js';
import { WA_PARCEL_LAYER } from '../states/washington/address.js';
import { WA_LAND_USE_CODES } from './stevens-assessor.js';

export const SPOKANE_GIS_HOST = 'gismo.spokanecounty.org';
export const GISMO_UNAVAILABLE = 'Spokane County GIS temporarily unavailable — verify with the county';

// True when a failure is the county host refusing the Worker (HTTP 403, bot challenge or not).
export function isHostBlocked(error) {
  return Boolean(error) && (error.blocked === true || (error.kind === 'http' && Number(error.status) === 403) || (error.kind === 'arcgis' && Number(error.code) === 403));
}

// The text shown for a failed gismo layer: the plain incident wording when the host is refusing
// the Worker, otherwise the error itself (timeouts and query errors keep their message).
export function gismoErrorText(error, fallback = 'unavailable') {
  return isHostBlocked(error) ? GISMO_UNAVAILABLE : String(error?.message || fallback);
}

// ---- Jurisdiction (city vs unincorporated) from TIGERweb.

const WA_STATE_FIPS = '53';
const jurisdictionKey = value => String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

// Shares in the shape of src/counties/spokane-cities.js queryJurisdictionShares (key = the
// upper-cased jurisdiction name, attributes { NAME, MUNITYP }), so decideJurisdiction() and the
// CITIES table apply unchanged. Land in no incorporated place is unincorporated (key null).
export async function queryJurisdictionBackupShares(where, samples) {
  const shares = await queryIncorporatedPlaceShares(WA_STATE_FIPS, where, samples);
  return shares.map(s => ({
    key: s.key ? jurisdictionKey(s.key) : null, share: s.share,
    attributes: s.attributes ? { NAME: s.attributes.BASENAME, MUNITYP: s.attributes.type, GEOID: s.attributes.GEOID } : null
  }));
}

export const JURISDICTION_BACKUP = Object.freeze({
  source: 'backup', sourceName: CENSUS_PLACES_SOURCE, sourceUrl: CENSUS_PLACES_LAYER, sourceAsOf: CENSUS_PLACES_AS_OF,
  note: ' City limits come from the U.S. Census Bureau (incorporated places, January 2026) because the Spokane County jurisdiction map is temporarily unavailable; verify the jurisdiction with the county.'
});

// ---- County zoning from the WA State Zoning Atlas.

export const SPOKANE_ATLAS_JURISDICTION = 'Unincorporated Spokane County';
export const SPOKANE_COUNTY_FIPS = '063';
// Atlas ZoneID -> the county's own ZONECLASS where the atlas abbreviates differently. Both are
// unambiguous by name (atlas 'Forest Land' / 'Mineral Lands'; county FZ 'Forest Lands', MZ
// 'Mineral Lands'). Every other atlas code for unincorporated Spokane County (checked with
// returnDistinctValues, 2026-12-01: LDR, LDR-P, MDR, HDR, NC, CC, RC, LDAC, MU, LI, HI, R-5, RT,
// RAC, UR, RCV, LTA, STA) is already a county ZONECLASS.
export const ATLAS_TO_SPOKANE_CODE = Object.freeze({ F: 'FZ', M: 'MZ' });

// { code, matched }: the county code the rules table knows, or the atlas code unchanged (matched false).
export function spokaneCodeFromAtlas(zoneId) {
  const raw = String(zoneId ?? '').trim();
  if (!raw) return { code: '', matched: false };
  if (SPOKANE_ZONE_RULES[raw]) return { code: raw, matched: true };
  const mapped = ATLAS_TO_SPOKANE_CODE[raw.toUpperCase()];
  if (mapped && SPOKANE_ZONE_RULES[mapped]) return { code: mapped, matched: true };
  return { code: raw, matched: false };
}

// The atlas zones across the parcel, keyed by the county code: { shares, source: 'backup' }.
export async function queryAtlasCountyZoningShares(where, samples) {
  const shares = await queryAtlasZoneShares({ jurisdiction: SPOKANE_ATLAS_JURISDICTION, countyFips: SPOKANE_COUNTY_FIPS }, where, samples);
  return {
    source: 'backup',
    shares: shares.map(s => (s.key ? { ...s, key: spokaneCodeFromAtlas(s.key).code, attributes: { ...(s.attributes || {}), matched: spokaneCodeFromAtlas(s.key).matched } } : s))
  };
}

// The zoning block for unincorporated land from an atlas answer, in the shape countyZoning() in
// src/counties/spokane.js returns (status 'gis_match', code, name, label, note, url, sourceUrl,
// sourceField, otherZones), plus the backup fields city zoning backups use (source 'backup',
// sourceAsOf, sourceNote, primarySourceUrl, primaryError) and sourceName. Returns null when the
// atlas has no zone on the parcel (the caller then reports the county layer as unavailable).
export function atlasCountyZoning(atlasValue, samples, { jurisdictionNote = '', primarySourceUrl, primaryError, scoutUrl }) {
  const covered = (atlasValue?.shares || []).filter(s => s.key);
  const top = covered[0];
  if (!top) return null;
  const a = top.attributes || {};
  const others = covered.slice(1).filter(s => s.share >= 0.05);
  const uncovered = 1 - covered.reduce((t, s) => t + s.share, 0);
  const shareNote = samples.length > 1 ? coverageNote(top, others, uncovered, 'county zone') : '';
  const asOf = a.asOf || null;
  const matched = a.matched !== false;
  const copy = `statewide copy${asOf ? ` (${asOf.slice(0, 4)})` : ''}`;
  const rulesNote = 'Rules not matched; check with the county.';
  return {
    status: 'gis_match',
    code: top.key,
    name: a.ZoneName || '',
    label: matched
      ? `Spokane County zoning – WA Zoning Atlas ${copy}, verify with the county`
      : `${a.ZoneName || top.key} – WA Zoning Atlas ${copy}; rules not matched, check with the county`,
    note: `${GISMO_UNAVAILABLE}: the county zoning map did not answer, so this zone comes from the ${WA_ZONING_ATLAS_SOURCE}, a statewide copy of county zoning${asOf ? ` mapped ${asOf}` : ''}. The atlas is illustrative, not an official citation of the county code. Verify allowed uses, density, setbacks and overlays with Spokane County Building & Planning.${matched ? '' : ` ${rulesNote}`}${shareNote}${jurisdictionNote}`,
    url: scoutUrl,
    sourceUrl: WA_ZONING_ATLAS_ZONES,
    sourceLabel: 'Open WA Zoning Atlas layer ↗',
    sourceField: 'ZoneID',
    // The county layer's file and agreement fields are not in the atlas (kept, empty, for the same shape).
    zoneFileNumber: '', developmentAgreement: '', developmentAgreementUrl: '',
    source: 'backup',
    sourceName: WA_ZONING_ATLAS_SOURCE,
    sourceItemUrl: WA_ZONING_ATLAS_ITEM,
    sourceAsOf: asOf,
    sourceNote: `${copy} (WA Zoning Atlas), verify with the county`,
    primarySourceUrl,
    primaryError: primaryError || 'request failed',
    atlasZoneId: a.ZoneID || top.key,
    ...(a.WAZAZoneGeneral ? { atlasZoneGeneral: a.WAZAZoneGeneral } : {}),
    ...(matched ? {} : { rules: 'not_mapped', rulesNote }),
    ...(others.length ? { otherZones: others.map(s => ({ code: s.key, share: s.share })) } : {})
  };
}

// ---- Assessor land use and values from the WA statewide parcel layer.

export const WA_PARCELS_ASSESSOR_SOURCE = 'Washington statewide parcels (WA Current_Parcels, statewide copy of the Spokane County roll)';
export const WA_PARCELS_ASSESSOR_FIELDS = 'ORIG_PARCEL_ID,FIPS_NR,LANDUSE_CD,VALUE_LAND,VALUE_BLDG';

const num = value => { if (value === null || value === undefined || value === '') return null; const n = Number(value); return Number.isFinite(n) ? n : null; };
const str = value => { const s = String(value ?? '').trim(); return s || null; };

// Current_Parcels attributes -> the countyRecords fields src/counties/spokane-assessor.js returns,
// filled only where the statewide layer has the value (it has no assessed, taxable, exemption, tax
// year, acreage or tax code area fields, so those stay null). Named fields only.
export function mapStatewideSpokaneRecord(raw = {}, { scoutUrl = null } = {}) {
  const attrs = withoutPersonalFields(raw);
  const parcelNumber = str(attrs.ORIG_PARCEL_ID);
  const landUse = num(attrs.LANDUSE_CD);
  const code = landUse == null ? null : String(landUse);
  const land = num(attrs.VALUE_LAND), building = num(attrs.VALUE_BLDG);
  const valued = [land, building].some(v => v != null && v !== 0);
  return {
    parcelNumber,
    propertySearchUrl: scoutUrl,
    propertySearchLabel: scoutUrl ? 'View on Spokane County SCOUT' : null,
    landValue: valued ? land : null,
    improvementValue: valued ? building : null,
    improvementValueNote: valued && building != null ? 'Market building value (statewide copy)' : null,
    totalValue: valued && land != null && building != null ? land + building : null,
    taxableValue: null, netValue: null,
    marketLandValue: valued ? land : null,
    marketValue: null,
    exemption: null,
    taxYear: null,
    taxAmount: null,
    taxAmountNote: 'Not in the statewide parcel layer. The SCOUT page lists the tax bill.',
    assessorAcres: null, taxCodeArea: null, segStatus: null,
    propertyClass: code, propertyClassDescription: code ? WA_LAND_USE_CODES[landUse] || null : null,
    propertyClassNote: 'Tax category, not zoning',
    currentUse: { status: null, program: null },
    source: 'backup',
    valuesNote: `${GISMO_UNAVAILABLE}. Land use and market values are from the Washington statewide parcel layer, a statewide copy of the county roll that can lag it by a year; assessed and taxable values are not in it. Verify with the Spokane County Assessor.`
  };
}

// { status: 'found', record } | { status: 'not_found' } | { status: 'error', error } for a
// normalized Spokane PID ("35204.2729").
export async function queryStatewideSpokaneAssessment(pid, { scoutUrl = null } = {}) {
  if (!/^\d{5}\.\d{4}$/.test(String(pid || ''))) return { status: 'not_found' };
  try {
    const features = await arcgisQuery(WA_PARCEL_LAYER, {
      where: `FIPS_NR='${SPOKANE_COUNTY_FIPS}' AND ORIG_PARCEL_ID='${pid}'`, outFields: WA_PARCELS_ASSESSOR_FIELDS, returnGeometry: 'false', resultRecordCount: '5'
    }, { timeoutMs: 8000, retries: 0, label: 'wa-parcels-spokane-assessor', agency: 'Washington statewide parcels' });
    const row = features.map(f => f?.attributes || {}).find(a => str(a.ORIG_PARCEL_ID) === pid && str(a.FIPS_NR) === SPOKANE_COUNTY_FIPS);
    if (!row) return { status: 'not_found' };
    return { status: 'found', record: mapStatewideSpokaneRecord(row, { scoutUrl }) };
  } catch (error) {
    return { status: 'error', error: `Washington statewide parcels unavailable: ${String(error?.message || 'query failed')}` };
  }
}
