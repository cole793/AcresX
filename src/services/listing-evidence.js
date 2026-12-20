// POST /api/listing-evidence: listing context from public web search results.
//
// Moved out of src/worker.js (legacy listingEvidence). The request and response shape is the old
// one plus new fields; nothing was renamed or removed:
//   request  { parcelId, address, county, lat, lon }            (old)
//            + street, city, zip, state, acres, mappedAcres      (new, optional)
//   response { status: 'found'|'none'|'unavailable', summary, confidence, matchQuality,
//              matchScore, provider, searchedAddress, claims[], matches[] }   (old)
//            + listing, listings[], origin, unverified, searchCalls, note        (new)
//
// How it works:
// - ONE search call per report (as before): Serper when SERPER_API_KEY is set, else Google
//   Programmable Search. No failover call on an error, so the count never goes up.
// - Everything comes from the search API's own answer: titles, snippets, Serper `attributes` and
//   `date`, Google `pagemap` metatags/offer. The listing sites' pages (zillow.com, realtor.com,
//   redfin.com, ...) are never fetched: their terms forbid automated access. searchFetch() only
//   talks to the two search API hosts.
// - Each result is scored for being THIS parcel (street number next to the street name, city,
//   ZIP, state, acreage, parcel number) and rejected when it names a neighbour's number, a
//   different city or ZIP, or a clearly different acreage. Weak matches are dropped.
// - Fields that are not stated are null. A price is labelled list or sold only when the text
//   says which.
// - Agent/broker names ("Listed by ...", "Courtesy of ...") are cut from returned text. Owner names
//   are never sent here and never searched.
//
// Listing claims are unverified context and never feed the buildability score (CLAUDE.md).
import { json, fetchWithTimeout } from '../shared/http.js';
import { cachedJson } from '../shared/upstream.js';

export const SEARCH_API_HOSTS = Object.freeze(['google.serper.dev', 'www.googleapis.com']);
const CACHE_PREFIX = 'https://acresx.internal/cache/listing-evidence/v1/';
const CACHE_TTL_S = 3 * 3600;
const COUNTY_STATE = { spokane: 'WA', stevens: 'WA', kootenai: 'ID', gallatin: 'MT', yellowstone: 'MT' };
const UNVERIFIED_NOTE = 'Unverified context from public web search results (titles and snippets only). Not used in the buildability score. Confirm with the listing agent or MLS.';

