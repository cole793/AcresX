// Bot challenges (incident 2026-12-01: gismo.spokanecounty.org answered the Worker with HTTP 403
// and a Cloudflare "Just a moment..." page): the per-host skip in src/shared/upstream.js and the
// blocked flag in src/services/upstream-health.js. Offline: globalThis.fetch is stubbed.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { configureUpstream, upstreamJson, upstreamFetch, resetUpstreamBlocks, hostBlock, looksLikeBotChallenge } from '../src/shared/upstream.js';
import { isFallbackEligible } from '../src/shared/fallback.js';
import { checkUpstreamHealth } from '../src/services/upstream-health.js';

const realFetch = globalThis.fetch;
let calls, restoreUpstream;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
// What gismo.spokanecounty.org sent on 2026-12-01 (shortened).
const challenge = () => new Response('<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>', {
  status: 403, headers: { 'Content-Type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' }
});
const GISMO = 'gismo.spokanecounty.org';

function stub(routes) {
  calls = [];
  globalThis.fetch = async input => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(url);
    for (const [match, handle] of routes) if (match(url)) return handle(url);
    throw new TypeError(`unexpected request ${url.hostname}${url.pathname}`);
  };
}
const asked = predicate => calls.filter(predicate);

beforeEach(() => { resetUpstreamBlocks(); restoreUpstream = configureUpstream({ backoffMs: 0, log: () => {} }); });
afterEach(() => { globalThis.fetch = realFetch; restoreUpstream(); resetUpstreamBlocks(); });

test('bot challenge: a 403 challenge page marks the host blocked; the next request fails fast without a fetch', async () => {
  stub([[url => url.hostname === GISMO, challenge]]);
  const url = `https://${GISMO}/arcgis/rest/services/SCOUT/ZoningLookup/MapServer/3/query?f=json`;
  await assert.rejects(upstreamJson(url, { arcgis: true, agency: 'Spokane County GIS' }), error => {
    assert.equal(error.kind, 'http'); assert.equal(error.status, 403); assert.equal(error.blocked, true);
    assert.match(error.message, /^Spokane County GIS returned 403 \(bot challenge\)/);
    assert.equal(isFallbackEligible(error), true); // the browser fallback still applies
    return true;
  });
  assert.equal(calls.length, 1, 'a 403 is not retried');
  assert.ok(hostBlock(GISMO));
  await assert.rejects(upstreamJson(url, { arcgis: true, agency: 'Spokane County GIS' }), error => error.blocked === true && error.skipped === true && error.status === 403);
  const res = await upstreamFetch(url);
  assert.equal(res.status, 403);
  assert.equal(calls.length, 1, 'skipped requests never reach fetch');
  // Other hosts are untouched.
  assert.equal(hostBlock('services.arcgis.com'), null);
});

test('bot challenge: an ordinary 403 is not a challenge and starts no skip', async () => {
  assert.equal(looksLikeBotChallenge(403, new Headers(), 'forbidden'), false);
  assert.equal(looksLikeBotChallenge(403, new Headers({ 'cf-mitigated': 'challenge' }), ''), true);
  assert.equal(looksLikeBotChallenge(500, new Headers(), '<title>Just a moment...</title>'), false);
  stub([[url => url.hostname === GISMO, () => new Response('forbidden', { status: 403 })]]);
  await assert.rejects(upstreamJson(`https://${GISMO}/x?f=json`), error => error.status === 403 && !error.blocked);
  assert.equal(hostBlock(GISMO), null);
});

test('health: gismo answering a 403 challenge is reported blocked (challenge: true); a plain 403 is blocked too', async () => {
  const targets = [
    { name: 'Spokane County GIS', url: `https://${GISMO}/arcgis/rest/info?f=json`, arcgis: true },
    { name: 'Kootenai County GIS', url: 'https://map.kcgov.us/arcgis/rest/info?f=json', arcgis: true },
    { name: 'WA Ecology well reports', url: 'https://services.arcgis.com/6lCKYNJLvwTXqrmp/ArcGIS/rest/info?f=json', arcgis: true }
  ];
  stub([
    [url => url.hostname === GISMO, challenge],
    [url => url.hostname === 'map.kcgov.us', () => new Response('forbidden', { status: 403 })],
    [() => true, () => json({ currentVersion: 11.1 })]
  ]);
  const { results } = await checkUpstreamHealth(targets, 1000);
  const by = Object.fromEntries(results.map(r => [r.host, r]));
  assert.deepEqual([by[GISMO].ok, by[GISMO].status, by[GISMO].blocked, by[GISMO].challenge], [false, 403, true, true]);
  assert.match(by[GISMO].error, /^blocked: /);
  assert.deepEqual([by['map.kcgov.us'].blocked, by['map.kcgov.us'].challenge], [true, undefined]);
  assert.equal(by['services.arcgis.com'].ok, true);
  assert.equal(by['services.arcgis.com'].blocked, undefined);
  // The probe asks the host even while lookups skip it (one request per probe run).
  await checkUpstreamHealth(targets.slice(0, 1), 1000);
  assert.equal(asked(url => url.hostname === GISMO).length, 2);
});

