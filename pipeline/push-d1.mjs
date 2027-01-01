#!/usr/bin/env node
// Parcel search index ("Explore"): push the local SQLite index (pipeline/build-index.mjs) to the
// D1 database acresx-index. Design: docs/explore-index.md section 5 ("Writes to D1", "Write
// budget"). Runs from .github/workflows/index-build.yml, never from the Worker.
//
//   node pipeline/push-d1.mjs --db index-db/kootenai.sqlite --dry-run
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node pipeline/push-d1.mjs --db index-db/kootenai.sqlite
//
// Options:
//   --db FILE           the local index SQLite file (must exist)
//   --dry-run           no network and no token: print the batch plan and the rows-written estimate
//   --database-id ID    D1 database id (default config.mjs INDEX_D1_DATABASE_ID, acresx-index)
//   --max-minutes M     stop cleanly (no new statements) after M minutes; the next run resumes
//   --max-rows N        stop before the estimated rows written would pass N (write budget)
//   --summary FILE      write the result as JSON
//   --county KEY        after the upserts, reconcile removals for this county (see "Reconcile")
//   --allow-mass-removal  let the reconcile mark more than RECONCILE_MAX_SHARE of the county removed
//
// Writer: the D1 HTTP API (POST /accounts/{account}/d1/database/{db}/query), one statement per
// request. Each request is its own retry unit (429/5xx/network errors are retried with backoff)
// and its answer carries D1's own meta.rows_written, which is what gets reported. `wrangler d1
// execute --remote --file` would mean a process per chunk, wrangler's text output to parse for
// errors, and no row count per chunk.
//
// Statements: multi-row `INSERT ... ON CONFLICT DO UPDATE ... WHERE <a column differs>` with the
// values written as SQL literals, so the 100-bound-parameter limit does not cap a chunk at one
// parcel row (85 columns). A chunk holds at most 1,000 rows and stays under D1_LIMITS.planBytes
// (100 KB hard limit). A single row too large for that (a big outline or inputs JSON) goes alone
// as a parameterized statement (short SQL text, values as parameters, at most 100 columns).
// The WHERE on the update means a row D1 already holds unchanged is not rewritten either, so
// re-pushing after a lost local file costs reads, not writes.
//
// Change-only: the local file keeps d1_push_state (target database, table, primary key, hash of
// the row as pushed). A row is sent only when its hash differs; the state is recorded per
// statement after D1 answered, so a stopped or failed push resumes where it stopped. This table
// lives in the local file only; it is not part of the D1 schema.
//
// Order: index_runs, parcels, then the child tables (parcel_shapes, parcel_layers,
// parcel_inputs; foreign keys to parcels), then index_meta. A child row is sent only when its
// parcel has been pushed (recorded in d1_push_state), so a parcel that failed never orphans one.
// Nothing is deleted from D1 here.
//
// Reconcile (--county KEY, after the upserts): a local index rebuilt after an Actions cache
// eviction never holds the parcels removed since, so build-index.mjs cannot mark them removed and
// they would stay active in D1 (Explore lists them). When the county's latest local run is
// complete (pipeline/db.mjs local_removal_checks: succeeded, full or pull_only, no limit, shard
// or id list, no failed outline batch, city limits answered, pull >= 90% of the previous one, and
// every included parcel active locally), every D1 parcel of that county with index_status
// 'active' whose parcel_id is not active locally is set to 'removed' (batched UPDATE, scoped by
// county_key, ids as escaped literals). Refused when that would remove more than
// RECONCILE_MAX_SHARE of the county's active D1 rows, unless --allow-mass-removal. A dry run
// reports whether it would run, never reads D1. Reads: one keyset-paged SELECT of the county's
// active parcel ids (about one row read per county parcel row); writes: one per removed row.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { INDEX_D1_DATABASE_ID, D1_LIMITS, D1_RETRY_BACKOFF_MS } from './config.mjs';

