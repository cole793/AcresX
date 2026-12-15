// No owner names or mailing addresses leave the Worker (owner decision, 2026-10-29).
//
// Every /api/* route runs against a stubbed fetch whose answers carry owner and mailing fields
// (the field names the county, state and well layers really use; the values are placeholders).
// No response body, and no Cache API write, may contain one of those field names or values.
// caches.default is faked; fetch is stubbed (no network).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { configureUpstream } from '../src/shared/upstream.js';
import { PERSONAL_FIELD, withoutPersonalFields, responseWithoutPersonalFields } from '../src/shared/personal-fields.js';
import { RATE_LIMIT_RETRY_MS } from '../src/states/idaho/parcels.js';
import { montanaBillYear } from '../src/counties/yellowstone-tax.js';

// Owner and mailing fields as the upstream layers name them, with placeholder values.
const PLANTED = {
  OwnerName: 'PLACEHOLDER OWNER', OwnerAddress1: '1 PLACEHOLDER MAIL ST', OwnerAddress2: 'PLACEHOLDER UNIT', OwnerAddress3: '',
  OwnerCity: 'PLACEHOLDER CITY', OwnerState: 'MT', OwnerZipCode: '00000', CareOfTaxpayer: 'PLACEHOLDER CARE OF', // Montana cadastral
  OWNER: 'PLACEHOLDER OWNER', OWNER_NAME: 'PLACEHOLDER OWNER', MAILADDRESS1: '1 PLACEHOLDER MAIL ST', MAILCITY: 'PLACEHOLDER CITY', MAILZIP: '00000', // Yellowstone, IDWR parcels
  OWNER1: 'PLACEHOLDER OWNER', OWNER2: 'PLACEHOLDER OWNER TWO', PUBLIC_STD: 'PLACEHOLDER OWNER', MAIL_ADD1: '1 PLACEHOLDER MAIL ST', MAIL_CITY: 'PLACEHOLDER CITY', MAIL_ZIP: '00000', // Idaho statewide
  Owner: 'PLACEHOLDER OWNER', // IDWR wells
  owner_name: 'PLACEHOLDER OWNER', taxpayer_name: 'PLACEHOLDER TAXPAYER', // Spokane assessor
  Owner_Primary: 'PLACEHOLDER OWNER', Recipient_Primary: 'PLACEHOLDER OWNER', DeliveryAddr_Primary: '1 PLACEHOLDER MAIL ST', LastLine_Primary: 'PLACEHOLDER CITY', // Kootenai assessor
  file_as_na: 'PLACEHOLDER OWNER', last_name: 'PLACEHOLDER LAST', first_name: 'PLACEHOLDER FIRST', owner_id: 'PLACEHOLDER OWNER ID', addr_line1: '1 PLACEHOLDER MAIL ST', // Stevens assessor
  addr_line2: 'PLACEHOLDER UNIT', addr_line3: '', addr_city: 'PLACEHOLDER CITY', addr_state: 'WA', addr_zip: '00000'
};
const PLANTED_VALUE = /PLACEHOLDER/;
// Derived well-match evidence (booleans and a 0-100 score, no names) that keeps its key.
const ALLOWED_KEYS = new Set(['ownerMatch', 'ownerSimilarity', 'ownerChecked']);

const PARCEL = 'P1234567';
// Stevens parcel numbers are 7 digits (src/counties/stevens-assessor.js).
const STEVENS_PARCEL = '0231200';
// Spokane parcel numbers are 5 digits, a dot and 4 digits (src/counties/spokane-assessor.js).
const SPOKANE_PARCEL = '35204.2729';
const LON = -117.4, LAT = 47.6;
const ring = [[LON, LAT], [LON + 0.002, LAT], [LON + 0.002, LAT + 0.002], [LON, LAT + 0.002], [LON, LAT]];
const polygon = { type: 'Polygon', coordinates: [ring] };

