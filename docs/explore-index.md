# Parcel search index ("Explore"): design, Phase 1 step 1

Status: design and schema only (2026-11-23, branch `claude/explore-index-design`). No runtime
code, route, binding or database exists yet. The schema is `migrations-index/0001_parcel_index.sql`.

## In plain words

Today AcresX answers one question at a time: you type a parcel number and it builds a report.
"Explore" turns that around. You ask "show me 5 to 20 acres in Stevens County, mostly flat, no
flood zone, manufactured home allowed" and get a list and a map of the parcels that fit.

To do that fast, AcresX needs every rural parcel already checked ahead of time. The plan:

1. **A list of rural parcels.** Once a week or so, a job on GitHub (not the live website) reads
   the parcel maps of the five counties and keeps the parcels that matter for rural land:
   anything 1 acre or more outside city limits, vacant lots outside city limits, and 1 acre or more
   inside city limits. It skips small city lots, condos, commercial and industrial property, road
   and rail strips, and public land.
2. **The same checks the report does.** For each kept parcel the job runs the same AcresX code
   the report runs (flood, wetlands, slope, soil, wells, power, zoning, buildable acres), and the
   same scoring code, so the score in the list is the score the report would show.
3. **A separate database.** The results go into a new database, `acresx-index`, kept apart from
   the existing MLS database, so a mistake in the index can never touch the live listings data.
4. **Honest gaps.** If a government map server is down when a parcel is checked, that one fact is
   left blank and marked "not checked". The parcel stays in the list, and its score is marked
   incomplete exactly as the report does today.
5. **Nothing changes on the live site** until later steps add a hidden `/explore` page, and only
   when the owner turns it on.

What the owner will be asked to approve, step by step, is listed under "Approvals needed" below.

## Scope

- Counties: Spokane WA, Stevens WA, Kootenai ID, Yellowstone MT, Gallatin MT.
- Store: new Cloudflare D1 database `acresx-index`, binding `INDEX_DB` (not `MLS_DB`).
- Refresh: a scheduled GitHub Actions workflow (not the Worker cron, which stays the MLS sync).
- Later steps (not in this PR): hidden `/explore` page with its own HTML (not added to
  `maybeInjectUiPolish()`), routes under `/api/explore/*` in `src/index.js` behind an
  `EXPLORE_ENABLED` var, an "Ask AcresX" box that turns a question into one strict
  `search_parcels` tool call, and a compare view. The existing dashboard and report do not change.
- Screening framing stays: every Explore result is screening information to verify with the
  responsible agency. Listing/MLS data may be shown and filtered on (price) but never feeds the
  score (CLAUDE.md "Rules").

## 1. Inclusion rule

One config value: `INCLUDE_MIN_ACRES = 1` (proposed home: `scripts/index/config.mjs`; every run
records the value it used in `index_runs.min_acres`). A parcel is **included** when it passes the
exclusions and one of the inclusion reasons:

| Reason (`inclusion_reason`) | Rule |
|---|---|
| `rural_acreage` | outside incorporated city/town limits and acres >= `INCLUDE_MIN_ACRES`, vacant |
| `rural_improved` | outside city limits, acres >= `INCLUDE_MIN_ACRES`, improved (tagged `improved = 1`) |
| `rural_vacant_small` | outside city limits, vacant, `MIN_VACANT_ACRES` (0.25) <= acres < `INCLUDE_MIN_ACRES`; smaller vacant lots are excluded as `vacant_under_min` (owner decision 2026-12-01) |
| `city_acreage` | inside city limits and acres >= `INCLUDE_MIN_ACRES` (vacant or improved) |

(a) in the brief maps to `rural_acreage` + `rural_improved`; (b) to `rural_vacant_small` (and
vacant rural >= 1 ac, already in (a)); (c) to `rural_improved`; the last clause to `city_acreage`.

**Excluded** (counted per reason in `index_runs.excluded_json`, not stored per parcel). WA DOR
land use codes are from WAC 458-53-030(5) (WSR 23-01-006), checked 2026-11-23; the same table is
`WA_LAND_USE_CODES` (`src/counties/stevens-assessor.js:86`). Kootenai `property_class` and MT
`PropType` values are the distinct values read live on 2026-11-23 (`handoff/findings.md`,
"Parcel index sources").

| Reason | WA (Spokane, Stevens): DOR code | Kootenai: `property_class` | MT (Yellowstone, Gallatin): `PropType` | Status |
|---|---|---|---|---|
| `city_small` | inside city limits and acres < `INCLUDE_MIN_ACRES` (spatial overlay, section 2) | same | same | ready |
| `condo` | 14 residential condo, 50 other condo | 526 (residential), 527 (commercial) | Condominium, Townhouse | ready |
| `commercial_industrial` | 16, 21-39, 51-59, 61-66 (list to finish against the WAC), plus 43 aircraft, 44 marine, 46 parking | 4xx (413, 416, 421, 435, 438, 442, 451), 3xx industrial (314, 317, 322, 336, 339, 343), 441 mixed | Industrial Property, Apartment, Mobile/RV Parks, Golf Course, Gravel Pit | MT has **no Commercial type**: commercial land is inside "Improved Property". Known gap until another signal is found (Q4) |
| `right_of_way` | 41 rail/transit, 42 motor vehicle, 45 highway/street ROW, 47 communication, 48 utilities, 49 other TCU | 667 operating property (likely utility/rail; unconfirmed, Q1) | "CA - Centrally Assessed", "CN - Centrally Assessed Non-Valued Property" | MT has no road ROW type; a shape test (long, thin: area / perimeter^2 below a cutoff, tuned on samples) catches strips with no code |
| `public_land` | PAD-US Fee overlay (below); 67 governmental services; Spokane `exmp_code` GOVT / WATD / CEM (meanings unconfirmed, Q2) | PAD-US Fee overlay; 681, 548 "NREV" (meanings unconfirmed, Q1) | PAD-US Fee overlay; Exempt Property, Tribal Property | ready, with unconfirmed codes used only together with PAD-US or exempt status |
| `institutional` (Spokane, 2027-01-01) | 68 educational, 69 miscellaneous services, 71 cultural, 72 public assembly, 76 parks, and Spokane's own 77 "Churches"; or `prop_use_desc` words school, college, university, educational, church, religious, cemetery | not changed | not changed | Spokane only (`pipeline/counties/spokane.mjs` `EXCLUDED_USE_CODES`, `EXCLUDED_USE_WORDS`). The codes of the spot-checked school parcels were not read offline: check them (below) |
| `commercial_industrial` by words (Spokane) | `prop_use_desc` words storage, parking, warehouse, material yard, equipment yard, under any code | not changed | not changed | Spokane only |
| `tax_exempt` (Spokane) | `taxable_amt` 0 of an `assessed_amt` > 0 under a non-personal `exmp_code` (DOR, GOVT, CEM, WATD, ...; never SA/SB/SC) | not changed | not changed | Spokane only |
| `nominal_land_value` (Spokane) | `land_value` <= `NOMINAL_LAND_VALUE_MAX` ($100) and `improved` 0: roads, ponds, common areas, tracts | not changed | not changed | Spokane only; 1,446 of 19,787 Explore parcels had land <= $100 and $0 improvements on 2027-01-01 |
| `no_geometry` / `no_id` | missing outline or parcel number | same | same | mechanical |

Spokane non-buildable land (2027-01-01, data-checker spot check: 7 of the top 10 Spokane Explore
parcels were a street tract, Cheney school land and EWU campus). The four rows above are checked
in order code, words, tax-exempt, land value, before any outline is fetched, and are recorded per
run as `inclusion_rules` in `index_runs.rules_json` (version 2). They are not part of the stored
inputs' version: no kept parcel is fetched or rescored for them. Every run applies the rule to
the whole pull; the next **complete full run** (status succeeded, no limit, shard or id list, no
outline batch failed, city limits answered) marks the parcels that no longer qualify
`index_status = 'removed'`, the push sends that change, and Explore reads active rows only.
To count what the rules remove from D1 (read only):
`SELECT property_class, COUNT(*) FROM parcels WHERE county_key = 'spokane' AND index_status = 'active' AND improved = 0 GROUP BY property_class ORDER BY 2 DESC`
and `... AND assessed_land <= 100 AND COALESCE(assessed_improvements, 0) = 0`. The words and
tax-exempt rules read `prop_use_desc`, `taxable_amt` and `exmp_code`, which D1 does not hold; the
run's `excluded_json` counts them.

Choice made here: 43 (aircraft), 44 (marine craft) and 46 (parking) are commercial/transport
property, not strips, so they count as `commercial_industrial`, not `right_of_way`. Both are
excluded either way; only the reason count differs. MT "Townhouse" is counted with condos (attached units on small lots); also a choice. Kootenai 525 (common areas) is not excluded
by code: common areas under 1 ac inside a city are already out, and larger ones fall to PAD-US or
the shape test, or stay as a known oddity. Rural residential classes (512, 515, 534, 537) and
in-city residential (541, 520) are kept and decided by the acreage and city rules. MT
"Non-Valued Property", "Partial Exempt Property", "On Leased Land" and null `PropType` (about
1,300 Yellowstone and 683 Gallatin rows) are not excluded by type.

**Public land:** the PAD-US 4.1 service AcresX already uses
(`Protection_Mechanism_Category_PADUS/FeatureServer/0`, `src/services/padus-easements.js`; last
edited 2025-06-04) also holds **Fee** records, including state trust lands (WA SDNR, WA SFW,
ID SDOL, MT SDNR) as large multipart features. The job downloads the Fee features inside each
county once per run and excludes a parcel when Fee land (federal, state, tribal, local) covers
most of it, or when the parcel's code says exempt/government (table above) and any Fee polygon
touches it. Whether a newer state trust-land source exists is open (Q6).

