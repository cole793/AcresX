// Offline tests for the local development-cost model (public/cost-tables.js +
// public/local-cost-model.js, owner request 2026-11-12) and its server route
// (POST /api/cost-context: src/services/road-access.js, src/states/washington/wria.js).
// The browser scripts run in node:vm with the fake DOM from test/ui-harness.js; the route runs
// against a stubbed fetch. Nothing touches a county, state or utility server.
//
// Expected dollar amounts are worked out by hand from the cited tariff/fee sheets (see the
// comments), not from the model's own helpers, so a formula change (for example dropping the
// Avista allowance) fails here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeClock, makeContext, makeLazyContext, readPublic } from './ui-harness.js';
import worker from '../src/index.js';
import { configureUpstream } from '../src/shared/upstream.js';
import { lookupRoadAccess, roadConfig } from '../src/services/road-access.js';
import { lookupWria, WA_WRIA_LAYER } from '../src/states/washington/wria.js';
import { KOOTENAI_ROADS_LAYER } from '../src/counties/kootenai-roads.js';
import { SPOKANE_ENGINEERING_STREETS, SPOKANE_PUBLIC_SAFETY_STREETS } from '../src/counties/spokane-roads.js';
import { YELLOWSTONE_ROADS_LAYER, describeYellowstoneRoad } from '../src/counties/yellowstone-roads.js';
import { GALLATIN_ROADS_LAYER, describeGallatinRoad } from '../src/counties/gallatin-roads.js';

const square = { type: 'Polygon', coordinates: [[[-117.4, 47.6], [-117.399, 47.6], [-117.399, 47.601], [-117.4, 47.601], [-117.4, 47.6]]] };
const STATE = { Spokane: 'WA', Stevens: 'WA', Kootenai: 'ID', Gallatin: 'MT', Yellowstone: 'MT' };

// A parcel's facts. Defaults: no wells, limited soil, 4% grade, no public utilities, no power data.
function facts({ county = 'Spokane', provider = '', distanceFt, distStatus = 'utility_published_proximity', water, sewer, soil = 'limited', grade = 4,
  jurisdiction, uga = false, overlays = [], road, wria, wells = [], existingWell, terrainAvailable = true, zoning = { status: 'gis_match', code: 'R' } } = {}) {
  const ctx = {};
  if (road !== undefined) ctx.roadAccess = road;
  if (wria !== undefined) ctx.watershed = wria;
  return {
    parcel: { type: 'Feature', geometry: square, properties: { ORIG_PARCEL_ID: 'TEST-1', _countyDisplay: county, _stateCode: STATE[county] === 'WA' ? undefined : STATE[county] } },
    wells, utility: provider ? [provider] : [],
    flood: { available: true, intersects: false, zones: [] }, wetlands: { available: true, intersects: false, count: 0 },
    zoningPermits: { zoning, permitJurisdiction: { name: jurisdiction ?? (county === 'Kootenai' ? 'Kootenai County' : `${county} County`) }, urbanGrowthArea: { intersects: uga }, overlays },
    evidence: { status: 'none' },
    land: { soil: { available: true, feasibility: soil }, terrain: { available: terrainAvailable, gradePct: grade, reliefFt: 10 } },
    ...(provider ? { powerIntelligence: { provider, distribution: { status: distanceFt == null ? 'no_published_line_nearby' : distStatus, estimatedDistanceFt: distanceFt ?? null } } } : {}),
    ...(water || sewer ? { publicUtilities: { water: water || NONE, sewer: sewer || NONE } } : {}),
    ...(existingWell ? { existingWell } : {}),
    ...(Object.keys(ctx).length ? { costContext: ctx } : {})
  };
}
const NONE = { status: 'not_found', provider: null, basis: 'none found' };
const SERVED = provider => ({ status: 'served', provider, basis: `${provider} main 7 m from the parcel`, source: { name: 'Mains', url: 'https://gis.example.test/3' } });
const ROAD = (distanceFt, name = 'Test Rd', extra = {}) => ({ available: true, status: 'found', distanceFt, road: { name, kind: 'county road', public: true }, nearestPublic: { distanceFt, road: { name, kind: 'county road', public: true } }, source: { name: 'County road centerlines', url: 'https://gis.example.test/roads' }, ...extra });
const PRIVATE_ROAD = (distanceFt, publicFt) => ROAD(distanceFt, 'Whispering Spring Ln', { road: { name: 'Whispering Spring Ln', kind: 'private road', public: false }, nearestPublic: publicFt == null ? null : { distanceFt: publicFt, road: { name: 'Little Spokane Dr', kind: 'county road', public: true } }, searchedFt: 2640 });

const PAGE = [
  ['div', { class: 'overview-grid' }, '', [
    ['article', { class: 'card score-card' }, '', [['div', { id: 'scoreMetric', class: 'metric-value' }, '—'], ['div', { id: 'scoreNote' }, '']]],
    ['article', { id: 'developmentCostCard', class: 'card development-cost-card' }, '', [['div', { class: 'cost-value' }, ''], ['div', { class: 'cost-note' }, '']]]
  ]],
  ['div', { id: 'detailCard' }, '', [['h3', { id: 'resultsTitle' }, ''], ['div', { id: 'results' }]]]
];
// The score and cost modules in their injection order (src/index.js maybeInjectUiPolish).
function page(last, { withModel = true } = {}) {
  const clock = makeClock();
  const p = makeContext({ body: PAGE, clock, fetch: async () => { throw new Error('no network in tests'); } });
  p.ctx.__last = last;
  p.run('var last = __last; var activeTab = "wells"; function renderSummary() {} function renderResults() {}', 'index-inline.js');
  const files = ['screening-inputs.js', 'score-cost.js', 'screening-refinements.js', ...(withModel ? ['cost-tables.js', 'local-cost-model.js'] : []), 'public-utilities.js'];
  for (const f of files) p.run(readPublic(f), f);
  p.run('renderSummary(last.parcel)');
  const est = () => p.run('window.AcresXCostModel.estimate()');
  return { ...p, est, $: id => p.document.getElementById(id), score: () => p.document.getElementById('scoreMetric').textContent };
}
const estimate = (opts, o) => page(facts(opts), o).est();

// ---- Power