// Attributes that let each route find something (every parcel id field is the test parcel), plus
// the planted owner and mailing fields.
const attributes = {
  OBJECTID: 1, PARCELID: PARCEL, Geocode: PARCEL, GEOCODE: PARCEL, GEO_CODE: PARCEL, TAX_ID: PARCEL, PARCEL_ID: PARCEL, PIN: PARCEL, PID: PARCEL, PID_NUM: SPOKANE_PARCEL,
  PARCELN: STEVENS_PARCEL, ParcelNumber: PARCEL, County: 'Ada', COUNTY: 'Kootenai', SITE_ADD: '100 SITE RD', AddressLine1: '100 SITE RD', site_address: '100 SITE RD',
  ZONECLASS: 'RR-5', ZONEDESC: 'Rural Residential 5', ZONING: 'AS', ZONE: 'A-1', ZONE_NAME: 'Agricultural', JURISDICTION: 'Test County', NAME: 'TEST UTILITY',
  PERMITNUM: 'B-1', PERMITTYPE: 'Residential', WellTagNr: 'BAA123', WellID: 5, TotalDepth: 200, CompletedDepth: 200, WellUse: 'Domestic',
  gwicid: 1000, total_depth_ft_bgs: 150, VAL_TOTAL: 1000, TotalValue: 1000, FLD_ZONE: 'X', WETLAND_TYPE: 'Freshwater Emergent Wetland',
  ...PLANTED
};
const esriFeature = { attributes, geometry: { x: LON + 0.001, y: LAT + 0.001, rings: [ring], spatialReference: { wkid: 4326 } } };
const geoFeature = { type: 'Feature', id: 1, geometry: polygon, properties: attributes };

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
function params(url, init) {
  const out = new URLSearchParams(url.search);
  const body = init?.body;
  if (body instanceof URLSearchParams) for (const [k, v] of body) out.set(k, v);
  else if (typeof body === 'string' && !body.trim().startsWith('{')) for (const [k, v] of new URLSearchParams(body)) out.set(k, v);
  return out;
}
// Personal fields named in an upstream request's outFields, as `host/path: field`.
const requestedPersonal = [];
// Every upstream request's host and outFields.
const requestedFields = [];
// A layer answers with the fields asked for (all of them for outFields '*'), like ArcGIS does.
function askedFor(p, url) {
  const asked = p.get('outFields');
  requestedFields.push({ host: url.hostname, outFields: asked });
  // GWIC site names are the well owner's name; only that layer has the field.
  const layer = url.hostname === 'mbmgmap.mtech.edu' ? { ...attributes, site_name: 'PLACEHOLDER OWNER * TOWN MT' } : attributes;
  if (!asked || asked === '*') return layer;
  const exact = asked.split(',').map(s => s.trim()), names = exact.map(s => s.toLowerCase());
  for (const name of Object.keys(PLANTED)) if (exact.includes(name)) requestedPersonal.push(`${url.hostname}${url.pathname}: ${name}`);
  if (exact.includes('site_name') && layer !== attributes) requestedPersonal.push(`${url.hostname}${url.pathname}: site_name`);
  return Object.fromEntries(Object.entries(layer).filter(([k]) => names.includes(k.toLowerCase())));
}
function reply(input, init) {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const p = params(url, init);
  // County treasurer pages (/api/property-tax): real tax markup next to planted owner, taxpayer,
  // mailing, receipt and grantor labels.
  if (TAX_PAGES[url.hostname]) return new Response(TAX_PAGES[url.hostname](), { status: 200, headers: { 'Content-Type': 'text/html' } });
  if (url.hostname === 'gis.dnrc.mt.gov' && p.get('outFields') === 'PARCELID,AssessmentCode') return json({ features: [{ attributes: { PARCELID: MT_PARCEL, AssessmentCode: '00RHH41234', ...PLANTED } }] });
  if (url.hostname === 'sdmdataaccess.sc.egov.usda.gov') return json({ Table: [['mukey', 'muname'], ['1', 'Test loam']], ...PLANTED });
  if (url.hostname === 'google.serper.dev') return json({ organic: [{ title: `100 SITE RD ${PARCEL} land for sale`, link: 'https://listing.example/1', snippet: 'Power on site. Well installed.', ...PLANTED }] });
  // The Spokane jurisdiction layer names unincorporated land 'Spokane County' (it decides county
  // vs city zoning, so the generic NAME below would read as a city).
  if (url.pathname.includes('SCOUT/PermittingLookup/MapServer/0/query')) return json({ features: [{ ...esriFeature, attributes: { NAME: 'Spokane County', MUNITYP: 'Other', ...PLANTED } }], ...PLANTED });
  if (/\/query$/.test(url.pathname) || /identify$/.test(url.pathname)) {
    const attrs = askedFor(p, url);
    return json(p.get('f') === 'geojson'
      ? { type: 'FeatureCollection', features: [{ ...geoFeature, properties: attrs }], ...PLANTED }
      : { features: [{ ...esriFeature, attributes: attrs }], results: [{ attributes: attrs }], ...PLANTED });
  }
  return json({ value: 1000, elements: [], results: [], features: [esriFeature], ...PLANTED });
}

