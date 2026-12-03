// Offline tests for Explore (src/services/explore.js, public/explore.*): the EXPLORE_ENABLED gate,
// the page served without the polish injection, parameterized read-only SQL, the degraded-layer
// rule (unknown layers never match, unknownCounts), the 503 answers, the shapes id cap and meta.
// INDEX_DB is an in-memory SQLite running the real migrations-index/0001_parcel_index.sql
// (test/fake-d1.js), wrapped to record every statement and its bound values.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import worker from '../src/index.js';
import { fakeD1 } from './fake-d1.js';
import { buildSearchQuery, parseSearchParams, MAX_LIMIT } from '../src/services/explore.js';

const ORIGIN = 'https://acresx.test';
const publicDir = new URL('../public/', import.meta.url);
const read = name => readFileSync(new URL(name, publicDir), 'utf8');
const INDEX_SCHEMA = new URL('../migrations-index/0001_parcel_index.sql', import.meta.url);
const ctx = { waitUntil() {} };

const realFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = async () => { throw new Error('network disabled in tests'); }; });
afterEach(() => { globalThis.fetch = realFetch; });

// Static assets as Cloudflare serves them: /explore -> explore.html, anything unknown -> index.html.
const assets = {
  requests: [],
  async fetch(request) {
    const path = new URL(request.url).pathname;
    this.requests.push(path);
    const file = path === '/explore' ? 'explore.html' : path.slice(1);
    const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8';
    if (file && existsSync(new URL(file, publicDir))) return new Response(read(file), { headers: { 'Content-Type': type } });
    return new Response(read('index.html'), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
};

// Records every prepared statement with its bound values; refuses anything but SELECT.
function recordingDb(inner = fakeD1({ migration: INDEX_SCHEMA })) {
  const calls = [];
  return {
    calls, inner,
    prepare(sql) {
      assert.match(sql, /^\s*SELECT\b/i, `explore must only read: ${sql}`);
      const stmt = params => ({
        bind: (...values) => stmt(values),
        async all() { calls.push({ sql, params }); return inner.prepare(sql).bind(...params).all(); },
        async first() { calls.push({ sql, params }); return inner.prepare(sql).bind(...params).first(); }
      });
      return stmt([]);
    }
  };
}

let seq = 0;
function addParcel(db, values = {}) {
  const row = {
    county_key: 'kootenai', parcel_id: `P${++seq}`, state: 'ID', inclusion_reason: 'rural_acreage',
    lat: 47.7, lng: -116.8, acres: 10, source_hash: 'h', first_seen_at: '2026-12-01', pulled_at: '2026-12-01', ...values
  };
  row.parcel_id_norm = row.parcel_id.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const cols = Object.keys(row);
  db.sqlite.prepare(`INSERT INTO parcels (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => row[c]));
  return row.parcel_id;
}
function seed() {
  const inner = fakeD1({ migration: INDEX_SCHEMA });
  inner.sqlite.prepare("INSERT INTO index_meta (key, value, updated_at) VALUES ('county:kootenai', ?, '2026-12-02T10:00Z')")
    .run(JSON.stringify({ runId: 'r1', status: 'succeeded', finishedAt: '2026-12-02T10:00Z', included: 27366, scored: 27000 }));
  inner.sqlite.prepare("INSERT INTO index_runs (run_id, county_key, mode, status, started_at, finished_at, git_sha, score_version, min_acres) VALUES ('r1', 'kootenai', 'full', 'succeeded', '2026-12-02T04:00Z', '2026-12-02T10:00Z', 'abc', '7', 1)").run();
  return inner;
}
const envWith = (db, extra = {}) => ({ EXPLORE_ENABLED: 'true', ASSETS: assets, INDEX_DB: db, ...extra });
const get = (path, env) => worker.fetch(new Request(`${ORIGIN}${path}`), env, ctx);

// ---- Gate

const PAGE_PATHS = ['/explore', '/explore.html', '/explore.js', '/explore.css'];
const API_PATHS = ['/api/explore/search', '/api/explore/shapes?ids=P1', '/api/explore/meta'];

test('flag off: every explore route is a 404 and INDEX_DB is never read', async () => {
  for (const flag of [undefined, 'false', 'TRUE', '1']) {
    const db = recordingDb();
    const env = { ASSETS: assets, INDEX_DB: db, ...(flag === undefined ? {} : { EXPLORE_ENABLED: flag }) };
    for (const path of PAGE_PATHS) {
      const r = await get(path, env);
      assert.equal(r.status, 404, `${path} with flag ${flag}`);
      assert.doesNotMatch(await r.text(), /explore/i);
    }
    const unknown = await get('/api/does-not-exist', env);
    const unknownBody = await unknown.text();
    for (const path of API_PATHS) {
      const r = await get(path, env);
      assert.equal(r.status, 404, `${path} with flag ${flag}`);
      assert.equal(await r.text(), unknownBody, 'same answer as an unknown API route');
      assert.equal(r.headers.get('Cache-Control'), unknown.headers.get('Cache-Control'));
    }
    assert.equal(db.calls.length, 0);
  }
});

test('flag on: /explore serves explore.html without the polish injection, noindex and no-store', async () => {
  const r = await get('/explore', envWith(recordingDb()));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.match(r.headers.get('X-Robots-Tag'), /noindex/);
  const html = await r.text();
  assert.equal(html, read('explore.html'));
  assert.doesNotMatch(html, /score-core\.js|deep-link\.js|ui-polish\.js/);
  assert.match(html, /src="\/explore\.js"/);
  assert.match(html, /verify[^<]*responsible agency/i, 'screening framing on the page');
  for (const asset of ['/explore.js', '/explore.css']) {
    const a = await get(asset, envWith(recordingDb()));
    assert.equal(a.status, 200);
    assert.equal(await a.text(), read(asset.slice(1)));
    assert.match(a.headers.get('X-Robots-Tag'), /noindex/);
  }
  // Not in the injection list of maybeInjectUiPolish().
  const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const list = index.match(/for\(const s of \[([^\]]+)\]\)/)[1];
  assert.doesNotMatch(list, /explore/);
});

test('production keeps Explore off; previews turn it on', () => {
  const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(wrangler, /"EXPLORE_ENABLED":\s*"false"/);
  const preview = readFileSync(new URL('../.github/workflows/preview.yml', import.meta.url), 'utf8');
  assert.match(preview, /--var ACCOUNTS_ENABLED:false --var EXPLORE_ENABLED:true/);
});

// ---- Search: parameterized SQL

test('search binds every user value and never writes it into the SQL text', async () => {
  const db = recordingDb(seed());
  const qs = 'county=kootenai&min_acres=7.25&max_acres=41.5&min_buildable_acres=3.5&min_score=6.5&max_slope=17&slope_stat=p90'
    + '&flood=none&wetlands=exclude_present&home_allowed=permitted,limited&manufactured_home_allowed=conditional&improved=no'
    + '&inclusion_reason=rural_vacant_small&public_water=served&public_sewer=served_or_likely&max_power_line_ft=1234.5'
    + '&bbox=47.1,-117.2,48.3,-116.1&sort=acres&dir=asc&limit=37&offset=11';
  const r = await get(`/api/explore/search?${qs}`, envWith(db));
  assert.equal(r.status, 200, await r.clone().text());
  const body = await r.json();
  assert.equal(body.limit, 37); assert.equal(body.offset, 11); assert.equal(body.county, 'kootenai');
  const search = db.calls.filter(c => /FROM parcels WHERE \(county_key = \?1\)/.test(c.sql));
  assert.ok(search.length >= 2);
  for (const { sql, params } of search) {
    for (const v of ['kootenai', '7.25', '41.5', '3.5', '6.5', '1234.5', 'rural_vacant_small', 'conditional', '47.1', '-117.2', '48.3', '-116.1']) {
      assert.ok(!sql.includes(v), `"${v}" written into SQL: ${sql}`);
    }
    assert.ok(params.includes('kootenai') && params.includes(7.25) && params.includes(1234.5) && params.includes('conditional'));
    assert.ok(params.length <= 100, 'D1 allows 100 bound parameters');
    assert.ok(Math.max(...[...sql.matchAll(/\?(\d+)/g)].map(m => Number(m[1]))) <= params.length);
  }
  const list = search.find(c => /LIMIT/.test(c.sql));
  assert.match(list.sql, /ORDER BY acres ASC NULLS LAST, parcel_id ASC/);
  assert.deepEqual(list.params.slice(-2), [37, 11]);
});

test('hostile or out-of-range input is refused before any query; huge limits are clamped', async () => {
  const hostile = [
    "min_acres='; DROP TABLE parcels; --", 'min_acres=1e309', 'min_acres=-5', 'min_score=11', 'max_slope=abc',
    'sort=score;DROP TABLE parcels', "sort=acres' --", 'dir=sideways', "flood=none' OR 1=1", 'slope_stat=slope_max_pct',
    "home_allowed=permitted') OR 1=1 --", 'home_allowed=not_permitted', 'improved=maybe', 'inclusion_reason=everything',
    "county=kootenai'--", 'county=../etc', 'bbox=1,2,3', 'bbox=48,-116,47,-117', 'bbox=1,2,3,DROP', 'limit=-1', 'limit=10;', 'offset=999999999',
    'min_acres=50&max_acres=10', 'min_acres=1&min_acres=2', 'public_water=yes'
  ];
  for (const qs of hostile) {
    const db = recordingDb(seed());
    const r = await get(`/api/explore/search?${qs}`, envWith(db));
    assert.equal(r.status, 400, qs);
    assert.ok((await r.json()).error, qs);
    assert.equal(db.calls.length, 0, `${qs} reached the database`);
  }
  const db = recordingDb(seed());
  const r = await get('/api/explore/search?limit=99999999', envWith(db));
  assert.equal(r.status, 200);
  assert.equal((await r.json()).limit, MAX_LIMIT);
  assert.equal(db.calls.find(c => /LIMIT/.test(c.sql)).params.at(-2), MAX_LIMIT);
  // A county that is well formed but not in the index is refused after the whitelist read only.
  const db2 = recordingDb(seed());
  const r2 = await get('/api/explore/search?county=spokane', envWith(db2));
  assert.equal(r2.status, 400);
  assert.ok(db2.calls.every(c => !/FROM parcels WHERE \(county_key = \?1\)/.test(c.sql)));
});

test('the query builder keeps sort and slope columns to its whitelist', () => {
  const f = parseSearchParams(new URLSearchParams('max_slope=10&slope_stat=median&sort=buildable&dir=desc'));
  const q = buildSearchQuery(f, 'kootenai');
  assert.match(q.listSql, /slope_median_pct <= \?2/);
  assert.match(q.listSql, /ORDER BY buildable_acres DESC, parcel_id ASC/);
  assert.deepEqual(q.unknownKeys, ['slope']);
  assert.deepEqual(q.params, ['kootenai', 10, 200, 0]);
});

// ---- Degraded-layer rule

test('unknown layers never match a filter and are counted per filter in unknownCounts', async () => {
  const inner = seed();
  const ok = addParcel(inner, { flood_share_pct: 0, manufactured_home_status: 'permitted', score: 8 });
  addParcel(inner, { flood_share_pct: null, manufactured_home_status: 'permitted', score: 7 });   // unknown flood only
  addParcel(inner, { flood_share_pct: null, manufactured_home_status: 'permitted', score: 6 });   // unknown flood only
  addParcel(inner, { flood_share_pct: 12, manufactured_home_status: 'permitted', score: 9 });     // in a flood zone
  addParcel(inner, { flood_share_pct: 0, manufactured_home_status: null, score: 5 });            // unknown MH only
  addParcel(inner, { flood_share_pct: 0, manufactured_home_status: 'not_mapped', score: 5 });    // unknown MH only
  addParcel(inner, { flood_share_pct: null, manufactured_home_status: null, score: 5 });         // unknown both: neither count
  addParcel(inner, { flood_share_pct: null, manufactured_home_status: 'not_permitted' });        // fails MH: not a flood unknown
  addParcel(inner, { flood_share_pct: 0, manufactured_home_status: 'permitted', acres: 0.5 });   // outside the acreage
  addParcel(inner, { county_key: 'gallatin', state: 'MT', flood_share_pct: null, manufactured_home_status: 'permitted' });

  const r = await get('/api/explore/search?flood=none&manufactured_home_allowed=permitted,limited&min_acres=1', envWith(recordingDb(inner)));
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.total, 1);
  assert.deepEqual(body.results.map(x => x.parcel_id), [ok]);
  assert.deepEqual(body.unknownCounts, { flood: 2, manufactured_home_allowed: 2 });

  // Each status-like layer: its "not measured" values are unknown, never a match.
  const w = seed();
  addParcel(w, { wetlands_category: 'none' }); addParcel(w, { wetlands_category: 'nearby' });
  addParcel(w, { wetlands_category: 'present' }); addParcel(w, { wetlands_category: 'unmeasured' }); addParcel(w, { wetlands_category: null });
  addParcel(w, { wetlands_category: 'none', public_water: 'unavailable' });
  const wb = await (await get('/api/explore/search?wetlands=exclude_present', envWith(recordingDb(w)))).json();
  assert.equal(wb.total, 3);
  assert.deepEqual(wb.unknownCounts, { wetlands: 2 });
  const pw = await (await get('/api/explore/search?public_water=served_or_likely&improved=yes', envWith(recordingDb(w)))).json();
  assert.equal(pw.total, 0);
  assert.deepEqual(pw.unknownCounts, { improved: 0, public_water: 0 }, 'a row failing another filter is not counted');
});

test('search results: fields, no owner data, NULL scores last, bbox finds large parcels crossing the edge', async () => {
  const inner = seed();
  addParcel(inner, { parcel_id: 'A1', score: null, acres: 40 });
  addParcel(inner, { parcel_id: 'B2', score: 9.1, score_rating: 'Excellent', score_provisional: 0, improved: 1, situs_city: 'Rathdrum' });
  addParcel(inner, { parcel_id: 'C3', score: 6, lat: 47.5, lng: -116.5, bbox_min_lat: 47.4, bbox_max_lat: 47.6, bbox_min_lng: -116.6, bbox_max_lng: -116.4 });
  const body = await (await get('/api/explore/search', envWith(recordingDb(inner)))).json();
  assert.deepEqual(body.results.map(r => r.parcel_id), ['B2', 'C3', 'A1']);
  const asc = await (await get('/api/explore/search?sort=score&dir=asc', envWith(recordingDb(inner)))).json();
  assert.deepEqual(asc.results.map(r => r.parcel_id), ['C3', 'B2', 'A1'], 'unscored last in either direction');
  const b2 = body.results[0];
  assert.equal(b2.score_provisional, false); assert.equal(b2.improved, true); assert.equal(b2.situs_city, 'Rathdrum');
  assert.equal(b2.state, 'ID'); assert.equal(b2.county, 'Kootenai');
  assert.equal(body.state, 'ID'); assert.equal(body.countyName, 'Kootenai');
  for (const key of ['parcel_id', 'lat', 'lng', 'acres', 'buildable_acres', 'score', 'score_rating', 'zoning_code', 'flood_share_pct', 'wetlands_category', 'slope_median_pct', 'septic_grade', 'well_depth_ft', 'public_water', 'power_provider', 'power_line_distance_ft', 'inclusion_reason', 'layers_missing']) {
    assert.ok(key in b2, key);
  }
  assert.ok(!Object.keys(b2).some(k => /owner|mail|address|list_price/i.test(k)));
  // The view's west edge is at -116.45: C3's pin (-116.5) is outside, its outline is not.
  const bb = await (await get('/api/explore/search?bbox=47.45,-116.45,47.55,-116.3', envWith(recordingDb(inner)))).json();
  assert.deepEqual(bb.results.map(r => r.parcel_id), ['C3']);
});

// ---- 503 answers

test('a missing INDEX_DB binding or a D1 error is a clean 503 JSON answer', async () => {
  const broken = { prepare() { return { bind() { return this; }, async all() { throw new Error('D1_ERROR: no such table'); } }; } };
  for (const db of [undefined, null, {}, broken]) {
    for (const path of API_PATHS) {
      const r = await get(path, envWith(db));
      assert.equal(r.status, 503, `${path} with ${db && Object.keys(db)}`);
      assert.match(r.headers.get('Content-Type'), /application\/json/);
      assert.equal(r.headers.get('Cache-Control'), 'no-store');
      assert.ok((await r.json()).error);
    }
  }
  // Tables missing (migration not applied) behaves the same.
  const empty = recordingDb(fakeD1({ migrate: false }));
  assert.equal((await get('/api/explore/meta', envWith(empty))).status, 503);
});

// ---- Shapes

test('shapes: GeoJSON outlines for at most 200 ids, one bound parameter for the list', async () => {
  const inner = seed();
  const polygon = { type: 'Polygon', coordinates: [[[-116.8, 47.7], [-116.79, 47.7], [-116.79, 47.71], [-116.8, 47.7]]] };
  for (const id of ['S1', 'S2']) {
    addParcel(inner, { parcel_id: id });
    inner.sqlite.prepare("INSERT INTO parcel_shapes (county_key, parcel_id, geojson, tolerance_m, updated_at) VALUES ('kootenai', ?, ?, 5, 'now')").run(id, JSON.stringify(polygon));
  }
  const db = recordingDb(inner);
  const r = await get('/api/explore/shapes?county=kootenai&ids=S1,S2,NOPE', envWith(db));
  assert.equal(r.status, 200);
  const fc = await r.json();
  assert.equal(fc.type, 'FeatureCollection');
  assert.deepEqual(fc.features.map(f => f.properties.parcel_id).sort(), ['S1', 'S2']);
  assert.deepEqual(fc.features[0].geometry, polygon);
  assert.ok(!db.calls[0].sql.includes('S1'));
  assert.equal(db.calls[0].params.length, 2);

  const ids = Array.from({ length: 201 }, (_, i) => `X${i}`).join(',');
  const db2 = recordingDb(inner);
  assert.equal((await get(`/api/explore/shapes?ids=${ids}`, envWith(db2))).status, 400);
  assert.equal((await get(`/api/explore/shapes?ids=${ids.split(',').slice(0, 200).join(',')}`, envWith(db2))).status, 200);
  for (const qs of ['', 'ids=', "ids=S1,'); DROP TABLE parcels; --", 'ids=S1&county=Bad-County', 'ids=S1&ids=S2']) {
    const db3 = recordingDb(inner);
    assert.equal((await get(`/api/explore/shapes?${qs}`, envWith(db3))).status, 400, qs);
    assert.equal(db3.calls.length, 0);
  }
});

// ---- Meta

test('meta lists counties with parcel counts and the last run time', async () => {
  const inner = seed();
  addParcel(inner); addParcel(inner); addParcel(inner, { index_status: 'removed' });
  addParcel(inner, { county_key: 'gallatin', state: 'MT' });
  const r = await get('/api/explore/meta', envWith(recordingDb(inner)));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.defaultCounty, 'kootenai');
  assert.deepEqual(body.counties.map(c => [c.key, c.name, c.state, c.parcels]), [['gallatin', 'Gallatin', 'MT', 1], ['kootenai', 'Kootenai', 'ID', 2]]);
  const k = body.counties.find(c => c.key === 'kootenai');
  assert.equal(k.lastRunAt, '2026-12-02T10:00Z'); assert.equal(k.lastRunStatus, 'succeeded');
});

// ---- Frontend helpers

test('explore.js links to the report in the deep-link form and words unknown counts honestly', () => {
  const sandbox = { URLSearchParams };
  vm.runInNewContext(read('explore.js'), sandbox);
  const ex = sandbox.AcresXExplore;
  assert.equal(ex.reportLink({ state: 'ID', county: 'Kootenai', parcel: 'C72150030040' }), '/?state=ID&county=Kootenai&parcel=C72150030040');
  assert.deepEqual([...ex.unknownMessages({ flood: 312, wetlands: 1, score: 0 })],
    ['312 more parcels have no flood data and were left out.', '1 more parcel has no wetlands data and was left out.']);
  assert.equal(ex.esc('<img onerror=x>'), '&lt;img onerror=x&gt;');
});
