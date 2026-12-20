(() => {
  let seq = 0;
  const text = v => String(v ?? '').trim();
  const money = v => Number.isFinite(Number(v)) ? new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0}).format(Number(v)) : '—';
  const esc = v => text(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function getLast(){ try{ if(typeof last!=='undefined'&&last?.parcel)return last; }catch(_){} return window.__acresxLast || window.last || null; }
  function parcelId(d){ return text(d?.parcelId || d?.parcel?.parcelId || d?.parcel?.properties?.PID_NUM || d?.parcel?.properties?.PARCELID || d?.parcel?.properties?.ParcelNumber || document.getElementById('parcelFact')?.textContent); }
  function address(d){ return text(d?.address || d?.parcel?.address || d?.parcel?.properties?.site_address || d?.parcel?.properties?.SITE_ADDRESS || d?.parcel?.properties?.SitusAddress || document.querySelector('.parcel-address')?.textContent); }
  function point(d){
    const p=d?.parcel||d; const lat=Number(p?.lat ?? p?.latitude ?? p?.center?.lat ?? p?.centroid?.lat); const lon=Number(p?.lon ?? p?.lng ?? p?.longitude ?? p?.center?.lon ?? p?.center?.lng ?? p?.centroid?.lon ?? p?.centroid?.lng);
    if(Number.isFinite(lat)&&Number.isFinite(lon)) return {lat,lon};
    const g=p?.geometry; if(g?.type==='Point'&&Array.isArray(g.coordinates)) return {lat:Number(g.coordinates[1]),lon:Number(g.coordinates[0])};
    return {};
  }
  function listingCard(){ return document.querySelector('.snapshot-card[data-detail="listing"]'); }
  function parts(card){
    if(!card)return {}; const value=card.querySelector('.snapshot-value'); const spans=[...card.querySelectorAll(':scope > span:not(.snapshot-icon):not(.traffic-dot):not(.chevron)')];
    return {value,status:spans[0]||null};
  }
  // No match -> the full snapshot card gives way to a one-line note under the snapshot grid
  // (most parcels have no listing). The full card stays when the RESO dataset or the web
  // listing search (last.evidence, index.html) found one.
  function addCollapseStyles(){
    if(document.getElementById('listingCollapseStyles'))return;
    const style=document.createElement('style'); style.id='listingCollapseStyles';
    style.textContent=`.snapshot-grid .snapshot-card[data-detail="listing"].listing-collapsed{display:none!important}
      @media(min-width:1251px){.snapshot-grid:has(.snapshot-card[data-detail="listing"].listing-collapsed){grid-template-columns:repeat(4,1fr)}}
      .listing-no-match-note{margin-top:10px;font-size:12px;line-height:1.45;color:#526158;display:flex;gap:6px;align-items:baseline}
      .listing-no-match-note strong{color:var(--ink);font-weight:700;white-space:nowrap}`;
    document.head.appendChild(style);
  }
  function evidence(){ try{ if(typeof last!=='undefined'&&last?.evidence)return last.evidence; }catch(_){} return getLast()?.evidence||null; }
  function evidenceFound(){ return evidence()?.status==='found'; }
  // ---- Web search listing context (/api/listing-evidence `listings`, src/services/listing-evidence.js).
  // Licensed RESO/MLS data wins when it matched; otherwise the newest, most confident public search
  // result is shown, labelled unverified. Display only: never read by the score.
  const STATUS_LABEL={active:'Active','pending':'Pending',sold:'Sold','off-market':'Off market'};
  const safeUrl=u=>/^https?:\/\//i.test(text(u))?text(u):'';
  function webPrice(l){ if(!Number.isFinite(Number(l?.price))||l.price==null)return ''; return l.priceType==='sold'?`Sold ${money(l.price)}`:l.priceType==='list'?`List ${money(l.price)}`:`${money(l.price)} (not labelled list or sold)`; }
  function webHeadline(l){ return [STATUS_LABEL[l?.status]||'',webPrice(l)].filter(Boolean).join(' · ')||'Listing result'; }
  function webFacts(l){ return [l.daysOnMarket!=null?`${l.daysOnMarket} days on market`:'',l.listDate?`Listed ${l.listDate}`:'',l.soldDate?`Sold ${l.soldDate}`:'',l.beds!=null?`${l.beds} bd`:'',l.baths!=null?`${l.baths} ba`:'',l.acres!=null?`${l.acres} ac`:''].filter(Boolean).join(' · '); }
  function webListings(ev){ return Array.isArray(ev?.listings)?ev.listings.filter(Boolean):(ev?.listing?[ev.listing]:[]); }
  function webHtml(ev){
    const list=webListings(ev).slice(0,3); if(!list.length)return '';
    const rows=list.map(l=>{ const url=safeUrl(l.url), site=l.sourceName||l.source||'source';
      const meta=[site,l.snippetDate?`result dated ${l.snippetDate}`:'',`${l.confidence||'medium'} match confidence`].filter(Boolean).join(' · ');
      return `<div class="listing-web-row"><strong>${esc(webHeadline(l))}</strong>${webFacts(l)?`<span>${esc(webFacts(l))}</span>`:''}<span class="listing-web-meta">${esc(meta)}${url?` · <a href="${esc(url)}" target="_blank" rel="noopener nofollow">Open on ${esc(site)} ↗</a>`:''}</span></div>`; }).join('');
    return `<div class="result-item listing-web" data-listing-source="web-search"><div class="result-top"><h4>Listing context (unverified)</h4><span class="badge">Public web search</span></div>${rows}<div class="notice">Source: public web search results (titles and snippets), not the listing site itself or a licensed MLS feed. Prices and status can be out of date. Not used in the buildability score; confirm with the listing agent or MLS.</div></div>`;
  }
  function addWebStyles(){
    if(document.getElementById('listingWebStyles'))return;
    const style=document.createElement('style'); style.id='listingWebStyles';
    style.textContent=`.listing-web-row{display:flex;flex-direction:column;gap:3px;padding:9px 0;border-top:1px solid var(--line,#e3e8e4);font-size:12px;line-height:1.45}
      .listing-web-row:first-of-type{border-top:0}.listing-web-row strong{font-size:13px;color:var(--ink,#18241d)}.listing-web-meta{color:#526158}.listing-web-meta a{font-weight:800;color:var(--green,#1d5d3a)}`;
    document.head.appendChild(style);
  }
  function collapse(card,result){
    const collapsed=!result?.best&&!evidenceFound();
    card.classList.toggle('listing-collapsed',collapsed);
    const grid=card.closest('.snapshot-grid'); let note=document.getElementById('listingNoMatchNote');
    if(!collapsed){ note?.remove(); return; }
    addCollapseStyles();
    if(!note&&grid){ note=document.createElement('div'); note.id='listingNoMatchNote'; note.className='listing-no-match-note'; grid.insertAdjacentElement('afterend',note); }
    if(note)note.innerHTML=`<strong>Listing context:</strong><span>${result?.configured===false?'No listing dataset is connected, so listings were not checked.':'No matching listing found in the connected listing dataset. This does not mean the property is not listed.'}</span>`;
  }
  function paint(result){
    const card=listingCard(); if(!card)return; const p=parts(card), best=result?.best;
    card.dataset.resoState=best?'matched':'unmatched';
    collapse(card,result);
    if(best){
      if(p.value)p.value.textContent=best.status || 'Listing found';
      if(p.status)p.status.textContent=`${money(best.listPrice)}${best.daysOnMarket!=null?` · ${best.daysOnMarket} DOM`:''}`;
      card.title=`RESO listing match · ${result.matchConfidence||'verified'} confidence`;
      card.dataset.listingSource='mls';
    } else if(webListings(evidence()).length){
      const l=webListings(evidence())[0];
      card.dataset.resoState='web'; card.dataset.listingSource='web-search';
      if(p.value)p.value.textContent=STATUS_LABEL[l.status]||'Listing found';
      if(p.status)p.status.textContent=[webPrice(l),`${l.sourceName||l.source||'web'} (search result, unverified)`].filter(Boolean).join(' · ');
      card.title='Public web search result, unverified. Not used in the buildability score.';
    } else {
      if(p.value)p.value.textContent='No Listing Match';
      if(p.status)p.status.textContent=result?.configured===false?'Listing source not configured':'No matching listing found in the connected listing dataset';
      card.title='This does not mean the property is not listed; no sufficiently strong match was found in the connected dataset.';
    }
  }
  function detailHtml(result){
    const best=result?.best; if(!best&&evidenceFound())return null; if(!best)return `<div class="notice"><strong>No Listing Match</strong><br>No matching listing found in the connected listing dataset. This does not mean the property is not listed; AcresX did not find a sufficiently strong match in the currently connected RESO dataset.</div>`;
    const evidence=(result.matchEvidence||[]).map(x=>x.replaceAll('_',' ')).join(', ')||'RESO record';
    return `<div class="result-item"><div class="result-top"><h4>${esc(best.address||'Listing Context')}</h4><span class="badge">${esc(best.status||'RESO')}</span></div><div class="data-grid"><div class="datum"><span>List Price</span><strong>${money(best.listPrice)}</strong></div><div class="datum"><span>Days on Market</span><strong>${best.daysOnMarket??'—'}</strong></div><div class="datum"><span>MLS / Listing ID</span><strong>${esc(best.listingId||'—')}</strong></div><div class="datum"><span>Parcel Number</span><strong>${esc(best.parcelNumber||'—')}</strong></div><div class="datum"><span>Match Confidence</span><strong>${esc(result.matchConfidence||'—')}</strong></div><div class="datum"><span>Match Evidence</span><strong>${esc(evidence)}</strong></div></div>${best.publicRemarks?`<div class="notice">${esc(best.publicRemarks)}</div>`:''}<div class="notice"><strong>Source: licensed MLS data (RESO feed).</strong> Listing data is supplied through the connected RESO dataset and remains subject to provider/MLS display rules. Verify listing details with the authorized MLS source.</div></div>`;
  }
  // RESO match -> the RESO block. No RESO match but a web search match -> index.html's listing
  // claims stay and the compact web listing block goes on top. Neither -> the no-match notice.
  function writeDetail(d){
    const box=document.querySelector('#detailCard .results-scroll'); if(!box)return;
    const html=detailHtml(d.resoListings);
    if(html!=null){ box.innerHTML=html; return; }
    const web=webHtml(evidence()); if(!web||String(box.innerHTML).includes('data-listing-source="web-search"'))return;
    addWebStyles(); box.innerHTML=web+box.innerHTML;
  }
  function wireDetails(){
    if(typeof window.renderResults!=='function'||window.renderResults.__resoWrapped)return;
    const base=window.renderResults;
    const wrapped=function(...args){ const out=base.apply(this,args); try{ const d=getLast(); if(typeof activeTab!=='undefined'&&activeTab==='listing'&&(d?.resoListings||evidenceFound())){ writeDetail(d); } }catch(_){} return out; };
    wrapped.__resoWrapped=true; window.renderResults=wrapped;
  }
  // The listing card waits for its own section (listing evidence) before showing the RESO result.
  function listingPending(){ return Boolean(window.AcresXSections?.placeholder('evidence')); }
  // A re-render rewrites the listing card: paint the answer already loaded for this search.
  function paintLoaded(){ const d=getLast(); if(d?.resoListings&&!listingPending())paint(d.resoListings); }
  async function lookup(){
    const d=getLast(); if(!d)return; const id=parcelId(d); const addr=address(d); const pt=point(d); if(!id&&!addr&&!Number.isFinite(pt.lat))return;
    // Once per search (progressive-loading.js); later calls only repaint.
    const sections=window.AcresXSections;
    if(sections&&!sections.claim('reso')){ paintLoaded(); return; }
    const searchId=sections?.searchId; const stale=()=>sections&&!sections.isCurrent(searchId);
    const mine=++seq;
    try{
      const response=await fetch('/api/reso-listings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({parcelId:id||undefined,address:addr||undefined,lat:pt.lat,lon:pt.lon})});
      const result=await response.json(); if(mine!==seq||stale())return;
      d.resoListings=result; d.listingContext=result; window.__acresxLast=d;
      sections?.settle('reso');
      if(!listingPending())paint(result);
      if(typeof activeTab!=='undefined'&&activeTab==='listing'&&document.getElementById('detailCard')?.classList.contains('show')){ writeDetail(d); }
    }catch(error){ if(mine!==seq||stale())return; const result={available:false,status:'lookup_error',error:error?.message}; d.resoListings=result; d.listingContext=result; sections?.settle('reso'); if(!listingPending())paint(result); }
  }
  function schedule(){ setTimeout(lookup,250); setTimeout(lookup,1100); }
  window.AcresXListingWeb={html:webHtml,headline:webHeadline,price:webPrice,listings:webListings};
  wireDetails();
  if(typeof window.renderSummary==='function'){
    const base=window.renderSummary;
    window.renderSummary=function(...args){ const out=base.apply(this,args); paintLoaded(); schedule(); return out; };
  }
  const dashboard=document.querySelector('.dashboard');
  if(dashboard)new MutationObserver(()=>{ if(dashboard.classList.contains('show'))schedule(); }).observe(dashboard,{attributes:true,attributeFilter:['class']});
  document.addEventListener('click',e=>{ if(e.target.closest('.snapshot-card[data-detail="listing"] .snapshot-details-btn'))setTimeout(()=>{ const d=getLast(); if(d?.resoListings||evidenceFound())writeDetail(d);},0); },true);
})();
