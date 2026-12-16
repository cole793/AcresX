// The fetch interceptor (docs/explore-index.md "Local data store"): sits in front of the job's
// polite fetch and answers, from the local store, the ArcGIS /query requests the Worker handlers
// send to layers the store holds, with the same where clause, spatial filter (intersects, with
// distance), fields, geometry variant and record limit. The handler code runs unchanged.
// Terrain tiles are served from the tile cache (fetched once, then shared by every parcel).
//
// Anything it cannot answer faithfully goes to the network and is counted with a reason
// (fallthrough). Requests to layers the store does not hold are simply live.
import { requestScope } from '../runtime.mjs';
import { compileWhere, parseWhere, WhereUnsupported } from './where.mjs';
import { parseQueryGeometry, GeometryUnsupported, bboxOf, bboxContains, expandBbox, intersects, distanceMetres, roundEsri, UNIT_METRES } from './geometry.mjs';
import { canonicalVariant, normalizeUrl } from './store.mjs';
import { TILE_SOURCES } from './sources.mjs';

export class Fallthrough extends Error { constructor(reason) { super(reason); this.reason = reason; } }

const FALSY = new Set(['', 'false', '0', 'null', 'undefined']);
const on = v => v != null && !FALSY.has(String(v).trim().toLowerCase());
// Parameters the interceptor does not emulate: a request with any of them set goes live.
const UNSUPPORTED = ['returnIdsOnly', 'returnDistinctValues', 'outStatistics', 'groupByFieldsForStatistics', 'objectIds', 'time', 'having',
  'returnExtentOnly', 'returnCentroid', 'quantizationParameters', 'returnZ', 'returnM', 'relationParam', 'historicMoment', 'gdbVersion',
  'datumTransformation', 'returnTrueCurves', 'returnUniqueIdsOnly', 'multipatchOption', 'text', 'rangeValues', 'parameterValues', 'outTimeReference'];

// { url (no query), host, method, params } from fetch arguments; the body is read without consuming it.
export async function describeRequest(input, init = {}) {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const href = isRequest ? input.url : String(input);
  const url = new URL(href);
  const method = String(init.method || (isRequest ? input.method : 'GET')).toUpperCase();
  const params = Object.fromEntries(url.searchParams);
  let body = init.body;
  if (body == null && isRequest && method !== 'GET') { try { body = await input.clone().text(); } catch { body = null; } }
  if (body != null && method !== 'GET') {
    const text = body instanceof URLSearchParams ? body.toString() : typeof body === 'string' ? body : null;
    if (text == null) return { href, url: `${url.origin}${url.pathname}`, host: url.host, method, params, opaqueBody: true };
    if (!text.trim().startsWith('{')) Object.assign(params, Object.fromEntries(new URLSearchParams(text)));
    else return { href, url: `${url.origin}${url.pathname}`, host: url.host, method, params, opaqueBody: true };
  }
  return { href, url: `${url.origin}${url.pathname}`, host: url.host, method, params };
}

// [[field, value], ...] pairs a where clause restricts the indexed fields to, or null when it
// does not (then every row would have to be scanned). AND: either side's pairs; OR: both sides'.
// = on a field or UPPER/LOWER(field) against a literal, and IN; matching ignores case (the full
// clause is evaluated on the candidates afterwards).
export function keysFromWhere(sql, keyFields = []) {
  if (!keyFields.length) return null;
  const keyed = new Set(keyFields.map(k => k.toUpperCase()));
  let ast;
  try { ast = parseWhere(sql); } catch { return null; }
  const fieldOf = v => (v.k === 'field' ? v.name : v.k === 'fn' ? v.arg.name : null);
  const walk = n => {
    if (n.k === 'and') return walk(n.a) || walk(n.b);
    if (n.k === 'or') { const a = walk(n.a), b = walk(n.b); return a && b ? [...a, ...b] : null; }
    if (n.k === 'cmp' && n.op === '=') {
      const [f, lit] = n.r.k === 'lit' ? [fieldOf(n.l), n.r.v] : n.l.k === 'lit' ? [fieldOf(n.r), n.l.v] : [null, null];
      if (f && lit != null && keyed.has(f.toUpperCase())) return [[f, lit]];
    }
    if (n.k === 'in' && !n.not && fieldOf(n.l) && keyed.has(fieldOf(n.l).toUpperCase())) return n.list.filter(v => v != null).map(v => [fieldOf(n.l), v]);
    return null;
  };
  return walk(ast);
}

