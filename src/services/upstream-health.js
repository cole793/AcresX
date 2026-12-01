// GET /api/upstream-health: can this Worker reach the servers AcresX depends on?
//
// One tiny read-only request per target, all in parallel, each bounded by 10 s (no retry),
// through the shared client (so each probe is also a Workers Logs line). ArcGIS servers get
// <server>/rest/info?f=json (a few hundred bytes); USDA SDA gets a one-row catalog query; its Esri
// SSURGO backup one point query; EPQS one point; 3DEP one getSamples point (the call terrain and
// slope depend on). No secrets, no writes,
// no owner data. Answer:
//   { checkedAt, results: [{ host, name, ok, status, ms, error }] }   (Cache-Control: no-store)
// A target with slowMs that answers but takes longer than that stays ok: true, with
// error "slow: answered in N s (over M s)".
// A target that answers HTTP 403 (incident 2026-12-01: gismo.spokanecounty.org sent Cloudflare's
// "Just a moment..." bot challenge to the Worker) is reported with blocked: true and error
// "blocked: ...", and challenge: true when the answer was a bot-challenge page. Probes always ask
// the host (ignoreBlock), even while src/shared/upstream.js is skipping it for lookups; a probe
// that gets a challenge starts that skip too, and one that succeeds ends it.
// Cheap enough to call by hand; the app does not call it. Answers are reused for 60 s (below).
import { json } from '../shared/http.js';
import { upstreamJson } from '../shared/upstream.js';
import { ESRI_SSURGO_LAYER } from './soils.js';

export const HEALTH_TIMEOUT_MS = 10000;
// Terrain and slope gave up on getSamples after 6 s before 2026-11-02; above this it is "slow".
export const ELEVATION_SLOW_MS = 6000;
const ELEVATION_PROBE_POINT = { x: -117.4, y: 47.6, spatialReference: { wkid: 4326 } };

const arcgisInfo = (name, server) => ({ name, url: `${server}/rest/info?f=json`, arcgis: true });

export const HEALTH_TARGETS = [
  arcgisInfo('FEMA NFHL flood', 'https://hazards.fema.gov/arcgis'),
  arcgisInfo('Esri USA Flood Hazard Areas (flood backup)', 'https://services5.arcgis.com/7weheFjxuNkGGiZi/arcgis'),
  // elevation.nationalmap.gov/arcgis/rest/info answered 502 on 2026-10-28 while the ImageServer
  // itself worked, and on 2026-11-02 ImageServer?f=json answered fast while getSamples took
  // 3-19 s. So this probe samples one point with getSamples, the call terrain and slope make.
  {
    name: 'USGS 3DEP elevation',
    url: `https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/getSamples?${new URLSearchParams({
      geometry: JSON.stringify(ELEVATION_PROBE_POINT), geometryType: 'esriGeometryPoint',
      returnFirstValueOnly: 'true', interpolation: 'RSP_NearestNeighbor', f: 'json'
    })}`,
    arcgis: true,
    slowMs: ELEVATION_SLOW_MS,
    validate: data => {
      const value = data?.samples?.[0]?.value;
      if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) throw new Error('getSamples returned no elevation sample');
    }
  },
  { name: 'USGS EPQS elevation point', url: 'https://epqs.nationalmap.gov/v1/json?x=-117.4&y=47.6&wkid=4326&units=Feet&includeDate=false' },
  {
    name: 'USDA Soil Data Access', url: 'https://sdmdataaccess.sc.egov.usda.gov/Tabular/post.rest', method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'SELECT TOP 1 areasymbol FROM sacatalog', format: 'JSON' })
  },
  // Soil backup (src/services/soils.js): one point query of the layer itself, as the backup asks
  // it (its server is also the flood backup's, probed above by /rest/info).
  {
    name: 'Esri USA Soils Map Units (soil backup)',
    url: `${ESRI_SSURGO_LAYER}/query?${new URLSearchParams({
      f: 'json', where: '1=1', geometry: '-117.4,47.6', geometryType: 'esriGeometryPoint', inSR: '4326',
      spatialRel: 'esriSpatialRelIntersects', outFields: 'MUKEY', returnGeometry: 'false'
    })}`,
    arcgis: true,
    validate: data => {
      if (!data?.features?.[0]?.attributes?.MUKEY) throw new Error('soil layer returned no map unit');
    }
  },
  arcgisInfo('USFWS NWI wetlands', 'https://fwspublicservices.wim.usgs.gov/wetlandsmapservice'),
  arcgisInfo('Esri GeometryServer (wetlands clip)', 'https://utility.arcgisonline.com/ArcGIS'),
  arcgisInfo('USFS tree canopy', 'https://imagery.geoplatform.gov/iipp'),
  arcgisInfo('HIFLD electric retail territories', 'https://services3.arcgis.com/OYP7N6mAJJCyH6hd/arcgis'),
  arcgisInfo('Spokane County GIS', 'https://gismo.spokanecounty.org/arcgis'),
  // Statewide backups for Spokane County GIS layers (src/counties/spokane-backups.js). The WA
  // statewide parcel layer (assessor backup) is on services.arcgis.com, probed by the WA Ecology target.
  arcgisInfo('WA State Zoning Atlas (Spokane zoning backup)', 'https://services6.arcgis.com/tboeqGwETr5ppr5Q/arcgis'),
  arcgisInfo('Census TIGERweb (city limits backup)', 'https://tigerweb.geo.census.gov/arcgis'),
  // Spokane County city zoning (src/counties/spokane-cities.js). The City of Spokane, Cheney and
  // Liberty Lake layers are on services.arcgis.com, already probed by the WA Ecology target.
  arcgisInfo('City of Spokane Valley GIS', 'https://arcgis.spokanevalley.org/arcgis'),
  arcgisInfo('City of Airway Heights GIS', 'https://services6.arcgis.com/yrsL3gWPR8ZySnTr/arcgis'),
  arcgisInfo('WA Ecology well reports', 'https://services.arcgis.com/6lCKYNJLvwTXqrmp/ArcGIS'),
  arcgisInfo('Stevens County GIS', 'https://gis.stevenscountywa.gov/server'),
  arcgisInfo('Kootenai County GIS', 'https://map.kcgov.us/arcgis'),
  arcgisInfo("City of Coeur d'Alene GIS", 'https://gis.cdaid.org/server'),
  arcgisInfo('City of Post Falls GIS', 'https://gis.postfalls.gov/server'),
  arcgisInfo('Idaho statewide parcels', 'https://services1.arcgis.com/CNPdEkvnGl65jCX8/ArcGIS'),
  arcgisInfo('IDWR (Idaho wells, parcels)', 'https://gis.idwr.idaho.gov/hosting'),
  arcgisInfo('Montana DNRC cadastral', 'https://gis.dnrc.mt.gov/arcgis'),
  arcgisInfo('Montana GWIC wells', 'https://mbmgmap.mtech.edu/server'),
  arcgisInfo('Yellowstone County GIS', 'https://gis.yellowstonecountymt.gov/arcgis'),
  arcgisInfo('Gallatin County zoning', 'https://services3.arcgis.com/JuknJLoAEm9DTWXh/ArcGIS'),
  // Public water/sewer (src/services/public-utilities.js): one probe per host not already above.
  // Its other hosts (gismo, services.arcgis.com, services1/services5.arcgis.com, gis.cdaid.org,
  // gis.postfalls.gov, map.kcgov.us, gis.stevenscountywa.gov, gis.yellowstonecountymt.gov,
  // services3.arcgis.com) are probed by the targets above.
  arcgisInfo('WA DOH drinking water service areas', 'https://services8.arcgis.com/rGGrs6HCnw87OFOT/arcgis'),
  arcgisInfo('Montana MSDI water/sewer districts', 'https://gisservice.mt.gov/arcgis'),
  arcgisInfo('City of Bozeman GIS (water/sewer mains, zoning)', 'https://gisweb.bozeman.net/arcgis')
];

