import { cachedJson, upstreamJson } from '../shared/upstream.js';
import { withoutPersonalFields } from '../shared/personal-fields.js';
import { ringsFromGeometry, samplePoints, coverageNote } from '../shared/polygon-coverage.js';
import { layerShares, queryJurisdictionShares, decideJurisdiction, queryCityZoningShares, queryCityOverlays, withCityOverlays, cityZoning, jurisdictionNote, SPOKANE_JURISDICTIONS } from './spokane-cities.js';
import { queryOverlays, overlayResponse } from './spokane-overlays.js';
import { queryJurisdictionBackupShares, queryAtlasCountyZoningShares, atlasCountyZoning, JURISDICTION_BACKUP, gismoErrorText, isHostBlocked, GISMO_UNAVAILABLE } from './spokane-backups.js';

// The layer answers for one parcel (jurisdiction, county or city zoning, comp plan, UGA, permits)
// are cached for a day (Cache API), only when every layer asked answered; the response is rebuilt
// from them each time, so profile/text changes apply at once. Zoning and jurisdiction are stored
// as coverage shares over the parcel (no outlines). Owner and mailing fields are removed
// (src/shared/personal-fields.js) before an answer is stored or used, so neither a cache hit nor
// a fresh answer carries them. Bump the version in the prefix whenever what is stored changes, so
// no entry in the old shape survives. v3: jurisdiction first, whole-parcel shares, city zoning.
// v4: overlay layers (spokane-overlays.js), one settled answer per layer. v5: city zoning stored
// as { layerUrl, shares } (the layer that answered, after a moved-layer recovery) plus the city's
// own overlay layers (cityOverlays; Cheney's PUD Overlay).
// Statewide backups (src/counties/spokane-backups.js, incident 2026-12-01): when the jurisdiction
// layer fails, city limits come from Census TIGERweb (jurisdictionBackup); when county zoning fails,
// the WA State Zoning Atlas is asked (countyZoningBackup). An answer holding either has a failed
// primary layer, so it is never cached; v5 entries (all layers answered) lack both keys and read as
// "no backup", so the version is unchanged.
export const SPOKANE_CACHE_PREFIX = 'https://acresx.internal/cache/spokane-intelligence/v5/';
const CACHE_TTL_SECONDS = 24 * 60 * 60;

// The jurisdiction layer (SCOUT/PermittingLookup/MapServer/0) and the city zoning layers are in
// spokane-cities.js.
const SPOKANE_GIS = {
  zoningBase: 'https://gismo.spokanecounty.org/arcgis/rest/services/SCOUT/ZoningLookup/MapServer',
  permitsLayer: 'https://gismo.spokanecounty.org/arcgis/rest/services/BPPublic/BPPublic/MapServer/5',
  scoutUrl: 'https://cp.spokanecounty.org/scout/propertyinformation/'
};

function normalizedField(attrs, candidates) {
  const keys = Object.keys(attrs || {});
  for (const candidate of candidates || []) {
    const wanted = candidate.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const key = keys.find(k => k.toUpperCase().replace(/[^A-Z0-9]/g, '') === wanted);
    if (key && attrs[key] != null && String(attrs[key]).trim()) {
      return { value: String(attrs[key]).trim(), field: key };
    }
  }
  return null;
}

function attrValue(attrs, candidates) {
  return normalizedField(attrs, candidates)?.value || '';
}

function geoJsonToEsriPolygon(geometry) {
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) {
    throw new Error('A parcel Polygon or MultiPolygon is required.');
  }

  return {
    rings: geometry.type === 'Polygon' ? geometry.coordinates : geometry.coordinates.flat(),
    spatialReference: { wkid: 4326 }
  };
}

