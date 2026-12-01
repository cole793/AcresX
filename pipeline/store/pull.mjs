#!/usr/bin/env node
// Fills or refreshes a county's local data store without scoring anything
// (docs/explore-index.md "Local data store"). build-index.mjs does the same at the start of a run.
//
//   node pipeline/store/pull.mjs --county spokane [--store data-cache] [--refresh] [--only id,id]
//
// Live runs from a cloud session need NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt.
// Paused hosts (pipeline/config.mjs PAUSED_HOSTS) are skipped unless --allow-paused.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installRuntime } from '../runtime.mjs';
import { openStore } from './store.mjs';
import { refreshStore } from './bulk.mjs';
import { sourcesFor } from './sources.mjs';
import { STORE_DIR, PAUSED_HOSTS } from '../config.mjs';
import * as spokane from '../counties/spokane.mjs';

const COUNTIES = { spokane };

export function parseArgs(argv) {
  const out = { county: 'spokane', store: STORE_DIR, refresh: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--county') out.county = String(next()).toLowerCase();
    else if (a === '--store') out.store = next();
    else if (a === '--refresh') out.refresh = true;
    else if (a === '--only') out.only = String(next()).split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--allow-paused') out.allowPaused = true;
    else throw new Error(`Unknown option ${a}`);
  }
  if (!COUNTIES[out.county]) throw new Error(`County ${out.county} is not supported yet.`);
  return out;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const county = COUNTIES[options.county];
  const pausedHosts = options.allowPaused ? [] : [...PAUSED_HOSTS];
  const runtime = installRuntime({ cache: false, pausedHosts });
  const store = openStore(join(options.store, `${options.county}.sqlite`));
  const started = Date.now();
  try {
    const sources = sourcesFor(county).filter(s => !options.only || options.only.includes(s.id));
    const layers = await refreshStore(store, sources, { extentBbox: county.COUNTY_BBOX, fetchImpl: runtime.live, force: options.refresh, pausedHosts, log: line => console.error(line) });
    const sum = k => layers.reduce((a, l) => a + (l[k] || 0), 0);
    console.log(JSON.stringify({
      county: options.county, seconds: Math.round((Date.now() - started) / 1000), requests: sum('requests'), megabytes: Math.round(sum('bytes') / 1e5) / 10,
      downloaded: layers.filter(l => l.action === 'downloaded').map(l => ({ id: l.id, features: l.features, mb: Math.round(l.bytes / 1e5) / 10, requests: l.requests, s: Math.round(l.ms / 1000) })),
      fresh: layers.filter(l => l.action === 'fresh').map(l => l.id), paused: layers.filter(l => l.action === 'paused').map(l => l.id),
      failed: layers.filter(l => l.action === 'failed').map(l => `${l.id}: ${l.error}`), hosts: runtime.guard.report()
    }, null, 2));
  } finally { store.close(); runtime.restore(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch(error => { console.error(error?.stack || error); process.exitCode = 1; });
