#!/usr/bin/env node
// Parcel search index ("Explore"), Phase 1 step 2 part A: the batch scoring job, Spokane County
// only, writing a local SQLite file with the D1 schema (migrations-index/0001_parcel_index.sql).
// Design: docs/explore-index.md. pipeline/push-d1.mjs writes the result to D1; .github/workflows/index-build.yml runs both.
//
//   node pipeline/build-index.mjs --county spokane --limit 200 --db ./tmp/index.sqlite
//
// Options:
//   --county spokane|kootenai
//   --db FILE               SQLite file (created with the schema if missing); default tmp/index.sqlite
//   --limit N               stop after N included parcels have been handled (scored or skipped)
//   --ids A,B,...           only these parcel ids (still through the inclusion rule)
//   --ids-file FILE         the same, one id per line ('#' lines and blank lines ignored; at most
//                           IDS_MAX ids, letters, digits, '.' and '-' only). With --force this is
//                           a targeted re-score (e.g. pipeline/repair/*.txt)
//   --concurrency N         parcels in flight (default 4)
//   --shard I/N             only parcels whose id hash mod N is I
//   --mode full|incremental|rescore|pull_only   rescore: stored inputs through the current score
//                           core only; pull_only: the parcel list and the rule, nothing scored
//   --force                 rescore every parcel, even when current
//   --max-minutes M         stop cleanly (no new parcels) after M minutes
//                           (the run also stops this way once any host's request budget,
//                           config.mjs HOST_BUDGETS, is used up: 'stopped: budget: <host> ...')
//   --no-cache              no in-memory Cache API (every handler fetches; production reuses answers)
//   --summary FILE          write the run's measurements as JSON
//   --verbose               print the handlers' per-request log lines and warnings
//   --store DIR             the local data store folder (default data-cache/): county and federal
//                           layers are downloaded once (or reused while fresh) and the handlers'
//                           layer queries are answered from it (pipeline/store/)
//   --live                  no data store: every handler request goes to the network
//   --refresh-store         download every store layer again, even when fresh
//   --allow-paused          also send requests to the hosts in config.mjs PAUSED_HOSTS (normally
//                           none are sent to them; see the host guard in runtime.mjs)
//
// Live runs from a cloud session need NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt
// (handoff/testing.md). Never run from tests: tests call runIndex() with a stubbed fetch.
//
// Steps: (1) page the assessor layer (attributes only, no owner fields), (2) download the city
// limits and PAD-US Fee polygons once, (3) code exclusions, then outlines by id for the parcels
// that can still be included, the local city / public land overlays and the rule, (4) per
// included parcel: skip when current, rescore from stored inputs when only the score rules
// changed, else the in-process report layers and score-core.js, (5) write rows that changed,
// (6) record the run in index_runs.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, writeSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installRuntime, requestScope, newCounter, quietHandlerLogs } from './runtime.mjs';
import { makeApi } from './assemble.mjs';
import { openIndexDb } from './db.mjs';
import { rulesFor, rulesKey, inputsKey, gitSha } from './rules.mjs';
import { preExclusion, needsOutline, smallWithoutOutline, decide } from './inclusion.mjs';
import { parcelSamples } from './overlay.mjs';
import { scoreParcel, failedParcel, sourceHash, headlineAcres, markStoreUnavailable } from './score-parcel.mjs';
import { scoreOf, scoreColumns, rehydrateInputs } from './columns.mjs';
import { loadScoreCore } from './browser-scripts.mjs';
import { BACKUP_RETRY_MAX_PER_RUN, INCLUDE_MIN_ACRES, MIN_VACANT_ACRES, DEFAULT_CONCURRENCY, MAX_AGE_DAYS, PAUSED_HOSTS, STORE_DIR, STOP_RUN_HOSTS, NEVER_FETCH_HOSTS, NO_LIVE_FALLBACK_HOSTS } from './config.mjs';
import { join } from 'node:path';
import { openStore, normalizeUrl } from './store/store.mjs';
import { storeFetch, newStoreStats } from './store/interceptor.mjs';
import { refreshStore } from './store/bulk.mjs';
import { sourcesFor } from './store/sources.mjs';
import { COUNTIES } from './counties/index.mjs';

export { COUNTIES };
const OUTLINE_BATCH = 100;

// Thrown between steps when a STOP_RUN_HOSTS host was stopped by the host guard (any 403 or a
// challenge page): the run ends as 'stopped', not 'failed'.
class RunStopped extends Error { constructor(reason) { super(reason); this.name = 'RunStopped'; } }

const idHash = id => createHash('sha1').update(String(id)).digest();
const shardOf = (id, n) => idHash(id).readUInt32BE(0) % n;
const quantile = (values, q) => { const s = values.filter(Number.isFinite).sort((a, b) => a - b); if (!s.length) return null; const pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos); return s[lo] + (s[hi] - s[lo]) * (pos - lo); };
const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

// --ids-file: one parcel id per line. Strict, since the workflow passes a file named at dispatch.
export const IDS_MAX = 5000;
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,39}$/;
export function parseIdsText(text) {
  const ids = [];
  for (const [i, raw] of String(text).split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!ID_PATTERN.test(line)) throw new Error(`ids file line ${i + 1}: not a parcel id`);
    ids.push(line);
  }
  if (!ids.length) throw new Error('ids file holds no parcel ids');
  if (ids.length > IDS_MAX) throw new Error(`ids file holds ${ids.length} ids, more than ${IDS_MAX}`);
  return [...new Set(ids)];
}
export function readIdsFile(file) { return parseIdsText(readFileSync(file, 'utf8')); }