// Avista Schedule 51 (2026-05-15), one home, primary d ft + service s ft:
//   overhead basic    = 5,952 + 12.04 d + 5,222 + 5.56 s
//   underground basic = 2,754 + 14.31 d + 9,134 + 10.78 s
//   secondary circuit ("could exceed" only): overhead + 2,466; underground + 688 + 13.18 x 100
//   cost = max(0, basic - allowance); WA allowance $7,210, ID $2,755.
// Most likely (owner request 2026-11-20): ONE design. A run (d + 100 ft service) of 150 ft or less
// is an underground service, a longer one overhead. Mapped distance: likely range +/- 20% of that
// design's cost; the dearest of the four designs is the "could exceed" note when above the range.
const OHs = (d, s) => 11174 + 12.04 * d + 5.56 * s, UGs = (d, s) => 11888 + 14.31 * d + 10.78 * s;
const OH = d => OHs(d, 100), UG = d => UGs(d, 100);
const OH2 = d => OH(d) + 2466, UG2 = d => UG(d) + 688 + 13.18 * 100;
const r = Math.round;
for (const [county, provider, allowance] of [['Spokane', 'Avista Utilities', 7210], ['Kootenai', 'Avista Corp', 2755]]) {
  test(`Avista ${STATE[county]} power: one likely design at the mapped distance, +/- 20%, the dearest design as a note`, () => {
    for (const d of [0, 500, 1320, 2640]) {
      const e = estimate({ county, provider, distanceFt: d }).components.electric;
      const design = d + 100 <= 150 ? 'underground' : 'overhead';
      const c = Math.max(0, (design === 'overhead' ? OH(d) : UG(d)) - allowance);
      assert.deepEqual([e.central, e.low, e.high], [r(c), r(c * 0.8), r(c * 1.2)], `${county} at ${d} ft`);
      assert.equal(e.design, design);
      assert.equal(e.alternativeCost, r(Math.max(0, (design === 'overhead' ? UG(d) : OH(d)) - allowance)));
      const dearest = Math.max(OH(d), UG(d), OH2(d), UG2(d)) - allowance;
      if (dearest > r(c * 1.2)) assert.equal(e.tail.value, r(dearest)); else assert.equal(e.tail, null);
      assert.equal(e.quoteRecommended, true);
      assert.equal(e.confidence, 'Moderate');
      assert.match(e.basis, new RegExp(`Avista ${STATE[county] === 'WA' ? 'Washington' : 'Idaho'} Schedule 51`));
      assert.match(e.basis, new RegExp(`${d.toLocaleString('en-US')} ft of new primary plus 100 ft of service`));
      assert.match(e.basis, /secondary circuit, used only if Avista's design needs one \(overhead \$2,466; underground \$688 \+ \$13\.18\/ft over an assumed 100 ft\), is in the "could exceed" figure only/);
      assert.match(e.basis, /applies to homes meeting Avista's usage conditions \(at least (4,800|2,500) kWh a year of new load\)/);
      assert.match(e.basis, /A \$150 design fee, if Avista charged one up front, is credited/);
      assert.ok(e.sources.some(s => s.asOf === '2026-05-15' && s.verified), 'rate sheet date');
    }
  });
}

test('Avista hand-checked values at 500 ft: WA ~$10,540 ($8,432-$12,648), ID ~$14,995 ($11,996-$17,994)', () => {
  // WA: 11,730 + 6,020 - 7,210 = 10,540 overhead; +/- 20%. Could exceed: underground + secondary
  // 12,966 + 7,155 + 2,006 - 7,210 = 14,917. ID: the same with the $2,755 allowance.
  const wa = estimate({ county: 'Spokane', provider: 'Avista Utilities', distanceFt: 500 }).components.electric;
  const id = estimate({ county: 'Kootenai', provider: 'Avista Utilities', distanceFt: 500 }).components.electric;
  assert.deepEqual([wa.central, wa.low, wa.high, wa.tail.value], [10540, 8432, 12648, 14917]);
  assert.deepEqual([id.central, id.low, id.high, id.tail.value], [14995, 11996, 17994, 19372]);
  assert.match(wa.summary, /^Power ~\$10,540 \(likely \$8,432–\$12,648\) — based on ~600 ft from the nearest line on Avista's published distribution line map; could exceed \$14,917 if the utility's design needs underground or extra equipment\.$/);
  assert.match(wa.basis, /Alternative design: underground ~\$12,911 \(not in the total\)/);
  assert.equal(id.allowance, 2755);
  assert.equal(wa.allowance, 7210);
  // Idaho cites the filed tariff and the IPUC order that approved it as filed.
  assert.ok(id.sources.some(s => /Order No\. 37042/.test(s.name) && /Final_Order_No_37042\.pdf$/.test(s.url)));
  assert.ok(id.sources.some(s => /as filed in case AVU-E-26-02; effective 2026-05-15/.test(s.name)));
  assert.ok(!wa.sources.some(s => /37042/.test(s.name)));
});

test('Avista without a mapped line: the road distance is the likely run, priced as one design (no low x low to high x high)', () => {
  // ROAD(300): run 300 ft (200 ft primary + 100 ft service), overhead; range 225-500 ft of run.
  const e = estimate({ county: 'Spokane', provider: 'Avista Utilities', road: ROAD(300) }).components.electric;
  assert.deepEqual([e.central, e.low, e.high], [r(OH(200) - 7210), r(OH(125) - 7210), r(OH(400) - 7210)]);
  assert.equal(e.design, 'overhead');
  assert.equal(e.runSource, 'road');
  // Could exceed: the dearest design for a line extended 1,320 ft (twice 300 ft, at least a quarter mile).
  assert.equal(e.tail.value, r(UG2(1220) - 7210));
  assert.match(e.summary, /based on ~300 ft from Test Rd; could exceed \$[\d,]+ if the utility must extend a line farther \(~1,320 ft\)/);
  assert.match(e.basis, /distribution usually follows roads, so the likely run is the 300 ft from the assumed homesite \(parcel interior point\) to Test Rd/);
  assert.equal(e.confidence, 'Low');
  // The old "100-1,320 ft x overhead-to-underground-with-secondary" span was $5,724-$38,284 for WA.
  assert.ok(e.high - e.low < 4000, `likely range ${e.low}-${e.high}`);
  // No road and no mapped line: a 500 ft planning run (range 200-1,000 ft), could exceed at 2,640 ft.
  const u = estimate({ county: 'Spokane', provider: 'Avista Utilities' }).components.electric;
  assert.deepEqual([u.central, u.low, u.high, u.tail.value], [r(OH(400) - 7210), r(OH(100) - 7210), r(OH(900) - 7210), r(UG2(2540) - 7210)]);
  assert.match(u.basis, /Line distance not mapped and no road distance measured: an assumed ~500 ft run \(range 200-1,000 ft\)/);
  assert.equal(u.runSource, 'unknown');
});

test('power design by distance: an underground service for a short run, overhead from the road beyond 150 ft', () => {
  // ROAD(120): a 120 ft run = 20 ft of primary + the 100 ft service, underground.
  const short = estimate({ county: 'Spokane', provider: 'Avista Utilities', road: ROAD(120) }).components.electric;
  assert.equal(short.design, 'underground');
  assert.equal(short.central, r(UG(20) - 7210));
  assert.equal(short.alternativeCost, r(OH(20) - 7210));
  assert.match(short.basis, /Likely design: an underground service from the nearest pole or transformer \(short run\)\. Alternative design: overhead/);
  const long = estimate({ county: 'Spokane', provider: 'Avista Utilities', road: ROAD(600) }).components.electric;
  assert.equal(long.design, 'overhead');
  assert.match(long.basis, /Likely design: overhead from the road or line\. Alternative design: underground/);
  // Inland: the short design under 150 ft, Long Overhead beyond.
  const i1 = estimate({ county: 'Spokane', provider: 'Inland Power & Light', road: ROAD(120) }).components.electric;
  assert.equal(i1.central, 8000);
  assert.match(i1.basis, /"Short Underground from Overhead" at ~120 ft to the meter/);
  const i2 = estimate({ county: 'Spokane', provider: 'Inland Power & Light', road: ROAD(600) }).components.electric;
  assert.match(i2.basis, /"Long Overhead" at ~600 ft to the meter/);
  // Long Overhead 500 ft 13,900 -> 1,000 ft 24,000: 600 ft = 13,900 + 10,100 x 100/500 = 15,920.
  assert.equal(i2.central, 15920);
});

test('existing improvements on the parcel: service is likely already near, a ~150 ft run', () => {
  const data = facts({ county: 'Yellowstone', provider: 'NORTHWESTERN ENERGY LLC - (MT)', road: ROAD(506) });
  const p = page(data);
  p.run('window.AcresXCoverage = { existingStructure: () => ({ improvements: 55720 }) };');
  const e = p.est().components.electric;
  // Generic rate $4,750 + $18/ft at 150 ft = 7,450, minus NorthWestern's $400 allowance.
  assert.equal(e.runSource, 'structure');
  assert.equal(e.central, 4750 + 150 * 18 - 400);
  assert.equal(e.design, 'underground');
  assert.match(e.basis, /the assessor lists improvements on the parcel \(\$55,720\), so service is likely already on or next to the site: an assumed ~150 ft run/);
  // A road nearer than 150 ft sets the run.
  const near = page(facts({ county: 'Yellowstone', provider: 'NORTHWESTERN ENERGY LLC - (MT)', road: ROAD(90) }));
  near.run('window.AcresXCoverage = { existingStructure: () => ({ improvements: 55720 }) };');
  assert.equal(near.est().components.electric.runFt, 90);
});

test('Kootenai Electric: $750 engineering fee floor on an AcresX planning-rate central value', () => {
  // OSM pole at 400 ft: $4,750 + 400 x $18 = 11,950 central; +/- 25%; could exceed 6,000 + 400 x 22 =
  // 14,800 is inside the range, so no note.
  const near = estimate({ county: 'Kootenai', provider: 'Kootenai Electric Cooperative', distanceFt: 400, distStatus: 'osm_mapped_proximity' }).components.electric;
  assert.deepEqual([near.central, near.low, near.high, near.tail], [11950, r(11950 * 0.75), r(11950 * 1.25), null]);
  assert.match(near.basis, /KEC prices each job; get a KEC estimate/);
  assert.match(near.basis, /\$750 engineering fee/);
  assert.match(near.basis, /AcresX planning rate: \$4,750 \+ \$18\/ft \(midpoints of \$3,500-\$6,000 and \$14-\$22\/ft\)/);
  assert.ok(near.sources.some(s => /Kootenai Electric/.test(s.name) && s.verified));
  assert.ok(near.sources.some(s => !s.verified), 'the generic part is marked unverified');
  // Nothing mapped, no road: 500 ft planning run (200-1,000 ft), could exceed 6,000 + 2,640 x 22.
  const far = estimate({ county: 'Kootenai', provider: 'Kootenai Electric Cooperative' }).components.electric;
  assert.deepEqual([far.central, far.low, far.high, far.tail.value], [13750, 8350, 22750, 64080]);
});

// Inland Power estimator, recorded 2026-11-12 (cost-tables.js power.inland.points): the likely
// design's own curve (Short Underground from Overhead at 100 ft; Long Overhead from 200 ft),
// linear between recorded distances; meter = line distance + 100 ft.
test('Inland Power: the likely design from its online estimator, the transformer case and the 2,640 ft limit', () => {
  const at = d => estimate({ county: 'Spokane', provider: 'Inland Power & Light', distanceFt: d, distStatus: 'osm_mapped_proximity' }).components.electric;
  // 300 ft OSM line + 100 ft: Long Overhead at 400 ft = $13,700, +/- 25%; the dearest design there
  // (Long Overhead & Underground $17,800) is above the range: the note.
  const e300 = at(300);
  assert.deepEqual([e300.central, e300.low, e300.high, e300.tail.value], [13700, 10275, 17125, 17800]);
  assert.equal(e300.alternativeCost, 14500);
  assert.match(e300.basis, /Inland Power online estimator, recorded 2026-11-12/);
  assert.match(e300.basis, /excludes trenching, conduit and vaults/);
  assert.ok(e300.sources.some(s => s.url === 'https://www.inlandpower.com/residential-service-estimator' && s.asOf === '2026-11-12' && s.verified));
  // 0 ft + 100 ft: Short Underground from Overhead $8,000 (transformer: $2,700).
  const e0 = at(0);
  assert.deepEqual([e0.central, e0.low, e0.high, e0.tail], [8000, 6000, 10000, null]);
  assert.match(e0.basis, /if it is a transformer: \$2,700/);
  const far = at(3000);
  assert.deepEqual([far.central, far.low, far.high], [51600, 38700, 64500]);
  assert.match(far.basis, /Beyond the estimator's 2,640 ft limit/);
  // Unknown distance, no road: Long Overhead at 500 ft (200-1,000 ft); could exceed: the dearest
  // design at 2,640 ft. Before 2026-11-20 this spanned every design from 200 to 1,420 ft: $10,300-$45,201.
  const u = estimate({ county: 'Spokane', provider: 'Inland Power & Light' }).components.electric;
  assert.deepEqual([u.central, u.low, u.high, u.tail.value], [13900, 10300, 24000, 55700]);
  assert.equal(u.confidence, 'Low');
  // Kootenai has no Inland table: generic.
  const k = estimate({ county: 'Kootenai', provider: 'Inland Power & Light', distanceFt: 300, distStatus: 'osm_mapped_proximity' }).components.electric;
  assert.deepEqual([k.central, k.low, k.high], [10150, r(10150 * 0.75), r(10150 * 1.25)]);
});

test('Modern, Vera and unknown providers: generic, "no published tariff found"', () => {
  for (const provider of ['Modern Electric Water Co', 'Vera Water & Power']) {
    const e = estimate({ county: 'Spokane', provider, distanceFt: 300, distStatus: 'osm_mapped_proximity' }).components.electric;
    assert.deepEqual([e.central, e.low, e.high], [10150, r(10150 * 0.75), r(10150 * 1.25)]);
    assert.match(e.basis, new RegExp(`${provider.replace(/[&]/g, '\\&')}: no published line-extension tariff found`));
  }
  const none = estimate({ county: 'Spokane' }).components.electric;
  assert.deepEqual([none.central, none.low, none.high], [13750, 8350, 22750]);
  assert.match(none.basis, /Serving utility not identified/);
});

// ---- Water / sewer connections

test('connection fees per provider: published fee + a labeled service-line allowance', () => {
  const W = { low: 1000, high: 4000 }, S = { low: 1500, high: 6000 };
  const cases = [
    ['Spokane', 'water', 'City of Spokane', 3475, 3475 + W.low, 3475 + W.high],
    ['Spokane', 'sewer', 'City of Spokane', 4887, 4887 + S.low, 4887 + S.high],
    ['Kootenai', 'water', "City of Coeur d'Alene (CDA Water)", 12303, 12303 + W.low, 12303 + 7116],
    ['Kootenai', 'water', 'CDA Water', 12303, 12303 + W.low, 12303 + 7116],
    ['Kootenai', 'sewer', "City of Coeur d'Alene", 6665, 6665 + S.low, 6665 + S.high],
    ['Kootenai', 'water', 'Post Falls Water', 3260, 3260 + W.low, 3260 + W.high],
    ['Kootenai', 'sewer', 'City of Post Falls', 7725, 7725 + S.low, 7725 + S.high],
    ['Kootenai', 'sewer', 'City of Hayden', 10404, 10404 + S.low, 10404 + S.high]
  ];
  for (const [county, service, provider, fee, low, high] of cases) {
    const c = estimate({ county, [service]: SERVED(provider) }).components[service === 'water' ? 'well' : 'septic'];
    assert.deepEqual([c.low, c.high], [low, high], `${provider} ${service}`);
    assert.match(c.basis, new RegExp(`\\$${fee.toLocaleString('en-US')}`));
    assert.match(c.basis, /unsourced; get a contractor quote/);
    assert.ok(c.sources.some(s => s.verified && s.url), `${provider} source`);
  }
});

test('Post Falls impact fees go on the permits line, labeled as not water or sewer', () => {
  const p = estimate({ county: 'Kootenai', jurisdiction: 'City of Post Falls' }).components.permits;
  assert.deepEqual([p.low, p.high], [3000 + 14594, 6000 + 14594]);
  assert.match(p.basis, /impact fees \(parks, public safety, streets, multimodal, fire, EMS; not water or sewer\): \$14,594/);
});

test('unknown providers keep the generic connection range, labeled', () => {
  const w = estimate({ county: 'Kootenai', water: SERVED('North Kootenai water district') }).components.well;
  assert.deepEqual([w.label, w.low, w.high], ['Water connection', 3000, 15000]);
  assert.match(w.basis, /Generic connection range: no published fee sourced for North Kootenai water district/);
  const s = estimate({ county: 'Kootenai', sewer: SERVED('Hayden Lake sewer district') }).components.septic;
  assert.deepEqual([s.label, s.low, s.high], ['Sewer connection', 4000, 20000]);
});

// ---- Septic, well

test('septic: SRHD $1,890 exact (draft 2026 noted), installed system labeled; PHD fee not added', () => {
  const s = estimate({ county: 'Spokane', soil: 'limited' }).components.septic;
  assert.deepEqual([s.low, s.high], [14500 + 1890, 22000 + 1890]);
  assert.equal(s.septicPermitFees, 1890);
  assert.match(s.basis, /2026 schedule is a proposed draft/);
  assert.match(s.basis, /no official installed-cost source; get installer quotes/);
  const k = estimate({ county: 'Kootenai', soil: 'favorable' }).components.septic;
  assert.deepEqual([k.low, k.high], [7500, 11500]);
  assert.match(k.basis, /Panhandle Health District/);
  // No double counting: the old "permits/testing" allowance is gone and no SRHD fee is on the permits line.
  const e = estimate({ county: 'Spokane' });
  assert.deepEqual(Object.keys(e.components).sort(), ['driveway', 'electric', 'permits', 'septic', 'sitework', 'well']);
  assert.doesNotMatch(e.components.permits.basis, /SRHD/);
});

// Three wells at similar elevation (public/well-terrain.js attaches the terrain answer as
// wells.terrain): moderate confidence, 200 ft, range 190-210 ft.
const terrainWells = () => {
  const wells = [210, 190, 200].map(d => ({ properties: { CompletedDepth: d } }));
  wells.terrain = { available: true, estimate: { confidence: 'moderate', depthFt: 200, lowFt: 190, highFt: 210, planningDepthFt: 210, scoreDepthFt: 200, comparableCount: 3, usedCount: 3, parcelElevationFt: 2400 } };
  return wells;
};

// Most likely well (owner request 2026-11-20): central depth x $51/ft + $4,500 pump package (the
// midpoints of the $42-$60/ft and $3,500-$5,500 planning rates); the likely range is the likely
// depth range x the same rate (no low depth x low rate to high depth x high rate).
test('well: exact Ecology $200 / IDWR $75 fee + the most likely depth, driller quote recommended', () => {
  const wells = terrainWells();
  const wa = estimate({ county: 'Spokane', wells, wria: { available: true, number: 57, name: 'Middle Spokane' } }).components.well;
  // 200 ft median, likely 190-210 ft; SRHD $180 only on the high end.
  assert.deepEqual([wa.central, wa.low, wa.high], [200 * 51 + 4500 + 200, 190 * 51 + 4500 + 200, 210 * 51 + 4500 + 200 + 180]);
  assert.equal(wa.tail, null);
  assert.match(wa.basis, /driller quote recommended/);
  assert.match(wa.basis, /Ecology notice of intent/);
  assert.match(wa.basis, /200 ft estimated well depth \(range 190–210 ft; 3 wells at similar elevation\)/);
  assert.match(wa.basis, /Priced at 200 ft \(median of 3 comparable wells; likely range their 25th-75th percentile\), likely 190-210 ft, x \$51\/ft \+ \$4,500 pump, tank and wiring/);
  assert.match(wa.summary, /^Well ~\$14,900 \(likely \$14,390–\$15,590\) — 200 ft most likely depth\.$/);
  assert.equal(wa.confidence, 'Moderate');
  const id = estimate({ county: 'Kootenai', wells }).components.well;
  assert.deepEqual([id.central, id.low, id.high], [200 * 51 + 4500 + 75, 190 * 51 + 4500 + 75, 210 * 51 + 4500 + 75]);
  assert.match(id.basis, /IDWR drilling permit \(domestic\) \$75/);
  // Elevation not checked: the closest-five median 200 ft, range 200-300 ft (1.5x), low confidence:
  // central = the 250 ft midpoint, likely +/- 25% inside the range (200-300 ft).
  const plain = [210, 190, 200].map(d => ({ properties: { CompletedDepth: d } }));
  const low = estimate({ county: 'Kootenai', wells: plain }).components.well;
  assert.deepEqual([low.central, low.low, low.high], [250 * 51 + 4500 + 75, 200 * 51 + 4500 + 75, 300 * 51 + 4500 + 75]);
  assert.equal(low.confidence, 'Low');
  assert.match(low.basis, /elevation not checked, low confidence/);
});

const terrainAnswer = estimate => { const w = [300, 320, 340].map(d => ({ properties: { CompletedDepth: d } })); w.terrain = { available: true, estimate: { usedCount: 8, parcelElevationFt: 3000, ...estimate } }; return w; };
test('well central depth and likely range: comparable percentiles, deep wells as a note, low-confidence weighting', () => {
  const plan = wells => estimate({ county: 'Kootenai', wells }).components.well;
  // Moderate, deep wells raised the high end to 890 ft: likely = the comparable 25th-75th
  // percentile (220-600 ft), the 890 ft deep-well top is the tail at $60/ft + $5,500 + $75.
  const k = plan(terrainAnswer({ confidence: 'moderate', depthFt: 380, lowFt: 220, highFt: 890, planningDepthFt: 890, comparableCount: 5, comparableMedianFt: 380, comparableP25Ft: 220, comparableP75Ft: 600, deepWells: { count: 14, medianFt: 890, raisedHigh: true, single: null } }));
  assert.deepEqual([k.depthPlan.centralFt, k.depthPlan.lowFt, k.depthPlan.highFt, k.depthPlan.tailFt], [380, 220, 600, 890]);
  assert.deepEqual([k.central, k.low, k.high, k.tail.value], [380 * 51 + 4575, 220 * 51 + 4575, 600 * 51 + 4575, 890 * 60 + 5500 + 75]);
  assert.match(k.tail.text, /^Could reach ~\$59k if drilling to 890 ft \(deep wells nearby; \$60\/ft \+ \$5,500 pump package\)\.$/);
  assert.match(k.basis, /Not in the total\.$/);
  // The same answer cached before the percentiles existed: central +/- 25% (290-480 ft).
  const old = plan(terrainAnswer({ confidence: 'moderate', depthFt: 380, lowFt: 220, highFt: 890, planningDepthFt: 890, comparableCount: 5, deepWells: { count: 14, medianFt: 890, raisedHigh: true, single: null } }));
  assert.deepEqual([old.depthPlan.lowFt, old.depthPlan.highFt, old.depthPlan.tailFt], [290, 480, 890]);
  // Low confidence, mostly drainage wells, 4 at similar elevation (median 180 ft), static water 170 ft:
  // (2 x 345 midpoint + 2 x 180) / 4 = 262.5 -> 260 ft (above 170 + 50); likely 230-330 ft; tail 460 ft.
  const g = plan(terrainAnswer({ confidence: 'low', depthFt: 230, lowFt: 230, highFt: 460, planningDepthFt: 460, comparableCount: 4, comparableMedianFt: 180, waterLevelDepthFt: 170, waterLevelWells: 12, deepWells: { count: 0, raisedHigh: false, single: null } }));
  assert.deepEqual([g.depthPlan.centralFt, g.depthPlan.lowFt, g.depthPlan.highFt, g.depthPlan.tailFt], [260, 230, 330, 460]);
  assert.match(g.basis, /midpoint of the 230-460 ft low-confidence range, weighted toward 2 wells at similar elevation \(180 ft\)/);
  assert.match(g.tail.text, /the top of the low-confidence depth range/);
  // Static water 250 ft below the homesite: at least 300 ft, kept inside the 100-200 ft range.
  const w = plan(terrainAnswer({ confidence: 'low', depthFt: 100, lowFt: 100, highFt: 200, planningDepthFt: 200, comparableCount: 0, waterLevelDepthFt: 250, waterLevelWells: 3, deepWells: { count: 0, raisedHigh: false, single: null } }));
  assert.deepEqual([w.depthPlan.centralFt, w.depthPlan.lowFt, w.depthPlan.highFt, w.depthPlan.tailFt], [200, 150, 200, null]);
  // No compounding anywhere: the likely range is depth x one rate, so its width is exactly
  // (likely high ft - likely low ft) x $51 (+ high-end-only fees).
  for (const x of [k, g, w]) assert.equal(x.high - x.low, (x.depthPlan.highFt - x.depthPlan.lowFt) * 51);
});

test('existing well recorded on the parcel: the inspection allowance, unchanged', () => {
  const existingWell = { available: true, score: 65, match: { source: 'gwic', gwicId: 161578, completedDepth: 25, completionYear: 1994, evidence: { onParcel: true } } };
  const w = estimate({ county: 'Yellowstone', existingWell, wells: terrainWells() }).components.well;
  assert.deepEqual([w.label, w.low, w.high, w.central, w.tail], ['Existing well (due diligence)', 700, 1800, 1250, null]);
  assert.match(w.basis, /Existing well recorded \(GWIC #161578, 25 ft, 1994\)/);
});

test('well in WRIA 55 adds the $500 surcharge + $3,000-$5,000 mitigation certificate; WRIA 54/56/57 add nothing', () => {
  const base = estimate({ county: 'Spokane', wria: { available: true, number: 57, name: 'Middle Spokane' } }).components.well;
  const w55 = estimate({ county: 'Spokane', wria: { available: true, number: 55, name: 'Little Spokane', source: { name: 'WA Ecology WRIA', url: 'https://example.test' } } }).components.well;
  assert.deepEqual([w55.low - base.low, w55.high - base.high], [3500, 5500]);
  assert.match(w55.basis, /ESSB 6091 WRIA 55 surcharge \$500/);
  assert.match(w55.basis, /Package A \$3,000 or B \$5,000/);
  for (const n of [54, 56]) assert.equal(estimate({ county: 'Spokane', wria: { available: true, number: n, name: 'x' } }).components.well.low, base.low);
  const down = estimate({ county: 'Spokane', wria: { available: false, status: 'source_unavailable' } }).components.well;
  assert.equal(down.low, base.low);
  assert.match(down.basis, /Watershed \(WRIA\) not checked/);
  // Public water: no well, so no WRIA charge.
  const pw = estimate({ county: 'Spokane', water: SERVED('City of Spokane'), wria: { available: true, number: 55, name: 'Little Spokane' } }).components.well;
  assert.doesNotMatch(pw.basis, /WRIA/);
});

// ---- Permits

test('permits: Kootenai County 2026 formula, City of Spokane 2025 table, Spokane County BP-04 + BP-04P, generic elsewhere', () => {
  // Kootenai: valuation 2,000 x 196.82 + 500 x 75.04 = 431,160; permit 993.75 + 5.60 x 332 = 2,852.95;
  // x 1.30 + 141 + 176 = 4,025.84; + $250 approach (PFHD placeholder); high adds the $187 site-disturbance review.
  const k = estimate({ county: 'Kootenai' }).components.permits;
  assert.deepEqual([k.low, k.high], [Math.round(4025.835 + 250), Math.round(4025.835 + 187 + 250)]);
  assert.match(k.basis, /Assumes a 2,000 sf home with a 500 sf attached garage \(an assumption/);
  assert.match(k.basis, /placeholder/);
  assert.ok(k.sources.some(s => /Resolution No\. 2026-62/.test(s.name) && s.url === 'https://www.kcgov.us/DocumentCenter/View/24018'));
  // City of Spokane: $3,560.05-$4,703.80 by valuation + $32.10 residential approach.
  const c = estimate({ county: 'Spokane', jurisdiction: 'City of Spokane' }).components.permits;
  assert.deepEqual([c.low, c.high], [Math.round(3560.05 + 32.10), Math.round(4703.80 + 32.10)]);
  assert.match(c.basis, /owner-provided City schedule/);
  // Spokane County, rural, septic: 138.29 + 89.70 + 936.88 + 6.50 = 1,171.37 building; + plumbing 139.23
  // + mechanical 192.53 + planning 411.36 + septic review 164.54 + 56.57 = 2,135.60.
  const r = estimate({ county: 'Spokane', jurisdiction: 'Spokane County' }).components.permits;
  assert.deepEqual([r.low, r.high], [2136, 2136]);
  assert.match(r.basis, /building permit \$1,171.37/);
  assert.match(r.basis, /Plumbing permit, county worked example \(typical home, 17 fixtures\) \$139.23/);
  assert.match(r.basis, /Mechanical permit, county worked example \(typical home\) \$192.53/);
  assert.match(r.basis, /Outside the mapped Urban Growth Area/);
  // UGA with public sewer: planning $246.81, no septic review: 1,171.37 + 139.23 + 192.53 + 246.81 = 1,749.94.
  const u = estimate({ county: 'Spokane', jurisdiction: 'Spokane County', uga: true, sewer: SERVED('Spokane County Utilities') }).components.permits;
  assert.deepEqual([u.low, u.high], [1750, 1750]);
  // UGA layer failed (src/counties/spokane.js sends intersects:false with status 'unavailable'):
  // not "outside"; the line spans both planning fees, 2,135.60 - 411.36 + 246.81 = 1,971.05 to 2,135.60.
  const unknown = facts({ county: 'Spokane', jurisdiction: 'Spokane County' });
  unknown.zoningPermits.urbanGrowthArea = { intersects: false, status: 'unavailable', error: 'Spokane County GIS temporarily unavailable — verify with the county' };
  const uk = page(unknown).est().components.permits;
  assert.deepEqual([uk.low, uk.high], [1971, 2136]);
  assert.match(uk.basis, /UGA not checked \(county GIS unavailable\)/);
  assert.doesNotMatch(uk.basis, /Outside the mapped Urban Growth Area/);
  // Shoreline / wetland-buffer overlays: information only.
  const o = estimate({ county: 'Spokane', jurisdiction: 'Spokane County', overlays: [{ type: 'shoreline' }, { type: 'wetland_buffer' }] }).components.permits;
  assert.equal(o.low, r.low);
  assert.match(o.basis, /information only \(not added\): Shoreline exemption \$1,151.82.*Buffer adjustment \$822.73/);
  // Unsourced city.
  const v = estimate({ county: 'Spokane', jurisdiction: 'City of Spokane Valley' }).components.permits;
  assert.deepEqual([v.low, v.high], [3000, 6000]);
  assert.match(v.basis, /City of Spokane Valley: building permit fee schedule not sourced/);
});

// ---- Driveway, site work

test('driveway: measured length x local DOT $/ft; unknown length -> labeled 100-500 ft range', () => {
  // 12 ft x 0.5 ft / 27 x 1.5 = 0.3333 t/ft; 12 x 0.5 / 27 = 0.2222 cy/ft.
  const id = (agg, exc) => agg / 3 + exc * 2 / 9;
  const k = estimate({ county: 'Kootenai', road: ROAD(300) }).components.driveway;
  assert.deepEqual([k.low, k.high], [Math.round(300 * id(29, 21)), Math.round(300 * id(34.2, 24))]);
  assert.match(k.basis, /300 ft straight line from the parcel interior point/);
  assert.match(k.basis, /Materials at highway-bid prices; small jobs cost more/);
  assert.match(k.basis, /Culvert not included/);
  const s = estimate({ county: 'Spokane', road: ROAD(300) }).components.driveway;
  assert.deepEqual([s.low, s.high], [Math.round(300 * id(32, 37)), Math.round(300 * id(45, 50))]);
  for (const road of [{ available: false, status: 'source_unavailable' }, undefined]) {
    const u = estimate({ county: 'Kootenai', road }).components.driveway;
    assert.deepEqual([u.low, u.high], [Math.round(100 * id(29, 21)), Math.round(500 * id(34.2, 24))]);
    assert.match(u.basis, /range for a 100-500 ft driveway/);
  }
});

// Coordinator follow-up 2026-11-12: measure to the nearest road of any kind; a long distance is a
// range from 100 ft; the length is capped at 1,500 ft with an access note.
test('driveway: private roads, long distances and the 1,500 ft cap', () => {
  const id = (agg, exc) => agg / 3 + exc * 2 / 9;
  const lo = id(29, 21), hi = id(34.2, 24);
  // The nearest road is private: its exact length, with the access note and the public road named.
  const p = estimate({ county: 'Kootenai', road: PRIVATE_ROAD(240, 2482) }).components.driveway;
  assert.deepEqual([p.low, p.high], [Math.round(240 * lo), Math.round(240 * hi)]);
  // Under 50 ft: the 50 ft minimum allowance.
  const short = estimate({ county: 'Kootenai', road: PRIVATE_ROAD(1, 2482) }).components.driveway;
  assert.deepEqual([short.low, short.high], [Math.round(50 * lo), Math.round(50 * hi)]);
  assert.match(short.basis, /Driveway 50 ft \(minimum allowance\)/);
  assert.equal(short.lengthFt, 50);
  assert.match(p.basis, /The nearest public road is Little Spokane Dr at 2,482 ft/);
  assert.match(p.basis, /a private road or easement likely serves this parcel; verify access/);
  // Only a public road, over 1,000 ft: "100 ft to N ft", verify the access route.
  const long = estimate({ county: 'Kootenai', road: ROAD(1265) }).components.driveway;
  assert.deepEqual([long.low, long.high], [Math.round(100 * lo), Math.round(1265 * hi)]);
  assert.match(long.basis, /the range is 100 ft to 1,265 ft\. Verify the access route\./);
  assert.deepEqual([...long.lengthRangeFt], [100, 1265]);
  // Over the 1,500 ft cap.
  const cap = estimate({ county: 'Kootenai', road: ROAD(2482) }).components.driveway;
  assert.deepEqual([cap.low, cap.high], [Math.round(100 * lo), Math.round(1500 * hi)]);
  assert.match(cap.basis, /Capped at 1,500 ft: a private road or easement likely serves this parcel; verify access\./);
  // No road at all within the search: 100 ft to the cap.
  const none = estimate({ county: 'Kootenai', road: { available: true, status: 'none_within', distanceFt: null, nearestPublic: null, searchedFt: 2640 } }).components.driveway;
  assert.deepEqual([none.low, none.high], [Math.round(100 * lo), Math.round(1500 * hi)]);
  assert.match(none.basis, /No mapped road within 2,640 ft.*a private road or easement likely serves this parcel; verify access/);
  // At 1,000 ft exactly: still the measured length.
  const edge = estimate({ county: 'Kootenai', road: ROAD(1000) }).components.driveway;
  assert.deepEqual([edge.low, edge.high], [Math.round(1000 * lo), Math.round(1000 * hi)]);
});

test('site work: slope tiers as pad earthwork x local excavation $/cy + allowance', () => {
  const s = estimate({ county: 'Kootenai', grade: 4 }).components.sitework;
  assert.deepEqual([s.low, s.high], [1500 + 89 * 21, 3000 + 178 * 24]);
  const steep = estimate({ county: 'Spokane', grade: 18 }).components.sitework;
  assert.deepEqual([steep.low, steep.high], [1500 + 622 * 37, 3000 + 1067 * 50]);
  assert.match(steep.basis, /very steep/);
});

// ---- Montana: Yellowstone and Gallatin (sources re-read 2026-11-14; cost-tables.js MT_STATE)

const NWE = 'NORTHWESTERN ENERGY LLC - (MT)', YVEC = 'YELLOWSTONE VALLEY ELEC CO-OP';
const UNZONED = { status: 'unzoned', code: 'UNZONED' };

test('Montana is priced locally: Yellowstone and Gallatin profiles, coverage note', () => {
  for (const [county, label] of [['Yellowstone', 'Yellowstone County, MT'], ['Gallatin', 'Gallatin County, MT']]) {
    const e = estimate({ county, provider: NWE });
    assert.equal(e.local, true, county);
    assert.equal(e.coverageNote, `Local prices for ${label} (sourced 2026-11-14).`);
    assert.deepEqual(Object.keys(e.components).sort(), ['driveway', 'electric', 'permits', 'septic', 'sitework', 'well']);
  }
});

// Generic AcresX planning rate (no published per-foot rate): central $4,750 + $18/ft (midpoints of
// $3,500-$6,000 and $14-$22/ft); mapped distance +/- 25%; nothing mapped and no road: a 500 ft run
// (200-1,000 ft); could exceed: $6,000 + $22/ft at 2,640 ft.
test('Montana power: NorthWestern Rule 6 is the planning-rate central value minus the $400 allowance; co-ops add or credit their published fee', () => {
  const r = Math.round;
  const n = estimate({ county: 'Gallatin', provider: NWE, distanceFt: 400, distStatus: 'osm_mapped_proximity' }).components.electric;
  assert.deepEqual([n.central, n.low, n.high, n.tail], [11950 - 400, r(11950 * 0.75 - 400), r(11950 * 1.25 - 400), null]);
  assert.equal(n.formula, 'nwe-rule6');
  assert.match(n.basis, /NorthWestern Energy Rule No\. 6 \(effective 2020-03-01\)/);
  assert.match(n.basis, /actual construction cost minus a \$400 residential allowance/);
  assert.match(n.basis, /surcharge whose rate the rule does not state/);
  assert.ok(n.sources.some(s => /Rule No\. 6/.test(s.name) && /rule_6_et\.pdf$/.test(s.url) && s.verified && s.asOf === '2020-03-01'));
  assert.ok(n.sources.some(s => !s.verified), 'the generic part stays an unverified estimate');
  const nu = estimate({ county: 'Yellowstone', provider: NWE }).components.electric;
  assert.deepEqual([nu.central, nu.low, nu.high, nu.tail.value], [13350, 7950, 22350, 64080 - 400]);
  // With a road 430 ft away (Gallatin 06069905302080000, 2026-11-20): run 430 ft (323-645 ft).
  const road = estimate({ county: 'Gallatin', provider: NWE, road: ROAD(430, 'SKY RIDGE DR') }).components.electric;
  assert.deepEqual([road.central, road.low, road.high], [4750 + 430 * 18 - 400, r(4750 + 322.5 * 18 - 400), r(4750 + 645 * 18 - 400)]);
  assert.equal(road.tail.value, 6000 + 1320 * 22 - 400);
  // YVEC: $150 deposit credited toward construction, so it only sets a floor.
  const y = estimate({ county: 'Yellowstone', provider: YVEC }).components.electric;
  assert.deepEqual([y.label, y.central, y.low, y.high], ['Power (Yellowstone Valley Electric Cooperative)', 13750, 8350, 22750]);
  assert.match(y.basis, /\$150 construction deposit \(non-refundable, credited toward construction charges\)/);
  assert.match(y.basis, /prepay 50% of the estimate up to \$2,000 and 100% above \$2,000/);
  assert.ok(y.sources.some(s => s.url === 'https://www.yvec.com/new-construction/' && s.verified));
  const m = estimate({ county: 'Yellowstone', provider: 'MID-YELLOWSTONE ELEC COOP, INC' }).components.electric;
  assert.deepEqual([m.label, m.central, m.low, m.high], ['Power (Mid-Yellowstone Electric Cooperative)', 13750, 8350, 22750]);
  assert.match(m.basis, /may, but is not required to, contribute up to \$1,000/);
  // Park Electric: $500 site visit fee, credited (floor). 0 ft OSM -> the 50 ft minimum run.
  const park = estimate({ county: 'Gallatin', provider: 'PARK ELECTRIC COOP INC', distanceFt: 0, distStatus: 'osm_mapped_proximity' }).components.electric;
  assert.deepEqual([park.central, park.low, park.high], [5650, r(5650 * 0.75), r(5650 * 1.25)]);
  assert.match(park.basis, /\$500 site visit fee/);
  // Fall River: $250 estimate fee, added to every figure.
  const fr = estimate({ county: 'Gallatin', provider: 'FALL RIVER RURAL ELEC COOP INC' }).components.electric;
  assert.deepEqual([fr.central, fr.low, fr.high, fr.tail.value], [14000, 8600, 23000, 64330]);
  assert.match(fr.basis, /\$250 estimate fee \(charged for every estimate\), added/);
  const v = estimate({ county: 'Gallatin', provider: 'VIGILANTE ELECTRIC COOP INC' }).components.electric;
  assert.deepEqual([v.central, v.low, v.high], [13750, 8350, 22750]);
  assert.match(v.basis, /No published line-extension terms found/);
  for (const e of [n, y, m, park, fr, v]) assert.equal(e.quoteRecommended, true);
});

test('Montana well: DNRC $400 Notice of Intent + $250 Notice of Completion on every figure; no WRIA charge', () => {
  const wells = terrainWells();
  for (const county of ['Yellowstone', 'Gallatin']) {
    const w = estimate({ county, wells, wria: { available: true, number: 55, name: 'x' } }).components.well;
    assert.deepEqual([w.central, w.low, w.high], [200 * 51 + 4500 + 650, 190 * 51 + 4500 + 650, 210 * 51 + 4500 + 650], county);
    assert.match(w.basis, /DNRC Notice of Intent \(Form 602I\) \$400 \+ DNRC Notice of Completion \(Form 602\) \$250/);
    assert.doesNotMatch(w.basis, /WRIA/);
    assert.ok(w.sources.some(s => /602I\.pdf$/.test(s.url) && s.asOf === '2026-01-01' && s.verified));
    assert.ok(w.sources.some(s => /602\.pdf$/.test(s.url) && s.verified));
  }
});

test('Montana septic: RiverStone Health $600 (dosed design and lot fee in the high end); Gallatin health dept $650', () => {
  // RiverStone: water supply 110 + gravity drainfield 120 + nondegradation 70 + inspection 300 = 600;
  // high adds dosed design 180 + lot/COS tract 160 = 940.
  const y = estimate({ county: 'Yellowstone', soil: 'moderate' }).components.septic;
  assert.deepEqual([y.low, y.high], [10500 + 600, 15500 + 940]);
  assert.equal(y.septicPermitFees, 600);
  assert.match(y.basis, /engineer or land use consultant typically prepares the application/);
  assert.ok(y.sources.some(s => /Local-Fees-2024\.8\.22\.pdf$/.test(s.url) && s.asOf === '2024-08-22' && s.verified));
  // GCCHD: $375 permit + $275 review (site evaluation lot).
  const g = estimate({ county: 'Gallatin', soil: 'favorable' }).components.septic;
  assert.deepEqual([g.low, g.high], [7500 + 650, 11500 + 650]);
  assert.match(g.basis, /\$140 instead for a lot not requiring site evaluation/);
  assert.match(g.basis, /Registered Site Evaluator/);
  assert.ok(g.sources.some(s => /HC-1-Fee-schedule-only\.pdf$/.test(s.url) && s.asOf === '2018-10-27'));
});

test('Montana permits: no county building permit; DLI electrical + plumbing + county approach, zoning permit only in a county district', () => {
  // DLI electrical $200 (<=200 A) - $380 (201-400 A); plumbing 17 x 10 + 20 + 20 + 25 + 2 x 6 = 247.
  // Yellowstone, rural unzoned: 200 + 247 + 75 = 522; 380 + 247 + 75 = 702.
  const yr = estimate({ county: 'Yellowstone', jurisdiction: 'Yellowstone County', zoning: UNZONED }).components.permits;
  assert.deepEqual([yr.low, yr.high], [522, 702]);
  assert.equal(yr.label, 'Permits (state electrical, plumbing + approach)');
  assert.match(yr.basis, /does not issue building permits outside the city limits of Billings/);
  assert.match(yr.basis, /= \$247 \(not needed when the owner does the plumbing/);
  assert.match(yr.basis, /Mapped unzoned, so no county zoning permit is added/);
  assert.ok(yr.sources.every(s => s.verified), 'every permit figure is from a published schedule');
  // Yellowstone, Special Zoning District 16: + $77 zoning compliance (dated schedule).
  const yz = estimate({ county: 'Yellowstone', jurisdiction: 'Yellowstone County', zoning: { status: 'gis_match', code: 'D16' } }).components.permits;
  assert.deepEqual([yz.low, yz.high], [599, 779]);
  assert.match(yz.basis, /Inside a county zoning district \(D16\): Zoning compliance permit \(residential\) \$77 \(from a fee schedule headed FY21-22-23; the latest published figure, possibly out of date\)/);
  // Gallatin, zoned (RR-10): LUP = max(430, 0.25% x value), value >= 2,000 x 200 + 500 x 100 = 450,000 -> 1,125;
  // at the assumed $500k high valuation 1,250. 200 + 247 + 125 + 1,125 = 1,697; 380 + 247 + 125 + 1,250 = 2,002.
  const gz = estimate({ county: 'Gallatin', jurisdiction: 'Gallatin County', zoning: { status: 'gis_match', code: 'RR-10' } }).components.permits;
  assert.deepEqual([gz.low, gz.high], [1697, 2002]);
  assert.match(gz.basis, /Land Use Permit \(standard, residential\): the greater of \$430 or 0\.25% .* capped at \$5,400: \$1,125 at \$450,000 to \$1,250 at \$500,000 \(effective 2026-09-21\)/);
  assert.ok(gz.sources.some(s => /View\/1301/.test(s.url) && s.asOf === '2026-09-21'));
  assert.ok(gz.sources.some(s => /View\/168/.test(s.url)), 'Road & Bridge access permit');
  // Gallatin unzoned or a gap in the zoning map: the LUP is listed as conditional, not added.
  const gu = estimate({ county: 'Gallatin', jurisdiction: 'Gallatin County', zoning: UNZONED }).components.permits;
  assert.deepEqual([gu.low, gu.high], [572, 752]);
  const gap = estimate({ county: 'Gallatin', jurisdiction: 'Gallatin County', zoning: { status: 'no_mapped_result' } }).components.permits;
  assert.deepEqual([gap.low, gap.high], [572, 752]);
  assert.match(gap.basis, /County zoning not resolved for this parcel; not added\. Inside a county zoning district: Land Use Permit/);
  // City parcels: the city's building permit is not sourced -> generic, with the note.
  const billings = estimate({ county: 'Yellowstone', jurisdiction: 'City of Billings' }).components.permits;
  assert.deepEqual([billings.low, billings.high], [3000, 6000]);
  assert.match(billings.basis, /City of Billings: building permit fee schedule not sourced/);
  assert.match(billings.basis, /Billings, Laurel and Broadview issue their own building permits/);
  assert.ok(billings.sources.some(s => !s.verified));
  const bozeman = estimate({ county: 'Gallatin', jurisdiction: 'City of Bozeman' }).components.permits;
  assert.deepEqual([bozeman.low, bozeman.high], [3000, 6000]);
  assert.match(bozeman.basis, /Bozeman, Belgrade, Manhattan and West Yellowstone issue their own building permits/);
});

test('Montana driveway and site work: MDT district bid prices per cubic yard', () => {
  // 12 ft x 0.5 ft / 27 = 2/9 cy/ft of crushed base and 2/9 cy/ft of excavation.
  const mt = (agg, exc) => (agg + exc) * 2 / 9;
  // /api/cost-context answering not_configured (no road map) -> the labeled 100-500 ft range.
  const y = estimate({ county: 'Yellowstone', road: { available: false, status: 'not_configured' } }).components.driveway;
  assert.deepEqual([y.low, y.high], [Math.round(100 * mt(50, 16.53)), Math.round(500 * mt(65, 22))]);
  assert.match(y.basis, /no county road map is connected for this county yet/);
  assert.match(y.basis, /6 in crushed base at \$50-\$65\/cy, 6 in excavation at \$16\.53-\$22\/cy; MDT Billings District low bids/);
  assert.match(y.basis, /Materials at highway-bid prices; small jobs cost more/);
  assert.ok(y.sources.length && y.sources.every(s => s.verified && /mdt\.mt\.gov/.test(s.url)));
  const g = estimate({ county: 'Gallatin', road: ROAD(300) }).components.driveway;
  assert.deepEqual([g.low, g.high], [Math.round(300 * mt(68, 20)), Math.round(300 * mt(75, 24))]);
  assert.match(g.basis, /MDT Butte District low bids/);
  const s = estimate({ county: 'Gallatin', grade: 4 }).components.sitework;
  assert.deepEqual([s.low, s.high], [1500 + 89 * 20, 3000 + 178 * 24]);
  assert.match(s.basis, /\(MDT Butte District low bids\)/);
});

// ---- Other counties, score, listings

// Stevens (cost-tables.js scope 'power', 2026-11-20): local POWER prices only. A line on Avista's
// map is priced from Avista's Washington Schedule 51 (the Spokane tariff); other utilities get
// the planning rate with the likely-run rules; every other line keeps the generic range.
test('Stevens Avista path: a mapped Avista line is priced from WA Schedule 51, the other lines stay generic', () => {
  for (const d of [8, 500]) {
    const p = page(facts({ county: 'Stevens', provider: 'AVISTA CORP', distanceFt: d }));
    const e = p.est();
    assert.equal(e.local, false);
    const spokane = estimate({ county: 'Spokane', provider: 'AVISTA CORP', distanceFt: d }).components.electric;
    const power = e.components.power;
    assert.equal(power.formula, 'avista');
    assert.equal(power.label, 'Power (Avista line extension)');
    assert.deepEqual([power.low, power.high, power.central, power.runFt], [spokane.low, spokane.high, spokane.central, spokane.runFt], `${d} ft`);
    assert.equal(power.runFt, d + 100);
    assert.match(power.basis, /Avista Washington Schedule 51/);
    // The other lines are exactly the generic ones (no Stevens price is sourced for them).
    const generic = page(facts({ county: 'Stevens', provider: 'AVISTA CORP', distanceFt: d }), { withModel: false }).run('window.__acresxScreeningCostEstimate()');
    for (const key of ['well', 'septic', 'driveway', 'sitework']) assert.deepEqual([e.components[key].low, e.components[key].high], [generic.components[key].low, generic.components[key].high], key);
    assert.deepEqual([generic.components.power.low, generic.components.power.high], [5000, 25000], 'before: the generic bucket');
    // The dashboard card and the estimate agree; the total is the sum of the lines.
    const card = p.run('window.__acresxScreeningCostEstimate()');
    assert.deepEqual([card.low, card.high], [e.low, e.high]);
    assert.equal(e.low, Object.values(e.components).reduce((a, x) => a + x.low, 0));
    assert.equal(e.coverageNote, "Power priced from Avista's Washington Schedule 51 for Stevens County, WA; other lines are generic regional ranges (local prices not yet sourced for this county).");
    assert.match(p.$('developmentCostCard').textContent, /Power priced from Avista's Washington Schedule 51 for Stevens County, WA/);
  }
  // The 8 ft line (Stevens 0434200 on 2026-11-20): an underground service from the nearest pole,
  // 108 ft, at the tariff (UG basic 11,888 + 14.31 x 8 + 10.78 x 100 - 7,210 allowance).
  const near = estimate({ county: 'Stevens', provider: 'AVISTA CORP', distanceFt: 8 }).components.power;
  assert.equal(near.design, 'underground');
  assert.equal(r(near.central), r(UG(8) - 7210));
});

test('Stevens, other utilities: the planning rate with the likely-run rules, no invented tariff', () => {
  for (const provider of ['INLAND POWER & LIGHT COMPANY', 'PUD NO 1 OF PEND OREILLE COUNTY', 'CITY OF CHEWELAH']) {
    const mapped = estimate({ county: 'Stevens', provider, distanceFt: 500 }).components.power;
    assert.equal(mapped.formula, 'generic', provider);
    // $4,750 + 500 ft x $18/ft (midpoints), +/- 25%.
    assert.equal(r(mapped.central), 4750 + 500 * 18);
    assert.deepEqual([r(mapped.low), r(mapped.high)], [r(13750 * 0.75), r(13750 * 1.25)]);
    const unmapped = estimate({ county: 'Stevens', provider }).components.power;
    assert.equal(unmapped.runSource, 'unknown');
    assert.equal(unmapped.runFt, 500);
    const e = estimate({ county: 'Stevens', provider, distanceFt: 500 });
    assert.match(e.coverageNote, /AcresX planning rate .*Stevens County, WA.*other lines are generic regional ranges/);
  }
});

test('Stevens does not ask for /api/cost-context (no county road layer; its other lines are generic)', () => {
  const p = page(facts({ county: 'Stevens', provider: 'AVISTA CORP', distanceFt: 8 }));
  assert.equal(p.run('window.AcresXCostModel.claimCostContext()'), null);
  assert.equal(p.run('window.AcresXCostModel.local(last)'), false);
  // Counties without any profile are unchanged.
  const other = page({ ...facts({ county: 'Spokane', provider: 'AVISTA CORP', distanceFt: 8 }), parcel: { type: 'Feature', geometry: square, properties: { ORIG_PARCEL_ID: 'X', _countyDisplay: 'Lincoln', _stateCode: 'WA' } } });
  assert.equal(other.run('window.AcresXCostModel.powerOnlyLine(last)'), null);
  assert.equal(other.est().coverageNote, 'Generic regional ranges; local prices not yet sourced for this county.');
});

test('the score does not read the cost estimate; listing claims change neither', () => {
  for (const [county, provider] of [['Spokane', 'Avista Utilities'], ['Kootenai', 'Avista Utilities'], ['Stevens', 'Avista Utilities'], ['Gallatin', 'NORTHWESTERN ENERGY LLC - (MT)'], ['Yellowstone', 'YELLOWSTONE VALLEY ELEC CO-OP']]) {
    const opts = { county, provider, distanceFt: 2000 };
    assert.equal(page(facts(opts)).score(), page(facts(opts), { withModel: false }).score(), county);
    const a = facts(opts), b = facts(opts);
    a.evidence = { status: 'found', claims: [{ label: 'Power at the road' }, { label: 'Septic approved' }] };
    assert.equal(JSON.stringify(page(a).est()), JSON.stringify(page(b).est()));
  }
});

// ---- Display

// The dashboard card and the report show the same estimate (owner, 2026-11-13: the card showed
// the generic $41k-$101k for Spokane 23123.9051 while the report's lines summed to $45k-$90k).
// progressive-loading.js wraps renderSummary last (on DOMContentLoaded), so while this module's
// render runs, its "dirty" flag is still set from the data that just arrived: ready('cost') is
// false although nothing is pending. The card must follow the pending inputs, not that flag.
function pageWithSections(last, waiting) {
  const clock = makeClock();
  const p = makeContext({ body: PAGE, clock, fetch: async () => { throw new Error('no network in tests'); } });
  p.ctx.__last = last;
  p.ctx.__waiting = waiting;
  p.run('var last = __last; var activeTab = "wells"; function renderSummary() {} function renderResults() {}', 'index-inline.js');
  p.run('window.AcresXSections = { ready: () => false, waitingFor: () => __waiting, claim: () => false, settle() {}, isCurrent: () => true, placeholder: () => null };', 'sections-stub.js');
  for (const f of ['screening-inputs.js', 'score-cost.js', 'screening-refinements.js', 'cost-tables.js', 'local-cost-model.js', 'public-utilities.js']) p.run(readPublic(f), f);
  p.run('renderSummary(last.parcel)');
  // The model rewrites the card's innerHTML (stored as text by the fake DOM); the generic module
  // writes into the existing .cost-value element.
  const card = p.document.getElementById('developmentCostCard');
  const value = /class="cost-value">([^<]*)</.exec(card.innerHTML)?.[1] ?? card.querySelector('.cost-value')?.textContent;
  return { value, html: card.innerHTML, est: p.run('window.AcresXCostModel.estimate()') };
}
const usdText = n => `$${n.toLocaleString('en-US')}`;

test('dashboard card: a local county shows the most likely total and the likely range once its inputs settled', () => {
  const r = pageWithSections(facts({ county: 'Spokane', provider: 'Avista Utilities', distanceFt: 500, road: ROAD(250) }), []);
  assert.equal(r.value, `~$${Math.round(r.est.central / 1000)}k`);
  assert.match(r.html, new RegExp(`Likely range ${usdText(r.est.low).replace('$', '\\$')}–${usdText(r.est.high).replace('$', '\\$')}`));
  // Higher if: Avista's dearer design at the mapped 500 ft (not in the range).
  assert.match(r.html, /class="cost-tail">Higher if: power extension\. Could exceed \$14,917/);
  assert.equal(r.est.low, Object.values(r.est.components).reduce((a, x) => a + x.low, 0));
  assert.equal(r.est.high, Object.values(r.est.components).reduce((a, x) => a + x.high, 0));
  assert.equal(r.est.central, Object.values(r.est.components).reduce((a, x) => a + x.central, 0));
  assert.ok(r.est.low <= r.est.central && r.est.central <= r.est.high);
  // Inputs still loading: the card is left to progressive-loading.js ("Updating…"), not repainted.
  const waiting = pageWithSections(facts({ county: 'Spokane', provider: 'Avista Utilities', distanceFt: 500 }), ['road access']);
  assert.notEqual(waiting.value, `~$${Math.round(waiting.est.central / 1000)}k`);
});

test('dashboard card: a county without full local prices keeps the generic card (with its local power line)', () => {
  const r = pageWithSections(facts({ county: 'Stevens', provider: 'Avista Utilities' }), []);
  assert.equal(r.est.local, false);
  assert.equal(r.value, `$${Math.round(r.est.low / 1000)}k–$${Math.round(r.est.high / 1000)}k`);
});


test('cost details show each line with basis, as-of date, source link, unverified marks and quote badges', () => {
  const p = page(facts({ county: 'Kootenai', provider: 'Avista Utilities', distanceFt: 500, road: ROAD(250) }));
  const card = p.$('developmentCostCard');
  assert.match(card.textContent, /Local prices for Kootenai County, ID \(sourced 2026-11-12\)/);
  assert.match(card.textContent, /Screening estimate, not a quote/);
  card.onclick();
  const html = p.$('results').innerHTML;
  assert.match(html, /href="https:\/\/www\.myavista\.com\/[^"]+id-schedule-51\.pdf"/);
  assert.match(html, /as of 2026-05-15/);
  assert.match(html, /Kootenai County Resolution No\. 2026-62/);
  assert.match(html, /cost-quote-badge">Get a quote/);
  assert.match(html, /unverified/);
  assert.match(html, /Screening estimate, not a quote\./);
  assert.equal((html.match(/class="result-item cost-line"/g) || []).length, 6);
});

// Owner request 2026-11-20: "Most likely ~$X; likely range $A–$B; higher if: power extension, deep
// well" on the dashboard card, and the same numbers on report pages 1 and 4.
test('dashboard card and report: the same most likely total, likely range and "higher if" notes', () => {
  const upland = terrainAnswer({ confidence: 'low', depthFt: 250, lowFt: 250, highFt: 1370, planningDepthFt: 1370, comparableCount: 0, waterLevelDepthFt: 220, waterLevelWells: 7, deepWells: { count: 1, medianFt: 1370, raisedHigh: true, single: { id: 'x', depthFt: 1365, dzFt: 105, distanceMi: 0.96 } } });
  const data = () => facts({ county: 'Yellowstone', provider: YVEC, road: ROAD(284, 'CREST VIEW DR'), wells: upland, zoning: UNZONED, jurisdiction: 'Yellowstone County' });
  const r = pageWithSections(data(), []);
  const e = r.est;
  assert.deepEqual(e.tails.map(t => t.what), ['deep well', 'power extension']);
  for (const t of e.tails) assert.ok(t.value > e.components[t.key].high, `${t.what} note is above its line's likely range`);
  assert.equal(e.high, Object.values(e.components).reduce((a, x) => a + x.high, 0), 'the tails are not added');
  assert.match(r.html, /class="cost-tail">Higher if: deep well, power extension\. Could reach ~\$88k if drilling to 1,370 ft/);
  const d = data();
  const h = makeLazyContext({ mappedSqm: 1000, last: d });
  for (const f of ['screening-inputs.js', 'cost-tables.js', 'local-cost-model.js', 'public-utilities.js', 'acreage.js', 'property-report-v2.js']) h.run(readPublic(f));
  h.context.__acresxLast = d;
  h.generate();
  const html = h.opened.at(-1);
  const k = `$${Math.round(e.central / 1000)}k`;
  assert.equal(r.value, `~${k}`);
  assert.ok(html.includes(`<p class="t-label">Most likely about ${k}</p>`), 'page 1 most likely');
  assert.ok(html.includes(`<div class="t-num t-range">${usdText(e.low)}–${usdText(e.high)}</div>`), 'page 1 likely range');
  assert.ok(r.html.includes(`Likely range ${usdText(e.low)}–${usdText(e.high)}`), 'card likely range');
  assert.ok(html.includes(`Total (matches page 1)</td><td class="amt">${usdText(e.central)}</td><td class="amt">${usdText(e.low)}–${usdText(e.high)}</td>`), 'page 4 total');
  assert.match(html, /Higher if: deep well, power extension \(page 4\)\./);
  assert.match(html, /<p class="cost-tails"><strong>Could be higher \(not in the likely range\):<\/strong> Could reach ~\$88k if drilling to 1,370 ft/);
});

test('generic counties: the report labels the line midpoints "Midpoint", not "Most likely"', () => {
  const d = facts({ county: 'Stevens', provider: 'Avista Utilities' });
  const h = makeLazyContext({ mappedSqm: 1000, last: d });
  for (const f of ['screening-inputs.js', 'score-cost.js', 'screening-refinements.js', 'cost-tables.js', 'local-cost-model.js', 'public-utilities.js', 'acreage.js', 'property-report-v2.js']) h.run(readPublic(f));
  h.context.__acresxLast = d;
  h.generate();
  const html = h.opened.at(-1);
  assert.match(html, /<p class="t-label">Midpoint about \$\d+k<\/p>/);
  assert.match(html, /<th class="amt">Midpoint<\/th><th class="amt">Range<\/th>/);
  assert.doesNotMatch(html, /Most likely/);
});

test('the printable report shows the same lines with sources and dates', () => {
  const data = facts({ county: 'Spokane', provider: 'Avista Utilities', distanceFt: 500, jurisdiction: 'City of Spokane' });
  const h = makeLazyContext({ mappedSqm: 1000, last: data });
  for (const f of ['cost-tables.js', 'local-cost-model.js', 'public-utilities.js', 'acreage.js', 'property-report-v2.js']) h.run(readPublic(f));
  h.context.__acresxLast = data;
  h.generate();
  const html = h.opened.at(-1);
  assert.match(html, /<strong>Power \(Avista line extension\)<\/strong><sup class="ref">\[\d+(, \d+)*\]<\/sup><\/td><td><span class="tag fee">Published fee<\/span>/);
  assert.match(html, /<li value="\d+">Avista Utilities, Washington Schedule 51 \(Tariff WN U-28\), as of 2026-05-15/);
  assert.match(html, /Permits \(building \+ approach\)/);
  assert.match(html, /Local prices for Spokane County, WA/);
  assert.match(html, /AcresX planning allowance \(no official source\) \(unverified\)/);
  assert.match(html, /Estimate — get a quote/);
});

// ---- /api/cost-context

let restore;
const realFetch = globalThis.fetch;
before(() => { restore = configureUpstream({ backoffMs: 0, log: () => {} }); });
after(() => { restore(); globalThis.fetch = realFetch; });
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
// A road running north-south 0.002 deg of longitude east of the point (about 492 ft at 47.7 N).
const LAT = 47.7, LON = -116.8;
const roadFeature = (attrs, dLon = 0.002) => ({ attributes: attrs, geometry: { paths: [[[LON + dLon, LAT - 0.01], [LON + dLon, LAT + 0.01]]] } });
function stub(routes) {
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const layer = `${url.origin}${url.pathname.replace(/\/query$/, '')}`;
    const ring = Number(url.searchParams.get('distance'));
    calls.push({ layer, ring, where: url.searchParams.get('where') });
    const r = routes[layer];
    if (!r) throw new Error(`unexpected ${layer}`);
    return typeof r === 'function' ? r(ring) : r.clone();
  };
  return calls;
}

test('road access: Kootenai nearest road of any kind, then searches on for the nearest public road', async () => {
  // A private lane in the first ring; the public road only in the 2,640 ft ring.
  const calls = stub({ [KOOTENAI_ROADS_LAYER]: ring => json({ features: [
    ...(ring >= 330 ? [roadFeature({ ST_NAME: 'BIRDSONG', ST_TYPE: 'LN', CARTO_TYPE: 'LOCAL ROAD', STATUS: 'PRIVATE' }, 0.0005)] : []),
    ...(ring >= 2640 ? [roadFeature({ ST_NAME: 'TWINLOW', ST_TYPE: 'RD', CARTO_TYPE: 'LOCAL ROAD', STATUS: 'PUBLIC' }, 0.008)] : [])
  ] }) });
  const r = await lookupRoadAccess({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON });
  assert.equal(r.status, 'found');
  assert.ok(Math.abs(r.distanceFt - 123) < 5, `about 123 ft, got ${r.distanceFt}`);
  assert.deepEqual(r.road, { name: 'BIRDSONG LN', kind: 'private local road', public: false });
  assert.equal(r.nearestPublic.road.name, 'TWINLOW RD');
  assert.ok(Math.abs(r.nearestPublic.distanceFt - 1966) < 20, `about 1,966 ft, got ${r.nearestPublic.distanceFt}`);
  assert.deepEqual(calls.map(c => c.ring), [330, 1320, 2640]);
  assert.match(calls[0].where, /STATUS IN \('PUBLIC','PRIVATE','MIXED'\)/);
  // A public road in the first ring stops the search there.
  const one = stub({ [KOOTENAI_ROADS_LAYER]: () => json({ features: [roadFeature({ ST_NAME: 'BEST', ST_TYPE: 'RD', CARTO_TYPE: 'LOCAL ROAD', STATUS: 'PUBLIC' }, 0.0005)] }) });
  const q = await lookupRoadAccess({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON });
  assert.deepEqual([q.road.public, q.nearestPublic.distanceFt, one.length], [true, q.distanceFt, 1]);
});

test('road access: Spokane asks both street layers; a failed layer makes the answer unavailable', async () => {
  stub({
    [SPOKANE_ENGINEERING_STREETS]: json({ features: [roadFeature({ RoadName: 'Far Rd', JurDesc: 'County' }, 0.003)] }),
    [SPOKANE_PUBLIC_SAFETY_STREETS]: json({ features: [roadFeature({ FullName: 'N Near St', RoadClass: 'Local', Jurisdiction: 'Spokane' })] })
  });
  const r = await lookupRoadAccess({ state: 'WA', county: 'Spokane', lat: LAT, lon: LON });
  assert.deepEqual([r.status, r.road.name], ['found', 'N Near St']);
  stub({ [SPOKANE_ENGINEERING_STREETS]: json({ features: [] }), [SPOKANE_PUBLIC_SAFETY_STREETS]: new Response('down', { status: 503 }) });
  const down = await lookupRoadAccess({ state: 'WA', county: 'Spokane', lat: LAT, lon: LON });
  assert.deepEqual([down.available, down.status], [false, 'source_unavailable']);
  stub({ [KOOTENAI_ROADS_LAYER]: json({ features: [] }) });
  const none = await lookupRoadAccess({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON });
  assert.deepEqual([none.status, none.distanceFt, none.searchedFt], ['none_within', null, 2640]);
  assert.equal(roadConfig('MT', 'Missoula'), null);
  assert.equal((await lookupRoadAccess({ state: 'WA', county: 'Stevens', lat: LAT, lon: LON })).status, 'not_configured');
});

// ---- Montana road centerlines (owner request 2026-11-17): Yellowstone and Gallatin County layers,
// replayed from test/fixtures/montana-roads.json (recorded live, road fields and geometry only).
const MT_ROADS = JSON.parse(readFileSync(new URL('./fixtures/montana-roads.json', import.meta.url), 'utf8'));
function replay(layerUrl, rec) {
  const byRing = new Map(rec.rings.map(r => [r.ring, r.features]));
  return stub({ [layerUrl]: ring => json({ features: byRing.get(ring) || [] }) });
}

test('road access: Yellowstone nearest road from the county layer (recorded), public dedicated street', async () => {
  const rec = MT_ROADS.yellowstone;
  const calls = replay(YELLOWSTONE_ROADS_LAYER, rec);
  const r = await lookupRoadAccess({ state: 'MT', county: 'Yellowstone County', lat: rec.lat, lon: rec.lon });
  assert.deepEqual([r.available, r.status, r.distanceFt, r.searchedFt], [true, 'found', 553, 1320]);
  assert.deepEqual(r.road, { name: 'CREST VIEW DR', kind: 'local road, dedicated public right-of-way', public: true, ownership: 'public' });
  assert.equal(r.nearestPublic.distanceFt, 553);
  assert.equal(r.source.url, YELLOWSTONE_ROADS_LAYER);
  // A public road in the 1,320 ft ring ends the search there.
  assert.deepEqual(calls.map(c => c.ring), [330, 1320]);
  assert.equal(calls[0].where, "LIFESTAT = 'ACTIVE' AND Rd_Symbl IN (2,3,4,5,10)");
});

test('road access: Gallatin nearest road has no mapped public status; the nearest public road is a county road (recorded)', async () => {
  const rec = MT_ROADS.gallatin;
  const calls = replay(GALLATIN_ROADS_LAYER, rec);
  const r = await lookupRoadAccess({ state: 'MT', county: 'Gallatin', lat: rec.lat, lon: rec.lon });
  assert.deepEqual([r.status, r.distanceFt, r.searchedFt], ['found', 430, 2640]);
  assert.deepEqual(r.road, { name: 'SKY RIDGE DR', kind: 'road, public status not mapped', public: false, ownership: 'unknown' });
  assert.deepEqual([r.nearestPublic.distanceFt, r.nearestPublic.road.name, r.nearestPublic.road.kind], [2112, 'NASH RD', 'county road']);
  assert.deepEqual(calls.map(c => c.ring), [330, 1320, 2640]);
  assert.match(calls[0].where, /CLASSIFICATION <> 'Interstate'/);
  assert.match(calls[0].where, /CONDITION <> 'DRIVEWAY'/);
});

test('road access: Montana no road within range (recorded) and upstream failure', async () => {
  const rec = MT_ROADS.yellowstoneNoRoad;
  replay(YELLOWSTONE_ROADS_LAYER, rec);
  const none = await lookupRoadAccess({ state: 'MT', county: 'Yellowstone', lat: rec.lat, lon: rec.lon });
  assert.deepEqual([none.available, none.status, none.distanceFt, none.nearestPublic, none.searchedFt], [true, 'none_within', null, null, 2640]);
  stub({ [GALLATIN_ROADS_LAYER]: new Response('down', { status: 503 }) });
  const down = await lookupRoadAccess({ state: 'MT', county: 'Gallatin', lat: 45.6, lon: -111.0 });
  assert.deepEqual([down.available, down.status], [false, 'source_unavailable']);
  stub({ [YELLOWSTONE_ROADS_LAYER]: json({ error: { code: 500, message: 'Unable to complete operation.' } }) });
  const bad = await lookupRoadAccess({ state: 'MT', county: 'Yellowstone', lat: 45.7, lon: -108.5 });
  assert.deepEqual([bad.available, bad.status], [false, 'source_unavailable']);
});

test('Montana road field mappings: public, private and unmapped ownership', () => {
  const y = a => describeYellowstoneRoad(a);
  assert.deepEqual(y({ STRLABEL: 'WOOD ROSE DR', Rd_Symbl: 10, RDCLASS: 'STREETS', OWNER: 'PRIVATE' }), { name: 'WOOD ROSE DR', kind: 'private road', public: false, ownership: 'private' });
  assert.deepEqual(y({ STRLABEL: 'HILLCREST RD', Rd_Symbl: 4, RDCLASS: 'MINOR ARTERIAL', OWNER: 'COUNTY' }), { name: 'HILLCREST RD', kind: 'minor arterial', public: true, ownership: 'public' });
  assert.equal(y({ Rd_Symbl: 5, RDCLASS: 'STREETS', OWNER: 'COUNTY' }).kind, 'county road');
  assert.equal(y({ Rd_Symbl: 5, RDCLASS: 'STREETS', OWNER: 'BILLINGS' }).kind, 'city street (Billings)');
  assert.equal(y({ Rd_Symbl: 2, RDCLASS: 'US HWY', OWNER: 'STATE' }).kind, 'US highway');
  // A private easement, and owners whose public status the county does not state.
  assert.deepEqual([y({ Rd_Symbl: 5, OWNER: 'PRIVATE ESMT' }).kind, y({ Rd_Symbl: 5, OWNER: 'PRIVATE ESMT' }).ownership], ['private easement road', 'private']);
  assert.deepEqual([y({ Rd_Symbl: 5, OWNER: 'UPPE' }).public, y({ Rd_Symbl: 5, OWNER: 'UPPE' }).ownership], [false, 'unknown']);
  // Rd_Symbl 10 is a private road whatever the owner says.
  assert.equal(y({ Rd_Symbl: 10, OWNER: 'DEDICATED' }).public, false);
  const g = a => describeGallatinRoad(a);
  assert.deepEqual(g({ ROADNAME_CONCAT: 'GOLDEN EAGLE DR', OWNERSHIP: 'PUBLIC', MAINTENANCE: 'PRIVATE' }), { name: 'GOLDEN EAGLE DR', kind: 'public road, privately maintained', public: true, ownership: 'public' });
  assert.deepEqual(g({ DIRPRE: 'N', ROADNAME: 'ROUSE', ROADTYPE: 'AVE', OWNERSHIP: 'BOZEMAN', MAINTENANCE: 'BOZEMAN' }), { name: 'N ROUSE AVE', kind: 'city street (Bozeman)', public: true, ownership: 'public' });
  assert.equal(g({ OWNERSHIP: 'FEDERAL', MAINTENANCE: 'FEDERAL' }).kind, 'federal road (e.g. Forest Service)');
  assert.equal(g({ OWNERSHIP: 'COUNTY', MAINTENANCE: 'COUNTY' }).kind, 'county road');
  assert.deepEqual([g({ OWNERSHIP: 'PRIVATE' }).kind, g({ OWNERSHIP: 'PRIVATE' }).ownership], ['private road', 'private']);
  for (const o of ['TBD', 'OUT OF COUNTY', '', null]) assert.deepEqual([g({ OWNERSHIP: o }).public, g({ OWNERSHIP: o }).ownership], [false, 'unknown']);
  assert.ok(roadConfig('MT', 'Yellowstone') && roadConfig('MT', 'gallatin county'));
});

test('Montana driveway line: measured length from the county road map, the same formula and labels as Spokane', async () => {
  const mt = (agg, exc) => (agg + exc) * 2 / 9;
  // Yellowstone (recorded): 553 ft to a public street.
  replay(YELLOWSTONE_ROADS_LAYER, MT_ROADS.yellowstone);
  const yr = await lookupRoadAccess({ state: 'MT', county: 'Yellowstone', lat: MT_ROADS.yellowstone.lat, lon: MT_ROADS.yellowstone.lon });
  const y = estimate({ county: 'Yellowstone', road: yr }).components.driveway;
  assert.deepEqual([y.low, y.high, y.lengthFt, y.confidence], [Math.round(553 * mt(50, 16.53)), Math.round(553 * mt(65, 22)), 553, 'Moderate']);
  assert.match(y.basis, /^553 ft straight line from the parcel interior point \(assumed homesite\) to CREST VIEW DR \(local road, dedicated public right-of-way\) on the county's road centerline map\. Driveway 553 ft x/);
  assert.match(y.basis, /MDT Billings District low bids/);
  assert.ok(y.sources.some(s => s.url === YELLOWSTONE_ROADS_LAYER));
  // Gallatin (recorded): the nearest road's public status is not mapped; the public road is named.
  replay(GALLATIN_ROADS_LAYER, MT_ROADS.gallatin);
  const gr = await lookupRoadAccess({ state: 'MT', county: 'Gallatin', lat: MT_ROADS.gallatin.lat, lon: MT_ROADS.gallatin.lon });
  const g = estimate({ county: 'Gallatin', road: gr }).components.driveway;
  assert.deepEqual([g.low, g.high, g.lengthFt], [Math.round(430 * mt(68, 20)), Math.round(430 * mt(75, 24)), 430]);
  assert.match(g.basis, /430 ft straight line .* to SKY RIDGE DR \(road, public status not mapped\) on the county's road centerline map\. The nearest public road is NASH RD at 2,112 ft\. The nearest road's public status is not mapped: a private road or easement likely serves this parcel; verify access\. Driveway 430 ft x/);
  // A road mapped as private keeps Spokane's wording.
  const p = estimate({ county: 'Gallatin', road: PRIVATE_ROAD(240, 2482) }).components.driveway;
  assert.match(p.basis, /The nearest road is private: a private road or easement likely serves this parcel; verify access\. Driveway 240 ft/);
  // No road within 2,640 ft (recorded), then the county map down: Spokane's labeled ranges.
  replay(YELLOWSTONE_ROADS_LAYER, MT_ROADS.yellowstoneNoRoad);
  const nr = await lookupRoadAccess({ state: 'MT', county: 'Yellowstone', lat: MT_ROADS.yellowstoneNoRoad.lat, lon: MT_ROADS.yellowstoneNoRoad.lon });
  const n = estimate({ county: 'Yellowstone', road: nr }).components.driveway;
  assert.deepEqual([n.low, n.high], [Math.round(100 * mt(50, 16.53)), Math.round(1500 * mt(65, 22))]);
  assert.match(n.basis, /^No mapped road within 2,640 ft of the parcel interior point/);
  stub({ [YELLOWSTONE_ROADS_LAYER]: new Response('down', { status: 503 }) });
  const dr = await lookupRoadAccess({ state: 'MT', county: 'Yellowstone', lat: 45.7, lon: -108.5 });
  const d = estimate({ county: 'Yellowstone', road: dr }).components.driveway;
  assert.deepEqual([d.low, d.high, d.lengthFt], [Math.round(100 * mt(50, 16.53)), Math.round(500 * mt(65, 22)), null]);
  assert.match(d.basis, /^The county road map did not answer; range for a 100-500 ft driveway/);
});

test('POST /api/cost-context: road access plus the WRIA in Washington; degrades per part', async () => {
  stub({
    [SPOKANE_ENGINEERING_STREETS]: json({ features: [roadFeature({ RoadName: 'Vista Dr', JurDesc: 'County' })] }),
    [SPOKANE_PUBLIC_SAFETY_STREETS]: json({ features: [] }),
    [WA_WRIA_LAYER]: json({ features: [{ attributes: { WRIA_NR: 55, WRIA_NM: 'Little Spokane' } }] }),
    [KOOTENAI_ROADS_LAYER]: json({ features: [roadFeature({ ST_NAME: 'X', CARTO_TYPE: 'LOCAL ROAD' })] })
  });
  const post = body => worker.fetch(new Request('https://acresx.test/api/cost-context', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), {}, { waitUntil() {} });
  const wa = await (await post({ state: 'WA', county: 'Spokane', lat: LAT, lon: LON })).json();
  assert.equal(wa.roadAccess.road.name, 'Vista Dr');
  assert.deepEqual([wa.watershed.number, wa.watershed.name], [55, 'Little Spokane']);
  const id = await (await post({ state: 'ID', county: 'Kootenai', lat: LAT, lon: LON })).json();
  assert.equal(id.watershed.status, 'not_applicable');
  stub({ [WA_WRIA_LAYER]: new Response('no', { status: 500 }) });
  const w = await lookupWria({ lat: LAT, lon: LON });
  assert.deepEqual([w.available, w.status], [false, 'source_unavailable']);
});

test('cost-tables.js and local-cost-model.js are injected, in order, after the score/cost modules', async () => {
  const src = readPublic('../src/index.js');
  const list = /for\(const s of \[([^\]]+)\]\)/.exec(src)[1].split(',').map(s => s.trim().replace(/'/g, ''));
  const at = name => list.indexOf(name);
  assert.ok(at('cost-tables') > at('screening-refinements') && at('local-cost-model') === at('cost-tables') + 1);
  assert.ok(at('local-cost-model') < at('property-report-v2'));
  assert.equal(at('spokane-cost-model'), -1);
});

// ---- Existing well (owner request 2026-11-18, Yellowstone 03113503101110000)

// A Montana answer from src/services/existing-well-montana.js (evidence.onParcel decides; its
// score stays under 55 when the well is not on the parcel).
const MT_RECORDED = { available: true, state: 'MT', status: 'strong_match', confidence: 'High', score: 65, summary: 'Recorded well on this parcel (GWIC #161578, 25 ft, 1994)',
  match: { source: 'gwic', gwicId: '161578', completedDepth: 25, completionYear: 1994, evidence: { onParcel: true, insideParcel: true, ownerMatch: false } } };
const MT_NEARBY = { available: true, state: 'MT', status: 'likely_match', confidence: 'Moderate', score: 54, summary: 'Possible well record near this parcel (moderate confidence)',
  match: { source: 'gwic', gwicId: '9', completedDepth: 180, evidence: { onParcel: false, insideParcel: false, ownerMatch: true } } };

test('Montana existing well on the parcel: inspection and pump check instead of a new well', () => {
  const w = estimate({ county: 'Yellowstone', provider: YVEC, existingWell: MT_RECORDED }).components.well;
  assert.equal(w.label, 'Existing well (due diligence)');
  assert.deepEqual([w.low, w.high], [700, 1800]);
  assert.match(w.basis, /^Existing well recorded \(GWIC #161578, 25 ft, 1994\) — drilling may not be needed; verify condition\/yield\. AcresX allowance for a well inspection, pump check/);
});

test('Montana well record near (not on) the parcel: still priced as a new well', () => {
  const w = estimate({ county: 'Yellowstone', provider: YVEC, existingWell: MT_NEARBY }).components.well;
  assert.equal(w.label, 'Well');
  assert.ok(w.low > 1800);
});

test('Spokane existing-well pricing is unchanged: score >= 55 without onParcel', () => {
  const ex = { available: true, confidence: 'Moderate', score: 60, match: { evidence: { nearParcel: true, ownerMatch: false, insideParcel: false } } };
  const w = estimate({ county: 'Spokane', existingWell: ex }).components.well;
  assert.equal(w.label, 'Existing well (due diligence)');
  assert.match(w.basis, /^Existing well association detected \(Moderate confidence\)\./);
  const none = estimate({ county: 'Spokane', existingWell: { ...ex, score: 54 } }).components.well;
  assert.equal(none.label, 'Well');
});
