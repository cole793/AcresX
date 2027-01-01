# Findings

Verified facts, decisions and gotchas, each with its source. Newest first.

## 2027-01-01: Kootenai `improved` also from property_class and the homeowner exemption

Builder, branch `claude/kootenai-improved-class`, after a data-checker spot check of the Explore
index: 339 Explore-listed Kootenai parcels are in an improved class or homeowner-exempt with
`AssessValue_Imp` 0 (46 in the top 1,000); of 8 checked on imagery about 5 had a house,
construction or large buildings (0296032058AA class 537 with a $90,000 exemption; 0L7990010040
class 537 with foundations; 51N05W191200 class 534 with an exemption). 14 read-only statistics
queries to map.kcgov.us Assessor_Layers 5-11 (no owner fields), 2026-12-31 / 2027-01-01.

- **Class codes** (`property_class` / `Property_ClassDescr`, rows on layers 5-11): 512 Rural
  residential tract 6,586; 515 Rural residential sub 4,115; 520 Res lot/tract in city 2,996;
  525 Common areas 1,252; 526 Residential condo 2,928; 527 Commercial condo 1,397; **534 Imp res
  rural tract 7,953; 537 Imp res rural sub 14,403; 541 Imp res lot/tract in city 43,645; 546 MH
  personal property 1**; 548 NREV 2,222; 667 Operating property 108; 681 Exempt property 2,721;
  industrial 314/317/322 land, 336/339/343 "Ind Imp"; commercial 413/416/421 land, 435/438/442
  "Com Imp", 441 Mixed Use Comm/Ind, 451 Comm-Ind imps leased land. The last two digits follow the
  Idaho State Tax Commission property categories (12/15/20 land, 34/37/41 the improvements on
  them, 46 manufactured housing); that reading comes from the descriptions, not from a State Tax
  Commission document checked here.
- **Homeowner exemption** (Idaho Code 63-602G) is for an owner-occupied dwelling, so
  `HO_Exemption` > 0 means a home is there even when the improvement is valued at $0.
- **Affected rows, county-wide** (`AssessValue_Imp` 0 or null AND (class 534/537/541/546 OR
  `HO_Exemption` > 0)): 1,509: 541 1,041; 537 227; 534 138; 520 59; 515 23; 512 20; 548 1. Most
  541 rows are small in-city lots the index never held.
- **Rule** (`pipeline/counties/kootenai.mjs` `improvedOf`): value > 0 -> 1; else improved class
  -> 1; else exemption > 0 -> 1; else value 0 -> 0; else NULL. `improvedSource` names the signal.
- **Re-run.** `sourceHash` (unchanged, `pipeline/score-parcel.mjs`) hashes improved and its
  source for non-value sources, so only the class/exemption parcels get a new hash: included
  ones are planned `score:source_changed` and written with `improved = 1` (1 ac and up:
  `rural_improved` / `city_acreage`); small ones are no longer candidates (`small_improved`) and
  a complete full run marks them removed. No rules version changes, so nothing else is redone.
- **Not changed:** the live report's "Assessor lists improvements" notice
  (`public/coverage-trust.js` `existingStructure`) still reads only the improvement value.

## 2026-12-09: WA well records: only water-supply wells count (Spokane 53331.9018 "10 ft")

Builder, branch `claude/wa-well-records-filter`. Live queries to Washington Ecology
(`services.arcgis.com/6lCKYNJLvwTXqrmp/.../WR/FeatureServer/9`, layer "WellReports") on
2026-12-09; the parcel geometry came from `/api/parcel-search` on the PR 131 preview.

- **Source.** One layer holds every well report Ecology receives: water wells, environmental and
  soil borings, resource-protection (monitoring) wells, dewatering, heat-pump bores and
  decommissioning reports. `WellProjectType` says what the hole is for; `WellSubType` refines it.
  `CompletedDepth` is text.
- **Values** (statewide `groupByFieldsForStatistics` on both fields, record counts):
  - `Water`: Water (Cased) 165,376; (null) 143; Water (Dug) 1; Monitoring 1. Water-supply well
    (except the one Monitoring record). The layer has no domestic / irrigation / public-supply
    split.
  - (null type, null subtype): 178,322. Mostly older logs; near 53331.9018 they are 40-480 ft water
    wells. Kept as "type not recorded".
  - `Resource Protection`: Resource Protection (Other) 109,210; Monitoring 5,733; Injection 3,150;
    Piezometer 832; Vapor Extraction 524; Vibrating Wire Piezometer 402; Remediation 116;
    Instrumentation 56; Geotechnical 1; (null) 1.
  - `Environmental Boring`: Water Sampling 41,622. `Soil Boring`: Geotechnical 161,673; Soil
    Sampling 60,317; Vapor Sampling 2,597. `Dewatering`: Dewatering 81,588. `Ground Source`:
    Ground Source Heat Pump 11,751; Grounding 932. All not water wells.
  - `Decommissioning` (with any subtype, 374,795 in total): dropped.
- **Root cause.** Every WA well query used `where=WellProjectType <> 'Decommission'`. No record
  has that value (it is `Decommissioning`), so nothing was filtered except, through SQL NULL
  semantics, every untyped record. Sampling, geotechnical and monitoring holes (often 5-15 ft)
  went into the closest-five list and the terrain estimate.
- **53331.9018** (homesite 47.44469, -117.11499; ground 2,393 ft). The closest records: water wells
  300 ft (0.25 mi) and 360 ft (0.33 mi), then nine 2003 `Environmental Boring / Water Sampling`
  holes 6-12.5 ft (0.45 mi), then water 160 ft and twelve `Soil Boring / Geotechnical` holes
  6-12 ft (0.69 mi). The browser's closest five showed 300, 360 and three 2003 sampling holes.
  The terrain estimate (`/api/well-depth-terrain`, PR 131 preview) said **10 ft, moderate
  confidence**, from 8 geotechnical borings at similar elevation. The other water wells within 2 mi
  are 160-460 ft.
- **Fix.** `src/states/washington/wells.js` owns the mapping (`washingtonWellKind`,
  `WA_WELL_WHERE = "WellProjectType = 'Water' OR WellProjectType IS NULL"`), and each feature
  gets `_waterSupplyWell` (true, or null when untyped). Untyped records never beat typed water
  wells. The list uses them only to fill the five when fewer typed ones are in the envelope. The
  terrain search leaves them out once it holds 5 typed water wells (`typedWellsEnough`). The
  browser copy is `waWellKind` in `public/index.html`; the pipeline uses the Worker's.
  The Spokane on-parcel match (`/api/existing-well`) uses the same query and filter, so a boring
  or decommissioning record on the parcel is no longer "Possible existing well". After the fix, a
  local run against live Ecology and terrain tiles gives **320 ft (290-340), moderate**, from 8
  water wells at similar elevation.
