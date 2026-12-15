// Idaho existing-well match for /api/existing-well (state ID, every county): is there a recorded
// well on this parcel? Owner request 2026-12-15 (Kootenai 0J4290010040: the map shows a well
// inside the parcel, the report had no match).
//
// Wells: IDWR Wells FeatureServer/0 (src/states/idaho/wells.js), the statewide well-log and
// drilling-permit database, read across the parcel outline plus a 500 m pad. No parcel number
// field (fields checked live 2026-12-15: WellID, PermitID, MetalTagNumber, ConstructionDate,
// Owner, AppType (always null), WellUse, CountyName, Township/Range/Section/Quarter/QQ/QQQ,
// WellAddress, Lot, Block, subdivision, ProductionRate, StaticWaterLevel, CasingDepth,
// TotalDepth, DataSource, WellDocs, Latitude, Longitude). No status or decommission field.
//
// How a point was located matters (`DataSource`, statewide counts 2026-12-15):
//   GPS, GPS - Manually Entered, GPS - Downloaded, Survey         -> precise (30 m)
//   Digitized, Parcel, Geocoded                                   -> precise (60 m)
//   QQQ / WMIS QQQ Crossover   the centre of a 10-acre tract      -> tract
//   QQ / WMIS QQ Crossover     the centre of a 40-acre tract      -> tract (57% of records)
//   Q                          the centre of a 160-acre quarter   -> tract
//   Section                    the section centre                 -> never on the parcel
//   Online Claim(s), (none)                                       -> unknown
// Location rules are Montana's (src/services/existing-well-montana.js locate()): a precise point
// inside the parcel, or a tract that lies (>= 90%) inside it, puts the well on the parcel. A QQ
// centre that happens to fall inside a 7-acre parcel does not.
//
// Which records are water wells (`WellUse`, statewide values 2026-12-15): see IDAHO_* below.
// Monitoring, test, injection, heat-pump, cathodic-protection, dewatering, exploration ... records
// are left on IDWR's server (where clause) and dropped again here. Records with no use (54%,
// mostly pre-2000 logs) are kept as 'unknown', never ahead of a typed water well.
//
// Owner name (owner direction 2026-12-15, internal only): Kootenai's parcel owner (county
// Ownership_Display layer, `Name`, a separate narrow query made here only) is compared with the
// IDWR record's `Owner`. Neither name is returned, logged or cached; the answer carries only
// ownerChecked / ownerMatch / partialOwnerMatch / ownerSimilarity. map.kcgov.us often refuses
// Cloudflare, so the owner query is one short attempt; without it location decides alone.
// Other Idaho counties have no owner source (the statewide and IDWR parcel layers carry no
// Kootenai owners, and IDWR's parcel layer "cannot be shared outside IDWR"), so ownerChecked is
// false there.
// Address: the IDWR WellAddress (requested for the comparison only, never returned) against the
// parcel's situs address from the request.
//
// The answer has the Montana shape (status, label, confidence, score, summary, match.evidence with
// onParcel, sourceStatus). score is capped at 54 unless the well is on the parcel, so the existing
// `score >= 55` readers (public/ui-polish.js) agree with onParcel.

import { json } from '../shared/http.js';
import { upstreamJson } from '../shared/upstream.js';
import { projector, polygonsXY, locate, tractPrecision, ownerSignal, envelopeFor } from './existing-well-montana.js';
import { KC_PARCEL_LAYER } from '../counties/kootenai-parcels.js';

export const IDWR_WELLS = 'https://gis.idwr.idaho.gov/hosting/rest/services/Groundwater/Wells/FeatureServer/0';
const SOURCE_TIMEOUTS = { timeoutMs: 8000, retryTimeoutMs: 5000 };
// One short attempt: map.kcgov.us often refuses Cloudflare (src/counties/kootenai-address.js).
const OWNER_TIMEOUTS = { timeoutMs: 4000, retries: 0 };
const MAX_RECORDS = 1000;
const FT_PER_M = 3.28084;

