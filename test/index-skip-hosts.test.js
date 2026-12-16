// SKIP_HOSTS (pipeline/config.mjs): the index job does not ask the USFS tree-canopy service or the
// Overpass servers. These tests check that skipping them leaves every stored value, layer status
// and score as it was when they failed (Overpass failed on almost every request in run
// 48392678761), and that no layer is left failed (which would plan `layer_retry` every run).
// Offline: every request is answered by a stub; the skipped hosts are never reached.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SKIP_HOSTS, HOST_BUDGETS, HOST_BUDGET_DEFAULT } from '../pipeline/config.mjs';
import { politeFetch, hostGuard, HostRefused, newCounter, requestScope, installRuntime } from '../pipeline/runtime.mjs';
import { handlePowerIntelligence } from '../src/services/power-intelligence.js';
import { layerColumns, layerStatuses, trimInputs, layersMissing, scoreOf } from '../pipeline/columns.mjs';
import { sectionFailed, followupFailed } from '../pipeline/assemble.mjs';

const OVERPASS = ['overpass-api.de', 'overpass.private.coffee'];
const hostOf = input => new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url).host;
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('SKIP_HOSTS: tree canopy and both Overpass servers; the federal budgets', () => {
  assert.deepEqual([...SKIP_HOSTS].sort(), ['imagery.geoplatform.gov', 'overpass-api.de', 'overpass.private.coffee']);
  assert.equal(HOST_BUDGETS['elevation.nationalmap.gov'], 25000);
  assert.equal(HOST_BUDGETS['sdmdataaccess.sc.egov.usda.gov'], 24000);
  assert.equal(HOST_BUDGETS['epqs.nationalmap.gov'], 3000);
  assert.equal(HOST_BUDGETS['services5.arcgis.com'], 3000);
  assert.equal(HOST_BUDGET_DEFAULT, 20000);
});

test('a skipped host gets no request; it is not a refusal for budget, spends nothing and stops nothing', async () => {
  const sent = [];
  const guard = hostGuard({ budgets: {}, defaultBudget: 1 });
  const fetch = politeFetch(async input => { sent.push(hostOf(input)); return json({}); }, { guard });
  const counter = newCounter();
  await requestScope.run(counter, async () => {
    for (const host of SKIP_HOSTS) {
      for (let i = 0; i < 3; i++) await assert.rejects(fetch(`https://${host}/x`), err => err instanceof HostRefused && err.skipped === true && err.budget === false);
    }
  });
  assert.deepEqual(sent, []);
  assert.equal(guard.spent(), null, 'a budget of 1 is never spent by skipped requests');
  assert.equal(counter.requests, 0);
  assert.equal(counter.refused, 0);
  assert.equal(counter.budgetRefused, 0);
  assert.equal(counter.skipped, 9);
  const report = guard.report();
  assert.deepEqual(report.refused, {});
  assert.deepEqual(report.used, {});
  assert.equal(report.skipped['overpass-api.de'], 3);
});

// ---- Power: the Overpass lookup failing (as in run 48392678761) vs skipped.