- **Versions, scoped to WA.** `WELL_TERRAIN_RULES_VERSION` is 6, but the cache key and the
  pipeline read the per-state `WELL_TERRAIN_STATE_RULES` (WA 6, ID 5, MT 5). ID and MT records
  carry no type flag, so their estimates do not change and keep their cached answers. WA parcels'
  pipeline rules also gain `wa_well_records_version` (`WA_WELL_RECORDS_VERSION` 1 in the WA
  adapter). `PIPELINE_INPUTS_VERSION` stays 1. So the next Spokane build fetches every stored
  parcel again (plan `score`, why `rules_version`), and the Kootenai inputs key is unchanged:
  6f56406d9e2d418f on origin/main and on this branch.
- **Rough reach** (offline, the 2026-12-04 Spokane local store, 52,310 parcels >= 1 ac, flat-ground
  proxy, so no elevation): the old closest-five list held a non-water record for 19,070 parcels.
  The nearest-8 median moved by at least 50 ft and 25% for 13,959 parcels, and 13,774 of those got
  deeper (median 26 ft before, 210 ft after).
- **Idaho / Montana.** IDWR `WellUse` mixes uses too: null 112,749; Domestic-Single Residence
  76,090; Monitoring 6,794; Domestic 5,601; Irrigation 3,042; plus Injection, Test, Dewatering,
  Cathodic Protection, heat pumps and Exploration. The current NONRESIDENTIAL regex
  (`ProjectName` = `WellUse`) already drops monitoring, injection, dewatering, irrigation and
  municipal wells. Test (436), Cathodic Protection (221), heat-pump and loop bores (~240),
  Exploration (125), Experimental and Air-Sparge still get through. GWIC boreholes
  (layer 4) have no use field. `site_type`: WELL 273,448; BOREHOLE 12,187; PETWELL 545;
  STANDPIPE 529; PIEZOMETER 439; COAL BED METHANE WELL 153; TEST PIT 81; others few. `status`
  includes ABANDONED 8,036, DRY WELL 714, PLUGGED 234, DESTROYED 93. The existing `abandoned_flag`
  and INACTIVE checks miss DESTROYED. Neither state was changed here.

## 2026-12-08: Spokane `improved` NULL is current-use land; `vacant_land_flag` resolves it

Builder, branch `claude/spokane-improved-status`. One attribute pull of
ISDSDE/LandCapacityAnalysis/MapServer/0 (1 metadata + 108 pages to gismo.spokanecounty.org,
through the pipeline host guard; 214,844 rows, 214,840 PIDs), then offline analysis against the
2026-12-04 local store.

- **Root cause.** `attributeRow` set `improved` only from the improvement value, which
  `mapSpokaneAssessorRecord` computes as `assessed_amt - land_value` and leaves null when the land
  is in a current-use or forest program (the assessed total is current-use land + structures and
  cannot be split). Of the 12,261 candidate parcels >= 1 ac with NULL: 12,234 `currentUse`
  classified (`prop_use_code` 83: 8,513, 88: 3,651, 94: 70, 91: 26 reduced, 17: 1), 14 reduced
  land value, 13 other. Not an id-format or join problem: every row was matched.