async function queryOfficialLayer(layerUrl, { lat, lon, geometry, outFields = '*', where = '1=1', limit = 100, label = 'spokane-gis' } = {}) {
  const q = new URL(`${layerUrl.replace(/\/$/, '')}/query`);
  q.searchParams.set('f', 'json');
  q.searchParams.set('where', where);

  if (geometry) {
    q.searchParams.set('geometry', JSON.stringify(geoJsonToEsriPolygon(geometry)));
    q.searchParams.set('geometryType', 'esriGeometryPolygon');
  } else {
    q.searchParams.set('geometry', `${lon},${lat}`);
    q.searchParams.set('geometryType', 'esriGeometryPoint');
  }

  q.searchParams.set('inSR', '4326');
  q.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  q.searchParams.set('outFields', outFields);
  q.searchParams.set('returnGeometry', 'false');
  q.searchParams.set('resultRecordCount', String(limit));

  // Was one 20 s attempt; now 12 s + one retry at 8 s (body included). A long polygon query
  // goes as a form POST.
  const data = await upstreamJson(q, { timeoutMs: 12000, retryTimeoutMs: 8000, arcgis: true, label, agency: 'Spokane County GIS' });
  return data.features || [];
}

function permitRecord(attrs = {}) {
  const number = attrValue(attrs, ['PERMITNUM','PERMIT_NO','PERMITNUMBER','PERMIT_NUMBER','RECORDNO','RECORD_NO','CASE_NO','CASENO','APPLICATIONNO']);
  const type = attrValue(attrs, ['PERMITTYPE','PERMIT_TYPE','RECORDTYPE','RECORD_TYPE','WORKTYPE','WORK_TYPE','TYPE','DESCRIPTION']);
  const status = attrValue(attrs, ['STATUS','PERMITSTATUS','PERMIT_STATUS','RECORDSTATUS','RECORD_STATUS']);
  const address = attrValue(attrs, ['ADDRESS','SITEADDRESS','SITE_ADDRESS','SITUSADDRESS','SITUS_ADDRESS','LOCATION']);
  const issuedRaw = attrValue(attrs, ['ISSUEDDATE','ISSUED_DATE','ISSUED','DATEISSUED','DATE_ISSUED']);
  const appliedRaw = attrValue(attrs, ['APPLIEDDATE','APPLIED_DATE','APPLICATIONDATE','APPLICATION_DATE','FILEDATE','FILE_DATE']);
  const description = attrValue(attrs, ['WORKDESCRIPTION','WORK_DESCRIPTION','PROJECTDESCRIPTION','PROJECT_DESCRIPTION','DESCRIPTION','COMMENTS']);
  const url = attrValue(attrs, ['URL','LINK','PERMITURL','PERMIT_URL']);

  const dateValue = value => {
    if (!value) return '';
    const numeric = Number(value);
    const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
  };

  return {
    number,
    type: type || 'Permit record',
    status: status || 'Recorded',
    address,
    issuedDate: dateValue(issuedRaw),
    appliedDate: dateValue(appliedRaw),
    description,
    url
  };
}

// Likely approvals. Inside a city (or the air base) its own departments handle zoning, building,
// road-approach and critical-areas review, linked to the city page in spokane-cities.js ('' when
// no page was verified; the UI then shows no link). The health-district and state items are the
// same everywhere. Unincorporated land (and an unknown jurisdiction) keeps the county agencies.
function permitList(profile, city = null) {
  const local = !city
    ? { planning: profile.planningAgency, building: profile.planningAgency, road: profile.roadAgency, roads: 'a county or state road', zoningUrl: profile.zoningMapUrl, permitUrl: profile.permitUrl, planningUrl: profile.planningUrl }
    : city.federal
      ? { planning: city.name, building: city.name, road: city.name, roads: 'a base or state road', zoningUrl: '', permitUrl: '', planningUrl: '' }
      : { planning: `${city.name} planning / community development`, building: `${city.name} building / permit department`, road: `${city.name} public works / streets`, roads: 'a city or state road', zoningUrl: city.planningUrl || '', permitUrl: city.planningUrl || '', planningUrl: city.planningUrl || '' };
  return [
    { name: 'Land-use / zoning verification', agency: local.planning, status: 'Verify', reason: 'Confirm allowed use, setbacks, minimum lot size and overlays before design.', url: local.zoningUrl },
    { name: 'Building permit', agency: local.building, status: 'Likely', reason: 'Normally required for a new residence, shop or other permitted structure.', url: local.permitUrl },
    { name: 'On-site septic approval', agency: profile.healthAgency, status: 'Likely', reason: 'Needed when the parcel is not served by public sewer. Site and soil evaluation may be required.', url: profile.septicUrl },
    { name: 'Well notice / water review', agency: 'Washington Department of Ecology and local health authority', status: 'Possible', reason: 'Well construction, water availability and drinking-water requirements vary by project and location.', url: 'https://ecology.wa.gov/Water-Shorelines/Water-supply/Wells' },
    { name: 'Driveway / road approach permit', agency: local.road, status: 'Possible', reason: `Often required for a new or modified connection to ${local.roads}.`, url: local.planningUrl },
    { name: 'Critical-areas review', agency: local.planning, status: 'Possible', reason: 'Floodplain, wetlands, shorelines, steep slopes or habitat areas can trigger additional review.', url: local.planningUrl }
  ];
}

