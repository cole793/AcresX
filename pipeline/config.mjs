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

// Backup retries (plan 'backup_retry'): a parcel whose stored layers include one answered by a
// backup source (parcel_layers.backup = 1: the Esri SSURGO soil copy while USDA Soil Data Access
// was down, the Esri flood copy, the bulk outline when the parcel search failed) is scored again
// by a normal run once that layer's primary answers. The first such parcel per layer is the probe:
// if it comes back on the backup (or not at all) again, the layer's primary counts as down and no
// more parcels are planned for it this run. At most this many backup retries per run; the rest
// wait for the next run. A re-scored parcel that still lands on a backup stays labelled backup.
export const BACKUP_RETRY_MAX_PER_RUN = 5000;

// Layer retries: a layer that comes back unavailable or timed out is asked again, after
// LAYER_RETRY_BACKOFF_MS[i], at most LAYER_RETRIES more times (the report's Retry button, done
// for the user). Bulk paging requests retry on their own schedule.
export const LAYER_RETRIES = 1;
export const LAYER_RETRY_BACKOFF_MS = [3000, 10000];
export const PAGE_RETRIES = 3;
export const PAGE_RETRY_BACKOFF_MS = [2000, 6000, 15000];
// A bulk page answered with a body that is not JSON (cut off, or an HTML error page) is asked
// again on a slower schedule of its own: the server needs time, not another try 2 s later (runs
// 47628605214 and 48457678424: four tries of spokane-assessor @0 within 23 s all came back
// invalid, and a run started later worked). A challenge page or a 403 is never asked again.
export const PAGE_JSON_RETRIES = 2;
export const PAGE_JSON_RETRY_BACKOFF_MS = [15000, 60000];
// Still invalid after those retries: the bulk pull (pipeline/arcgis.mjs pageAll) asks the same
// offset again with the next smaller page size below its own, and keeps that size for the rest of
// the pull. Spokane: 2000 -> 1000 -> 500 (Kootenai's 1000 -> 500). Worst case for a full Spokane
// pull (214,848 rows, 108 pages of 2000; run 48392678761 used 109 gismo requests in all): 3 failed
// tries at 2000 + 3 at 1000 + 430 pages of 500 = 436 requests, 328 more than usual, under the
// 1,500 gismo budget.
export const PAGE_FALLBACK_SIZES = Object.freeze([1000, 500]);
// HTTP 429 / 503 from any host: wait (Retry-After when given, else this) before the next try.
export const RATE_LIMIT_BACKOFF_MS = 5000;
// Host guard (pipeline/runtime.mjs hostGuard). A hard request budget per host for one run: once
// one is used up the run stops handing out parcels ('stopped: budget'), and a parcel in flight
// that had a request refused is not written, so the next run scores it (run 48392678761: refused
// requests used to fall back silently while every layer read 'ok'). The county servers
// get less than the rest: with the local data store a full run needs a few hundred requests there
// (bulk pages) and none per parcel. gismo.spokanecounty.org gets half of map.kcgov.us's budget
// since it was un-paused on 2026-12-04 (coordinator: "carefully").
// Federal hosts (2026-12-10, after run 48392678761 measured the per-parcel rates with the local
// store: 3DEP 1.12, SDA 1.0, EPQS about 0.01, the Esri soil copy 0.07; a 5.5 h run scores about
// 21,500 parcels): 3DEP and SDA get enough for a full run. EPQS and services5.arcgis.com (the
// Esri SSURGO soil copy and the Esri flood copy) are backups: spending 3,000 there means the
// primary is failing, and the run should stop rather than score a whole run on backups.
export const HOST_BUDGET_DEFAULT = 20000;
export const HOST_BUDGETS = Object.freeze({
  'gismo.spokanecounty.org': 1500, 'map.kcgov.us': 3000,
  'elevation.nationalmap.gov': 25000, 'sdmdataaccess.sc.egov.usda.gov': 24000,
  'epqs.nationalmap.gov': 3000, 'services5.arcgis.com': 3000
});
// Hosts the job does not ask at all, because nothing it stores or scores depends on them: a
// request is answered as "not fetched" (pipeline/runtime.mjs HostRefused with skipped: true)
// without touching the network, is not a budget refusal and does not stop the run.
//   - imagery.geoplatform.gov: USFS tree canopy (/api/land-analysis landCover), not stored, not
//     scored; the land layer's status follows the soil answer only.
//   - overpass-api.de, overpass.private.coffee: OpenStreetMap power lines. In run 48392678761 they
//     failed 21,365 of 21,365 and 17,514 of 17,529 times (the power route's 1.5 s cap); a failed
//     and a skipped lookup leave the same stored power columns (test/index-host-guard.test.js).
// Production (the Worker) is not affected: only the job's runtime applies this list.
export const SKIP_HOSTS = Object.freeze(['imagery.geoplatform.gov', 'overpass-api.de', 'overpass.private.coffee']);
// Pacing: at least this many milliseconds between two requests to the host, across the whole
// process (bulk pages and parcels alike). Hosts not listed are not paced here (the bulk pull's
// PAGE_DELAY_MS and src/shared/upstream.js's 4-in-flight cap still apply).
export const HOST_MIN_INTERVAL_MS = Object.freeze({ 'gismo.spokanecounty.org': 500 });
// A stop (any 403 or challenge page, see LOCAL_GOVERNMENT_HOSTS) from one of these hosts ends the
// whole run, not only that host's layers: no further parcels are scored, nothing is marked
// removed, and the run is recorded as 'stopped' with the host in its notes.
export const STOP_RUN_HOSTS = Object.freeze(['gismo.spokanecounty.org']);
// County and city GIS servers: any HTTP 403 from one (JSON or HTML) stops it for the run. Federal
// and shared hosts (FEMA, USGS, USDA, *.arcgis.com, ...) stop only on a challenge page. Every
// county store source's own server is listed (test/index-host-guard.test.js checks).
export const LOCAL_GOVERNMENT_HOSTS = Object.freeze([
  'gismo.spokanecounty.org', 'cp.spokanecounty.org', 'arcgis.spokanevalley.org',
  'map.kcgov.us', 'gis.cdaid.org', 'gis.postfalls.gov'
]);
// Hosts whose failed store layers get no per-parcel live fallback (BULK_LAYER_RETRIES above).
export const NO_LIVE_FALLBACK_HOSTS = LOCAL_GOVERNMENT_HOSTS;
// Hosts the command lines send nothing to until this list changes (--allow-paused overrides it for
// one run). Empty since 2026-12-04: gismo.spokanecounty.org served Cloudflare challenges to the job
// and the production Worker from about 2026-12-01 and was paused; it answered again on
// 2026-12-04 and the owner approved un-pausing it with the lower budget, pacing and run stop above.
// Do not try to get past a challenge: put the host back here instead.
export const PAUSED_HOSTS = Object.freeze([]);
// Hosts the job never fetches, whatever the options (--allow-paused does not lift this). The
// Spokane SCOUT site is only ever a link in the report (src/counties/spokane-tax.js,
// src/counties/spokane-assessor.js); the property-tax handler that reads it is not run by the job.
export const NEVER_FETCH_HOSTS = Object.freeze(['cp.spokanecounty.org']);
// Local data store (pipeline/store/): one SQLite file per county in this gitignored folder, and
// at most this many layer downloads in flight per host.
export const STORE_DIR = 'data-cache';
export const BULK_CONCURRENCY_PER_HOST = 2;
// Pause between bulk pages (validation/counties/*.json use the same 300 ms).
export const PAGE_DELAY_MS = 300;
// A store layer whose download fails (after queryJson's own page retries) is downloaded again
// after BULK_LAYER_RETRY_BACKOFF_MS[i], at most BULK_LAYER_RETRIES more times, inside the host
// budget. Still failing: the layer is marked failed for the run. A failed layer on a county host
// (NO_LIVE_FALLBACK_HOSTS) is then answered as unavailable for every parcel's query to it, never
// asked live per parcel: run 48948121380 lost spokane-water-districts (its ids query answered
// "Unable to complete operation." on every try) and the live fallback, one gismo request per
// parcel, used up the whole 1,500 gismo budget in 1,153 parcels. Those parcels are written with
// that layer missing and redone by the next run (plan 'layer_retry'). A failed layer elsewhere
// (federal and shared hosts) still has its queries go live.
// Worst case per run for a failed gismo layer: (1 description + 1 ids query x (1 + PAGE_RETRIES))
// x (1 + BULK_LAYER_RETRIES) = 15 requests.
export const BULK_LAYER_RETRIES = 2;
export const BULK_LAYER_RETRY_BACKOFF_MS = [15000, 60000];
// The job's live fetch (pipeline/runtime.mjs politeFetch) reads every answer into memory before
// handing it on, so no response body is ever left unread on a socket (Node's built-in fetch,
// undici 6, kills the process with `assert(!this.paused)` when a server closes a connection
// whose body nobody reads). An answer larger than this is cancelled and fails as a network error.
export const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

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

// The D1 database the index is pushed to (pipeline/push-d1.mjs), the same one wrangler.jsonc binds
// as INDEX_DB. Created by the owner on 2026-12-02. Not a secret: the API token is.
export const INDEX_D1_DATABASE_NAME = 'acresx-index';
export const INDEX_D1_DATABASE_ID = 'fc0bf7b8-82cd-469c-b2f0-172f74d4424b';
// D1 limits the push respects (docs/explore-index.md section 5): 100 KB per SQL statement, 100
// bound parameters per statement, chunks of at most 1,000 rows, 30 s per query. The push plans
// statements under PLAN_BYTES to keep a margin below the hard limit.
export const D1_LIMITS = Object.freeze({ maxStatementBytes: 100_000, planBytes: 90_000, maxBoundParams: 100, maxRowsPerStatement: 1000, queryTimeoutMs: 30_000 });
// HTTP 429 / 5xx / network errors from the D1 API: retried after these waits (Retry-After when
// longer), then the push stops cleanly and the next run resumes from what was recorded.
export const D1_RETRY_BACKOFF_MS = Object.freeze([1000, 2000, 4000, 8000, 16000]);