- **Layer fields** (from the layer's `?f=json`): `vacant_land_flag`, `bldg_only_flag`,
  `res_com_flag` (String) exist besides the fields already read. No year-built, building count
  or improvement value field.
  - `vacant_land_flag` (all rows): N 179,862, Y 34,975, null 7 (placeholder PIDs: UNKNOWN x3,
    35091.UNKN, 35133.ERROR, 58221.PVRD, 24073.5001).
  - Against the improvement-value rule where it answers (202,383 rows): N with improved 175,700,
    Y with vacant 26,683, **0 disagreements**. Parcels >= 1 ac: 27,012 / 10,007, 0 disagreements.
  - On the NULL parcels >= 1 ac: Y 8,106, N 4,155: every one resolved.
  - `bldg_only_flag` is N on every row >= 1 ac (Y on 3 rows county-wide); `res_com_flag` R/C is a
    class, not a building signal (R rows are both vacant and improved). Neither is used.
- **Rule** (`pipeline/counties/spokane.mjs` `improvedOf`): improvement value when it answers;
  else `vacant_land_flag` Y -> 0, N -> 1; else NULL. Never vacant without a field saying so.
  The flag is requested by the index pull only (`ATTRIBUTE_FIELDS`), not by
  `/api/property-assessment`.
- **Expected change** (offline rule over every candidate, store outlines and city limits; PAD-US
  was not in the store, so public-land exclusions are not applied and counts run ~1% high):
  rural_acreage NULL -> vacant 8,068, rural_acreage NULL -> rural_improved 4,149, city_acreage
  NULL -> 0: 39, -> 1: 7; 127 small current-use lots newly included as `rural_vacant_small`;
  3 NULL left (placeholder rows). The D1 index has 12,255 NULL; expect about 8,100 to become
  vacant (listed by Explore) and 4,150 improved.
- **Re-run.** `sourceHash` adds `improved` + `improvedSource` only for flag-resolved rows, so the
  next incremental run plans `score:source_changed` for those ~12,260 parcels and `score:new`
  for the ~127 new ones; every other parcel keeps its hash and is skipped. At the last run's
  ~3,000 parcels/hour that is about 4 h of scoring; the push writes only the changed rows.

## 2026-11-25: Free statewide data and expansion ranking (research agent, live queries)

The detailed tables were lost in a container reset; this is the agent's verified summary.

- **WA, all 39 counties doable.**
  - Parcels: statewide Current_Parcels has 3,321,859 parcels; LANDUSE_CD is 88-100% filled per county. There is no acres field (derive it from Shape__Area, sq ft, wkid 2927). Grant County has almost no building values (1,724 of 59,368).
  - Wells: Ecology, 1.2M records with depth, all counties.
  - Zoning: Commerce's **Washington State Zoning Atlas** is one statewide zoning layer (470,130 zone polygons, 38 of 39 counties; Ferry missing). Its jurisdiction list links each county's own zoning service.
  - City limits: statewide (WSDOT).
- **MT, all 56 counties doable.**
  - Parcels: DNRC Cadastral (PropType 96% filled, GISAcres, building value).
  - Wells: GWIC, 297,448 records, depth about 97% filled.
  - City limits: statewide.
  - Zoning is the gap. Verified county layers: Flathead, Lewis and Clark, Ravalli, Silver Bow, Gallatin. Likely but unverified: Jefferson, Powell, Missoula. Most eastern and central counties show no layer and are probably unzoned outside towns (unconfirmed).
- **ID, partial.**
  - Parcels: the public statewide layer covers only 13 of 44 counties, with acres; land use is filled only in Gooding, Nez Perce and Teton.
  - The IDWR parcel layer covers all 44, Kootenai included (94,488), but only has id, county and owner, and "cannot be shared outside IDWR", so it is not usable.
  - Bonner has a good public county server (acres, class, values, zoning). No public service found for Benewah, Shoshone, Boundary or Latah.
  - Wells: IDWR statewide, 209,731 records, depth about 70% filled.
  - State law requires county zoning codes, but GIS zoning layers were verified in only about 9 counties.
- **Ranked easiest counties** (ease out of 13; parcels >= 1 ac in parentheses):
  1. Bonner ID 12 (27,234)
  2. Pend Oreille WA 12 (11,170)
  3. Whitman WA 12 (17,466)
  4. Lincoln WA 11 (13,866)
  5. Okanogan WA 11 (41,905)
  6. Ferry WA 9 (7,578)
  7. Park MT 11 (10,248)
  8. Madison MT 11 (15,296)
  9. Jefferson MT 11 (10,759)
  10. Carbon MT 11 (10,597)
  11. Stillwater MT 10 (7,728)
  12. Big Horn MT 11 (12,476)
  13. Flathead MT 11 (40,421)
  14. Lewis and Clark MT 11 (19,927)
  15. Grant WA 11 (25,051)
- **Neighbours.**
  - WY: doable. Parcels in all 23 counties with acres and values but no land use; wells from a 2022 copy of state permits (220,023, with depth). Start with Park and Sheridan (Sheridan has a zoning layer).
  - ND: all 53 counties have parcels plus a tax-roll table (land use, acres, values); no public well service.
  - UT: standard parcels for all 29 counties; no well service.
  - OR: county by county. The state tax-lot layer covers 12 of 36 counties, not those next to WA/ID; excellent well API.
  - NV, SD: no statewide parcels.
- **50-state tiers.**
  - A: WA, MT, TX, WI, OH, NY (parcel points only), VT.
  - B: ND, UT, NC, FL, NJ, MD, CT, MN, AR, WY, IN, TN (parcels strong, wells weak or unconfirmed); CO, ID, OR, ME (wells strong, parcels partial); DE, HI, WV (parcels with few fields).
  - C: the rest. AZ, KS, MI, MO, NE, NM and NV have good well APIs but no statewide parcels.
- **Unknowns.**
  - No legal review of commercial-use terms (no layer bans it outright).
  - "Unzoned" is unconfirmed for most ID and MT counties.
  - The Texas parcel service won't return counts.
  - The MA, ME, MS and TN well services failed when checked.

## 2026-11-24: Spokane index pipeline, live sample (branch claude/index-pipeline-spokane, 12c3b05)

- 30 parcels from a cloud container, concurrency 4: median 8.0 s per parcel (p90 13.0 s), median
  49 requests (about 23 to gismo.spokanecounty.org, 7 services.arcgis.com, 5.8 terrain tiles),
  about 664 parcels per hour.
- Spokane assessor bulk pull: 214,835 rows in 63 s. 64,215 candidates after code/size exclusions;
  about 94% of them are included, so roughly 60,000 parcels. A full build at this rate is ~90 h
  and ~1.4M requests to the county server.
- Parity: 8/8 against the deployed Worker; well depth can wobble because `/api/well-depth-terrain`
  times out on Ecology (4.5 s + 2 s) and the page falls back to the nearest-wells median.
- `findWells` (public/index.html) fails on MultiPolygon parcels: `turf.polygonToLine` returns a
  FeatureCollection. 3/30 sample parcels, all large.
- Overpass answered within its 1.5 s cap on 0/30 parcels (line distance only, not the score).
- Actions secrets can't be listed from a cloud session (the proxy blocks that GitHub API path).

## 2026-11-23: Parcel index sources

Reader research for the parcel search index (`docs/explore-index.md`), live read-only queries
2026-11-23, except where marked unconfirmed.

- **Paging:** every bulk layer supports pagination, `returnCountOnly`, statistics and distinct
  values. maxRecordCount 2000: Spokane Assessor/Parcels/0, Spokane ISDSDE/LandCapacityAnalysis/0,
  Stevens RealPropertyParcels_Public/0, WA Current_Parcels/0 ("Parcels_2026"), MT DNRC
  Cadastral/0. 1000: Kootenai Ownership_Display/0 and Assessor_Layers 5-11.
- **Stevens county layer returns `geometry: null`.** Stevens outlines must come from WA statewide
  Current_Parcels (`FIPS_NR='065'`, wkid 2927, `Shape__Area` in sq ft, no acres field).
  `LANDUSE_CD` is filled (102 null of 42,943) and matches the county `property_u`. County
  attributes are joined by parcel number.
- **Row counts (all / >= 1 ac):** Spokane 214,839 / 52,303 (`acreage`); Stevens 43,092 / 32,432
  (`legal_acre`); Kootenai 94,992 / 28,237 (`Acres`; Assessor_Layers 5-11 total 94,987);
  Yellowstone `COUNTYCD=3` 84,060 / 21,587 (`GISAcres`); Gallatin `COUNTYCD=6` 53,638 / 22,862.
  County codes 3 and 6 are confirmed by `Geocode` prefixes. About 157k parcels are >= 1 ac; the
  index is expected at about 160-175k with small rural vacant lots.
- **No city flag on parcels:** Kootenai Ownership_Display `Incorp`, `CityCD`, `CITY_1` are null on
  all rows, so "outside city limits" is a spatial overlay.
- **WA DOR land use codes** (WAC 458-53-030(5), WSR 23-01-006): 41 rail/transit, 42 motor vehicle,
  43 aircraft, 44 marine, 45 highway/street ROW, 46 parking, 47 communication, 48 utilities,
  49 other TCU; 14 residential condo, 50 other condo; 67 governmental services; 91/99
  undeveloped.
- **Spokane** has `prop_use_code` and `exmp_code` on LandCapacityAnalysis/0, which answers in
  about 0.3 s per query vs 2.3 s. `exmp_code` GOVT / WATD / CEM are public-ownership hints
  (meanings unconfirmed).
- **Kootenai `property_class`:** condo 526 (residential), 527 (commercial); commercial 4xx (413,
  416, 421, 435, 438, 442, 451); industrial 3xx (314, 317, 322, 336, 339, 343), 441 mixed; exempt
  or public 681 and 548 "NREV" (meaning unconfirmed); 667 operating property (likely utility or
  rail, unconfirmed); 525 common areas. Rural residential 512/515/534/537; in-city residential
  541/520.
- **MT `PropType` values:** Improved Property, Vacant Land, Condominium, Townhouse, Exempt
  Property, Partial Exempt Property, Tribal Property, Non-Valued Property, Non-Valued with
  Specials, "CN - Centrally Assessed Non-Valued Property", "CA - Centrally Assessed", Industrial
  Property, Apartment, Mobile/RV Parks, Golf Course, Gravel Pit, On Leased Land, and null (about
  1,300 Yellowstone, 683 Gallatin). No Commercial type (commercial is inside Improved) and no
  road ROW type.
- **Public land:** the PAD-US 4.1 service AcresX already uses
  (`Protection_Mechanism_Category_PADUS/FeatureServer/0`, last edited 2025-06-04) holds Fee
  records, including state trust lands (WA SDNR, WA SFW, ID SDOL, MT SDNR) as large multipart
  features. Whether a newer state trust-land source exists is unconfirmed.
- **City limits:** Kootenai CAD_Map_Polygons/MapServer/3 "City Limits" (15 dissolved features,
  areas match TIGER), not Data_Layers/18 (tax code areas). Spokane SCOUT/PermittingLookup/0
  (NAME 'Spokane County' and Fairchild AFB are MUNITYP 'Other'). Stevens
  Stevens_County_Zoning_Data/0 (6 cities). Yellowstone layer 30 (BILLINGS / LAUREL / BROADVIEW /
  COUNTY; COUNTY rows with `ISLAND='Y'` look like county islands, unconfirmed). Gallatin
  FeatureServer/267. Fallback: TIGERweb Places_CouSub_ConCity_SubMCD/MapServer/4 "Incorporated
  Places".
- **Cloudflare D1** (developers.cloudflare.com): 10 GB Paid / 500 MB Free; 100 KB per statement;
  100 bound parameters; 30 s per query; 1,000 queries per invocation on Paid, 50 on Free (a batch
  counts as one). Rows written: Free 100k per day; Paid 50M per month included, then $1 per
  million. Index updates count as extra rows written.
- **GitHub Actions:** 6 h job limit; the repo is public, so standard runners are free.
- **Timing** (from a container, not a GitHub runner): paging all five counties takes minutes. The
  per-parcel layers are the expensive part. Runner-IP behaviour is unconfirmed.

## 2026-10-28: Shared upstream client, per-host cap and /api/upstream-health

Owner-approved 2026-10-28 (backend cleanup step 2, branch `claude/shared-upstream-client`).

- **Edge caching of raw upstream answers is gone.** 14 files passed `cf: { cacheTtl,
  cacheEverything: true }`; ArcGIS servers return errors as HTTP 200 bodies, so the edge could
  keep an error as a success for up to 24 h. `src/shared/upstream.js` drops any `cf` option.
  Validated answers are cached with `cachedJson()` (Cache API) instead.
- **Slow bodies were unbounded.** The old `fetchWithTimeout` cleared its timer when headers
  arrived. The shared client's timeout covers headers and body. (Verifier, 2026-10-29: it first
  also covered the host-slot wait, so with map.kcgov.us answering in 6 s, assessor layers 9-11
  queued behind 5-8 timed out at 10 s where main found the PIN in 6 s. The timeout now starts at
  send; the slot wait has its own budget, `queueTimeoutMs`, default the timeout. With the cap
  kept at 4 that case finds the PIN at ~12 s.)
