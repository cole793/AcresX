// Bulk attribute pages that come back as invalid JSON (runs 47628605214 and 48457678424:
// "spokane-assessor @0: invalid JSON" about a minute into the Spokane build, no challenge, a later
// run worked). queryJson asks such a page again after 15 s and 60 s, through the job's host guard
// (paced, counted against the gismo budget), and then fails with a short description of the
// answer. A challenge page or a 403 is never asked again.
// Offline: the inner fetch is a stub; the waits and the host guard's sleeps are recorded, not slept.
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { politeFetch, hostGuard, HostRefused } from '../pipeline/runtime.mjs';
import { setPageRetry, resetPageRetry, describeAnswer, queryJson, pageAll } from '../pipeline/arcgis.mjs';
import { retryableLayerError } from '../pipeline/store/bulk.mjs';
import { pullAttributes } from '../pipeline/counties/spokane.mjs';
import { SPOKANE_ASSESSOR } from '../src/counties/spokane-assessor.js';
import { PAGE_JSON_RETRIES, PAGE_JSON_RETRY_BACKOFF_MS, PAGE_FALLBACK_SIZES, HOST_MIN_INTERVAL_MS, HOST_BUDGETS } from '../pipeline/config.mjs';

const GISMO = 'gismo.spokanecounty.org';
const CHALLENGE_HTML = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>challenge-platform</body></html>';
const PAGE = JSON.stringify({ objectIdFieldName: 'OBJECTID', features: [{ attributes: { PID_NUM: '12345.6789', acreage: 10, prop_use_code: '91' } }, { attributes: { PID_NUM: '12345.6790', acreage: 5, prop_use_code: '91' } }] });
const TRUNCATED = PAGE.slice(0, 70);
const json = (text, status = 200) => new Response(text, { status, headers: { 'Content-Type': 'application/json; charset=UTF-8' } });

const realFetch = globalThis.fetch;
let waits, logs, sleeps;
beforeEach(() => {
  waits = []; logs = []; sleeps = [];
  setPageRetry({ wait: async ms => { waits.push(ms); }, log: message => { logs.push(message); } });
});
afterEach(() => { globalThis.fetch = realFetch; resetPageRetry(); });

// The job's live fetch in front of a stub: the default budgets, challenge rules and gismo pacing
// (HOST_MIN_INTERVAL_MS), on a clock that never moves, so every gismo request after the first
// waits for its slot (recorded in `sleeps`).
function install(answer) {
  const calls = [];
  const inner = async (input, init) => {
    const url = String(typeof input === 'string' ? input : input.url);
    calls.push({ url, body: String(init?.body || '') });
    if (new URL(url).host !== GISMO) throw new Error(`unexpected host in test: ${url}`);
    return answer(calls.length);
  };
  const guard = hostGuard({ sleepImpl: async ms => { sleeps.push(ms); }, nowImpl: () => 1_700_000_000_000 });
  const fetch = politeFetch(inner, { guard, backoff: () => 0 });
  globalThis.fetch = fetch;
  return { calls, guard, fetch };
}

test('the retry schedule is 2 more tries after 15 s and 60 s', () => {
  assert.equal(PAGE_JSON_RETRIES, 2);
  assert.deepEqual(PAGE_JSON_RETRY_BACKOFF_MS, [15000, 60000]);
  assert.ok(HOST_MIN_INTERVAL_MS[GISMO] > 0, 'gismo is a paced host');
});

test('page 0 cut off once, then whole: the attribute pull completes', async () => {
  const { calls, guard } = install(n => json(n === 1 ? TRUNCATED : PAGE));
  const rows = await pullAttributes();
  assert.deepEqual(rows.map(r => r.pid), ['12345.6789', '12345.6790']);
  assert.equal(calls.length, 2, 'the page was asked twice');
  assert.ok(calls.every(c => c.url === `${SPOKANE_ASSESSOR}/query` && /resultOffset=0/.test(c.body)), 'both tries are page 0');
  assert.deepEqual(waits, [15000], 'one wait of 15 s before the retry');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^spokane-assessor @0: invalid JSON \(.*HTTP 200, application\/json; charset=UTF-8, 70 bytes: .*asking again in 15 s \(retry 1 of 2\)$/);
  const report = guard.report();
  assert.equal(report.used[GISMO], 2, 'the retry counts against the gismo budget');
  assert.equal(report.paced[GISMO], 1, 'the retry waited for its gismo slot');
  assert.deepEqual(sleeps, [HOST_MIN_INTERVAL_MS[GISMO]]);
});

