import { json } from '../shared/http.js';
import { upstreamJson } from '../shared/upstream.js';
import { nameSimilarity } from '../shared/owner-match.js';
import { handleMontanaExistingWell } from './existing-well-montana.js';
import { handleIdahoExistingWell } from './existing-well-idaho.js';
import { STEVENS_ASSESSOR } from '../counties/stevens-assessor.js';
import { ECOLOGY_WELLS, WA_WELL_WHERE, usableWashingtonWell, waterSupplyWellFlag } from '../states/washington/wells.js';

const SPOKANE_ASSESSOR = 'https://gismo.spokanecounty.org/arcgis/rest/services/Assessor/SCOUTSimple/MapServer/0/query';
// Timeouts (first attempt + one retry, body included) keep the old single-attempt worst case:
// assessor was 15 s per query, Ecology 20 s.
const ASSESSOR_TIMEOUTS = { timeoutMs: 9000, retryTimeoutMs: 6000 };
const ECOLOGY_TIMEOUTS = { timeoutMs: 12000, retryTimeoutMs: 8000 };
// Owner names (owner decision, 2026-10-29): the assessor owner/taxpayer name and the well
// record's OwnerName are still requested, because matching them is one of the well-match
// signals (+25 for a match, +12 for a partial one), but they are compared here only and never
// returned: the answer has no currentOwner and no ownerName per well, only the derived
// evidence (ownerMatch, partialOwnerMatch, ownerSimilarity). The well record's WellAddress is
// the same: requested and compared with the assessor site address here (addressMatch), never
// returned (a well's street address identifies its owner's home; 2026-11-18). ProjectName (often
// the owner's surname) is neither requested nor returned; nothing in the match used it.

function normParcel(value) { return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function normAddress(value) { return String(value || '').toUpperCase().replace(/\b(STREET|ST)\b/g, 'ST').replace(/\b(ROAD|RD)\b/g, 'RD').replace(/\b(AVENUE|AVE)\b/g, 'AVE').replace(/\b(DRIVE|DR)\b/g, 'DR').replace(/\b(LANE|LN)\b/g, 'LN').replace(/\b(HIGHWAY|HWY)\b/g, 'HWY').replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim(); }

function pointInRing(point, ring) {
  const [x, y] = point; let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = Number(ring[i][0]), yi = Number(ring[i][1]), xj = Number(ring[j][0]), yj = Number(ring[j][1]);
    const intersect = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) || Number.EPSILON) + xi); if (intersect) inside = !inside;
  }
  return inside;
}
function pointInGeometry(point, geometry) {
  if (!geometry?.coordinates) return false;
  if (geometry.type === 'Polygon') return pointInRing(point, geometry.coordinates[0] || []);
  if (geometry.type === 'MultiPolygon') return geometry.coordinates.some(poly => pointInRing(point, poly[0] || []));
  return false;
}
function bounds(geometry) {
  const pts = []; const walk = value => Array.isArray(value?.[0]) ? value.forEach(walk) : pts.push(value); walk(geometry?.coordinates || []);
  const xs = pts.map(p => Number(p[0])).filter(Number.isFinite), ys = pts.map(p => Number(p[1])).filter(Number.isFinite); if (!xs.length || !ys.length) throw new Error('Parcel geometry is required.');
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}
function feetXY(coord, latRef) {
  const lon = Number(coord[0]), lat = Number(coord[1]);
  return [lon * 364000 * Math.cos(latRef * Math.PI / 180), lat * 364000];
}
function pointSegmentDistanceFt(point, a, b) {
  const latRef = Number(point[1]); const [px, py] = feetXY(point, latRef), [ax, ay] = feetXY(a, latRef), [bx, by] = feetXY(b, latRef);
  const dx = bx - ax, dy = by - ay; const denom = dx * dx + dy * dy; const t = denom ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / denom)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function distanceToParcelFt(point, geometry) {
  if (pointInGeometry(point, geometry)) return 0;
  const polygons = geometry?.type === 'Polygon' ? [geometry.coordinates] : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
  let best = Infinity;
  for (const poly of polygons) for (const ring of poly || []) for (let i = 1; i < ring.length; i++) best = Math.min(best, pointSegmentDistanceFt(point, ring[i - 1], ring[i]));
  return Number.isFinite(best) ? Math.round(best) : null;
}

