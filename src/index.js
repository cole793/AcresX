import legacyWorker from './worker.js';
import { getZoningProfile } from './zoning-counties.js';
import { getSpokaneCountyIntelligence } from './counties/spokane.js';
import { getYellowstoneCountyIntelligence } from './counties/yellowstone.js';
import { getGallatinCountyIntelligence } from './counties/gallatin.js';
import { getKootenaiCountyIntelligence } from './counties/kootenai.js';
import { getStevensCountyIntelligence } from './counties/stevens.js';
import { findYellowstoneParcel, findMontanaParcel } from './states/montana/parcels.js';
import { findMontanaWells } from './states/montana/wells.js';
import { findIdahoParcel } from './states/idaho/parcels.js';
import { searchSpokaneParcel } from './counties/spokane-parcels.js';
import { findIdahoWells } from './states/idaho/wells.js';
import { handleLandAnalysis } from './services/land-analysis.js';
import { handleSlopeGrid } from './services/slope-grid.js';
import { handleSlopeRaster } from './services/slope-raster.js';
import { handleWetlands } from './services/wetlands.js';
import { handleFlood } from './services/flood.js';
import { handlePowerIntelligence } from './services/power-intelligence.js';
import { handleUtilityTerritory } from './services/utility-territory.js';
import { handleZoningRules } from './services/zoning-rules.js';
import { handlePropertyTaxTest } from './services/property-tax-test.js';
import { handlePropertyTax } from './services/property-tax.js';
import { handleExistingWell } from './services/existing-well.js';
import { handleWellDepthTerrain } from './services/well-depth-terrain.js';
import { handleResoListings } from './services/reso-listings.js';
import { handleUpstreamHealth } from './services/upstream-health.js';
import { handlePublicUtilities } from './services/public-utilities.js';
import { handleCostContext } from './services/cost-context.js';
import { handleBuildableArea } from './services/buildable-area.js';
import { handleCountyCoverage } from './services/county-coverage.js';
import { handleListingSearchStatus } from './services/listing-search-status.js';
import { handleListingEvidence } from './services/listing-evidence.js';
import { handleAddressSearch } from './services/address-search.js';
import { handleAccounts } from './services/accounts.js';
import { handleExplore } from './services/explore.js';
import { handleRecordedRestrictions } from './services/recorded-restrictions.js';
import { json } from './shared/http.js';
import { withoutPersonalFields, responseWithoutPersonalFields } from './shared/personal-fields.js';

// A failed lookup may carry a browser fallback hint (src/shared/fallback.js); it is the only
// field added to these 502 answers.
const fallbackOf = error => (error?.fallback?.mode === 'browser' ? { fallback: error.fallback } : {});

