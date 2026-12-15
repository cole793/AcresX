// Backup retries (pipeline/build-index.mjs plan 'backup_retry', backupRetryGate): a normal index
// run re-scores parcels whose stored layers came from a backup source (parcel_layers.backup = 1)
// once the primary answers again. The full Spokane runs are in test/index-pipeline.test.js; these
// cover plan(), the gate (probe, primary down, cap), the notes and the county-scoped lookup the
// run reads from the local index copy (Kootenai as well as Spokane). Offline: no fetch at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, backupRetryGate, backupRetryNotes, backupRetrySummary } from '../pipeline/build-index.mjs';
import { openIndexDb } from '../pipeline/db.mjs';
import { BACKUP_RETRY_MAX_PER_RUN } from '../pipeline/config.mjs';

const ISO = '2026-12-12T08:00:00.000Z';
const base = { source_hash: 'h', score_version: '1', scored_at: ISO, layers_missing: null, index_status: 'active' };
const opts = { sourceHash: 'h', inputsVersion: 'v', scoreVersion: '1', now: ISO };
const inputs = { inputs_version: 'v' };

test('BACKUP_RETRY_MAX_PER_RUN is 5,000', () => { assert.equal(BACKUP_RETRY_MAX_PER_RUN, 5000); });

test('plan(): backup layers -> score:backup_retry, after the other refresh reasons', () => {
  assert.deepEqual(plan(base, inputs, { ...opts, backupLayers: ['land'] }), { action: 'score', why: 'backup_retry', layers: ['land'] });
  assert.deepEqual(plan(base, inputs, { ...opts, backupLayers: [] }), { action: 'skip', why: 'current' });
  assert.deepEqual(plan(base, inputs, opts), { action: 'skip', why: 'current' });
  // Every earlier reason wins (they score the parcel anyway, with no gate).
  assert.equal(plan({ ...base, layers_missing: 'flood' }, inputs, { ...opts, backupLayers: ['land'] }).why, 'layer_retry');
  assert.equal(plan({ ...base, source_hash: 'x' }, inputs, { ...opts, backupLayers: ['land'] }).why, 'source_changed');
  assert.equal(plan({ ...base, scored_at: '2026-01-01T00:00:00Z' }, inputs, { ...opts, backupLayers: ['land'] }).why, 'age');
  assert.equal(plan(base, inputs, { ...opts, force: true, backupLayers: ['land'] }).why, 'forced');
  // Over a newer score version: the retry scores it in full (the score comes with it).
  assert.equal(plan({ ...base, score_version: '0' }, inputs, { ...opts, backupLayers: ['flood'] }).why, 'backup_retry');
});

const measured = { land: { status: 'ok', backup: 0 }, flood: { status: 'ok', backup: 0 } };
const onBackup = { land: { status: 'ok', backup: 1 }, flood: { status: 'ok', backup: 1 } };

test('gate: the first parcel per layer is the probe; the others wait for it, then go ahead when the primary is up', async () => {
  const gate = backupRetryGate({ max: 10 });
  const a = await gate.admit('A', ['land']);
  assert.equal(a.ok, true);
  assert.deepEqual(a.probes, ['land']);
  let bDone = false;
  const b = gate.admit('B', ['land']).then(t => { bDone = true; return t; });
  await new Promise(r => setImmediate(r));
  assert.equal(bDone, false, 'B waits for the probe');
  gate.settle(a, measured);
  const tb = await b;
  assert.equal(tb.ok, true);
  assert.deepEqual(tb.probes, []);
  gate.settle(tb, measured);
  assert.deepEqual(gate.stats.primary, { land: 'up' });
  assert.equal(gate.stats.recovered, 2);
});

test('gate: the probe still on a backup (or failed) -> the layer is down, no more parcels for it this run', async () => {
  for (const result of [onBackup, { land: { status: 'unavailable', backup: null } }, { land: { status: 'timeout' } }]) {
    const gate = backupRetryGate({ max: 10 });
    const a = await gate.admit('A', ['land']);
    const waiting = [gate.admit('B', ['land']), gate.admit('C', ['land'])];
    gate.settle(a, result);
    for (const t of await Promise.all(waiting)) assert.deepEqual(t, { ok: false, why: 'backup_primary_down' });
    assert.deepEqual(await gate.admit('D', ['land']), { ok: false, why: 'backup_primary_down' });
    assert.equal(gate.stats.planned, 1);
    assert.equal(gate.stats.skippedPrimaryDown, 3);
    assert.deepEqual(gate.stats.downAt, { land: 'A' });
    // Another layer is decided on its own.
    const f = await gate.admit('E', ['flood']);
    assert.equal(f.ok, true);
    // A parcel with both is admitted while one of them is not down.
    gate.settle(f, measured);
    const both = await gate.admit('F', ['land', 'flood']);
    assert.equal(both.ok, true);
  }
});

