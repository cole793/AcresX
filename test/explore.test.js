// Offline tests for Explore (src/services/explore.js, public/explore.*): the EXPLORE_ENABLED gate,
// the page served without the polish injection, parameterized read-only SQL, the degraded-layer
// rule (unknown layers never match, unknownCounts), vacant land only and the raw/improved land
// type, the 503 answers, the shapes id cap and meta.
// INDEX_DB is an in-memory SQLite running the real migrations-index/0001_parcel_index.sql
// (test/fake-d1.js), wrapped to record every statement and its bound values.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import worker from '../src/index.js';
import { fakeD1 } from './fake-d1.js';
import { buildSearchQuery, buildPinsQuery, parseSearchParams, MAX_LIMIT, MAX_PINS, LAND_TYPE_SQL } from '../src/services/explore.js';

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
    lat: 47.7, lng: -116.8, acres: 10, improved: 0, source_hash: 'h', first_seen_at: '2026-12-01', pulled_at: '2026-12-01', ...values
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
const API_PATHS = ['/api/explore/search', '/api/explore/pins', '/api/explore/parcel?id=P1', '/api/explore/shapes?ids=P1', '/api/explore/meta'];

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
    + '&flood=none&wetlands=exclude_present&home_allowed=permitted,limited&manufactured_home_allowed=conditional&improved=no&land_type=raw'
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
    assert.ok(params.includes('kootenai') && params.includes(7.25) && params.includes(1234.5) && params.includes('conditional') && params.includes('raw'));
    assert.match(sql, /\(improved = 0\)/, 'vacant land only');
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
    'min_acres=50&max_acres=10', 'min_acres=1&min_acres=2', 'public_water=yes',
    'improved=yes', 'improved=any', 'improved=1', 'improved=no&improved=no', 'inclusion_reason=rural_improved',
    'land_type=unknown', 'land_type=vacant', "land_type=raw' OR 1=1 --", 'land_type=raw&land_type=improved'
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
  assert.deepEqual(q.unknownKeys, ['improved', 'slope']);
  assert.deepEqual(q.params, ['kootenai', 10, 200, 0]);
  assert.match(q.listSql, /\(improved = 0\)/);
  assert.match(q.listSql, /AS land_type FROM parcels/);
  // Both land types is the default: no filter, no unknown count.
  assert.equal(parseSearchParams(new URLSearchParams('land_type=raw,improved')).landType, null);
  const lt = buildSearchQuery(parseSearchParams(new URLSearchParams('land_type=improved')), 'kootenai');
  assert.deepEqual(lt.unknownKeys, ['improved', 'land_type']);
  assert.deepEqual(lt.countParams, ['kootenai', 'improved']);
  assert.ok(lt.countSql.includes(`${LAND_TYPE_SQL} = ?2`), 'the chosen land type is bound, not written');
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
  assert.deepEqual(body.unknownCounts, { improved: 0, flood: 2, manufactured_home_allowed: 2 });

  // Each status-like layer: its "not measured" values are unknown, never a match.
  const w = seed();
  addParcel(w, { wetlands_category: 'none' }); addParcel(w, { wetlands_category: 'nearby' });
  addParcel(w, { wetlands_category: 'present' }); addParcel(w, { wetlands_category: 'unmeasured' }); addParcel(w, { wetlands_category: null });
  addParcel(w, { wetlands_category: 'none', public_water: 'unavailable' });
  const wb = await (await get('/api/explore/search?wetlands=exclude_present', envWith(recordingDb(w)))).json();
  assert.equal(wb.total, 3);
  assert.deepEqual(wb.unknownCounts, { improved: 0, wetlands: 2 });
  const pw = await (await get('/api/explore/search?public_water=served_or_likely&land_type=improved', envWith(recordingDb(w)))).json();
  assert.equal(pw.total, 0);
  assert.deepEqual(pw.unknownCounts, { improved: 0, public_water: 0, land_type: 0 }, 'a row failing another filter is not counted');
});

test('search results: fields, no owner data, NULL scores last, bbox finds large parcels crossing the edge', async () => {
  const inner = seed();
  addParcel(inner, { parcel_id: 'A1', score: null, acres: 40 });
  addParcel(inner, { parcel_id: 'B2', score: 9.1, score_rating: 'Excellent', score_provisional: 0, situs_city: 'Rathdrum' });
  addParcel(inner, { parcel_id: 'C3', score: 6, lat: 47.5, lng: -116.5, bbox_min_lat: 47.4, bbox_max_lat: 47.6, bbox_min_lng: -116.6, bbox_max_lng: -116.4 });
  const body = await (await get('/api/explore/search', envWith(recordingDb(inner)))).json();
  assert.deepEqual(body.results.map(r => r.parcel_id), ['B2', 'C3', 'A1']);
  const asc = await (await get('/api/explore/search?sort=score&dir=asc', envWith(recordingDb(inner)))).json();
  assert.deepEqual(asc.results.map(r => r.parcel_id), ['C3', 'B2', 'A1'], 'unscored last in either direction');
  const b2 = body.results[0];
  assert.equal(b2.score_provisional, false); assert.equal(b2.improved, false); assert.equal(b2.land_type, 'unknown'); assert.equal(b2.situs_city, 'Rathdrum');
  assert.equal(b2.state, 'ID'); assert.equal(b2.county, 'Kootenai');
  assert.equal(body.state, 'ID'); assert.equal(body.countyName, 'Kootenai');
  for (const key of ['land_type', 'parcel_id', 'lat', 'lng', 'acres', 'buildable_acres', 'score', 'score_rating', 'zoning_code', 'flood_share_pct', 'wetlands_category', 'slope_median_pct', 'septic_grade', 'well_depth_ft', 'public_water', 'power_provider', 'power_line_distance_ft', 'power_line_source', 'inclusion_reason', 'layers_missing']) {
    assert.ok(key in b2, key);
  }
  assert.ok(!Object.keys(b2).some(k => /owner|mail|address|list_price/i.test(k)));
  // The view's west edge is at -116.45: C3's pin (-116.5) is outside, its outline is not.
  const bb = await (await get('/api/explore/search?bbox=47.45,-116.45,47.55,-116.3', envWith(recordingDb(inner)))).json();
  assert.deepEqual(bb.results.map(r => r.parcel_id), ['C3']);
});

// ---- Vacant land only, raw / improved land type

test('parcels with a building or an unknown building status are never listed, ranked or counted', async () => {
  const inner = seed();
  addParcel(inner, { parcel_id: 'BUILT1', improved: 1, inclusion_reason: 'rural_improved', score: 9.9 });
  addParcel(inner, { parcel_id: 'BUILT2', improved: 1, score: 9.8 });
  addParcel(inner, { parcel_id: 'NULL1', improved: null, score: 9.7 });
  addParcel(inner, { parcel_id: 'NULL2', improved: null, score: 9.6, flood_share_pct: 0 });
  addParcel(inner, { parcel_id: 'NULL3', improved: null, score: 9.5, flood_share_pct: 5 });   // fails flood: not counted there
  addParcel(inner, { parcel_id: 'NULL4', improved: null, acres: 0.5 });                       // outside the acreage
  addParcel(inner, { parcel_id: 'VAC1', score: 6, flood_share_pct: 0 });
  addParcel(inner, { parcel_id: 'VAC2', score: 7 });
  addParcel(inner, { county_key: 'gallatin', state: 'MT', improved: null });

  for (const sort of ['score', 'acres', 'buildable']) {
    for (const dir of ['desc', 'asc']) {
      const body = await (await get(`/api/explore/search?min_acres=1&sort=${sort}&dir=${dir}`, envWith(recordingDb(inner)))).json();
      assert.deepEqual(body.results.map(r => r.parcel_id).sort(), ['VAC1', 'VAC2'], `${sort} ${dir}`);
      assert.equal(body.total, 2);
      assert.deepEqual(body.unknownCounts, { improved: 3 });
      assert.ok(body.results.every(r => r.improved === false));
    }
  }
  const top = await (await get('/api/explore/search', envWith(recordingDb(inner)))).json();
  assert.deepEqual(top.results.map(r => r.parcel_id), ['VAC2', 'VAC1'], 'the best-rated listed parcel is vacant');
  assert.deepEqual(top.unknownCounts, { improved: 4 });
  // With another filter, an unknown building status is counted only when the row passes it.
  const fl = await (await get('/api/explore/search?flood=none', envWith(recordingDb(inner)))).json();
  assert.deepEqual(fl.results.map(r => r.parcel_id), ['VAC1']);
  assert.deepEqual(fl.unknownCounts, { improved: 1, flood: 1 });
  // improved=no is accepted and changes nothing; the vacant rule is not something to switch off.
  const no = await (await get('/api/explore/search?improved=no', envWith(recordingDb(inner)))).json();
  assert.deepEqual(no.results.map(r => r.parcel_id), ['VAC2', 'VAC1']);
  for (const qs of ['improved=yes', 'improved=any']) {
    const db = recordingDb(inner);
    const r = await get(`/api/explore/search?${qs}`, envWith(db));
    assert.equal(r.status, 400, qs);
    assert.match((await r.json()).error, /vacant land only/);
    assert.equal(db.calls.length, 0);
  }
});