// Push order (parents first). ignoreInHash: columns whose change alone does not justify a write
// (parcels.pulled_at and run_id change on every run that lists the parcel). keepOnUpdate: never
// overwritten in D1 once set.
export const PUSH_TABLES = Object.freeze([
  { name: 'index_runs', pk: ['run_id'] },
  { name: 'parcels', pk: ['county_key', 'parcel_id'], ignoreInHash: ['pulled_at', 'run_id'], keepOnUpdate: ['first_seen_at'] },
  { name: 'parcel_shapes', pk: ['county_key', 'parcel_id'], parent: 'parcels' },
  { name: 'parcel_layers', pk: ['county_key', 'parcel_id', 'layer'], parent: 'parcels' },
  { name: 'parcel_inputs', pk: ['county_key', 'parcel_id'], parent: 'parcels' },
  { name: 'index_meta', pk: ['key'] }
]);
const PAGE_ROWS = 2000;
// Reconcile: refuse to mark more than this share of a county's active D1 rows removed in one push.
export const RECONCILE_MAX_SHARE = 0.2;
const RECONCILE_READ_PAGE = 5000;
const RECONCILE_UPDATE_IDS = 500;
const STATE_SQL = `CREATE TABLE IF NOT EXISTS d1_push_state (
  target TEXT NOT NULL, tbl TEXT NOT NULL, pk TEXT NOT NULL, row_hash TEXT NOT NULL, pushed_at TEXT NOT NULL,
  PRIMARY KEY (target, tbl, pk))`;

const bytes = s => Buffer.byteLength(s, 'utf8');
const ident = name => { if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`Bad SQL identifier ${name}`); return name; };

// One value as a SQLite literal. Strings: single quotes doubled, NUL removed (SQLite text cannot
// hold it). Non-finite numbers become NULL (D1 has no NaN/Infinity literal).
export function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (v instanceof Uint8Array) return `X'${Buffer.from(v).toString('hex')}'`;
  return `'${String(v).replace(/\u0000/g, '').replace(/'/g, "''")}'`;
}
const paramValue = v => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' && !Number.isFinite(v) ? null : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v ?? null);

// The column list, the hashed columns and the upsert SQL around the VALUES list for one table.
export function tableShape(spec, columns) {
  const ignore = new Set(spec.ignoreInHash || []), keep = new Set(spec.keepOnUpdate || []), pk = new Set(spec.pk);
  const hashed = columns.filter(c => !ignore.has(c));
  const updated = columns.filter(c => !pk.has(c) && !keep.has(c));
  const compared = updated.filter(c => !ignore.has(c));
  const t = ident(spec.name);
  const prefix = `INSERT INTO ${t} (${columns.map(ident).join(', ')}) VALUES `;
  const suffix = ` ON CONFLICT(${spec.pk.map(ident).join(', ')}) DO UPDATE SET ${updated.map(c => `${c} = excluded.${c}`).join(', ')}`
    + (compared.length ? ` WHERE ${compared.map(c => `${t}.${c} IS NOT excluded.${c}`).join(' OR ')}` : '');
  return { spec, columns, hashed, prefix, suffix };
}
export const rowHash = (shape, row) => createHash('sha256').update(JSON.stringify(shape.hashed.map(c => { const v = row[c]; return typeof v === 'bigint' ? Number(v) : v ?? null; }))).digest('hex').slice(0, 32);
export const pkOf = (spec, row) => JSON.stringify(spec.pk.map(c => row[c]));
const parentKey = row => JSON.stringify([row.county_key, row.parcel_id]);

// Rows (each { row, pk, hash }) -> statements { sql, params, items } within the limits.
export function* statementsFor(shape, items, limits = D1_LIMITS) {
  const base = bytes(shape.prefix) + bytes(shape.suffix);
  let tuples = [], batch = [], size = base;
  const flush = () => { const s = { sql: shape.prefix + tuples.join(',') + shape.suffix, params: [], items: batch }; tuples = []; batch = []; size = base; return s; };
  for (const item of items) {
    const tuple = `(${shape.columns.map(c => sqlLiteral(item.row[c])).join(',')})`;
    const tb = bytes(tuple);
    if (base + tb > limits.planBytes) {
      // Too big for a literal statement: alone, with parameters.
      if (tuples.length) yield flush();
      if (shape.columns.length > limits.maxBoundParams) { yield { sql: null, params: [], items: [item], error: `row needs ${shape.columns.length} parameters (limit ${limits.maxBoundParams})` }; continue; }
      yield { sql: shape.prefix + `(${shape.columns.map(() => '?').join(', ')})` + shape.suffix, params: shape.columns.map(c => paramValue(item.row[c])), items: [item] };
      continue;
    }
    if (tuples.length && (size + 1 + tb > limits.planBytes || tuples.length >= limits.maxRowsPerStatement)) yield flush();
    size += (tuples.length ? 1 : 0) + tb;
    tuples.push(tuple); batch.push(item);
  }
  if (tuples.length) yield flush();
}