const SCAN_LIMIT = 50000;

// The answer body for one /query request against the store's copies of that layer, or throws
// Fallthrough. layers: the store's rows for the layer URL.
export function answerQuery(store, layers, params, { now = Date.now() } = {}) {
  const fresh = layers.filter(l => store.isFresh(l, now));
  if (!fresh.length) throw new Fallthrough(layers.some(l => l.status === 'complete') ? 'stale' : 'not_downloaded');
  const f = String(params.f || 'html').toLowerCase();
  if (!['json', 'pjson', 'geojson'].includes(f)) throw new Fallthrough(`format_${f}`);
  for (const p of UNSUPPORTED) if (on(params[p])) throw new Fallthrough(`param_${p}`);
  if (on(params.resultOffset)) throw new Fallthrough('param_resultOffset');
  const countOnly = on(params.returnCountOnly);
  const spatialRel = params.spatialRel || 'esriSpatialRelIntersects';
  if (params.geometry && spatialRel !== 'esriSpatialRelIntersects') throw new Fallthrough(`spatialRel_${spatialRel}`);
  const returnGeometry = !countOnly && String(params.returnGeometry ?? 'true').toLowerCase() !== 'false';

  // The geometry variant: the server generalises (maxAllowableOffset) and rounds
  // (geometryPrecision) each returned feature the same way whatever the query, so a copy fetched
  // with the same settings returns the same coordinates.
  let layer;
  const want = canonicalVariant({ maxAllowableOffset: params.maxAllowableOffset, geometryPrecision: params.geometryPrecision });
  if (returnGeometry) {
    if (f !== 'geojson' && Number(params.outSR || 0) !== 4326 && !/"wkid"\s*:\s*4326\b/.test(String(params.outSR || ''))) throw new Fallthrough('outSR');
    layer = fresh.find(l => l.variant.maxAllowableOffset === want.maxAllowableOffset && (l.variant.geometryPrecision === null || l.variant.geometryPrecision === want.geometryPrecision));
    if (!layer) throw new Fallthrough('geometry_variant');
  } else {
    layer = [...fresh].sort((a, b) => (a.variant.maxAllowableOffset ?? 0) - (b.variant.maxAllowableOffset ?? 0))[0];
  }
  const meta = layer.meta;

  let query = null, box = null, metres = 0;
  try { query = parseQueryGeometry(params.geometry, params.geometryType || 'esriGeometryEnvelope', params.inSR); }
  catch (error) { if (error instanceof GeometryUnsupported) throw new Fallthrough(`geometry: ${error.message}`); throw error; }
  if (on(params.distance)) {
    const unit = UNIT_METRES[params.units];
    if (!unit) throw new Fallthrough(`units_${params.units || 'missing'}`);
    metres = Number(params.distance) * unit;
    if (!(metres >= 0)) throw new Fallthrough('distance');
  }
  if (query) {
    box = expandBbox(bboxOf(query), metres);
    if (layer.extent && !bboxContains(layer.extent, box)) throw new Fallthrough('outside_extent');
  } else if (layer.extent) throw new Fallthrough('where_only_on_extent_copy');

  const where = params.where == null || params.where === '' ? '1=1' : String(params.where);
  let test;
  try { test = compileWhere(where, layer.fields); } catch (error) { if (error instanceof WhereUnsupported) throw new Fallthrough(`where: ${error.message}`); throw error; }

  const lookup = new Map(layer.fields.map(n => [n.toUpperCase(), n]));
  const requested = String(params.outFields ?? '').split(',').map(s => s.trim()).filter(Boolean);
  let outFields;
  if (!requested.length) outFields = [meta.objectIdField].filter(Boolean);
  else if (requested.includes('*')) outFields = layer.fields;
  else {
    outFields = requested.map(n => lookup.get(n.toUpperCase()));
    if (outFields.some(n => !n)) throw new Fallthrough('fields');
  }
  const oidField = meta.objectIdField;
  if (params.orderByFields && !new RegExp(`^\\s*${oidField}(\\s+ASC)?\\s*$`, 'i').test(params.orderByFields)) throw new Fallthrough('orderByFields');

  let rows;
  if (query) rows = store.candidates(layer, box);
  else {
    const keys = keysFromWhere(where, layer.key_fields);
    if (keys) rows = store.byKeys(layer, keys);
    else if (layer.feature_count > SCAN_LIMIT) throw new Fallthrough('scan_too_large');
    else rows = store.all(layer);
  }
  const hits = [];
  for (const row of rows) {
    const attrs = JSON.parse(row.attrs);
    if (!test(attrs)) continue;
    if (query) {
      const g = store.geojson(row);
      if (!g) continue;
      if (metres > 0 ? distanceMetres(g, query) > metres : !intersects(g, query)) continue;
    }
    hits.push({ row, attrs });
  }
  hits.sort((a, b) => (a.row.oid ?? 0) - (b.row.oid ?? 0));
  if (countOnly) return { count: hits.length };

  const maxRecords = Number(meta.maxRecordCount) || 1000;
  const limit = on(params.resultRecordCount) ? Math.min(Number(params.resultRecordCount), maxRecords) : maxRecords;
  // The server would cut the list in its own order, which the store cannot know.
  if (hits.length > limit) throw new Fallthrough('exceeds_limit');

  const precision = layer.variant.geometryPrecision === null ? want.geometryPrecision : null;
  const geometryOf = row => (row.geom ? roundEsri(JSON.parse(row.geom), precision) : null);
  const attributesOf = attrs => Object.fromEntries(outFields.map(n => [n, attrs[n] === undefined ? null : attrs[n]]));

  if (f === 'geojson') {
    if (returnGeometry && !/Point$/.test(meta.geometryType || '')) throw new Fallthrough('geojson_non_point');
    return {
      type: 'FeatureCollection',
      features: hits.map(({ row, attrs }) => {
        const g = returnGeometry ? geometryOf(row) : null;
        return { type: 'Feature', id: row.oid, geometry: g ? { type: 'Point', coordinates: [g.x, g.y] } : null, properties: attributesOf(attrs) };
      })
    };
  }
  const fieldDefs = (meta.fieldDefs || []).filter(d => outFields.includes(d.name));
  return {
    objectIdFieldName: oidField,
    ...(meta.globalIdField ? { globalIdFieldName: meta.globalIdField } : {}),
    ...(returnGeometry ? { geometryType: meta.geometryType, spatialReference: { wkid: 4326, latestWkid: 4326 } } : {}),
    fields: fieldDefs,
    features: hits.map(({ row, attrs }) => (returnGeometry ? { attributes: attributesOf(attrs), geometry: geometryOf(row) } : { attributes: attributesOf(attrs) }))
  };
}

