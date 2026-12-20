import { getZoningProfile } from './zoning-counties.js';
// The shared client (src/shared/upstream.js): body-inclusive timeout, no `cf` edge caching (any
// `cf` below is dropped), per-host cap and one log line per request.
import { fetchWithTimeout } from './shared/http.js';
const NWI_URL = 'https://fwspublicservices.wim.usgs.gov/wetlandsmapservice/rest/services/Wetlands/MapServer/0/query';


function json(body, status = 200, cache = 'public, max-age=300, s-maxage=86400') {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache } });
}

function geoJsonToEsriPolygon(geometry) {
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) throw new Error('A parcel Polygon or MultiPolygon is required.');
  return { rings: geometry.type === 'Polygon' ? geometry.coordinates : geometry.coordinates.flat(), spatialReference: { wkid: 4326 } };
}

async function queryArcGIS(url, geometry, outFields = '*') {
  const params = new URLSearchParams({
    f: 'json', where: '1=1', geometry: JSON.stringify(geoJsonToEsriPolygon(geometry)), geometryType: 'esriGeometryPolygon',
    inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields, returnGeometry: 'false', resultRecordCount: '100'
  });
  // Had no timeout at all; now 20 s through the shared client.
  const r = await fetchWithTimeout(`${url}?${params}`, { headers: { 'User-Agent': 'AcresX/0.5.1' } }, 20000);
  if (!r.ok) throw new Error(`Upstream service returned ${r.status}`);
  const data = await r.json();
  if (data.error) throw new Error(data.error.message || 'ArcGIS query failed');
  return data.features || [];
}

function getField(attributes, suffix) {
  const key = Object.keys(attributes || {}).find(k => k === suffix || k.endsWith(`.${suffix}`));
  return key ? attributes[key] : undefined;
}

async function hazards(request) {
  const { kind, geometry } = await request.json();
  // kind 'flood' is handled by src/services/flood.js, routed from src/index.js.
  if (kind === 'wetlands') {
    const rows = (await queryArcGIS(NWI_URL, geometry)).map(f => f.attributes || {});
    const types = [...new Set(rows.map(r => getField(r, 'WETLAND_TYPE') || getField(r, 'ATTRIBUTE')).filter(Boolean))];
    return json({ available: true, intersects: rows.length > 0, count: rows.length, types });
  }
  return json({ error: 'Unknown hazard type.' }, 400);
}

function normalizedField(attrs, candidates) {
  const keys = Object.keys(attrs || {});
  for (const candidate of candidates || []) {
    const wanted = candidate.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const key = keys.find(k => k.toUpperCase().replace(/[^A-Z0-9]/g, '') === wanted);
    if (key && attrs[key] != null && String(attrs[key]).trim()) return { value: String(attrs[key]).trim(), field: key };
  }
  return null;
}

function zoningValue(attrs, profile) {
  const code = normalizedField(attrs, profile.codeFields);
  const name = normalizedField(attrs, profile.nameFields);
  if (code || name) return { code: code?.value || name?.value, name: name?.value || '', field: code?.field || name?.field };
  const key = Object.keys(attrs || {}).find(k => /zon(e|ing)|designation|land.?use/i.test(k) && attrs[k] != null && String(attrs[k]).trim());
  return key ? { code: String(attrs[key]).trim(), name: '', field: key } : null;
}

function scoreCatalogItem(item, profile) {
  const text = `${item.title || ''} ${(item.tags || []).join(' ')} ${item.description || ''}`.toLowerCase();
  let score = 0;
  if (/zon(e|ing)/.test(text)) score += 10;
  if (/current|official|generalized/.test(text)) score += 3;
  if (/spokane county|county/.test(text)) score += 2;
  if (profile.preferredOwners?.some(owner => String(item.owner || '').toLowerCase().includes(owner.toLowerCase()))) score += 8;
  if (/city of spokane/.test(text) && profile.county === 'Spokane') score -= 4;
  return score;
}

