// Offline tests for the D1 push of the parcel index (pipeline/push-d1.mjs) and the index
// workflows. The "D1 HTTP API" is a stubbed fetch that runs each request's single statement on an
// in-memory SQLite with migrations-index/0001_parcel_index.sql and foreign keys on (as D1 has
// them), so the upsert SQL, the parent-first order and the change-only bookkeeping are checked
// against the real schema. Nothing here touches the network.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openIndexDb, PARCEL_COLUMNS } from '../pipeline/db.mjs';
import { pushToD1, statementsFor, tableShape, sqlLiteral, PUSH_TABLES, parseArgs } from '../pipeline/push-d1.mjs';
import { D1_LIMITS, INDEX_D1_DATABASE_ID, INDEX_D1_DATABASE_NAME } from '../pipeline/config.mjs';

const MIGRATION = readFileSync(new URL('../migrations-index/0001_parcel_index.sql', import.meta.url), 'utf8');
const ACCOUNT = 'acct0000000000000000000000000000';
const realFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = async () => { throw new Error('network disabled in tests'); }; });
afterEach(() => { globalThis.fetch = realFetch; });

const NOW = '2026-12-02T08:00:00.000Z';
function parcelRow(id, extra = {}) {
  const row = Object.fromEntries(PARCEL_COLUMNS.map(c => [c, null]));
  return Object.assign(row, {
    county_key: 'kootenai', parcel_id: id, parcel_id_norm: id.toUpperCase(), state: 'ID', index_status: 'active', stale: 0,
    inclusion_reason: 'rural_acreage', lat: 47.7, lng: -116.8, acres: 5.25, zoning_code: "AG-Suburban 'A'", score: 7.4,
    score_rating: 'Good', score_version: '1', source_hash: `h-${id}`, first_seen_at: NOW, pulled_at: NOW, scored_at: NOW, run_id: 'run-1'
  }, extra);
}
const LAYERS = ['parcel', 'zoning', 'flood', 'wetlands', 'slope'];
function localIndex(n, { inputsBytes = 200, shapeBytes = 300 } = {}) {
  const db = openIndexDb(':memory:');
  db.startRun({ runId: 'run-1', county: 'kootenai', shard: null, mode: 'full', startedAt: NOW, gitSha: 'abc', scoreVersion: '1', rulesJson: '{}', minAcres: 1 });
  for (let i = 0; i < n; i++) {
    const id = `P${String(i).padStart(5, '0')}`;
    db.writeParcel({
      row: parcelRow(id), now: NOW, runId: 'run-1', inputsVersion: 'v1',
      layers: Object.fromEntries(LAYERS.map(l => [l, { status: 'ok', source: `src ${l}` }])),
      shape: { geojson: JSON.stringify({ type: 'Polygon', pad: 'x'.repeat(shapeBytes) }), toleranceM: 5 },
      inputs: { pad: 'y'.repeat(inputsBytes) }
    });
  }
  db.finishRun({ runId: 'run-1', status: 'succeeded', finishedAt: NOW, pulled: n, included: n, scored: n });
  db.setMeta('county:kootenai', { runId: 'run-1' }, NOW);
  return db;
}

// The D1 stand-in. refuse(sql) -> true answers HTTP 400 like a D1 SQL error.
function fakeD1Api({ refuse, script = [] } = {}) {
  const remote = new DatabaseSync(':memory:');
  remote.exec('PRAGMA foreign_keys = ON;');
  remote.exec(MIGRATION);
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, auth: init.headers.Authorization });
    const scripted = script.shift();
    if (scripted) return new Response(JSON.stringify(scripted.body || { success: false, errors: [{ code: 0, message: 'scripted' }] }), { status: scripted.status, headers: scripted.headers || {} });
    if (refuse?.(body.sql)) return new Response(JSON.stringify({ success: false, errors: [{ code: 7500, message: 'CHECK constraint failed' }] }), { status: 400 });
    try {
      const r = remote.prepare(body.sql).run(...(body.params || []));
      return Response.json({ success: true, errors: [], result: [{ success: true, results: [], meta: { rows_written: Number(r.changes), changes: Number(r.changes) } }] });
    } catch (error) {
      return new Response(JSON.stringify({ success: false, errors: [{ code: 7500, message: error.message }] }), { status: 400 });
    }
  };
  return { remote, calls, fetch };
}
const push = (db, api, extra = {}) => pushToD1({ db: db.raw, accountId: ACCOUNT, token: 'test-token', fetchImpl: api?.fetch, sleep: async () => {}, now: () => NOW, log: () => {}, ...extra });
const tableOf = sql => /INSERT INTO (\w+)/.exec(sql)[1];