async function probe(target, timeoutMs) {
  const host = new URL(target.url).hostname;
  const started = Date.now();
  const meta = {};
  try {
    await upstreamJson(target.url, {
      method: target.method || 'GET', headers: target.headers, body: target.body, arcgis: Boolean(target.arcgis),
      timeoutMs, retries: 0, label: `health:${target.name}`, agency: host, meta, validate: target.validate, ignoreBlock: true
    });
    const ms = Date.now() - started;
    const slow = target.slowMs && ms > target.slowMs
      ? `slow: answered in ${Math.round(ms / 100) / 10} s (over ${target.slowMs / 1000} s)` : null;
    return { host, name: target.name, ok: true, status: meta.status ?? null, ms, error: slow };
  } catch (error) {
    const blocked = error?.kind === 'http' && Number(error.status) === 403;
    return {
      host, name: target.name, ok: false, status: error?.status ?? null, ms: Date.now() - started,
      error: blocked ? `blocked: ${error.message}` : error?.kind ? `${error.kind}: ${error.message}` : String(error?.message || error),
      ...(blocked ? { blocked: true, ...(error.blocked ? { challenge: true } : {}) } : {})
    };
  }
}

export async function checkUpstreamHealth(targets = HEALTH_TARGETS, timeoutMs = HEALTH_TIMEOUT_MS) {
  const checkedAt = new Date().toISOString();
  const results = await Promise.all(targets.map(target => probe(target, timeoutMs)));
  return { checkedAt, results };
}

// The route is public, so an answer where every probe succeeded is reused for HEALTH_MEMO_MS
// within an isolate (concurrent hits share the run in progress; a run with a failure is not kept): repeated GETs do not fan out 24 requests to government
// servers each time. checkedAt says how old the answer is.
export const HEALTH_MEMO_MS = 60000;
let memo = null; // { startedAt, promise }

export function resetUpstreamHealthMemo() { memo = null; }

export async function handleUpstreamHealth() {
  const now = Date.now();
  if (!memo || now - memo.startedAt >= HEALTH_MEMO_MS) {
    const promise = checkUpstreamHealth();
    memo = { startedAt: now, promise };
    // Only an all-healthy answer is reused: once a run with any failed probe finishes, the next
    // GET probes again (concurrent GETs still share the run in progress).
    promise.then(
      result => { if (memo?.promise === promise && !result.results.every(r => r.ok)) memo = null; },
      () => { if (memo?.promise === promise) memo = null; }
    );
  }
  return json(await memo.promise, 200, 'no-store');
}