export function parseArgs(argv) {
  const out = { county: 'spokane', db: 'tmp/index.sqlite', limit: Infinity, concurrency: DEFAULT_CONCURRENCY, mode: 'full', cache: true, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--county') out.county = String(next()).toLowerCase();
    else if (a === '--db') out.db = next();
    else if (a === '--limit') out.limit = Number(next());
    else if (a === '--ids') out.ids = String(next()).split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--ids-file') out.ids = readIdsFile(next());
    else if (a === '--concurrency') out.concurrency = Math.max(1, Number(next()) || DEFAULT_CONCURRENCY);
    else if (a === '--shard') { const [s, n] = String(next()).split('/').map(Number); out.shard = { index: s, count: n }; }
    else if (a === '--mode') out.mode = next();
    else if (a === '--force') out.force = true;
    else if (a === '--max-minutes') out.maxMinutes = Number(next());
    else if (a === '--no-cache') out.cache = false;
    else if (a === '--summary') out.summary = next();
    else if (a === '--verbose') out.verbose = true;
    else if (a === '--allow-paused') out.allowPaused = true;
    else if (a === '--live') out.live = true;
    else if (a === '--store') out.store = next();
    else if (a === '--refresh-store') out.refreshStore = true;
    else throw new Error(`Unknown option ${a}`);
  }
  if (!COUNTIES[out.county]) throw new Error(`County ${out.county} is not supported yet.`);
  if (!['full', 'incremental', 'rescore', 'pull_only'].includes(out.mode)) throw new Error(`Unknown mode ${out.mode}`);
  return out;
}

// What to do with an included parcel that is already stored: 'skip' (current), 'rescore' (inputs
// current, score rules newer) or 'score'. backupLayers: the parcel's stored layers answered by a
// backup source (db.backupLayers); 'backup_retry' is only a proposal, the run's backupRetryGate
// admits it or the parcel falls back to the plan without it.
export function plan(existing, inputsRow, { sourceHash: hash, inputsVersion, scoreVersion, now, force, maxAgeDays = MAX_AGE_DAYS, backupLayers = null }) {
  if (!existing || force) return { action: 'score', why: existing ? 'forced' : 'new' };
  if (existing.index_status !== 'active') return { action: 'score', why: 'reactivated' };
  if (existing.source_hash !== hash) return { action: 'score', why: 'source_changed' };
  if (!inputsRow || inputsRow.inputs_version !== inputsVersion) return { action: 'score', why: 'rules_version' };
  if (existing.layers_missing) return { action: 'score', why: 'layer_retry' };
  const age = (Date.parse(now) - Date.parse(existing.scored_at || 0)) / 86400000;
  if (!(age <= maxAgeDays)) return { action: 'score', why: 'age' };
  if (backupLayers?.length) return { action: 'score', why: 'backup_retry', layers: [...backupLayers] };
  if (existing.score_version !== scoreVersion) return { action: 'rescore', why: 'score_version' };
  return { action: 'skip', why: 'current' };
}

// Backup retries for one run (plan 'backup_retry', config.mjs BACKUP_RETRY_MAX_PER_RUN). Per
// layer the primary is 'unknown' until the first retried parcel needing that layer comes back
// (the probe; parcels needing the same layer wait for it, so a primary that is still down costs
// one parcel), then 'up' (the layer was measured from its primary) or 'down' (still on the backup,
// or failed): no further parcel is admitted for a layer that is down. A parcel with several backup
// layers is admitted while any of them is not down. At most `max` parcels are admitted per run.
//   const t = await gate.admit(pid, layers)  -> { ok: true, layers } | { ok: false, why: 'backup_primary_down' | 'backup_cap' }
//   gate.settle(t, newLayers)                -> newLayers: the parcel's written layer statuses, or null (not written: unknown)
export function backupRetryGate({ max = BACKUP_RETRY_MAX_PER_RUN } = {}) {
  const state = {}; // layer -> 'up' | 'down' | { promise, resolve } (probe in flight)
  const stats = { cap: max, planned: 0, plannedByLayer: {}, recovered: 0, recoveredByLayer: {}, stillBackup: 0, stillBackupByLayer: {}, notWritten: 0, skippedPrimaryDown: 0, skippedCap: 0, primary: {}, downAt: {} };
  const pending = l => state[l] && typeof state[l] === 'object';
  return {
    stats,
    async admit(pid, layers) {
      for (;;) {
        const wait = layers.find(pending);
        if (!wait) break;
        await state[wait].promise;
      }
      const open = layers.filter(l => state[l] !== 'down');
      if (!open.length) { stats.skippedPrimaryDown++; return { ok: false, why: 'backup_primary_down' }; }
      if (stats.planned >= max) { stats.skippedCap++; return { ok: false, why: 'backup_cap' }; }
      stats.planned++;
      const probes = [];
      for (const l of layers) {
        bump(stats.plannedByLayer, l);
        if (state[l] === undefined) { let resolve; const promise = new Promise(r => { resolve = r; }); state[l] = { promise, resolve }; probes.push(l); }
      }
      return { ok: true, pid, layers: [...layers], probes };
    },
    settle(ticket, newLayers) {
      if (!ticket?.ok || ticket.settled) return;
      ticket.settled = true;
      if (!newLayers) stats.notWritten++;
      let recovered = false, still = false;
      for (const l of ticket.layers) {
        const n = newLayers?.[l];
        const verdict = !n ? null : (n.status === 'unavailable' || n.status === 'timeout' || Number(n.backup) === 1) ? 'down' : 'up';
        if (verdict === 'up') { recovered = true; bump(stats.recoveredByLayer, l); }
        if (verdict === 'down') { still = true; bump(stats.stillBackupByLayer, l); }
        const probe = pending(l) && ticket.probes.includes(l) ? state[l] : null;
        // Unknown (not written): a probe hands the layer back for the next parcel to probe.
        if (verdict) { if (verdict === 'down' && state[l] !== 'down') stats.downAt[l] = ticket.pid; state[l] = verdict; stats.primary[l] = verdict; }
        else if (probe) delete state[l];
        probe?.resolve();
      }
      if (recovered) stats.recovered++;
      if (still) stats.stillBackup++;
    }
  };
}