- **No owner data in the Cache API** (verifier, 2026-10-29). Layers read with outFields '*' carry
  owner/mailing fields. Cached values are stripped with `src/shared/personal-fields.js` first
  (Spokane, Yellowstone, Gallatin, Kootenai's statewide/IDWR fallbacks); Idaho statewide outside
  Kootenai and Montana/Yellowstone parcels are not cached, because their /api/parcel-search answer
  still returns owner fields (owner decision pending). Prefixes bumped to v2.
- **/api/upstream-health is memoized 60 s per isolate**, so repeated public GETs do not each send
  21 requests to government servers.
- **Per-host cap (4 in flight).** One Kootenai search sent ~13 requests to map.kcgov.us, 7 of them
  at once (assessor layers). Hypothesis (not proven): county firewalls throttle Cloudflare; on
  2026-10-28 map.kcgov.us, gis.idwr.idaho.gov and gis.stevenscountywa.gov timed out (10-40 s)
  from the live site but answered in under 1.3 s from elsewhere. The assessor now sends at most 4
  layers at once, layers queued behind a hit are never sent, and found records are cached 7 days
  per PIN. The cap is per isolate (Workers has no request-scoped storage without `nodejs_als`).
- **Visibility.** Every attempt logs `{"evt":"upstream","host","label","status","ms","ok",
  "attempt","err"}` to Workers Logs (`observability` is on). `GET /api/upstream-health` probes 21
  targets (20 hosts) in parallel, 10 s each. From the builder sandbox on 2026-10-28 every target
  answered (0.5-1.1 s, whole probe 1.1 s). `elevation.nationalmap.gov/arcgis/rest/info`
  answered 502 while the 3DEP ImageServer worked, so that probe reads the ImageServer metadata.
- **Behaviour changes** (outputs for stubbed fixtures unchanged, `test/upstream-callers.test.js`):
  one retry on transient failures with the old timeout split (20 s -> 12 s + 8 s, 15 s -> 9 s +
  6 s); timeout and invalid-JSON error messages are now "<agency> timed out after Ns" /
  "<agency> returned invalid JSON" instead of the runtime's abort/SyntaxError text; long GETs
  (over 3,500 characters, e.g. Spokane permit polygons) go as form POSTs; the legacy wetlands
  `queryArcGIS` in `worker.js` had no timeout and now has 20 s; the Spokane existing-well
  assessor lookup treats an HTTP error with a non-JSON body as "no assessor record" (before, it
  threw); land-analysis worst case is 27 requests (soil retry), was 26.
- After merging #21/#22: `src/counties/kootenai.js`, `kootenai-cities.js` (via
  `src/shared/arcgis.js`, now a thin wrapper that keeps its 1,800-char GET limit),
  `kootenai-parcels.js` and `src/states/idaho/parcels.js` are on the shared client too. Zoning and
  city layers: 12 s + one retry at 8 s (was one 20 s attempt). County parcel-search layer: one 10 s
  attempt (statewide and IDWR are its fallbacks). Statewide/IDWR: 12 s + 8 s, statewide also
  retries a rate limit. Parcel answers that found rows are cached 7 days. Not migrated:
  `src/services/reso-listings.js` (MLS provider/OAuth).

