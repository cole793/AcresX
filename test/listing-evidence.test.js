// /api/listing-evidence (src/services/listing-evidence.js): listing context from public web search
// results. Offline: fetch is stubbed with fabricated Serper and Google answers
// (test/fixtures/listing-search/). Checks matching (this parcel vs a neighbour vs another city),
// extraction from titles/snippets/structured data only, that no listing site is ever fetched,
// one search call per report, degrade on failure, caching without names, and the old response
// shape.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { configureUpstream } from '../src/shared/upstream.js';
import { SEARCH_API_HOSTS, analyzeResults, extractListing, parseInput, scoreListingMatch, buildQuery, redactNames, parseDate } from '../src/services/listing-evidence.js';

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/listing-search/${name}`, import.meta.url), 'utf8'));
const SERPER = fixture('serper-kootenai.json');
const GOOGLE = fixture('google-kootenai.json');
const NOW = Date.parse('2026-12-17T12:00:00Z');

const BODY = { parcelId: '0J4290010040', address: '12345 N RIVERVIEW RD, RATHDRUM, 83858', county: 'Kootenai', lat: 47.81, lon: -116.9,
  street: '12345 N RIVERVIEW RD', city: 'RATHDRUM', zip: '83858', state: 'ID', acres: 5.02, mappedAcres: 4.9 };
const INPUT = parseInput(BODY);
const LISTING_SITE = /zillow\.com|realtor\.com|redfin\.com|trulia\.com|landwatch\.com|homes\.com/;

const realFetch = globalThis.fetch, realCaches = globalThis.caches;
let calls, restoreUpstream;
function stub(answer) {
  calls = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push({ host: url.hostname, url: String(url), body: init?.body });
    return typeof answer === 'function' ? answer(url, init) : new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}
const post = (body, env) => worker.fetch(new Request('https://acresx.test/api/listing-evidence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env, { waitUntil() {} });
const SERPER_ENV = { SERPER_API_KEY: 'test-key-not-real' };
const GOOGLE_ENV = { GOOGLE_SEARCH_API_KEY: 'test-key-not-real', GOOGLE_SEARCH_ENGINE_ID: 'test-cx' };

beforeEach(() => { restoreUpstream = configureUpstream({ backoffMs: 0, log: () => {} }); delete globalThis.caches; });
afterEach(() => { globalThis.fetch = realFetch; restoreUpstream(); if (realCaches === undefined) delete globalThis.caches; else globalThis.caches = realCaches; });

test('Serper: the right parcel is found; the neighbour, the other city and the index page are not', async () => {
  stub(SERPER);
  const res = await post(BODY, SERPER_ENV);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.status, 'found');
  assert.equal(body.provider, 'Serper');
  const urls = body.matches.map(m => m.url).join(' ');
  assert.match(urls, /realtor\.com/); assert.match(urls, /zillow\.com\/homedetails/);
  assert.doesNotMatch(urls, /12347|hayden|rathdrum-id\/$|kcgov/i);
  assert.equal(body.listings.length, 2);
  // Newest and most confident first: the active realtor.com result (2 days ago), then the 2024 sale.
  const [active, sold] = body.listings;
  assert.deepEqual(
    { status: active.status, price: active.price, priceType: active.priceType, dom: active.daysOnMarket, beds: active.beds, baths: active.baths, acres: active.acres, site: active.sourceName, conf: active.confidence, date: active.snippetDate },
    { status: 'active', price: 475000, priceType: 'list', dom: 12, beds: 3, baths: 2, acres: 5, site: 'Realtor.com', conf: 'high', date: new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10) }
  );
  assert.deepEqual(
    { status: sold.status, price: sold.price, priceType: sold.priceType, soldDate: sold.soldDate, listDate: sold.listDate, dom: sold.daysOnMarket, acres: sold.acres, site: sold.sourceName, date: sold.snippetDate },
    { status: 'sold', price: 450000, priceType: 'sold', soldDate: '2024-03-03', listDate: null, dom: null, acres: 5.02, site: 'Zillow', date: '2024-03-05' }
  );
  assert.equal(body.listing.url, active.url);
  assert.match(active.matchSignals.join(','), /Street number and name match.*City match.*ZIP match.*Acreage within tolerance/);
  assert.equal(body.unverified, true); assert.equal(body.origin, 'public-web-search');
  // Claims are still extracted from matched results (old behaviour).
  assert.ok(body.claims.some(c => c.label === 'Well installed'));
});

test('one search call per report, only to the search API; listing sites are never fetched', async () => {
  stub(SERPER);
  const body = await (await post(BODY, SERPER_ENV)).json();
  assert.equal(calls.length, 1);
  assert.equal(body.searchCalls, 1);
  assert.ok(calls.every(c => SEARCH_API_HOSTS.includes(c.host)), calls.map(c => c.host).join());
  assert.ok(calls.every(c => !LISTING_SITE.test(c.host)));
  const q = JSON.parse(calls[0].body).q;
  assert.equal(q, '("12345 N RIVERVIEW RD" OR "0J4290010040") RATHDRUM ID 83858');
  assert.doesNotMatch(q, /owner/i);
});

test('Google Programmable Search: pagemap offer and metatags are read; off-market with a past sale', async () => {
  stub(GOOGLE);
  const body = await (await post(BODY, GOOGLE_ENV)).json();
  assert.equal(body.provider, 'Google Custom Search');
  assert.equal(calls.length, 1); assert.equal(calls[0].host, 'www.googleapis.com');
  const [land, off] = body.listings;
  assert.deepEqual({ site: land.sourceName, status: land.status, price: land.price, priceType: land.priceType, dom: land.daysOnMarket, acres: land.acres, date: land.snippetDate },
    { site: 'LandWatch', status: 'active', price: 250000, priceType: 'list', dom: 30, acres: 5, date: '2026-11-20' });
  assert.deepEqual({ site: off.sourceName, status: off.status, price: off.price, priceType: off.priceType, soldDate: off.soldDate, beds: off.beds },
    { site: 'Homes.com', status: 'off-market', price: 210000, priceType: 'sold', soldDate: '2015-06-01', beds: null });
  assert.ok(body.claims.some(c => c.label === 'Owner financing mentioned'));
  assert.ok(body.claims.some(c => c.label === 'Power nearby'));
});

test('response keeps the old shape (fields added only)', async () => {
  stub(SERPER);
  const body = await (await post(BODY, SERPER_ENV)).json();
  for (const k of ['status', 'summary', 'confidence', 'matchQuality', 'matchScore', 'provider', 'searchedAddress', 'claims', 'matches']) assert.ok(k in body, k);
  assert.equal(body.confidence, 'High');
  for (const m of body.matches) for (const k of ['title', 'url', 'source', 'snippet', 'matchScore', 'matchQuality', 'matchSignals', 'claims']) assert.ok(k in m, k);
  for (const c of body.claims) for (const k of ['category', 'label', 'evidence', 'sourceTitle', 'source', 'url', 'matchQuality', 'matchScore']) assert.ok(k in c, k);
  // The old request (parcelId, address, county only) still works and still matches.
  stub(SERPER);
  const old = await (await post({ parcelId: BODY.parcelId, address: '12345 N RIVERVIEW RD, RATHDRUM, 83858', county: 'Kootenai' }, SERPER_ENV)).json();
  assert.equal(old.status, 'found');
  assert.equal(old.listing.status, 'active');
});

test('agent and broker names are cut from everything returned', async () => {
  stub(SERPER);
  const text = await (await post(BODY, SERPER_ENV)).text();
  assert.doesNotMatch(text, /Jane Placeholder|Placeholder Broker/);
  assert.match(text, /Listed by \[name removed\]/);
  assert.equal(redactNames('Owner financing available. Agent: Sam Example'), 'Owner financing available. Agent: [name removed]');
});

test('no search keys -> 503 unavailable and no call', async () => {
  stub(SERPER);
  const res = await post(BODY, {});
  const body = await res.json();
  assert.equal(res.status, 503); assert.equal(body.status, 'unavailable');
  assert.deepEqual(body.listings, []); assert.equal(body.listing, null);
  assert.equal(calls.length, 0);
});

test('search provider error -> unavailable for this layer only, one call, no failover call', async () => {
  stub(() => new Response(JSON.stringify({ message: 'quota exceeded' }), { status: 429, headers: { 'Content-Type': 'application/json' } }));
  const res = await post(BODY, { ...SERPER_ENV, ...GOOGLE_ENV });
  const body = await res.json();
  assert.equal(res.status, 502);
  assert.equal(body.status, 'unavailable');
  assert.match(body.error, /quota exceeded/);
  assert.equal(calls.length, 1);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('no situs address -> none without a search call', async () => {
  stub(SERPER);
  const body = await (await post({ parcelId: '0J4290010040', address: '', county: 'Kootenai' }, SERPER_ENV)).json();
  assert.equal(body.status, 'none'); assert.equal(calls.length, 0);
});

test('cached answers skip the search call; the cache holds no names; failures are not cached', async () => {
  const store = new Map();
  globalThis.caches = { default: {
    async match(req) { const hit = store.get(req.url); return hit ? new Response(hit) : undefined; },
    async put(req, res) { store.set(req.url, await res.text()); }
  } };
  stub(SERPER);
  const first = await (await post(BODY, SERPER_ENV)).json();
  assert.equal(first.searchCalls, 1);
  assert.equal(store.size, 1);
  assert.doesNotMatch([...store.values()].join(''), /Jane Placeholder|Placeholder Broker/);
  stub(SERPER);
  const second = await (await post(BODY, SERPER_ENV)).json();
  assert.equal(calls.length, 0); assert.equal(second.searchCalls, 0); assert.equal(second.cached, true);
  assert.deepEqual(second.listings, first.listings);
  // A provider error is never stored.
  stub(() => new Response('{}', { status: 500 }));
  await post({ ...BODY, street: '1 OTHER RD', address: '1 OTHER RD, RATHDRUM' }, SERPER_ENV);
  assert.equal(store.size, 1);
});

// ---- matching ----
const item = (title, snippet = '', extra = {}) => ({ title, link: 'https://www.example-listing.test/x', snippet, ...extra });

test('matching: same address in another city or ZIP is rejected', () => {
  const m = scoreListingMatch(item('12345 N Riverview Rd, Post Falls, ID 83854'), INPUT);
  assert.equal(m.accepted, false); assert.ok(m.conflicts.includes('Different city')); assert.ok(m.conflicts.includes('Different ZIP'));
});
test('matching: the neighbour on the same street is rejected', () => {
  const m = scoreListingMatch(item('12347 N Riverview Rd, Rathdrum, ID 83858'), INPUT);
  assert.equal(m.accepted, false); assert.ok(m.conflicts.includes('Different street number on the same street'));
});
test('matching: a clearly different acreage is rejected; a close one adds a signal', () => {
  const far = scoreListingMatch(item('12345 N Riverview Rd, Rathdrum, ID 83858', '40 acres for sale'), INPUT);
  assert.equal(far.accepted, false); assert.ok(far.conflicts.includes('Different acreage'));
  const near = scoreListingMatch(item('12345 N Riverview Rd, Rathdrum, ID 83858', '4.8 acres for sale'), INPUT);
  assert.equal(near.accepted, true); assert.equal(near.confidence, 'high');
});
test('matching: street number alone or street name alone is not enough', () => {
  assert.equal(scoreListingMatch(item('Riverview Rd land, Rathdrum, ID 83858'), INPUT).accepted, false);
  assert.equal(scoreListingMatch(item('12345 Main St, Rathdrum, ID 83858'), INPUT).accepted, false);
});
test('matching: the parcel number alone identifies the parcel', () => {
  const m = scoreListingMatch(item('5 acres near Rathdrum', 'APN 0J4290010040. Power at the road.'), INPUT);
  assert.equal(m.accepted, true); assert.ok(m.signals.includes('Parcel number match'));
});
test('matching: address without city, ZIP or state is a probable match at most, and dropped', () => {
  const m = scoreListingMatch(item('12345 N Riverview Rd'), INPUT);
  assert.equal(m.accepted, false);
});

// ---- extraction ----
test('extraction: estimates, rents and price per square foot are not prices', () => {
  const l = extractListing(item('12345 N Riverview Rd', 'Zestimate: $512,300. Rent Zestimate $2,100/mo. $250/sqft. Est. value $500K.'), NOW);
  assert.equal(l.price, null); assert.equal(l.priceType, null);
});
test('extraction: pending; K/M prices; list date; unknown fields stay null', () => {
  const l = extractListing(item('12345 N Riverview Rd', 'Pending. Listed on Oct 1, 2026 for $1.2M.'), NOW);
  assert.deepEqual({ status: l.status, price: l.price, priceType: l.priceType, listDate: l.listDate, soldDate: l.soldDate, dom: l.daysOnMarket, beds: l.beds, baths: l.baths, acres: l.acres },
    { status: 'pending', price: 1200000, priceType: 'list', listDate: '2026-10-01', soldDate: null, dom: null, beds: null, baths: null, acres: null });
});
test('extraction: a price that is not labelled list or sold keeps priceType null', () => {
  const l = extractListing(item('12345 N Riverview Rd, Rathdrum, ID 83858', 'Single family home. $389,900. 3 bd 2 ba.'), NOW);
  assert.equal(l.price, 389900); assert.equal(l.priceType, null); assert.equal(l.status, null);
});
test('extraction: "last sold" on an active listing is history, not the status', () => {
  const l = extractListing(item('12345 N Riverview Rd', 'For sale: $475,000. Last sold for $300,000 on Jan 2, 2019.'), NOW);
  assert.equal(l.status, 'active'); assert.equal(l.price, 475000); assert.equal(l.priceType, 'list'); assert.equal(l.soldDate, '2019-01-02');
});
test('dates: absolute and relative forms', () => {
  assert.equal(parseDate('Mar 3, 2024'), '2024-03-03');
  assert.equal(parseDate('September 10, 2025'), '2025-09-10');
  assert.equal(parseDate('6/1/2015'), '2015-06-01');
  assert.equal(parseDate('3 days ago', NOW), '2026-12-14');
  assert.equal(parseDate('recently'), null);
});
test('query: Montana city field with state and ZIP; no parcel number OR when too short', () => {
  const mt = parseInput({ address: '123 MAIN ST, BILLINGS, MT 59101', county: 'Yellowstone', parcelId: '123' });
  assert.deepEqual({ city: mt.city, state: mt.state, zip: mt.zip }, { city: 'BILLINGS', state: 'MT', zip: '59101' });
  assert.equal(buildQuery(mt), '"123 MAIN ST" BILLINGS MT 59101');
});
test('analyzeResults: a result with no listing fields is a match for claims but not a listing', () => {
  const out = analyzeResults([item('12345 N Riverview Rd, Rathdrum, ID 83858', 'Septic installed. Gravel road access.')], INPUT, NOW);
  assert.equal(out.status, 'found'); assert.equal(out.listings.length, 0); assert.equal(out.listing, null);
  assert.ok(out.claims.length >= 2);
});