async function queryAssessor(parcelId) {
  const raw = String(parcelId || '').trim().replaceAll("'", "''"), normalized = normParcel(parcelId);
  const makeUrl = where => { const url = new URL(SPOKANE_ASSESSOR); url.searchParams.set('f', 'json'); url.searchParams.set('where', where); url.searchParams.set('outFields', 'PID_NUM,owner_name,taxpayer_name,site_address,site_city,site_state,site_zip'); url.searchParams.set('returnGeometry', 'false'); return url; };
  // As before, an HTTP error or ArcGIS error body counts as "no assessor record" (the well
  // search still runs); timeouts and network errors reject.
  const assessorFeatures = async where => {
    try {
      const data = await upstreamJson(makeUrl(where), { ...ASSESSOR_TIMEOUTS, arcgis: true, label: 'spokane-assessor-owner', agency: 'Spokane County Assessor' });
      return data.features || [];
    } catch (error) {
      if (error.kind === 'http' || error.kind === 'arcgis') return [];
      throw error;
    }
  };
  let features = await assessorFeatures(`PID_NUM='${raw}'`);
  if (!features.length && normalized) { features = (await assessorFeatures(`PID_NUM LIKE '%${normalized.replaceAll("'", "''")}%'`)).filter(f => normParcel(f.attributes?.PID_NUM) === normalized); }
  const attrs = features[0]?.attributes || {};
  return { parcelId: attrs.PID_NUM || parcelId || '', ownerName: attrs.owner_name || attrs.taxpayer_name || '', taxpayerName: attrs.taxpayer_name || '', siteAddress: [attrs.site_address, attrs.site_city, attrs.site_state, attrs.site_zip].filter(Boolean).join(', ') };
}

// Water-supply well reports and reports with no type only (src/states/washington/wells.js): a
// geotechnical boring, sampling hole, monitoring well or decommissioning record on the parcel is
// not an existing well (2026-12-09; the old where clause, WellProjectType <> 'Decommission',
// matched no record).
async function queryNearbyWells(geometry) {
  const b = bounds(geometry), latMid = (b.minY + b.maxY) / 2, padLat = 0.006, padLon = 0.006 / Math.max(0.35, Math.cos(latMid * Math.PI / 180));
  const envelope = { xmin: b.minX - padLon, ymin: b.minY - padLat, xmax: b.maxX + padLon, ymax: b.maxY + padLat, spatialReference: { wkid: 4326 } };
  const url = new URL(ECOLOGY_WELLS); url.searchParams.set('f', 'geojson'); url.searchParams.set('where', WA_WELL_WHERE); url.searchParams.set('geometry', JSON.stringify(envelope)); url.searchParams.set('geometryType', 'esriGeometryEnvelope'); url.searchParams.set('inSR', '4326'); url.searchParams.set('spatialRel', 'esriSpatialRelIntersects'); url.searchParams.set('outSR', '4326'); url.searchParams.set('returnGeometry', 'true'); url.searchParams.set('outFields', 'ID,WellTagNr,OwnerName,WellAddress,ParcelNumber,CompletedDepth,WorkCompletionDate,WellProjectType,WellSubType,DrillerLicenseNumber,FlowRateGPM'); url.searchParams.set('resultRecordCount', '1000');
  const data = await upstreamJson(url, { ...ECOLOGY_TIMEOUTS, arcgis: true, label: 'wa-ecology-wells', agency: 'Washington Ecology well service', arcgisMessage: 'Washington Ecology well lookup failed' });
  return (data.features || []).filter(f => usableWashingtonWell(f?.properties));
}