## 2026-10-27: Kootenai parcel search now uses the county parcel layer

Owner-approved 2026-10-27 (branch `claude/kootenai-parcel-search`). Checked live by the builder.

- `/api/parcel-search` for `ID` + `Kootenai` queries
  `map.kcgov.us/.../NewServices/Ownership_Display/MapServer/0` first
  (`where=PIN='<id>' OR PID='<id>'`, `outFields=PIN,PID,Acres,Loc_Addr,Loc_City`, `outSR=4326`,
  `f=json`, 10 s timeout). Adapter: `src/counties/kootenai-parcels.js`. It falls back to the
  statewide layer and then IDWR when the county layer errors or misses. Live: 13/13 parcels found
  (the 12 validation parcels plus 47N03W052200), ~190-920 ms, one request each.
- **The statewide layer has no Kootenai parcels.** `Public_Idaho_Parcels_/FeatureServer/7` holds
  381,144 parcels from 13 counties (Ada, Bear Lake, Boise, Camas, Gooding, Jerome, Lincoln,
  Minidoka, Nez Perce, Oneida, Teton, Valley, Washington), and 0 of the 13 Kootenai PINs. Before
  this change every Kootenai search sent it 3 queries that could never match (exact, dashed, prefix
  LIKE), then asked IDWR. Those wasted queries are what tripped "Too many requests". In the
  fallback chain they still run (as instructed), now with one retry on a rate limit.
- **The county outlines are the same as IDWR's.** For all 12 validation parcels, the county and
  IDWR outlines differ by under 0.0001 ac in area and under 0.1 mm in centroid. IDWR republishes
  the county geometry. So the county layer is not more accurate. Its gains are reliability,
  one request instead of four, the assessor `Acres`, the situs address and city, and the dashed PID.
- **Mapped area is not the assessor acreage.** 47N03W052200: outline 1.98 ac, assessor `Acres`
  2.888 (the "1.97 statewide" figure was IDWR's outline, which is the county outline). The
  48N03W312100 outline is 91.45 ac against 65.33 assessor acres. The response's `ACRES` is now
  the assessor figure; before, Kootenai answers had no `ACRES` and the report computed the area
  from the outline.
- The layer has no ZIP or assessor link field, so `SITUS_ZIP_NR` and `DATA_LINK` stay `''`
  (as from IDWR). Its `Name` field is the owner, and the adapter never requests it. Kootenai
  answers from the statewide/IDWR fallbacks have `OWNER*`, `PUBLIC_STD` and `MAIL_*` removed.
  Other Idaho counties still return the statewide owner and mailing fields (unchanged).
- `_source {name, url}` is added to Kootenai answers. Responses for other Idaho counties and
  Montana are byte-identical to 2d12331 (`test/fixtures/parcel-search-legacy-snapshot.json`).
- Owner decision 2026-10-27: **show both acreages.** `public/acreage.js` (`window.AcresXAcreage`)
  feeds the overview and the report's Parcel Size, e.g. "2.89 ac (assessor) · 1.98 ac mapped",
  and adds "Assessor and mapped acreage differ; verify with the county." when they differ by more
  than 10% of the assessor figure. Assessor acreage is `ACRES` (Idaho), then `ACREAGE`, Montana
  cadastral `TotalAcres`, then `Acres`. Mapped acreage is `turf.area` of the outline. The report's
  10-acre density warning uses assessor acres when present, else mapped. Spokane and Yellowstone
  answers carry no acreage field, so they still show mapped acreage only.
- **Listing evidence no longer feeds the score.** `renderSummary` (`public/index.html`) added
  +20 for a found listing and +10 for none into the "data confidence" factor (weight 0.08). The
  score now uses wells and utility only for that factor. The data-confidence dot and the listing
  card still show listing status. In a stubbed example, the score was 9.2 / 9.1 / 9.0
  (found / none / error) before the change and is 9.0 for all three now. The later
  `score-cost.js` and `screening-refinements.js` scores never used listings.
## 2026-10-27: Kootenai zoning inside cities, and by parcel area

Owner-approved 2026-10-27 (branch `claude/kootenai-city-zoning`). Sources checked live by the
lead and the builder on 2026-10-27.

- **City limits:** `map.kcgov.us/arcgis/rest/services/NewServices/Data_Layers/MapServer/18`
  ("City Limits", really tax code areas). `CITY` is set only inside a city ('Coeur d Alene',
  'Post Falls', 'Hayden', 'Rathdrum', 'Dalton Gardens', 'Hayden Lake', 'Athol', 'Spirit Lake',
  'Harrison', 'Worley', 'Fernan', 'Hauser Lake', 'Huetter', 'State Line'); `' '` or null outside.
- **City impact areas:** `Data_Layers/MapServer/17`, fields `CITY`, `ORDINANCE` (e.g.
  `ORA25-0013` CdA, `ORA25-0012` Hayden, `ORA25-0009` Post Falls, `ORA25-0018` Rathdrum; State
  Line spelled `STATELINE`). Land in an impact area but outside city limits keeps county zoning
  (Athol code: "the Kootenai County zoning ordinance shall be the zoning ordinance applicable to
  the land in the area of city impact which is outside the Athol city limits"; Hauser applies the
  same by its 1999 agreement). AcresX shows it as info only.
- **Coeur d'Alene zoning:** `gis.cdaid.org/server/rest/services/Share/Planning/MapServer/8`,
  fields `ZONING`, `ZoningInfo` (HTML link to a zone PDF), `PUD`, `Notes`, `last_edited_date`.
  Gotcha: many `ZoningInfo` links name another zone's PDF (a `C-17` polygon links `R-17.pdf`,
  an `R-1` links `R-3.pdf`), so the adapter uses the link only when the file name matches
  `ZONING`, otherwise `https://www.cdaid.org/planning`.
- **Post Falls zoning:** `gis.postfalls.gov/server/rest/services/GIS2/LandUse/MapServer/5`,
  fields `ZONING`, `LAST_UPDATED`. Planning page `https://www.postfalls.gov/179/Planning`.