const ALWAYS_INVALID = '{"objectIdFieldName":"OBJECTID",\n\n   "features":[{"attributes":{"PID_NUM":"1"' + ' '.repeat(50) + 'x'.repeat(400);

test('one page always invalid: queryJson fails after 3 tries with the answer described', async () => {
  const { calls, guard, fetch } = install(() => json(ALWAYS_INVALID));
  let caught;
  await assert.rejects(queryJson(SPOKANE_ASSESSOR, { where: '1=1' }, { fetchImpl: fetch, label: 'spokane-assessor @0' }), error => { caught = error; return true; });
  assert.equal(calls.length, 3, 'first try plus 2 retries');
  assert.deepEqual(waits, [15000, 60000]);
  assert.equal(logs.length, 2, 'each retry is logged');
  const message = caught.message;
  assert.match(message, /^spokane-assessor @0: invalid JSON after 3 tries \(/);
  assert.match(message, /HTTP 200, application\/json; charset=UTF-8, \d+ bytes: "/);
  const snippet = message.match(/bytes: (".*")…\)$/)[1];
  assert.equal(JSON.parse(snippet).length, 200, 'the first 200 characters of the body, then …');
  assert.ok(JSON.parse(snippet).startsWith('{"objectIdFieldName":"OBJECTID", "features"'));
  assert.ok(!/\n|\s{2,}/.test(message), 'whitespace collapsed');
  assert.ok(message.length < 500, 'fits the run notes');
  const report = guard.report();
  assert.equal(report.used[GISMO], 3);
  assert.equal(report.paced[GISMO], 2, 'every retry is paced');
  assert.deepEqual(report.stopped, {}, 'invalid JSON is not a challenge: the host is not stopped');
});

// A layer of `total` rows in OBJECTID order, answered by resultOffset / resultRecordCount;
// broken(offset, size) -> true answers a cut-off body instead.
function layer(total, broken) {
  const asked = [];
  const answer = (n, body) => {
    const p = new URLSearchParams(body);
    const offset = Number(p.get('resultOffset')), size = Number(p.get('resultRecordCount'));
    asked.push([offset, size]);
    if (broken(offset, size)) return json(TRUNCATED);
    const features = [];
    for (let i = offset; i < Math.min(total, offset + size); i++) features.push({ attributes: { OBJECTID: i + 1, PID_NUM: `P${i + 1}`, acreage: 10, prop_use_code: '91' } });
    return json(JSON.stringify({ objectIdFieldName: 'OBJECTID', features }));
  };
  return { asked, answer };
}
function installLayer(total, broken) {
  const l = layer(total, broken);
  const env = install(n => l.answer(n, env.calls[n - 1].body));
  return { ...l, guard: env.guard, calls: env.calls };
}
const expectAll = (rows, total) => assert.deepEqual(rows.map(f => f.attributes.OBJECTID), Array.from({ length: total }, (_, i) => i + 1), 'every row once, in OBJECTID order');

test('page 0 invalid at 2000 rows, fine at 1000: every row once, in order, at the right offsets', async () => {
  const { asked, guard } = installLayer(4500, (offset, size) => size === 2000);
  const pages = [];
  const rows = await pageAll(SPOKANE_ASSESSOR, { outFields: 'PID_NUM', label: 'spokane-assessor', delayMs: 0, onPage: ({ rows: r, offset }) => pages.push([offset, r.length]) });
  expectAll(rows, 4500);
  assert.deepEqual(asked, [[0, 2000], [0, 2000], [0, 2000], [0, 1000], [1000, 1000], [2000, 1000], [3000, 1000], [4000, 1000]], '3 tries at 2000, then 1000 a page from offset 0 on');
  assert.deepEqual(pages, [[0, 1000], [1000, 1000], [2000, 1000], [3000, 1000], [4000, 500]]);
  assert.deepEqual(waits, [15000, 60000]);
  assert.ok(logs.some(m => m === 'spokane-assessor @0: still invalid JSON at 2000 rows a page; asking again with 1000 rows a page, from this offset on'), 'the step down is logged');
  const report = guard.report();
  assert.equal(report.used[GISMO], 8, 'every try counts against the gismo budget');
  assert.equal(report.paced[GISMO], 7, 'every request after the first waited for its gismo slot');
});

test('the attribute pull through the fallback: every parcel once', async () => {
  installLayer(4500, (offset, size) => size === 2000);
  const rows = await pullAttributes();
  assert.equal(rows.length, 4500);
  assert.equal(new Set(rows.map(r => r.pid)).size, 4500);
  assert.equal(rows[0].pid, 'P1');
  assert.equal(rows.at(-1).pid, 'P4500');
});

test('a later page invalid at 2000 and 1000, fine at 500: the pull steps down twice from that offset', async () => {
  const { asked } = installLayer(5200, (offset, size) => offset >= 2000 && size >= 1000);
  const rows = await pageAll(SPOKANE_ASSESSOR, { outFields: 'PID_NUM', label: 'spokane-assessor', delayMs: 0 });
  expectAll(rows, 5200);
  assert.deepEqual(asked, [[0, 2000], [2000, 2000], [2000, 2000], [2000, 2000], [2000, 1000], [2000, 1000], [2000, 1000], [2000, 500], [2500, 500], [3000, 500], [3500, 500], [4000, 500], [4500, 500], [5000, 500]]);
  assert.equal(logs.filter(m => /still invalid JSON/.test(m)).length, 2);
});

test('always invalid: fails only after 500 rows a page fails too, with the answer described', async () => {
  const { calls, guard } = install(() => json(ALWAYS_INVALID));
  let caught;
  await assert.rejects(pullAttributes(), error => { caught = error; return true; });
  assert.equal(calls.length, 9, '3 tries at each of 2000, 1000 and 500');
  assert.deepEqual(calls.map(c => new URLSearchParams(c.body).get('resultRecordCount')), ['2000', '2000', '2000', '1000', '1000', '1000', '500', '500', '500']);
  assert.ok(calls.every(c => new URLSearchParams(c.body).get('resultOffset') === '0'));
  assert.match(caught.message, /^spokane-assessor @0 \(500 a page\): invalid JSON after 3 tries \(.*HTTP 200, application\/json; charset=UTF-8, \d+ bytes: "/);
  assert.ok(caught.message.length < 500, 'fits the run notes');
  assert.equal(guard.report().used[GISMO], 9);
  assert.equal(guard.report().paced[GISMO], 8);
});

test('worst case for a full Spokane pull stays well under the gismo budget', () => {
  const rows = 214848; // run 48392678761
  const usual = Math.ceil(rows / 2000);
  const worst = 3 + 3 + Math.ceil(rows / PAGE_FALLBACK_SIZES.at(-1));
  assert.equal(usual, 108);
  assert.equal(worst, 436);
  assert.ok(worst + 1 < HOST_BUDGETS[GISMO] / 3, `${worst} gismo requests (plus the city limits) against a budget of ${HOST_BUDGETS[GISMO]}`);
});

test('an HTML challenge page (403) is not asked again and stops the host', async () => {
  const { calls, guard, fetch } = install(() => new Response(CHALLENGE_HTML, { status: 403, headers: { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' } }));
  await assert.rejects(pullAttributes(), /spokane-assessor @0: challenge page, not asked again \(HTTP 403, text\/html/);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
  assert.equal(guard.report().stopped[GISMO].status, 403);
  await assert.rejects(fetch(`${SPOKANE_ASSESSOR}/query`), err => err instanceof HostRefused, 'nothing more goes to gismo this run');
});

test('a challenge page with HTTP 200 or a 503 is not asked again either', async () => {
  for (const status of [200, 503]) {
    waits.length = 0;
    const headers = status === 503 ? { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' } : { 'Content-Type': 'text/html; charset=UTF-8' };
    const { calls } = install(() => new Response(CHALLENGE_HTML, { status, headers }));
    await assert.rejects(pullAttributes(), /challenge page, not asked again/);
    assert.equal(calls.length, 1, `HTTP ${status}: one request`);
    assert.deepEqual(waits, []);
  }
});

test('a JSON 403 from the county is not asked again', async () => {
  const { calls, guard } = install(() => json('{"error":{"code":403,"message":"Forbidden"}}', 403));
  await assert.rejects(pullAttributes(), /spokane-assessor @0: HTTP 403$/);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
  assert.equal(guard.report().stopped[GISMO].rule, 'county_403');
});

test('retries stop when the gismo budget is used up', async () => {
  const calls = [];
  const guard = hostGuard({ budgets: { [GISMO]: 2 }, sleepImpl: async () => {}, nowImpl: () => 0 });
  const fetch = politeFetch(async () => { calls.push(1); return json(TRUNCATED); }, { guard });
  await assert.rejects(queryJson(SPOKANE_ASSESSOR, { where: '1=1' }, { fetchImpl: fetch, label: 'spokane-assessor @0' }), err => err instanceof HostRefused && err.budget);
  assert.equal(calls.length, 2, 'the third try is refused before it is sent');
  assert.equal(guard.report().used[GISMO], 2);
});

test('other errors keep the short schedule; a refused or challenged layer is not downloaded again', async () => {
  setPageRetry({ retries: 1, backoffMs: [2000] });
  const { calls } = install(n => (n === 1 ? json('{}', 502) : json(PAGE)));
  const rows = await pullAttributes();
  assert.equal(rows.length, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [2000]);
  assert.equal(retryableLayerError(new Error('zoning @0/2: challenge page, not asked again (HTTP 200, text/html, 10 bytes: "x")')), false);
  assert.equal(retryableLayerError(new Error('zoning @0/2: invalid JSON after 3 tries (HTTP 200, text/plain, 3 bytes: "abc")')), true);
});

test('describeAnswer: status, type, byte length, the first 200 characters, no query strings', () => {
  const text = '<html>\n  <body>Error  at https://gis.example.gov/q?where=PID_NUM%3D%2712345%27&f=json  please retry ' + 'é'.repeat(300) + '</body></html>';
  const d = describeAnswer(new Response('', { status: 500, headers: { 'Content-Type': 'text/html' } }), text);
  assert.match(d, /^HTTP 500, text\/html, \d+ bytes: "/);
  assert.equal(Number(d.match(/, (\d+) bytes/)[1]), new TextEncoder().encode(text).byteLength, 'bytes, not characters');
  assert.ok(!d.includes('PID_NUM') && !d.includes('where='), 'the query string is cut');
  assert.ok(d.includes('https://gis.example.gov/q?…'));
  assert.ok(!/\n|\s{2,}/.test(d));
  assert.ok(d.endsWith('"…'), 'longer bodies are cut at 200 characters');
  assert.equal(JSON.parse(d.slice(d.indexOf('"'), -1)).length, 200);
  assert.match(describeAnswer({ status: 200, headers: new Headers() }, ''), /^HTTP 200, no content type, 0 bytes: ""$/);
});

test('the attribute pull on an HTTP 200 challenge: one request, the host stopped', async () => {
  const { calls, guard } = install(() => new Response(CHALLENGE_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } }));
  await assert.rejects(pullAttributes(), /spokane-assessor @0: challenge page, not asked again \(HTTP 200, text\/html/);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
  assert.equal(guard.report().stopped[GISMO].status, 200);
});