Rules:
- **Acres** used for the rule are the same acres the report headlines (see the acres row in the
  data plan). A parcel near the cutoff keeps its decision for the run.
- **City limits** come from each county's city-limits layer (section 2), by spatial overlay. The parcel is "inside" when a
  city covers most of it, the rule `kootenai-cities.js` already uses (`:49`). A failed city-limits
  layer does not drop parcels: the parcel is kept with `in_city = NULL` and the `city_limits`
  layer flagged (degraded-layer rule), and the rule falls back to the acreage test only.
- **Vacant vs improved**: `improved = 1` when the assessor lists improvement value > 0, the same
  test the report uses for "Assessor lists improvements" (`public/coverage-trust.js:82`
  `existingStructure`). MT also has `PropType` "Vacant Land"/"Improved Property"
  (`src/states/montana/assessment.js:19`). Unknown improvement value: `improved = NULL`; such
  parcels are included only by the acreage test.
  - **Spokane fallback (2026-12-08):** land in a current-use or forest program (`prop_use_code`
    83, 88, 94, 95, or assessed below market land) has no improvement value (the assessed total
    cannot be split), which left about 12,255 indexed parcels NULL. For those the pipeline reads
    the assessor's `vacant_land_flag` on the same LandCapacityAnalysis/0 row: `Y` -> 0, `N` -> 1,
    anything else stays NULL (`pipeline/counties/spokane.mjs` `improvedOf`). The flag agrees
    with the improvement value on all 202,383 rows where both answer. `improvedSource` on the
    row names the signal; `sourceHash` adds `improved` and `improvedSource` only when the
    source is not the improvement value, so only the flag-resolved parcels are rescored once
    (details in `handoff/findings.md`, 2026-12-08).
- Owner names are never read for the rule, never stored and never displayed (policy 2026-11-18;
  `CLAUDE.md`). Public land is detected from PAD-US and tax status, not owner name. If the reader
  finds owner-name matching is needed for accuracy ("UNITED STATES", "STATE OF"), it may be used
  in memory only during the run, under the 2026-11-18 rule, and that needs an owner decision.

## 2. Per-county parcel source for the bulk pull

**Parity rule:** the bulk pull reads the same parcel layer the live parcel search uses for that
county, with the same fields and `outSR=4326`, so acres, outline and interior point match the
report. Owner and mailing fields are never requested (the adapters' field lists already exclude
them). Attributes the parcel layer lacks (land use code, exemption, assessed values) are joined
from the county's assessor layer by parcel number.

Verified 2026-11-23 (live read-only queries; `handoff/findings.md`, "Parcel index sources"):
every layer below supports pagination (`resultOffset`/`resultRecordCount`), `returnCountOnly`,
statistics and distinct values.

| County | Polygons (live source = bulk source) | Attributes joined | maxRecordCount | Rows (all / >= 1 ac, acres field) |
|---|---|---|---|---|
| Spokane WA | Assessor/Parcels MapServer/0 (`src/counties/spokane-parcels.js:25`), fields `SPOKANE_PARCEL_FIELDS` (`:27`) | ISDSDE/LandCapacityAnalysis/MapServer/0 by `PID_NUM`: `prop_use_code`, `exmp_code`, values (0.3 s per query vs 2.3 s on the SCOUT layer) | 2000 / 2000 | 214,839 / 52,303 (`acreage`) |
| Stevens WA | WA statewide Current_Parcels FeatureServer/0 ("Parcels_2026"), `FIPS_NR='065'` (the layer the report already uses, `public/index.html:92`). Native wkid 2927, `Shape__Area` in sq ft, no acres field; `LANDUSE_CD` filled (102 null of 42,943; matches the county `property_u`) | RealPropertyParcels_Public/MapServer/0 (`stevens-assessor.js:38`) by parcel number. **This county layer returns `geometry: null`**, so it can only supply attributes | 2000 / 2000 | 43,092 / 32,432 (`legal_acre`) |
| Kootenai ID | Ownership_Display MapServer/0 (`kootenai-parcels.js:18`), fields `KC_PARCEL_SEARCH_FIELDS` (`:21`). 94,992 rows vs 94,987 on Assessor_Layers 5-11; the 5 extra are left unscored if no assessor row joins | Assessor_Layers/MapServer 5-11 (`kootenai-assessor.js:23`) by PIN: `property_class`, values | 1000 / 1000 | 94,992 / 28,237 (`Acres`) |
| Yellowstone MT | DNRC Cadastral FeatureServer/0 (`src/states/montana/parcels.js:21`), `COUNTYCD=3`, fields `MONTANA_CADASTRAL_FIELDS` (`:10`) | on the same layer (`PropType`, `TotalLandValue`, `TotalBuildingValue`) | 2000 | 84,060 / 21,587 (`GISAcres`) |
| Gallatin MT | same layer, `COUNTYCD=6` (codes 3 and 6 confirmed by `Geocode` prefixes) | same | 2000 | 53,638 / 22,862 (`GISAcres`) |

Sum of parcels >= 1 ac: about 157,000. With the small rural vacant lots and minus the
exclusions, the index is expected at roughly **160,000-175,000 parcels**.

Note for Stevens parity: the statewide layer has no acres field, so `acres` is `Shape__Area` /
43,560 (the outline area, as the report computes it today) and the county `legal_acre` is kept
as context. The inclusion rule uses the same acres the report headlines.

**City limits** (spatial overlay; no parcel layer carries a reliable city flag: Kootenai
Ownership_Display `Incorp`, `CityCD` and `CITY_1` are null on every row):

| County | City-limits layer | Notes |
|---|---|---|
| Spokane | SCOUT/PermittingLookup/MapServer/0 "Jurisdictions" (`spokane-cities.js:5`) | NAME 'Spokane County' and 'Fairchild Air Force Base' (MUNITYP 'Other') = outside cities |
| Stevens | Stevens_County_Zoning_Data/MapServer/0 "Cities" (`stevens-cities.js:5,9`) | 6 cities; no polygon = unincorporated |
| Kootenai | **CAD_Map_Polygons/MapServer/3 "City Limits"** (15 dissolved features; areas match Census TIGER) | not Data_Layers/MapServer/18, which is tax code areas (`kootenai-cities.js:3,14`) |
| Yellowstone | Yellowstone/MapServer/30 (`yellowstone-utilities.js:32`) | values BILLINGS / LAUREL / BROADVIEW / COUNTY; COUNTY rows with `ISLAND='Y'` look like county islands inside a city (unconfirmed, Q9): treat COUNTY as outside |
| Gallatin | Gallatin_Incorporated_Cities_and_Towns/FeatureServer/267 (`gallatin.js:28`) | |
| Fallback (any county) | Census TIGERweb `tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Places_CouSub_ConCity_SubMCD/MapServer/4` "Incorporated Places" | used only when the county layer fails; the run records which source it used |

Pull plan per county: (1) `returnCountOnly` with the county where clause, (2) page with
`resultOffset` in pages of the layer's maxRecordCount, `orderByFields=OBJECTID`, polite delay
between pages (the validation discovery uses 300 ms, `validation/counties/*.json` `delayMs`),
(3) page the attribute layer the same way and join by parcel number, (4) download the city
polygons and the PAD-US Fee features once, then a local area test with the majority rule,
(5) apply the rule. Measured from a container (not yet from a GitHub runner): paging all five
counties takes minutes, not hours. The expensive part is the per-parcel layers in section 3.

## 3. Per-field data plan

The key requirement is that index scores match the live report. So each field names where the
live report computes it today and how the batch gets the same value. "In-process" means the batch
calls the Worker's own handler in Node, the way `test/worker.test.js:27` calls
`worker.fetch(request, env, ctx)`: same code, same request body, no deploy, no load on the
production Worker. In Node `caches` is undefined, so `shared/edge-cache.js` is a no-op (its
documented behaviour) and every answer is fresh.