- **Other cities:** no live public zoning GIS (the old KCGIS consortium server
  `gis.postfallsidaho.org` is unreachable). Planning pages that loaded: Hayden
  `https://www.haydenid.gov/departments/planning_/index.php` (cityofhaydenid.us redirects
  there), Spirit Lake `https://www.spiritlakeid.gov/planningandzoning` (it also links an ArcGIS
  Online zoning web map, not used yet). Not linked: rathdrum.gov (bot check, could not verify),
  cityofhauser.org and haydenlake.org (parked domains), Athol, Dalton Gardens, Harrison, Worley,
  Fernan, Huetter, State Line (no reachable site found).
- **Center-point misses:** the county zoning layer 21 has gaps (e.g. 48N03W312100: about half
  the parcel is in no zone polygon, probably water; the layer 23 flood zone there is mostly AE),
  and the parcel's vertex-average center fell in a gap. Zoning is now read by parcel area: query
  with the parcel polygon (POST when the URL would be long), then sample about 200 grid points
  inside the parcel and count which polygon holds each (`src/shared/polygon-coverage.js`).
- Layer 21 `LABEL` holds the long name ('AGRICULTURE') and `ZONE_NAME` the short code ('AG');
  some rows disagree (e.g. `LABEL` 'AG-SUBURBAN' with `ZONE_NAME` 'HDRES' or 'RUR'). The adapter
  still uses `LABEL` first.

## 2026-10-27: Wetlands "present" with "0.0% of parcel" was a broken clip request, not a boundary touch

Owner-approved 2026-10-27 (branch `claude/wetlands-fixes`). Checked live by the builder from the
sandbox (Kootenai parcel layer geometry, USFWS NWI layer 0, Esri GeometryServer), not via the
AcresX site.

- **The NWI query was fine.** It sends the exact parcel polygon with `esriSpatialRelIntersects`
  (no envelope, no buffer). The features it returns really overlap both parcels.
- **The clip request always failed.** `src/services/wetlands.js` sent the GeometryServer
  `intersect` parameter `geometry` as a bare Esri polygon. The service answers HTTP 200 with
  `{"error":{"code":400,"message":"Unable to complete operation.","details":["Syntax error in JSON
  geometry representation"]}}` for every parcel. It needs `{"geometryType":"esriGeometryPolygon",
  "geometry":{"rings":...}}`. The code caught the error and returned `coveragePct: null,
  wetlandAcres: null, coverageMethod: 'NWI intersection presence only'` every time.
- **The page turned null into 0%.** `public/screening-refinements.js` `number(null)` is
  `Number(null)` = 0, so the score card showed "Mapped wetlands: 0.0% of parcel · 0.00 ac" and
  scored the factor as under 5% (90), next to the overview's "Mapped wetlands present". The
  validation tool's `round(null)` also printed `coveragePct: 0`.
- **Live numbers with the clip request fixed** (checked by hand with an independent 400x400 grid
  point-in-polygon estimate, which agreed to within 0.01 ac):

  | Parcel | Mapped parcel | NWI features | Overlap | Before (page) | After |
  |---|---|---|---|---|---|
  | 47N03W052200 | 1.98 ac | 3 Riverine (R4SBC, R5UBH x2) | 0.221 ac, 11.2% (0.208 + 0.013 + a 1 sq m sliver) | present + "0.0% · 0.00 ac", factor 90 | present, "11.2% of parcel · 0.22 ac", factor 80 |
  | 015270010070 | 9.99 ac | 1 Riverine (R4SBA) | 0.473 ac, 4.7% | present + "0.0% · 0.00 ac", factor 90 | present, "4.7% of parcel · 0.47 ac", factor 90 |

  Both parcels really do have mapped wetland on them. The label was right and the coverage was
  wrong. Five other validation parcels also measure as present (47N02W035500 70.5%,
  48N03W312100 64.5%, 49N03W324950 2.3%, 47N02W040800 3.4% on a 4-part MultiPolygon via POST)
  and 0L8210010030 as none.
- 47N03W052200's county `Acres` is 2.888, but its mapped polygon is 1.98 ac (two independent
  area methods agree). Coverage uses the mapped polygon.
- **New rule (wetlands `category`):** present = overlap >= 0.05 ac, or >= 0.5% of the parcel and
  >= 0.01 ac. Nearby = NWI polygon touches the parcel with less overlap than that (boundary
  slivers; NWI is mapped at about 1:24,000). None = no NWI polygon intersects. Unmeasured = the
  clip failed after a retry (amber, 55, never cached). Polygons near the parcel but not
  touching it are not queried. A buffered query (`distance`, which NWI layer 0 supports) would be
  a separate change.
- NWI layer 0 is ArcGIS 11.5, `maxRecordCount` 500, `supportsQueryWithDistance` true, and
  accepts POST queries. The GeometryServer accepts counter-clockwise (GeoJSON) parcel rings, but
  the service now sends Esri orientation anyway.

## 2026-10-27: terrain, slope grid and tree canopy now use batched getSamples

Owner-approved 2026-10-26 (branch `claude/batch-elevation`). Checked live by the builder on
2026-10-27.

- Cause of the Kootenai failures (validation run 40391761739: slope grid 11/12 timeouts, terrain
  4/12 "Too many subrequests"): one request per point, with up to 3 attempts x 2 sources. On a
  ~16 ac test parcel the old code made 74 upstream requests. `/api/land-analysis` took 20.9 s and
  `/api/slope-grid` took 46 s. EPQS often took 10-15 s per point or timed out.
- `3DEPElevation/ImageServer/getSamples` (multipoint, POST form-encoded) answers every point in
  one request. Verified live: `samples[].value` is a **string** in meters. Samples come back
  **out of request order**, so match on `locationId`. NoData points (e.g. ocean) are **left out**,
  not returned as a sentinel. At most **1000** samples per call: 2000 or 2500 points still return
  1000, silently. GET works for small batches; we always POST.
- `RSP_NearestNeighbor` equals the `identify` pixel value exactly, and EPQS (feet) to ~0.001 ft.
  `RSP_BilinearInterpolation` differs by up to ~0.3 ft. We use nearest neighbour.
- The USFS tree-canopy ImageServer (`imagery.geoplatform.gov/.../USFS_EDW_NLCD_TCC_CONUS`) also
  supports `getSamples` (maxRecordCount 1000, U8 values). Nearest neighbour equals `identify`
  exactly (82, 0 and 55 at the three centroids below).