// Run notes for the backup retries (gate stats, plus the backup layers stored before the run).
export function backupRetryNotes(s, storedCounts = {}) {
  const notes = [];
  const list = o => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ');
  const stored = Object.values(storedCounts).reduce((a, b) => a + b, 0);
  if (!stored && !s.planned) return notes;
  if (s.planned) notes.push(`${s.planned} parcels planned to retry backup data (layers: ${list(s.plannedByLayer)}); ${s.recovered} back on the primary source, ${s.stillBackup} still on a backup`);
  for (const [l, pid] of Object.entries(s.downAt)) notes.push(`backup retry: primary for ${l} still down (parcel ${pid}); no more ${l} retries this run`);
  if (s.skippedPrimaryDown) notes.push(`${s.skippedPrimaryDown} parcels left on backup data (primary still down)`);
  if (s.skippedCap) notes.push(`${s.skippedCap} parcels left on backup data (backup retry cap ${s.cap} reached; the next run carries on)`);
  return notes;
}

// The run. options: parseArgs() output plus { db (an open index db), log, fetchImpl, now }.
export async function runIndex(options) {
  const county = COUNTIES[options.county];
  const log = options.log || (line => console.error(line));
  // The local data store (options.store: a folder, or an open store in tests); --live: none.
  const ownsStore = options.store && !options.live && typeof options.store !== 'object';
  const store = options.store && !options.live ? (ownsStore ? openStore(join(options.store, `${options.county}.sqlite`)) : options.store) : null;
  const storeStats = newStoreStats();
  // Failed county-host store layers (filled after the store refresh): no per-parcel live queries.
  const noLive = new Map();
  const runtime = installRuntime({
    fetchImpl: options.fetchImpl || globalThis.fetch, cache: options.cache !== false, pausedHosts: options.pausedHosts || [],
    intercept: store ? live => storeFetch(store, live, { stats: storeStats, noLive }) : undefined,
    ...(options.hostIntervals ? { intervals: options.hostIntervals } : {}),
    ...(options.hostBudgets ? { budgets: options.hostBudgets } : {}),
    ...(options.skipHosts ? { skipHosts: options.skipHosts } : {}),
    ...(options.defaultHostBudget ? { defaultBudget: options.defaultHostBudget } : {})
  });
  // The first STOP_RUN_HOSTS host the guard has stopped, as a stop reason; null while none is.
  const stopRunHosts = (options.stopRunHosts || STOP_RUN_HOSTS).map(h => String(h).toLowerCase());
  const hostStop = () => { const h = stopRunHosts.find(x => runtime.guard.stopped[x]); return h ? `${h} answered HTTP ${runtime.guard.stopped[h].status} (${runtime.guard.stopped[h].rule})` : null; };
  const checkHostStop = () => { const why = hostStop(); if (why) throw new RunStopped(why); };
  const db = options.db && typeof options.db === 'object' ? options.db : openIndexDb(options.db);
  const ownsDb = !(options.db && typeof options.db === 'object');
  const clock = options.now || (() => new Date().toISOString());
  const started = clock();
  const rules = rulesFor(options.county);
  const inputsVersion = inputsKey(rules);
  const C = loadScoreCore();
  const scoreVersion = String(C.SCORE_RULES_VERSION);
  const shardLabel = options.shard ? `${options.shard.index}/${options.shard.count}` : null;
  const runId = `${started.replace(/\.\d+Z$/, 'Z')}-${options.county}${shardLabel ? `-${options.shard.index}of${options.shard.count}` : ''}`;
  db.startRun({ runId, county: options.county, shard: shardLabel, mode: options.mode, startedAt: started, gitSha: options.gitSha || gitSha(), scoreVersion, rulesJson: JSON.stringify({ ...rules, rules_key: rulesKey(rules), inputs_version: inputsVersion, data_store: store ? 'local' : 'live' }), minAcres: INCLUDE_MIN_ACRES });

  const includedIds = new Set();
  const backupGate = backupRetryGate({ max: options.backupRetryMax ?? BACKUP_RETRY_MAX_PER_RUN });
  let backupStored = new Map(), backupBefore = {};
  const stats = { backupRetry: null, store: null, pulled: 0, included: 0, scored: 0, rescored: 0, skipped: 0, deferred: 0, partial: 0, failed: 0, removed: 0, excluded: {}, layerFailures: {}, layerStatus: {}, plans: {}, perParcel: [], inputsMismatch: 0, includedByReason: {} };
  const deadline = options.maxMinutes ? Date.now() + options.maxMinutes * 60000 : Infinity;
  let stopReason = null;
  const onSignal = () => { stopReason = 'signal'; log('Stopping after the parcels in flight…'); };
  process.once('SIGINT', onSignal);
  // options.api: tests answer the in-process calls from recorded fixtures.
  const api = options.api || makeApi();
  const t0 = Date.now();
  let status = 'succeeded', notes = [], pullIncomplete = false, cityLimitsOk = false;
  // Whether this run's local active set is the county's whole included set (local_removal_checks;
  // pipeline/push-d1.mjs reconciles D1 against it). Only set by the removal marking below.
  let removal = { complete: false, activeCount: null, reason: 'removal marking did not run' };
  // Records the run once (index_runs, meta), restores the runtime and closes what the run opened.
  // Called at the end of the run, or by handleFatal (crash: the error) when the process is about
  // to exit on an uncaught exception, so the parcels written so far and the run row are kept.
  let result = null;
  function finish(crash) {
    if (result) return result;
    if (crash) { status = 'failed'; notes.push(`crashed: ${String(crash?.message || crash).slice(0, 300)}`); }
    process.removeListener('SIGINT', onSignal);
    stats.hosts = runtime.guard.report();
    try { stats.backupRetry = { ...backupGate.stats, storedBefore: backupBefore, remaining: db.backupCounts(options.county) }; } catch { stats.backupRetry = { ...backupGate.stats, storedBefore: backupBefore }; }
    if (store) { try { stats.store = { ...(stats.store || {}), interceptor: storeStats, tiles: store.tileStats() }; } catch { /* store closed */ } }
    for (const [host, h] of Object.entries(stats.hosts.stopped)) notes.push(`${host} answered with a ${h.status} challenge; no further requests sent to it this run`);
    for (const [host, n] of Object.entries(stats.hosts.refused)) if (!stats.hosts.stopped[host]) notes.push(`${n} requests to ${host} not sent (${NEVER_FETCH_HOSTS.includes(host) ? 'link-only host' : stats.hosts.paused.includes(host) ? 'paused host' : 'request budget'})`);
    const finished = clock();
    try {
      db.recordRemovalCheck({ runId, county: options.county, now: finished, ...(status === 'succeeded' ? removal : { complete: false, activeCount: null, reason: `run ${status}` }) });
      db.finishRun({ runId, status, finishedAt: finished, pulled: stats.pulled, included: stats.included, scored: stats.scored + stats.rescored, partial: stats.partial, removed: stats.removed, excluded: stats.excluded, layerFailures: stats.layerFailures, notes: notes.join('; ') || null });
      if (status !== 'failed') db.setMeta(`county:${options.county}`, { runId, status, finishedAt: finished, included: stats.included, scored: stats.scored }, finished);
    } catch (error) { log(`could not record the run in index_runs: ${error?.message || error}`); }
    stats.wallMs = Date.now() - t0;
    stats.totalRequests = runtime.counter.requests + stats.perParcel.reduce((s, p) => s + p.requests, 0);
    stats.bulkRequests = runtime.counter.requests;
    stats.cache = runtime.cache ? { hits: runtime.cache.hits, misses: runtime.cache.misses } : null;
    stats.writes = { ...db.writes };
    runtime.restore();
    if (ownsDb) { try { db.close(); } catch { /* closed */ } }
    if (ownsStore) { try { store.close(); } catch { /* closed */ } }
    result = { runId, status, notes, stats, summary: summarize(stats) };
    return result;
  }
  activeRuns.add(finish);
  try {
    // (0) The local data store: download what is missing or stale (never in rescore mode, which
    // reads stored inputs only).
    if (store && options.mode !== 'rescore') {
      const tStore = Date.now();
      const layers = await refreshStore(store, sourcesFor(county), { extentBbox: county.COUNTY_BBOX, fetchImpl: runtime.live, force: options.refreshStore, pausedHosts: options.pausedHosts || [], layerRetries: options.layerRetries, layerBackoffMs: options.layerBackoffMs, log });
      if (result) throw new Error('run ended by a fatal error');
      const sum = k => layers.reduce((a, l) => a + (l[k] || 0), 0);
      stats.store = { ms: Date.now() - tStore, downloaded: layers.filter(l => l.action === 'downloaded').length, fresh: layers.filter(l => l.action === 'fresh').length, failed: layers.filter(l => l.action === 'failed').map(l => `${l.id}: ${l.error}`), paused: layers.filter(l => l.action === 'paused').map(l => l.id), bytes: sum('bytes'), requests: sum('requests'), layers };
      log(`data store: ${stats.store.downloaded} downloaded, ${stats.store.fresh} fresh, ${stats.store.failed.length} failed, ${stats.store.paused.length} paused (${Math.round(stats.store.ms / 1000)} s, ${(stats.store.bytes / 1e6).toFixed(1)} MB)`);
      for (const line of storeFailureNotes(layers, { noLive, noLiveHosts: options.noLiveHosts || NO_LIVE_FALLBACK_HOSTS, previous: db.previousStoreRun?.(options.county, runId) })) { notes.push(line); log(line); }
      checkHostStop();
    }
    // (1) Attributes.
    let rows;
    if (options.ids?.length) rows = (await county.pullAttributesById?.(options.ids)) ?? (await county.pullAttributes()).filter(r => options.ids.includes(r.pid));
    else rows = await county.pullAttributes({ onPage: ({ offset }) => { if (offset % 20000 === 0) log(`assessor rows from ${offset}`); } });
    if (result) throw new Error('run ended by a fatal error');
    checkHostStop();
    stats.pulled = rows.length;
    log(`${rows.length} assessor rows (${Math.round((Date.now() - t0) / 1000)} s)`);
    // (2) Overlays, once. A failed city-limits layer keeps parcels with in_city NULL.
    let cityLimits = null, publicLand = null;
    try { cityLimits = await county.fetchCityLimits(); } catch (error) { notes.push(`city limits unavailable: ${error.message}`); log(`city limits unavailable: ${error.message}`); }
    try { publicLand = await county.fetchPublicLand(cityLimits?.countyBbox || county.COUNTY_BBOX); } catch (error) { notes.push(`PAD-US Fee unavailable: ${error.message}`); log(`PAD-US Fee unavailable: ${error.message}`); }
    checkHostStop();
    const now = clock();
    cityLimitsOk = Boolean(cityLimits);
    // Parcels with a stored backup answer (the local index copy; nothing asked of D1).
    if (!['rescore', 'pull_only'].includes(options.mode)) { backupStored = db.backupLayers(options.county); backupBefore = db.backupCounts(options.county); }
    const cityLayer = cityLimits ? { status: 'ok', source: county.LABELS.cityLimits } : { status: 'unavailable', source: county.LABELS.cityLimits, error: 'city-limits layer failed; acreage test only' };

    // (3) Rule, in id-hash order (a --limit sample spreads over the county; shards split by it).
    let order = rows.filter(r => !options.shard || shardOf(r.pid, options.shard.count) === options.shard.index);
    order.sort((a, b) => Buffer.compare(idHash(a.pid), idHash(b.pid)));
    const candidates = [];
    for (const r of order) {
      const pre = preExclusion({ id: r.pid, codeReason: county.codeExclusion(r) });
      if (pre) { bump(stats.excluded, pre.excluded); continue; }
      if (!needsOutline({ acres: r.acreage, improved: r.improved })) { bump(stats.excluded, smallWithoutOutline(r)); continue; }
      candidates.push(r);
    }
    log(`${candidates.length} candidates need an outline`);

    async function* included() {
      let next = null;
      const fetchBatch = i => county.fetchOutlines(candidates.slice(i, i + OUTLINE_BATCH).map(r => r.pid));
      for (let i = 0; i < candidates.length; i += OUTLINE_BATCH) {
        let outlines;
        try { outlines = await (next || fetchBatch(i)); } catch (error) { outlines = null; next = null; notes.push(`outlines unavailable for ${Math.min(OUTLINE_BATCH, candidates.length - i)} parcels: ${error.message}`); }
        next = i + OUTLINE_BATCH < candidates.length ? fetchBatch(i + OUTLINE_BATCH) : null;
        next?.catch(() => {});
        // A failed outline batch: those parcels are not decided this run (stored rows stay as
        // they are, and nothing is marked removed).
        if (!outlines) { pullIncomplete = true; bump(stats.excluded, 'outline_unavailable', Math.min(OUTLINE_BATCH, candidates.length - i)); continue; }
        if (i && i % 5000 === 0) log(`rule applied to ${i} of ${candidates.length} candidates (${Math.round((Date.now() - t0) / 1000)} s)`);
        for (const r of candidates.slice(i, i + OUTLINE_BATCH)) {
          const bulk = outlines.get(r.pid);
          const parcel = bulk ? parcelSamples(bulk.geometry) : null;
          const { acres } = bulk ? await headlineAcres(bulk) : { acres: r.acreage };
          const city = parcel && cityLimits ? county.cityOf(parcel, cityLimits) : null;
          const pub = parcel && publicLand ? county.publicLandOf(parcel, publicLand) : null;
          const d = decide({ id: r.pid, codeReason: null, hasGeometry: Boolean(parcel), acres, inCity: city ? city.inCity : null, improved: r.improved, publicLand: pub, publicHint: county.publicHint(r) });
          if (!d.included) { bump(stats.excluded, d.reason); continue; }
          yield { pid: r.pid, row: r, bulk, reason: d.reason, inCity: city ? city.inCity : null, cityName: city?.cityName ?? null, acres, sourceHash: sourceHash({ pid: r.pid, row: r, geometry: bulk.geometry }), cityLayer };
        }
      }
    }

    // (4-5) Score with a small worker pool.
    const iterator = included();
    let handed = 0;
    // A host's request budget used up: no new parcels (the refused calls would only fall back to
    // backups or come back short while every layer reads 'ok'); the next run carries on.
    const budgetStop = () => { const s = runtime.guard.spent?.(); return s ? `budget: ${s.host} used its ${s.budget} requests` : null; };
    const take = async () => {
      if (!stopReason) { const why = hostStop() || budgetStop(); if (why) stopReason = why; }
      if (result || stopReason || handed >= options.limit) return null;
      if (Date.now() > deadline) { stopReason = 'time_budget'; return null; }
      const n = await iterator.next();
      if (n.done) return null;
      handed++;
      return n.value;
    };
    const worker = async () => {
      for (let cand = await take(); cand; cand = await take()) {
        stats.included++;
        includedIds.add(cand.pid);
        const existing = db.getParcel(options.county, cand.pid);
        const inputsRow = existing ? db.getInputs(options.county, cand.pid) : null;
        const planOptions = { sourceHash: cand.sourceHash, inputsVersion, scoreVersion, now, force: options.force };
        let p = options.mode === 'rescore' ? (inputsRow ? { action: 'rescore', why: 'mode' } : { action: 'skip', why: 'no stored inputs' })
          : plan(existing, inputsRow, { ...planOptions, backupLayers: backupStored.get(cand.pid) });
        // A backup retry only while the layer's primary is not known to be down and under the cap.
        let backupTicket = null;
        if (p.why === 'backup_retry' && options.mode !== 'pull_only') {
          backupTicket = await backupGate.admit(cand.pid, p.layers);
          if (!backupTicket.ok) {
            const fallback = plan(existing, inputsRow, planOptions);
            p = fallback.action === 'skip' ? { action: 'skip', why: backupTicket.why } : fallback;
            backupTicket = null;
          }
        }
        bump(stats.plans, `${p.action}:${p.why}`);
        if (options.mode === 'pull_only') { bump(stats.includedByReason, cand.reason); continue; }
        bump(stats.includedByReason, cand.reason);
        if (p.action === 'skip') { stats.skipped++; continue; }
        if (p.action === 'rescore') {
          const { last, sections } = rehydrateInputs(JSON.parse(inputsRow.inputs_json));
          db.updateScore(options.county, cand.pid, scoreColumns(scoreOf(last, sections)), clock(), runId);
          stats.rescored++;
          continue;
        }
        const counter = newCounter();
        const tStart = Date.now();
        let out;
        try {
          out = await requestScope.run(counter, () => scoreParcel(cand, { api, where: county.WHERE, county: options.county, state: county.STATE, labels: county.LABELS, now: clock(), runId, inputsVersion, assembleOptions: options.assembleOptions }));
        } catch (error) {
          stats.failed++;
          backupGate.settle(backupTicket, null);
          log(`${cand.pid}: pipeline error ${error?.stack || error}`);
          out = await failedParcel(cand, error, { county: options.county, state: county.STATE, labels: county.LABELS, now: clock(), runId });
        }
        const ms = Date.now() - tStart;
        // A request this parcel needed was refused for budget: its answers are not all measured,
        // so nothing is written. The stored row (if any) stays as it was and the next run plans
        // the parcel again (new, rules_version, ...), with the budget fresh.
        if (counter.budgetRefused) {
          backupGate.settle(backupTicket, null);
          stats.deferred++;
          stats.perParcel.push({ pid: cand.pid, ms, requests: counter.requests, local: counter.local, byHost: counter.byHost, reason: cand.reason, deferred: true, budgetRefused: { ...counter.budgetRefusedByHost } });
          log(`${cand.pid} ${cand.reason} not written: ${Object.entries(counter.budgetRefusedByHost).map(([h, n]) => `${n} requests to ${h}`).join(', ')} refused for budget (${ms} ms)`);
          continue;
        }
        const unavailable = markStoreUnavailable(out, counter.storeUnavailable);
        if (unavailable.length) bump(stats, 'storeUnavailableParcels');
        try { db.writeParcel({ row: out.row, layers: out.layers, shape: out.shape, inputs: out.inputs, inputsVersion, now: clock(), runId }); }
        finally { backupGate.settle(backupTicket, out.layers); }
        stats.scored++;
        if (out.row.layers_missing) stats.partial++;
        if (out.inputsMatch === false) stats.inputsMismatch++;
        for (const [layer, l] of Object.entries(out.layers)) {
          bump(stats.layerStatus, `${layer}:${l.status}`);
          if (l.status === 'unavailable' || l.status === 'timeout') bump(stats.layerFailures, layer);
        }
        stats.perParcel.push({ pid: cand.pid, ms, requests: counter.requests, local: counter.local, fallthrough: counter.fallthrough, fallthroughReasons: counter.fallthroughReasons, rateLimited: counter.rateLimited, byHost: counter.byHost, reason: cand.reason, score: out.row.score, rating: out.row.score_rating, missing: out.row.layers_missing, attempts: out.attempts });
        log(`${cand.pid} ${cand.reason} ${out.row.acres?.toFixed?.(2)} ac -> ${out.row.score == null ? 'not scored' : out.row.score.toFixed(1)} ${out.row.score_rating} (${ms} ms, ${counter.requests} requests${out.row.layers_missing ? `, missing ${out.row.layers_missing}` : ''})`);
      }
    };
    await Promise.all(Array.from({ length: options.concurrency }, worker));
    if (stopReason) { status = 'stopped'; notes.push(`stopped: ${stopReason}`); }
    else if (Number.isFinite(options.limit) || options.ids?.length || options.shard) { status = 'partial'; notes.push(Number.isFinite(options.limit) ? `limit ${options.limit}` : options.ids?.length ? 'id list' : `shard ${shardLabel}`); }
    if (stats.failed) notes.push(`${stats.failed} parcels hit a pipeline error`);
    if (stats.storeUnavailableParcels) notes.push(`${stats.storeUnavailableParcels} parcels written with a layer missing: ${storeStats.unavailable} queries to failed county-host store layers answered as unavailable, not sent live`);
    for (const line of backupRetryNotes(backupGate.stats, backupBefore)) { notes.push(line); log(line); }
    if (stats.deferred) notes.push(`${stats.deferred} parcels not written (a request they needed was refused for budget; the next run scores them)`);

    // Removal marking: only a complete, unsharded full pull, and never after a short pull.
    if (status === 'succeeded' && ['full', 'pull_only'].includes(options.mode) && !pullIncomplete && cityLimitsOk) {
      const previous = db.lastRun(options.county);
      if (previous?.pulled_count && stats.pulled < 0.9 * previous.pulled_count) { notes.push(`pull ${stats.pulled} < 90% of previous ${previous.pulled_count}: nothing marked removed`); removal.reason = 'pull under 90% of the previous run'; }
      else {
        const gone = db.activeIds(options.county).filter(id => !includedIds.has(id));
        stats.removed = gone.length;
        if (gone.length) db.markRemoved(options.county, gone, clock());
        // Complete only when every included parcel is active here (none deferred for budget, and
        // not a pull_only run over a file that never scored them).
        const active = new Set(db.activeIds(options.county));
        const missing = [...includedIds].filter(id => !active.has(id)).length;
        removal = missing ? { complete: false, activeCount: active.size, reason: `${missing} included parcels not active in the local index` } : { complete: true, activeCount: active.size, reason: null };
      }
    }
  } catch (error) {
    if (error instanceof RunStopped) {
      status = 'stopped';
      notes.push(`stopped: ${error.message}`);
      log(`run stopped: ${error.message}`);
    } else {
      status = 'failed';
      // 500: room for queryJson's answer description (status, type, size, first 200 characters).
      notes.push(String(error?.message || error).slice(0, 500));
      log(`run failed: ${error?.stack || error}`);
    }
  } finally {
    activeRuns.delete(finish);
    finish();
  }
  return result;
}