const COUNTY_ZONING_FIELDS = 'ZONECLASS,ZONEDESC,ZFILENUM,COMMENTS,URL,DevFileNum,DevURL';
const settle = promise => promise.then(value => ({ status: 'fulfilled', value: withoutPersonalFields(value) }), reason => ({ status: 'rejected', reason }));

// Unincorporated parcels: Spokane County SCOUT zoning, read across the parcel outline. The zone
// covering most of the parcel is reported; others covering 5% or more are listed in otherZones.
function countyZoning(zoningR, samples, decision, matchMethod) {
  const jurisdiction = jurisdictionNote(decision);
  const noMatch = note => ({ status: 'no_match', code: null, name: '', label: 'No mapped zoning result', note, url: SPOKANE_GIS.scoutUrl });
  // A failed lookup is not "no zoning here": say the map did not answer.
  if (zoningR.status !== 'fulfilled') {
    const message = zoningR.reason?.message || 'unavailable';
    return {
      status: 'unavailable', code: null, name: '', label: 'Spokane County zoning lookup unavailable',
      note: isHostBlocked(zoningR.reason)
        ? `${GISMO_UNAVAILABLE}: the Spokane County SCOUT zoning map did not answer, so this parcel's county zone is not known. Check SCOUT or Spokane County Building & Planning.${jurisdiction}`
        : `The Spokane County SCOUT zoning map did not answer (${message}), so this parcel's county zone is not known. Check SCOUT or Spokane County Building & Planning.${jurisdiction}`,
      url: SPOKANE_GIS.scoutUrl, sourceUrl: `${SPOKANE_GIS.zoningBase}/3`, error: message
    };
  }
  const covered = (zoningR.value || []).filter(s => s.key);
  const top = covered[0];
  if (!top) return noMatch(`The official Spokane County zoning layer returned no zoning ${matchMethod === 'parcel location' ? 'at the parcel location' : 'on this parcel'}.${jurisdiction}`);
  const zAttrs = top.attributes || {};
  const others = covered.slice(1).filter(s => s.share >= 0.05);
  const shareNote = samples.length > 1 ? coverageNote(top, others, 1 - covered.reduce((t, s) => t + s.share, 0), 'county zone') : '';
  return {
    status: 'gis_match',
    code: top.key,
    name: attrValue(zAttrs, ['ZONEDESC']),
    label: 'Official mapped zoning',
    note: `Mapped directly from Spokane County SCOUT zoning. Verify allowed uses, density, setbacks and overlays with Spokane County or the applicable city.${shareNote}${jurisdiction}`,
    url: SPOKANE_GIS.scoutUrl,
    sourceUrl: `${SPOKANE_GIS.zoningBase}/3`,
    sourceField: 'ZONECLASS',
    zoneFileNumber: attrValue(zAttrs, ['ZFILENUM']),
    developmentAgreement: attrValue(zAttrs, ['DevFileNum']),
    developmentAgreementUrl: attrValue(zAttrs, ['DevURL']),
    ...(others.length ? { otherZones: others.map(s => ({ code: s.key, share: s.share })) } : {})
  };
}

