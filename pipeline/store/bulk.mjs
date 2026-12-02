// Bulk downloads for the local data store (docs/explore-index.md "Local data store"): each
// source layer once per run, or not at all while the stored copy is fresh.
//
// Per layer: the layer description (?f=json: fields, object id field, maxRecordCount, geometry
// type), the object ids inside the extent (returnIdsOnly, one request), then the features by id
// in pages no larger than the layer's maxRecordCount. Polite: named non-personal fields only,
// at most BULK_CONCURRENCY_PER_HOST layers in flight per host, a pause between pages, and every
// request through the job's live fetch (User-Agent, host budget, stop on a challenge).
import { queryJson } from '../arcgis.mjs';
import { PERSONAL_FIELD } from '../../src/shared/personal-fields.js';
import { layerKey, canonicalVariant } from './store.mjs';
import { expandBbox } from './geometry.mjs';
import { BULK_CONCURRENCY_PER_HOST, PAGE_DELAY_MS } from '../config.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const SKIPPED_TYPES = new Set(['esriFieldTypeGeometry', 'esriFieldTypeBlob', 'esriFieldTypeRaster', 'esriFieldTypeXML']);
const MAX_PAGE = 2000;

// The fields stored for a source: its own list, else every non-personal, non-blob field.
export function storedFields(source, meta) {
  const oid = meta.objectIdField;
  const names = source.fields ? [...source.fields] : (meta.fieldDefs || []).filter(f => !SKIPPED_TYPES.has(f.type) && !PERSONAL_FIELD.test(f.name)).map(f => f.name);
  if (oid && !names.some(n => n.toUpperCase() === oid.toUpperCase())) names.unshift(oid);
  const personal = names.filter(n => PERSONAL_FIELD.test(n));
  if (personal.length) throw new Error(`${source.id}: personal fields requested (${personal.join(', ')})`);
  return names;
}

async function layerMeta(url, fetchImpl, onBytes) {
  const response = await fetchImpl(`${url}?f=json`);
  const text = await response.text();
  onBytes(text.length);
  if (!response.ok) throw new Error(`layer description: HTTP ${response.status}`);
  const d = JSON.parse(text);
  if (d.error) throw new Error(`layer description: ${d.error.message || 'error'}`);
  const fieldDefs = (d.fields || []).map(f => ({ name: f.name, type: f.type, alias: f.alias, ...(f.length ? { length: f.length } : {}) }));
  const objectIdField = d.objectIdField || fieldDefs.find(f => f.type === 'esriFieldTypeOID')?.name || 'OBJECTID';
  return { objectIdField, globalIdField: d.globalIdField || null, geometryType: d.geometryType || null, maxRecordCount: Number(d.maxRecordCount) || 1000, fieldDefs, name: d.name || null };
}