export const LISTING_CLAIM_PATTERNS = [
  { category: 'Power', label: 'Power onsite', re: /(?:power|electric(?:ity|al service)?)\s+(?:is\s+)?(?:on[- ]?site|on (?:the )?property|installed|connected)/i },
  { category: 'Power', label: 'Power nearby', re: /(?:power|electric(?:ity|al service)?)\s+(?:is\s+)?(?:available|at|along|near|to)\s+(?:the\s+)?(?:road|property|lot|site)/i },
  { category: 'Power', label: 'Electrical equipment mentioned', re: /(?:meter|transformer)\s+(?:is\s+)?(?:installed|on[- ]?site|on (?:the )?property|nearby|at (?:the )?road)/i },
  { category: 'Power', label: 'Power limitation', re: /off[- ]?grid|no\s+(?:power|electricity)|power\s+not\s+available/i },
  { category: 'Water', label: 'Well installed', re: /(?:private\s+)?well\s+(?:is\s+)?(?:installed|drilled|on[- ]?site|on (?:the )?property|in place)/i },
  { category: 'Water', label: 'Shared well', re: /shared\s+well|community\s+well/i },
  { category: 'Water', label: 'Well needed', re: /(?:buyer|new owner)\s+(?:to|must)\s+(?:install|drill)\s+(?:a\s+)?well|well\s+(?:needed|required)/i },
  { category: 'Septic', label: 'Septic installed', re: /septic\s+(?:system\s+)?(?:is\s+)?(?:installed|in place|approved and installed)/i },
  { category: 'Septic', label: 'Septic approved', re: /(?:septic|onsite sewage)\s+(?:design|permit|approval)\s+(?:is\s+)?(?:approved|completed|available)|approved\s+septic/i },
  { category: 'Septic', label: 'Perc test mentioned', re: /perc(?:olation)?\s+test(?:ed|ing)?|soil\s+test(?:ed|ing)?\s+for\s+septic/i },
  { category: 'Septic', label: 'Septic needed', re: /(?:buyer|new owner)\s+(?:to|must)\s+install\s+(?:a\s+)?septic|septic\s+(?:needed|required)/i },
  { category: 'Access', label: 'Road access mentioned', re: /(?:legal|recorded|year[- ]round|paved|gravel)\s+(?:road\s+)?access|access\s+(?:from|off|via)/i },
  { category: 'Access', label: 'Driveway installed', re: /driveway\s+(?:is\s+)?(?:installed|in place|cut in|completed)/i },
  { category: 'Site work', label: 'Building pad prepared', re: /(?:building|home|house)\s+(?:pad|site)\s+(?:is\s+)?(?:prepared|excavated|graded|ready)|graded\s+building\s+(?:pad|site)/i },
  { category: 'Survey', label: 'Survey mentioned', re: /(?:recent|recorded|boundary)\s+survey|surveyed\s+(?:property|parcel|lot)|corners\s+(?:are\s+)?marked/i },
  { category: 'Restrictions', label: 'CC&Rs or HOA mentioned', re: /\b(?:cc&?rs?|covenants?|hoa|homeowners association)\b/i },
  { category: 'Restrictions', label: 'Manufactured homes mentioned', re: /manufactured\s+homes?\s+(?:are\s+)?(?:allowed|permitted|not allowed|prohibited)/i },
  { category: 'Financing', label: 'Owner financing mentioned', re: /owner\s+(?:will\s+)?financ(?:e|ing)|seller\s+financ(?:e|ing)/i },
  { category: 'Improvements', label: 'Existing structure mentioned', re: /(?:shop|barn|garage|cabin|outbuilding)\s+(?:is\s+)?(?:on (?:the )?property|included|already built|in place)/i },
  { category: 'Utilities', label: 'Utilities unverified', re: /buyer\s+to\s+verify\s+(?:all\s+)?utilities|utilities\s+(?:are\s+)?unknown/i }
];

const SITE_NAMES = {
  'zillow.com': 'Zillow', 'realtor.com': 'Realtor.com', 'redfin.com': 'Redfin', 'trulia.com': 'Trulia', 'homes.com': 'Homes.com',
  'landwatch.com': 'LandWatch', 'land.com': 'Land.com', 'landsofamerica.com': 'Lands of America', 'landandfarm.com': 'Land And Farm',
  'movoto.com': 'Movoto', 'coldwellbanker.com': 'Coldwell Banker', 'century21.com': 'Century 21', 'kw.com': 'Keller Williams',
  'remax.com': 'RE/MAX', 'compass.com': 'Compass', 'loopnet.com': 'LoopNet', 'crexi.com': 'Crexi', 'unitedcountry.com': 'United Country',
  'point2homes.com': 'Point2', 'estately.com': 'Estately', 'har.com': 'HAR', 'opendoor.com': 'Opendoor', 'mlslistings.com': 'MLSListings'
};
const LISTING_SITES = new Set(Object.keys(SITE_NAMES));