function scoreWell(well, assessor, parcelId, geometry, parcelKey = normParcel) {
  const p = well.properties || {}, coords = well.geometry?.coordinates || [], validPoint = Number.isFinite(Number(coords[0])) && Number.isFinite(Number(coords[1]));
  const point = validPoint ? [Number(coords[0]), Number(coords[1])] : null; const distanceFt = point ? distanceToParcelFt(point, geometry) : null; const insideParcel = distanceFt === 0;
  const parcelMatch = Boolean(p.ParcelNumber && parcelKey(p.ParcelNumber) && parcelKey(p.ParcelNumber) === parcelKey(parcelId)); const ownerScore = nameSimilarity(assessor.ownerName, p.OwnerName); const ownerMatch = ownerScore >= 0.55; const partialOwnerMatch = ownerScore >= 0.34;
  const site = normAddress(assessor.siteAddress), wellAddress = normAddress(p.WellAddress); const addressMatch = Boolean(site && wellAddress && (site.includes(wellAddress) || wellAddress.includes(site)));
  const near150 = Number.isFinite(distanceFt) && distanceFt > 0 && distanceFt <= 150; const near300 = Number.isFinite(distanceFt) && distanceFt > 150 && distanceFt <= 300;
  let score = 0; if (parcelMatch) score += 80; if (insideParcel) score += 70; else if (near150) score += 45; else if (near300) score += 30; if (ownerMatch) score += 25; else if (partialOwnerMatch) score += 12; if (addressMatch) score += 25; score = Math.min(score, 100);
  return { id: p.ID || null, wellTag: p.WellTagNr || '', parcelNumber: p.ParcelNumber || '', completedDepth: p.CompletedDepth || null, completionDate: p.WorkCompletionDate || null, wellType: p.WellSubType || p.WellProjectType || '', waterSupplyWell: waterSupplyWellFlag(p), drillerLicenseNumber: p.DrillerLicenseNumber || '', flowRateGPM: p.FlowRateGPM ?? null, latitude: Number(coords[1]) || null, longitude: Number(coords[0]) || null, evidence: { parcelMatch, insideParcel, nearParcel: near150 || near300, distanceToParcelFt: distanceFt, ownerMatch, partialOwnerMatch, addressMatch, ownerSimilarity: Math.round(ownerScore * 100) }, score };
}
function classify(best) {
  if (!best) return { status: 'no_match', label: 'No existing well match found', confidence: 'Low' };
  const e = best.evidence || {};
  if (e.parcelMatch || e.insideParcel || best.score >= 85) return { status: 'strong_match', label: 'Likely existing well', confidence: 'High' };
  if ((e.nearParcel && (e.ownerMatch || e.addressMatch)) || best.score >= 55) return { status: 'likely_match', label: 'Possible existing well', confidence: 'Moderate' };
  if (e.nearParcel || best.score >= 30) return { status: 'possible_match', label: 'Possible well association', confidence: 'Low' };
  return { status: 'no_match', label: 'No existing well match found', confidence: 'Low' };
}