// Rows written per row for the estimate: the row plus every index on the table (D1 counts each
// index a write touches). An upper bound: the partial price index is only touched when a price is set.
export function writeFactor(db, table) {
  return 1 + db.prepare(`PRAGMA index_list(${ident(table)})`).all().length;
}

// The D1 HTTP API client with retries. Returns { ok, data } or { ok: false, fatal, message }.
export function d1Client({ accountId, databaseId, token, fetchImpl = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), backoffMs = D1_RETRY_BACKOFF_MS, timeoutMs = D1_LIMITS.queryTimeoutMs * 2, stats = { requests: 0, retries: 0 } }) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  async function query(sql, params = []) {
    for (let attempt = 0; ; attempt++) {
      let res = null, data = null, err = null;
      stats.requests++;
      try {
        res = await fetchImpl(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(params.length ? { sql, params } : { sql }), signal: AbortSignal.timeout(timeoutMs) });
        data = await res.json().catch(() => null);
      } catch (error) { err = error; }
      if (res && res.ok && data && data.success !== false) return { ok: true, data };
      const message = err ? `network: ${err.message}` : (data?.errors || []).map(e => `${e.code}: ${e.message}`).join('; ') || `HTTP ${res.status}`;
      const retryable = Boolean(err) || res.status === 429 || res.status >= 500;
      if (!retryable) {
        const auth = res.status === 401 || res.status === 403;
        return { ok: false, fatal: auth, status: res.status, message: auth ? `${message} (the token needs Account > D1 > Edit on this account)` : message };
      }
      if (attempt >= backoffMs.length) return { ok: false, fatal: true, status: res?.status ?? null, message: `gave up after ${attempt + 1} tries: ${message}` };
      const after = Number(res?.headers?.get?.('retry-after'));
      stats.retries++;
      await sleep(Math.min(60000, Math.max(backoffMs[attempt], Number.isFinite(after) ? after * 1000 : 0)));
    }
  }
  return { url, query, stats };
}
const results = data => (Array.isArray(data?.result) ? data.result : [data?.result]);
const resultRows = data => results(data).flatMap(r => (Array.isArray(r?.results) ? r.results : []));
const rowsReadOf = data => results(data).reduce((s, r) => s + (Number(r?.meta?.rows_read) || 0), 0);
const changesOf = (data, fallback) => { const c = results(data).map(r => r?.meta?.changes).filter(Number.isFinite); return c.length ? c.reduce((a, b) => a + b, 0) : fallback; };
const rowsWrittenOf = data => (Array.isArray(data?.result) ? data.result : [data?.result]).reduce((s, r) => s + (Number(r?.meta?.rows_written) || 0), 0);