// Without the jurisdiction answer AcresX cannot tell city from county land, so only zoning
// degrades: no county zone is shown (it could be the wrong jurisdiction's), everything else stays.
function jurisdictionUnavailable(reason) {
  const message = reason?.message || 'unavailable';
  return {
    status: 'unavailable', code: null, name: '',
    label: 'Zoning lookup unavailable – jurisdiction unknown',
    note: `The Spokane County jurisdiction layer did not answer (${isHostBlocked(reason) ? GISMO_UNAVAILABLE : message}), so AcresX cannot tell whether city or Spokane County zoning applies to this parcel. Check with Spokane County Building & Planning or the city.`,
    url: SPOKANE_GIS.scoutUrl, sourceUrl: SPOKANE_JURISDICTIONS, error: message
  };
}

export async function getSpokaneCountyIntelligence(body, profile) {
  const lat = Number(body.lat);
  const lon = Number(body.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('Valid parcel coordinates are required for Spokane County intelligence.');

  const geometry = body.geometry || null;
  // Jurisdiction and zoning are read across the parcel outline (sampled), not at its center,
  // which can fall in a gap of the zoning map or on the wrong side of a city boundary.
  const rings = ringsFromGeometry(geometry);
  const where = { rings, lon, lat };
  const samples = rings ? samplePoints(rings) : [[lon, lat]];
  const matchMethod = rings ? 'parcel area (sampled)' : 'parcel location';

  const queryLayers = async () => {
    // County zoning is asked alongside the jurisdiction so an unincorporated parcel needs one
    // round trip; it is used only when the parcel is not inside a city.
    // Overlays (6 small layer queries) are asked alongside too; each settles on its own.
    const [jurisdiction, countyZoningR, comp, uga, permits, overlays] = await Promise.all([
      settle(queryJurisdictionShares(where, samples)),
      settle(layerShares(`${SPOKANE_GIS.zoningBase}/3`, where, samples, { outFields: COUNTY_ZONING_FIELDS, keyOf: a => attrValue(a, ['ZONECLASS']), agency: 'Spokane County GIS', label: 'spokane-zoning' })),
      settle(queryOfficialLayer(`${SPOKANE_GIS.zoningBase}/4`, { lat, lon, outFields: 'LANDUSECODE,LANDUSEDESC,COMMENTS,DevFileNum,DevURL', label: 'spokane-comp-plan' })),
      settle(queryOfficialLayer(`${SPOKANE_GIS.zoningBase}/2`, { lat, lon, outFields: 'NAME,TYPE', label: 'spokane-uga' })),
      settle(queryOfficialLayer(SPOKANE_GIS.permitsLayer, { lat, lon, geometry, outFields: '*', limit: 100, label: 'spokane-permits' })),
      queryOverlays(where, samples, settle)
    ]);
    // Statewide backups, only for a failed primary (asked together, after it): city limits from
    // Census TIGERweb, county zoning from the WA State Zoning Atlas.
    const failed = r => r.status !== 'fulfilled' && r.reason?.kind !== 'cancelled';
    const [jurisdictionBackup, countyZoningBackup] = await Promise.all([
      failed(jurisdiction) ? settle(queryJurisdictionBackupShares(where, samples)) : null,
      failed(countyZoningR) ? settle(queryAtlasCountyZoningShares(where, samples)) : null
    ]);
    const shares = jurisdiction.status === 'fulfilled' ? jurisdiction.value : jurisdictionBackup?.status === 'fulfilled' ? jurisdictionBackup.value : null;
    const city = shares ? decideJurisdiction(shares).city : null;
    const [cityZoningR, cityOverlays] = await Promise.all([
      city?.zoning ? settle(queryCityZoningShares(city, where, samples)) : null,
      queryCityOverlays(city, where, samples, settle)
    ]);
    return { jurisdiction, countyZoning: countyZoningR, cityZoning: cityZoningR, comp, uga, permits, overlays, cityOverlays, jurisdictionBackup, countyZoningBackup };
  };
  const layers = await cachedJson(
    SPOKANE_CACHE_PREFIX, { lat, lon, geometry }, CACHE_TTL_SECONDS, queryLayers,
    // A city zone from a backup layer (the city's server was down) is never cached, so the next
    // request asks the city's own layer again.
    { isValid: answer => Object.values(answer).flat().every(r => r === null || (r.status === 'fulfilled' && r.value?.source !== 'backup')) }
  );
  const { jurisdiction: jurisdictionR, countyZoning: zoningR, cityZoning: cityZoningR, comp: compR, uga: ugaR, permits: permitsR, overlays: overlaysR, cityOverlays: cityOverlaysR } = layers;

  const jurisdictionBackupR = layers.jurisdictionBackup || null;
  const countyZoningBackupR = layers.countyZoningBackup || null;

  // The county's jurisdiction layer first; Census TIGERweb city limits only when it failed.
  const jurisdictionFromBackup = jurisdictionR.status !== 'fulfilled' && jurisdictionBackupR?.status === 'fulfilled';
  const decision = jurisdictionR.status === 'fulfilled' ? decideJurisdiction(jurisdictionR.value)
    : jurisdictionFromBackup ? decideJurisdiction(jurisdictionBackupR.value) : null;
  const city = decision?.city || null;
  const cAttrs = compR.status === 'fulfilled' ? compR.value[0]?.attributes || {} : {};
  const uAttrs = ugaR.status === 'fulfilled' ? ugaR.value[0]?.attributes || {} : {};

  // County zoning: the SCOUT layer first; the WA Zoning Atlas only when it failed.
  const atlasZoning = !city && decision && zoningR.status !== 'fulfilled' && countyZoningBackupR?.status === 'fulfilled'
    ? atlasCountyZoning(countyZoningBackupR.value, samples, {
      jurisdictionNote: jurisdictionNote(decision), primarySourceUrl: `${SPOKANE_GIS.zoningBase}/3`,
      primaryError: zoningR.reason?.message || 'request failed', scoutUrl: SPOKANE_GIS.scoutUrl
    })
    : null;

  const jurisdictionName = !decision ? 'Jurisdiction unknown' : city ? city.name : profile.jurisdiction || 'Spokane County';
  const baseZoning = !decision ? jurisdictionUnavailable(jurisdictionR.reason)
    : city ? cityZoning(city, cityZoningR, samples, decision)
      : atlasZoning || countyZoning(zoningR, samples, decision, matchMethod);
  // City limits from the backup: said in the zoning note and marked on the block (additive keys).
  const zoning = jurisdictionFromBackup
    ? { ...baseZoning, note: `${baseZoning.note || ''}${JURISDICTION_BACKUP.note}`, jurisdictionSource: 'backup', jurisdictionSourceName: JURISDICTION_BACKUP.sourceName }
    : baseZoning;

  // Primary layers that did not answer, and the ones a statewide backup answered (additive; the
  // router sends no-store when either is non-empty, so a degraded answer is never edge-cached).
  const unavailableLayers = [
    ['jurisdiction', jurisdictionR], ['comprehensivePlan', compR], ['urbanGrowthArea', ugaR], ['permits', permitsR],
    ...(!city && decision ? [['countyZoning', zoningR]] : []), ...(city?.zoning && cityZoningR ? [['cityZoning', cityZoningR]] : [])
  ].filter(([, r]) => r && r.status !== 'fulfilled').map(([name]) => name);
  const backupLayers = [...(jurisdictionFromBackup ? ['jurisdiction'] : []), ...(atlasZoning ? ['countyZoning'] : [])];

  // County overlays, then the city's own (additive; never part of the score).
  const overlayFields = withCityOverlays(overlayResponse(overlaysR, city), city, cityOverlaysR);

  const permitHistory = permitsR.status === 'fulfilled'
    ? permitsR.value
        .map(feature => permitRecord(feature.attributes || {}))
        .filter((record, index, records) =>
          (record.number || record.type || record.description) &&
          records.findIndex(other => `${other.number}|${other.type}|${other.address}` === `${record.number}|${record.type}|${record.address}`) === index
        )
        .slice(0, 50)
    : [];

  return {
    available: true,
    county: 'Spokane',
    parcelId: body.parcelId || '',
    address: body.address || '',
    jurisdiction: jurisdictionName,
    countyStatus: 'official_adapter',
    source: 'Spokane County SCOUT / Building & Planning GIS',
    sourceUrl: SPOKANE_GIS.scoutUrl,
    zoning,
    comprehensivePlan: {
      available: Boolean(attrValue(cAttrs, ['LANDUSECODE','LANDUSEDESC'])),
      code: attrValue(cAttrs, ['LANDUSECODE']),
      name: attrValue(cAttrs, ['LANDUSEDESC']),
      developmentAgreement: attrValue(cAttrs, ['DevFileNum']),
      developmentAgreementUrl: attrValue(cAttrs, ['DevURL']),
      sourceUrl: `${SPOKANE_GIS.zoningBase}/4`,
      // Additive: a failed layer says so (no statewide backup holds the county comprehensive plan).
      ...(compR.status !== 'fulfilled' ? { status: 'unavailable', error: gismoErrorText(compR.reason) } : {})
    },
    urbanGrowthArea: {
      intersects: Boolean(Object.keys(uAttrs).length),
      name: attrValue(uAttrs, ['NAME']),
      type: attrValue(uAttrs, ['TYPE']),
      sourceUrl: `${SPOKANE_GIS.zoningBase}/2`,
      // Additive: intersects stays false when the layer failed, so the page reads status first.
      ...(ugaR.status !== 'fulfilled' ? { status: 'unavailable', error: gismoErrorText(ugaR.reason) } : {})
    },
    permitJurisdiction: {
      name: jurisdictionName,
      attributes: decision?.attributes || {},
      sourceUrl: jurisdictionFromBackup ? JURISDICTION_BACKUP.sourceUrl : SPOKANE_JURISDICTIONS,
      ...(jurisdictionFromBackup ? { source: 'backup', sourceName: JURISDICTION_BACKUP.sourceName, sourceAsOf: JURISDICTION_BACKUP.sourceAsOf, primarySourceUrl: SPOKANE_JURISDICTIONS } : {})
    },
    // How jurisdiction and zoning were read (additive): sampled across the parcel outline or at
    // one point, and how much of the parcel the deciding jurisdiction covers.
    zoningMatch: {
      method: matchMethod,
      ...(decision ? { jurisdictionShare: decision.share, otherJurisdictions: decision.others } : { jurisdictionError: jurisdictionR.reason?.message || 'unavailable' }),
      ...(jurisdictionFromBackup ? { jurisdictionSource: 'backup', jurisdictionSourceName: JURISDICTION_BACKUP.sourceName, jurisdictionError: jurisdictionR.reason?.message || 'unavailable' } : {}),
      // Only when something failed, so an answer where every layer answered is unchanged.
      ...(unavailableLayers.length ? { unavailableLayers } : {}),
      ...(backupLayers.length ? { backupLayers } : {})
    },
    // Critical areas, shoreline and airport overlays, plus city overlays such as Cheney's PUD
    // Overlay (additive; never part of the score).
    ...overlayFields,
    permitHistory,
    permitHistoryStatus: permitsR.status === 'fulfilled' ? (permitHistory.length ? 'found' : 'none') : 'unavailable',
    permitHistoryError: permitsR.status === 'rejected'
      ? (isHostBlocked(permitsR.reason) ? `${GISMO_UNAVAILABLE} (SCOUT or Building & Planning lists permit history).` : permitsR.reason?.message || 'Permit service unavailable')
      : '',
    agencies: profile,
    permits: permitList(profile, city)
  };
}