const POINT = { lat: 47.4447, lon: -117.1152 };
const GEOMETRY = { type: 'Polygon', coordinates: [[[-117.117, 47.4437], [-117.113, 47.4437], [-117.113, 47.4457], [-117.117, 47.4457], [-117.117, 47.4437]]] };
// Every non-Overpass source answers: an Avista line ~700 ft east, a transmission line 1 mile north.
function otherSources(input) {
  const url = String(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (/DER_Hosting_Capacity/i.test(url)) return json({ features: [{ attributes: { OBJECTID: 1, FEEDER: 'TEST12F1', VOLTAGE: '13.2' }, geometry: { paths: [[[-117.110, 47.440], [-117.110, 47.450]]] } }] });
  if (/Transmission/i.test(url)) return json({ features: [{ attributes: { OBJECTID: 2, VOLTAGE: 115 }, geometry: { paths: [[[-117.13, 47.46], [-117.10, 47.46]]] } }] });
  return json({ features: [] });
}
// Overpass "failing": the request hangs until the route's cap cancels it (the run's failures were
// the 1.5 s cap), or it errors at once.
const hang = (input, init) => new Promise((_, reject) => {
  const signal = init?.signal || (input instanceof Request ? input.signal : null);
  signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
});

async function powerAnswer(provider, overpass) {
  const sent = [];
  const inner = async (input, init) => {
    if (OVERPASS.includes(hostOf(input))) { sent.push(hostOf(input)); return overpass === 'hang' ? hang(input, init) : Promise.reject(new TypeError('fetch failed')); }
    return otherSources(input);
  };
  const runtime = installRuntime({ fetchImpl: inner, cache: false, ...(overpass === 'skip' ? {} : { skipHosts: [] }) });
  try {
    const request = new Request('https://acresx.index/api/power-intelligence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: 'WA', county: 'Spokane', providers: [provider], provider, parcelId: '53331.9018', ...POINT, geometry: GEOMETRY }) });
    const response = await handlePowerIntelligence(request); // the route's own 1.5 s Overpass cap
    return { data: await response.json(), skipped: runtime.guard.report().skipped, sent };
  } finally { runtime.restore(); }
}

// What the index stores from the power answer (parcels columns, parcel_layers row, inputs).
function stored(pi) {
  const last = { parcel: { properties: { _stateCode: 'WA' } }, utility: Object.assign([pi.provider], { primary: pi.provider }), powerIntelligence: pi, wells: [] };
  const cols = layerColumns(last);
  const power = Object.fromEntries(Object.entries(cols).filter(([k]) => k.startsWith('power_')));
  const sections = { utility: 'done' };
  return { power, status: layerStatuses(last, { sections, followups: { powerIntelligence: 'done' } }).power, inputs: trimInputs(last, sections).powerIntelligence, retry: followupFailed('powerIntelligence', pi), score: scoreOf(last, sections).factors };
}

for (const provider of ['AVISTA CORP', 'INLAND POWER & LIGHT CO', 'KOOTENAI ELECTRIC COOPERATIVE']) {
  test(`power (${provider}): an Overpass lookup skipped stores exactly what a failed one did`, async () => {
    const hung = await powerAnswer(provider, 'hang');
    const errored = await powerAnswer(provider, 'error');
    const skipped = await powerAnswer(provider, 'skip');
    assert.equal(hung.data.proximity?.available, false);
    assert.equal(skipped.data.proximity?.available, false);
    assert.ok(skipped.skipped['overpass-api.de'] >= 1, 'asked, answered "not fetched"');
    assert.deepEqual(skipped.sent, [], 'nothing reached an Overpass server');
    assert.ok(hung.sent.includes('overpass-api.de'), 'the failing case did ask Overpass');
    const base = stored(hung.data);
    assert.deepEqual(stored(errored.data), base);
    assert.deepEqual(stored(skipped.data), base);
    assert.equal(base.retry, false, 'no follow-up retry');
    assert.notEqual(base.status.status, 'unavailable');
    assert.notEqual(base.status.status, 'timeout');
    if (provider === 'AVISTA CORP') assert.ok(Number.isFinite(base.power.power_line_distance_ft), 'the Avista line is still measured');
  });
}

// ---- Tree canopy: /api/land-analysis landCover is neither stored nor scored.

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/index-spokane-23123.9051.json', import.meta.url), 'utf8'));
const landAnswer = FIXTURE.calls.find(c => c.path === '/api/land-analysis').data;

test('land: a missing tree-canopy answer changes no stored value, status, input or score, and asks no retry', () => {
  assert.equal(landAnswer.soil?.available, true);
  const withCanopy = { ...landAnswer, landCover: { available: true, woodedPct: 40, openPct: 60 } };
  const without = { ...landAnswer, landCover: { available: false, error: 'Not enough USFS tree-canopy samples were returned.' } };
  const view = land => {
    const last = { parcel: { properties: { _stateCode: 'WA' } }, land, wells: [] };
    const sections = { land: 'done' };
    const statuses = layerStatuses(last, { sections });
    return { cols: layerColumns(last), statuses, missing: layersMissing(statuses), inputs: trimInputs(last, sections), score: scoreOf(last, sections), retry: sectionFailed('land', land, 'done') };
  };
  const a = view(withCanopy), b = view(without);
  assert.deepEqual(b, a);
  assert.equal(b.retry, false);
  assert.equal(b.statuses.land.status, 'ok');
  assert.doesNotMatch(JSON.stringify(b.inputs), /landCover|woodedPct/);
});