// Each case: [parcel id, power_line_distance_ft, road_distance_ft, road_public, expected land_type].
const LAND_CASES = [
  ['IMP_NEAR_ROAD', 120, 40, 0, 'improved'],          // power <= 300, a road within 100 ft
  ['IMP_PUBLIC', 300, 900, 1, 'improved'],            // power at the limit, nearest road is public
  ['IMP_BOTH', 0, 100, 1, 'improved'],                // road at the limit
  ['RAW_FAR_POWER', 301, 10, 1, 'raw'],               // power just over the limit, good road
  ['RAW_FAR_POWER_NOROAD', 5000, null, null, 'raw'],  // power far: raw whatever the road data says
  ['RAW_PRIVATE_FAR', 50, 101, 0, 'raw'],             // power near, nearest road private and 101 ft away
  ['UNK_NO_POWER', null, 10, 1, 'unknown'],           // power line distance not measured
  ['UNK_NO_ROAD', 50, null, null, 'unknown'],         // power near, this row has no road data
  ['RAW_NO_ROAD_NEAR', null, null, 0, 'raw'],         // road lookup answered: no road within the search, no frontage
  ['RAW_ROAD_FAR_NO_POWER', null, 400, 0, 'raw'],     // power unknown but the road access fails: raw
  ['UNK_FRONTAGE_NO_POWER', null, 0, 1, 'unknown']    // public frontage, but no usable power line: not raw
];

test('land_type: raw, improved or unknown from power line and road access', async () => {
  const inner = seed();
  for (const [id, power, road, pub] of LAND_CASES) addParcel(inner, { parcel_id: id, power_line_distance_ft: power, road_distance_ft: road, road_public: pub });
  const body = await (await get('/api/explore/search?limit=500', envWith(recordingDb(inner)))).json();
  const got = Object.fromEntries(body.results.map(r => [r.parcel_id, r.land_type]));
  assert.deepEqual(got, Object.fromEntries(LAND_CASES.map(c => [c[0], c[4]])));

  // No road data: power near is not enough any more (unknown, not improved); power far is raw.
  const noRoads = seed();
  addParcel(noRoads, { parcel_id: 'N1', power_line_distance_ft: 200 });
  addParcel(noRoads, { parcel_id: 'N2', power_line_distance_ft: 400 });
  addParcel(noRoads, { parcel_id: 'N3', power_line_distance_ft: null });
  const nb = await (await get('/api/explore/search', envWith(recordingDb(noRoads)))).json();
  assert.deepEqual(Object.fromEntries(nb.results.map(r => [r.parcel_id, r.land_type])), { N1: 'unknown', N2: 'raw', N3: 'unknown' });
});

test('power line: only a usable distribution distance counts; old transmission rows read as unknown', async () => {
  const inner = seed();
  // New rows (pipeline/columns.mjs indexPowerLine): a code, and a distance only for utility_map / osm_mapped.
  addParcel(inner, { parcel_id: 'NEW-UTIL', power_line_distance_ft: 90, power_line_source: 'utility_map', road_distance_ft: 0, road_public: 1 });
  addParcel(inner, { parcel_id: 'NEW-TX', power_line_distance_ft: null, power_line_source: 'transmission_only', road_distance_ft: 0, road_public: 1 });
  addParcel(inner, { parcel_id: 'NEW-NONE', power_line_distance_ft: null, power_line_source: 'no_line_data', road_distance_ft: 0, road_public: 1 });
  // Rows written before the rule: "<lineType> · <label>" with a distance for any line.
  addParcel(inner, { parcel_id: 'OLD-TX', power_line_distance_ft: 120, power_line_source: 'transmission · HIFLD', road_distance_ft: 0, road_public: 1 });
  addParcel(inner, { parcel_id: 'OLD-UNK', power_line_distance_ft: 80, power_line_source: 'unknown · OSM', road_distance_ft: 0, road_public: 1 });
  addParcel(inner, { parcel_id: 'OLD-AVISTA', power_line_distance_ft: 40, power_line_source: 'distribution · Avista map', road_distance_ft: 0, road_public: 1 });
  // Old OSM distribution rows: within OSM_COST_MAX_FT (1,000 ft) the report used the distance; farther it was "not confirmed".
  addParcel(inner, { parcel_id: 'OLD-OSM-NEAR', power_line_distance_ft: 240, power_line_source: 'distribution · OSM', road_distance_ft: 0, road_public: 1 });
  addParcel(inner, { parcel_id: 'OLD-OSM-FAR', power_line_distance_ft: 4000, power_line_source: 'distribution · OSM', road_distance_ft: 0, road_public: 1 });
  const body = await (await get('/api/explore/search?limit=500', envWith(recordingDb(inner)))).json();
  const by = Object.fromEntries(body.results.map(r => [r.parcel_id, r]));
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([id, r]) => [id, [r.power_line_distance_ft, r.power_line_source, r.land_type]])), {
    'NEW-UTIL': [90, 'utility_map', 'improved'],
    'NEW-TX': [null, 'transmission_only', 'unknown'],
    'NEW-NONE': [null, 'no_line_data', 'unknown'],
    'OLD-TX': [null, 'transmission_only', 'unknown'],
    'OLD-UNK': [null, 'unconfirmed_osm', 'unknown'],
    'OLD-AVISTA': [40, 'utility_map', 'improved'],
    'OLD-OSM-NEAR': [240, 'osm_mapped', 'improved'],
    'OLD-OSM-FAR': [null, 'unconfirmed_osm', 'unknown']
  });
  // The power-line filter never matches a transmission distance either; those count as unknown.
  const near = await (await get('/api/explore/search?max_power_line_ft=500', envWith(recordingDb(inner)))).json();
  assert.deepEqual(near.results.map(r => r.parcel_id).sort(), ['NEW-UTIL', 'OLD-AVISTA', 'OLD-OSM-NEAR']);
  assert.equal(near.unknownCounts.power_line, 5);
  const osmFar = await (await get('/api/explore/parcel?id=OLD-OSM-FAR', envWith(recordingDb(inner)))).json();
  assert.deepEqual([osmFar.result.power_line_distance_ft, osmFar.result.power_line_source, osmFar.result.land_type], [null, 'unconfirmed_osm', 'unknown']);
  // The single-parcel card answers the same field.
  const one = await (await get('/api/explore/parcel?id=OLD-TX', envWith(recordingDb(inner)))).json();
  assert.deepEqual([one.result.power_line_distance_ft, one.result.power_line_source, one.result.land_type], [null, 'transmission_only', 'unknown']);
});