// Downloads one source variant. extentBbox: the county box (for extent 'county').
export async function downloadLayer(source, variant, { extentBbox, fetchImpl, delayMs = PAGE_DELAY_MS, log = () => {} }) {
  const started = Date.now();
  let bytes = 0, requests = 0;
  const onBytes = n => { bytes += n; };
  const q = (params, label) => { requests++; return queryJson(source.url, params, { fetchImpl, onBytes, label: `${source.id} ${label}` }); };
  requests++;
  const meta = await layerMeta(source.url, fetchImpl, onBytes);
  const fields = storedFields(source, meta);
  const extent = source.extent === 'all' ? null : expandBbox(extentBbox, (source.marginKm || 0) * 1000);
  const spatial = extent ? { geometry: JSON.stringify({ xmin: extent[0], ymin: extent[1], xmax: extent[2], ymax: extent[3], spatialReference: { wkid: 4326 } }), geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects' } : {};
  const idsAnswer = await q({ where: source.where || '1=1', returnIdsOnly: 'true', ...spatial }, 'ids');
  const ids = (idsAnswer.objectIds || []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  const pageSize = Math.min(MAX_PAGE, meta.maxRecordCount, source.pageSize || MAX_PAGE);
  const v = canonicalVariant(variant);
  const geometryParams = { returnGeometry: 'true', outSR: '4326', ...(v.maxAllowableOffset != null ? { maxAllowableOffset: String(v.maxAllowableOffset) } : {}), ...(v.geometryPrecision != null ? { geometryPrecision: String(v.geometryPrecision) } : {}) };
  const features = [];
  let queue = ids, retried = false;
  while (queue.length) {
    const missing = [];
    for (let i = 0; i < queue.length; i += pageSize) {
      const chunk = queue.slice(i, i + pageSize);
      const page = await q({ objectIds: chunk.join(','), outFields: fields.join(','), ...geometryParams }, `@${i}/${queue.length}`);
      const got = Array.isArray(page.features) ? page.features : [];
      const seen = new Set(got.map(f => Number(f.attributes?.[meta.objectIdField])));
      features.push(...got);
      for (const id of chunk) if (!seen.has(id)) missing.push(id);
      if (delayMs) await sleep(delayMs);
    }
    // A server that returned fewer than asked (its own cap): the rest once more, then give up.
    if (!missing.length) break;
    if (retried) throw new Error(`${source.id}: ${missing.length} features not returned`);
    retried = true; queue = missing;
  }
  log(`${source.id}: ${features.length} features, ${(bytes / 1e6).toFixed(1)} MB, ${requests} requests, ${Math.round((Date.now() - started) / 1000)} s`);
  return { meta, fields, extent, features, bytes, requests, ms: Date.now() - started };
}

// Brings every source up to date. Returns per-layer results:
// [{ id, key, action: 'fresh' | 'downloaded' | 'failed' | 'paused', features, bytes, requests, ms, error }].
export async function refreshStore(store, sources, { extentBbox, fetchImpl, now = () => new Date().toISOString(), force = false, pausedHosts = [], concurrencyPerHost = BULK_CONCURRENCY_PER_HOST, delayMs, log = () => {} }) {
  const paused = new Set(pausedHosts.map(h => h.toLowerCase()));
  const tasks = [];
  for (const source of sources) for (const variant of source.variants || [{}]) tasks.push({ source, variant, key: layerKey(source.url, variant), host: new URL(source.url).host.toLowerCase() });
  const results = [];
  const byHost = new Map();
  for (const t of tasks) {
    const existing = store.layer(t.key);
    if (!force && store.isFresh(existing, Date.parse(now()))) { results.push({ id: t.source.id, key: t.key, action: 'fresh', features: existing.feature_count, fetchedAt: existing.fetched_at }); continue; }
    if (paused.has(t.host)) { results.push({ id: t.source.id, key: t.key, action: 'paused', host: t.host }); continue; }
    if (!byHost.has(t.host)) byHost.set(t.host, []);
    byHost.get(t.host).push(t);
  }
  await Promise.all([...byHost.values()].map(async queue => {
    const worker = async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        try {
          const d = await downloadLayer(t.source, t.variant, { extentBbox, fetchImpl, delayMs, log });
          store.replaceLayer({ key: t.key, url: t.source.url, variant: t.variant, fields: d.fields, meta: d.meta, extent: d.extent, keyFields: t.source.keyFields || (t.source.keyField ? [t.source.keyField] : []), ttlDays: t.source.ttlDays, fetchedAt: now(), features: d.features, bytes: d.bytes, ms: d.ms, requests: d.requests });
          results.push({ id: t.source.id, key: t.key, action: 'downloaded', features: d.features.length, bytes: d.bytes, requests: d.requests, ms: d.ms });
        } catch (error) {
          store.markFailed({ key: t.key, url: t.source.url, variant: t.variant, error: error?.message || error, now: now() });
          log(`${t.source.id}: download failed: ${error?.message || error}`);
          results.push({ id: t.source.id, key: t.key, action: 'failed', error: String(error?.message || error).slice(0, 200) });
        }
      }
    };
    await Promise.all(Array.from({ length: concurrencyPerHost }, worker));
  }));
  return results;
}
