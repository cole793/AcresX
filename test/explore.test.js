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
  for (const key of ['land_type', 'parcel_id', 'lat', 'lng', 'acres', 'buildable_acres', 'score', 'score_rating', 'zoning_code', 'flood_share_pct', 'wetlands_category', 'slope_median_pct', 'septic_grade', 'well_depth_ft', 'public_water', 'power_provider', 'power_line_distance_ft', 'inclusion_reason', 'layers_missing']) {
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
  ['UNK_NO_ROAD', 50, null, null, 'unknown']          // power near, this row has no road data
];

test('land_type: raw, improved or unknown from power line and road access', async () => {
  const inner = seed();
  for (const [id, power, road, pub] of LAND_CASES) addParcel(inner, { parcel_id: id, power_line_distance_ft: power, road_distance_ft: road, road_public: pub });
  const body = await (await get('/api/explore/search?limit=500', envWith(recordingDb(inner)))).json();
  const got = Object.fromEntries(body.results.map(r => [r.parcel_id, r.land_type]));
  assert.deepEqual(got, Object.fromEntries(LAND_CASES.map(c => [c[0], c[4]])));

  // A county with no road data at all: the power condition alone decides.
  const noRoads = seed();
  addParcel(noRoads, { parcel_id: 'N1', power_line_distance_ft: 200 });
  addParcel(noRoads, { parcel_id: 'N2', power_line_distance_ft: 400 });
  addParcel(noRoads, { parcel_id: 'N3', power_line_distance_ft: null });
  addParcel(noRoads, { parcel_id: 'G1', county_key: 'gallatin', state: 'MT', power_line_distance_ft: 200, road_distance_ft: 5000, road_public: 0 });
  // A removed row with road data does not count as the county having road data.
  addParcel(noRoads, { parcel_id: 'X1', index_status: 'removed', road_distance_ft: 10, road_public: 1 });
  const nb = await (await get('/api/explore/search', envWith(recordingDb(noRoads)))).json();
  assert.deepEqual(Object.fromEntries(nb.results.map(r => [r.parcel_id, r.land_type])), { N1: 'improved', N2: 'raw', N3: 'unknown' });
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
  assert.deepEqual(imp.unknownCounts, { improved: 0, land_type: 3 }, 'UNK_NO_POWER, UNK_NO_ROAD, UNK_FLOOD');
  assert.ok(imp.results.every(r => r.land_type === 'improved'));

  const raw = await (await get('/api/explore/search?land_type=raw&min_acres=1', envWith(recordingDb(inner)))).json();
  assert.deepEqual(ids(raw), want('raw'));
  assert.ok(raw.results.every(r => r.land_type === 'raw'));
  assert.deepEqual(raw.unknownCounts, { improved: 0, land_type: 3 });
  // With the flood filter on, UNK_FLOOD fails flood and is no longer a land type unknown.
  const rawFlood = await (await get('/api/explore/search?land_type=RAW&min_acres=1&flood=none', envWith(recordingDb(inner)))).json();
  assert.deepEqual(ids(rawFlood), []);
  assert.deepEqual(rawFlood.unknownCounts, { improved: 0, flood: 3, land_type: 0 });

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
  assert.match(ex.landTypeChip('improved'), /title="Improved land: power within 300 ft and road access; no buildings\."/);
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
  assert.match(html, /Improved land: power within 300 ft and road access; no buildings\./);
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
    Septic: 'Moderate', 'Well depth': 'about 240 ft', Power: '120 ft to a line · Avista Utilities', 'Public water': 'Not available', 'Nearest city': 'Rathdrum'
  });
  assert.equal(ex.summaryFacts({ ...blank, flood_share_pct: 12.4 })[2][1], '12% in a flood zone');
  assert.equal(ex.summaryFacts({ ...blank, power_provider: 'Avista Utilities' })[7][1], 'line distance unknown · Avista Utilities');
  assert.equal(ex.pageText(0, 40, 19783), 'Showing 1–40 of 19,783');
  assert.equal(ex.pageText(19760, 23, 19783), 'Showing 19,761–19,783 of 19,783');
  assert.equal(ex.pageText(0, 0, 0), '');
  assert.equal(ex.statusText(52, 'Spokane', true), '52 vacant parcels match in this map area.');
  const pins = ex.decodePins({ fields: ['id', 'lat', 'lng', 'score', 'land_type'], rows: [['A', 47.1, -116.2, 9, 'raw'], ['B', 47.2, -116.3, null, 'unknown'], ['C', null, -116, 5, 'raw'], ['D', 47, -116, 6, 'improved']] });
  assert.equal(pins.n, 3, 'rows without coordinates are skipped');
  assert.deepEqual([...pins.ids], ['A', 'B', 'D']);
  assert.deepEqual([...pins.bucket], [4, 0, 2], 'score colour buckets: 8.5+, not scored, 5.5-6.9');
  assert.equal(ex.scoreColor(9), '#2f8a58'); assert.equal(ex.scoreColor(null), '#8a948e'); assert.equal(ex.scoreColor(5), '#bd4b42');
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