test('sort=score: ties go to the larger buildable area, then the larger parcel, then the id', async () => {
  const inner = seed();
  addParcel(inner, { parcel_id: 'A1', score: 9.18, buildable_acres: 2, acres: 5 });
  addParcel(inner, { parcel_id: 'A2', score: 9.18, buildable_acres: 8, acres: 10 });
  addParcel(inner, { parcel_id: 'A3', score: 9.18, buildable_acres: 8, acres: 20 });
  addParcel(inner, { parcel_id: 'A4', score: 9.18, buildable_acres: null, acres: 40 });
  addParcel(inner, { parcel_id: 'A5', score: 9.5, buildable_acres: 1, acres: 1 });
  addParcel(inner, { parcel_id: 'A0', score: 9.18, buildable_acres: 2, acres: 5 });
  const db = recordingDb(inner);
  const body = await (await get('/api/explore/search', envWith(db))).json();
  assert.deepEqual(body.results.map(r => r.parcel_id), ['A5', 'A3', 'A2', 'A0', 'A1', 'A4']);
  const list = db.calls.find(c => /ORDER BY/.test(c.sql));
  assert.match(list.sql, /ORDER BY score DESC, buildable_acres DESC, acres DESC, parcel_id ASC LIMIT \?\d+ OFFSET \?\d+$/);
  // Other sorts keep the id as their only tie-break.
  const q = buildSearchQuery(parseSearchParams(new URLSearchParams('sort=acres')), 'kootenai');
  assert.match(q.listSql, /ORDER BY acres DESC, parcel_id ASC/);
});