| Column(s) | Live source today | Batch source | Bulk alternative (later, only after a parity test) |
|---|---|---|---|
| `acres`, `acres_source` | parcel layer acres (assessor) and outline area; "show both" display `public/acreage.js`, overview `public/parcel-preview.js` | bulk parcel pull (same layer) | n/a |
| `lat`, `lng` | interior point: `zoningPoint()` `public/index.html:124` (centroid if inside, else nearest inside grid point) | same function, shared (refactor R4) | n/a |
| `in_city`, `city_name` | city-limits layers (table above), via `/api/zoning-permits` and `/api/public-utilities` | bulk city polygons + local test | n/a |
| `zoning_code`, `zoning_name`, `zoning_jurisdiction`, `zoning_status` | `/api/zoning-permits` (`src/counties/{spokane,stevens,kootenai,yellowstone,gallatin}.js`) | in-process, same body as `findZoningPermits` (`public/index.html:125`) | county zoning polygons downloaded once per run, then the adapter's pure share logic (needs R6) |
| `home_allowed`, `manufactured_home_allowed` (+ `_status`) | `/api/zoning-rules` tables in `src/zoning/*-rules.js` via `src/services/zoning-rules.js`; the report finds the single-family use with a regex at `public/property-report-v2.js:348` | in-process `/api/zoning-rules`, then a shared use matcher (R5). Tri-state: 1 permitted outright, 0 not permitted, NULL unknown/zone not mapped; `_status` keeps permitted / limited / conditional / not_permitted / not_mapped | static tables: no network at all |
| `flood_share_pct`, `flood_high`, `flood_zones` | `/api/hazards` kind flood: `src/services/flood.js` + `flood-share.js`; Stevens county FIRM `stevens-flood.js` | in-process | FEMA NFHL state download (MSC) fed to the same share code (needs R6); vintage recorded |
| `wetlands_pct`, `wetlands_category` | `/api/hazards` kind wetlands: `src/services/wetlands.js` | in-process | NWI state download (USFWS) to the same clip code (R6) |
| `slope_mean_pct`, `slope_median_pct`, `slope_p90_pct`, `slope_max_pct` | `src/services/slope-raster.js` (Terrarium tiles, Horn slope; outputs meanPct, p90Pct, maxPct) via `/api/land-analysis` terrain `gradePct` and `/api/slope-raster` | in-process `/api/slope-raster`; median needs a `p50Pct` output added to slope-raster (R7) | tiles are already a static dataset (AWS Terrain Tiles); a local tile mirror only saves requests |
| `buildable_acres`, `buildable_status`, `homesite_slope_pct` | `/api/buildable-area` `src/services/buildable-area.js` (flood SFHA + NWI + >30% slope removed; zoning setback text from the zoning-rules answer) | in-process, same body as `public/buildable-area.js` | follows flood/wetlands/slope |
| `septic_grade`, `soil_drainage`, `soil_hydro_group` | `/api/land-analysis` soil (`src/services/soils.js`, USDA SDA, Esri SSURGO backup), then re-graded in the browser with the homesite slope: `AcresXSeptic` `public/screening-inputs.js:236-334` | in-process land-analysis, then the shared septic code (R1) | SSURGO/gSSURGO state download (only after parity, R6) |
| `well_depth_ft`, `well_depth_low_ft`, `well_depth_high_ft`, `well_confidence`, `well_count` | wells list (WA: Ecology layer via `/api/arcgis` in `findWells` `public/index.html:112`; ID/MT: `/api/well-search`), then `/api/well-depth-terrain` (`src/services/well-depth-terrain.js`, `WELL_TERRAIN_RULES_VERSION` `:62`), then `AcresXWellDepth.stats/grade` `public/screening-inputs.js:89,197` | in-process, same requests as `findWells` and `public/well-terrain.js`; shared stats/grade (R1) | live only (records change; the wells layers are small queries) |
| `public_water`, `public_sewer` | `/api/public-utilities` `src/services/public-utilities.js`; scored by `AcresXUtilities.waterScore/septicScore` `public/public-utilities.js:193-194` | in-process + shared (R1) | n/a |
| `power_provider`, `power_territory_confirmed`, `power_line_distance_ft`, `power_line_source` | `/api/utility-territory` (ranked in the browser: `rankedProviders` `public/index.html:118`), `/api/power-intelligence` `src/services/power-intelligence.js` | in-process; ranking shared (R4). Overpass (OSM) is capped server-side and has a browser fallback (`src/utilities/osm-power.js`); the batch uses the server path only, so OSM-only distances may be missing where the browser would add them (only the distance, which the score does not use) | HIFLD transmission lines as a bulk file |
| `road_distance_ft`, `road_public` | `/api/cost-context` `roadAccess` (`src/services/road-access.js`; Stevens not configured) | in-process | county road centerlines downloaded once per run |
| `assessed_land`, `assessed_improvements`, `assessed_total`, `assessment_year`, `property_class` | `/api/property-assessment` (`src/counties/*-assessor.js`, `src/states/montana/assessment.js`) | bulk join (section 2: Spokane LandCapacityAnalysis/0, Stevens RealPropertyParcels_Public/0, Kootenai Assessor_Layers 5-11, MT Cadastral `TotalLandValue`/`TotalBuildingValue`/`PropType`); the report's `/api/property-assessment` reads the same layers per parcel, so the step 2 check compares the two | n/a |
| `tax_total`, `tax_year`, `tax_basis` | `/api/property-tax` `src/services/property-tax.js` (treasurer pages; Kootenai estimate from `kootenai-levy-2026.js`) | **not in the first runs**: these are web pages, not GIS layers; tens of thousands of page loads per county would be impolite and may trip bot checks. Kootenai's estimate is computed locally and can be filled. Others NULL with `tax` flagged `not_checked`; Explore links to the report for the bill | n/a |
| `improved` | see inclusion rule | bulk pull / assessment | n/a |
| `score`, `score_band`, `score_rating`, `score_factors_measured`, `score_provisional`, `score_factors_json`, `score_why` | browser only: `AcresXScore.calculate` `public/screening-refinements.js:226` (factors `:64`, missing inputs `:141`, buildable cap `:31`); terrain `AcresXTerrain` `screening-inputs.js:343`; flood `AcresXFlood` `flood-status.js:224,233`; wetlands `AcresXWetlands` `wetlands-status.js:105` | shared score core (R1-R3) run on a `last`-shaped object the batch assembles | n/a |
| `score_version` | does not exist today | new `SCORE_RULES_VERSION` (R2) | n/a |
| `cost_low`, `cost_central`, `cost_high` (optional) | `AcresXCostModel.estimate(last)` `public/local-cost-model.js:874`, prices `public/cost-tables.js:448` | same scripts (R8); not needed for step 2 | n/a |
| `list_price`, `listing_status`, `listing_key` | MLS demo data in `MLS_DB` (`/api/reso-listings`) | copied by the job with a read-only `SELECT` from `acresx-mls` (Q7). Filter and display only; never a score input | n/a |
| source timestamps | per answer (`checkedAt`, `asOf`, cache versions) | `parcel_layers.fetched_at`, `source_version` per parcel and layer | bulk file vintage in `source_version` |

### What is feasible in a GitHub Actions run

- **Bulk paging is cheap.** Paging all five parcel layers plus their attribute layers took
  minutes, not hours (measured 2026-11-23 from a container, not yet from a GitHub runner).
- **The per-parcel layers are the expensive part.** Per parcel, the in-process path makes about
  12-20 upstream requests (parcel already in hand; wells 1-3, zoning 2-6, flood 1-2, wetlands
  1-2, land 2-3, slope tiles 1-9, buildable 0-2, utility 1, power 2-4, public utilities 2-4,
  zoning rules 0). Several run in chains (parcel, then zoning, then zoning rules, then buildable
  area), so a parcel takes roughly 8-16 s of wall time, as the live report does. With 4 parcels in
  flight and the shared 4-per-host cap (`shared/upstream.js`), that is about 900-1,800 parcels
  per hour per job (requests x latency / concurrency). An estimate to measure on a runner in
  step 2 (Q3); runner-IP behaviour is unconfirmed.
- **First build:** about 170,000 parcels / 900-1,800 per hour = roughly 95-190 job-hours. With
  shards in parallel that is one to two weeks of nightly runs if the per-host request rate stays
  at today's level (shards share each host's budget, so more shards do not mean more load per
  host). Spokane alone (step 2) is a few nights.
- **Actions limits:** 6 h per job (verified 2026-11-23). The repo is public, so standard
  GitHub-hosted runners cost nothing. A county is split into shards (`parcel_id` hash mod N), each
  job stops cleanly before 6 h and the next run continues where it stopped (refresh order in
  section 4), so a long build needs no long job.
- Politeness: the same per-host cap, retries and timeouts as production; a daily per-host request
  budget; runs at night US Pacific; stop a county's run when a host keeps failing (mark the rest
  `stale`, do not hammer). County servers have blocked Cloudflare before (2026-10-28 outage,
  `handoff/README.md`); GitHub's runner IPs may also be blocked if the job is aggressive.
- The first full build is the expensive one; afterwards incremental runs touch only changed or
  stale parcels (section 4).
- Bulk federal downloads (NFHL, NWI, SSURGO, 3DEP) are a later optimisation, layer by layer, only
  where a parity test on the 50-parcel set gives the same numbers as the live services. Bulk data
  is a different vintage than the live service at times, which would break "matches the report";
  so the default is the live in-process path.

## 4. Refresh strategy

- **Schedule:** weekly full pass of the parcel list per county (cheap: paging the parcel layer),
  plus a nightly incremental scoring pass with a parcel budget per county.
- **What gets (re)scored**, in order:
  1. new parcels (in the pull, not in the index);
  2. parcels whose source changed: `source_hash` (hash of id, acres, outline rounded to 6
     decimals, assessor values, property class) differs from the stored one;
  3. parcels with any layer `unavailable`/`timeout` (retry, oldest first);
  4. parcels scored under an older `score_version` or `rules_version` (see below);
  5. parcels older than `MAX_AGE_DAYS` (proposed 90: wells, zoning and FEMA maps change).
- **Rules versions:** `index_runs.rules_json` records every version the run used:
  `SCORE_RULES_VERSION` (new, R2), `WELL_TERRAIN_RULES_VERSION` (`well-depth-terrain.js:62`), the
  cache prefixes that already encode rule versions (e.g. `PUBLIC_UTILITIES_CACHE_PREFIX`
  `public-utilities.js:76`), the zoning table versions, the git SHA. A score-only change (weights,
  thresholds) is a **rescore**: no network, the stored inputs (`parcel_inputs.inputs_json`) are
  re-run through the new score core. An input-rule change (e.g. well terrain) re-fetches that
  layer only.
- **Stale marking:** a parcel that is older than `MAX_AGE_DAYS`, or whose score version is behind,
  gets `stale = 1` and keeps its values; Explore shows "checked <date>". A parcel that leaves the
  parcel layer, or no longer passes the rule, gets `index_status = 'removed'` (kept for one
  weekly cycle, then deleted by the job) so a bad pull cannot wipe a county: if a pull returns
  fewer than 90% of the previous count, the run stops before marking anything removed.

## 5. Where it runs and limits