// The run notes for the store layers that failed to download, and the noLive entries for the
// interceptor. A failed layer on a noLiveHosts host (the county servers) gets no per-parcel live
// queries this run: they are answered as unavailable and the parcels are redone next run. Any
// other failed layer's queries go live, as before. A layer that also failed in the previous run
// that refreshed the store (index_runs notes) is called out as a repeat failure.
//   layers: refreshStore results; previous: { run_id, notes } or null.
export function storeFailureNotes(layers, { noLive = new Map(), noLiveHosts = NO_LIVE_FALLBACK_HOSTS, previous = null } = {}) {
  const failed = layers.filter(l => l.action === 'failed');
  if (!failed.length) return [];
  const hosts = new Set(noLiveHosts.map(h => String(h).toLowerCase()));
  const hostOf = l => String(l.host || (l.url ? new URL(l.url).host : '')).toLowerCase();
  const county = failed.filter(l => hosts.has(hostOf(l)));
  const other = failed.filter(l => !hosts.has(hostOf(l)));
  for (const l of county) if (l.url) noLive.set(normalizeUrl(l.url), { id: l.id, layer: l.layer ?? null });
  const ids = list => [...new Set(list.map(l => l.id))].join(', ');
  const notes = [`data store: ${failed.length} layers failed to download: ${ids(failed)}`];
  if (county.length) notes.push(`data store: county-host layers not asked live this run (parcel queries answered as unavailable, the parcels redone next run): ${ids(county)}`);
  if (other.length) notes.push(`data store: their queries go live: ${ids(other)}`);
  // Repeat: listed in the previous store run's notes, or (runs recorded before this note had ids)
  // the store's own record of that layer's last download attempt (store.markFailed).
  const before = new Set(previousStoreFailures(previous?.notes));
  const repeated = [...new Set(failed.filter(l => before.has(l.id) || l.previousError).map(l => l.id))];
  if (repeated.length) notes.push(`data store: REPEAT FAILURE, failed to download on 2 consecutive runs${previous?.run_id ? ` (previous run ${previous.run_id})` : ''}: ${repeated.join(', ')}`);
  return notes;
}