// Montana parcel numbers are 17 digits (src/counties/yellowstone-tax.js, gallatin-tax.js).
const MT_PARCEL = '06069905302080000';
const PLANTED_HTML = '<span id="MainContent_OwnerName_dlOwner_txtNameLabel_0">PLACEHOLDER OWNER</span><span id="MainContent_Taxpayer_dlTaxpayer_addressLabel_0">1 PLACEHOLDER MAIL ST</span>'
  + '<span id="_ctl0_ContentPlaceHolder1_lblOwners">PLACEHOLDER OWNER</span><span id="_ctl0_ContentPlaceHolder1_lblMailing">1 PLACEHOLDER MAIL ST</span><span id="_ctl0_ContentPlaceHolder1_lblReceipt">PLACEHOLDER 1</span>'
  + '<table><tr><td>Owner:</td><td>PLACEHOLDER OWNER</td></tr><tr><td>Grantor</td><td>PLACEHOLDER SELLER</td></tr><tr><td>Receipt</td><td>PLACEHOLDER 2</td></tr></table>';
const TAX_PAGES = {
  'cp.spokanecounty.org': () => `<html><body>${PLANTED_HTML}<span id="lblDateAs"><b>Data As Of: 11/14/2026</b></span><table id="MainContent_TaxInfo_GridView16"><tr><td></td><td>Total Taxes for 2026</td><td>1,000.00</td><td>0.00</td></tr><tr><td>2026</td><td>A/V Property Tax</td><td>1,000.00</td><td>0.00</td></tr></table></body></html>`,
  'www.yellowstonecountymt.gov': () => `<html><body>${PLANTED_HTML}Tax ID: <b>${PARCEL}</b> &nbsp;&nbsp;Tax Year: <b>${montanaBillYear()}</b><table class="table table-striped data-table"><tr><td>&nbsp;</td><td><b>Totals</b></td><td>50.00</td><td></td><td>50.00</td><td></td><td>100.00</td></tr></table>The tax information was updated on 11/14/2026.</body></html>`,
  'itax.gallatin.mt.gov': () => `<html><body>${PLANTED_HTML}<span id="_ctl0_ContentPlaceHolder1_lblStatus">Current</span><span id="_ctl0_ContentPlaceHolder1_lblYearTaxes"><b>2026 Taxes:</b></span><span id="_ctl0_ContentPlaceHolder1_lblTaxTotal">$200.00</span></body></html>`
};

