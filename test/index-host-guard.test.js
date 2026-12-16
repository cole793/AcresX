// The pipeline runtime's host guard (pipeline/runtime.mjs hostGuard): per-host request budget,
// stop on the first challenge page, paused hosts, link-only hosts, pacing. Offline: the inner fetch is a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { politeFetch, hostGuard, HostRefused, newCounter, requestScope, installRuntime } from '../pipeline/runtime.mjs';
import { PAUSED_HOSTS, HOST_BUDGETS, HOST_MIN_INTERVAL_MS, STOP_RUN_HOSTS, NEVER_FETCH_HOSTS, LOCAL_GOVERNMENT_HOSTS } from '../pipeline/config.mjs';
import { parseArgs } from '../pipeline/build-index.mjs';

const CHALLENGE_HTML = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>challenge-platform</body></html>';

function stub(answers) {
  const calls = [];
  const fetch = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    calls.push(url);
    const host = new URL(url).host;
    const a = answers[host] || (() => new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    return a(url);
  };
  fetch.calls = calls;
  return fetch;
}

test('a Cloudflare challenge (cf-mitigated) stops every further request to that host', async () => {
  const inner = stub({ 'gis.example.gov': () => new Response(CHALLENGE_HTML, { status: 403, headers: { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' } }) });
  const fetch = politeFetch(inner, { backoff: () => 0 });
  const counter = newCounter();
  await requestScope.run(counter, async () => {
    const first = await fetch('https://gis.example.gov/arcgis/rest/services/A/MapServer/0/query?f=json');
    assert.equal(first.status, 403);
    await assert.rejects(fetch('https://gis.example.gov/arcgis/rest/services/B/MapServer/0/query?f=json'), err => err instanceof HostRefused && /stopped after 403 challenge/.test(err.message));
    const other = await fetch('https://hazards.example.gov/query');
    assert.equal(other.status, 200);
  });
  assert.equal(inner.calls.filter(u => u.includes('gis.example.gov')).length, 1, 'only the first request reached the host');
  const report = fetch.guard.report();
  assert.equal(report.stopped['gis.example.gov'].status, 403);
  assert.equal(report.stopped['gis.example.gov'].url, 'https://gis.example.gov/arcgis/rest/services/A/MapServer/0/query');
  assert.equal(report.refused['gis.example.gov'], 1);
  assert.equal(counter.challenged, 1);
  assert.equal(counter.refused, 1);
});

test('an HTML "Just a moment" 403 without the header also stops the host; a JSON 403 does not', async () => {
  const inner = stub({
    'a.example.gov': () => new Response(CHALLENGE_HTML, { status: 403, headers: { 'Content-Type': 'text/html; charset=UTF-8' } }),
    'b.example.gov': () => new Response('{"error":{"code":403,"message":"Forbidden"}}', { status: 403, headers: { 'Content-Type': 'application/json' } })
  });
  const fetch = politeFetch(inner, { backoff: () => 0 });
  await fetch('https://a.example.gov/x');
  await assert.rejects(fetch('https://a.example.gov/y'), HostRefused);
  await fetch('https://b.example.gov/x');
  await fetch('https://b.example.gov/y');
  assert.equal(inner.calls.filter(u => u.includes('b.example.gov')).length, 2);
  assert.deepEqual(Object.keys(fetch.guard.report().stopped), ['a.example.gov']);
});

test('a 503 challenge is not retried (the 429/503 backoff stops at a challenge)', async () => {
  const inner = stub({ 'c.example.gov': () => new Response(CHALLENGE_HTML, { status: 503, headers: { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' } }) });
  const fetch = politeFetch(inner, { backoff: () => 0 });
  const r = await fetch('https://c.example.gov/x');
  assert.equal(r.status, 503);
  assert.equal(inner.calls.length, 1);
});

test('the per-host budget is hard: requests past it are not sent', async () => {
  const inner = stub({});
  const fetch = politeFetch(inner, { guard: hostGuard({ budgets: { 'd.example.gov': 2 }, defaultBudget: 100 }) });
  await fetch('https://d.example.gov/1');
  await fetch('https://d.example.gov/2');
  await assert.rejects(fetch('https://d.example.gov/3'), err => err instanceof HostRefused && /budget of 2/.test(err.message));
  await fetch('https://e.example.gov/1');
  assert.equal(inner.calls.length, 3);
  assert.deepEqual(fetch.guard.report().used, { 'd.example.gov': 2, 'e.example.gov': 1 });
});

test('a used-up budget is reported as spent, and refusals for budget are counted per parcel', async () => {
  const inner = stub({});
  const guard = hostGuard({ budgets: { 'd.example.gov': 2 }, defaultBudget: 100, paused: ['p.example.gov'], neverFetch: ['n.example.gov'] });
  const fetch = politeFetch(inner, { guard });
  const counter = newCounter();
  await requestScope.run(counter, async () => {
    await fetch('https://d.example.gov/1');
    assert.equal(guard.spent(), null, 'one of two used');
    await fetch('https://d.example.gov/2');
    // Spent as soon as the last request is sent, before any refusal: the run stops handing out
    // parcels then, and only parcels already in flight can be refused.
    assert.deepEqual(guard.spent(), { host: 'd.example.gov', budget: 2 });
    assert.equal(counter.budgetRefused, 0);
    await assert.rejects(fetch('https://d.example.gov/3'), err => err instanceof HostRefused && err.budget === true);
    // Paused and link-only hosts are refused too, but that is not a budget and spends nothing.
    await assert.rejects(fetch('https://p.example.gov/1'), err => err instanceof HostRefused && err.budget === false);
    await assert.rejects(fetch('https://n.example.gov/1'), err => err instanceof HostRefused && err.budget === false);
  });
  assert.equal(counter.refused, 3);
  assert.equal(counter.budgetRefused, 1);
  assert.deepEqual(counter.budgetRefusedByHost, { 'd.example.gov': 1 });
  assert.deepEqual(Object.keys(guard.report().spent), ['d.example.gov']);
  assert.equal(inner.calls.length, 2);
});

test('paused hosts get no request at all', async () => {
  const inner = stub({});
  const runtime = installRuntime({ fetchImpl: inner, cache: false, pausedHosts: ['gismo.spokanecounty.org'] });
  try {
    await assert.rejects(globalThis.fetch('https://gismo.spokanecounty.org/arcgis/rest/services?f=json'), err => err instanceof HostRefused && err.reason === 'paused');
    await globalThis.fetch('https://services.arcgis.com/x');
  } finally { runtime.restore(); }
  assert.deepEqual(inner.calls, ['https://services.arcgis.com/x']);
  assert.equal(runtime.guard.report().refused['gismo.spokanecounty.org'], 1);
});

test('gismo.spokanecounty.org is un-paused (2026-12-04) but budgeted lower and paced; the pause list and --allow-paused stay', () => {
  assert.ok(Array.isArray(PAUSED_HOSTS), 'the pause mechanism stays in place');
  assert.ok(!PAUSED_HOSTS.includes('gismo.spokanecounty.org'));
  assert.ok(HOST_BUDGETS['gismo.spokanecounty.org'] > 0 && HOST_BUDGETS['gismo.spokanecounty.org'] <= 1500);
  assert.ok(HOST_MIN_INTERVAL_MS['gismo.spokanecounty.org'] >= 250);
  assert.ok(STOP_RUN_HOSTS.includes('gismo.spokanecounty.org'));
  assert.ok(LOCAL_GOVERNMENT_HOSTS.includes('gismo.spokanecounty.org'), 'any 403 from gismo stops it');
  assert.equal(parseArgs([]).allowPaused, undefined);
  assert.equal(parseArgs(['--allow-paused']).allowPaused, true);
});

test('cp.spokanecounty.org (SCOUT, links only) is never fetched, even with no paused hosts', async () => {
  assert.ok(NEVER_FETCH_HOSTS.includes('cp.spokanecounty.org'));
  const inner = stub({});
  const runtime = installRuntime({ fetchImpl: inner, cache: false, pausedHosts: [] });
  try {
    await assert.rejects(globalThis.fetch('https://cp.spokanecounty.org/SCOUT/propertyinformation/Summary.aspx?PID=23123.9051'), err => err instanceof HostRefused && /link-only/.test(err.reason));
    await globalThis.fetch('https://gismo.spokanecounty.org/arcgis/rest/services?f=json');
  } finally { runtime.restore(); }
  assert.deepEqual(inner.calls, ['https://gismo.spokanecounty.org/arcgis/rest/services?f=json']);
  assert.equal(runtime.guard.report().refused['cp.spokanecounty.org'], 1);
});

test('paced hosts: requests are spaced by the interval, concurrent ones included; other hosts are not paced', async () => {
  let clock = 0;
  const waits = [];
  const guard = hostGuard({ intervals: { 'gismo.spokanecounty.org': 500 }, nowImpl: () => clock, sleepImpl: async ms => { waits.push(ms); } });
  const inner = stub({});
  const fetch = politeFetch(inner, { guard });
  await Promise.all([1, 2, 3].map(i => fetch(`https://gismo.spokanecounty.org/arcgis/rest/services/A/MapServer/0/query?n=${i}`)));
  await fetch('https://services.arcgis.com/x');
  assert.deepEqual(waits, [500, 1000], 'the 2nd and 3rd requests wait for their slots');
  clock = 5000;
  await fetch('https://gismo.spokanecounty.org/later');
  assert.deepEqual(waits, [500, 1000], 'no wait once the interval has passed');
  assert.equal(guard.report().paced['gismo.spokanecounty.org'], 2);
  assert.equal(inner.calls.length, 5);
});

test('a gismo JSON 403 stops gismo for the rest of the run (no retry, nothing more sent)', async () => {
  const inner = stub({ 'gismo.spokanecounty.org': () => new Response('{"error":{"code":403,"message":"Forbidden"}}', { status: 403, headers: { 'Content-Type': 'application/json' } }) });
  const fetch = politeFetch(inner, { backoff: () => 0, guard: hostGuard({ intervals: {} }) });
  await fetch('https://gismo.spokanecounty.org/arcgis/rest/services/SCOUT/ZoningLookup/MapServer/3/query');
  await assert.rejects(fetch('https://gismo.spokanecounty.org/arcgis/rest/services/SCOUT/ZoningLookup/MapServer/2/query'), err => err instanceof HostRefused && /stopped after 403/.test(err.message));
  assert.equal(inner.calls.length, 1);
  assert.equal(fetch.guard.report().stopped['gismo.spokanecounty.org'].rule, 'county_403');
});

test('any 403 from a county or city host stops it, JSON included; federal hosts keep the challenge rule', async () => {
  const json403 = () => new Response('{"error":{"code":403,"message":"Forbidden"}}', { status: 403, headers: { 'Content-Type': 'application/json' } });
  const inner = stub({ 'map.kcgov.us': json403, 'hazards.fema.gov': json403 });
  const fetch = politeFetch(inner, { backoff: () => 0 });
  await fetch('https://map.kcgov.us/arcgis/rest/services/NewServices/Data_Layers/MapServer/21/query?f=json');
  await assert.rejects(fetch('https://map.kcgov.us/arcgis/rest/services/NewServices/Data_Layers/MapServer/10/query?f=json'), err => err instanceof HostRefused && /stopped after 403/.test(err.message));
  await fetch('https://hazards.fema.gov/a');
  await fetch('https://hazards.fema.gov/b');
  assert.equal(inner.calls.filter(u => u.includes('map.kcgov.us')).length, 1);
  assert.equal(inner.calls.filter(u => u.includes('hazards.fema.gov')).length, 2);
  const report = fetch.guard.report();
  assert.deepEqual(Object.keys(report.stopped), ['map.kcgov.us']);
  assert.equal(report.stopped['map.kcgov.us'].rule, 'county_403');
});

test('every county store source on its own server is a local-government host', async () => {
  const { LOCAL_GOVERNMENT_HOSTS } = await import('../pipeline/config.mjs');
  const { COUNTIES } = await import('../pipeline/counties/index.mjs');
  for (const county of Object.values(COUNTIES)) for (const s of county.BULK_SOURCES) {
    const host = new URL(s.url).host.toLowerCase();
    if (/\.arcgis\.com$/.test(host)) continue; // shared Esri hosting: challenge rule
    assert.ok(LOCAL_GOVERNMENT_HOSTS.includes(host), `${s.id}: ${host}`);
  }
});

// Host guard: a challenge page served with HTTP 200 stops the host, as a 403 challenge does.
test('host guard: an HTTP 200 challenge page stops the host for the run', async () => {
  for (const headers of [{ 'Content-Type': 'text/html; charset=UTF-8' }, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' }]) {
    const calls = [];
    const fetch = politeFetch(async (url) => { calls.push(String(url)); return new Response(CHALLENGE_HTML, { status: 200, headers }); }, { backoff: () => 0 });
    const first = await fetch(`https://gismo.spokanecounty.org/arcgis/rest/services/A/MapServer/0/query?f=json`);
    assert.equal(first.status, 200, 'the challenge answer itself is handed on');
    const stop = fetch.guard.report().stopped["gismo.spokanecounty.org"];
    assert.equal(stop.status, 200);
    assert.equal(stop.rule, 'challenge');
    assert.equal(stop.url, `https://gismo.spokanecounty.org/arcgis/rest/services/A/MapServer/0/query`, 'no query string kept');
    await assert.rejects(fetch(`https://gismo.spokanecounty.org/arcgis/rest/services/B/MapServer/0/query`), err => err instanceof HostRefused && /stopped after 200 challenge/.test(err.message));
    assert.equal(calls.length, 1, 'nothing more reached the host');
  }
});

test('host guard: an ordinary 200 page, even one saying "Just a moment", does not stop the host', async () => {
  const pages = [
    new Response('<html><body>Just a moment while the map loads</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    new Response('{"features":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    new Response('challenge-platform', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  ];
  const fetch = politeFetch(async () => pages.shift(), { backoff: () => 0 });
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`https://gismo.spokanecounty.org/q`)).status, 200);
  assert.deepEqual(fetch.guard.report().stopped, {});
  assert.equal(fetch.guard.report().used["gismo.spokanecounty.org"], 3);
});