async function queryPointLayer(serviceUrl, layerId, lat, lon, profile, sourceTitle) {
  const q = new URL(`${serviceUrl}/${layerId}/query`);
  q.searchParams.set('f', 'json'); q.searchParams.set('where', '1=1'); q.searchParams.set('geometry', `${lon},${lat}`);
  q.searchParams.set('geometryType', 'esriGeometryPoint'); q.searchParams.set('inSR', '4326');
  q.searchParams.set('spatialRel', 'esriSpatialRelIntersects'); q.searchParams.set('outFields', '*'); q.searchParams.set('returnGeometry', 'false');
  const qr = await fetchWithTimeout(q, {}, 15000);
  if (!qr.ok) return null;
  const data = await qr.json();
  if (data.error) return null;
  for (const feature of data.features || []) {
    const value = zoningValue(feature.attributes, profile);
    if (value) return { ...value, sourceTitle, sourceUrl: serviceUrl, layerId };
  }
  return null;
}

async function inspectService(serviceUrl, lat, lon, profile, sourceTitle) {
  const metaResp = await fetchWithTimeout(`${serviceUrl}?f=json`, {}, 15000);
  if (!metaResp.ok) return null;
  const meta = await metaResp.json();
  const layers = [...(meta.layers || []), ...(meta.tables || [])]
    .filter(layer => profile.layerNamePattern.test(layer.name || ''))
    .slice(0, 12);
  for (const layer of layers) {
    const hit = await queryPointLayer(serviceUrl, layer.id, lat, lon, profile, sourceTitle || layer.name);
    if (hit) return { ...hit, label: layer.name || sourceTitle };
  }
  return null;
}