- **Job:** `.github/workflows/parcel-index.yml` (step 2), `schedule` + `workflow_dispatch`, Node
  22, running `scripts/index/*.mjs`. It imports `src/index.js` (in-process handlers) and the
  shared score core. It needs no Cloudflare Worker secrets: none of the score layers use
  `SERPER_*`/`RESO_*`. It never calls `/api/listing-evidence` or `/api/reso-listings` sync, and it
  never touches `MLS_DB` except an optional read-only `SELECT` for list prices (Q7).
- **Writes to D1:** two options, both batched:
  - `wrangler d1 execute acresx-index --remote --file batch.sql` with files of a few hundred
    `INSERT ... ON CONFLICT DO UPDATE` statements (simple, uses wrangler already in
    `devDependencies`);
  - the D1 HTTP API (`POST /accounts/{account_id}/d1/database/{database_id}/query`) with
    parameterized statements, for retries per batch.
  Either needs a Cloudflare API token with **D1 Edit** on the account, stored as a GitHub secret.
  The existing `CLOUDFLARE_D1_TOKEN` request (handoff "Waiting on the owner") would serve.
- **Binding (added 2026-12-02, section 7b):** `wrangler.jsonc` has a second `d1_databases`
  entry, `{ "binding": "INDEX_DB", "database_name": "acresx-index", "database_id": "fc0bf7b8-82cd-469c-b2f0-172f74d4424b", "migrations_dir": "migrations-index" }`,
  and the var `EXPLORE_ENABLED: "false"`. Since step 3 (section 7c) only `src/services/explore.js` reads `INDEX_DB`, with `SELECT`s.
  `migrations_dir` keeps the index migrations apart from `migrations/` (the MLS database).
  Previews share the binding with production, so `/api/explore/*` must be read-only. Because it
  is, `preview.yml` turns `EXPLORE_ENABLED` on for previews (owner try-out, section 7c);
  production keeps it `false`.
- **D1 limits** (quoted from developers.cloudflare.com, verified 2026-11-23): database size
  10 GB on Workers Paid, 500 MB on Free; 100 KB per SQL statement; 100 bound parameters per
  statement; 30 s per query; 1,000 queries per Worker invocation on Paid, 50 on Free (a batch
  counts as one). Rows written: Free 100,000 per day; Paid 50 million per month included, then
  $1 per million. **Every index a write touches counts as an extra row written.** The job writes
  in chunks of about 1,000 rows, each statement under 100 KB.