// The push. db: an open DatabaseSync of the local index (or a file path). Returns the report.
export async function pushToD1({ db, databaseId = INDEX_D1_DATABASE_ID, accountId, token, dryRun = false, fetchImpl, sleep, backoffMs, maxMinutes, maxRows = Infinity, limits = D1_LIMITS, now = () => new Date().toISOString(), log = line => console.error(line), county = null, allowMassRemoval = false, maxRemovalShare = RECONCILE_MAX_SHARE, reconcileReadPage = RECONCILE_READ_PAGE }) {
  const sqlite = typeof db === 'string' ? new DatabaseSync(db) : db;
  const owns = typeof db === 'string';
  if (!dryRun && (!accountId || !token)) throw new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are needed (or use --dry-run).');
  sqlite.exec(STATE_SQL);
  const getState = sqlite.prepare('SELECT row_hash FROM d1_push_state WHERE target = ? AND tbl = ? AND pk = ?');
  const putState = sqlite.prepare('INSERT INTO d1_push_state (target, tbl, pk, row_hash, pushed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(target, tbl, pk) DO UPDATE SET row_hash = excluded.row_hash, pushed_at = excluded.pushed_at');
  const client = dryRun ? null : d1Client({ accountId, databaseId, token, fetchImpl, sleep, backoffMs });
  const deadline = maxMinutes ? Date.now() + maxMinutes * 60000 : Infinity;
  const report = { databaseId, dryRun, tables: {}, statements: 0, rowsSent: 0, rowsWrittenEstimate: 0, rowsWritten: dryRun ? null : 0, stopped: null, failedRows: 0, errors: [], requests: 0, retries: 0 };
  const planned = new Set(); // dry run: parents that would have been pushed
  let fatal = null;

  try {
    for (const spec of PUSH_TABLES) {
      if (report.stopped || fatal) break;
      const columns = sqlite.prepare(`PRAGMA table_info(${ident(spec.name)})`).all().map(c => c.name);
      if (!columns.length) continue;
      const shape = tableShape(spec, columns);
      const factor = writeFactor(sqlite, spec.name);
      const t = report.tables[spec.name] = { rows: 0, unchanged: 0, changed: 0, waitingForParent: 0, statements: 0, bytes: 0, maxStatementBytes: 0, writeFactor: factor, rowsWrittenEstimate: 0, rowsWritten: dryRun ? null : 0, failed: 0 };
      const parentPushed = row => planned.has(parentKey(row)) || Boolean(getState.get(databaseId, spec.parent, parentKey(row)));
      // Changed rows, read in rowid pages so a large table never sits in memory at once.
      function* changed() {
        let after = -1;
        const page = sqlite.prepare(`SELECT rowid AS _rowid, * FROM ${ident(spec.name)} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_ROWS}`);
        for (;;) {
          const rows = page.all(after);
          if (!rows.length) return;
          after = rows[rows.length - 1]._rowid;
          for (const row of rows) {
            t.rows++;
            const pk = pkOf(spec, row), hash = rowHash(shape, row);
            if (getState.get(databaseId, spec.name, pk)?.row_hash === hash) { t.unchanged++; continue; }
            if (spec.parent && !parentPushed(row)) { t.waitingForParent++; continue; }
            t.changed++;
            yield { row, pk, hash };
          }
        }
      }
      const record = items => {
        const at = now();
        sqlite.exec('BEGIN');
        try { for (const it of items) putState.run(databaseId, spec.name, it.pk, it.hash, at); sqlite.exec('COMMIT'); } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
      };
      // Send one statement; a statement D1 refuses (not auth, not retryable) is split in halves
      // down to single rows, so one bad row never blocks its neighbours.
      const send = async stmt => {
        if (stmt.error) { t.failed += stmt.items.length; report.errors.push(`${spec.name} ${stmt.items[0].pk}: ${stmt.error}`); return; }
        const r = await client.query(stmt.sql, stmt.params);
        if (r.ok) {
          const written = rowsWrittenOf(r.data);
          t.rowsWritten += written; report.rowsWritten += written;
          record(stmt.items);
          return;
        }
        if (r.fatal) { fatal = r.message; return; }
        if (stmt.items.length > 1) {
          const half = Math.ceil(stmt.items.length / 2);
          for (const part of [stmt.items.slice(0, half), stmt.items.slice(half)]) {
            for (const sub of statementsFor(shape, part, limits)) { await send(sub); if (fatal) return; }
          }
          return;
        }
        t.failed++;
        if (report.errors.length < 20) report.errors.push(`${spec.name} ${stmt.items[0].pk}: ${r.message}`);
      };

      for (const stmt of statementsFor(shape, changed(), limits)) {
        const estimate = stmt.items.length * factor;
        if (Date.now() > deadline) { report.stopped = 'time_budget'; break; }
        if (report.rowsWrittenEstimate + estimate > maxRows) { report.stopped = 'max_rows'; break; }
        const size = stmt.sql ? bytes(stmt.sql) : 0;
        t.statements++; t.bytes += size; t.maxStatementBytes = Math.max(t.maxStatementBytes, size); t.rowsWrittenEstimate += estimate;
        report.statements++; report.rowsSent += stmt.items.length; report.rowsWrittenEstimate += estimate;
        if (dryRun) { if (spec.name === 'parcels') for (const it of stmt.items) planned.add(it.pk); continue; }
        await send(stmt);
        if (fatal) break;
      }
      report.failedRows += t.failed;
      log(`${spec.name}: ${t.changed} changed of ${t.rows} (${t.unchanged} unchanged${t.waitingForParent ? `, ${t.waitingForParent} waiting for their parcel` : ''}), ${t.statements} statements, ~${t.rowsWrittenEstimate} rows written${dryRun ? ' (estimate)' : `, ${t.rowsWritten} reported by D1`}${t.failed ? `, ${t.failed} failed` : ''}`);
    }
    if (county) {
      const skip = fatal ? 'the push hit an error' : report.stopped ? `the push stopped (${report.stopped})` : null;
      report.reconcile = await reconcileRemoved({ sqlite, client, county, dryRun, allowMassRemoval, maxRemovalShare, limits, now, skip, readPage: reconcileReadPage, budgetLeft: maxRows - report.rowsWrittenEstimate, log });
      const rc = report.reconcile;
      if (rc.fatal) fatal = rc.fatal;
      if (!dryRun) { report.rowsWritten += rc.rowsWritten || 0; report.rowsWrittenEstimate += rc.removed || 0; }
      if (rc.action === 'refused') report.errors.push(`reconcile refused: ${rc.reason}`);
    }
  } finally {
    if (client) { report.requests = client.stats.requests; report.retries = client.stats.retries; }
    if (owns) sqlite.close();
  }
  if (fatal) { report.stopped = report.stopped || 'error'; report.errors.unshift(fatal); }
  report.ok = !fatal && report.failedRows === 0 && report.reconcile?.action !== 'refused';
  return report;
}