test('statements stay under 100 KB and 1,000 rows, with no bound parameters on literal statements', () => {
  const shape = tableShape(PUSH_TABLES.find(t => t.name === 'parcel_layers'), ['county_key', 'parcel_id', 'layer', 'status', 'source', 'source_version', 'backup', 'error', 'fetched_at', 'run_id']);
  const items = Array.from({ length: 2500 }, (_, i) => ({ row: { county_key: 'kootenai', parcel_id: `P${i}`, layer: 'zoning', status: 'ok', source: 's', fetched_at: NOW }, pk: String(i), hash: 'h' }));
  const stmts = [...statementsFor(shape, items)];
  assert.equal(stmts.reduce((s, x) => s + x.items.length, 0), 2500);
  for (const s of stmts) {
    assert.ok(s.items.length <= D1_LIMITS.maxRowsPerStatement);
    assert.ok(Buffer.byteLength(s.sql) <= D1_LIMITS.maxStatementBytes);
    assert.equal(s.params.length, 0);
  }
  assert.equal(stmts[0].items.length, 1000, 'small rows fill a chunk up to 1,000');

  // Wide rows: the byte limit cuts first.
  const wide = items.slice(0, 300).map(it => ({ ...it, row: { ...it.row, error: 'e'.repeat(1000) } }));
  const wideStmts = [...statementsFor(shape, wide)];
  assert.ok(wideStmts.length > 1);
  for (const s of wideStmts) assert.ok(Buffer.byteLength(s.sql) <= D1_LIMITS.planBytes);

  // A single row over the limit goes alone, parameterized (at most 100 parameters).
  const huge = [items[0], { ...items[1], row: { ...items[1].row, error: 'z'.repeat(150_000) } }, items[2]];
  const hugeStmts = [...statementsFor(shape, huge)];
  assert.deepEqual(hugeStmts.map(s => s.items.length), [1, 1, 1]);
  assert.equal(hugeStmts[1].params.length, shape.columns.length);
  assert.ok(hugeStmts[1].params.length <= D1_LIMITS.maxBoundParams);
  assert.ok(Buffer.byteLength(hugeStmts[1].sql) < 2000);
  assert.ok(PARCEL_COLUMNS.length <= D1_LIMITS.maxBoundParams, 'a parcel row fits the parameter limit too');
});

test('SQL literals escape quotes and drop values D1 cannot store', () => {
  assert.equal(sqlLiteral("O'Brien"), "'O''Brien'");
  assert.equal(sqlLiteral("x'); DROP TABLE parcels; --"), "'x''); DROP TABLE parcels; --'");
  assert.equal(sqlLiteral(null), 'NULL');
  assert.equal(sqlLiteral(undefined), 'NULL');
  assert.equal(sqlLiteral(Number.NaN), 'NULL');
  assert.equal(sqlLiteral(Infinity), 'NULL');
  assert.equal(sqlLiteral(2.5), '2.5');
  assert.equal(sqlLiteral(true), '1');
  assert.equal(sqlLiteral('a\u0000b'), "'ab'");
});

test('upsert SQL: keyed on the primary key, keeps first_seen_at, and skips rows D1 already holds', () => {
  const shape = tableShape(PUSH_TABLES.find(t => t.name === 'parcels'), PARCEL_COLUMNS);
  assert.match(shape.suffix, /^ ON CONFLICT\(county_key, parcel_id\) DO UPDATE SET /);
  assert.doesNotMatch(shape.suffix, /first_seen_at = excluded/);
  assert.match(shape.suffix, /score = excluded\.score/);
  assert.match(shape.suffix, / WHERE .*parcels\.score IS NOT excluded\.score/);
  assert.doesNotMatch(shape.suffix, /parcels\.pulled_at IS NOT/, 'a new pulled_at alone does not rewrite a row');
});