async function handleParcelSearch(request) {
  const body = await request.json(); const state = String(body.state || '').toUpperCase().trim(); const county = String(body.county || '').replace(/\s+County$/i, '').trim(); const parcelId = String(body.parcelId || '').trim();
  // Owner and mailing fields never leave the Worker (owner decision, 2026-10-29). The adapters do
  // not request or keep them; this strip is the last guard.
  if (state === 'MT') { const parcel = withoutPersonalFields(/^yellowstone$/i.test(county) ? await findYellowstoneParcel(parcelId) : await findMontanaParcel(parcelId, county)); return json({ available: true, state: 'MT', county: county || parcel.properties?._countyDisplay || '', parcel }, 200, 'public, max-age=300, s-maxage=3600'); }
  // Spokane: the county's own parcel layer; the browser falls back to the statewide WA layer when this has no parcel.
  if (state === 'WA' && /^spokane$/i.test(county)) { const { body: answer, cache } = await searchSpokaneParcel(parcelId); return json(withoutPersonalFields(answer), 200, cache); }
  if (state === 'ID') { const parcel = withoutPersonalFields(await findIdahoParcel(parcelId, county)); return json({ available: true, state: 'ID', county: county || parcel.properties?._countyDisplay || '', parcel }, 200, 'public, max-age=300, s-maxage=3600'); }
  return json({ available: false, error: 'This state/county parcel adapter is not supported by the new router yet.' }, 400, 'no-store');
}
async function handleWellSearch(request) {
  const body = await request.json(); const state = String(body.state || '').toUpperCase().trim();
  if (state === 'MT') return json(withoutPersonalFields(await findMontanaWells({ lat: body.lat, lon: body.lon })), 200, 'public, max-age=3600, s-maxage=86400');
  if (state === 'ID') return json(withoutPersonalFields(await findIdahoWells({ lat: body.lat, lon: body.lon })), 200, 'public, max-age=3600, s-maxage=86400');
  return json({ available: false, error: 'New well-search router currently supports Montana and Idaho.' }, 400, 'no-store');
}
async function handleZoningPermits(request) {
  const body = await request.clone().json(); const county = String(body.county || '').replace(/\s+County$/i, '').trim(); const hasPoint = Number.isFinite(Number(body.lat)) && Number.isFinite(Number(body.lon)); if (!hasPoint) return null;
  // Spokane: an answer with a failed layer or a statewide backup (src/counties/spokane-backups.js) is no-store.
  if (/^spokane$/i.test(county)) { const result = await getSpokaneCountyIntelligence(body, getZoningProfile(county)); const degraded = result.zoningMatch?.unavailableLayers?.length || result.zoningMatch?.backupLayers?.length || result.overlaysUnavailable?.length; return json(result, 200, degraded ? 'no-store' : 'public, max-age=3600, s-maxage=86400'); }
  if (/^yellowstone$/i.test(county)) return json(await getYellowstoneCountyIntelligence(body), 200, 'public, max-age=3600, s-maxage=86400');
  if (/^gallatin$/i.test(county)) return json(await getGallatinCountyIntelligence(body), 200, 'no-store');
  if (/^kootenai$/i.test(county)) return json(await getKootenaiCountyIntelligence(body), 200, 'no-store');
  // Stevens: browser/edge caching only for an answer where every layer answered (the layer answers
  // themselves are cached in src/counties/stevens.js on the same rule).
  if (/^stevens$/i.test(county)) { const result = await getStevensCountyIntelligence(body, getZoningProfile('Stevens')); return json(result, 200, result.zoningMatch?.unavailableLayers?.length ? 'no-store' : 'public, max-age=3600, s-maxage=86400'); }
  return null;
}
async function runPropertyTaxBrowserTest(request) { const tests = [{ state: 'WA', county: 'Spokane', parcelId: '47174.9017' }, { state: 'MT', county: 'Yellowstone', parcelId: '03092727411010000' }]; const results = []; for(const test of tests){const r=new Request(request.url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(test)});results.push(await(await handlePropertyTaxTest(r)).json());} return json({test:'AcresX property tax / assessment sources',results},200,'no-store'); }
async function maybeInjectUiPolish(request,response) { if(request.method!=='GET')return response; const url=new URL(request.url); if(url.pathname!=='/'&&url.pathname!=='/index.html')return response; const contentType=response.headers.get('Content-Type')||''; if(!contentType.includes('text/html'))return response; const html=await response.text(); const scripts=[]; for(const s of ['score-core','flood-status','screening-inputs','wetlands-status','acreage','ui-polish','parcel-preview','score-cost','zoning-potential','zoning-overlays','snapshot-accordion','state-selector','well-terrain','slope-map','screening-refinements','branding-polish','library-polish','loading-modal','property-assessment','property-tax','compact-overview','parcel-summary-insights','map-polish','demo-housekeeping','existing-well','cost-tables','local-cost-model','buildable-area','reso-listing-context','report-branding','report-pdf','property-report-v2','coverage-trust','public-utilities','address-search','beta-labels','mobile-layout','accounts','deep-link','recorded-restrictions','browser-fallback']) if(!html.includes(`/${s}.js`))scripts.push(`<script src="/${s}.js"></script>`); if(!scripts.length)return new Response(html,response); const polished=html.replace('</body>',`${scripts.join('\n')}\n</body>`); const headers=new Headers(response.headers); headers.delete('Content-Length'); return new Response(polished,{status:response.status,statusText:response.statusText,headers}); }
export default { async scheduled(controller,env,ctx){const req=new Request('https://acresx.internal/api/reso-listings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sync:true,incremental:true})});ctx.waitUntil(handleResoListings(req,env));}, async fetch(request,env,ctx) { const url=new URL(request.url); try {
  // Accounts, share links and /r/<token> (src/services/accounts.js); null for every other path.
  const accountResponse=await handleAccounts(request,env,ctx,url); if(accountResponse)return accountResponse;
  // Explore (src/services/explore.js): /explore and /api/explore/*, behind EXPLORE_ENABLED; read-only.
  const exploreResponse=await handleExplore(request,env,url); if(exploreResponse)return exploreResponse;
  if(url.pathname==='/api/upstream-health'&&request.method==='GET')return await handleUpstreamHealth();
  if(url.pathname==='/api/county-coverage'&&request.method==='GET')return handleCountyCoverage();
  if(url.pathname==='/api/listing-search-status'&&request.method==='GET')return handleListingSearchStatus(env);
  if(url.pathname==='/api/property-tax-test'&&request.method==='GET')return await runPropertyTaxBrowserTest(request);
  if(url.pathname==='/api/property-tax-test'&&request.method==='POST')return await handlePropertyTaxTest(request);
  if(url.pathname==='/api/property-assessment'&&request.method==='POST')return await handlePropertyTaxTest(request);
  if(url.pathname==='/api/property-tax'&&request.method==='POST')return await handlePropertyTax(request,env,ctx);
  if(url.pathname==='/api/recorded-restrictions'&&request.method==='POST')return await handleRecordedRestrictions(request,env,ctx);
  if(request.method==='POST'&&url.pathname==='/api/parcel-search')return await handleParcelSearch(request);
  if(request.method==='POST'&&url.pathname==='/api/address-search')return await handleAddressSearch(request);
  if(request.method==='POST'&&url.pathname==='/api/well-search')return await handleWellSearch(request);
  if(request.method==='POST'&&url.pathname==='/api/existing-well')return await handleExistingWell(request);
  if(request.method==='POST'&&url.pathname==='/api/well-depth-terrain')return await handleWellDepthTerrain(request);
  if(request.method==='POST'&&url.pathname==='/api/reso-listings')return await handleResoListings(request,env);
  if(request.method==='POST'&&url.pathname==='/api/listing-evidence')return await handleListingEvidence(request,env,ctx);
  if(request.method==='POST'&&url.pathname==='/api/public-utilities')return await handlePublicUtilities(request,env,ctx);
  if(request.method==='POST'&&url.pathname==='/api/cost-context')return await handleCostContext(request);
  if(request.method==='POST'&&url.pathname==='/api/buildable-area')return await handleBuildableArea(request,env,ctx);
  if(request.method==='POST'&&url.pathname==='/api/utility-territory')return await handleUtilityTerritory(request);
  if(request.method==='POST'&&url.pathname==='/api/land-analysis')return await handleLandAnalysis(request,env,ctx);
  if(request.method==='POST'&&url.pathname==='/api/slope-grid')return await handleSlopeGrid(request,env,ctx);
  if(request.method==='POST'&&url.pathname==='/api/slope-raster')return await handleSlopeRaster(request,env,ctx);
  if(request.method==='POST'&&url.pathname==='/api/hazards'){const clone=request.clone();try{const body=await clone.json();if(body?.kind==='wetlands')return await handleWetlands(new Request(request.url,{method:'POST',headers:request.headers,body:JSON.stringify(body)}),env,ctx);if(body?.kind==='flood')return await handleFlood(new Request(request.url,{method:'POST',headers:request.headers,body:JSON.stringify(body)}),env,ctx);}catch(_){}}
  if(request.method==='POST'&&url.pathname==='/api/power-intelligence')return await handlePowerIntelligence(request,{ctx});
  if(request.method==='POST'&&url.pathname==='/api/zoning-rules')return await handleZoningRules(request);
  if(request.method==='POST'&&url.pathname==='/api/zoning-permits'){
    const clone=request.clone(); let county='';
    try { const body=await clone.json(); county=String(body?.county||'').replace(/\s+County$/i,'').trim(); } catch (_) {}
    if(/^stevens$/i.test(county)) {
      // src/counties/stevens.js degrades per layer and does not throw for a parcel with a point;
      // anything else is an error here, never the legacy discovery path.
      try { const response=await handleZoningPermits(request); if(response)return response; }
      catch(error){ return json({available:false,county:'Stevens',state:'WA',countyStatus:'stevens-error',jurisdiction:'Stevens County',permitJurisdiction:{name:'Stevens County'},zoning:{status:'unavailable',label:'Stevens zoning lookup unavailable',note:error?.message||'County GIS lookup failed.'},permits:[],error:error?.message||'County GIS lookup failed.'},502,'no-store'); }
    }
    if(/^(gallatin|kootenai)$/i.test(county)) {
      try { const response=await handleZoningPermits(request); if(response)return response; }
      catch(error){ const isKootenai=/^kootenai$/i.test(county); return json({available:false,county:isKootenai?'Kootenai':'Gallatin',state:isKootenai?'ID':'MT',countyStatus:`${county.toLowerCase()}-error`,jurisdiction:`${isKootenai?'Kootenai':'Gallatin'} County`,permitJurisdiction:{name:`${isKootenai?'Kootenai':'Gallatin'} County`},zoning:{status:'unavailable',label:`${isKootenai?'Kootenai':'Gallatin'} zoning lookup unavailable`,note:error?.message||'County GIS lookup failed.'},permits:[],error:error?.message||'County GIS lookup failed.',...fallbackOf(error)},502,'no-store'); }
    }
    try{const response=await handleZoningPermits(request);if(response)return response;}catch(error){console.warn('Modular county zoning adapter failed; using legacy fallback.',error);}
  }
  // Legacy routes pass upstream attributes through (/api/arcgis, the zoning-permits fallback), so
  // their JSON answers lose owner and mailing fields here.
  const response=await legacyWorker.fetch(request,env,ctx); if(url.pathname.startsWith('/api/'))return await responseWithoutPersonalFields(response); return await maybeInjectUiPolish(request,response);
} catch(error){return json({error:error?.message||'Request failed',...fallbackOf(error)},502,'no-store');} } };