- New code on the same parcel: 5 requests in total (one 3DEP request timed out at 6 s and the
  retry answered in 0.7 s). Land-analysis took 0.8 s and slope grid 7.0 s. Output keys and slope
  bands are unchanged. The largest numeric difference was 0.0015 ft (EPQS feet vs 3DEP meters x
  3.2808).
- Live getSamples timing (ms, 3 runs each) around the Kootenai centroids 47.430694,-116.844376 /
  47.905682,-116.770423 / 47.545631,-116.757814. 3DEP 25 points: 848/500/459, 754/922/394,
  1003/2418/556. 3DEP 9 points: 316/479/318, 1620/542/856, 308/317/525. Canopy 25 points:
  586/354/159, 663/285/166, 475/176/162. One cold call took 5.7 s.
- Request budget per call, before and after. Terrain: 9 to 54 before, 1 normally (2 with a retry,
  11 worst) after. Slope grid: 25 to 150 before, 1 (11 worst) after. Canopy: 36 before, 1 (14
  worst) after. Land-analysis route: 46 to 91 before (over Cloudflare's 50 cap), 3 normally and
  26 worst after.

## 2026-10-26: Kootenai assessment now comes from the county assessor layers

Owner-approved 2026-10-26 (branch `claude/kootenai-assessor`). Checked live by the builder.

- `/api/property-assessment` for `ID` + `Kootenai` now queries
  `map.kcgov.us/.../Assessor_Layers/MapServer` layers 5-11 in parallel
  (`where=PIN='<id>' OR PID='<id>'`, 13 named `outFields`, 10 s timeout each, first hit wins) and
  never calls the rate-limited statewide layer. Adapter: `src/counties/kootenai-assessor.js`.
  Live: 12/12 validation parcels found (was 0/12), each in exactly one layer, ~350-900 ms.
- **`find` works but was not used.** `MapServer/find?searchText=<PIN>&searchFields=PIN&layers=5,...,11`
  answers in one request (~780 ms), but it cannot limit fields: every answer carries all 52
  attributes, including owner names and mailing addresses. Query with `outFields` keeps that data
  out of the Worker. There is no `Assessor_Layers/FeatureServer` (HTTP 200 with error 500).
- All seven layers have the same 52 fields. Personal fields: `Owner_Primary`, `*Name_Primary`,
  `OwnSfx_Primary`, `LegalPartyType_Primary`, `Recipient_Primary`, `AttentionLine_Primary`,
  `DeliveryAddr_Primary`, `LastLine_Primary`, `City/State/PostalCd/Country_Primary`. None are
  requested or returned.
- **Net value is often far below land + improvements:** 0L8210010030 land $372,460, net $93,115;
  49N03W324950 land $154,534, net $5,660 (exemptions other than the homeowner one, probably
  ag/timber). The overview's "Assessor value" shows land + improvements (like the statewide
  `VAL_TOTAL` before); net taxable and the homeowner exemption appear in the source line.
- An upstream failure returns HTTP 200 `{available:false, countyRecords:[], error}` (only this
  layer degrades). The validation tool counts that as `error`; not found counts as `unavailable`.

## 2026-10-26: Flood zones are scored by category, not by "any zone intersects"

Owner-approved 2026-10-26 (branch `claude/flood-zone-scoring`).

- Before: any FEMA zone intersection showed "Mapped zone" (amber, 55/58) and no zone showed
  "Clear" (95/96). Unshaded zone X ("AREA OF MINIMAL FLOOD HAZARD"), the best outcome and most of
  Kootenai, was flagged; an unmapped parcel looked proven safe; FEMA's `AREA NOT INCLUDED`
  matched `/^(A|V)/` and counted as high risk.
- Now the worst intersecting zone sets the category, ranked by score (lowest wins; on the 70 tie
  a known hazard beats not mapped): high (SFHA / A* / V*) 20 > undetermined (D) 55 > moderate
  (shaded X, B) 70 > not mapped (no zone, `AREA NOT INCLUDED`, `OPEN WATER`) 70 > minimal
  (unshaded X, C) 96. An empty Esri-backup answer has `category: 'limited'`; limited and
  unavailable stay 50.
- `src/services/flood.js` adds `zoneDetails` and `category` (cache key `flood/v4/`) and no longer
  sends `cf` edge-cache options (ArcGIS errors arrive as HTTP 200 bodies). `public/flood-status.js`
  holds the labels and scores; every consumer still works if it has not loaded.
- Shaded X subtypes other than 0.2 PCT (levee, 1 PCT depth/drainage, future conditions) count as
  moderate. An Esri-backup X with no subtype counts as moderate, because that layer has no minimal X.

## 2026-10-26: Kootenai zoning vs Zillow "512", assessor source, Idaho parcel rate limit

- **Zillow's "Zoning: 512 - Res Rural" is not zoning.** Parcel 47N03W052200 (2.9 ac near St. Maries):
  county zoning is **AGRICULTURE** in both `NewServices/Data_Layers/MapServer/21` (ZONE_NAME `AG`,
  LABEL `AGRICULTURE`) and Community Development's `KCWEBMAP_CD/MapServer/1` (LABEL `AGRICULTURE`).
  "512" is the assessor's **property class**: `Assessor_Layers/MapServer/10` returns
  `property_class: '512'`, `Property_ClassDescr: '512- Rural residential tract'`. Zillow labels the
  assessor class as "Zoning". AcresX was correct.
- **Kootenai assessor source (fixes assessment 0/12):**
  `https://map.kcgov.us/arcgis/rest/services/Assessor_Layers/MapServer` layers 5-10 "TaxParcels D1-D6"
  (by appraisal district) and 11 "TaxParcels Commercial". Fields include PIN, PID, AIN,
  property_class, Property_ClassDescr, AssessValue_Land, AssessValue_Imp, AssessValue_Net,
  HO_Exemption, AssessValue_Date, PclArea_Acres, TAG, neighborhood. Owner name/mailing fields exist
  too; don't display or store owner personal data unless the owner of AcresX decides to.