// The layer ids a run's notes list as failed to download (storeFailureNotes' first note).
export function previousStoreFailures(notes) {
  const m = String(notes || '').match(/data store: \d+ layers failed to download: ([a-z0-9-]+(?:, [a-z0-9-]+)*)/);
  return m ? m[1].split(', ') : [];
}

// The runs in progress, each as its finish(crash) function (handleFatal calls them).
const activeRuns = new Set();
export function crashActiveRuns(error) {
  const results = [];
  for (const finish of [...activeRuns]) { activeRuns.delete(finish); try { results.push(finish(error)); } catch (e) { console.error(`could not record the run: ${e?.stack || e}`); } }
  return results;
}

export function summarize(stats) {
  const ms = stats.perParcel.map(p => p.ms), req = stats.perParcel.map(p => p.requests), loc = stats.perParcel.map(p => p.local || 0);
  const n = stats.perParcel.length;
  const rate = Object.fromEntries(Object.entries(stats.layerFailures).map(([k, v]) => [k, `${v}/${n}`]));
  return {
    parcels: n, wallSeconds: Math.round((stats.wallMs || 0) / 1000),
    perParcelMs: { median: quantile(ms, 0.5), p90: quantile(ms, 0.9), max: n ? Math.max(...ms) : null, mean: n ? Math.round(ms.reduce((a, b) => a + b, 0) / n) : null },
    requestsPerParcel: { median: quantile(req, 0.5), p90: quantile(req, 0.9), max: n ? Math.max(...req) : null, mean: n ? Math.round(req.reduce((a, b) => a + b, 0) / n * 10) / 10 : null },
    localAnswersPerParcel: { median: quantile(loc, 0.5), mean: n ? Math.round(loc.reduce((a, b) => a + b, 0) / n * 10) / 10 : null },
    liveByHostPerParcel: n ? Object.fromEntries(Object.entries(stats.perParcel.reduce((o, p) => { for (const [h, c] of Object.entries(p.byHost || {})) o[h] = (o[h] || 0) + c; return o; }, {})).map(([h, c]) => [h, Math.round(c / n * 10) / 10])) : {},
    throughputPerHour: n && stats.wallMs ? Math.round(n / (stats.wallMs / 3600000)) : null,
    layerFailureRates: rate, included: stats.includedByReason, excluded: stats.excluded, plans: stats.plans,
    ...(stats.deferred ? { deferred: stats.deferred } : {}),
    ...(stats.backupRetry ? { backupRetry: backupRetrySummary(stats.backupRetry) } : {})
  };
}