const env = { ASSETS: { fetch: async () => new Response('<html><body></body></html>', { headers: { 'Content-Type': 'text/html' } }) }, SERPER_API_KEY: 'test-key-not-real' };
const waits = [];
const ctx = { waitUntil(promise) { waits.push(Promise.resolve(promise).catch(() => {})); } };
const post = (path, body) => new Request(`https://acresx.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const get = path => new Request(`https://acresx.test${path}`);

const point = { lat: LAT + 0.001, lon: LON + 0.001 };
const parcel = { parcelId: PARCEL, geometry: polygon, address: '100 SITE RD', ...point };
// [label, request, expectation on the parsed body (optional; checks the route really ran)]
const CASES = [
  ['upstream-health', get('/api/upstream-health')],
  ['county-coverage', get('/api/county-coverage')],
  ['listing-search-status', get('/api/listing-search-status')],
  ['property-tax-test GET', get('/api/property-tax-test')],
  ['property-tax-test POST MT', post('/api/property-tax-test', { state: 'MT', county: 'Yellowstone', parcelId: PARCEL })],
  ['property-assessment WA', post('/api/property-assessment', { state: 'WA', county: 'Spokane', parcelId: SPOKANE_PARCEL }), b => { assert.equal(b.available, true); assert.equal(b.countyRecords[0].parcelNumber, SPOKANE_PARCEL); assert.equal(b.records[0].site_address, '100 SITE RD'); }],
  ['property-assessment MT Yellowstone', post('/api/property-assessment', { state: 'MT', county: 'Yellowstone', parcelId: PARCEL }), b => { assert.equal(b.statewideRecords.length, 1); assert.equal(b.statewideRecords[0].TotalValue, 1000); }],
  ['property-assessment MT Gallatin', post('/api/property-assessment', { state: 'MT', county: 'Gallatin', parcelId: PARCEL }), b => assert.equal(b.statewideRecords.length, 1)],
  ['property-assessment ID Kootenai', post('/api/property-assessment', { state: 'ID', county: 'Kootenai', parcelId: PARCEL })],
  ['property-assessment WA Stevens', post('/api/property-assessment', { state: 'WA', county: 'Stevens', parcelId: STEVENS_PARCEL }), b => { assert.equal(b.available, true); assert.equal(b.countyRecords[0].parcelNumber, STEVENS_PARCEL); }],
  ['property-tax WA Spokane', post('/api/property-tax', { state: 'WA', county: 'Spokane', parcelId: SPOKANE_PARCEL }), b => { assert.equal(b.available, true); assert.equal(b.total, 1000); }],
  ['property-tax MT Yellowstone', post('/api/property-tax', { state: 'MT', county: 'Yellowstone', parcelId: '03072527101010000' }), b => { assert.equal(b.available, true); assert.equal(b.total, 100); }],
  ['property-tax MT Gallatin', post('/api/property-tax', { state: 'MT', county: 'Gallatin', parcelId: MT_PARCEL }), b => { assert.equal(b.available, true); assert.equal(b.total, 200); }],
  ['property-tax WA Stevens', post('/api/property-tax', { state: 'WA', county: 'Stevens', parcelId: STEVENS_PARCEL })],
  ['property-tax ID Kootenai', post('/api/property-tax', { state: 'ID', county: 'Kootenai', parcelId: PARCEL })],
  ['property-assessment ID Ada', post('/api/property-assessment', { state: 'ID', county: 'Ada', parcelId: PARCEL }), b => assert.equal(b.statewideRecords.length, 1)],
  ['parcel-search MT Gallatin', post('/api/parcel-search', { state: 'MT', county: 'Gallatin', parcelId: PARCEL }), b => assert.equal(b.parcel.properties.PARCELID, PARCEL)],
  ['parcel-search MT Yellowstone', post('/api/parcel-search', { state: 'MT', county: 'Yellowstone', parcelId: PARCEL }), b => assert.equal(b.parcel.properties.GEOCODE, PARCEL)],
  ['parcel-search ID Ada', post('/api/parcel-search', { state: 'ID', county: 'Ada', parcelId: PARCEL }), b => assert.equal(b.parcel.properties.SITUS_ADDRESS, '100 SITE RD')],
  ['parcel-search WA Spokane', post('/api/parcel-search', { state: 'WA', county: 'Spokane', parcelId: SPOKANE_PARCEL }), b => { assert.equal(b.parcel.properties.ORIG_PARCEL_ID, SPOKANE_PARCEL); assert.equal(b.parcel.properties.SITUS_ADDRESS, '100 SITE RD'); }],
  ['parcel-search ID Kootenai', post('/api/parcel-search', { state: 'ID', county: 'Kootenai', parcelId: PARCEL }), b => assert.equal(b.parcel.properties.PIN, PARCEL)],
  ['address-search point WA Spokane', post('/api/address-search', { action: 'point', state: 'WA', county: 'Spokane', ...point }), b => { assert.equal(b.available, true); assert.equal(b.parcels[0].parcelId, SPOKANE_PARCEL); assert.equal(b.parcels[0].address, '100 SITE RD'); }],
  ['address-search resolve ID Ada (situs)', post('/api/address-search', { action: 'resolve', state: 'ID', county: 'Ada', text: '100 Site Rd' }), b => { assert.equal(b.method, 'situs'); assert.equal(b.parcels[0].parcelId, PARCEL); }],
  ['address-search suggest MT Gallatin', post('/api/address-search', { action: 'suggest', state: 'MT', county: 'Gallatin', text: '100 Site' }), b => assert.equal(b.available, true)],
  ['address-search other-counties WA Stevens', post('/api/address-search', { action: 'other-counties', state: 'WA', county: 'Stevens', parcelId: SPOKANE_PARCEL }), b => assert.equal(b.matches[0].county, 'Spokane')],
  ['well-search MT', post('/api/well-search', { state: 'MT', ...point }), b => { assert.ok(b.wells.length > 0); assert.equal(b.wells[0].properties.ProjectName, 'Montana GWIC well'); }],
  ['well-search ID', post('/api/well-search', { state: 'ID', ...point }), b => { assert.ok(b.wells.length > 0); assert.equal(b.wells[0].properties.ProjectName, 'Domestic'); }],
  ['well-depth-terrain MT', post('/api/well-depth-terrain', { state: 'MT', ...point }), b => assert.equal(typeof b.available, 'boolean')],
  ['existing-well Spokane', post('/api/existing-well', { state: 'WA', county: 'Spokane', ...parcel }), b => { assert.equal(b.status, 'strong_match'); assert.equal(b.match.wellTag, 'BAA123'); assert.equal(b.match.evidence.ownerMatch, true, 'owner names are still compared server-side'); }],
  ['existing-well ID Kootenai', post('/api/existing-well', { state: 'ID', county: 'Kootenai', ...parcel }), b => { assert.equal(b.available, true); assert.equal(b.candidateCount, 1); assert.equal(b.sourceStatus.assessor, 'not_found', 'the owner query ran (this stub names the field NAME)'); }],
  ['existing-well WA Stevens', post('/api/existing-well', { state: 'WA', county: 'Stevens', ...parcel, parcelId: STEVENS_PARCEL }), b => { assert.equal(b.available, true); assert.equal(b.sourceStatus.assessor, 'checked'); }],
  ['reso-listings', post('/api/reso-listings', { parcelId: PARCEL })],
  ['utility-territory', post('/api/utility-territory', point), b => assert.ok(b.matches.length > 0)],
  ...[['WA', 'Spokane'], ['WA', 'Stevens'], ['ID', 'Kootenai'], ['MT', 'Gallatin'], ['MT', 'Yellowstone']].map(([state, county]) =>
    [`public-utilities ${county}`, post('/api/public-utilities', { state, county, ...parcel }), b => { assert.equal(b.available, true); assert.ok(b.sources.length > 0); }]),
  ...[['WA', 'Spokane'], ['ID', 'Kootenai']].map(([state, county]) =>
    [`cost-context ${county}`, post('/api/cost-context', { state, county, ...point }), b => assert.equal(b.roadAccess.available, true)]),
  // /api/recorded-restrictions: every layer answers with the planted owner fields next to the plat
  // fields; the answer and its cache entry must hold none of them.
  ...[['WA', 'Spokane', SPOKANE_PARCEL], ['WA', 'Stevens', STEVENS_PARCEL], ['ID', 'Kootenai', PARCEL], ['MT', 'Gallatin', MT_PARCEL], ['MT', 'Yellowstone', MT_PARCEL], ['MT', 'Madison', MT_PARCEL]].map(([state, county, id]) =>
    [`recorded-restrictions ${county}`, post('/api/recorded-restrictions', { state, county, ...parcel, parcelId: id, legal: 'TEST PLAT, LT 1 BLK 1' }), b => { assert.equal(b.available, true); assert.ok(b.sources.length > 0); }]),
  ['buildable-area', post('/api/buildable-area', { state: 'WA', county: 'Spokane', ...parcel })],
  ['land-analysis', post('/api/land-analysis', parcel)],
  ['slope-grid', post('/api/slope-grid', parcel)],
  ['slope-raster', post('/api/slope-raster', parcel)],
  ['hazards wetlands', post('/api/hazards', { kind: 'wetlands', ...parcel })],
  ['hazards flood', post('/api/hazards', { kind: 'flood', ...parcel })],
  ['hazards (legacy kind)', post('/api/hazards', { kind: 'other', ...parcel })],
  ['power-intelligence', post('/api/power-intelligence', { state: 'WA', county: 'Spokane', ...parcel })],
  ['zoning-rules', post('/api/zoning-rules', { state: 'WA', county: 'Spokane', zone: 'RR-5' })],
  ['zoning-permits Spokane', post('/api/zoning-permits', { county: 'Spokane', ...parcel }), b => assert.equal(b.zoning.code, 'RR-5')],
  ['zoning-permits Yellowstone', post('/api/zoning-permits', { county: 'Yellowstone', ...parcel })],
  ['zoning-permits Gallatin', post('/api/zoning-permits', { county: 'Gallatin', ...parcel })],
  ['zoning-permits Kootenai', post('/api/zoning-permits', { county: 'Kootenai', ...parcel })],
  ['zoning-permits Stevens', post('/api/zoning-permits', { county: 'Stevens', ...parcel }), b => assert.equal(b.countyStatus, 'stevens-official-adapter-v1')],
  ['arcgis parcel (legacy passthrough)', post('/api/arcgis', { service: 'parcel', params: { f: 'geojson', where: '1=1', outFields: '*' } }), b => assert.equal(b.features[0].properties.PARCELID, PARCEL)],
  ['arcgis wells (legacy passthrough)', post('/api/arcgis', { service: 'wells', params: { f: 'geojson', where: '1=1', outFields: '*' } }), b => assert.equal(b.features[0].properties.WellTagNr, 'BAA123')],
  ['arcgis utility (legacy passthrough)', post('/api/arcgis', { service: 'utility', params: { f: 'json', where: '1=1', outFields: '*' } }), b => assert.equal(b.features[0].attributes.NAME, 'TEST UTILITY')],
  ['listing-evidence (legacy)', post('/api/listing-evidence', { parcelId: PARCEL, address: '100 SITE RD', county: 'Spokane' })]
];

function allKeys(value, keys = []) {
  if (Array.isArray(value)) value.forEach(v => allKeys(v, keys));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { keys.push(k); allKeys(v, keys); }
  return keys;
}
function assertNoPersonalData(value, where) {
  const planted = new Set(Object.keys(PLANTED));
  const leaked = allKeys(value).filter(k => !ALLOWED_KEYS.has(k) && (planted.has(k) || PERSONAL_FIELD.test(k)));
  assert.deepEqual([...new Set(leaked)], [], `${where}: personal field names`);
  assert.doesNotMatch(JSON.stringify(value), PLANTED_VALUE, `${where}: personal values`);
}

const realFetch = globalThis.fetch, realCaches = globalThis.caches, realWarn = console.warn, realLog = console.log, realRetry = RATE_LIMIT_RETRY_MS.value;
const cacheWrites = [];
const answers = new Map();
let restoreUpstream;

before(async () => {
  const store = new Map();
  globalThis.caches = { default: {
    async match(req) { const hit = store.get(typeof req === 'string' ? req : req.url); return hit ? new Response(hit.text, { headers: hit.headers }) : undefined; },
    async put(req, res) { const text = await res.text(); store.set(typeof req === 'string' ? req : req.url, { text, headers: res.headers }); cacheWrites.push({ key: typeof req === 'string' ? req : req.url, text }); },
    async delete() { return false; }
  } };
  globalThis.fetch = async (input, init) => reply(input, init);
  console.warn = () => {}; console.log = () => {}; RATE_LIMIT_RETRY_MS.value = 1;
  restoreUpstream = configureUpstream({ backoffMs: 0, log: () => {} });
  for (const [label, request] of CASES) {
    const response = await worker.fetch(request, env, ctx);
    answers.set(label, { status: response.status, text: await response.text() });
  }
  await Promise.all(waits);
});
after(() => {
  globalThis.fetch = realFetch; console.warn = realWarn; console.log = realLog; RATE_LIMIT_RETRY_MS.value = realRetry; restoreUpstream();
  if (realCaches === undefined) delete globalThis.caches; else globalThis.caches = realCaches;
});

test('the cases cover every /api/* route the Worker serves', () => {
  const source = ['src/index.js', 'src/worker.js'].map(f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join('\n');
  const routes = new Set([...source.matchAll(/pathname\s*===\s*'(\/api\/[\w-]+)'/g)].map(m => m[1]));
  const covered = new Set(CASES.map(([, request]) => new URL(request.url).pathname));
  assert.ok(routes.size >= 16, `found ${routes.size} routes`);
  assert.deepEqual([...routes].filter(r => !covered.has(r)), []);
});

for (const [label, , expect] of CASES) {
  test(`${label}: no owner or mailing field in the response`, () => {
    const { text } = answers.get(label);
    let body; try { body = JSON.parse(text); } catch { body = text; }
    assertNoPersonalData(body, label);
    if (expect) expect(body);
  });
}

test('no Cache API write holds an owner or mailing field', () => {
  // Parcel searches (Montana, Idaho, Kootenai) and county zoning answers are cached.
  assert.ok(cacheWrites.length >= 4, `expected cache writes, saw ${cacheWrites.length}`);
  for (const { key, text } of cacheWrites) {
    let value; try { value = JSON.parse(text); } catch { value = text; }
    assertNoPersonalData(value, `cache ${key}`);
  }
  const prefixes = cacheWrites.map(w => w.key);
  for (const prefix of ['montana-parcels/v2/', 'idaho-parcels/v3/']) assert.ok(prefixes.some(k => k.includes(prefix)), `a ${prefix} entry was written`);
});

test('no upstream request names an owner or mailing field, except the well-match comparisons', () => {
  // existing-well compares the assessor owner with the well record owner server-side and returns
  // neither (src/services/existing-well.js for Spokane and Stevens, existing-well-idaho.js for
  // Idaho; the Kootenai owner field, Name, is not a PERSONAL_FIELD name, so it is not listed here).
  const allowed = new Set([
    'gismo.spokanecounty.org/arcgis/rest/services/Assessor/SCOUTSimple/MapServer/0/query: owner_name',
    'gismo.spokanecounty.org/arcgis/rest/services/Assessor/SCOUTSimple/MapServer/0/query: taxpayer_name',
    'services.arcgis.com/6lCKYNJLvwTXqrmp/ArcGIS/rest/services/WR/FeatureServer/9/query: OwnerName',
    'gis.stevenscountywa.gov/server/rest/services/RealPropertyParcels_Public/MapServer/0/query: file_as_na',
    'gis.idwr.idaho.gov/hosting/rest/services/Groundwater/Wells/FeatureServer/0/query: Owner'
  ]);
  assert.deepEqual([...new Set(requestedPersonal)].filter(r => !allowed.has(r)), []);
  assert.ok(requestedPersonal.length > 0, 'the comparison still asks for the owner names');
});

// Stevens County's assessor layer holds the owner's name and mailing address next to the values
// (RealPropertyParcels_Public/MapServer/0: file_as_na, last_name, first_name, owner_id, addr_*).
test('Stevens assessor: its field list names no owner or mailing field, and those fields match PERSONAL_FIELD', async () => {
  const { STEVENS_ASSESSOR_FIELDS, mapStevensAssessorRecord } = await import('../src/counties/stevens-assessor.js');
  const fields = STEVENS_ASSESSOR_FIELDS.split(',');
  assert.ok(!fields.includes('*'));
  assert.deepEqual(fields.filter(f => PERSONAL_FIELD.test(f)), []);
  const stevensOwnerFields = ['file_as_na', 'last_name', 'first_name', 'owner_id', 'addr_line1', 'addr_line2', 'addr_line3', 'addr_city', 'addr_state', 'addr_zip'];
  assert.deepEqual(stevensOwnerFields.filter(f => !PERSONAL_FIELD.test(f)), []);
  assert.deepEqual(stevensOwnerFields.filter(f => fields.includes(f)), []);
  // Field names on the same layer that are not personal stay (situs address, values, codes).
  assert.deepEqual(['PARCELN', 'situs_disp', 'situs_city', 'tax_area_n', 'legal_acre', 'Ag_Sched', 'market_lan', 'hood_name'].filter(f => PERSONAL_FIELD.test(f)), []);
  // Every field the layer publishes, owner fields filled with placeholders: the record holds none.
  const all = JSON.parse(readFileSync(new URL('./fixtures/stevens-assessor-0231200-all-fields.json', import.meta.url), 'utf8')).features[0].attributes;
  assertNoPersonalData(mapStevensAssessorRecord(all), 'Stevens record from every layer field');
});

// The one exception is the existing-well owner comparison (src/services/existing-well.js
// queryStevensAssessor), allowed in the test above: compared server-side, never returned.
test('Stevens assessor requests name their fields and never an owner field', () => {
  const stevens = requestedFields.filter(r => r.host === 'gis.stevenscountywa.gov' && r.outFields !== 'PARCELN,file_as_na,situs_disp');
  assert.ok(stevens.length > 0, 'the Stevens case reached the county layer');
  for (const { outFields } of stevens) {
    assert.ok(outFields && outFields !== '*', 'outFields named');
    assert.deepEqual(outFields.split(',').filter(f => PERSONAL_FIELD.test(f.trim()) || Object.hasOwn(PLANTED, f.trim())), []);
  }
});

test('withoutPersonalFields also drops Montana CareOfTaxpayer', () => {
  assert.deepEqual(withoutPersonalFields({ CareOfTaxpayer: 'x', TotalValue: 1 }), { TotalValue: 1 });
});

test('responseWithoutPersonalFields keeps status and headers and leaves non-JSON alone', async () => {
  const stripped = await responseWithoutPersonalFields(new Response(JSON.stringify({ OWNER1: 'x', a: 1 }), { status: 502, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }));
  assert.equal(stripped.status, 502);
  assert.equal(stripped.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await stripped.json(), { a: 1 });
  const html = await responseWithoutPersonalFields(new Response('<p>OWNER1</p>', { headers: { 'Content-Type': 'text/html' } }));
  assert.equal(await html.text(), '<p>OWNER1</p>');
});

test('the Spokane well panel no longer shows owner rows', () => {
  const ui = readFileSync(new URL('../public/existing-well.js', import.meta.url), 'utf8');
  assert.doesNotMatch(ui, /Current assessor owner<|Well record owner<|currentOwner|\.ownerName/);
});

// Browser fallback hints (src/shared/fallback.js): when the blocked hosts answer 403 with an error
// body that itself carries owner and mailing fields, the hinted answers still hold none, and the
// hint's input is only the parcel number, point and outline.
// Another parcel than the cases above, so none of their cached answers apply.
const HINT_PARCEL = 'P7654321';
const hintPoint = { lat: LAT + 0.011, lon: LON + 0.011 };
const hintRing = ring.map(([x, y]) => [x + 0.01, y + 0.01]);
const hintParcel = { parcelId: HINT_PARCEL, geometry: { type: 'Polygon', coordinates: [hintRing] }, address: '200 SITE RD', ...hintPoint };
const HINTED = [
  ['parcel-search ID Kootenai (county layer blocked)', post('/api/parcel-search', { state: 'ID', county: 'Kootenai', parcelId: HINT_PARCEL }), 'kootenai-parcel', 502],
  ['zoning-permits Kootenai (county GIS blocked)', post('/api/zoning-permits', { county: 'Kootenai', ...hintParcel }), 'kootenai-zoning', 502],
  ['well-search ID (IDWR blocked)', post('/api/well-search', { state: 'ID', ...hintPoint }), 'idaho-wells', 502],
  ['property-assessment ID Kootenai (assessor blocked)', post('/api/property-assessment', { state: 'ID', county: 'Kootenai', parcelId: HINT_PARCEL }), 'kootenai-assessor', 200],
  ['property-assessment WA Stevens (assessor blocked)', post('/api/property-assessment', { state: 'WA', county: 'Stevens', parcelId: '7654321' }), 'stevens-assessor', 200],
  ['property-assessment WA Spokane (assessor blocked)', post('/api/property-assessment', { state: 'WA', county: 'Spokane', parcelId: '76543.2100' }), 'spokane-assessor', 200],
  ['hazards flood (FEMA blocked)', post('/api/hazards', { kind: 'flood', ...hintParcel }), 'fema-flood', 200]
];
const BLOCKED_HOSTS = new Set(['map.kcgov.us', 'gis.idwr.idaho.gov', 'hazards.fema.gov', 'gis.stevenscountywa.gov', 'gismo.spokanecounty.org']);

test('hinted answers (browser fallback) carry no owner or mailing field', async () => {
  const blocked = (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (BLOCKED_HOSTS.has(url.hostname)) return new Response(JSON.stringify({ error: 'blocked', ...PLANTED }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    return reply(input, init);
  };
  const saved = globalThis.fetch;
  globalThis.fetch = async (input, init) => blocked(input, init);
  try {
    for (const [label, request, kind, status] of HINTED) {
      const response = await worker.fetch(request.clone(), env, ctx);
      const body = JSON.parse(await response.text());
      assert.equal(response.status, status, label);
      assert.equal(body.fallback?.mode, 'browser', label);
      assert.equal(body.fallback.kind, kind, label);
      assert.deepEqual(Object.keys(body.fallback.input).filter(k => !['parcelId', 'lat', 'lon', 'geometry'].includes(k)), [], `${label}: hint input`);
      assertNoPersonalData(body, label);
    }
    await Promise.all(waits);
  } finally {
    globalThis.fetch = saved;
  }
});