const jsonResponse = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

// A store layer on a county host whose download failed this run (run 48948121380: the gismo
// water-district layer's ids query answered "Unable to complete operation.", and its per-parcel
// live fallback used up the whole gismo budget in 1,153 parcels). A parcel's query to it that the
// store cannot answer is not sent live: it is answered with this ArcGIS error, which the handlers'
// client (src/shared/upstream.js) does not retry (a 4xx code), so that one source fails and its
// layer is recorded as not ok (pipeline/score-parcel.mjs markStoreUnavailable); the next run
// retries the parcel (layers_missing -> plan 'layer_retry') once the download works.
export const STORE_UNAVAILABLE = 'not in the local data store this run (its download failed); not asked live';
export const STORE_UNAVAILABLE_CODE = 400;
const unavailableResponse = id => new Response(JSON.stringify({ error: { code: STORE_UNAVAILABLE_CODE, message: `${id}: ${STORE_UNAVAILABLE}`, details: [] } }), {
  status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-AcresX-Store': 'unavailable' }
});

// stats: { local, localByLayer, fallthrough, fallthroughByReason, tileHits, tileMisses, unavailable,
// unavailableByLayer } for the run; per-parcel counters (requestScope) get local / localByHost /
// fallthrough / fallthroughReasons / storeUnavailable ({ source id: { layer, n } }).
export function newStoreStats() { return { local: 0, localByLayer: {}, fallthrough: 0, fallthroughByReason: {}, fallthroughByLayer: {}, tileHits: 0, tileMisses: 0, unavailable: 0, unavailableByLayer: {} }; }

