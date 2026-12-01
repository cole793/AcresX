#!/usr/bin/env node
// Parity of the local data store with the live services (docs/explore-index.md "Local data
// store"). Each parcel is assembled twice with the Worker's own handlers, once live (--live) and
// once on the store, and the two are compared:
//   - the score, rating and main inputs (pipeline/parity-check.mjs compareRow);
//   - request by request: every query the live run sent to a layer the store holds is answered
//     from the store too, and the two answers are compared feature by feature.
// Upstream answers can change between the two runs (a timeout, a new well record), so every
// difference is listed with what moved, not assumed to be a store bug.
//
//   node pipeline/store-parity.mjs --county spokane --parcels parcels.geojson [--n 10]
//   node pipeline/store-parity.mjs --county spokane --fixture test/fixtures/index-spokane-23123.9051.json
//
// Paused hosts (config.mjs PAUSED_HOSTS) get no request in either run, so their layers degrade the
// same way in both. Live runs need NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installRuntime, requestScope, newCounter, quietHandlerLogs } from './runtime.mjs';
import { makeApi, assembleParcel } from './assemble.mjs';
import { scoreOf, layerColumns } from './columns.mjs';
import { compareRow } from './parity-check.mjs';
import { openStore } from './store/store.mjs';
import { storeFetch, describeRequest, answerQuery, Fallthrough, newStoreStats } from './store/interceptor.mjs';
import { withoutPersonalFields } from '../src/shared/personal-fields.js';
import { STORE_DIR, PAUSED_HOSTS } from './config.mjs';
import * as spokane from './counties/spokane.mjs';

const COUNTIES = { spokane };

// Feature lists compared after the same personal-field filter the handlers apply.
export function compareAnswers(live, local) {
  const pick = a => (Array.isArray(a?.features) ? a.features : []);
  const L = withoutPersonalFields(pick(live)), S = pick(local);
  const idOf = f => f?.id ?? f?.attributes?.OBJECTID ?? f?.attributes?.FID ?? f?.properties?.OBJECTID;
  const out = { liveCount: L.length, localCount: S.length, same: false, details: [] };
  if (live?.count != null || local?.count != null) { out.same = live?.count === local?.count; return out; }
  if (L.length !== S.length) { out.details.push(`count ${L.length} live vs ${S.length} local; live ids ${L.map(idOf).join(',')} local ids ${S.map(idOf).join(',')}`); return out; }
  for (let i = 0; i < L.length; i++) {
    const a = L[i], b = S[i];
    const attrsA = a.attributes || a.properties || {}, attrsB = b.attributes || b.properties || {};
    for (const k of new Set([...Object.keys(attrsA), ...Object.keys(attrsB)])) if (JSON.stringify(attrsA[k]) !== JSON.stringify(attrsB[k])) out.details.push(`feature ${idOf(a)} ${k}: ${JSON.stringify(attrsA[k])} vs ${JSON.stringify(attrsB[k])}`);
    if (JSON.stringify(a.geometry ?? null) !== JSON.stringify(b.geometry ?? null)) out.details.push(`feature ${idOf(a)} geometry differs`);
  }
  out.same = out.details.length === 0;
  return out;
}

async function runOnce(parcel, { store, where, pausedHosts, record }) {
  const stats = newStoreStats();
  const recorder = record ? live => async (input, init) => {
    const response = await live(input, init);
    try {
      const req = await describeRequest(input, init);
      if (/\/query$/i.test(req.url) && store.layersFor(req.url.replace(/\/query$/i, '')).length && response.ok) record.push({ req, body: await response.clone().json() });
    } catch { /* not JSON */ }
    return response;
  } : null;
  const runtime = installRuntime({ cache: true, pausedHosts, intercept: record ? recorder : live => storeFetch(store, live, { stats }) });
  const counter = newCounter();
  const t = Date.now();
  try {
    const out = await requestScope.run(counter, () => assembleParcel(parcel, { api: makeApi(), where, retries: 0 }));
    const r = scoreOf(out.last, out.sections);
    return { ms: Date.now() - t, requests: counter.requests, byHost: counter.byHost, local: counter.local, fallthrough: counter.fallthroughReasons, score: r.score, rating: r.rating, measured: r.completeness?.measured, columns: layerColumns(out.last), sections: out.sections, guard: runtime.guard.report() };
  } finally { runtime.restore(); }
}

export async function storeParity({ county = 'spokane', parcels, storeFile, pausedHosts = [...PAUSED_HOSTS], log = line => console.error(line) }) {
  const C = COUNTIES[county];
  const store = openStore(storeFile);
  const results = [];
  try {
    for (const parcel of parcels) {
      const id = parcel.properties?.ORIG_PARCEL_ID || '?';
      const recorded = [];
      const live = await runOnce(parcel, { store, where: C.WHERE, pausedHosts, record: recorded });
      const local = await runOnce(parcel, { store, where: C.WHERE, pausedHosts });
      const diffs = compareRow({ score: live.score, score_rating: live.rating, score_factors_measured: live.measured, ...live.columns }, { score: local.score, rating: local.rating, measured: local.measured, columns: local.columns });
      const requests = recorded.map(({ req, body }) => {
        let answer;
        try { answer = answerQuery(store, store.layersFor(req.url.replace(/\/query$/i, '')), req.params); }
        catch (error) { return { layer: req.url, fallthrough: error instanceof Fallthrough ? error.reason : String(error?.message) }; }
        return { layer: req.url, ...compareAnswers(body, answer) };
      });
      const entry = { id, live: { score: live.score, rating: live.rating, ms: live.ms, requests: live.requests }, store: { score: local.score, rating: local.rating, ms: local.ms, requests: local.requests, local: local.local, fallthrough: local.fallthrough }, diffs, requests, sectionsLive: live.sections, sectionsStore: local.sections };
      results.push(entry);
      log(`${id}: live ${live.score?.toFixed?.(1)} ${live.rating} (${live.requests} req) | store ${local.score?.toFixed?.(1)} ${local.rating} (${local.requests} req, ${local.local} local) ${diffs.length ? `DIFF ${JSON.stringify(diffs)}` : 'MATCH'}; requests ${requests.filter(r => r.same).length}/${requests.length} identical`);
    }
  } finally { store.close(); }
  const all = results.flatMap(r => r.requests);
  return {
    parcels: results.length, matched: results.filter(r => !r.diffs.length).length,
    requestsCompared: all.length, requestsIdentical: all.filter(r => r.same).length, requestsFallthrough: all.filter(r => r.fallthrough).length,
    results
  };
}

function parseArgs(argv) {
  const out = { county: 'spokane', store: STORE_DIR, n: 10 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--county') out.county = String(next()).toLowerCase();
    else if (a === '--store') out.store = next();
    else if (a === '--parcels') out.parcels = next();
    else if (a === '--fixture') out.fixture = next();
    else if (a === '--n') out.n = Number(next());
    else throw new Error(`Unknown option ${a}`);
  }
  return out;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  let parcels = [];
  if (o.fixture) parcels.push(JSON.parse(readFileSync(o.fixture, 'utf8')).calls.find(c => c.path === '/api/parcel-search').data.parcel);
  if (o.parcels) parcels.push(...JSON.parse(readFileSync(o.parcels, 'utf8')).features);
  parcels = parcels.slice(0, o.n);
  const quiet = quietHandlerLogs();
  let report;
  try { report = await storeParity({ county: o.county, parcels, storeFile: join(o.store, `${o.county}.sqlite`) }); } finally { quiet.restore(); }
  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch(error => { console.error(error?.stack || error); process.exitCode = 1; });