- **Write budget.** Rows written per full build = parcels x (1 + indexes touched + layer rows +
  shape + inputs). With this schema:
  - `parcels`: 1 row + 12 secondary indexes + the primary-key index = 14
  - `parcel_layers`: about 18 layers x (1 row + primary-key index + `idx_layers_retry`) = 54
  - `parcel_shapes`: 1 row + primary-key index = 2
  - `parcel_inputs`: 1 row + primary-key index = 2
  - total about **72 rows written per parcel**; 170,000 parcels = about **12 million** rows.

  | Plan | Allowance | First full build |
  |---|---|---|
  | Free | 100,000 rows/day | about 120 days (and 500 MB may not hold it) |
  | Workers Paid | 50 million/month included | about a quarter of one month's allowance, no extra cost |

  **Change-hash skipping:** each parcel keeps `source_hash` (section 4) and the job keeps a hash
  of every row it last wrote (in the run's artifact). Nightly runs write only rows whose content
  changed, so a quiet night writes thousands of rows, not millions. If writes still matter,
  `parcel_layers` can be folded into a `layers_json` column on `parcels` (drops about 54 of the
  72 rows per parcel, at the cost of the per-layer retry index); decided in step 2 after a real
  Spokane run. Workers Paid is assumed (Q8).
- **Size:** one `parcels` row is about 1 KB, so 170,000 parcels is about 170 MB plus indexes;
  outlines add 0.5-3 KB each. `parcel_inputs` with the raw `last` JSON (20-60 KB each) would be
  3-10 GB, so it is optional and stores only what the score core reads (about 2-5 KB); the full
  answers stay as Actions artifacts for a few days for debugging.
- **Geometry:** `parcels.lat`/`lng` (interior point) for map pins and bbox filters, plus
  `bbox_*` columns so a large parcel that crosses the viewport edge is still found. Outlines are
  kept out of `parcels` and stored simplified (Douglas-Peucker to about 5 m, 6 decimals, GeoJSON
  text, typically 0.5-3 KB) in `parcel_shapes`, read only when the map zooms in or a compare view
  opens. That keeps the filter table narrow and list queries cheap; the outline is still needed to
  draw the parcel, so it is not omitted.

## 6. Degraded-layer rule

The report's rule applied to the index: **a failed layer never drops a parcel.**

- Each layer per parcel has a row in `parcel_layers` with `status` = `ok`, `none` (answered,
  nothing there), `unavailable`, `timeout`, `not_configured` (county has no source, e.g. Stevens
  roads), `not_checked` (deliberately skipped, e.g. tax).
- The layer's columns in `parcels` stay NULL when not `ok`/`none`, and `parcels.layers_missing`
  lists the missing keys (e.g. `flood,wetlands`) so Explore can say "flood not checked".
- The score follows `missingInputs()` exactly (`screening-refinements.js:141`): missing factors
  are left out and the weights re-normalized; fewer than 4 measured is "Provisional"; the
  completeness is stored (`score_factors_measured`, `score_provisional`). A filter such as
  "no flood zone" must not match a parcel whose flood layer is NULL; Explore shows those as
  "unknown" in a separate count, never as "no flood".
- A failed layer is retried by the next incremental run (refresh order 3).

## 7. Step plan

| Step | What | Done when |
|---|---|---|
| 1 (this PR) | design + schema | reviewed |
| 2 | refactors R1-R4 (each its own PR, no visible change); `scripts/index/` job for **Spokane only**; create `acresx-index` and apply `migrations-index/`; run on Spokane; **50-parcel check**: 50 parcels sampled across the acreage bands and inclusion reasons, each opened on the live site in a headless browser (Playwright, read-only) and its `#scoreMetric`, factor chips, buildable acres and zoning compared with the index row. Target: same score to 0.1 for every parcel whose inputs were all measured in both; any difference explained | 50/50 match or explained |
| 3 | `/explore` page (own HTML, not injected) + `/api/explore/search` (read-only, `INDEX_DB`) with the filters the schema indexes, map pins, link to the full report; `EXPLORE_ENABLED` off by default (**built 2026-12-03, branch `claude/explore-page`, see 7c**) | owner try-out |
| 4 | "Ask AcresX": Claude turns the question into one strict `search_parcels` tool call (JSON schema of the same filters, no free SQL), the Worker runs it; needs an Anthropic API key secret | owner try-out |
| 5 | compare view; Stevens, Kootenai, Yellowstone, Gallatin added one at a time, each with its own 50-parcel check | per county |

## 7a. Local data store (2026-12-01, branch `claude/index-data-store`)

Owner decision 2026-12-01: build a local data store before any full load. Without one the job
sent about 49 requests per parcel (23 to gismo.spokanecounty.org), about 1.4M county requests and
90 hours for Spokane's ~60k parcels (handoff/findings.md, 2026-11-24).

### Request inventory (one Spokane parcel)

Recorded 2026-12-01 from parcel 23123.9051 in process (`assembleParcel`, every section and
follow-up). The gismo answers were 403 (see "Blocked" below), so the Spokane layers' query shapes
come from the recording plus the adapters in `src/counties/spokane*.js`. One line per request;
"x2" is the same layer asked by two handlers.

| Handler | Host | Layer | Query shape | What the handler does with it | Plan |
|---|---|---|---|---|---|
| /api/parcel-search | gismo | Assessor/Parcels/0 | where `PID_NUM='…'`, outSR 4326 | the parcel outline and situs | bulk (whole layer, `PID_NUM` index); the job's outline batches (`PID_NUM IN (…)`) too |
| /api/zoning-permits | gismo | SCOUT/PermittingLookup/0 | parcel polygon, geometry (1e-5 offset, 6 decimals) | jurisdiction shares (majority rule) | bulk |
| /api/public-utilities | gismo | SCOUT/PermittingLookup/0 | point, attributes | city or county | bulk (same copy) |
| /api/zoning-permits | gismo | SCOUT/ZoningLookup/3 | parcel polygon, geometry | county zone shares | bulk |
| /api/zoning-permits | gismo | ZoningLookup/2, /4 | point, attributes | UGA, comprehensive plan (first feature) | bulk |
| /api/zoning-permits | gismo | ZoningLookup/0, /1 | parcel polygon, geometry | airport overlays (report only) | bulk |
| /api/zoning-permits | gismo | BPPublic/BPPublic/5 | parcel polygon, `outFields=*`, 100 max | permit history (report only) | bulk; `*` answered with the stored non-personal fields |
| /api/zoning-permits, /api/buildable-area | gismo | CriticalAreasBPPublic/0,1,2,3,5,6,7 (5-7 x2) | parcel polygon, geometry | critical-area overlays; county wetlands and buffers removed from buildable area | bulk |
| /api/public-utilities | gismo | SCOUT/DistrictLookup/6 | point, attributes | water district | bulk |
| /api/cost-context | gismo | OpenData/Transportation/0, /1 | point + 330 ft, geometry (6 decimals) | nearest road, public or private | bulk |
| /api/arcgis wells, /api/well-depth-terrain | services.arcgis.com | Ecology WR/9 (x2) | 2, 4, 8-mile envelopes, f=geojson, 2000 max | nearest wells, depth estimate | bulk (county + 15 km) |
| /api/cost-context | services.arcgis.com | Ecology ECY/11 | point, attributes | watershed (WRIA) | bulk |
| /api/public-utilities | services.arcgis.com, services1 | City of Spokane water and sewer mains, Cheney 52 and 36, Spokane County sewer (SewerViewer/13) | parcel polygon + 160 m, geometry, 200 max | public water / sewer nearby | bulk |
| /api/public-utilities | services8 | WA DOH water service areas | point, attributes | water system | bulk (county + 2 km) |
| /api/utility-territory | services3 | Avista DER hosting capacity (x2) | point + 330 ft, then + 1,320 ft | Avista lines nearby | bulk (county + 2 km) |
| /api/utility-territory | services3 | HIFLD retail territories | point, `outFields=*`, 20 max | power provider | bulk (county + 2 km) |
| /api/power-intelligence | services2 | HIFLD transmission | point + 5 miles, geometry (5e-5 offset) | line distance | bulk (county + 10 km) |
| /api/hazards flood, /api/buildable-area | hazards.fema.gov | NFHL/28 (x3) | parcel polygon: attributes, then high-risk zones with geometry | flood zones and share | bulk (county + 2 km) |
| /api/hazards wetlands, /api/buildable-area | fwspublicservices.wim.usgs.gov | NWI Wetlands/0 (x2) | parcel polygon, full geometry, 500 max | wetland types and share | bulk (county + 2 km) |
| City zoning (parcels in a city) | services.arcgis.com and others, arcgis.spokanevalley.org | Spokane, Spokane Valley, Cheney (+ PUD overlay), Airway Heights, Liberty Lake | parcel polygon, geometry | city zone shares | bulk (whole layers) |
| /api/land-analysis, /api/well-depth-terrain | elevation-tiles-prod.s3.amazonaws.com | Terrarium z14 tiles (~6) | tile GET | slope grid, homesite elevation | **tile cache** (first use, then shared; 180 days) |
| /api/land-analysis | sdmdataaccess.sc.egov.usda.gov | SDA | SQL with a point-in-map-unit function | soil drainage, septic | **live** |
| /api/land-analysis | elevation.nationalmap.gov | 3DEP getSamples | multipoint raster samples | terrain | **live** |
| /api/land-analysis | imagery.geoplatform.gov | NLCD tree canopy getSamples | multipoint raster samples | canopy | **live** |
| /api/hazards flood | utility.arcgisonline.com | GeometryServer/intersect | parcel and zone polygons | flood share area | **live** |
| /api/power-intelligence | overpass-api.de | OSM power lines | 1.5 s cap | line distance (not the score) | **live** |

Totals per parcel: **40 bulk** (22 gismo, 18 others; 37 configured layers, 29 of them Spokane
county or city), **6 tile**, **5 live**. Failure-only fallbacks (Esri flood and soils backups,
the Spokane Valley backup zoning layer, Cheney's moved-layer recovery) go live when used.

Why the five stay live:
- SDA is a SQL service. Answering it locally means a SSURGO map-unit polygon copy, its component
  tables and an emulation of `SDA_Get_Mukey_from_intersection_with_WktWgs84`. That's possible, but
  it's a separate parity job (offer).
- 3DEP and NLCD `getSamples` sample rasters with the server's own resampling. A faithful local
  answer needs a county raster copy and the same interpolation (offer).
- GeometryServer `intersect` is a geometry engine, not data. Turf's areas are not bit-identical
  to Esri's, and the flood share feeds the score.
- Overpass answered within its cap on 0 of 30 parcels (2026-11-24) and is not scored. One bbox
  query per county could replace it (offer).

### Design

- **Store**: `data-cache/<county>.sqlite` (gitignored), `node:sqlite` with its built-in R*Tree
  for bounding boxes (no new dependency). The `layers` table holds each layer's source URL,
  geometry variant, stored fields, layer description, extent, fetch time, feature count, TTL
  (zoning, permits, wells and other county layers 7 days; FEMA, NWI and other federal layers
  30 days) and status. `features` keeps each feature exactly as the service returned it.
  `tiles` holds the tile bytes.
- **Sources**: `pipeline/store/sources.mjs` (state and federal) plus `BULK_SOURCES` in
  `pipeline/counties/<county>.mjs`. Adding a county means its box, its layer list and, for a new
  state, a state entry.
- **Bulk pull** (`pipeline/store/bulk.mjs`, `pipeline/store/pull.mjs`): the layer description,
  then `returnIdsOnly` inside the extent, then pages by `objectIds` within maxRecordCount. Missing
  ids are asked again once. Every field except personal ones (`PERSONAL_FIELD`) and blobs is
  stored. At most 2 layers in flight per host, 300 ms between pages, and every request goes
  through the job's runtime (User-Agent, host budget, stop on challenge).
- **Interceptor** (`pipeline/store/interceptor.mjs`): sits in front of the live fetch and answers
  `/query` requests for stored layers. It supports `where` (a SQL subset with SQL NULL logic),
  envelope, point and polygon geometry (inSR 4326), intersects (boundaries count), `distance` +
  `units`, `outFields` (`*` = the stored non-personal fields, which the handlers' own personal
  field filter makes equivalent), `returnGeometry` + `outSR` 4326, f=json / f=geojson (points),
  `returnCountOnly`, and `resultRecordCount` / maxRecordCount. Features are ordered by object id.
  It answers `maxAllowableOffset` and `geometryPrecision` only from a copy fetched with the same
  settings: the server generalises each feature the same way whatever the query.
- **Fall-through**: anything else goes live and is counted with a reason. That covers unsupported
  parameters, functions in `where`, other spatial relations or SRs, a geometry variant the store
  lacks, a query reaching past the stored extent, a where-only query on an extent copy, a stale
  or failed copy, and **more matches than the record limit** (the server would cut the list in
  its own order).
- **Failed county layers get no live fallback** (since run 48948121380, 2026-12-12). A layer whose
  download still fails after the retries (queryJson's own, then the whole layer again after
  15 s and 60 s) is not in the store for the run. On a county or city host (`LOCAL_GOVERNMENT_HOSTS`,
  `NO_LIVE_FALLBACK_HOSTS` in `pipeline/config.mjs`) a parcel's query to it is answered with a
  non-retried ArcGIS error ("not in the local data store this run") instead of going live. The
  layer that source feeds (`layer` on the county's store sources: zoning, public_utilities, road)
  is recorded `unavailable` for that parcel, so the parcel is written with it missing and the next
  run redoes it (`layer_retry`). In run 48948121380 the gismo water-district layer
  (SCOUT/DistrictLookup/6) failed its `returnIdsOnly` query on every try, and its live fallback
  used up the 1,500 gismo budget in 1,153 parcels. Failed layers on federal and shared hosts still
  go live. Requests outside a parcel (the parcel list, outline batches, overlays) are not affected.
  The run notes list the failed layers; a layer that also failed in the previous store run is
  flagged `REPEAT FAILURE`.
- **Known limits**: the spatial test runs on the stored copy, which for the DETAIL variant is
  generalised to about 1 m. The server tests full geometry, so features within about 1 m of the
  parcel can differ. Distance is planar in a local frame per measured point, not each server's
  native projection. Where a handler reads only the first feature of a point query (the
  comprehensive plan), overlapping polygons are returned in object-id order, which may not be the
  server's order.
- `build-index.mjs` refreshes stale layers first, then runs with the interceptor. `--live`
  bypasses the store; `--refresh-store` downloads every layer again. `pipeline/store-parity.mjs`
  runs a parcel live and on the store and compares the score, the main inputs and every request
  the store could answer.

### Host guard (coordinator rule, 2026-12-01)

`pipeline/runtime.mjs` refuses requests before they are sent when:
- the host's request budget for the run is spent (gismo 1,500 since 2026-12-04, was 3,000;
  map.kcgov.us 3,000; since 2026-12-10 elevation.nationalmap.gov 25,000, sdmdataaccess 24,000,
  epqs.nationalmap.gov and services5.arcgis.com (backups) 3,000; others 20,000);
- the host already answered with a challenge (`cf-mitigated: challenge` or an HTML 403/429/503;
  from a county or city host any 403, JSON included; the first one stops the host for the rest of
  the run, and the run notes report it);
- the host is in `PAUSED_HOSTS` (empty since 2026-12-04; `--allow-paused` lifts it for one run);
- the host is in `NEVER_FETCH_HOSTS` (cp.spokanecounty.org, the SCOUT site the report only links
  to; no option lifts it).

It also paces hosts in `HOST_MIN_INTERVAL_MS` (gismo: at least 500 ms between two requests,
process-wide), and a stop from a host in `STOP_RUN_HOSTS` (gismo) ends the whole run: no further
parcels, nothing marked removed, the run recorded as `stopped` with the host and status in its notes.

A spent budget also ends the run (since 2026-12-10): once any host has used its budget, no new
parcel is handed out and the run is recorded as `stopped: budget: <host> used its N requests`. A
parcel already in flight that had a request refused for budget is not written (the run notes and
the summary's `deferred` count them); its stored row stays as it was, so the next run plans it
again. Before this, run 48392678761 kept scoring for ~3,600 parcels after the 3DEP budget ran out:
the handlers fell back (AWS terrain tiles, the Esri SSURGO soil copy, wells without a 3DEP
elevation) and every layer still read `ok`.

`SKIP_HOSTS` (since 2026-12-10): imagery.geoplatform.gov (USFS tree canopy) and the two Overpass
servers are not asked by the job at all. A request to them is answered "not fetched" without a
network call; it is not a budget refusal and stops nothing. Nothing the index stores or scores
uses them: the canopy answer is not stored, and Overpass failed on almost every request anyway
(run 48392678761: 21,365 of 21,365 and 17,514 of 17,529), and a skipped lookup stores the same
power columns, status and score as a failed one (`test/index-skip-hosts.test.js`). No layer is
marked failed for it, so nothing is planned for `layer_retry`.

Backup retries (since 2026-12-12, plan `backup_retry`): a normal run (no id list) scores again
every parcel whose stored layers include a backup answer (`parcel_layers.backup = 1`: the Esri
SSURGO soil copy used while USDA Soil Data Access was down, the Esri flood copy, the bulk outline
when the parcel search failed). The list is read once per run from the local index copy, not D1.
It comes after the other refresh reasons (`layer_retry`, `age`, ...), so those parcels are scored
anyway. The first retried parcel per layer is the probe; parcels needing the same layer wait for
it. If it comes back on the backup again (or failed), that layer's primary counts as down: no more
parcels are retried for it this run (`skip:backup_primary_down`), and the probe stays labelled
backup, never written as measured. At most `BACKUP_RETRY_MAX_PER_RUN` (5,000) parcels per run
(`skip:backup_cap` for the rest). The run notes say "N parcels planned to retry backup data
(layers: ...)", and the run summary's `backupRetry` gives the counts per layer before and after
the run (`storedBefore`, `remaining`). A retried parcel costs what any scored parcel costs with the
store: about 10 live requests (SDA, 3DEP, GeometryServer, first-use tiles) and 0 to county hosts.

Targeted re-scores: `build-index.mjs --ids-file FILE --force`, or the workflow's `ids_file` input
(a committed `pipeline/repair/<name>.txt`, one parcel id per line, at most 5,000). The first list,
`pipeline/repair/spokane-run-48392678761.txt`, holds the 3,557 parcels run 48392678761 scored after
the 3DEP budget ran out.

### Blocked (2026-12-01), unblocked 2026-12-04

gismo.spokanecounty.org answered this container and the production Worker with a Cloudflare
"Just a moment" challenge (HTTP 403) from about 2026-12-01. The coordinator paused it, so the
Spokane bulk pull, the 30-parcel parity sample and the Spokane runtime measurement were not run.
On 2026-12-04 it answered again (services root HTTP 200, production parcel data back), and the
owner approved un-pausing it carefully: it left `PAUSED_HOSTS` (the list stays), its budget went
from 3,000 to 1,500, and pacing and the run stop above were added (branch
`claude/spokane-unpause`). Measured that day: "Spokane measured (2026-12-04)" below.

What was measured instead, small samples on other hosts only:
- WA DOH water service areas (129 features, 0.7 MB) and Ecology WRIA (7 features, 1.6 MB):
  6 requests, 2 s.
- Store parity, parcel 23123.9051: score 7.4 Good both ways. Both queries the store held were
  identical to the live answers, with no fall-through. Without the county layers both runs lacked
  the same inputs.

The full pull of the other layers was not run.

Projection from the inventory, not measured. With the store a Spokane parcel sends about 5 live
requests plus its first-use tiles, and none to the county. A run's county requests are the bulk
pages: about 108 for the 214,711-row parcel layer, plus 2-3 per other county layer, so roughly
200-400 per run, against about 1.4M before. The federal raster and SQL services (SDA, 3DEP, NLCD,
GeometryServer) stay at about 4 per parcel, about 240k for 60k parcels. Overpass adds about 60k.
Wall time per parcel was not measured. It is bounded by those live calls and the page's 12.5 s
well-terrain wait, so the speed-up is unknown until gismo answers again.

### Spokane measured (2026-12-04, owner-approved small check)

One store pull plus `build-index.mjs --county spokane --limit 10` from a cloud session, with the
new guard (1,500 budget, 500 ms pacing). No 403 or challenge from any host.

- **Store pull**: 37 layers, 519 requests, 824 MB, 223 s; 0 failed.
  - gismo.spokanecounty.org 201 (85 of them waited for a pacing slot); the parcel layer alone is
    110 requests (214,850 features, 336 MB, 218 s).
  - Others: services3 109 (Avista 106), services.arcgis.com 91, NWI 62, arcgis.spokanevalley.org
    34, services1 10, FEMA 4, services2/6/8 3 each.
  - BPPublic/5 (permits, report only, not scored) came back with 0 features (returnIdsOnly); not
    yet checked whether the layer is empty or refuses the ids query.
- **10 parcels**: every county layer a parcel touches came from the store. Per parcel: **0 gismo
  requests**, 0 fall-throughs, ~40 local answers; live median 10 requests (SDA 1.1, 3DEP 1,
  NLCD 1, Overpass 1, GeometryServer 0.4, first-use terrain tiles 5.7). Median 6.1 s per parcel.
  No layer missing on any parcel (property tax and listing are `not_checked` by design).
  - Run-level gismo: 109 = 108 assessor attribute pages (LandCapacityAnalysis/0, 214,846 rows,
    2,000 per page) + 1 city-limits download (full geometry, a variant the store does not hold).
    The 64,259 candidates' outline batches are answered from the stored parcel layer.
- **Against the deployed Worker** (`parity-check --against live`, 3 of the 10): 3/3 identical
  score and every compared input (zoning, flood, wetlands, slope, buildable acres, septic, well
  depth, water, sewer, power).
- **Per full run**: about 310 gismo requests when the weekly store refresh is due (201 pull + 108
  attribute pages + 1), about 110 when the store is fresh, against a 1,500 budget; 0 per parcel.
  Per-parcel assessor values come from the bulk attribute pages, not per-parcel requests, so no
  layer had to be skipped.

### Kootenai proof (2026-12-01, owner-approved test)

`pipeline/counties/kootenai.mjs`, recorded from parcel 0L8210010030. Per parcel, live: 8 requests
to map.kcgov.us, 3 to gis.cdaid.org, 2 to gis.postfalls.gov, IDWR wells, FEMA, NWI, HIFLD,
Avista, plus the same 5 live federal services as Spokane.

- **Store pull** (`pull.mjs --county kootenai`): 19 layers, 293 requests, 340 MB, 85 s. No
  challenge or 403.
  - County and city hosts: map.kcgov.us 129, gis.cdaid.org 20, gis.postfalls.gov 9.
  - State and federal: services3 71, NWI 44, IDWR 14, FEMA 3, services2 3.
  - Largest layers: NWI 183 MB, parcels 78 MB (94,997 features), Avista 36 MB.
- **30 parcels, store vs `--live`**: 27 identical rows; 29 scores equal to 0.1.
  - 057600000230 and 48N06W249000: live FEMA timed out and the handler used the Esri backup
    (no flood share). The store answered from FEMA.
  - 51N03W196175, well depth 440 vs 420 ft: repeated calls give 440 ft both live and on the store,
    so it's live variance.
- **Store rows vs the deployed Worker** (`parity-check --against live`): 25 checked, 15 identical,
  20 scores equal. 5 parcel searches timed out on the Worker (map.kcgov.us, 8 s). Every other
  difference is a layer that failed on the deployed side: FEMA share null (4, FEMA refuses
  Cloudflare), wells unavailable (3), public utilities unavailable (2), zoning unavailable (1).
  None is a disagreement between two measured answers.
- **Fall-throughs found and fixed**: Coeur d'Alene water mains had no `Status` field (the where
  clause reads it). The local distance moved from a sphere to the WGS84 ellipsoid (IDWR 6-mile
  search: 813 of 813 wells match). One well 6 m inside a 4-mile radius is still returned locally
  but not by the server, which seems to buffer with a polygon. IDWR searches with more than
  2,000 hits go live (`exceeds_limit`, 0.2 per parcel).
- **Per parcel**:

  | | Requests | Wall time | Parcels per hour (concurrency 4) |
  |---|---|---|---|
  | With the store | median 5 (SDA 1, 3DEP 1.3, NLCD 1, Overpass 1, GeometryServer 0.2, IDWR 0.2); 0 to county hosts | median 4.3-6.3 s | 1,870-2,550 |
  | Live (concurrency 2) | median 33, 13 to county hosts | median 6.4 s | 1,000 |

- **Projection**: about 33,600 candidates reach the outline step (≥1 ac plus small vacant lots,
  before city and public-land tests).
  - About 15-18 h with the store, against about 33 h live.
  - County hosts: about 260 requests per run (store pull 158, attribute pages about 95), against
    about 440k live.
  - IDWR: about 6.7k.
  - Federal raster/SQL services: about 118k (3.5 per parcel), plus Overpass about 34k and terrain
    tiles about 1k once.

## 7b. D1 database and workflows (2026-12-02, branch `claude/index-db-setup`)

The owner created `acresx-index` (id `fc0bf7b8-82cd-469c-b2f0-172f74d4424b`) and the GitHub secret
`CLOUDFLARE_D1_TOKEN` (Account > D1 > Edit). Nothing below runs on its own: every workflow is
`workflow_dispatch` only, and each first run needs the owner's yes.

| Workflow | What it does | Token |
|---|---|---|
| `index-migrations.yml` (Apply index D1 migrations) | `wrangler d1 migrations apply acresx-index --remote` from main: applies `migrations-index/*.sql` not yet applied. Re-running is harmless. | `CLOUDFLARE_D1_TOKEN` |
| `index-build.yml` (Build parcel index) | Inputs: county (default kootenai), limit, shard (`I/N`), push_to_d1 (default false). Job **build** (timeout 350 min): restores `data-cache/` (Actions cache keyed by county and ISO week) and `index-db/<county>.sqlite` (the previous run's local index), runs `build-index.mjs --store data-cache --max-minutes 330`, saves both caches even when the run stopped or failed, uploads a small run summary. Job **push** (only with push_to_d1, only on main, after a successful build): `push-d1.mjs --dry-run` (the plan, in the summary), then the push, then saves the SQLite again (it records what was pushed). | push job only: `CLOUDFLARE_D1_TOKEN` |
| `d1-migrations.yml` (Apply D1 migrations, accounts) | Unchanged except the token: now `CLOUDFLARE_D1_TOKEN` (the deploy token failed with code 7403). | `CLOUDFLARE_D1_TOKEN` |

Each workflow fails at its first step with a clear message when the secret is empty.

**Resuming.** A build that reaches 330 minutes stops taking parcels, records the run as
`stopped` and saves the SQLite; the next run skips parcels that are current (`plan()` in
`build-index.mjs`) and carries on. GitHub evicts a cache unused for 7 days; a lost SQLite means a
full rebuild and a full re-push, which D1 answers without rewriting rows it already holds (see
below), so the cost is run time and rows read, not rows written.

**Host guard.** The workflow never lifts `PAUSED_HOSTS` (empty since 2026-12-04; gismo was paused
from 2026-12-01 to 2026-12-04, see section 7a). A Spokane build calls gismo within its 1,500-request
budget and 500 ms pacing, and stops the run on any 403 or challenge from it.

**`pipeline/push-d1.mjs`**

```
node pipeline/push-d1.mjs --db index-db/kootenai.sqlite --dry-run      # plan, no network, no token
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node pipeline/push-d1.mjs --db index-db/kootenai.sqlite [--max-minutes M] [--max-rows N] [--summary FILE]
```

- **Writer: the D1 HTTP API** (`POST /accounts/{id}/d1/database/{db}/query`), one statement per
  request. Chosen over `wrangler d1 execute --remote --file` because each request is its own
  retry unit (429, 5xx and network errors are retried with backoff and Retry-After, then the push
  stops cleanly), the answer carries D1's own `meta.rows_written` (reported per table), and a
  refused statement is split in halves down to the one bad row. Wrangler would mean a process per
  file, parsing its text output, and no per-chunk row count.
- **Batching**: multi-row `INSERT ... ON CONFLICT(pk) DO UPDATE SET ... WHERE <a column differs>`
  with values written as escaped SQL literals, so the 100-bound-parameter limit does not cap a
  chunk at one parcel (85 columns). At most 1,000 rows per statement and under 90,000 bytes
  (D1: 100 KB). A single row too big for that goes alone with parameters (short SQL, at most
  100 parameters). Small upserts of 1,000 rows run far under the 30 s query limit.
- **Change-only**: the local file keeps `d1_push_state` (database, table, primary key, row hash
  as pushed; local only, not in the D1 schema). Only rows whose hash changed are sent, and the
  state is written per statement after D1 answers, so a stopped push resumes. `parcels.pulled_at`
  and `run_id` alone do not count as a change. The `WHERE` on the update makes D1 skip rows it
  already holds unchanged.
- **Order**: `index_runs`, `parcels`, then `parcel_shapes`, `parcel_layers`, `parcel_inputs`
  (foreign keys), then `index_meta`. A child is sent only once its parcel is recorded as pushed.
  Upserts only; `parcels.first_seen_at` is never overwritten; nothing is deleted.
- **Estimate**: rows x (1 + indexes on the table), read from the schema: parcels 14, layers 3,
  shapes 2, inputs 2 (an upper bound). With 18 layer rows a parcel is 72 rows written. A full
  Kootenai push of the ~33,600 candidates that reach the outline step (an upper bound; the
  included count is lower after the city and public-land tests) is about **2.4 million rows
  written** in about 3,100 statements (synthetic 2,000-parcel dry run: 185 statements, 144,005
  rows), about 5% of the Workers Paid monthly allowance. Later pushes write only changes.

## 7c. Explore page and API (2026-12-03, branch `claude/explore-page`)

Phase 1 step 3. Code: `src/services/explore.js` (routed from `src/index.js`, not `worker.js`),
`public/explore.html`, `public/explore.js`, `public/explore.css`; tests `test/explore.test.js`.

- **Gate.** Everything answers only when `EXPLORE_ENABLED === "true"`. Off (production, the
  `wrangler.jsonc` default): `/explore`, `/explore/`, `/explore.html`, `/explore.js` and
  `/explore.css` are a plain 404, and `/api/explore/*` falls through to the legacy router's usual
  `{"error":"API route not found"}` 404. Previews upload with `--var EXPLORE_ENABLED:true`
  (`preview.yml`); safe because every explore statement is a `SELECT`.
- **Page.** `GET /explore` serves `explore.html` from the assets with `X-Robots-Tag: noindex` and
  `Cache-Control: no-store`; it is not in `maybeInjectUiPolish()` and the injection never runs
  on it. Filter panel, Leaflet map (canvas circle markers coloured by score band, up to 500 per
  page, no clustering library), outlines from `/shapes` at zoom 15+, a list sortable by score,
  acres or buildable acres, paging, "only in the map view" (bbox). Each result links to
  `/?state=..&county=..&parcel=..` (the `public/deep-link.js` form), opened in a new tab. Unknown
  counts are shown as "312 more parcels have no flood data and were left out." The screening
  notice stays at the top.
- **`GET /api/explore/search`** -> `{ county, countyName, state, total, unknownCounts, results, limit, offset }`.
  Query string: `county` (default `kootenai`; must be a county in `index_meta` `county:<key>`,
  else the distinct `parcels.county_key`), `min_acres`, `max_acres`, `min_buildable_acres`,
  `min_score`, `max_slope` + `slope_stat` (`max` default, `p90`, `mean`, `median`; `slope_median_pct`
  is NULL until R7), `flood=none` (share = 0, not NULL), `wetlands=exclude_present` (category
  `none` or `nearby`), `home_allowed` / `manufactured_home_allowed` (comma list of
  `permitted,limited,conditional`), `land_type=raw|improved` (see below), `inclusion_reason` (comma list
  of `rural_acreage,rural_vacant_small,city_acreage`),
  `public_water` / `public_sewer` (`served` or `served_or_likely`), `max_power_line_ft`,
  `bbox=minLat,minLng,maxLat,maxLng` (overlaps the outline's bbox columns, falling back to the
  pin), `sort=score|acres|buildable`, `dir=desc|asc` (NULLs last both ways), `limit` (default 200,
  clamped to 500), `offset` (max 100,000). Bad, repeated or out-of-range values are a 400 before
  any query. Only active parcels (`index_status = 'active'`).
- **SQL.** Numbered bound parameters only (`?1`..), each value bound once (D1 allows 100); sort and
  slope columns come from fixed tables. Three reads per search: the county whitelist, one
  aggregate (total plus one `SUM(CASE ...)` per layer filter for `unknownCounts`) and the page.
  The aggregate reads every row of the county that passes the base filters (about 27k rows read
  for an unfiltered Kootenai search); the page query uses the `(county_key, score)` index for the
  default order.
- **Degraded-layer rule.** A layer filter never matches an unknown value: NULL, and also
  `not_mapped` (zoning rules), `unmeasured` (wetlands) and `unavailable` (public water/sewer).
  `unknownCounts[filter]` = rows that pass every other filter and are unknown for this one.
- **`GET /api/explore/shapes?county=..&ids=a,b`**: at most 200 ids (parcel id pattern of
  `deep-link.js`), bound as one JSON array through `json_each`; GeoJSON FeatureCollection.
- **`GET /api/explore/meta`**: counties with active parcel counts, state, last run time and status
  (`index_runs` and `index_meta`).
- **`GET /api/explore/pins`** (2026-12-09, branch `claude/explore-map-ui`): every row matching the
  `/search` filters (same parser and filter SQL, `buildFilter()`), compact:
  `{ county, total, capped, cap, fields: ["id","lat","lng","score","land_type"], rows }`, coordinates
  rounded to 5 decimals, best score first, at most 40,000 rows (`MAX_PINS`). One query after the
  county check; `COUNT(*) OVER ()` gives the full total, so `capped` says when rows were cut.
- **`GET /api/explore/parcel?county=..&id=..`**: one active, vacant parcel in the `/search` result
  row shape (`{ county, countyName, state, result }`) for the map's summary card; anything else 404.
- **Page layout** (owner feedback 2026-12-08, modeled on common listing-site patterns): filters on
  the left (any change re-fetches pins and list), the map in the middle with every match drawn on
  one canvas layer, a results panel on the right (40 compact cards per page, sort, paging). Pin
  click opens a summary card (popup; bottom sheet on phones) with "More details" to the full
  report. "Search as I move the map" limits the list and count to the view; pins stay unchanged.
- **Pins and card, round 2** (owner feedback 2026-12-16): every pin is one blue (no score-colour
  legend); the hovered or selected pin is navy and larger. From zoom 13, or from zoom 11 when at
  most 400 pins are in view, pins in view show Zillow-style score pills ("8.4"), best score first,
  skipping any pill that would overlap one already drawn (at most 400); the rest stay dots. The
  summary card opens with an aerial photo (a small non-interactive Leaflet map on Esri World
  Imagery) fitted to the parcel outline from `/api/explore/shapes`, or centred on the point with a
  dot when there is no outline; it is made when the card opens and removed when it closes.
- **Polish round** (owner, 2026-12-17, branch `claude/explore-polish`): score badges on result
  cards and the summary card are the map's blue pill (white on `#1f5fd1`, navy on the active card,
  one decimal; unscored is a plain outlined "–"), with the rating ("Strong" …) as a word beside it
  instead of a colour. Score pills are hidden from `zoomstart` (dots only while Leaflet scales the
  canvas) and drawn again from `zoomend`; pans are unaffected. Phones get Any / 6+ / 7+ / 8+ score
  chips in the map bar, the same `min_score` input as the Filters panel, kept in sync both ways.
  The selected parcel's outline is drawn on the main map at any zoom (navy), from the same
  `/shapes` request and cache as the aerial photo (only that one id), and removed on deselect.
  On phones, opening the bottom sheet pans the map so the selected pin and its outline sit in the
  strip above the sheet (fitting the outline, zooming out only, when it is bigger than the strip;
  waiting for a running zoom to end first). Desktop popups keep Leaflet's own auto-pan.
- A missing `INDEX_DB` binding, missing tables or any D1 error is a 503 JSON answer.
- Result rows carry no owner or listing fields (the index stores none).

### Vacant land only (2026-12-03, branch `claude/explore-vacant-only`)

Owner: "The best rated parcel in Kootenai already has a building on it. Ideally we just have
vacant land, both raw and improved, that's ranked/listed." (Kootenai: 16,128 `improved = 1`,
11,154 `improved = 0`, 84 NULL; the top 3 by score were improved.)

- **Vacant only.** Every search adds `improved = 0` as an always-on layer filter. Parcels with a
  building (`improved = 1`) are never listed or ranked; NULL building status is left out and
  counted in `unknownCounts.improved` (always present), shown as "N parcels with unknown building
  status were left out." The `improved` filter is gone: `improved=no` is accepted as a no-op, any
  other value is a 400. `rural_improved` is no longer an `inclusion_reason` choice (400).
- **`land_type`** on every result row: `raw` | `improved` | `unknown`, computed in SQL
  (`LAND_TYPE_SQL`; no new column, no D1 write). Columns used: `power_line_distance_ft`,
  `road_distance_ft`, `road_public` (filled by `pipeline/columns.mjs` from power intelligence
  `nearestLine` and cost-context `roadAccess`).
  - *improved*: `power_line_distance_ft <= 300` AND (`road_distance_ft <= 100` OR
    `road_public = 1`). If the county has no road data at all (no active row with either road
    column), the power condition alone decides.
  - *raw*: measured and not improved (power farther than 300 ft, or power near but the nearest
    road is private/unmarked and farther than 100 ft).
  - *unknown*: `power_line_distance_ft` NULL, or power within 300 ft but this row has no road data
    while the county does.
  - Caveats: `road_distance_ft` is from the parcel's interior point (assumed homesite) to the
    nearest mapped road of any kind, and `road_public` describes that nearest road; a NULL power
    distance covers both "lookup failed" and "no line found", so both read as unknown.
- **Filter** `land_type=raw|improved` (comma list; both, the default, is no filter). A specific
  choice never matches an unknown; those are counted in `unknownCounts.land_type`.
- **Page.** Title "Vacant land in <County> County", status "N vacant parcels match in ...", a
  land-type chip on each row and popup (tooltip: "Improved land: power within 300 ft and road
  access; no buildings."), and a "Land type" select with that definition under it in place of the
  "Buildings" select. The score is unchanged.

## 8. Refactors needed for shared scoring (later PRs)

The score is computed only in the browser today, by classic scripts that hang helpers on
`window` (`AcresXScore`, `AcresXWellDepth`, `AcresXSeptic`, `AcresXTerrain`, `AcresXFlood`,
`AcresXWetlands`, `AcresXUtilities`) and read the page's global `last` and
`AcresXSections`. The browser has no build step, so the shared code stays a classic script in
`public/` (the `(function (root) { ... })(typeof window !== 'undefined' ? window : globalThis)`
pattern `screening-inputs.js` already uses), and Node loads it with `node:vm`, the way the tests
already do (`test/ui-harness.js`). No copy of the rules lives in `scripts/`.

- **R1. `public/score-core.js`:** move the pure parts of the score into one file: `WEIGHTS`,
  factor scores, `missingInputs`, `buildableCheck`, `calculateScore` from
  `screening-refinements.js:31-257`; `AcresXWellDepth` stats/grade, `AcresXSeptic`,
  `AcresXTerrain` from `screening-inputs.js`; `AcresXFlood.score/shareScore` and
  `AcresXWetlands.score` from `flood-status.js`/`wetlands-status.js`; the public water/sewer
  overrides from `public-utilities.js:193-194`. Every function takes `last` (and a section-status
  function) as an argument instead of reading globals. The existing files keep their `window`
  names as thin wrappers, so the dashboard and report do not change. Added to
  `maybeInjectUiPolish()` before `flood-status`.
- **R2. `SCORE_RULES_VERSION`** in `score-core.js`; bump on any weight, threshold or factor
  change (same discipline as `WELL_TERRAIN_RULES_VERSION`). A test fails when the score of the
  fixtures changes without a bump.
- **R3. Retire the duplicate score in `public/score-cost.js:2,53-99`** (an older copy of the
  weights and factors, superseded by `screening-refinements.js`, still rendering the same card
  first). Two copies is exactly the drift this project cannot afford.
- **R4. `public/report-inputs.js` (or part of R1):** the pieces of `public/index.html` the batch
  needs to build the same requests and the same `last`: `zoningPoint` (`:124`), `findWells` query
  plan (`:112`), `retailProviders`/`rankedProviders` (`:117-118`), and the request bodies of
  `progressive-loading.js` sections (`:34-58`) and follow-ups (`well-terrain.js`,
  `buildable-area.js`, `ui-polish.js` power, `public-utilities.js`). Then `scripts/index/assemble.mjs`
  calls the in-process handlers with exactly those bodies.
- **R5. Shared zoning use matcher** (`src/zoning/use-flags.js`, also loadable in the browser):
  the single-family regex from `property-report-v2.js:348` plus a manufactured-home matcher, each
  returning permitted / limited / conditional / not_permitted / unknown from the
  `src/zoning/*-rules.js` use lists. The report and the index both use it.
- **R6 (only if bulk data is adopted for a layer).** Split flood-share, wetlands clip, soils
  lookup and zoning shares into `fetch features` + `pure compute(features, parcel)` so bulk
  features can be fed to the same compute.
- **R7. `slope-raster.js`:** add `p50Pct` (median) beside `meanPct`/`p90Pct`/`maxPct`. Display
  only; `gradePct` (mean) stays the score input.
- **R8 (optional).** The same `node:vm` loading for `cost-tables.js` + `local-cost-model.js` if
  Explore shows a cost range.
- **Parity details to pin down:** the browser loads Turf from `@turf/turf@7` (unpinned minor,
  `public/index.html:90`); the batch must use the same Turf version (pin both). Browser fallbacks
  (`public/browser-fallback.js`) fetch some county layers from the user's browser when Cloudflare
  is blocked; the batch calls those hosts directly from the runner, which is the same data by a
  different route.

## 9. Approvals needed (owner)

- Step 2: create the D1 database `acresx-index`: done by the owner (2026-12-02). Applying
  `migrations-index/0001_parcel_index.sql` to it: the first `index-migrations.yml` run (section 7b).
- Step 2: a Cloudflare API token with D1 Edit as a GitHub secret: `CLOUDFLARE_D1_TOKEN` exists.
- Step 2: the first Kootenai `index-build.yml` run with push_to_d1. Then, separately, a schedule
  for it (free on a public repo; nightly traffic to county, state and federal servers).
- Step 2: whether the job may read list prices from `acresx-mls` (read-only `SELECT`).
- The `INDEX_DB` binding and `EXPLORE_ENABLED: "false"` in `wrangler.jsonc` ride in the database
  setup PR (section 7b); merging it is a deploy.
- Step 4: an Anthropic API key as a Cloudflare secret (e.g. `ANTHROPIC_API_KEY`), and its spend.
- Any merge to `main` (each deploys).

## 10. Open questions for a reader

Each needs a quoted source; none of these is guessed above. Resolved on 2026-11-23 and moved
into the sections above (sources in `handoff/findings.md`, "Parcel index sources"): layer paging
and maxRecordCount, row counts, the Stevens and Spokane attribute layers, Kootenai and MT class
values, WA DOR codes, PAD-US Fee coverage, city-limits layers, D1 limits, the Actions job limit.

1. Kootenai codes whose meaning is unconfirmed: 548 "NREV" and 681 (exempt/public?), 667
   operating property (utility/rail?), 525 common areas.
2. Spokane `exmp_code` values GOVT, WATD, CEM: exact meanings (government, water district,
   cemetery?) from the assessor.
3. Measured time and request count per parcel for the in-process path on a **GitHub runner**
   (10 Spokane parcels), and whether any county host refuses or rate-limits GitHub runner IPs
   (timings so far are from a container).
4. Montana commercial land: `PropType` has no Commercial type (commercial is inside "Improved
   Property"). Is there another field or layer (e.g. the DOR property record class) that marks
   it, or is this accepted as a known gap?
5. MT parcels with null `PropType` (about 1,300 Yellowstone, 683 Gallatin): what are they?
6. Is there a state trust-land source newer than PAD-US 4.1 (last edited 2025-06-04) for WA DNR,
   IDL and MT DNRC lands?
7. MLS data: may the index job read `acresx-mls` (MLS Grid demo terms), and may a list price from
   the demo feed be shown in a search list?
8. Which Cloudflare plan the account is on (Free vs Workers Paid): decides whether the first build
   fits D1's write limits (section 5).
9. Yellowstone city-limits layer 30: do COUNTY rows with `ISLAND='Y'` mean county islands inside a
   city (outside city limits)?
10. Does a long, thin shape test still catch road/rail strips that carry no ROW code (MT has no
    road ROW type), and at what cutoff? Tune on samples in step 2.