const clean = (v = '') => String(v ?? '').replace(/\s+/g, ' ').trim();
const normalizeIdentity = (v = '') => clean(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
const tokensOf = v => clean(v).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
const positive = v => { const n = Number(v); return v !== null && v !== '' && Number.isFinite(n) && n > 0 ? n : null; };

// ---------- input ----------

const DIRECTIONS = new Set(['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW', 'NORTH', 'SOUTH', 'EAST', 'WEST']);
const SUFFIXES = new Set(['RD', 'ROAD', 'ST', 'STREET', 'AVE', 'AV', 'AVENUE', 'LN', 'LANE', 'DR', 'DRIVE', 'CT', 'COURT', 'HWY', 'HIGHWAY',
  'RT', 'RTE', 'ROUTE', 'WAY', 'WY', 'BLVD', 'BOULEVARD', 'PL', 'PLACE', 'TRL', 'TRAIL', 'LOOP', 'CIR', 'CIRCLE', 'PKWY', 'PARKWAY', 'TER', 'TERRACE']);

export function streetParts(street = '') {
  const tokens = tokensOf(street);
  const number = /^\d+[A-Z]?$/.test(tokens[0] || '') ? tokens[0] : '';
  const rest = number ? tokens.slice(1) : tokens;
  let words = rest.filter(w => !DIRECTIONS.has(w) && !SUFFIXES.has(w));
  if (!words.length) words = rest.filter(w => !DIRECTIONS.has(w));
  return { number, words };
}

export function parseInput(body = {}) {
  const parcelId = clean(body.parcelId);
  const address = clean(body.address);
  const county = clean(body.county).replace(/\s+County$/i, '');
  const parts = address.split(',').map(clean).filter(Boolean);
  const street = clean(body.street) || parts[0] || '';
  let city = clean(body.city) || parts[1] || '';
  const zip = clean(body.zip) || (address.match(/\b\d{5}\b/) || [])[0] || (city.match(/\b\d{5}\b/) || [])[0] || '';
  const stateInCity = (city.match(/,?\s+([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/) || [])[1] || '';
  // Montana parcels carry "BILLINGS, MT 59101" in one city field.
  city = clean(city.replace(/,?\s+[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?$/, '').replace(/\b\d{5}(?:-\d{4})?\b/, ''));
  if (/^\d+$/.test(city)) city = '';
  const state = (clean(body.state).toUpperCase().match(/^[A-Z]{2}$/) || [])[0] || stateInCity || COUNTY_STATE[county.toLowerCase()] || '';
  const acres = [positive(body.acres), positive(body.mappedAcres)].filter(v => v != null);
  return { parcelId, address, county, street, city, zip, state, acres, ...streetParts(street) };
}

export function buildQuery(input) {
  if (!input.street) return '';
  const id = normalizeIdentity(input.parcelId).length >= 6 ? input.parcelId : '';
  const where = [input.city, input.state, input.zip].filter(Boolean).join(' ');
  const head = id ? `("${input.street}" OR "${id}")` : `"${input.street}"`;
  return clean(`${head} ${where}`);
}

// ---------- search (the only network calls) ----------

async function searchFetch(url, init) {
  const host = new URL(url).hostname;
  if (!SEARCH_API_HOSTS.includes(host)) throw new Error(`Listing search may only call the search APIs, not ${host}.`);
  return fetchWithTimeout(url, { ...init, label: 'listing-search', agency: host === 'google.serper.dev' ? 'Serper' : 'Google Custom Search' }, 20000);
}

async function serperSearch(env, query) {
  const r = await searchFetch('https://google.serper.dev/search', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-KEY': env.SERPER_API_KEY }, body: JSON.stringify({ q: query, num: 10 }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || `Serper search returned ${r.status}`);
  return (data.organic || []).map(x => ({ title: x.title, link: x.link, snippet: x.snippet, displayLink: x.displayLink || '', date: x.date, attributes: x.attributes, priceRange: x.priceRange }));
}

async function googleSearch(env, query) {
  const u = new URL('https://www.googleapis.com/customsearch/v1');
  u.searchParams.set('key', env.GOOGLE_SEARCH_API_KEY); u.searchParams.set('cx', env.GOOGLE_SEARCH_ENGINE_ID);
  u.searchParams.set('q', query); u.searchParams.set('num', '10');
  const r = await searchFetch(u.toString(), {});
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error?.message || `Google search returned ${r.status}`);
  return (data.items || []).map(x => ({ title: x.title, link: x.link, snippet: x.snippet, displayLink: x.displayLink || '', pagemap: x.pagemap }));
}

function providerFor(env = {}) {
  const set = v => typeof v === 'string' ? v.trim() !== '' : Boolean(v);
  if (set(env.SERPER_API_KEY)) return { name: 'Serper', search: serperSearch };
  if (set(env.GOOGLE_SEARCH_API_KEY) && set(env.GOOGLE_SEARCH_ENGINE_ID)) return { name: 'Google Custom Search', search: googleSearch };
  return null;
}

// ---------- text helpers ----------

// Agent, broker and "owned by" names are cut from any text we return or cache.
const NAME_LEAD = /\b(listed by|listing (?:agent|provided by|courtesy of)|courtesy of|presented by|brokered by|listing broker|owned by|(?:agent|broker|owner)\s*:)\s*([^.|·•;\n]{1,80})/gi;
export function redactNames(text = '') {
  return clean(text).replace(NAME_LEAD, (m, lead, name) => (/^[A-Z]/.test(name) ? `${lead} [name removed]` : m));
}

const META_TEXT_KEYS = ['og:description', 'twitter:description', 'description', 'og:title', 'zillow_fb:description'];
function structuredText(item) {
  const out = [];
  const attrs = item.attributes && typeof item.attributes === 'object' ? item.attributes : {};
  for (const [k, v] of Object.entries(attrs)) if (typeof v === 'string' || typeof v === 'number') out.push(`${k}: ${v}`);
  if (typeof item.priceRange === 'string') out.push(`Price: ${item.priceRange}`);
  for (const m of item.pagemap?.metatags || []) for (const k of META_TEXT_KEYS) if (typeof m?.[k] === 'string') out.push(m[k]);
  return out.join(' . ');
}
const itemText = item => clean(`${item.title || ''} . ${item.snippet || ''} . ${structuredText(item)}`);

function hostOf(link) { try { return new URL(link).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } }
function siteKey(host) { const parts = host.split('.'); return parts.slice(-2).join('.'); }
export function siteName(host) { return SITE_NAMES[siteKey(host)] || host; }

// ---------- matching ----------

function hasSequence(tokens, seq) {
  if (!seq.length) return false;
  for (let i = 0; i + seq.length <= tokens.length; i++) if (seq.every((t, j) => tokens[i + j] === t)) return true;
  return false;
}
// Street numbers that sit right before the street name (within 3 tokens: directional, etc.).
function numbersBefore(tokens, word) {
  const nums = [];
  tokens.forEach((t, i) => { if (t !== word) return; for (let j = Math.max(0, i - 3); j < i; j++) if (/^\d+[A-Z]?$/.test(tokens[j])) nums.push(tokens[j]); });
  return nums;
}

export function scoreListingMatch(item, input, extracted = extractListing(item)) {
  const text = itemText(item);
  const tokens = tokensOf(text);
  const signals = [], conflicts = [];
  let score = 0;
  const parcelNorm = normalizeIdentity(input.parcelId);
  const parcelMatch = parcelNorm.length >= 6 && normalizeIdentity(text).includes(parcelNorm);
  if (parcelMatch) { score += 60; signals.push('Parcel number match'); }

  const { number, words } = input;
  let addressMatch = false;
  if (number && words.length) {
    const before = numbersBefore(tokens, words[0]);
    const numberNext = before.includes(number);
    const allWords = words.every(w => tokens.includes(w));
    if (numberNext && allWords) { score += 45; addressMatch = true; signals.push('Street number and name match'); }
    else if (numberNext) { score += 30; addressMatch = true; signals.push('Street number and partial name match'); }
    else if (before.length && allWords) conflicts.push('Different street number on the same street');
  }
  const cityTokens = tokensOf(input.city);
  const cityMatch = cityTokens.length > 0 && hasSequence(tokens, cityTokens);
  if (cityMatch) { score += 10; signals.push('City match'); }
  const zipMatch = Boolean(input.zip) && tokens.includes(input.zip);
  if (zipMatch) { score += 12; signals.push('ZIP match'); }
  if (input.state && tokens.includes(input.state)) { score += 3; signals.push('State match'); }

  // A result naming another city or ZIP right after a state code ("…, Hayden, ID 83835").
  const upper = clean(text).toUpperCase();
  const statePlaces = [...upper.matchAll(/,\s*([A-Z][A-Z .'-]{1,30}?)\s*,\s*([A-Z]{2})\b\s*(\d{5})?/g)]
    .filter(m => (!input.state || m[2] === input.state) && !/\bCOUNTY$/.test(m[1].trim()));
  if (!zipMatch && input.zip && statePlaces.some(m => m[3] && m[3] !== input.zip)) conflicts.push('Different ZIP');
  if (!cityMatch && cityTokens.length && statePlaces.length && statePlaces.every(m => tokensOf(m[1]).join(' ') !== cityTokens.join(' '))) conflicts.push('Different city');

  if (extracted.acres != null && input.acres.length) {
    const near = input.acres.some(a => Math.abs(extracted.acres - a) <= Math.max(0.3, a * 0.15));
    const far = input.acres.every(a => Math.abs(extracted.acres - a) > Math.max(0.5, a * 0.35));
    if (near) { score += 10; signals.push('Acreage within tolerance'); }
    else if (far) conflicts.push('Different acreage');
  }
  // An index page ("Rathdrum, ID Homes for Sale", "120 listings") lists many properties; a price
  // or status on it is not this parcel's.
  if (/\b(?:homes|houses|land|lots|properties|real estate)\s+for\s+sale\s+in\b|\b\d+\s+(?:homes|listings|properties|results)\b|\breal estate\s*(?:&|and)\s*homes\b/i.test(clean(item.title))) conflicts.push('Search results page, not a single listing');
  score -= conflicts.length * 40;
  score = Math.max(0, Math.min(100, score));
  const identified = parcelMatch || addressMatch;
  const accepted = identified && score >= 50;
  const confidence = accepted ? (score >= 70 && !conflicts.length ? 'high' : 'medium') : 'low';
  const label = score >= 70 ? 'Strong match' : score >= 50 ? 'Probable match' : score >= 25 ? 'Possible match' : 'Weak match';
  return { score, label, signals, conflicts, accepted, confidence };
}

// ---------- extraction (search result text and structured data only) ----------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const DATE_RE = '((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}/\\d{1,2}/\\d{2,4}|\\d{4}-\\d{2}-\\d{2})';
const iso = (y, m, d) => (y > 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31) ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;

export function parseDate(raw, now = Date.now()) {
  const s = clean(raw).toLowerCase();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return iso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); if (m) return iso(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
  m = s.match(/^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/); if (m && MONTHS[m[1].slice(0, m[1] === 'sept' ? 4 : 3)]) return iso(+m[3], MONTHS[m[1].slice(0, 3)], +m[2]);
  m = s.match(/^(\d+)\s+(hour|day|week|month|year)s?\s+ago$/);
  if (m) { const ms = { hour: 3.6e6, day: 864e5, week: 6048e5, month: 2592e6, year: 31536e6 }[m[2]] * +m[1]; return new Date(now - ms).toISOString().slice(0, 10); }
  if (s === 'yesterday') return new Date(now - 864e5).toISOString().slice(0, 10);
  return null;
}

function money(num, unit) {
  let v = Number(String(num).replace(/,/g, ''));
  if (!Number.isFinite(v)) return null;
  const u = (unit || '').toLowerCase();
  if (u === 'k') v *= 1e3; else if (u === 'm' || u === 'million') v *= 1e6;
  return v >= 5000 && v < 1e9 ? Math.round(v) : null;
}

// The words right before a price say whether it is a sold or a list price ("sold on Mar 3, 2024
// for $X", "Sold: $X", "listed for $X", "List price $X", "for sale - $X").
const SOLD_CTX = /(?:\bsold\b[^$.]{0,30}?|\bsale\s+price|\bclosed(?:\s+at)?)\s*:?\s*$/i;
const LIST_CTX = /(?:\blist(?:ed|ing)?\b[^$.]{0,30}?|\basking(?:\s+price)?|\boffered\s+at|\bpriced\s+at|\bfor\s+sale\b[^$.]{0,15}?|\bprice)\s*:?\s*[-–—]?\s*$/i;
const SKIP_BEFORE = /(?:zestimate|estimate[d]?|est\.|assessed|tax(?:es)?|rent(?:al)?|hoa|value|valuation|per\s+acre)[^$]{0,20}$/i;
const SKIP_AFTER = /^\s*(?:\/\s*(?:mo|month|sq|sqft|ft|acre|ac)|per\s+(?:month|sq|acre)|a\s+month|\/?\s*sq\.?\s*ft)/i;

function findPrices(text) {
  const out = [];
  const re = /\$\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|m|million)?\b/gi;
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 40), m.index), after = text.slice(m.index + m[0].length, m.index + m[0].length + 20);
    if (SKIP_BEFORE.test(before) || SKIP_AFTER.test(after)) continue;
    const value = money(m[1], m[2]); if (value == null) continue;
    const near = before.replace(/.*[.;|]\s*/, '');
    const type = SOLD_CTX.test(near) ? 'sold' : LIST_CTX.test(near) ? 'list' : null;
    out.push({ value, type });
  }
  return out;
}

function statusOf(text) {
  const t = text.toLowerCase();
  if (/\b(?:pending|under contract|contingent)\b/.test(t)) return 'pending';
  if (/\b(?:off[- ]market|not (?:currently )?(?:for sale|listed|on the market)|no longer (?:available|for sale|listed)|withdrawn|listing (?:expired|removed))\b/.test(t)) return 'off-market';
  const history = t.replace(/\b(?:last|previously|prior(?:ly)?)\s+sold\b[^.]*/g, ' ');
  const soldNow = /(?:^|[\s|.:-])sold\b(?!\s+(?:by|homes|properties|listings|comps))|\brecently sold\b/.test(history);
  const active = /\b(?:for sale|active listing|status:?\s*active|new listing|just listed|listed (?:for|at)|price (?:reduced|drop|cut)|now available)\b/.test(t);
  if (soldNow && !active) return 'sold';
  if (active) return 'active';
  return null;
}

function attr(item, ...names) {
  const attrs = item.attributes && typeof item.attributes === 'object' ? item.attributes : {};
  for (const [k, v] of Object.entries(attrs)) if (names.some(n => k.toLowerCase().replace(/[^a-z]/g, '') === n)) return clean(v);
  for (const meta of item.pagemap?.metatags || []) for (const n of names) for (const k of [`zillow_fb:${n}`, `product:${n}`, n]) if (typeof meta?.[k] === 'string') return clean(meta[k]);
  return '';
}
const firstNum = (s, re) => { const m = String(s || '').match(re); return m ? Number(m[1].replace(/,/g, '')) : null; };

export function extractListing(item, now = Date.now()) {
  const text = itemText(item);
  const lower = text.toLowerCase();
  // Price: structured first (Serper attributes, Google pagemap offer/metatags), then the text.
  let price = null, priceType = null;
  const sAttr = attr(item, 'soldprice', 'saleprice', 'lastsoldprice');
  const lAttr = attr(item, 'listprice', 'listingprice', 'askingprice');
  const pAttr = attr(item, 'price', 'priceamount') || clean(item.pagemap?.offer?.[0]?.price || item.pagemap?.metatags?.[0]?.['og:price:amount'] || '');
  const fromAttr = s => { const m = String(s).match(/\$?\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|m|million)?/i); return m ? money(m[1], m[2]) : null; };
  if (sAttr && fromAttr(sAttr) != null) { price = fromAttr(sAttr); priceType = 'sold'; }
  else if (lAttr && fromAttr(lAttr) != null) { price = fromAttr(lAttr); priceType = 'list'; }
  const prices = findPrices(text);
  const status = (() => {
    const s = attr(item, 'status', 'listingstatus').toLowerCase();
    if (/pending|contingent|under contract/.test(s)) return 'pending';
    if (/sold|closed/.test(s)) return 'sold';
    if (/off/.test(s)) return 'off-market';
    if (/active|for sale/.test(s)) return 'active';
    return statusOf(text);
  })();
  if (price == null) {
    const typed = prices.find(p => p.type === (status === 'sold' || status === 'off-market' ? 'sold' : 'list')) || prices.find(p => p.type);
    if (typed) { price = typed.value; priceType = typed.type; }
    // A schema.org Offer price on an active or pending listing is its asking price.
    else if (pAttr && fromAttr(pAttr) != null) { price = fromAttr(pAttr); priceType = item.pagemap?.offer?.[0]?.price && (status === 'active' || status === 'pending') ? 'list' : null; }
    else if (prices.length) { price = prices[0].value; priceType = null; }
  }
  // A bare "Price $X" on a sold listing is not labelled list; leave its type unknown.
  if (priceType === 'list' && status === 'sold' && !/\blist(?:ed|ing)?\b/i.test(text)) priceType = null;

  let daysOnMarket = firstNum(attr(item, 'daysonmarket', 'daysonzillow', 'timeonzillow'), /(\d{1,4})/);
  if (daysOnMarket == null) daysOnMarket = firstNum(lower, /(\d{1,4})\s+days?\s+on\s+(?:zillow|market|redfin|realtor\.com|trulia|homes\.com|site|landwatch)/);
  if (daysOnMarket == null) daysOnMarket = firstNum(lower, /(?:days on (?:market|zillow|redfin|site)|time on (?:zillow|market))\s*:?\s*(\d{1,4})/);

  const dateAfter = re => { const m = lower.match(new RegExp(re + '\\s*:?\\s*(?:on\\s+)?' + DATE_RE, 'i')); return m ? parseDate(m[1], now) : null; };
  const soldDate = parseDate(attr(item, 'solddate', 'saledate', 'lastsolddate'), now)
    || dateAfter('sold(?:\\s+for\\s+\\$[\\d,.]+\\s*[km]?)?') || dateAfter('sold\\s+date') || dateAfter('closed');
  const listDate = parseDate(attr(item, 'listdate', 'listeddate', 'listingdate'), now)
    || dateAfter('(?:listed|list date|listing date|on market since|new listing)');

  const beds = firstNum(attr(item, 'beds', 'bedrooms', 'bd'), /(\d{1,2})/) ?? firstNum(lower, /\b(\d{1,2})\s*(?:bd|bds|beds?|bedrooms?|br)\b/);
  const baths = firstNum(attr(item, 'baths', 'bathrooms', 'ba'), /(\d{1,2}(?:\.\d)?)/) ?? firstNum(lower, /\b(\d{1,2}(?:\.\d)?)\s*(?:ba|baths?|bathrooms?)\b/);
  // Acres: an "Acres" attribute, a "Lot size" attribute stated in acres, else "2.5 acres" /
  // "10,890 sqft lot" in the text.
  const acreAttr = attr(item, 'acres', 'acreage'), lotAttr = attr(item, 'lotsize');
  let acres = acreAttr ? firstNum(acreAttr, /(\d[\d,]*(?:\.\d+)?)/) : /acre|\bac\b/i.test(lotAttr) ? firstNum(lotAttr, /(\d[\d,]*(?:\.\d+)?)/) : null;
  if (acres == null) {
    const a = firstNum(lower, /(\d[\d,]*(?:\.\d+)?)\s*(?:\+\/-\s*|±\s*)?(?:acres?|ac)\b/);
    const sqftLot = firstNum(lower, /(\d[\d,]{2,})\s*(?:sq\.?\s*ft\.?|sqft|square feet)\s+lot\b/);
    acres = a ?? (sqftLot != null ? Math.round(sqftLot / 43560 * 100) / 100 : null);
  }
  if (acres != null && !(acres > 0 && acres < 100000)) acres = null;

  const dateText = clean(item.date || (item.snippet || '').match(new RegExp('^' + DATE_RE, 'i'))?.[1]
    || item.pagemap?.metatags?.[0]?.['article:modified_time'] || item.pagemap?.metatags?.[0]?.['og:updated_time'] || '');
  const snippetDate = parseDate(dateText.slice(0, 10).match(/^\d{4}-\d{2}-\d{2}$/) ? dateText.slice(0, 10) : dateText, now);

  const host = hostOf(item.link);
  return {
    price, priceType, status, daysOnMarket, listDate, soldDate,
    beds: Number.isFinite(beds) ? beds : null, baths: Number.isFinite(baths) ? baths : null,
    acres, source: host, sourceName: siteName(host), url: item.link || null,
    title: redactNames(item.title), snippetDate
  };
}

export function extractClaims(text) {
  const claims = [];
  for (const pattern of LISTING_CLAIM_PATTERNS) {
    const match = text.match(pattern.re);
    if (!match) continue;
    const i = Math.max(0, match.index - 120), j = Math.min(text.length, match.index + match[0].length + 180);
    claims.push({ category: pattern.category, label: pattern.label, evidence: redactNames(text.slice(i, j)) });
  }
  return claims;
}

const hasListingFields = l => l.price != null || l.status != null || l.daysOnMarket != null || l.listDate != null || l.soldDate != null;
const newest = l => [l.soldDate, l.listDate, l.snippetDate].filter(Boolean).sort().pop() || '';
const CONF_RANK = { high: 2, medium: 1, low: 0 };

// Pure: search items -> the response body (minus provider/searchCalls).
export function analyzeResults(items, input, now = Date.now()) {
  const candidates = [];
  for (const item of items || []) {
    if (!item?.link) continue;
    const source = hostOf(item.link); if (!source) continue;
    const listing = extractListing(item, now);
    const match = scoreListingMatch(item, input, listing);
    if (match.score < 25 && !match.accepted) continue;
    const combined = clean(`${item.title || ''}. ${item.snippet || ''}`);
    candidates.push({
      title: redactNames(item.title), url: item.link, source, snippet: redactNames(item.snippet),
      matchScore: match.score, matchQuality: match.label, matchSignals: match.signals, matchConflicts: match.conflicts,
      confidence: match.confidence, accepted: match.accepted, claims: extractClaims(combined),
      listing: { ...listing, confidence: match.confidence, matchScore: match.score, matchSignals: match.signals, knownListingSite: LISTING_SITES.has(siteKey(source)) }
    });
  }
  candidates.sort((a, b) => b.matchScore - a.matchScore || b.claims.length - a.claims.length);
  const reliable = candidates.filter(x => x.accepted).slice(0, 5);
  const strip = ({ accepted, listing, ...rest }) => ({ ...rest, listing: accepted && hasListingFields(listing) ? listing : null });
  const listings = reliable.map(x => x.listing).filter(hasListingFields)
    .sort((a, b) => CONF_RANK[b.confidence] - CONF_RANK[a.confidence] || newest(b).localeCompare(newest(a)) || b.matchScore - a.matchScore);
  const base = { searchedAddress: [input.street, input.city, input.state, input.zip].filter(Boolean).join(', ') || input.address, origin: 'public-web-search', unverified: true, note: UNVERIFIED_NOTE };
  if (!reliable.length) return { status: 'none', summary: 'No reliable listing found', confidence: 'Low', matchQuality: candidates[0]?.matchQuality || 'No reliable match', ...base, claims: [], matches: candidates.slice(0, 3).map(strip), listing: null, listings: [] };
  const claimMap = new Map();
  for (const source of reliable) for (const claim of source.claims) {
    const key = `${claim.category}|${claim.label}`;
    if (!claimMap.has(key)) claimMap.set(key, { ...claim, sourceTitle: source.title, source: source.source, url: source.url, matchQuality: source.matchQuality, matchScore: source.matchScore });
  }
  const claims = [...claimMap.values()];
  const top = reliable[0];
  return {
    status: 'found', summary: claims.length ? `${claims.length} listing claim${claims.length === 1 ? '' : 's'} identified` : 'Matching listing found',
    confidence: top.matchScore >= 70 ? 'High' : 'Moderate', matchQuality: top.matchQuality, matchScore: top.matchScore, ...base,
    claims, matches: reliable.map(strip), listing: listings[0] || null, listings
  };
}

export async function handleListingEvidence(request, env = {}, ctx) {
  const body = await request.json().catch(() => ({}));
  const input = parseInput(body);
  if (!input.parcelId && !input.address && !input.street) return json({ error: 'Parcel identifier or address required' }, 400);
  if (!input.street) return json({ status: 'none', summary: 'No situs address available', confidence: 'Low', matchQuality: 'No reliable match', claims: [], matches: [], listing: null, listings: [], origin: 'public-web-search', unverified: true, searchCalls: 0 });
  const provider = providerFor(env);
  if (!provider) return json({ status: 'unavailable', error: 'Set SERPER_API_KEY or GOOGLE_SEARCH_API_KEY plus GOOGLE_SEARCH_ENGINE_ID in Cloudflare.', claims: [], matches: [], listing: null, listings: [], searchCalls: 0 }, 503, 'no-store');
  const query = buildQuery(input);
  // Cache key: the query and the matching inputs (address, parcel number, acreage). No names.
  const key = { v: 1, provider: provider.name, query, parcelId: input.parcelId, acres: input.acres };
  let calls = 0;
  try {
    const result = await cachedJson(CACHE_PREFIX, key, CACHE_TTL_S, async () => {
      calls++;
      const items = await provider.search(env, query);
      return { ...analyzeResults(items, input), provider: provider.name };
    }, { isValid: v => v && (v.status === 'found' || v.status === 'none'), ctx });
    return json({ ...result, searchCalls: calls, cached: calls === 0 }, 200, 'private, max-age=600');
  } catch (error) {
    return json({ status: 'unavailable', error: `Listing search failed: ${error?.message || 'search provider error'}`, provider: provider.name, claims: [], matches: [], listing: null, listings: [], searchCalls: calls }, 502, 'no-store');
  }
}