// Whether the county's latest local run is complete (see the header). -> { complete, runId, activeCount, reason }
export function removalCheck(sqlite, county) {
  const run = sqlite.prepare('SELECT run_id, status, mode, shard FROM index_runs WHERE county_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(county);
  if (!run) return { complete: false, runId: null, reason: 'no run of this county in the local index' };
  const out = { complete: false, runId: run.run_id, status: run.status, mode: run.mode };
  if (run.status !== 'succeeded') return { ...out, reason: `latest run ${run.status}` };
  if (!['full', 'pull_only'].includes(run.mode)) return { ...out, reason: `latest run mode ${run.mode}` };
  if (run.shard) return { ...out, reason: `latest run is shard ${run.shard}` };
  const hasTable = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_removal_checks'").get();
  const check = hasTable ? sqlite.prepare('SELECT complete, active_count, reason FROM local_removal_checks WHERE run_id = ? AND county_key = ?').get(run.run_id, county) : null;
  if (!check) return { ...out, reason: 'latest run has no completeness record (built before the reconcile step)' };
  if (check.complete !== 1) return { ...out, reason: check.reason || 'latest run incomplete' };
  return { ...out, complete: true, activeCount: check.active_count, reason: null };
}

// Mark D1 parcels of one county removed when they are not active in a complete local index.
export async function reconcileRemoved({ sqlite, client, county, dryRun, allowMassRemoval = false, maxRemovalShare = RECONCILE_MAX_SHARE, limits = D1_LIMITS, now = () => new Date().toISOString(), skip = null, budgetLeft = Infinity, readPage = RECONCILE_READ_PAGE, log = () => {} }) {
  const check = removalCheck(sqlite, county);
  const rc = { county, runId: check.runId, action: 'skipped', reason: null, localActive: null, d1Active: null, wouldRemove: null, removed: 0, share: null, maxShare: maxRemovalShare, allowMassRemoval, statements: 0, rowsRead: dryRun ? null : 0, rowsWritten: dryRun ? null : 0 };
  const done = (action, reason) => { rc.action = action; rc.reason = reason; log(`reconcile ${county}: ${action}${reason ? ` (${reason})` : ''}${rc.wouldRemove != null ? `, ${rc.wouldRemove} of ${rc.d1Active} active D1 rows not active locally` : ''}${rc.removed ? `, ${rc.removed} marked removed` : ''}`); return rc; };
  if (!check.complete) return done('skipped', check.reason);
  const local = new Set(sqlite.prepare("SELECT parcel_id FROM parcels WHERE county_key = ? AND index_status = 'active'").all(county).map(r => r.parcel_id));
  rc.localActive = local.size;
  if (!local.size) return done('skipped', 'no active parcels in the local index');
  if (check.activeCount != null && check.activeCount !== local.size) return done('skipped', `local active count ${local.size} differs from the run's ${check.activeCount}`);
  if (skip) return done('skipped', skip);
  if (dryRun) return done('planned', 'a dry run does not read D1; the push reports the count');

  // The county's active D1 ids, keyset-paged on the primary key.
  const d1Active = [];
  for (let after = '';;) {
    const r = await client.query(`SELECT parcel_id FROM parcels WHERE county_key = ? AND index_status = 'active' AND parcel_id > ? ORDER BY parcel_id LIMIT ${Math.max(1, Math.floor(readPage))}`, [county, after]);
    if (!r.ok) { rc.fatal = `reconcile read: ${r.message}`; return done('failed', rc.fatal); }
    rc.rowsRead += rowsReadOf(r.data);
    const rows = resultRows(r.data);
    for (const row of rows) d1Active.push(String(row.parcel_id));
    if (rows.length < readPage) break;
    after = d1Active[d1Active.length - 1];
  }
  const gone = d1Active.filter(id => !local.has(id));
  rc.d1Active = d1Active.length; rc.wouldRemove = gone.length;
  rc.share = d1Active.length ? Number((gone.length / d1Active.length).toFixed(4)) : 0;
  if (!gone.length) return done('none', null);
  if (rc.share > maxRemovalShare && !allowMassRemoval) return done('refused', `would mark ${gone.length} of ${d1Active.length} active D1 parcels removed (${(rc.share * 100).toFixed(1)}%, over ${maxRemovalShare * 100}%); re-run with allow_mass_removal to accept`);
  if (gone.length > budgetLeft) return done('skipped', `max_rows: ${gone.length} removals over the write budget left (${budgetLeft})`);

  const at = now();
  const head = `UPDATE parcels SET index_status = 'removed', pulled_at = ? WHERE county_key = ? AND index_status = 'active' AND parcel_id IN (`;
  let ids = [], size = bytes(head) + 1;
  const flush = async () => {
    const r = await client.query(head + ids.map(sqlLiteral).join(',') + ')', [at, county]);
    rc.statements++;
    ids = []; size = bytes(head) + 1;
    if (!r.ok) { rc.fatal = `reconcile update: ${r.message}`; return false; }
    rc.rowsRead += rowsReadOf(r.data);
    const written = rowsWrittenOf(r.data);
    rc.rowsWritten += written; rc.removed += changesOf(r.data, written);
    return true;
  };
  for (const id of gone) {
    const lit = bytes(sqlLiteral(id)) + 1;
    if (ids.length && (ids.length >= RECONCILE_UPDATE_IDS || size + lit > limits.planBytes)) { if (!(await flush())) return done('failed', rc.fatal); }
    ids.push(id); size += lit;
  }
  if (ids.length && !(await flush())) return done('failed', rc.fatal);
  return done('removed', null);
}

export function parseArgs(argv) {
  const out = { dryRun: false, databaseId: INDEX_D1_DATABASE_ID };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--db') out.db = next();
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--database-id') out.databaseId = next();
    else if (a === '--max-minutes') out.maxMinutes = Number(next());
    else if (a === '--max-rows') out.maxRows = Number(next());
    else if (a === '--summary') out.summary = next();
    else if (a === '--county') out.county = next();
    else if (a === '--allow-mass-removal') out.allowMassRemoval = true;
    else throw new Error(`Unknown option ${a}`);
  }
  if (!out.db) throw new Error('--db FILE is required');
  if (!/^[0-9a-f-]{36}$/i.test(out.databaseId || '')) throw new Error('--database-id must be a D1 database id');
  if ('county' in out && !/^[a-z0-9-]+$/.test(out.county || '')) throw new Error('--county must be a county key');
  return out;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.db)) throw new Error(`${options.db} does not exist (run pipeline/build-index.mjs first)`);
  const report = await pushToD1({
    db: options.db, databaseId: options.databaseId, dryRun: options.dryRun, maxMinutes: options.maxMinutes, maxRows: options.maxRows ?? Infinity,
    county: options.county ?? null, allowMassRemoval: Boolean(options.allowMassRemoval),
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID, token: process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_D1_TOKEN
  });
  if (options.summary) { mkdirSync(dirname(options.summary), { recursive: true }); writeFileSync(options.summary, JSON.stringify(report, null, 2)); }
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch(error => { console.error(error?.message || error); process.exitCode = 1; });