async function queryZoningCatalog(county, lat, lon, profile) {
  for (const candidate of profile.serviceCandidates || []) {
    try {
      const hit = await inspectService(candidate.url, lat, lon, profile, candidate.title || `${county} County zoning`);
      if (hit) return hit;
    } catch (_) {}
  }

  const seen = new Set();
  const catalogItems = [];
  for (const queryText of profile.catalogQueries || []) {
    const search = new URL('https://www.arcgis.com/sharing/rest/search');
    search.searchParams.set('f', 'json'); search.searchParams.set('num', '50');
    search.searchParams.set('q', `(${queryText}) AND (type:"Feature Service" OR type:"Map Service")`);
    try {
      const sr = await fetchWithTimeout(search, {}, 15000);
      if (!sr.ok) continue;
      const catalog = await sr.json();
      for (const item of catalog.results || []) {
        if (!item.url || !/^https:\/\//i.test(item.url) || seen.has(item.url)) continue;
        seen.add(item.url); catalogItems.push(item);
      }
    } catch (_) {}
  }

  catalogItems.sort((a,b) => scoreCatalogItem(b, profile) - scoreCatalogItem(a, profile));
  for (const item of catalogItems.slice(0, 20)) {
    try {
      const hit = await inspectService(item.url, lat, lon, profile, item.title);
      if (hit) return { ...hit, itemId: item.id, owner: item.owner };
    } catch (_) {}
  }
  return null;
}
function permitList(profile) {
  const stevens = /^stevens$/i.test(profile.county || '');
  const permits = [
    { name: 'Land-use / zoning verification', agency: profile.planningAgency, status: 'Verify', reason: 'Confirm allowed use, setbacks, minimum lot size and overlays before design.', url: profile.zoningMapUrl },
    { name: 'Building permit', agency: profile.planningAgency, status: 'Likely', reason: 'Normally required for a new residence, shop or other permitted structure.', url: profile.permitUrl },
    { name: 'On-site septic approval', agency: profile.healthAgency, status: 'Likely', reason: 'Needed when the parcel is not served by public sewer. Site and soil evaluation may be required.', url: profile.septicUrl },
    { name: 'Well notice / water review', agency: 'Washington Department of Ecology and local health authority', status: 'Possible', reason: 'Well construction, water availability and drinking-water requirements vary by project and location.', url: 'https://ecology.wa.gov/Water-Shorelines/Water-supply/Wells' },
    { name: 'Driveway / road approach permit', agency: profile.roadAgency, status: 'Possible', reason: 'Often required for a new or modified connection to a county or state road.', url: profile.planningUrl },
    { name: 'Critical-areas review', agency: profile.planningAgency, status: 'Possible', reason: 'Floodplain, wetlands, shorelines, steep slopes or habitat areas can trigger additional review.', url: profile.planningUrl }
  ];
  if (stevens) {
    permits.push(
      { name: 'Existing septic as-built / permit record search', agency: 'Northeast Tri County Health District', status: 'Not verified', reason: 'Search the public NETCHD portal by parcel or address. A missing online result does not prove no system exists; request a staff search when necessary.', url: 'https://www.netchd.org/227/Sewage-Permit-Record-Search' },
      { name: 'Septic soil / site evaluation', agency: 'Northeast Tri County Health District', status: 'Possible', reason: 'For new on-site sewage systems, obtain site evaluation and design/permit approval. Existing records do not confirm system condition or capacity.', url: 'https://www.netchd.org/226/Applications-Forms-Resources' },
      { name: 'Residential site analysis', agency: 'Stevens County Land Services — Planning', status: 'Verify', reason: 'Determine whether a site analysis and critical-area/shoreline review is needed before building or placing a manufactured home.', url: 'https://www.stevenscountywa.gov/21344' },
      { name: 'Manufactured/mobile home placement permit', agency: 'Stevens County Land Services — Building', status: 'If applicable', reason: 'Manufactured and mobile homes use a placement permit, not the standard residential building permit for IRC modular homes.', url: 'https://www.stevenscountywa.gov/20898/Building-Permit' }
    );
  }
  return permits;
}



const SPOKANE_GIS = {
  zoningBase: 'https://gismo.spokanecounty.org/arcgis/rest/services/SCOUT/ZoningLookup/MapServer',
  permittingBase: 'https://gismo.spokanecounty.org/arcgis/rest/services/SCOUT/PermittingLookup/MapServer',
  permitsLayer: 'https://gismo.spokanecounty.org/arcgis/rest/services/BPPublic/BPPublic/MapServer/5',
  scoutUrl: 'https://cp.spokanecounty.org/scout/propertyinformation/'
};

function attrValue(attrs, candidates) {
  const hit = normalizedField(attrs, candidates);
  return hit?.value || '';
}

async function queryOfficialLayer(layerUrl, { lat, lon, geometry, outFields = '*', where = '1=1', limit = 100 } = {}) {
  const q = new URL(`${layerUrl.replace(/\/$/, '')}/query`);
  q.searchParams.set('f', 'json');
  q.searchParams.set('where', where);
  if (geometry) {
    q.searchParams.set('geometry', JSON.stringify(geoJsonToEsriPolygon(geometry)));
    q.searchParams.set('geometryType', 'esriGeometryPolygon');
  } else {
    q.searchParams.set('geometry', `${lon},${lat}`);
    q.searchParams.set('geometryType', 'esriGeometryPoint');
  }
  q.searchParams.set('inSR', '4326');
  q.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  q.searchParams.set('outFields', outFields);
  q.searchParams.set('returnGeometry', 'false');
  q.searchParams.set('resultRecordCount', String(limit));
  const r = await fetchWithTimeout(q, {}, 20000);
  if (!r.ok) throw new Error(`Spokane County GIS returned ${r.status}`);
  const data = await r.json();
  if (data.error) throw new Error(data.error.message || 'Spokane County GIS query failed');
  return data.features || [];
}

function permitRecord(attrs = {}) {
  const number = attrValue(attrs, ['PERMITNUM','PERMIT_NO','PERMITNUMBER','PERMIT_NUMBER','RECORDNO','RECORD_NO','CASE_NO','CASENO','APPLICATIONNO']);
  const type = attrValue(attrs, ['PERMITTYPE','PERMIT_TYPE','RECORDTYPE','RECORD_TYPE','WORKTYPE','WORK_TYPE','TYPE','DESCRIPTION']);
  const status = attrValue(attrs, ['STATUS','PERMITSTATUS','PERMIT_STATUS','RECORDSTATUS','RECORD_STATUS']);
  const address = attrValue(attrs, ['ADDRESS','SITEADDRESS','SITE_ADDRESS','SITUSADDRESS','SITUS_ADDRESS','LOCATION']);
  const issuedRaw = attrValue(attrs, ['ISSUEDDATE','ISSUED_DATE','ISSUED','DATEISSUED','DATE_ISSUED']);
  const appliedRaw = attrValue(attrs, ['APPLIEDDATE','APPLIED_DATE','APPLICATIONDATE','APPLICATION_DATE','FILEDATE','FILE_DATE']);
  const description = attrValue(attrs, ['WORKDESCRIPTION','WORK_DESCRIPTION','PROJECTDESCRIPTION','PROJECT_DESCRIPTION','DESCRIPTION','COMMENTS']);
  const url = attrValue(attrs, ['URL','LINK','PERMITURL','PERMIT_URL']);
  const dateValue = v => {
    if (!v) return '';
    const n = Number(v); const d = Number.isFinite(n) ? new Date(n) : new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toISOString().slice(0,10);
  };
  return { number, type: type || 'Permit record', status: status || 'Recorded', address, issuedDate: dateValue(issuedRaw), appliedDate: dateValue(appliedRaw), description, url };
}

async function spokaneCountyIntelligence(body, profile) {
  const lat = Number(body.lat), lon = Number(body.lon);
  const geometry = body.geometry || null;
  const [zoningR, compR, ugaR, jurisdictionR, permitsR] = await Promise.allSettled([
    queryOfficialLayer(`${SPOKANE_GIS.zoningBase}/3`, { lat, lon, outFields: 'ZONECLASS,ZONEDESC,ZFILENUM,COMMENTS,URL,DevFileNum,DevURL' }),
    queryOfficialLayer(`${SPOKANE_GIS.zoningBase}/4`, { lat, lon, outFields: 'LANDUSECODE,LANDUSEDESC,COMMENTS,DevFileNum,DevURL' }),
    queryOfficialLayer(`${SPOKANE_GIS.zoningBase}/2`, { lat, lon, outFields: 'NAME,TYPE' }),
    queryOfficialLayer(`${SPOKANE_GIS.permittingBase}/0`, { lat, lon, outFields: '*' }),
    queryOfficialLayer(SPOKANE_GIS.permitsLayer, { lat, lon, geometry, outFields: '*', limit: 100 })
  ]);

  const zAttrs = zoningR.status === 'fulfilled' ? zoningR.value[0]?.attributes || {} : {};
  const cAttrs = compR.status === 'fulfilled' ? compR.value[0]?.attributes || {} : {};
  const uAttrs = ugaR.status === 'fulfilled' ? ugaR.value[0]?.attributes || {} : {};
  const jAttrs = jurisdictionR.status === 'fulfilled' ? jurisdictionR.value[0]?.attributes || {} : {};
  const zoningCode = attrValue(zAttrs, ['ZONECLASS']);
  const zoningName = attrValue(zAttrs, ['ZONEDESC']);
  const jurisdictionName = attrValue(jAttrs, ['JURISDICTION','JURIS_NAME','NAME','AGENCY','SERVICEPROVIDER','SERVICE_PROVIDER','DESCRIPTION']) || profile.jurisdiction || 'Spokane County';
  const permitHistory = permitsR.status === 'fulfilled'
    ? permitsR.value.map(f => permitRecord(f.attributes || {})).filter((x, i, arr) => (x.number || x.type || x.description) && arr.findIndex(y => `${y.number}|${y.type}|${y.address}` === `${x.number}|${x.type}|${x.address}`) === i).slice(0,50)
    : [];

  return {
    available: true,
    county: 'Spokane',
    parcelId: body.parcelId || '',
    address: body.address || '',
    jurisdiction: jurisdictionName,
    countyStatus: 'official_adapter',
    source: 'Spokane County SCOUT / Building & Planning GIS',
    sourceUrl: SPOKANE_GIS.scoutUrl,
    zoning: zoningCode ? {
      status: 'gis_match', code: zoningCode, name: zoningName, label: 'Official mapped zoning',
      note: 'Mapped directly from Spokane County SCOUT zoning. Verify allowed uses, density, setbacks and overlays with Spokane County or the applicable city.',
      url: SPOKANE_GIS.scoutUrl, sourceUrl: `${SPOKANE_GIS.zoningBase}/3`, sourceField: 'ZONECLASS',
      zoneFileNumber: attrValue(zAttrs, ['ZFILENUM']), developmentAgreement: attrValue(zAttrs, ['DevFileNum']), developmentAgreementUrl: attrValue(zAttrs, ['DevURL'])
    } : {
      status: 'no_match', code: null, name: '', label: 'No mapped zoning result',
      note: zoningR.status === 'rejected' ? `Spokane zoning service error: ${zoningR.reason?.message || 'unavailable'}` : 'The official Spokane zoning layer returned no intersecting designation for the parcel center.',
      url: SPOKANE_GIS.scoutUrl
    },
    comprehensivePlan: {
      available: Boolean(attrValue(cAttrs, ['LANDUSECODE','LANDUSEDESC'])),
      code: attrValue(cAttrs, ['LANDUSECODE']), name: attrValue(cAttrs, ['LANDUSEDESC']),
      developmentAgreement: attrValue(cAttrs, ['DevFileNum']), developmentAgreementUrl: attrValue(cAttrs, ['DevURL']),
      sourceUrl: `${SPOKANE_GIS.zoningBase}/4`
    },
    urbanGrowthArea: {
      intersects: Boolean(Object.keys(uAttrs).length), name: attrValue(uAttrs, ['NAME']), type: attrValue(uAttrs, ['TYPE']), sourceUrl: `${SPOKANE_GIS.zoningBase}/2`
    },
    permitJurisdiction: { name: jurisdictionName, attributes: jAttrs, sourceUrl: `${SPOKANE_GIS.permittingBase}/0` },
    permitHistory,
    permitHistoryStatus: permitsR.status === 'fulfilled' ? (permitHistory.length ? 'found' : 'none') : 'unavailable',
    permitHistoryError: permitsR.status === 'rejected' ? permitsR.reason?.message || 'Permit service unavailable' : '',
    agencies: profile,
    permits: permitList(profile)
  };
}

async function zoningPermits(request) {
  const body = await request.json();
  const county = String(body.county || '').replace(/\s+County$/i, '').trim();
  if (!county) return json({ error: 'County is required' }, 400);
  const profile = getZoningProfile(county);
  const hasPoint = Number.isFinite(Number(body.lat)) && Number.isFinite(Number(body.lon));
  if (/^spokane$/i.test(county) && hasPoint) {
    try {
      const result = await spokaneCountyIntelligence(body, profile);
      return json(result, 200, 'public, max-age=3600, s-maxage=86400');
    } catch (error) {
      // Fall through to the shared discovery adapter so a temporary county outage does not blank the panel.
      console.warn('Spokane official adapter failed', error);
    }
  }
  let hit = null;
  if (hasPoint) hit = await queryZoningCatalog(county, Number(body.lat), Number(body.lon), profile);
  return json({
    available: true, county, parcelId: body.parcelId || '', address: body.address || '', jurisdiction: profile.jurisdiction || `${county} County`, countyStatus: profile.status,
    zoning: hit ? {
      status: 'gis_match', code: hit.code, name: hit.name || '', label: hit.label || 'Mapped zoning',
      note: `Mapped zoning returned from ${hit.sourceTitle}. Verify permitted uses and dimensional standards with the county.`,
      url: profile.zoningMapUrl, sourceUrl: hit.sourceUrl, sourceField: hit.field
    } : {
      status: profile.status === 'configured' ? 'no_match' : 'not_configured', code: null, name: '',
      label: profile.status === 'configured' ? 'No mapped result' : 'Source not configured',
      note: profile.status === 'configured' ? `${county} County is configured, but no intersecting zoning value was returned.` : `${county} County has not received a dedicated official adapter yet.`,
      url: profile.zoningMapUrl
    }, agencies: profile, permits: permitList(profile), permitHistory: [], permitHistoryStatus: 'not_configured'
  }, 200, 'public, max-age=3600, s-maxage=86400');
}

// /api/listing-evidence moved to src/services/listing-evidence.js (routed from src/index.js).

function geometryBounds(geometry) {
  const coords=[]; const walk=v=>Array.isArray(v?.[0])?v.forEach(walk):coords.push(v); walk(geometry.coordinates);
  const xs=coords.map(p=>Number(p[0])).filter(Number.isFinite), ys=coords.map(p=>Number(p[1])).filter(Number.isFinite);
  if(!xs.length||!ys.length) throw new Error('Parcel geometry is invalid.');
  return {minLon:Math.min(...xs),maxLon:Math.max(...xs),minLat:Math.min(...ys),maxLat:Math.max(...ys)};
}
function distanceFeet(a,b){const R=20902231,p1=a.lat*Math.PI/180,p2=b.lat*Math.PI/180,dp=(b.lat-a.lat)*Math.PI/180,dl=(b.lon-a.lon)*Math.PI/180,h=Math.sin(dp/2)**2+Math.cos(p1)*Math.cos(p2)*Math.sin(dl/2)**2;return 2*R*Math.asin(Math.sqrt(h));}
async function elevationAt(lon,lat){const u=new URL('https://epqs.nationalmap.gov/v1/json');u.searchParams.set('x',lon);u.searchParams.set('y',lat);u.searchParams.set('wkid','4326');u.searchParams.set('units','Feet');u.searchParams.set('includeDate','false');const r=await fetchWithTimeout(u,{},15000);if(!r.ok)throw new Error(`USGS elevation service returned ${r.status}`);const j=await r.json(),z=Number(j.value??j.USGS_Elevation_Point_Query_Service?.Elevation_Query?.Elevation);if(!Number.isFinite(z)||z<-10000)throw new Error('USGS elevation was unavailable.');return z;}
async function soilAt(lon,lat){const point=`POINT(${lon} ${lat})`,query=`SELECT TOP 1 mu.mukey, mu.muname, c.compname, c.comppct_r, c.drainagecl, c.hydgrp, c.slope_r FROM mapunit mu INNER JOIN component c ON c.mukey=mu.mukey WHERE mu.mukey = SDA_Get_Mukey_from_intersection_with_WktWgs84('${point}') ORDER BY c.comppct_r DESC`;const r=await fetchWithTimeout('https://sdmdataaccess.sc.egov.usda.gov/Tabular/post.rest',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query,format:'JSON+COLUMNNAME'})},20000);if(!r.ok)throw new Error(`USDA soil service returned ${r.status}`);const j=await r.json(),t=j.Table;if(!Array.isArray(t)||t.length<2)throw new Error('No USDA soil map unit was returned.');const row=Object.fromEntries(t[0].map((c,i)=>[c,t[1][i]])),drainage=String(row.drainagecl||'').toLowerCase(),hyd=String(row.hydgrp||'').toUpperCase(),slope=Number(row.slope_r);let feasibility='moderate';if(/very poorly|poorly/.test(drainage)||hyd.includes('D')||(Number.isFinite(slope)&&slope>15))feasibility='limited';else if(/well drained|somewhat excessively|excessively/.test(drainage)&&!hyd.includes('D')&&(!Number.isFinite(slope)||slope<=8))feasibility='favorable';return {available:true,mapUnit:row.muname||'',component:row.compname||'',componentPct:Number(row.comppct_r)||null,drainage:row.drainagecl||'',hydrologicGroup:row.hydgrp||'',soilSlopePct:Number.isFinite(slope)?slope:null,feasibility};}
async function landAnalysis(request){const {geometry}=await request.json();if(!geometry)return json({error:'Parcel geometry is required.'},400,'no-store');const b=geometryBounds(geometry),center={lon:(b.minLon+b.maxLon)/2,lat:(b.minLat+b.maxLat)/2},points=[center,{lon:b.minLon,lat:b.minLat},{lon:b.minLon,lat:b.maxLat},{lon:b.maxLon,lat:b.minLat},{lon:b.maxLon,lat:b.maxLat},{lon:center.lon,lat:b.minLat},{lon:center.lon,lat:b.maxLat},{lon:b.minLon,lat:center.lat},{lon:b.maxLon,lat:center.lat}];const [sr,er]=await Promise.allSettled([soilAt(center.lon,center.lat),Promise.all(points.map(async p=>({...p,elevation:await elevationAt(p.lon,p.lat)})))]);let terrain={available:false};if(er.status==='fulfilled'){const samples=er.value,elev=samples.map(x=>x.elevation),reliefFt=Math.max(...elev)-Math.min(...elev),c=samples[0],grades=samples.slice(1).map(p=>Math.abs(p.elevation-c.elevation)/Math.max(distanceFeet(c,p),1)*100);terrain={available:true,gradePct:grades.reduce((a,b)=>a+b,0)/grades.length,maxGradePct:Math.max(...grades),reliefFt,sampleCount:samples.length};}else terrain={available:false,error:er.reason?.message||'Elevation unavailable'};const soil=sr.status==='fulfilled'?sr.value:{available:false,error:sr.reason?.message||'Soil data unavailable'};return json({available:soil.available||terrain.available,soil,terrain},200,'public, max-age=3600, s-maxage=2592000');}

