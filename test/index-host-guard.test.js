// The pipeline runtime's host guard (pipeline/runtime.mjs hostGuard): per-host request budget,
// stop on the first challenge page, paused hosts. Offline: the inner fetch is a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { politeFetch, hostGuard, HostRefused, newCounter, requestScope, installRuntime } from '../pipeline/runtime.mjs';
import { PAUSED_HOSTS, HOST_BUDGETS } from '../pipeline/config.mjs';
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

test('gismo.spokanecounty.org is paused and budgeted by default; --allow-paused is the override', () => {
  assert.ok(PAUSED_HOSTS.includes('gismo.spokanecounty.org'));
  assert.ok(HOST_BUDGETS['gismo.spokanecounty.org'] > 0);
  assert.equal(parseArgs([]).allowPaused, undefined);
  assert.equal(parseArgs(['--allow-paused']).allowPaused, true);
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
