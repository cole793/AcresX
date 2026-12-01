// Parcel search index ("Explore") batch job: the settings in one place (docs/explore-index.md).
// The design proposed scripts/index/config.mjs; the job lives in pipeline/ (Phase 1 step 2).
// Every run records the values it used (index_runs.min_acres, index_runs.rules_json).

// Inclusion rule cutoff (docs/explore-index.md section 1). One value for every county.
export const INCLUDE_MIN_ACRES = 1;
// Vacant rural lots under this many acres are excluded (owner decision, 2026-12-01). Applies to
// the rural_vacant_small reason only; every other reason already needs INCLUDE_MIN_ACRES.
export const MIN_VACANT_ACRES = 0.25;

// Parcels scored at once. Each parcel already runs its layers in parallel (as the browser does),
// and src/shared/upstream.js caps every host at 4 requests in flight for the whole process.
export const DEFAULT_CONCURRENCY = 4;

// A parcel older than this is rescored (refresh order 5).
export const MAX_AGE_DAYS = 90;

// Polite identification for every request the job sends. No person, email or account in it.
// Handlers that set their own User-Agent (FEMA, NWI, utility territory) keep theirs, as in
// production.
export const USER_AGENT = 'AcresX-parcel-index/0.1 (rural land screening batch job)';

// Layer retries: a layer that comes back unavailable or timed out is asked again, after
// LAYER_RETRY_BACKOFF_MS[i], at most LAYER_RETRIES more times (the report's Retry button, done
// for the user). Bulk paging requests retry on their own schedule.
export const LAYER_RETRIES = 1;
export const LAYER_RETRY_BACKOFF_MS = [3000, 10000];
export const PAGE_RETRIES = 3;
export const PAGE_RETRY_BACKOFF_MS = [2000, 6000, 15000];
// HTTP 429 / 503 from any host: wait (Retry-After when given, else this) before the next try.
export const RATE_LIMIT_BACKOFF_MS = 5000;
// Host guard (pipeline/runtime.mjs hostGuard). A hard request budget per host for one run: once
// used up, further requests to that host are not sent and the layer degrades. The county server
// gets less than the rest: with the local data store a full Spokane run needs a few hundred
// requests there (bulk pages), and without it about 23 per parcel.
export const HOST_BUDGET_DEFAULT = 20000;
export const HOST_BUDGETS = Object.freeze({ 'gismo.spokanecounty.org': 3000, 'map.kcgov.us': 3000 });
// County and city GIS servers: any HTTP 403 from one (JSON or HTML) stops it for the run. Federal
// and shared hosts (FEMA, USGS, USDA, *.arcgis.com, ...) stop only on a challenge page. Every
// county store source's own server is listed (test/index-host-guard.test.js checks).
export const LOCAL_GOVERNMENT_HOSTS = Object.freeze([
  'gismo.spokanecounty.org', 'cp.spokanecounty.org', 'arcgis.spokanevalley.org',
  'map.kcgov.us', 'gis.cdaid.org', 'gis.postfalls.gov'
]);
// Hosts the command lines send nothing to until this list changes (--allow-paused overrides it for
// one run). gismo.spokanecounty.org: Cloudflare challenge to the job and to the production Worker
// since 2026-12-01; paused by the coordinator, do not try to get past the challenge.
export const PAUSED_HOSTS = Object.freeze(['gismo.spokanecounty.org']);
// Local data store (pipeline/store/): one SQLite file per county in this gitignored folder, and
// at most this many layer downloads in flight per host.
export const STORE_DIR = 'data-cache';
export const BULK_CONCURRENCY_PER_HOST = 2;
// Pause between bulk pages (validation/counties/*.json use the same 300 ms).
export const PAGE_DELAY_MS = 300;

// Bounded in-memory Cache API for the run (pipeline/runtime.mjs), standing in for caches.default
// so /api/buildable-area reuses the flood, wetlands and slope answers as it does in production.
export const MEMORY_CACHE_ENTRIES = 4000;

// The outline stored in parcel_shapes: Douglas-Peucker tolerance and decimals (section 5).
export const SHAPE_TOLERANCE_M = 5;
export const SHAPE_DECIMALS = 6;

// Public land: share of the parcel PAD-US Fee land must cover to exclude it on its own.
export const PUBLIC_LAND_MIN_SHARE = 0.5;
// PAD-US Fee owner types that count as public land ("federal, state, tribal, local").
export const PUBLIC_OWNER_TYPES = Object.freeze(['FED', 'STAT', 'TRIB', 'LOC']);