// WellUse values (IDWR statewide, 2026-12-15). Lower-case, exact.
export const IDAHO_NON_WATER_USES = Object.freeze([
  'monitoring', 'test', 'injection', 'cathodic protection', 'closed loop heat pump', 'closed-loop heat exchange',
  'ground source heat pump', 'heat pump', 'heating', 'cooling', 'geothermal', 'dewatering', 'air-sparge',
  'exploration', 'experimental', 'mining', 'water quality improvement', 'power'
]);
export const IDAHO_WATER_USES = Object.freeze([
  'domestic', 'domestic-single residence', 'domestic-multiple residence', 'domestic-multiple individual',
  'domestic-multiple individual users', 'domestic-public water supply', 'domestic-livestock', 'multiple residence',
  'multiple individual users', 'irrigation', 'municipal', 'public water supply', 'commercial', 'industrial',
  'stockwater', 'livestock', 'fire protection', 'fish propagation', 'recreation', 'wildlife', 'aesthetic'
]);
// Records whose use is unknown or not a non-water use; IDWR's SQL keeps NULL only via IS NULL.
export const IDAHO_WELL_WHERE = `WellUse IS NULL OR UPPER(WellUse) NOT IN (${IDAHO_NON_WATER_USES.map(v => `'${v.toUpperCase()}'`).join(', ')})`;

// 'water', 'other' (not a water-supply well) or 'unknown' (no use, 'Other', or a new value).
export function idahoWellKind(use) {
  const u = String(use ?? '').trim().toLowerCase();
  if (!u) return 'unknown';
  if (IDAHO_NON_WATER_USES.includes(u)) return 'other';
  if (IDAHO_WATER_USES.includes(u) || u.startsWith('domestic')) return 'water';
  return 'unknown';
}

export function idwrPrecision(dataSource) {
  const m = String(dataSource || '').trim().toUpperCase();
  if (/GPS|SURVEY/.test(m)) return { kind: 'precise', method: m, radiusM: 30 };
  if (m === 'DIGITIZED' || m === 'PARCEL' || m === 'GEOCODED') return { kind: 'precise', method: m, radiusM: 60 };
  if (/(^|\s)QQQ(\s|$)/.test(m)) return tractPrecision(m, 3);
  if (/(^|\s)QQ(\s|$)/.test(m)) return tractPrecision(m, 2);
  if (m === 'Q') return tractPrecision(m, 1);
  if (m === 'SECTION') return tractPrecision(m, 0);
  return { kind: 'unknown', method: m || 'UNKNOWN' };
}