// The backup-retry counts for the run summary (and the workflow's artifact): parcels planned,
// recovered and still on a backup, and the stored backup layers per layer before and after.
export function backupRetrySummary(b) {
  return { planned: b.planned, plannedByLayer: b.plannedByLayer, recovered: b.recovered, stillBackup: b.stillBackup, skippedPrimaryDown: b.skippedPrimaryDown, skippedCap: b.skippedCap, cap: b.cap, primary: b.primary, storedBefore: b.storedBefore || {}, remaining: b.remaining ?? null };
}

// The run summary the workflow saves (stdout, run-summary/build.json).
export function summaryLine(result) {
  return JSON.stringify({ runId: result.runId, status: result.status, notes: result.notes, ...result.summary, writes: result.stats?.writes, cache: result.stats?.cache, bulkRequests: result.stats?.bulkRequests, inputsMismatch: result.stats?.inputsMismatch, hosts: result.stats?.hosts, store: result.stats?.store && { ...result.stats.store, layers: undefined }, ...(result.error ? { error: result.error } : {}) }, null, 2);
}

function writeSummaries(result, options, out) {
  if (options.summary) { mkdirSync(dirname(options.summary), { recursive: true }); writeFileSync(options.summary, JSON.stringify(result, null, 2)); }
  out(`${summaryLine(result)}\n`);
}