test('gate: a primary that goes down after a good probe stops further retries', async () => {
  const gate = backupRetryGate({ max: 10 });
  gate.settle(await gate.admit('A', ['flood']), measured);
  gate.settle(await gate.admit('B', ['flood']), onBackup);
  assert.deepEqual(await gate.admit('C', ['flood']), { ok: false, why: 'backup_primary_down' });
  assert.deepEqual(gate.stats.primary, { flood: 'down' });
  assert.deepEqual(gate.stats.downAt, { flood: 'B' });
});

test('gate: a probe that was not written (budget refusal, pipeline error) hands the probe to the next parcel', async () => {
  const gate = backupRetryGate({ max: 10 });
  const a = await gate.admit('A', ['land']);
  const b = gate.admit('B', ['land']);
  gate.settle(a, null);
  const tb = await b;
  assert.equal(tb.ok, true);
  assert.deepEqual(tb.probes, ['land'], 'B is the new probe');
  assert.equal(gate.stats.notWritten, 1);
  gate.settle(tb, onBackup);
  assert.deepEqual(await gate.admit('C', ['land']), { ok: false, why: 'backup_primary_down' });
  // settle is idempotent and ignores refused tickets.
  gate.settle(tb, measured); gate.settle({ ok: false }, measured);
  assert.deepEqual(gate.stats.primary, { land: 'down' });
});

test('gate: the cap counts admitted parcels', async () => {
  const gate = backupRetryGate({ max: 2 });
  for (const pid of ['A', 'B']) { const t = await gate.admit(pid, ['land']); assert.equal(t.ok, true); gate.settle(t, measured); }
  assert.deepEqual(await gate.admit('C', ['land']), { ok: false, why: 'backup_cap' });
  assert.equal(gate.stats.skippedCap, 1);
  assert.deepEqual(gate.stats.plannedByLayer, { land: 2 });
});

test('notes and summary', () => {
  const s = { cap: 5000, planned: 3, plannedByLayer: { land: 3, flood: 1 }, recovered: 2, stillBackup: 1, skippedPrimaryDown: 4, skippedCap: 0, primary: { land: 'down', flood: 'up' }, downAt: { land: 'X1' } };
  assert.deepEqual(backupRetryNotes(s, { land: 7, flood: 1 }), [
    '3 parcels planned to retry backup data (layers: land 3, flood 1); 2 back on the primary source, 1 still on a backup',
    'backup retry: primary for land still down (parcel X1); no more land retries this run',
    '4 parcels left on backup data (primary still down)'
  ]);
  assert.deepEqual(backupRetryNotes({ ...s, planned: 0, skippedPrimaryDown: 0, downAt: {} }, {}), []);
  const sum = backupRetrySummary({ ...s, storedBefore: { land: 7, flood: 1 }, remaining: { land: 5 } });
  assert.deepEqual(sum.remaining, { land: 5 });
  assert.equal(sum.planned, 3);
});

// The run reads the backup layers from the local index copy, per county: Kootenai and Spokane rows
// never mix, and a removed parcel is not retried.
test('db.backupLayers / backupCounts: per county, active parcels only (Kootenai and Spokane)', () => {
  const db = openIndexDb(':memory:');
  try {
    const row = (county, pid, status = 'active') => ({ county_key: county, parcel_id: pid, parcel_id_norm: pid, state: county === 'kootenai' ? 'ID' : 'WA', index_status: status, stale: 0, inclusion_reason: 'rural_acreage', lat: 47.7, lng: -116.8, acres: 10, source_hash: 'h', first_seen_at: ISO, pulled_at: ISO, scored_at: ISO, run_id: 'r' });
    const write = (county, pid, layers, status) => db.writeParcel({ row: row(county, pid, status), layers, now: ISO, runId: 'r' });
    write('kootenai', '0L8210010030', { land: { status: 'ok', backup: 1, source: 'Esri SSURGO copy' }, flood: { status: 'ok', backup: 1, source: 'Esri flood copy' }, wetlands: { status: 'ok' } });
    write('kootenai', '48N06W249000', { land: { status: 'ok', backup: 0 }, flood: { status: 'ok', backup: 1 } });
    write('kootenai', '51N03W196175', { land: { status: 'ok', backup: 0 } });
    write('kootenai', 'GONE', { land: { status: 'ok', backup: 1 } }, 'removed');
    write('spokane', '23123.9051', { land: { status: 'ok', backup: 1 } });
    assert.deepEqual([...db.backupLayers('kootenai')], [['0L8210010030', ['flood', 'land']], ['48N06W249000', ['flood']]]);
    assert.deepEqual(db.backupCounts('kootenai'), { flood: 2, land: 1 });
    assert.deepEqual([...db.backupLayers('spokane')], [['23123.9051', ['land']]]);
    assert.deepEqual(db.backupCounts('gallatin'), {});
  } finally { db.close(); }
});
