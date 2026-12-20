// Listing context block (public/reso-listing-context.js, public/property-report-v2.js):
// licensed RESO/MLS data first; otherwise the public web search listing from /api/listing-evidence,
// labelled unverified with its source, date and link. Offline, node:vm fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeClock, makeContext, makeFetch, makeLazyContext, readPublic } from './ui-harness.js';

const WEB = {
  status: 'found', matchQuality: 'Strong match', claims: [], matches: [], origin: 'public-web-search', unverified: true,
  listing: { status: 'active', price: 475000, priceType: 'list', daysOnMarket: 12, listDate: null, soldDate: null, beds: 3, baths: 2, acres: 5, source: 'realtor.com', sourceName: 'Realtor.com', url: 'https://www.realtor.com/x', snippetDate: '2026-12-15', confidence: 'high' },
  listings: []
};
WEB.listings = [WEB.listing, { status: 'sold', price: 450000, priceType: 'sold', soldDate: '2024-03-03', sourceName: 'Zillow', url: 'javascript:alert(1)', confidence: 'high' }];

async function page(reso, evidence) {
  const clock = makeClock();
  const { fetch } = makeFetch(clock, { '/api/reso-listings': { body: reso } });
  const h = makeContext({ clock, fetch, body: [
    ['section', { id: 'dashboard', class: 'dashboard show' }, '', [
      ['div', { class: 'snapshot-grid' }, '', [
        ['button', { class: 'card snapshot-card', 'data-detail': 'listing' }, '', [['div', { class: 'snapshot-value' }, 'old'], ['span', {}, 'old status']]]
      ]]
    ]],
    ['div', { id: 'detailCard', class: 'show' }, '', [['div', { class: 'results-scroll' }]]]
  ] });
  h.ctx.last = { parcel: { parcelId: '0J4290010040', lat: 47.8, lon: -116.9 }, evidence };
  h.run('var activeTab = "listing"; function renderResults(){ document.querySelector("#detailCard .results-scroll").innerHTML = "<div class=\\"notice\\">index claims</div>"; } window.renderResults = renderResults;', 'index-inline.js');
  h.run(readPublic('reso-listing-context.js').replace('wireDetails();', 'wireDetails(); window.__lookup = lookup;'), 'reso-listing-context.js');
  const done = h.ctx.__lookup(); await clock.advance(10); await done;
  h.ctx.renderResults();
  const card = h.document.querySelector('.snapshot-card[data-detail="listing"]');
  return { card, value: card.querySelector('.snapshot-value').textContent, detail: h.document.querySelector('#detailCard .results-scroll').innerHTML };
}

test('no RESO match, web search listing found -> compact unverified block with source, date and link', async () => {
  const { card, value, detail } = await page({ available: true, configured: true, best: null }, WEB);
  assert.equal(card.classList.contains('listing-collapsed'), false);
  assert.equal(card.dataset.listingSource, 'web-search');
  assert.equal(value, 'Active');
  assert.match(card.title, /Public web search result, unverified\. Not used in the buildability score/);
  assert.match(detail, /<h4>Listing context \(unverified\)<\/h4><span class="badge">Public web search<\/span>/);
  assert.ok(detail.indexOf('Active · List $475,000') < detail.indexOf('Sold · Sold $450,000'), 'newest/most confident first');
  assert.match(detail, /12 days on market · 3 bd · 2 ba · 5 ac/);
  assert.match(detail, /Realtor\.com · result dated 2026-12-15 · high match confidence · <a href="https:\/\/www\.realtor\.com\/x" target="_blank" rel="noopener nofollow">Open on Realtor\.com/);
  assert.doesNotMatch(detail, /javascript:/);
  assert.match(detail, /Not used in the buildability score/);
  assert.match(detail, /index claims/, 'the claims list from index.html stays under the block');
});

test('a RESO/MLS match is preferred over the web search listing and says it is licensed MLS data', async () => {
  const { card, value, detail } = await page({ available: true, configured: true, matchConfidence: 'high', best: { status: 'Pending', listPrice: 460000, daysOnMarket: 4 } }, WEB);
  assert.equal(card.dataset.listingSource, 'mls');
  assert.equal(value, 'Pending');
  assert.match(detail, /Source: licensed MLS data \(RESO feed\)/);
  assert.doesNotMatch(detail, /Public web search/);
});

test('search unavailable and no RESO match -> the existing no-match note, no web block', async () => {
  const { card, detail } = await page({ available: true, configured: true, best: null }, { status: 'unavailable', claims: [], matches: [], listings: [], listing: null });
  assert.ok(card.classList.contains('listing-collapsed'));
  assert.doesNotMatch(detail, /Listing context \(unverified\)/);
});

test('printable report: web listing shows as unverified context when no MLS match; score unchanged', () => {
  const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/report-spokane-23123.9051.json', import.meta.url), 'utf8'));
  const MODULES = ['flood-status.js', 'screening-inputs.js', 'wetlands-status.js', 'acreage.js', 'screening-refinements.js', 'cost-tables.js', 'local-cost-model.js', 'public-utilities.js', 'property-report-v2.js'];
  const gen = data => {
    const h = makeLazyContext({ mappedSqm: 20.63 * 4046.8564224, last: data });
    for (const f of MODULES) h.run(readPublic(f));
    h.context.__acresxLast = data; h.generate();
    return h.opened.at(-1);
  };
  const base = fixture(); base.evidence = { status: 'none', claims: [], matches: [] }; base.resoListings = null;
  const withWeb = fixture(); withWeb.evidence = WEB; withWeb.resoListings = null;
  const a = gen(base), b = gen(withWeb);
  assert.doesNotMatch(a, /Listing context \(unverified\)/);
  assert.match(b, /<h2>Listing context \(unverified\)<\/h2><p class="listing"><strong>Active · List \$475,000 · 12 days on market · 5 ac<\/strong><span>From a public web search result \(Realtor\.com, result dated 2026-12-15\), not a licensed MLS feed/);
  assert.equal(/t-num">([^<]+)/.exec(b)[1], /t-num">([^<]+)/.exec(a)[1]);
});