test('push: parents first, every row lands in D1, rows written come from D1', async () => {
  const db = localIndex(30);
  const api = fakeD1Api();
  const r = await push(db, api);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const order = api.calls.map(c => tableOf(c.body.sql));
  const first = name => order.indexOf(name), last = name => order.lastIndexOf(name);
  assert.ok(last('index_runs') < first('parcels'));
  for (const child of ['parcel_shapes', 'parcel_layers', 'parcel_inputs']) assert.ok(last('parcels') < first(child), `${child} after parcels`);
  assert.equal(order.at(-1), 'index_meta');
  const count = t => api.remote.prepare(`SELECT count(*) AS n FROM ${t}`).get().n;
  assert.equal(count('parcels'), 30);
  assert.equal(count('parcel_layers'), 30 * LAYERS.length);
  assert.equal(count('parcel_shapes'), 30);
  assert.equal(count('parcel_inputs'), 30);
  assert.equal(count('index_runs'), 1);
  assert.equal(r.rowsWritten, 1 + 30 + 30 * LAYERS.length + 30 + 30 + 1, 'the sum of D1 meta.rows_written');
  assert.equal(api.remote.prepare("SELECT zoning_code FROM parcels WHERE parcel_id = 'P00000'").get().zoning_code, "AG-Suburban 'A'");
  for (const c of api.calls) {
    assert.equal(c.url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${INDEX_D1_DATABASE_ID}/query`);
    assert.equal(c.auth, 'Bearer test-token');
  }
});

test('change-only: a second push sends nothing; only changed rows go after that', async () => {
  const db = localIndex(20);
  const api = fakeD1Api();
  await push(db, api);
  const before = api.calls.length;
  const again = await push(db, api);
  assert.equal(api.calls.length, before, 'nothing changed, nothing sent');
  assert.equal(again.statements, 0);
  assert.equal(again.tables.parcels.unchanged, 20);

  // A new pulled_at alone is not a change; a new score and a new layer status are.
  db.raw.prepare("UPDATE parcels SET pulled_at = '2026-12-09T00:00:00Z', run_id = 'run-2' WHERE parcel_id = 'P00001'").run();
  db.raw.prepare("UPDATE parcels SET score = 5.1 WHERE parcel_id = 'P00002'").run();
  db.raw.prepare("UPDATE parcel_layers SET status = 'timeout' WHERE parcel_id = 'P00003' AND layer = 'flood'").run();
  const third = await push(db, api);
  assert.equal(third.tables.parcels.changed, 1);
  assert.equal(third.tables.parcel_layers.changed, 1);
  assert.equal(third.rowsSent, 2);
  assert.equal(third.rowsWritten, 2);
  assert.equal(api.remote.prepare("SELECT score FROM parcels WHERE parcel_id = 'P00002'").get().score, 5.1);
  assert.equal(api.remote.prepare("SELECT status FROM parcel_layers WHERE parcel_id = 'P00003' AND layer = 'flood'").get().status, 'timeout');
});

test('a lost push record re-sends rows, but D1 does not rewrite rows it already holds', async () => {
  const db = localIndex(10);
  const api = fakeD1Api();
  await push(db, api);
  db.raw.exec('DELETE FROM d1_push_state');
  const r = await push(db, api);
  assert.equal(r.rowsSent, 1 + 10 + 10 * LAYERS.length + 10 + 10 + 1);
  assert.equal(r.rowsWritten, 0);
});

test('retry: 429 and 5xx are retried with backoff (Retry-After honoured)', async () => {
  const db = localIndex(2);
  const waits = [];
  const api = fakeD1Api({ script: [{ status: 429, headers: { 'Retry-After': '7' } }, { status: 503 }] });
  const r = await push(db, api, { sleep: async ms => { waits.push(ms); }, backoffMs: [1000, 2000, 4000] });
  assert.equal(r.ok, true);
  assert.equal(r.retries, 2);
  assert.deepEqual(waits, [7000, 2000]);
  assert.equal(api.remote.prepare('SELECT count(*) AS n FROM parcels').get().n, 2);
});

test('retry: when retries run out the push stops, records nothing unsent, and the next run resumes', async () => {
  const db = localIndex(3);
  const failing = fakeD1Api({ script: [{ status: 200, body: { success: true, result: [{ meta: { rows_written: 1 } }] } }, { status: 502 }, { status: 502 }, { status: 502 }] });
  // The first statement (index_runs) is accepted by the script but not applied: the stand-in only
  // says so. Then parcels fail three times with backoff [0, 0].
  const r = await push(db, failing, { backoffMs: [0, 0] });
  assert.equal(r.ok, false);
  assert.equal(r.stopped, 'error');
  assert.match(r.errors[0], /gave up after 3 tries/);
  assert.equal(r.tables.parcel_layers, undefined, 'children are never tried after a failed parent table');
  const state = db.raw.prepare("SELECT tbl, count(*) AS n FROM d1_push_state GROUP BY tbl").all().map(x => ({ ...x }));
  assert.deepEqual(state, [{ tbl: 'index_runs', n: 1 }]);

  const api = fakeD1Api();
  const resumed = await push(db, api);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.tables.index_runs.changed, 0);
  assert.equal(resumed.tables.parcels.changed, 3);
});

test('auth errors stop at once with a clear message and no retries', async () => {
  const db = localIndex(1);
  const api = fakeD1Api({ script: [{ status: 403, body: { success: false, errors: [{ code: 7403, message: 'The given account is not valid or is not authorized to access this service' }] } }] });
  const r = await push(db, api);
  assert.equal(r.ok, false);
  assert.equal(r.retries, 0);
  assert.equal(api.calls.length, 1);
  assert.match(r.errors[0], /7403.*D1 > Edit/);
});

test('a refused row is isolated; its neighbours land and its children wait for it', async () => {
  const db = localIndex(8);
  const api = fakeD1Api({ refuse: sql => sql.startsWith('INSERT INTO parcels') && sql.includes("'P00005'") });
  const r = await push(db, api);
  assert.equal(r.ok, false);
  assert.equal(r.tables.parcels.failed, 1);
  assert.equal(r.failedRows, 1);
  assert.equal(api.remote.prepare('SELECT count(*) AS n FROM parcels').get().n, 7);
  assert.equal(r.tables.parcel_layers.waitingForParent, LAYERS.length);
  assert.equal(r.tables.parcel_shapes.waitingForParent, 1);
  assert.equal(api.remote.prepare("SELECT count(*) AS n FROM parcel_layers WHERE parcel_id = 'P00005'").get().n, 0);
  assert.match(r.errors.join('\n'), /P00005.*CHECK constraint failed/);
});

test('dry run: no network, no token, the batch plan and a rows-written estimate from the schema', async () => {
  const db = localIndex(12);
  let fetched = 0;
  const r = await pushToD1({ db: db.raw, dryRun: true, fetchImpl: async () => { fetched++; }, log: () => {} });
  assert.equal(fetched, 0);
  assert.equal(r.rowsWritten, null);
  assert.equal(r.tables.parcels.writeFactor, 14, 'row + 12 indexes + the primary key index');
  assert.equal(r.tables.parcel_layers.writeFactor, 3);
  assert.equal(r.tables.parcel_shapes.writeFactor, 2);
  assert.equal(r.tables.parcels.rowsWrittenEstimate, 12 * 14);
  assert.equal(r.tables.parcel_layers.changed, 12 * LAYERS.length, 'children planned under parents the dry run would push');
  assert.equal(r.rowsWrittenEstimate, 3 + 12 * 14 + 12 * 2 + 12 * LAYERS.length * 3 + 12 * 2 + 2);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM d1_push_state').get().n, 0, 'a dry run records nothing');
});

test('max-rows stops before the write budget is passed', async () => {
  const db = localIndex(50);
  const api = fakeD1Api();
  const r = await push(db, api, { maxRows: 500 });
  assert.equal(r.stopped, 'max_rows');
  assert.ok(r.rowsWrittenEstimate <= 500);
});

test('push-d1 options', () => {
  assert.throws(() => parseArgs([]), /--db/);
  assert.deepEqual(parseArgs(['--db', 'x.sqlite', '--dry-run']), { db: 'x.sqlite', dryRun: true, databaseId: INDEX_D1_DATABASE_ID });
  assert.throws(() => parseArgs(['--db', 'x', '--database-id', 'nope']), /database id/);
});

// ---- wrangler.jsonc and the workflows

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const onBlock = yml => yml.slice(yml.indexOf('\non:'), yml.indexOf('\npermissions:'));

test('wrangler.jsonc binds acresx-index as INDEX_DB with Explore switched off, and MLS_DB is unchanged', () => {
  const w = read('wrangler.jsonc');
  assert.match(w, /"binding": "MLS_DB",\s*"database_name": "acresx-mls",\s*"database_id": "976c0bbe-4831-498b-a464-dabf2901363f"\s*}/);
  assert.match(w, new RegExp(`"binding": "INDEX_DB",\\s*"database_name": "${INDEX_D1_DATABASE_NAME}",\\s*"database_id": "${INDEX_D1_DATABASE_ID}",\\s*"migrations_dir": "migrations-index"`));
  assert.match(w, /"EXPLORE_ENABLED": "false"/);
});

test('only the read-only Explore service touches INDEX_DB in the Worker', () => {
  const walk = dir => readdirSync(dir).flatMap(f => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
  for (const file of walk(new URL('../src', import.meta.url).pathname)) {
    if (file.endsWith(join('src', 'services', 'explore.js'))) continue;
    assert.doesNotMatch(readFileSync(file, 'utf8'), /INDEX_DB/, file);
  }
  const explore = read('src/services/explore.js');
  assert.doesNotMatch(explore, /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE)\s/, 'explore.js only runs SELECTs');
  assert.doesNotMatch(explore, /\.(run|batch|exec)\(/);
});

test('index-migrations: by hand from main only, D1 token, fails clearly without it', () => {
  const y = read('.github/workflows/index-migrations.yml');
  assert.match(onBlock(y), /workflow_dispatch/);
  assert.doesNotMatch(onBlock(y), /push|pull_request|schedule/);
  assert.match(y, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(y, /npx wrangler d1 migrations apply acresx-index --remote/);
  assert.match(y, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_D1_TOKEN \}\}/);
  assert.doesNotMatch(y, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(y, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}/);
  assert.match(y, /if \[ -z "\$CLOUDFLARE_API_TOKEN" \]/);
  assert.match(y, /::error::/);
});

test('index-build: by hand only (no schedule), under 6 h, resumable, host guard kept, push off by default', () => {
  const y = read('.github/workflows/index-build.yml');
  const on = onBlock(y);
  assert.match(on, /workflow_dispatch/);
  assert.doesNotMatch(on, /schedule|push:|pull_request/);
  assert.match(on, /push_to_d1:[\s\S]*?default: false/);
  assert.match(on, /county:[\s\S]*?default: kootenai/);
  for (const m of y.matchAll(/timeout-minutes: (\d+)/g)) assert.ok(Number(m[1]) < 360, `timeout ${m[1]}`);
  assert.match(y, /MAX_MINUTES: 330\n/);
  assert.match(y, /--max-minutes "\$MAX_MINUTES"/);
  assert.doesNotMatch(y, /--allow-paused/);
  assert.match(y, /node pipeline\/build-index\.mjs/);
  assert.match(y, /node pipeline\/push-d1\.mjs/);
  assert.match(y, /actions\/cache\/restore@v4[\s\S]*data-cache/);
  assert.match(y, /actions\/cache\/save@v4/);
  assert.match(y, /actions\/upload-artifact@v4/);
  assert.match(y, /if: \$\{\{ inputs\.push_to_d1 && github\.ref == 'refs\/heads\/main' \}\}/);
  assert.match(y, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_D1_TOKEN \}\}/);
  assert.doesNotMatch(y, /secrets\.CLOUDFLARE_API_TOKEN/);
});

test('the accounts migrations workflow uses the D1 token', () => {
  const y = read('.github/workflows/d1-migrations.yml');
  assert.match(y, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_D1_TOKEN \}\}/);
  assert.doesNotMatch(y, /secrets\.CLOUDFLARE_API_TOKEN/);
});
