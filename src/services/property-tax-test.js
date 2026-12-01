import { json } from '../shared/http.js';
import { upstreamJson } from '../shared/upstream.js';
import { getKootenaiAssessment, KC_ASSESSOR, KC_ASSESSOR_SOURCE } from '../counties/kootenai-assessor.js';
import { getStevensAssessment, STEVENS_ASSESSOR, STEVENS_ASSESSOR_SOURCE } from '../counties/stevens-assessor.js';
import { getSpokaneAssessment, SPOKANE_ASSESSOR, SPOKANE_ASSESSOR_SOURCE, normalizeSpokaneParcelId, spokaneScoutUrl } from '../counties/spokane-assessor.js';
import { queryStatewideSpokaneAssessment, WA_PARCELS_ASSESSOR_SOURCE } from '../counties/spokane-backups.js';
import { WA_PARCEL_LAYER } from '../states/washington/address.js';
import { FALLBACK_KINDS, fallbackHint } from '../shared/fallback.js';
import { MONTANA_CADASTRAL_FIELDS } from '../states/montana/parcels.js';
import { withoutPersonalFields } from '../shared/personal-fields.js';
import { mapMontanaAssessment, MONTANA_ASSESSMENT_SOURCE } from '../states/montana/assessment.js';

const YELLOWSTONE = 'https://gis.yellowstonecountymt.gov/arcgis/rest/services/Parcel/TaxparcelOrion/MapServer/1/query';
const MT_CADASTRAL = 'https://gis.dnrc.mt.gov/arcgis/rest/services/DNRALL/Cadastral/FeatureServer/0/query';
const ID_PARCELS = 'https://services1.arcgis.com/CNPdEkvnGl65jCX8/ArcGIS/rest/services/Public_Idaho_Parcels_/FeatureServer/7/query';