// Process-level safety net (uncaughtException / unhandledRejection): logs the error, records the
// run as failed in index_runs (parcels already written stay; the SQLite files are closed cleanly
// so the workflow can save them), writes the run summary with the error and exits non-zero.
let fatalSeen = false;
export function handleFatal(error, { kind = 'uncaughtException', options = {}, quiet = null, exit = code => process.exit(code), out = text => writeSync(1, text), log = line => console.error(line) } = {}) {
  if (fatalSeen) { log(`${kind} while handling an earlier one: ${error?.stack || error}`); exit(1); return; }
  fatalSeen = true;
  quiet?.restore();
  log(`fatal ${kind}: ${error?.stack || error}`);
  const message = `${kind}: ${String(error?.message || error).slice(0, 300)}`;
  let result = crashActiveRuns(error)[0];
  if (!result) result = { runId: null, status: 'failed', notes: [`crashed outside a run: ${message}`], stats: null, summary: null };
  result.error = message;
  if (quiet) result.upstream = { hosts: quiet.hosts, handlerWarnings: quiet.warnings };
  try { writeSummaries(result, options, out); } catch (e) { log(`could not write the run summary: ${e?.stack || e}`); }
  exit(1);
  return result;
}
export function resetFatalForTests() { fatalSeen = false; }

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.allowPaused) options.pausedHosts = [...PAUSED_HOSTS];
  if (!options.live && !options.store) options.store = STORE_DIR;
  const quiet = quietHandlerLogs({ verbose: options.verbose });
  process.on('uncaughtException', error => handleFatal(error, { kind: 'uncaughtException', options, quiet }));
  process.on('unhandledRejection', error => handleFatal(error, { kind: 'unhandledRejection', options, quiet }));
  let result;
  try { result = await runIndex(options); } finally { quiet.restore(); }
  result.upstream = { hosts: quiet.hosts, handlerWarnings: quiet.warnings };
  writeSummaries(result, options, text => process.stdout.write(text));
  if (result.status === 'failed') process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch(error => { console.error(error?.stack || error); process.exitCode = 1; });