- **Kootenai parcel layer fields** (`Ownership_Display/MapServer/0`, 45 fields) include PIN, PID,
  Acres, Legal, Loc_Addr, Loc_City, Ex_Value, Net_Val, Gross_Val, KTCA, SCHOOL, FIRE, WATER, SEWER,
  FLOOD. There is no ZONING field (fixed in PR #11).
- **Idaho statewide parcel service rate-limits.** Preview validation run 40400939399: 6 of 12
  Kootenai parcels failed `/api/parcel-search` with "Unable to perform query. Too many requests."
  from `services1.arcgis.com/CNPdEkvnGl65jCX8/.../Public_Idaho_Parcels_/FeatureServer/7`. The county's
  own `Ownership_Display/MapServer/0` answered every query today and could be the primary source for
  Kootenai.

## 2026-10-26: False "no flood zone" answers came from the guessed Esri layer, not FEMA

Checked live by the lead with open internet on 2026-10-26. This corrects an earlier entry that
blamed FEMA empty answers, which was wrong.

- Preview run 40396618433 (PR #13): flood went from 4/12 to 11/12 OK. 3 parcels came back
  `{available:true, intersects:false, zones:[]}` where the earlier run had zones
  (015270010070: D; 49N03W324950: X). Those answers came from the guessed Esri fallback
  `https://services.arcgis.com/P3ePLMYs2RVChkJx/arcgis/rest/services/USA_Flood_Hazard_Reduced_Set_gdb/FeatureServer/0`.
  That layer answers HTTP 200 but returns `features: []` at 015270010070 (47.430694, -116.844376),
  where FEMA says zone D. The timing fits: 8 s FEMA timeout + 0.5 s + 6 s retry + ~0.4 s Esri,
  about 14.9 s.
- The one "404" was the 65-acre parcel, most likely because the GET URL with the full parcel
  polygon was too long for ArcGIS Online.
- FEMA NFHL is flaky from everywhere, not just the Worker (from the lead's sandbox: one 25 s
  timeout, one TLS `SSL_ERROR_SYSCALL`). When it answers, it is correct: D at 015270010070, and
  X "AREA OF MINIMAL FLOOD HAZARD" at C72150030040.
- Esri's official layer is
  `https://services5.arcgis.com/7weheFjxuNkGGiZi/arcgis/rest/services/USA_Flood_Hazard_Areas_view/FeatureServer/0`
  (owner `esri_landscapes`, item "USA Flood Hazard Areas", last edit April 2026,
  maxRecordCount 2000). Its fields are FEMA's (`FLD_ZONE`, `ZONE_SUBTY`, `SFHA_TF`,
  `esri_symbology`, ...). At 48N03W312100 (47.462958, -116.763586) it returns AE / `SFHA_TF` T,
  matching FEMA.
- That layer only holds high- and moderate-risk areas. Counts: AE 892,618; A 423,181; X 3,293,637,
  and every X subtype is 0.2-percent, levee or 1-percent. There is no "AREA OF MINIMAL FLOOD
  HAZARD", and D has only 114 features nationally. So an empty Esri answer means "not in a mapped
  high- or moderate-risk area", not "no flood zone", zone X-minimal or D.
- Design now (`src/services/flood.js`):
  - FEMA first, with one retry on errors. A FEMA answer is authoritative even when it is empty,
    so it is cacheable and has no flag.
  - The official Esri layer is used only if FEMA gives no answer. Its results carry
    `source.coverage: 'high-and-moderate-risk-only'`. An empty Esri answer is also flagged
    `source.emptyResult: true`, sent `no-store`, and never cached.
  - Queries whose GET URL would exceed 3,500 characters go as a form-encoded POST.
  - The cache key moved to `flood/v3/`. At most 3 requests, worst case 22.5 s.
- `scripts/validate-county.mjs` records flood `provider`, `coverage` and `emptyResult`. It shows
  "(via FEMA NFHL)" or "(via Esri USA Flood Hazard Areas, high/moderate-risk zones only)".

## 2026-10-26: FEMA NFHL flood queries fail intermittently from the Worker

- Kootenai validation run 40391761739 (`git show origin/validation-results:latest/kootenai.md`):
  `/api/hazards {kind:'flood'}` failed for 8 of 12 parcels. Most were `HTTP 502: Upstream service
  returned 525` (Cloudflare 525 = SSL handshake failure between the Worker and
  `hazards.fema.gov`), one was `timeout after 30s`. The other 4 succeeded, so it is intermittent.
- Flood now lives in `src/services/flood.js`: FEMA NFHL layer 28 (8 s timeout), one retry after
  500 ms on 5xx/timeout/network error (6 s), then Esri Living Atlas "USA Flood Hazard Areas"
  (8 s). Worst case is 22.5 s with at most 3 upstream requests. Successes are cached for 7 days in
  `caches.default`. If both sources fail, the route returns 502 with the usual unavailable shape.
- The Esri fallback URL (`ESRI_USA_FLOOD_HAZARD_LAYER` in `src/services/flood.js`) was written
  without internet access. It was the wrong layer (see the entry above).

## 2026-10-26: Kootenai parcel layer has no ZONING field

- The Kootenai parcel layer
  `https://map.kcgov.us/arcgis/rest/services/NewServices/Ownership_Display/MapServer/0` has
  `PIN`, `Acres`, `Loc_City` and `Loc_Addr`, but no `ZONING` field. The layer-metadata probe
  reported "missing: ZONING" (not a case mismatch). Source: county validation run 40389472214,
  `git show origin/validation-results:latest/kootenai.md`.
- Every query whose `outFields` included `ZONING` failed with `ArcGIS error 400: Failed to
  execute query.` (all 8 sample queries, their retries, and distinct-zoning). Count queries
  without it succeeded (e.g. 59,495 parcels under 1 ac in city-named localities).
- The site adapter (`src/counties/kootenai.js`) also asked for `ZONING`, so its parcel lookup
  failed the same way. Zoning itself comes from the `Data_Layers/MapServer/21` point query.
  The parcel query no longer requests `ZONING`, and on an ArcGIS error it retries once with
  `PIN,Acres,Loc_Addr,Loc_City` matched on `PIN` only.
- `PID`, `Legal`, `Ex_Value`, `Net_Val`, `Gross_Val` and `TCA` are still unconfirmed on that
  layer. The next discovery run records the layer's full field list (`fieldNames`) to settle it.

## Oct 2026: project handoff from ChatGPT

- Most frontend modules are injected at request time by `maybeInjectUiPolish()` in
  `src/index.js:43`, not by `public/index.html`. A new `public/*.js` file must be added to that
  list to load.
- `src/index.js` handles new routes and falls back to the legacy `src/worker.js` router
  (`src/worker.js:464-476`) for anything else.
- The Worker modules import cleanly in Node 22, which is how the offline tests run.
- `.github/workflows/restore-index.yml` overwrote `public/index.html` from commit `bf6f4c4`. Deleted
  with the owner's approval on 2026-10-26.
- The repo contains no Netlify configuration. The Netlify checks on PRs come from a GitHub app
  installed on the account.
