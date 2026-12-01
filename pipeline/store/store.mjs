// The local data store (docs/explore-index.md "Local data store"): one SQLite file per county
// under the gitignored data-cache/ (node:sqlite, already used by pipeline/db.mjs; its R*Tree
// module is the spatial index, so no new dependency).
//
//   layers    one row per downloaded layer: source URL, the geometry variant it was fetched with
//             (outSR, maxAllowableOffset, geometryPrecision), stored fields, layer metadata,
//             extent, fetch time, feature count, freshness TTL, status
//   features  the features as the service returned them (Esri JSON attributes and geometry)
//   rt_<id>   an R*Tree of feature bounding boxes per layer
//   tiles     terrain tiles (and any other cacheable GET) by URL, with their bytes
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { esriToGeoJSON, bboxOf } from './geometry.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS layers (
  id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, url TEXT NOT NULL, variant TEXT NOT NULL,
  fields TEXT NOT NULL, meta TEXT NOT NULL, extent TEXT, key_fields TEXT,
  fetched_at TEXT, feature_count INTEGER, ttl_days REAL, status TEXT NOT NULL,
  bytes INTEGER, ms INTEGER, requests INTEGER, error TEXT
);
CREATE TABLE IF NOT EXISTS features (
  rid INTEGER PRIMARY KEY, layer_id INTEGER NOT NULL, oid INTEGER, attrs TEXT NOT NULL, geom TEXT
);
-- Indexed attributes for where-only lookups (parcel id): value upper-cased.
CREATE TABLE IF NOT EXISTS feature_keys (layer_id INTEGER NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, rid INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS feature_keys_lookup ON feature_keys (layer_id, field, value);
CREATE INDEX IF NOT EXISTS features_layer_oid ON features (layer_id, oid);
CREATE TABLE IF NOT EXISTS tiles (
  url TEXT PRIMARY KEY, status INTEGER NOT NULL, content_type TEXT, body BLOB, fetched_at TEXT NOT NULL
);`;

export const layerKey = (url, variant = {}) => `${normalizeUrl(url)}#${JSON.stringify(canonicalVariant(variant))}`;
// ArcGIS REST paths are case-insensitive (the Worker asks for both .../arcgis/rest and .../ArcGIS/rest).
export const normalizeUrl = url => String(url).replace(/\/+$/, '').replace(/^https?:\/\//i, 'https://').toLowerCase();
// The geometry variant a layer is stored in: what the server does to returned geometry.
export function canonicalVariant({ maxAllowableOffset = null, geometryPrecision = null } = {}) {
  const n = v => (v === null || v === undefined || v === '' ? null : Number(v));
  return { outSR: 4326, maxAllowableOffset: n(maxAllowableOffset), geometryPrecision: n(geometryPrecision) };
}

const ageDays = (iso, now = Date.now()) => (now - Date.parse(iso)) / 86400000;

export function openStore(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);
  const geoCache = new Map(); // rid -> GeoJSON, bounded
  const GEO_CACHE = 5000;

  const getLayer = db.prepare('SELECT * FROM layers WHERE key = ?');
  const listLayers = db.prepare('SELECT * FROM layers ORDER BY key');
  const getTile = db.prepare('SELECT * FROM tiles WHERE url = ?');
  const putTile = db.prepare('INSERT INTO tiles (url, status, content_type, body, fetched_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(url) DO UPDATE SET status = excluded.status, content_type = excluded.content_type, body = excluded.body, fetched_at = excluded.fetched_at');
  const byUrl = new Map(); // normalized url -> [layer rows]
  const refreshIndex = () => {
    byUrl.clear();
    for (const row of listLayers.all()) {
      const l = hydrate(row);
      if (!byUrl.has(l.url)) byUrl.set(l.url, []);
      byUrl.get(l.url).push(l);
    }
  };
  const hydrate = row => ({ ...row, variant: JSON.parse(row.variant), fields: JSON.parse(row.fields), meta: JSON.parse(row.meta), extent: row.extent ? JSON.parse(row.extent) : null, key_fields: row.key_fields ? JSON.parse(row.key_fields) : [] });
  refreshIndex();

  const rtName = id => `rt_${Number(id)}`;
  const statements = new Map();
  const stmt = sql => { let s = statements.get(sql); if (!s) { s = db.prepare(sql); statements.set(sql, s); } return s; };

  return {
    raw: db,
    layer: key => { const r = getLayer.get(key); return r ? hydrate(r) : null; },
    layers: () => listLayers.all().map(hydrate),
    // Stored layers for a layer URL (one per variant).
    layersFor: url => byUrl.get(normalizeUrl(url)) || [],
    isFresh(layer, now = Date.now()) {
      return Boolean(layer && layer.status === 'complete' && layer.fetched_at && ageDays(layer.fetched_at, now) <= layer.ttl_days);
    },
    // Replaces a layer's features in one transaction. features: Esri JSON features.
    replaceLayer({ key, url, variant, fields, meta, extent, keyFields = [], ttlDays, fetchedAt, features, bytes = null, ms = null, requests = null }) {
      db.exec('BEGIN');
      try {
        const old = getLayer.get(key);
        if (old) { stmt('DELETE FROM features WHERE layer_id = ?').run(old.id); stmt('DELETE FROM feature_keys WHERE layer_id = ?').run(old.id); db.exec(`DROP TABLE IF EXISTS ${rtName(old.id)}`); stmt('DELETE FROM layers WHERE id = ?').run(old.id); }
        const info = stmt(`INSERT INTO layers (key, url, variant, fields, meta, extent, key_fields, fetched_at, feature_count, ttl_days, status, bytes, ms, requests)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?)`).run(key, normalizeUrl(url), JSON.stringify(canonicalVariant(variant)), JSON.stringify(fields), JSON.stringify(meta),
          extent ? JSON.stringify(extent) : null, JSON.stringify(keyFields), fetchedAt, features.length, ttlDays, bytes, ms, requests);
        const id = Number(info.lastInsertRowid);
        db.exec(`CREATE VIRTUAL TABLE ${rtName(id)} USING rtree(rid, minx, maxx, miny, maxy)`);
        const ins = stmt('INSERT INTO features (layer_id, oid, attrs, geom) VALUES (?, ?, ?, ?)');
        const insKey = stmt('INSERT INTO feature_keys (layer_id, field, value, rid) VALUES (?, ?, ?, ?)');
        const rt = db.prepare(`INSERT INTO ${rtName(id)} (rid, minx, maxx, miny, maxy) VALUES (?, ?, ?, ?, ?)`);
        const oidField = meta.objectIdField;
        for (const f of features) {
          const attrs = f.attributes || {};
          const r = ins.run(id, attrs[oidField] ?? null, JSON.stringify(attrs), f.geometry ? JSON.stringify(f.geometry) : null);
          for (const k of keyFields) if (attrs[k] != null) insKey.run(id, k.toUpperCase(), String(attrs[k]).toUpperCase(), Number(r.lastInsertRowid));
          const gj = f.geometry ? esriToGeoJSON(f.geometry) : null;
          if (gj) { const [a, b, c, d] = bboxOf(gj); rt.run(Number(r.lastInsertRowid), a, c, b, d); }
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      refreshIndex();
    },
    // Records a failed download (the old copy, if any, stays as it was).
    markFailed({ key, url, variant, error, now }) {
      const old = getLayer.get(key);
      if (old) stmt('UPDATE layers SET error = ? WHERE id = ?').run(String(error).slice(0, 300), old.id);
      else stmt(`INSERT INTO layers (key, url, variant, fields, meta, status, error, fetched_at) VALUES (?, ?, ?, '[]', '{}', 'failed', ?, ?)`).run(key, normalizeUrl(url), JSON.stringify(canonicalVariant(variant)), String(error).slice(0, 300), now);
      refreshIndex();
    },
    // Features whose bounding box meets box ([xmin, ymin, xmax, ymax]).
    candidates(layer, box) {
      return stmt(`SELECT f.rid, f.oid, f.attrs, f.geom FROM ${rtName(layer.id)} r JOIN features f ON f.rid = r.rid WHERE r.minx <= ? AND r.maxx >= ? AND r.miny <= ? AND r.maxy >= ?`).all(box[2], box[0], box[3], box[1]);
    },
    // Features whose indexed field equals any value (case-insensitive); pairs: [[field, value], ...].
    byKeys(layer, pairs) {
      const out = new Map();
      const s = stmt('SELECT f.rid, f.oid, f.attrs, f.geom FROM feature_keys k JOIN features f ON f.rid = k.rid WHERE k.layer_id = ? AND k.field = ? AND k.value = ?');
      for (const [field, value] of pairs) for (const row of s.all(layer.id, String(field).toUpperCase(), String(value).toUpperCase())) out.set(row.rid, row);
      return [...out.values()];
    },
    all(layer) { return stmt('SELECT rid, oid, attrs, geom FROM features WHERE layer_id = ?').all(layer.id); },
    geojson(row) {
      if (!row.geom) return null;
      let g = geoCache.get(row.rid);
      if (g === undefined) {
        g = esriToGeoJSON(JSON.parse(row.geom));
        geoCache.set(row.rid, g);
        if (geoCache.size > GEO_CACHE) geoCache.delete(geoCache.keys().next().value);
      }
      return g;
    },
    tile(url) { return getTile.get(url) || null; },
    putTile(url, status, contentType, body, now = new Date().toISOString()) { putTile.run(url, status, contentType, body, now); },
    tileStats() { return stmt('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(body)), 0) AS bytes FROM tiles').get(); },
    close: () => db.close()
  };
}