test('land_type filter: one choice matches only that type, unknowns are counted, both is the default', async () => {
  const inner = seed();
  for (const [id, power, road, pub] of LAND_CASES) addParcel(inner, { parcel_id: id, power_line_distance_ft: power, road_distance_ft: road, road_public: pub });
  addParcel(inner, { parcel_id: 'UNK_SMALL', power_line_distance_ft: null, acres: 0.5 });         // unknown, fails acreage
  addParcel(inner, { parcel_id: 'UNK_FLOOD', power_line_distance_ft: null, flood_share_pct: 9 });  // unknown, fails flood only
  addParcel(inner, { parcel_id: 'IMP_BUILT', improved: 1, power_line_distance_ft: 10, road_public: 1 });
  const ids = body => body.results.map(r => r.parcel_id).sort();
  const want = type => LAND_CASES.filter(c => c[4] === type).map(c => c[0]).sort();

  const imp = await (await get('/api/explore/search?land_type=improved&min_acres=1', envWith(recordingDb(inner)))).json();
  assert.deepEqual(ids(imp), want('improved'));
  assert.equal(imp.total, 3);
  assert.deepEqual(imp.unknownCounts, { improved: 0, land_type: 4 }, 'UNK_NO_POWER, UNK_NO_ROAD, UNK_FRONTAGE_NO_POWER, UNK_FLOOD');
  assert.ok(imp.results.every(r => r.land_type === 'improved'));

  const raw = await (await get('/api/explore/search?land_type=raw&min_acres=1', envWith(recordingDb(inner)))).json();
  assert.deepEqual(ids(raw), want('raw'));
  assert.ok(raw.results.every(r => r.land_type === 'raw'));
  assert.deepEqual(raw.unknownCounts, { improved: 0, land_type: 4 });
  // With the flood filter on, UNK_FLOOD fails flood and is no longer a land type unknown.
  const rawFlood = await (await get('/api/explore/search?land_type=RAW&min_acres=1&flood=none', envWith(recordingDb(inner)))).json();
  assert.deepEqual(ids(rawFlood), []);
  assert.deepEqual(rawFlood.unknownCounts, { improved: 0, flood: want('raw').length, land_type: 0 });

  for (const qs of ['', 'land_type=raw,improved', 'land_type=improved,raw']) {
    const both = await (await get(`/api/explore/search?min_acres=1&limit=500&${qs}`, envWith(recordingDb(inner)))).json();
    assert.equal(both.total, LAND_CASES.length + 1, `${qs}: every vacant land type, unknown included`);
    assert.ok(!('land_type' in both.unknownCounts), qs);
  }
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

// ---- Pins (every match for the map)

test('pins: same filters and total as /search, compact rows rounded to 5 decimals, vacant only', async () => {
  const inner = seed();
  addParcel(inner, { parcel_id: 'PA', lat: 47.123456789, lng: -116.987654321, score: 8.7, flood_share_pct: 0, power_line_distance_ft: 50, road_public: 1 });
  addParcel(inner, { parcel_id: 'PB', score: 6.2, flood_share_pct: null, acres: 3, power_line_distance_ft: 900 });
  addParcel(inner, { parcel_id: 'PC', score: null, flood_share_pct: 0, acres: 25, slope_max_pct: 40 });
  addParcel(inner, { parcel_id: 'PD', score: 9.9, improved: 1 });
  addParcel(inner, { parcel_id: 'PE', score: 9.8, improved: null });
  addParcel(inner, { parcel_id: 'PF', score: 4, flood_share_pct: 30, wetlands_category: 'present', acres: 0.5 });
  addParcel(inner, { parcel_id: 'PG', county_key: 'gallatin', state: 'MT', score: 9 });
  const filters = ['', 'flood=none', 'min_acres=2&max_acres=20', 'min_score=5', 'max_slope=30', 'land_type=raw', 'land_type=improved',
    'wetlands=exclude_present', 'min_acres=1&flood=none&sort=acres&dir=asc', 'improved=no', 'county=kootenai&max_power_line_ft=100'];
  for (const qs of filters) {
    const db = recordingDb(inner);
    const search = await (await get(`/api/explore/search?${qs}&limit=500`, envWith(recordingDb(inner)))).json();
    const r = await get(`/api/explore/pins?${qs}`, envWith(db));
    assert.equal(r.status, 200, qs);
    assert.equal(r.headers.get('Cache-Control'), 'no-store', 'same caching as the other explore routes');
    assert.match(r.headers.get('X-Robots-Tag'), /noindex/);
    const body = await r.json();
    assert.equal(body.total, search.total, `${qs}: same total as /search`);
    assert.equal(body.rows.length, search.total, `${qs}: every match, not one page`);
    assert.deepEqual(body.rows.map(row => row[0]).sort(), search.results.map(x => x.parcel_id).sort(), `${qs}: the same parcels`);
    assert.equal(body.capped, false);
    assert.equal(body.cap, MAX_PINS);
    assert.deepEqual(body.fields, ['id', 'lat', 'lng', 'score', 'land_type']);
    assert.ok(body.rows.every(row => Array.isArray(row) && row.length === 5));
    assert.ok(!body.rows.some(row => ['PD', 'PE'].includes(row[0])), `${qs}: built or unknown building status never pinned`);
    // One query after the county check, read-only and parameterized.
    const pinCalls = db.calls.filter(c => /FROM parcels WHERE \(county_key = \?1\)/.test(c.sql));
    assert.equal(pinCalls.length, 1, qs);
    assert.match(pinCalls[0].sql, /\(improved = 0\)/);
  }
  const all = await (await get('/api/explore/pins', envWith(recordingDb(inner)))).json();
  assert.equal(all.county, 'kootenai');
  assert.deepEqual(all.rows.map(r => r[0]), ['PA', 'PB', 'PF', 'PC'], 'highest score first, unscored last');
  assert.deepEqual(all.rows[0], ['PA', 47.12346, -116.98765, 8.7, 'improved']);
  assert.deepEqual(all.rows[1].slice(3), [6.2, 'raw']);
  assert.deepEqual(all.rows[3].slice(3), [null, 'unknown']);
  const none = await (await get('/api/explore/pins?min_acres=5000', envWith(recordingDb(inner)))).json();
  assert.deepEqual([none.total, none.rows.length, none.capped], [0, 0, false]);
});

test('pins: values are bound, never written into the SQL text, with the same filter SQL as /search', () => {
  const f = parseSearchParams(new URLSearchParams('min_acres=7.25&home_allowed=permitted,limited&land_type=raw&max_power_line_ft=1234.5'));
  const q = buildPinsQuery(f, 'kootenai', 99);
  for (const v of ['kootenai', '7.25', '1234.5', 'permitted', "= 'raw'", '99']) assert.ok(!q.sql.includes(v), `${v} in ${q.sql}`);
  assert.deepEqual(q.params, ['kootenai', 7.25, 'permitted', 'limited', 'raw', 1234.5, 99]);
  assert.match(q.sql, /COUNT\(\*\) OVER \(\) AS total/);
  const search = buildSearchQuery(f, 'kootenai');
  const whereOf = sql => sql.slice(sql.indexOf(' FROM parcels WHERE '), sql.indexOf(' ORDER BY '));
  assert.equal(whereOf(q.sql), whereOf(search.listSql));
});

test('pins: at most MAX_PINS rows, the full total and capped: true past the cap', async () => {
  const inner = seed();
  const n = MAX_PINS + 5;
  const cols = ['county_key', 'parcel_id', 'parcel_id_norm', 'state', 'inclusion_reason', 'lat', 'lng', 'acres', 'improved', 'score', 'source_hash', 'first_seen_at', 'pulled_at'];
  const ins = inner.sqlite.prepare(`INSERT INTO parcels (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
  inner.sqlite.exec('BEGIN');
  for (let i = 0; i < n; i++) ins.run('kootenai', `K${i}`, `K${i}`, 'ID', 'rural_acreage', 47 + i / 1e5, -116.5, 5, 0, i === n - 1 ? 10 : 5, 'h', 'd', 'd');
  inner.sqlite.exec('COMMIT');
  const body = await (await get('/api/explore/pins', envWith(recordingDb(inner)))).json();
  assert.equal(body.total, n);
  assert.equal(body.rows.length, MAX_PINS);
  assert.equal(body.capped, true);
  assert.equal(body.rows[0][0], `K${n - 1}`, 'the best score is kept when capped');
});

test('pins: hostile input is refused before any query; an unknown county after the whitelist only', async () => {
  for (const qs of ["min_acres='; DROP TABLE parcels; --", 'min_score=11', "flood=none' OR 1=1", 'improved=yes', 'land_type=unknown',
    "county=kootenai'--", 'bbox=1,2,3', 'min_acres=1&min_acres=2', 'sort=score;DROP TABLE parcels', 'offset=999999999']) {
    const db = recordingDb(seed());
    const r = await get(`/api/explore/pins?${qs}`, envWith(db));
    assert.equal(r.status, 400, qs);
    assert.ok((await r.json()).error, qs);
    assert.equal(db.calls.length, 0, `${qs} reached the database`);
  }
  const db = recordingDb(seed());
  assert.equal((await get('/api/explore/pins?county=spokane', envWith(db))).status, 400);
  assert.ok(db.calls.every(c => !/FROM parcels WHERE \(county_key = \?1\)/.test(c.sql)));
});

// ---- Parcel summary (the map's quick card)

test('parcel: one vacant parcel in the /search row shape; built, removed or missing parcels are a 404', async () => {
  const inner = seed();
  addParcel(inner, { parcel_id: 'S-1', score: 7.4, score_rating: 'Good', zoning_code: 'AG', situs_city: 'Rathdrum', power_line_distance_ft: 80, road_public: 1, well_depth_ft: 210 });
  addParcel(inner, { parcel_id: 'BUILT', improved: 1 });
  addParcel(inner, { parcel_id: 'NULLB', improved: null });
  addParcel(inner, { parcel_id: 'GONE', index_status: 'removed' });
  const db = recordingDb(inner);
  const r = await get('/api/explore/parcel?county=kootenai&id=S-1', envWith(db));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  const body = await r.json();
  const search = await (await get('/api/explore/search', envWith(recordingDb(inner)))).json();
  assert.deepEqual(body.result, search.results.find(x => x.parcel_id === 'S-1'), 'same shape and values as a search result');
  assert.equal(body.result.land_type, 'improved');
  assert.deepEqual([body.county, body.countyName, body.state], ['kootenai', 'Kootenai', 'ID']);
  assert.equal(db.calls.length, 1, 'one query');
  assert.deepEqual(db.calls[0].params, ['kootenai', 'S-1']);
  assert.ok(!db.calls[0].sql.includes('S-1'));
  assert.ok(!Object.keys(body.result).some(k => /owner|mail|address|list_price/i.test(k)));
  for (const qs of ['id=BUILT', 'id=NULLB', 'id=GONE', 'id=NOPE', 'county=gallatin&id=S-1']) {
    const x = await get(`/api/explore/parcel?${qs}`, envWith(recordingDb(inner)));
    assert.equal(x.status, 404, qs);
  }
  for (const qs of ['', 'id=', "id=S1'); DROP TABLE parcels; --", 'id=S1&county=Bad-County', 'id=S1&id=S2', `id=${'A'.repeat(60)}`]) {
    const db3 = recordingDb(inner);
    assert.equal((await get(`/api/explore/parcel?${qs}`, envWith(db3))).status, 400, qs);
    assert.equal(db3.calls.length, 0);
  }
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
  assert.deepEqual([...ex.unknownMessages({ improved: 84, land_type: 1 })],
    ['84 parcels with unknown building status were left out.', '1 more parcel has an unknown land type (no power line or road data) and was left out.']);
  assert.match(ex.landTypeChip('improved'), /Improved land/);
  assert.match(ex.landTypeChip('improved'), /title="Improved land: a mapped distribution power line within 300 ft and road access \(a road within 100 ft of the parcel line, or public road frontage\); no buildings\. Unknown when either is not mapped\."/);
  assert.match(ex.landTypeChip('raw'), /Raw land/);
  assert.match(ex.landTypeChip(null), /Land type unknown/);
  assert.equal(ex.statusText(1234, 'Kootenai'), '1,234 vacant parcels match in Kootenai County.');
  assert.equal(ex.statusText(1, 'Kootenai'), '1 vacant parcel matches in Kootenai County.');
});

test('the page lists vacant land: no building filter, a land type filter with its definition', () => {
  const html = read('explore.html');
  assert.doesNotMatch(html, /name="improved"/);
  assert.doesNotMatch(html, /rural_improved/);
  assert.match(html, /<select name="land_type"[^>]*><option value="">Raw and improved<\/option><option value="raw">[^<]+<\/option><option value="improved">/);
  assert.match(html, /Improved land: a mapped distribution power line within 300 ft and road access \(a road within 100 ft of the parcel line, or public road frontage\); no buildings\./);
  assert.match(html, />Vacant land</);
  assert.match(read('explore.js'), /Vacant land in \$\{state\.countyName\} County/);
});

test('explore.js: summary facts say unknown honestly, paging text, compact pins decoded', () => {
  const sandbox = { URLSearchParams };
  vm.runInNewContext(read('explore.js'), sandbox);
  const ex = sandbox.AcresXExplore;
  const blank = Object.fromEntries(['buildable_acres', 'zoning_code', 'zoning_name', 'flood_share_pct', 'wetlands_category', 'slope_median_pct', 'slope_max_pct',
    'septic_grade', 'well_depth_ft', 'power_line_distance_ft', 'power_provider', 'public_water', 'situs_city'].map(k => [k, null]));
  const facts = ex.summaryFacts(blank);
  assert.deepEqual([...facts.map(f => f[0])], ['Buildable', 'Zoning', 'Flood', 'Wetlands', 'Slope', 'Septic', 'Well depth', 'Power', 'Public water', 'Nearest city']);
  assert.ok(facts.every(f => f[1] === null), 'every NULL is unknown, never a guess');
  assert.equal(ex.summaryFacts({ ...blank, wetlands_category: 'unmeasured', public_water: 'unavailable' }).filter(f => f[1] !== null).length, 0);
  const full = Object.fromEntries(ex.summaryFacts({ ...blank, buildable_acres: 4.256, zoning_code: 'AG', zoning_name: 'Agricultural', flood_share_pct: 0, wetlands_category: 'nearby',
    slope_median_pct: 4, slope_max_pct: 18, septic_grade: 'moderate', well_depth_ft: 240, power_line_distance_ft: 120, power_provider: 'Avista Utilities', public_water: 'none', situs_city: 'Rathdrum' }));
  assert.deepEqual({ ...full }, {
    Buildable: '4.26 ac', Zoning: 'AG · Agricultural', Flood: 'Not in a flood zone', Wetlands: 'Nearby, not on the parcel', Slope: '4% typical, 18% steepest',
    Septic: 'Moderate', 'Well depth': 'about 240 ft', Power: '120 ft to a distribution line · Avista Utilities', 'Public water': 'Not available', 'Nearest city': 'Rathdrum'
  });
  assert.equal(ex.summaryFacts({ ...blank, flood_share_pct: 12.4 })[2][1], '12% in a flood zone');
  assert.equal(ex.summaryFacts({ ...blank, power_provider: 'Avista Utilities' })[7][1], 'line distance unknown · Avista Utilities');
  assert.equal(ex.summaryFacts({ ...blank, power_line_source: 'no_line_data', power_provider: 'City of Cheney' })[7][1], 'line distance unknown (no line map) · City of Cheney');
  assert.equal(ex.summaryFacts({ ...blank, power_line_source: 'transmission_only' })[7][1], 'line distance unknown (only a transmission line mapped)');
  assert.equal(ex.powerText({ power_line_distance_ft: null, power_line_source: 'no_line_data' }).text, 'Power: unknown (no line map)');
  assert.equal(ex.powerText({ power_line_distance_ft: null, power_line_source: 'transmission_only' }).text, 'Power: unknown (only a transmission line mapped)');
  assert.equal(ex.powerText({ power_line_distance_ft: 1234, power_line_source: 'utility_map' }).text, 'Power 1,234 ft');
  assert.equal(ex.powerText({ power_line_distance_ft: 90, power_line_source: 'osm_mapped' }).text, 'Power 90 ft (OSM)');
  assert.equal(ex.powerText({ power_line_distance_ft: null, power_line_source: null }).text, null);
  assert.equal(ex.pageText(0, 40, 19783), 'Showing 1–40 of 19,783');
  assert.equal(ex.pageText(19760, 23, 19783), 'Showing 19,761–19,783 of 19,783');
  assert.equal(ex.pageText(0, 0, 0), '');
  assert.equal(ex.statusText(52, 'Spokane', true), '52 vacant parcels match in this map area.');
  const pins = ex.decodePins({ fields: ['id', 'lat', 'lng', 'score', 'land_type'], rows: [['A', 47.1, -116.2, 9, 'raw'], ['B', 47.2, -116.3, null, 'unknown'], ['C', null, -116, 5, 'raw'], ['D', 47, -116, 6, 'improved']] });
  assert.equal(pins.n, 3, 'rows without coordinates are skipped');
  assert.deepEqual([...pins.ids], ['A', 'B', 'D']);
  assert.deepEqual([...pins.bucket], [4, 0, 2], 'score buckets: 8.5+, not scored, 5.5-6.9');
});

test('the page: filters left, map, results panel with sort and paging, map-view search, phone toggles', () => {
  const html = read('explore.html');
  const order = ['id="filtersBox"', 'id="map"', 'id="inView"', 'class="ex-results"', 'id="sort"', 'id="list"', 'id="next"'].map(s => html.indexOf(s));
  assert.ok(order.every(i => i > 0), 'all parts present');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'filters, then map, then results');
  assert.match(html, /Search as I move the map/);
  assert.match(html, /id="viewToggle"/);
  assert.match(html, /id="filtersOpen"/);
  for (const v of ['score', 'acres', 'buildable']) assert.match(html, new RegExp(`<option value="${v}">`));
  const js = read('explore.js');
  assert.match(js, /\/api\/explore\/pins\?/);
  assert.match(js, /\/api\/explore\/parcel\?/);
  assert.match(js, /More details/);
  assert.match(js, /target="_blank" rel="noopener"/);
  assert.doesNotMatch(js, /scrollIntoView/, 'a pin click never scrolls the page to the list');
  assert.doesNotMatch(js, /L\.circleMarker|L\.marker\(/, 'pins are drawn on one canvas, not one layer per parcel');
});

test('explore.js: map pins are one colour, with score pills past the zoom threshold and no overlaps', () => {
  const sandbox = { URLSearchParams };
  vm.runInNewContext(read('explore.js'), sandbox);
  const ex = sandbox.AcresXExplore;
  assert.match(ex.PIN_COLOR, /^#[0-9a-f]{6}$/i);
  const js = read('explore.js');
  assert.doesNotMatch(js, /fillStyle = SCORE_COLORS/, 'pins no longer take a score colour');
  assert.doesNotMatch(read('explore.html'), /ex-legend/, 'no score-colour legend');
  // Threshold: dots when zoomed out, pills from zoom 13, or from zoom 11 with few pins in view.
  assert.equal(ex.labelMode(10, 50), false);
  assert.equal(ex.labelMode(11, 400), true);
  assert.equal(ex.labelMode(11, 401), false);
  assert.equal(ex.labelMode(12, 2000), false);
  assert.equal(ex.labelMode(13, 5000), true);
  assert.equal(ex.labelMode(16, 0), true);
  assert.equal(ex.scoreLabel(8.44), '8.4');
  assert.equal(ex.scoreLabel(8), '8.0');
  assert.equal(ex.scoreLabel(10), '10.0');
  assert.equal(ex.scoreLabel(null), null);
  assert.equal(ex.scoreLabel(undefined), null);
  assert.equal(ex.scoreLabel('x'), null);
  // Collision skip: boxes in priority order; an overlapping later box is skipped, a clear one kept.
  const box = (x, y) => ({ x, y, w: 36, h: 20 });
  assert.deepEqual([...ex.placeLabels([box(100, 100), box(110, 105), box(200, 100), box(100, 125)])], [0, 2, 3]);
  assert.deepEqual([...ex.placeLabels([box(100, 100), box(100, 121)])], [0], 'a 2 px gap is kept between pills');
  // Across grid cells (boxes straddling a cell edge still collide).
  assert.deepEqual([...ex.placeLabels([box(62, 62), box(70, 70)])], [0]);
  // Cap.
  const many = Array.from({ length: 1000 }, (_, i) => box((i % 40) * 50, Math.floor(i / 40) * 30));
  assert.equal(ex.placeLabels(many).length, 400);
  assert.equal(ex.placeLabels(many, { max: 10 }).length, 10);
  // Every placed pair is apart.
  const rnd = (() => { let s = 3; return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648); })();
  const scattered = Array.from({ length: 2000 }, () => box(rnd() * 1400, rnd() * 900));
  const placed = ex.placeLabels(scattered).map(k => scattered[k]);
  for (let a = 0; a < placed.length; a++) for (let b = a + 1; b < placed.length; b++) {
    const p = placed[a], q = placed[b];
    assert.ok(Math.abs(p.x - q.x) >= p.w || Math.abs(p.y - q.y) >= p.h, 'no two pills overlap');
  }
});

test('explore.js: the summary card has an aerial photo of the parcel, made on open and removed on close', () => {
  const js = read('explore.js');
  assert.match(js, /class="ex-sum-aerial"/, 'the card has an aerial slot');
  assert.match(js, /server\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery\/MapServer\/tile/);
  assert.match(js, /attribution: 'Imagery © Esri'/, 'Esri attribution stays visible');
  assert.match(js, /\/api\/explore\/shapes\?\$\{new URLSearchParams\(\{ county, ids: id \}\)\}/, 'outline from the existing shapes route');
  assert.match(js, /function closeSummary\(\) \{[^}]*destroyAerial\(\)/, 'closing the card removes the mini-map');
  assert.match(js, /dragging: false/, 'the mini-map is not interactive');
  assert.match(read('explore.css'), /\.ex-sheet \.ex-sum-aerial\{height:150px/, 'phones keep the photo short');
});

// ---- Explore polish: one badge style, steady pills while zooming, phone quick score, selected outline.

// WCAG contrast ratio of two #rrggbb colours.
function contrast(a, b) {
  const lum = hex => {
    const [r, g, bl] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Runs public/explore.js against a small fake DOM and fake Leaflet (no browser, no network).
// Returns handles to the elements, the map, the GeoJSON layers, the PinLayer class and fetch calls.
function loadExplorePage({ pins = [], results = [], shapes = {}, holdShapes = false, mobile = false, sheetTop = 0, mapRect = { top: 0, width: 800, height: 600 }, toPoint = () => ({ x: 0, y: 0 }) } = {}) {
  const els = new Map();
  const frames = [];
  const fetches = [];
  const held = [];
  function el(id, extra = {}) {
    const node = {
      id, textContent: '', innerHTML: '', value: '', checked: false, disabled: false, hidden: false, title: '',
      dataset: {}, style: {}, attrs: {}, listeners: {}, children: [], scrollTop: 0, offsetTop: 0, offsetHeight: 0, clientHeight: 0,
      classList: { set: new Set(), toggle(c, on) { (on ?? !this.set.has(c)) ? this.set.add(c) : this.set.delete(c); }, add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, contains(c) { return this.set.has(c); } },
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
      addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
      fire(t, e = {}) { for (const f of this.listeners[t] || []) f({ target: this, preventDefault() {}, ...e }); },
      querySelectorAll() { return this.children; }, querySelector() { return null; }, matches() { return false; },
      closest() { return null; }, remove() {}, getBoundingClientRect() { return { top: 0 }; },
      ...extra
    };
    if (id) els.set(id, node);
    return node;
  }
  const county = el('county', { name: 'county', value: 'kootenai' });
  const minScore = el(null, { name: 'min_score', matches: sel => /number/.test(sel) });
  const form = el('filters', {
    fields: [county, minScore],
    elements: { namedItem: n => [county, minScore].find(f => f.name === n) || null },
    reset() { minScore.value = ''; }
  });
  el('quickScore', { children: ['', '6', '7', '8'].map(s => el(null, { dataset: { score: s }, attrs: { 'aria-pressed': String(s === '') } })) });
  const doc = {
    title: '', listeners: {},
    getElementById: id => els.get(id) || el(id),
    querySelectorAll: () => [], querySelector: () => null,
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  };
  const geo = [];
  const popups = [];
  const mapHandlers = {};
  const map = {
    options: { zoomAnimation: true }, zoom: 13,
    on(t, f) { (mapHandlers[t] ||= []).push(f); return this; }, once(t, f) { return this.on(t, f); },
    fire(t, e = {}) { for (const f of mapHandlers[t] || []) f(e); },
    setView() { return this; }, getZoom() { return this.zoom; },
    getBounds() { const b = { pad: () => b, contains: () => true, getSouth: () => 47, getWest: () => -117, getNorth: () => 48, getEast: () => -116 }; return b; },
    createPane: () => ({ style: {} }), getPane: () => ({ appendChild() {} }), hasLayer: () => false, closePopup() {},
    getSize: () => ({ x: 800, y: 600 }), latLngToContainerPoint: ll => toPoint(ll),
    getContainer: () => ({ style: {}, getBoundingClientRect: () => mapRect }), invalidateSize() {},
    moves: [], fitBounds(b, o) { this.moves.push(['fit', b, o]); }, panBy(d, o) { this.moves.push(['pan', d, o]); }
  };
  const layer = extra => ({ addTo() { return this; }, ...extra });
  const L = {
    map: () => map,
    tileLayer: () => layer(),
    control: { layers: () => layer() },
    geoJSON: (data, opts) => {
      const g = layer({
        opts, data: [], addData(d) { this.data.push(d); return this; }, clearLayers() { this.data = []; return this; }, getLayers() { return this.data; },
        // Bounds of the drawn polygons' rings, as Leaflet would give them.
        getBounds() {
          const pts = this.data.flatMap(f => f.geometry.coordinates.flat());
          const b = { s: Math.min(...pts.map(p => p[1])), n: Math.max(...pts.map(p => p[1])), w: Math.min(...pts.map(p => p[0])), e: Math.max(...pts.map(p => p[0])) };
          return { ...b, getNorthWest: () => ({ lat: b.n, lng: b.w }), getSouthEast: () => ({ lat: b.s, lng: b.e }), extend(ll) { b.s = Math.min(b.s, ll.lat); b.n = Math.max(b.n, ll.lat); b.w = Math.min(b.w, ll.lng); b.e = Math.max(b.e, ll.lng); return { ...b }; } };
        }
      });
      geo.push(g); return g;
    },
    latLng: (lat, lng) => ({ lat, lng, equals: o => o && o.lat === lat && o.lng === lng }),
    popup: () => { const p = layer({ handlers: {}, on(t, f) { (p.handlers[t] ||= []).push(f); return p; }, fire(t) { for (const f of p.handlers[t] || []) f(); }, setLatLng() { return p; }, setContent() { return p; }, openOn() { return p; }, getLatLng() { return null; }, getElement: () => el(null) }); popups.push(p); return p; },
    DomUtil: { create: () => el(null), addClass() {}, remove() {}, setPosition() {}, setTransform() {} },
    Browser: { any3d: true },
    Layer: { extend(proto) { function C() { this.initialize(); } C.prototype = { addTo() { return this; }, ...proto }; L.PinLayer = C; return C; } }
  };
  const json = body => ({ ok: true, status: 200, json: async () => body });
  async function fakeFetch(url) {
    const u = new URL(url, 'https://acresx.test');
    fetches.push(u);
    const q = u.searchParams;
    if (u.pathname.endsWith('/meta')) return json({ counties: [{ key: 'kootenai', name: 'Kootenai', state: 'ID', parcels: 3 }], defaultCounty: 'kootenai' });
    if (u.pathname.endsWith('/pins')) return json({ fields: ['id', 'lat', 'lng', 'score', 'land_type'], rows: pins, total: pins.length });
    if (u.pathname.endsWith('/search')) return json({ county: 'kootenai', countyName: 'Kootenai', state: 'ID', total: results.length, results, unknownCounts: {} });
    if (u.pathname.endsWith('/shapes')) {
      const body = { type: 'FeatureCollection', features: q.get('ids').split(',').filter(id => shapes[id]).map(id => ({ type: 'Feature', properties: { parcel_id: id }, geometry: shapes[id] })) };
      if (holdShapes) return new Promise(resolve => held.push(() => resolve(json(body))));
      return json(body);
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }
  class FormData { constructor(f) { this.f = f; } entries() { return this.f.fields.map(x => [x.name, x.value]); } }
  const sheetClose = el(null);
  els.set('sheet', el('sheet', { getBoundingClientRect: () => ({ top: sheetTop }), querySelector: sel => (sel === '.ex-sheet-close' ? sheetClose : null) }));
  const sandbox = {
    document: doc, L, fetch: fakeFetch, URLSearchParams, URL, FormData, setTimeout, clearTimeout, console,
    performance: { now: () => 0 }, devicePixelRatio: 1,
    matchMedia: () => ({ matches: mobile, addEventListener() {} }),
    requestAnimationFrame: f => { frames.push(f); return frames.length; }, cancelAnimationFrame() {}
  };
  vm.runInNewContext(read('explore.js'), sandbox);
  const flush = async () => { for (let k = 0; k < 10; k++) await new Promise(r => setImmediate(r)); };
  const runFrames = () => { while (frames.length) frames.shift()(); };
  // Desktop: closing the card is Leaflet removing the popup (close button, Escape, map click).
  const closeCard = () => popups.forEach(p => p.fire('remove'));
  return { closeCard, els, doc, form, minScore, chips: els.get('quickScore').children, map, geo, L, fetches, held, flush, runFrames, ex: sandbox.AcresXExplore, sandbox };
}

test('score badges: one blue pill style with one decimal, no score colours, rating kept as words', () => {
  const sandbox = { URLSearchParams };
  vm.runInNewContext(read('explore.js'), sandbox);
  const ex = sandbox.AcresXExplore;
  for (const score of [2.1, 5.6, 7.2, 9.4]) {
    const html = ex.badgeHtml({ score, score_rating: 'Strong' });
    assert.doesNotMatch(html, /style=/, 'no inline colour per score');
    assert.match(html, /^<span class="ex-badge" /);
  }
  assert.match(ex.badgeHtml({ score: 8 }), />8\.0</, 'one decimal');
  assert.match(ex.badgeHtml({ score: 6.25 }), />6\.3</);
  assert.match(ex.badgeHtml({ score: 7.4, score_provisional: true }), /7\.4<small>prov\.<\/small>/);
  assert.match(ex.badgeHtml({ score: null }), /class="ex-badge ex-badge-none"[^>]*>–</);
  assert.match(ex.badgeHtml({ score: 9.1, score_rating: '<b>"x"' }), /title="AcresX score 9\.1 of 10 \(&lt;b&gt;&quot;x&quot;\)"/, 'rating escaped in the title');
  assert.equal(ex.ratingHtml({ score: 8.6, score_rating: 'Strong' }), '<span class="ex-rating">Strong</span>');
  assert.equal(ex.ratingHtml({ score: 8.6, score_rating: '<img onerror=x>' }), '<span class="ex-rating">&lt;img onerror=x&gt;</span>');
  assert.equal(ex.ratingHtml({ score: null, score_rating: 'Strong' }), '');
  const js = read('explore.js');
  assert.doesNotMatch(js, /SCORE_COLORS|scoreColor/, 'score colours are gone');
  assert.match(js, /\$\{badge\(r\)\}\$\{ratingHtml\(r\)\}/, 'result cards show the rating word next to the badge');
  // CSS: the map's blue, white text, accessible contrast (AA: 4.5:1).
  const css = read('explore.css');
  assert.match(css, /--pin:#1f5fd1;--pin-active:#0b2a66;/);
  assert.match(css, /\.ex-badge\{[^}]*background:var\(--pin\);color:#fff;/);
  assert.ok(contrast('#ffffff', ex.PIN_COLOR) >= 4.5, `white on ${ex.PIN_COLOR}`);
  assert.ok(contrast('#ffffff', '#0b2a66') >= 4.5);
  assert.ok(contrast('#66736b', '#ffffff') >= 4.5, 'unscored badge text');
});

test('phone quick score chips: in the map bar, mapped from the min score value', () => {
  const html = read('explore.html');
  const bar = html.slice(html.indexOf('class="ex-mobilebar"'), html.indexOf('id="layout"'));
  assert.match(bar, /id="quickScore" role="group" aria-label="Minimum score"/);
  assert.deepEqual([...bar.matchAll(/data-score="([^"]*)"/g)].map(m => m[1]), ['', '6', '7', '8']);
  assert.match(bar, /data-score="" aria-pressed="true"/);
  assert.match(read('explore.css'), /\.ex-quickscore button\[aria-pressed="true"\]\{background:var\(--pin\)/);
  const ex = loadExplorePage().ex;
  assert.equal(ex.quickScoreKey(''), '');
  assert.equal(ex.quickScoreKey(' 7 '), '7');
  assert.equal(ex.quickScoreKey('8.0'), '8');
  assert.equal(ex.quickScoreKey('6.5'), null, 'a value set in the panel that is not a chip');
  assert.equal(ex.quickScoreKey('abc'), null);
  assert.equal(ex.shortCount(19783), '19,783 parcels');
  assert.equal(ex.shortCount(1), '1 parcel');
  assert.equal(ex.shortCount(0), 'No matches');
});

test('phone quick score chips and the Filters panel min score stay in sync both ways', async () => {
  const page = loadExplorePage();
  await page.flush();
  const pressed = () => page.chips.map(c => c.getAttribute('aria-pressed'));
  assert.deepEqual(pressed(), ['true', 'false', 'false', 'false']);
  // Chip -> panel input and a new search with min_score.
  const before = page.fetches.length;
  page.chips[2].fire('click');
  await page.flush();
  assert.equal(page.minScore.value, '7');
  assert.deepEqual(pressed(), ['false', 'false', 'true', 'false']);
  const after = page.fetches.slice(before);
  assert.ok(after.some(u => u.pathname.endsWith('/pins') && u.searchParams.get('min_score') === '7'), 'pins refetched with min_score=7');
  assert.ok(after.some(u => u.pathname.endsWith('/search') && u.searchParams.get('min_score') === '7'), 'list refetched with min_score=7');
  // Panel input -> chips (right away, before the debounce).
  page.minScore.value = '8';
  page.form.fire('input', { target: page.minScore });
  assert.deepEqual(pressed(), ['false', 'false', 'false', 'true']);
  page.minScore.value = '6.5';
  page.form.fire('input', { target: page.minScore });
  assert.deepEqual(pressed(), ['false', 'false', 'false', 'false'], 'no chip for 6.5');
  // Reset filters -> Any.
  page.els.get('reset').fire('click');
  await page.flush();
  assert.equal(page.minScore.value, '');
  assert.deepEqual(pressed(), ['true', 'false', 'false', 'false']);
  // Any chip clears the filter.
  page.chips[3].fire('click'); await page.flush();
  page.chips[0].fire('click'); await page.flush();
  assert.equal(page.minScore.value, '');
  assert.ok(!page.fetches.at(-1).searchParams.has('min_score'));
});

test('score pills are hidden from zoomstart and drawn again from zoomend; pans keep them', () => {
  const page = loadExplorePage();
  const PinLayer = page.L.PinLayer;
  const layer = new PinLayer();
  let texts = 0;
  const noop = () => {};
  layer._ctx = new Proxy({}, { get: (t, k) => (k === 'fillText' ? () => { texts++; } : k === 'measureText' ? () => ({ width: 20 }) : k in t ? t[k] : noop), set: (t, k, v) => { t[k] = v; return true; } });
  layer._canvas = { width: 800, height: 600, style: {} };
  const zoom = 14, scale = 256 * 2 ** zoom;
  const mx = (-116.8 + 180) / 360, s = Math.sin(47.7 * Math.PI / 180), my = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  layer._map = {
    options: { zoomAnimation: true }, getZoom: () => zoom, getSize: () => ({ x: 800, y: 600 }),
    getPixelOrigin: () => ({ x: mx * scale - 400, y: my * scale - 300 }), _getMapPanePos: () => ({ x: 0, y: 0 }),
    containerPointToLayerPoint: () => ({ x: 0, y: 0 })
  };
  const rows = Array.from({ length: 12 }, (_, i) => [`P${i}`, 47.7 + (i - 6) * 0.002, -116.8 + (i % 4) * 0.003, 5 + i / 3, 'raw']);
  layer.setData(page.ex.decodePins({ fields: ['id', 'lat', 'lng', 'score', 'land_type'], rows }));
  assert.ok(texts > 0 && layer._labels.length > 0, 'pills drawn at zoom 14');
  const events = layer.getEvents();
  assert.equal(typeof events.zoomstart, 'function');
  assert.equal(typeof events.zoomend, 'function');
  assert.equal(typeof events.zoomanim, 'function', 'the canvas still follows the zoom animation (dots)');
  texts = 0;
  events.zoomstart.call(layer);
  assert.equal(texts, 0, 'no pill text drawn once a zoom starts');
  assert.equal(layer._labels.length, 0, 'no pills to hit-test while zooming');
  page.runFrames(); layer._reset();
  assert.equal(texts, 0, 'still no pills on a redraw mid-zoom');
  events.zoomend.call(layer);
  page.runFrames();
  assert.ok(texts > 0 && layer._labels.length > 0, 'pills back after zoomend');
  // A pan (moveend without a zoom) redraws with the pills: no flicker.
  texts = 0;
  events.moveend.call(layer);
  assert.ok(texts > 0);
});

test('selected parcel outline: drawn on the main map at any zoom once loaded, removed when deselected', async () => {
  const square = (x, y) => ({ type: 'Polygon', coordinates: [[[x, y], [x + 0.01, y], [x + 0.01, y + 0.01], [x, y + 0.01], [x, y]]] });
  const results = [
    { parcel_id: 'A', lat: 47.7, lng: -116.8, score: 8.2, acres: 10, state: 'ID', county: 'Kootenai' },
    { parcel_id: 'B', lat: 47.71, lng: -116.81, score: 6.1, acres: 5, state: 'ID', county: 'Kootenai' }
  ];
  const page = loadExplorePage({ results, pins: results.map(r => [r.parcel_id, r.lat, r.lng, r.score, 'raw']), shapes: { A: square(-116.8, 47.7), B: square(-116.81, 47.71) } });
  await page.flush();
  const selected = page.geo.find(g => g.opts?.style?.color === '#0b2a66');
  assert.ok(selected, 'a layer for the selected outline, in the selected-pin navy');
  page.map.zoom = 12; // below OUTLINE_ZOOM (15), where it used to be missing
  const card = i => ({ target: { closest: sel => (sel === '.ex-card' ? { dataset: { i: String(i) } } : null) } });
  const shapeCalls = () => page.fetches.filter(u => u.pathname.endsWith('/shapes')).map(u => u.searchParams.get('ids'));
  page.els.get('list').fire('click', card(0));
  await page.flush();
  assert.equal(selected.data.length, 1);
  assert.deepEqual(selected.data[0].geometry, square(-116.8, 47.7));
  assert.deepEqual(shapeCalls(), ['A'], 'only the selected parcel shape is fetched');
  // Another parcel: A's outline goes, B's comes.
  page.els.get('list').fire('click', card(1));
  await page.flush();
  assert.equal(selected.data.length, 1);
  assert.deepEqual(selected.data[0].geometry, square(-116.81, 47.71));
  // Back to A: from the cache, no new request.
  page.els.get('list').fire('click', card(0));
  await page.flush();
  assert.deepEqual(selected.data[0].geometry, square(-116.8, 47.7));
  assert.deepEqual(shapeCalls(), ['A', 'B']);
  // Close the card: removed.
  page.closeCard();
  assert.equal(selected.data.length, 0);
});

test('selected parcel outline: a shape that arrives after the card closed is not drawn', async () => {
  const results = [{ parcel_id: 'A', lat: 47.7, lng: -116.8, score: 8.2, acres: 10 }];
  const page = loadExplorePage({ results, pins: [['A', 47.7, -116.8, 8.2, 'raw']], shapes: { A: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } }, holdShapes: true });
  await page.flush();
  const selected = page.geo.find(g => g.opts?.style?.color === '#0b2a66');
  page.els.get('list').fire('click', { target: { closest: sel => (sel === '.ex-card' ? { dataset: { i: '0' } } : null) } });
  await page.flush();
  page.closeCard();
  page.held.forEach(release => release());
  await page.flush();
  assert.equal(selected.data.length, 0);
});

test('phones: stripMove keeps the selected pin and outline in the map strip above the sheet', () => {
  const { stripMove } = loadExplorePage().ex;
  const W = 390, strip = 300;
  assert.equal(stripMove({ pt: { x: 200, y: 150 }, width: W, strip }), null, 'already inside: no move');
  assert.equal(JSON.stringify(stripMove({ pt: { x: 200, y: 500 }, width: W, strip })), JSON.stringify({ pan: [5, 350] }), 'pin under the sheet -> centred in the strip');
  assert.equal(JSON.stringify(stripMove({ pt: { x: 10, y: 10 }, width: W, strip })), JSON.stringify({ pan: [-185, -140] }));
  // Outline box: centred as a whole when it fits, the pin counted in.
  assert.equal(JSON.stringify(stripMove({ pt: { x: 200, y: 520 }, box: { x0: 150, y0: 480, x1: 250, y1: 560 }, width: W, strip })), JSON.stringify({ pan: [5, 370] }));
  assert.equal(stripMove({ pt: { x: 200, y: 150 }, box: { x0: 150, y0: 100, x1: 250, y1: 200 }, width: W, strip }), null);
  assert.equal(JSON.stringify(stripMove({ pt: { x: 200, y: 150 }, box: { x0: 150, y0: 100, x1: 250, y1: 210 }, width: W, strip: 200 })), JSON.stringify({ pan: [5, 55] }), 'box sticks out of the bottom margin');
  // Too big for the strip -> fit (zoom out).
  assert.equal(JSON.stringify(stripMove({ pt: { x: 200, y: 150 }, box: { x0: 0, y0: 0, x1: 380, y1: 290 }, width: W, strip })), JSON.stringify({ fit: true }));
  assert.equal(stripMove({ pt: { x: 200, y: 500 }, width: W, strip: 40 }), null, 'no room to move into');
});

test('phones: opening the sheet pans the pin, then its outline, into the strip; desktop never pans', async () => {
  const square = { type: 'Polygon', coordinates: [[[-116.81, 47.69], [-116.79, 47.69], [-116.79, 47.71], [-116.81, 47.71], [-116.81, 47.69]]] };
  const results = [{ parcel_id: 'A', lat: 47.7, lng: -116.8, score: 8.2, acres: 10 }];
  // 1 degree = 10,000 px around the parcel; the parcel sits low on a 390 x 700 map, the sheet starts at 400.
  const toPoint = ll => ({ x: 195 + (ll.lng + 116.8) * 10000, y: 600 - (ll.lat - 47.7) * 10000 });
  const opts = { results, pins: [['A', 47.7, -116.8, 8.2, 'raw']], shapes: { A: square }, sheetTop: 400, mapRect: { top: 0, width: 390, height: 700 }, toPoint, holdShapes: true };
  const page = loadExplorePage({ ...opts, mobile: true });
  await page.flush();
  page.map.zoom = 14; page.map.moves.length = 0; // drop the fit-to-pins on load
  page.els.get('list').fire('click', { target: { closest: sel => (sel === '.ex-card' ? { dataset: { i: '0' } } : null) } });
  await page.flush();
  assert.deepEqual(page.map.moves.map(m => [m[0], [...m[1]]]), [['pan', [0, 400]]], 'pin (y 600) moved to the middle of the 400 px strip');
  page.map.moves.length = 0;
  page.held.forEach(release => release());
  await page.flush();
  // Outline box 200 x 200 px around the pin, still low on the (unmoved fake) map: centred as a whole.
  assert.deepEqual(page.map.moves.map(m => [m[0], [...m[1]]]), [['pan', [0, 400]]]);
  // An outline bigger than the strip: fitted with the sheet as bottom padding, never zooming in.
  const big = { type: 'Polygon', coordinates: [[[-116.82, 47.66], [-116.78, 47.66], [-116.78, 47.74], [-116.82, 47.74], [-116.82, 47.66]]] };
  const page2 = loadExplorePage({ ...opts, shapes: { A: big }, holdShapes: false, mobile: true });
  await page2.flush();
  page2.map.zoom = 14; page2.map.moves.length = 0; // drop the fit-to-pins on load
  page2.els.get('list').fire('click', { target: { closest: sel => (sel === '.ex-card' ? { dataset: { i: '0' } } : null) } });
  await page2.flush();
  const fit = page2.map.moves.find(m => m[0] === 'fit');
  assert.ok(fit, 'fitted');
  assert.deepEqual([...fit[2].paddingBottomRight], [24, 700 - 400 + 24]);
  assert.equal(fit[2].maxZoom, 14, 'zooms out only');
  // A zoom still animating (a list card's setView) would undo a pan: wait for zoomend.
  const page3 = loadExplorePage({ ...opts, holdShapes: false, shapes: {}, mobile: true });
  await page3.flush();
  page3.map.zoom = 14; page3.map.moves.length = 0;
  page3.map.fire('zoomstart');
  page3.els.get('list').fire('click', { target: { closest: sel => (sel === '.ex-card' ? { dataset: { i: '0' } } : null) } });
  await page3.flush();
  assert.deepEqual(page3.map.moves, [], 'no pan mid-zoom');
  page3.map.fire('zoomend');
  assert.deepEqual(page3.map.moves.map(m => [m[0], [...m[1]]]), [['pan', [0, 400]]], 'pan once the zoom ends');
  // Desktop: the popup pans itself; the map is never moved by this.
  const desk = loadExplorePage({ ...opts, holdShapes: false });
  await desk.flush();
  desk.map.zoom = 14; desk.map.moves.length = 0; // drop the fit-to-pins on load
  desk.els.get('list').fire('click', { target: { closest: sel => (sel === '.ex-card' ? { dataset: { i: '0' } } : null) } });
  await desk.flush();
  assert.deepEqual(desk.map.moves, []);
});