// Was one 20 s attempt; now 12 s + one retry at 8 s (body included). The Montana statewide
// candidate loop ignores failures, so it asks once per candidate (retries: 0).
async function arcgis(url, params, { retries = 1, label = 'assessment-query' } = {}) {
  const q = new URL(url);
  for (const [key, value] of Object.entries(params)) q.searchParams.set(key, value);
  q.searchParams.set('f', 'json'); q.searchParams.set('returnGeometry', 'false');
  const data = await upstreamJson(q, { timeoutMs: retries ? 12000 : 20000, retryTimeoutMs: 8000, retries, arcgis: true, label, agency: 'Source', arcgisMessage: 'ArcGIS query failed' });
  // No owner names or mailing addresses (owner decision, 2026-10-29): every query names its
  // fields, and the records are stripped as well in case a layer adds one.
  return withoutPersonalFields(data.features || []);
}
function digits(value) { return String(value || '').replace(/\D/g, ''); }
function safe(value) { return String(value || '').replace(/'/g, "''"); }
function compact(value) { return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

// The whole state lookup has one budget (was up to 9 queries in a row, 3 id forms x 3 fields,
// each up to 20 s, so a slow DNRC server could stall the assessment for minutes). Now one
// combined query (every id form against PARCELID, Geocode and AssessmentCode), with one retry
// inside the same budget; when the budget runs out the answer has no state record and the page
// degrades this layer only. Exported for tests (budgetMs).
export const MT_STATE_LOOKUP_BUDGET_MS = 8000;
export function montanaStateWhere(parcelId) {
  const compactId = digits(parcelId);
  const formatted = compactId.length === 17 ? `${compactId.slice(0,2)}-${compactId.slice(2,6)}-${compactId.slice(6,8)}-${compactId.slice(8,9)}-${compactId.slice(9,11)}-${compactId.slice(11,13)}-${compactId.slice(13)}` : parcelId;
  // The 17-digit geocode first: it is what the app searches with and what PARCELID holds.
  const candidates = [...new Set([compactId.length === 17 ? compactId : '', parcelId, compactId, formatted].filter(Boolean))];
  const list = candidates.map(c => `'${safe(c)}'`).join(',');
  return { where: `PARCELID IN (${list}) OR Geocode IN (${list}) OR AssessmentCode IN (${list})`, formatted, compactId };
}
export async function findMontanaStateRecord(parcelId, { budgetMs = MT_STATE_LOOKUP_BUDGET_MS } = {}) {
  const { where, formatted, compactId } = montanaStateWhere(parcelId);
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(new Error('Montana cadastral lookup budget spent')), budgetMs);
  try {
    const q = new URL(MT_CADASTRAL);
    for (const [key, value] of Object.entries({ where, outFields: MONTANA_CADASTRAL_FIELDS, f: 'json', returnGeometry: 'false' })) q.searchParams.set(key, value);
    const data = await upstreamJson(q, {
      timeoutMs: Math.round(budgetMs * 0.6), retryTimeoutMs: Math.round(budgetMs * 0.4), retries: 1, signal: budget.signal,
      arcgis: true, label: 'mt-cadastral-assessment', agency: 'Montana cadastral', arcgisMessage: 'ArcGIS query failed'
    });
    const records = withoutPersonalFields(data.features || []);
    // An AssessmentCode can match another parcel; keep the exact geocode match when there is one.
    const exact = records.filter(f => digits(f?.attributes?.PARCELID) === compactId || digits(f?.attributes?.Geocode) === compactId);
    return { records: exact.length ? exact : records, formatted };
  } catch (error) {
    console.warn('Montana cadastral assessment lookup failed', error?.message || error);
    return { records: [], formatted };
  } finally { clearTimeout(timer); }
}

export async function handlePropertyTaxTest(request) {
  const body = await request.json();
  const state = String(body.state || '').toUpperCase().trim();
  const county = String(body.county || '').replace(/\s+County$/i, '').trim();
  const parcelId = String(body.parcelId || '').trim();
  if (!parcelId) return json({ error: 'parcelId is required' }, 400, 'no-store');

  // Spokane: the county assessor parcel table (src/counties/spokane-assessor.js), values only (owner
  // and taxpayer fields are never requested). `source` and `records` (the SCOUTSimple-shaped row)
  // stay for older readers; countyRecords is the mapped record, same shape as Stevens and Kootenai.
  // Failure degrades to available:false for this layer only, with a browser hint when a browser
  // might get through.
  // When the county layer fails (not when it has no record), the WA statewide parcel layer is asked
  // for the land use code and market values (src/counties/spokane-backups.js, incident 2026-12-01).
  // That answer is labelled as the statewide copy (source/countySource, backupUsed, primaryError)
  // and keeps the browser hint, so a browser that can reach the county replaces it.
  if (state === 'WA' && /^spokane$/i.test(county)) {
    const result = await getSpokaneAssessment(parcelId);
    const base = { state, county: 'Spokane', parcelId, source: SPOKANE_ASSESSOR_SOURCE, countySource: SPOKANE_ASSESSOR_SOURCE, countySourceUrl: SPOKANE_ASSESSOR };
    if (result.status === 'found') return json({ available: true, ...base, records: [result.legacy], countyRecords: [result.record] }, 200, 'no-store');
    if (result.status === 'error') console.warn('Spokane assessor lookup failed', result.error);
    const fallback = result.status === 'error' && result.browserFallback ? { fallback: fallbackHint(FALLBACK_KINDS.spokaneAssessor, { parcelId }) } : {};
    if (result.status === 'error') {
      const pid = normalizeSpokaneParcelId(parcelId);
      const backup = await queryStatewideSpokaneAssessment(pid, { scoutUrl: spokaneScoutUrl(undefined, pid) });
      if (backup.status === 'found') {
        return json({
          available: true, ...base, source: WA_PARCELS_ASSESSOR_SOURCE, countySource: WA_PARCELS_ASSESSOR_SOURCE, countySourceUrl: WA_PARCEL_LAYER,
          backupUsed: true, primarySource: SPOKANE_ASSESSOR_SOURCE, primarySourceUrl: SPOKANE_ASSESSOR, primaryError: result.error,
          records: [], countyRecords: [backup.record], ...fallback
        }, 200, 'no-store');
      }
      if (backup.status === 'error') console.warn('Spokane assessor statewide backup failed', backup.error);
    }
    return json({ available: false, ...base, records: [], countyRecords: [], ...(result.status === 'error' ? { error: result.error } : { note: 'No Spokane County Assessor record matched this parcel number.' }), ...fallback }, 200, 'no-store');
  }

  // Stevens: the county assessor layer, values only (owner fields are never requested). Failure
  // degrades to available:false for this layer only, with a browser hint when a browser might
  // get through. Same countyRecords shape as Kootenai.
  if (state === 'WA' && /^stevens$/i.test(county)) {
    const result = await getStevensAssessment(parcelId);
    const base = { state, county: 'Stevens', parcelId, countySource: STEVENS_ASSESSOR_SOURCE, countySourceUrl: STEVENS_ASSESSOR };
    if (result.status === 'found') return json({ available: true, ...base, countyRecords: [result.record] }, 200, 'no-store');
    if (result.status === 'error') console.warn('Stevens assessor lookup failed', result.error);
    const fallback = result.status === 'error' && result.browserFallback ? { fallback: fallbackHint(FALLBACK_KINDS.stevensAssessor, { parcelId }) } : {};
    return json({ available: false, ...base, countyRecords: [], ...(result.status === 'error' ? { error: result.error } : { note: 'No Stevens County Assessor record matched this parcel number.' }), ...fallback }, 200, 'no-store');
  }

  if (state === 'MT') {
    // The state record and the Yellowstone tax-parcel record are asked at the same time (was one
    // after the other). A Yellowstone county failure leaves countyRecords empty (this layer only).
    const yellowstone = async () => {
      if (!/^yellowstone$/i.test(county)) return [];
      const compactId = digits(parcelId);
      const { formatted } = montanaStateWhere(parcelId);
      try {
        for (const candidate of [...new Set([parcelId, compactId, formatted].filter(Boolean))]) {
          const found = await arcgis(YELLOWSTONE, { where: `GEOCODE='${safe(candidate)}' OR GEO_CODE='${safe(candidate)}'`, outFields: 'GEOCODE,GEO_CODE,TAX_ID,TAXID,PROP_ID,FULLADD,SHORTLEGAL' }, { label: 'yellowstone-taxparcel-assessment' });
          if (found.length) return found;
        }
      } catch (error) { console.warn('Yellowstone tax-parcel assessment lookup failed', error?.message || error); }
      return [];
    };
    const [statewide, countyRecords] = await Promise.all([findMontanaStateRecord(parcelId), yellowstone()]);
    // State record missing (DNRC down or slow): the Yellowstone tax-parcel layer's short legal
    // description is still shown (additive field; the values stay "Not available").
    const countyLegal = !statewide.records.length ? String(countyRecords[0]?.attributes?.SHORTLEGAL || '').replace(/\s+/g, ' ').trim() : '';
    return json({
      available: Boolean(countyRecords.length || statewide.records.length), state, county, parcelId,
      formattedGeocode: statewide.formatted,
      ...(countyRecords.length ? { countySource: 'Yellowstone County TaxparcelOrion', countyRecords: countyRecords.map(f => f.attributes || {}) } : {}),
      statewideSource: 'Montana Cadastral / ORION integration', statewideRecords: statewide.records.map(f => f.attributes || {}),
      // Additive (2026-11-19): the same cadastral record mapped to named fields (values, property
      // type with its label, assessed land-use acres, levy district, legal description, checked
      // record link; src/states/montana/assessment.js). Yellowstone and Gallatin both get it: the
      // Yellowstone tax-parcel layer has no values, so the statewide record is always asked too.
      cadastralSource: MONTANA_ASSESSMENT_SOURCE, cadastralRecords: statewide.records.map(f => mapMontanaAssessment(f.attributes || {})),
      ...(countyLegal ? { countyLegalDescription: countyLegal } : {})
    }, 200, 'no-store');
  }

  // Kootenai: the county assessor layers (the statewide layer found 0 of 12 validation parcels).
  // Failure degrades to available:false for this layer only, never a 502.
  if (state === 'ID' && /^kootenai$/i.test(county)) {
    const result = await getKootenaiAssessment(parcelId);
    const base = { state, county: 'Kootenai', parcelId, countySource: KC_ASSESSOR_SOURCE, countySourceUrl: KC_ASSESSOR };
    if (result.status === 'found') return json({ available: true, ...base, countyRecords: [result.record] }, 200, 'no-store');
    if (result.status === 'error') console.warn('Kootenai assessor lookup failed', result.error);
    const fallback = result.status === 'error' && result.browserFallback ? { fallback: fallbackHint(FALLBACK_KINDS.kootenaiAssessor, { parcelId }) } : {};
    return json({ available: false, ...base, countyRecords: [], ...(result.status === 'error' ? { error: result.error } : { note: 'No Kootenai County Assessor record matched this parcel number.' }), ...fallback }, 200, 'no-store');
  }

  if (state === 'ID') {
    const countySafe = safe(county.toUpperCase());
    const rawSafe = safe(parcelId.toUpperCase());
    const compactId = compact(parcelId);
    let features = await arcgis(ID_PARCELS, {
      where: `UPPER(County)='${countySafe}' AND (UPPER(PARCEL_ID)='${rawSafe}' OR UPPER(FP_ID)='${rawSafe}')`,
      outFields: 'PARCEL_ID,FP_ID,County,UPDATED,ASR_ACRES,ASR_CATS,VAL_LAND,VAL_IMPVTS,VAL_TOTAL,HOME_EXMPT,WEBSITE,SITE_ADD,SITE_CITY,SITE_ZIP'
    }, { label: 'idaho-statewide-assessment' });
    if (!features.length && compactId !== parcelId.toUpperCase()) {
      features = await arcgis(ID_PARCELS, {
        where: `UPPER(County)='${countySafe}' AND (UPPER(PARCEL_ID)='${safe(compactId)}' OR UPPER(FP_ID)='${safe(compactId)}')`,
        outFields: 'PARCEL_ID,FP_ID,County,UPDATED,ASR_ACRES,ASR_CATS,VAL_LAND,VAL_IMPVTS,VAL_TOTAL,HOME_EXMPT,WEBSITE,SITE_ADD,SITE_CITY,SITE_ZIP'
      }, { label: 'idaho-statewide-assessment' });
    }
    return json({ available: Boolean(features.length), state, county, parcelId, statewideSource: 'Idaho Statewide Standardized Parcel Layer', statewideRecords: features.map(f => f.attributes || {}) }, 200, 'no-store');
  }

  return json({ error: 'Property assessment endpoint currently supports Spokane County WA, Montana, and Idaho.' }, 400, 'no-store');
}