const compact = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const number = value => { const n = Number(value); return value != null && value !== '' && Number.isFinite(n) ? n : null; };
const sql = value => String(value ?? '').replaceAll("'", "''");
const settle = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
const isoDate = value => { const n = number(value); const d = n != null ? new Date(n) : null; return d && Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null; };
function normAddress(value) {
  return String(value || '').toUpperCase().split(',')[0]
    .replace(/\b(STREET)\b/g, 'ST').replace(/\b(ROAD)\b/g, 'RD').replace(/\b(AVENUE)\b/g, 'AVE').replace(/\b(DRIVE)\b/g, 'DR').replace(/\b(LANE)\b/g, 'LN').replace(/\b(HIGHWAY)\b/g, 'HWY')
    .replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
// Same street number and street (null when either side has no address).
function addressSignal(site, wellAddress) {
  const a = normAddress(site), b = normAddress(wellAddress);
  if (!a || !b || !/^\d/.test(a) || !/^\d/.test(b)) return null;
  return a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
}
function idwrRecordUrl(value) {
  try { const u = new URL(String(value || '')); return u.protocol === 'https:' && /(^|\.)idwr\.idaho\.gov$/i.test(u.hostname) ? u.href : ''; } catch { return ''; }
}

async function queryIdwrWells(envelope) {
  const url = new URL(`${IDWR_WELLS}/query`);
  url.searchParams.set('where', IDAHO_WELL_WHERE);
  url.searchParams.set('geometry', JSON.stringify(envelope));
  url.searchParams.set('geometryType', 'esriGeometryEnvelope');
  url.searchParams.set('inSR', '4326');
  url.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  url.searchParams.set('outSR', '4326');
  url.searchParams.set('returnGeometry', 'true');
  // Owner and WellAddress: compared here only, never returned.
  url.searchParams.set('outFields', 'WellID,PermitID,MetalTagNumber,ConstructionDate,WellUse,CountyName,TotalDepth,StaticWaterLevel,ProductionRate,DataSource,WellDocs,Owner,WellAddress');
  url.searchParams.set('resultRecordCount', String(MAX_RECORDS));
  url.searchParams.set('f', 'json');
  const data = await upstreamJson(url, { ...SOURCE_TIMEOUTS, arcgis: true, label: 'idwr-existing-well', agency: 'Idaho well service', arcgisMessage: 'Idaho well search failed' });
  return data.features || [];
}

// Kootenai parcel owner (Ownership_Display `Name`), for the comparison only. Never cached or returned.
async function queryKootenaiOwner(parcelId) {
  const id = compact(parcelId);
  if (!id) return '';
  const url = new URL(`${KC_PARCEL_LAYER}/query`);
  url.searchParams.set('where', `PIN='${sql(id)}'`);
  url.searchParams.set('outFields', 'PIN,Name');
  url.searchParams.set('returnGeometry', 'false');
  url.searchParams.set('resultRecordCount', '5');
  url.searchParams.set('f', 'json');
  const data = await upstreamJson(url, { ...OWNER_TIMEOUTS, arcgis: true, label: 'kootenai-owner-well-match', agency: 'Kootenai County parcel layer', arcgisMessage: 'Kootenai owner lookup failed' });
  const row = (data.features || []).find(f => compact(f.attributes?.PIN) === id);
  return String(row?.attributes?.Name || '').trim();
}

function scoreRecord({ loc, precision, owner, addressMatch }) {
  const linked = owner.match || addressMatch === true;
  const onParcel = Boolean(loc.located || (linked && loc.near && precision.kind === 'precise'));
  let score = 0;
  if (loc.located) score += precision.kind === 'precise' ? 70 : 65;
  else if (loc.near) score += precision.kind === 'precise' ? 45 : precision.kind === 'tract' ? 30 : 20;
  else if (loc.sectionOnly) score += 10;
  if (owner.match) score += 25; else if (owner.partial) score += 12;
  if (addressMatch === true) score += 25;
  score = Math.min(100, score);
  if (!onParcel) score = Math.min(54, score);
  const confidence = onParcel
    ? (owner.match || addressMatch === true || precision.kind === 'precise' || (precision.kind === 'tract' && precision.tractAcres <= 10) ? 'High' : 'Moderate')
    : score >= 50 ? 'Moderate' : 'Low';
  return { onParcel, score, confidence };
}

const KIND_RANK = { water: 1, unknown: 0 };

export function idahoCandidates(features, ctx) {
  const out = [];
  for (const feature of features) {
    const a = feature.attributes || {}, g = feature.geometry || {};
    const kind = idahoWellKind(a.WellUse);
    if (kind === 'other') continue;
    const lon = number(g.x), lat = number(g.y);
    if (lon == null || lat == null) continue;
    const precision = idwrPrecision(a.DataSource);
    const loc = locate([lon, lat], precision, ctx.polys, ctx.proj);
    const owner = ownerSignal(ctx.owner, a.Owner);
    const addressMatch = addressSignal(ctx.siteAddress, a.WellAddress);
    const s = scoreRecord({ loc, precision, owner, addressMatch });
    const id = a.WellID != null ? String(a.WellID) : '';
    const depth = number(a.TotalDepth), completed = isoDate(a.ConstructionDate), swl = number(a.StaticWaterLevel), flow = number(a.ProductionRate);
    out.push({
      source: 'idwr', id, wellId: id, permitId: a.PermitID != null ? String(a.PermitID) : '',
      wellTag: String(a.MetalTagNumber || '').trim() || (id ? `IDWR ${id}` : ''), parcelNumber: '',
      completedDepth: depth != null && depth > 0 ? depth : null,
      completionDate: completed, completionYear: completed ? Number(completed.slice(0, 4)) : null,
      staticWaterLevelFt: swl != null && swl > 0 ? swl : null, flowRateGPM: flow != null && flow > 0 ? flow : null,
      wellUse: String(a.WellUse || ''), wellType: String(a.WellUse || ''), waterSupplyWell: kind === 'water' ? true : null,
      locationMethod: precision.method, locationPrecision: { kind: precision.kind, tractAcres: precision.tractAcres ?? null },
      latitude: lat, longitude: lon, recordUrl: idwrRecordUrl(a.WellDocs),
      evidence: {
        source: 'idwr', onParcel: s.onParcel, parcelMatch: false,
        insideParcel: Boolean(loc.located), pointInParcel: Boolean(loc.pointInParcel), nearParcel: Boolean(loc.near),
        sectionCentreOnly: Boolean(loc.sectionOnly),
        distanceToParcelFt: loc.distanceM == null ? null : Math.round(loc.distanceM * FT_PER_M),
        tractShareInParcel: loc.tractShare == null ? null : Math.round(loc.tractShare * 100) / 100,
        ownerChecked: owner.checked, ownerMatch: owner.match, partialOwnerMatch: owner.partial, ownerSimilarity: Math.round(owner.similarity * 100),
        addressMatch
      },
      score: s.score, confidence: s.confidence, _kind: kind
    });
  }
  out.sort((x, y) => y.score - x.score || KIND_RANK[y._kind] - KIND_RANK[x._kind] || (x.evidence.distanceToParcelFt ?? 1e9) - (y.evidence.distanceToParcelFt ?? 1e9));
  return out.map(({ _kind, ...c }) => c);
}

function statusOf(c) {
  if (!c) return 'no_match';
  if (c.evidence.onParcel) return 'strong_match';
  if (c.score >= 50) return 'likely_match';
  if (c.evidence.nearParcel || c.score >= 25) return 'possible_match';
  return 'no_match';
}
const LABELS = { strong_match: 'Recorded well on this parcel', likely_match: 'Possible well record near this parcel', possible_match: 'Possible well record near this parcel', no_match: 'No existing well match found' };
function summaryLine(status, m) {
  if (status === 'strong_match') {
    const parts = [`IDWR well #${m.wellId}`];
    if (m.completedDepth) parts.push(`${Math.round(m.completedDepth)} ft`);
    if (m.completionYear) parts.push(String(m.completionYear));
    return `Recorded well on this parcel (${parts.join(', ')})`;
  }
  if (status === 'likely_match') return 'Possible well record near this parcel (moderate confidence)';
  if (status === 'possible_match') return 'Possible well record near this parcel (low confidence)';
  return 'No recorded well matched to this parcel';
}

const SOURCES = {
  wells: 'Idaho Department of Water Resources well records',
  assessor: 'Kootenai County parcel layer (owner compared, never shown)'
};
const METHODOLOGY = 'Matches Idaho Department of Water Resources well records to the parcel by mapped location (GPS and digitized points; quarter-quarter and smaller tracts only when the whole tract lies in the parcel, never a section-centre point), proximity to the parcel boundary, the well address against the site address, and the current owner name where the county provides it (compared, never shown). IDWR records have no parcel number. Monitoring, test, injection and heat-pump records are excluded.';
const CAUTION = 'Well records are historical and mapped locations can be approximate. A match is screening evidence, not proof that a well is currently usable or legally serving the parcel; verify with the Idaho Department of Water Resources and the well owner.';

export async function handleIdahoExistingWell(body, county) {
  if (!body?.parcelId || !body?.geometry) return json({ error: 'parcelId and geometry are required.' }, 400, 'no-store');
  const proj = projector(body.geometry);
  const polys = proj ? polygonsXY(body.geometry, proj) : [];
  if (!proj || !polys.length) return json({ error: 'A parcel polygon is required.' }, 400, 'no-store');
  const kootenai = /^kootenai$/i.test(county);
  const siteAddress = String(body.address || '').slice(0, 200);
  const base = { county: county || '', state: 'ID', parcelId: String(body.parcelId), siteAddress };
  const [wells, owner] = await Promise.all([
    settle(queryIdwrWells(envelopeFor(proj))),
    kootenai ? settle(queryKootenaiOwner(body.parcelId)) : Promise.resolve({ ok: true, value: '', skipped: true })
  ]);
  const sourceStatus = { wells: wells.ok ? 'ok' : 'unavailable', assessor: owner.skipped ? 'not_available' : owner.ok ? (owner.value ? 'checked' : 'not_found') : 'unavailable' };
  const sources = kootenai ? SOURCES : { wells: SOURCES.wells };
  if (!wells.ok) {
    return json({ available: false, status: 'unavailable', label: 'Well-record screening unavailable: the Idaho well service did not answer', confidence: 'Low', ...base, sourceStatus, sources }, 200, 'no-store');
  }
  const candidates = idahoCandidates(wells.value, { proj, polys, owner: owner.ok ? owner.value : '', siteAddress });
  const best = candidates[0] || null;
  const status = statusOf(best);
  const match = status === 'no_match' ? null : best;
  const partial = kootenai && !owner.ok;
  return json({
    available: true, ...base, sourceStatus, partial,
    status, label: LABELS[status], confidence: match ? match.confidence : 'Low',
    summary: summaryLine(status, match),
    score: match?.score || 0, match, candidateCount: candidates.length,
    methodology: METHODOLOGY, caution: CAUTION, sources
  }, 200, partial ? 'no-store' : 'public, max-age=300, s-maxage=900');
}