export async function handleExistingWell(request) {
  const body = await request.json(), state = String(body.state || 'WA').toUpperCase(), county = String(body.county || '').replace(/\s+County$/i, '').trim();
  // Montana (every county): GWIC well logs + DNRC groundwater rights, src/services/existing-well-montana.js.
  if (state === 'MT') return handleMontanaExistingWell(body, county);
  // Idaho (every county; owner comparison in Kootenai): IDWR well records, src/services/existing-well-idaho.js.
  if (state === 'ID') return handleIdahoExistingWell(body, county);
  if (state === 'WA' && /^stevens$/i.test(county)) return handleStevensExistingWell(body);
  if (state !== 'WA' || !/^spokane$/i.test(county)) return json({ available: false, status: 'not_supported', label: 'Existing-well matching is not configured for this county yet.' }, 200, 'no-store');
  if (!body.parcelId || !body.geometry) return json({ error: 'parcelId and geometry are required.' }, 400, 'no-store');
  const [assessor, wells] = await Promise.all([queryAssessor(body.parcelId), queryNearbyWells(body.geometry)]);
  const candidates = wells.map(well => scoreWell(well, assessor, body.parcelId, body.geometry)).sort((a, b) => b.score - a.score); const best = candidates[0] || null; const result = classify(best); const matched = result.status !== 'no_match';
  return json({ available: true, county: 'Spokane', state: 'WA', parcelId: assessor.parcelId || body.parcelId, siteAddress: assessor.siteAddress || body.address || '', ...result, score: best?.score || 0, match: matched ? best : null, candidateCount: candidates.length, methodology: 'Matches Washington Ecology well records to the current Spokane County assessor parcel using parcel number, mapped location, proximity to the parcel boundary, owner name, and site address.', caution: 'Well records are historical and mapped locations can be approximate. A match is screening evidence, not proof that a well is currently usable or legally serving the parcel.', sources: { assessor: 'Spokane County Assessor SCOUT', wells: 'Washington Department of Ecology Well Reports' } }, 200, 'public, max-age=300, s-maxage=900');
}

// ---- Stevens County, WA (2026-12-15): the same Ecology well reports, filter and scoring as
// Spokane, with the Stevens assessor (RealPropertyParcels_Public, src/counties/stevens-assessor.js)
// for the owner name and site address. Differences from Spokane:
// - Parcel numbers: Stevens PARCELN is 7 digits with leading zeros (0434801); Ecology well
//   reports write it with or without them ('434400' for 0434400), so both sides are compared as
//   digits without leading zeros.
// - The owner name (file_as_na) is requested by this narrow query only, compared here and never
//   returned (owner direction 2026-12-15; the Stevens assessor adapter itself never requests it).
// - Either upstream may fail: no Ecology answer -> status 'unavailable' (only this layer); no
//   assessor answer -> matched on location, parcel number and the request's site address.
// - Like Montana and Idaho, the answer says evidence.onParcel (a parcel-number match, a mapped
//   point inside the parcel, or an owner/address match within 150 ft) and has a summary line;
//   score is capped at 54 unless the well is on the parcel.
const STEVENS_TIMEOUTS = { timeoutMs: 6000, retryTimeoutMs: 4000 };
const stevensParcelKey = value => String(value || '').replace(/[^0-9]/g, '').replace(/^0+/, '');
const settle = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));

async function queryStevensAssessor(parcelId) {
  const digits = String(parcelId || '').replace(/[^0-9]/g, '');
  if (!digits || digits.length > 7) return null;
  const parcel = digits.padStart(7, '0');
  const url = new URL(`${STEVENS_ASSESSOR}/query`);
  url.searchParams.set('where', `PARCELN='${parcel}'`);
  // file_as_na (the owner): compared here only, never returned.
  url.searchParams.set('outFields', 'PARCELN,file_as_na,situs_disp');
  url.searchParams.set('returnGeometry', 'false');
  url.searchParams.set('resultRecordCount', '5');
  url.searchParams.set('f', 'json');
  const data = await upstreamJson(url, { ...STEVENS_TIMEOUTS, arcgis: true, label: 'stevens-assessor-well-match', agency: 'Stevens County Assessor', arcgisMessage: 'Stevens assessor owner lookup failed' });
  const attrs = (data.features || []).find(f => String(f.attributes?.PARCELN || '').trim() === parcel)?.attributes;
  if (!attrs) return null;
  const [street = ''] = String(attrs.situs_disp ?? '').split(/\r?\n/);
  return { parcelId: parcel, ownerName: String(attrs.file_as_na || '').trim(), siteAddress: street.replace(/\s+/g, ' ').trim() };
}