const ARCGIS_SERVICES = {
  parcel: 'https://services.arcgis.com/jsIt88o09Q0r1j8h/arcgis/rest/services/Current_Parcels/FeatureServer/0/query',
  wells: 'https://services.arcgis.com/6lCKYNJLvwTXqrmp/ArcGIS/rest/services/WR/FeatureServer/9/query',
  utility: 'https://gis.ecology.wa.gov/serverext/rest/services/CPR/CPR/MapServer/0/query'
};

async function arcgisProxy(request) {
  const body = await request.json();
  const endpoint = ARCGIS_SERVICES[body.service];
  if (!endpoint || !body.params || typeof body.params !== 'object') return json({ error: 'Invalid ArcGIS request.' }, 400, 'no-store');
  const url = new URL(endpoint);
  for (const [key, value] of Object.entries(body.params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  const response = await fetchWithTimeout(url, {}, 25000);
  const text = await response.text();
  if (!response.ok) return json({ error: `Government data service returned ${response.status}.` }, 502, 'no-store');
  try {
    const data = JSON.parse(text);
    if (data.error) return json({ error: data.error.message || 'Government GIS query failed.' }, 502, 'no-store');
    return json(data, 200, 'public, max-age=60, s-maxage=3600');
  } catch {
    return json({ error: 'Government data service returned an invalid response.' }, 502, 'no-store');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && url.pathname === '/api/arcgis') return await arcgisProxy(request);
      if (request.method === 'POST' && url.pathname === '/api/hazards') return await hazards(request);
      if (request.method === 'POST' && url.pathname === '/api/land-analysis') return await landAnalysis(request);
      if (request.method === 'POST' && url.pathname === '/api/zoning-permits') return await zoningPermits(request);
      if (url.pathname.startsWith('/api/')) return json({ error: 'API route not found' }, 404);
      return env.ASSETS.fetch(request);
    } catch (error) {
      return json({ error: error?.message || 'Request failed' }, 502, 'no-store');
    }
  }
};