// storeFetch(store, liveFetch): a fetch that answers from the store and sends the rest to liveFetch.
// noLive: a Map (filled after the store refresh) of layer URL -> { id, layer } for the failed
// county-host layers: a parcel's query (inside a requestScope) to one of them that the store
// cannot answer gets the STORE_UNAVAILABLE error instead of going live. Requests outside a parcel
// (the parcel list, outline batches, the city-limits overlay) still go live as before.
export function storeFetch(store, liveFetch, { stats = newStoreStats(), now = () => Date.now(), tileSources = TILE_SOURCES, noLive = new Map() } = {}) {
  const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const local = (host, layerKey) => {
    stats.local++; bump(stats.localByLayer, layerKey);
    const c = requestScope.getStore();
    if (c) { c.local = (c.local || 0) + 1; c.localByHost ||= {}; bump(c.localByHost, host); }
  };
  const fellThrough = (layerUrl, reason) => {
    stats.fallthrough++; bump(stats.fallthroughByReason, reason.split(':')[0]); bump(stats.fallthroughByLayer, layerUrl);
    const c = requestScope.getStore();
    if (c) { c.fallthrough = (c.fallthrough || 0) + 1; c.fallthroughReasons ||= {}; bump(c.fallthroughReasons, reason.split(':')[0]); }
  };
  // The unavailable answer for a parcel's query to a failed county-host layer, or null (go live).
  const blocked = layerUrl => {
    const entry = noLive.get(normalizeUrl(layerUrl));
    const c = requestScope.getStore();
    if (!entry || !c) return null;
    stats.unavailable++; bump(stats.unavailableByLayer, entry.id);
    c.storeUnavailable ||= {};
    c.storeUnavailable[entry.id] ||= { layer: entry.layer ?? null, n: 0 };
    c.storeUnavailable[entry.id].n++;
    return unavailableResponse(entry.id);
  };
  const fetch = async function (input, init = {}) {
    let req;
    try { req = await describeRequest(input, init); } catch { return liveFetch(input, init); }

    const tile = req.method === 'GET' && tileSources.find(t => t.pattern.test(req.href));
    if (tile) {
      const hit = store.tile(req.href);
      if (hit && hit.status === 200 && (now() - Date.parse(hit.fetched_at)) / 86400000 <= tile.ttlDays) {
        stats.tileHits++; local(req.host, 'tiles');
        return new Response(hit.body, { status: 200, headers: { 'Content-Type': hit.content_type || 'application/octet-stream' } });
      }
      stats.tileMisses++;
      const response = await liveFetch(input, init);
      if (response.status === 200) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        store.putTile(req.href, 200, response.headers.get('Content-Type'), bytes);
        return new Response(bytes, { status: 200, headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/octet-stream' } });
      }
      return response;
    }

    if (!/\/query$/i.test(req.url)) return liveFetch(input, init);
    const layerUrl = req.url.replace(/\/query$/i, '');
    const layers = store.layersFor(layerUrl);
    // Not answered here: a failed county-host layer is answered as unavailable (not counted as a
    // fallthrough, nothing is sent); anything else goes live with its reason counted.
    const goLive = reason => {
      const unavailable = blocked(layerUrl);
      if (unavailable) return unavailable;
      if (reason) fellThrough(layerUrl, reason);
      return liveFetch(input, init);
    };
    if (!layers.length) return goLive(null);
    if (req.opaqueBody) return goLive('opaque_body');
    try {
      const body = answerQuery(store, layers, req.params, { now: now() });
      local(req.host, layerUrl);
      return jsonResponse(body);
    } catch (error) {
      return goLive(error instanceof Fallthrough ? error.reason : `error: ${error?.message}`);
    }
  };
  fetch.stats = stats;
  fetch.noLive = noLive;
  return fetch;
}