function stevensSummary(status, m) {
  if (status === 'strong_match') {
    const parts = [m.wellTag ? `Ecology well tag ${m.wellTag}` : `Ecology well report ${m.id}`];
    const depth = Number(m.completedDepth);
    if (Number.isFinite(depth) && depth > 0) parts.push(`${Math.round(depth)} ft`);
    const year = Number.isFinite(Number(m.completionDate)) && m.completionDate != null ? new Date(Number(m.completionDate)).getUTCFullYear() : null;
    if (year) parts.push(String(year));
    return `Recorded well on this parcel (${parts.join(', ')})`;
  }
  if (status === 'likely_match') return 'Possible well record near this parcel (moderate confidence)';
  if (status === 'possible_match') return 'Possible well record near this parcel (low confidence)';
  return 'No recorded well matched to this parcel';
}

async function handleStevensExistingWell(body) {
  if (!body.parcelId || !body.geometry) return json({ error: 'parcelId and geometry are required.' }, 400, 'no-store');
  try { bounds(body.geometry); } catch { return json({ error: 'A parcel polygon is required.' }, 400, 'no-store'); }
  const [wells, assessorR] = await Promise.all([settle(queryNearbyWells(body.geometry)), settle(queryStevensAssessor(body.parcelId))]);
  const record = assessorR.ok ? assessorR.value : null;
  const siteAddress = record?.siteAddress || String(body.address || '').split(',')[0].trim();
  const sourceStatus = { wells: wells.ok ? 'ok' : 'unavailable', assessor: assessorR.ok ? (record ? 'checked' : 'not_found') : 'unavailable' };
  const base = { county: 'Stevens', state: 'WA', parcelId: record?.parcelId || String(body.parcelId), siteAddress: siteAddress.slice(0, 200), sourceStatus,
    sources: { assessor: 'Stevens County Assessor (owner compared, never shown)', wells: 'Washington Department of Ecology Well Reports' } };
  if (!wells.ok) return json({ available: false, status: 'unavailable', label: 'Well-record screening unavailable: the Washington Ecology well service did not answer', confidence: 'Low', ...base }, 200, 'no-store');
  const assessor = { ownerName: record?.ownerName || '', siteAddress };
  const candidates = wells.value.map(well => {
    const c = scoreWell(well, assessor, body.parcelId, body.geometry, stevensParcelKey), e = c.evidence;
    const near150 = Number.isFinite(e.distanceToParcelFt) && e.distanceToParcelFt <= 150;
    const onParcel = Boolean(e.parcelMatch || e.insideParcel || ((e.ownerMatch || e.addressMatch) && near150));
    return { ...c, source: 'ecology', score: onParcel ? c.score : Math.min(54, c.score), evidence: { ...e, onParcel, ownerChecked: Boolean(assessor.ownerName) } };
  }).sort((a, b) => b.score - a.score || Number(Boolean(b.waterSupplyWell)) - Number(Boolean(a.waterSupplyWell)) || (a.evidence.distanceToParcelFt ?? 1e9) - (b.evidence.distanceToParcelFt ?? 1e9));
  const best = candidates[0] || null; const be = best?.evidence || {};
  const result = be.onParcel ? { status: 'strong_match', label: 'Recorded well on this parcel', confidence: be.parcelMatch || be.insideParcel ? 'High' : 'Moderate' } : classify(best);
  const matched = result.status !== 'no_match';
  const partial = !assessorR.ok;
  return json({ available: true, ...base, partial, ...result,
    summary: stevensSummary(result.status, best), score: matched ? best.score : 0, match: matched ? best : null, candidateCount: candidates.length,
    methodology: 'Matches Washington Ecology well reports (water-supply wells and reports with no type) to the parcel using parcel number, mapped location, proximity to the parcel boundary, the current Stevens County assessor owner name (compared, never shown), and site address.',
    caution: 'Well records are historical and mapped locations can be approximate. A match is screening evidence, not proof that a well is currently usable or legally serving the parcel; verify with Washington Ecology and the Stevens County health district.' },
  200, partial ? 'no-store' : 'public, max-age=300, s-maxage=900');
}
