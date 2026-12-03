// Explore page (public/explore.html; docs/explore-index.md Phase 1 step 3).
// Filters -> GET /api/explore/search -> score-colored pins + a sortable list. Outlines come from
// GET /api/explore/shapes once the map is zoomed in. Each result links to the full report in the
// main app with the deep-link form of public/deep-link.js (/?state=..&county=..&parcel=..).
// Not injected by maybeInjectUiPolish(); plain script, no build step.
(function (root) {
  'use strict';
  const doc = root.document;
  const PAGE = 200;
  const OUTLINE_ZOOM = 15;
  const MAX_SHAPE_IDS = 200;

  // ---- Pure helpers (also used by test/explore.test.js)
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n, digits = 1) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? null : Number(n).toLocaleString('en-US', { maximumFractionDigits: digits }));
  const scoreColor = s => (s === null || s === undefined ? '#8a948e' : s >= 8.5 ? '#2f8a58' : s >= 7 ? '#7aa63a' : s >= 5.5 ? '#d08b25' : '#bd4b42');

  // Same form as AcresXDeepLink.link() in public/deep-link.js.
  function reportLink({ state, county, parcel }) {
    const p = new URLSearchParams();
    p.set('state', state); p.set('county', county); p.set('parcel', parcel);
    return `/?${p.toString()}`;
  }

  const UNKNOWN_LABELS = {
    buildable: ['has no buildable-area measurement', 'have no buildable-area measurement'],
    score: ['is not scored', 'are not scored'],
    slope: ['has no slope data', 'have no slope data'],
    flood: ['has no flood data', 'have no flood data'],
    wetlands: ['has no wetlands data', 'have no wetlands data'],
    home_allowed: ['has no zoning rule for homes', 'have no zoning rule for homes'],
    manufactured_home_allowed: ['has no zoning rule for manufactured homes', 'have no zoning rule for manufactured homes'],
    land_type: ['has an unknown land type (no power line or road data)', 'have an unknown land type (no power line or road data)'],
    public_water: ['has no public water data', 'have no public water data'],
    public_sewer: ['has no public sewer data', 'have no public sewer data'],
    power_line: ['has no power line distance', 'have no power line distance']
  };
  // unknownCounts -> ["312 more parcels have no flood data and were left out.", ...]
  // improved is the always-on vacant-land rule, worded on its own.
  function unknownMessages(counts) {
    return Object.entries(counts || {}).filter(([, n]) => Number(n) > 0).map(([key, n]) => {
      if (key === 'improved') return Number(n) === 1 ? '1 parcel with unknown building status was left out.' : `${fmt(n, 0)} parcels with unknown building status were left out.`;
      const [one, many] = UNKNOWN_LABELS[key] || ['has no data for this filter', 'have no data for this filter'];
      return Number(n) === 1 ? `1 more parcel ${one} and was left out.` : `${fmt(n, 0)} more parcels ${many} and were left out.`;
    });
  }

  const LAND_TYPE_LABELS = { raw: 'Raw land', improved: 'Improved land', unknown: 'Land type unknown' };
  const LAND_TYPE_HELP = 'Improved land: power within 300 ft and road access; no buildings.';
  function landTypeChip(type) {
    const t = LAND_TYPE_LABELS[type] ? type : 'unknown';
    return `<span class="ex-chip ex-chip-${t}" title="${esc(LAND_TYPE_HELP)}">${esc(LAND_TYPE_LABELS[t])}</span>`;
  }
  // "1,234 vacant parcels match in Kootenai County."
  function statusText(total, countyName) {
    if (!total) return 'No vacant parcels match these filters.';
    return `${fmt(total, 0)} vacant parcel${total === 1 ? '' : 's'} match${total === 1 ? 'es' : ''} in ${countyName} County.`;
  }

  root.AcresXExplore = { reportLink, unknownMessages, scoreColor, esc, landTypeChip, statusText };
  if (!doc || !root.L || !doc.getElementById('map')) return;

  // ---- Page
  const L = root.L;
  const $ = id => doc.getElementById(id);
  const form = $('filters');
  const state = { sort: 'score', offset: 0, total: 0, results: [], county: null, countyName: '', st: '', shapes: new Map(), seq: 0 };

  const map = L.map('map', { preferCanvas: true }).setView([47.67, -116.78], 9);
  const street = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
  const imagery = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Tiles © Esri' });
  L.control.layers({ Map: street, Imagery: imagery }, null, { position: 'topright' }).addTo(map);
  const pins = L.layerGroup().addTo(map);
  const outlines = L.geoJSON(null, { style: { color: '#1d5d3a', weight: 2, fillOpacity: 0.08 } }).addTo(map);
  const markers = new Map();

  function setStatus(text, error = false) { const el = $('status'); el.textContent = text; el.className = `ex-status${error ? ' error' : ''}`; }

  function fact(label, value, unit = '') { return value === null ? `<span class="unk">${esc(label)}: unknown</span>` : `<span>${esc(label)}: ${esc(value)}${unit}</span>`; }
  function factsHtml(r) {
    const flood = r.flood_share_pct === null ? null : Number(r.flood_share_pct) === 0 ? 'none' : `${fmt(r.flood_share_pct, 0)}%`;
    const water = r.public_water && r.public_water !== 'unavailable' ? r.public_water : null;
    return [
      fact('Buildable', fmt(r.buildable_acres, 1), ' ac'),
      fact('Zoning', r.zoning_code || null),
      fact('Flood zone', flood),
      fact('Wetlands', r.wetlands_category && r.wetlands_category !== 'unmeasured' ? r.wetlands_category : null),
      fact('Max slope', fmt(r.slope_max_pct, 0), '%'),
      fact('Septic', r.septic_grade || null),
      fact('Well depth', fmt(r.well_depth_ft, 0), ' ft'),
      fact('Public water', water),
      fact('Power line', fmt(r.power_line_distance_ft, 0), ' ft')
    ].join('');
  }
  const linkFor = r => reportLink({ state: r.state || state.st, county: r.county || state.countyName, parcel: r.parcel_id });
  const scoreText = r => (r.score === null ? '–' : fmt(r.score, 1));
  const place = r => [r.situs_city, `${fmt(r.acres, 2)} ac`, r.zoning_name].filter(Boolean).join(' · ');

  function popupHtml(r) {
    return `<div class="ex-popup"><h4>${esc(r.parcel_id)}</h4><p>${esc(place(r))}</p><p>${landTypeChip(r.land_type)}</p><p>Score: <b>${esc(scoreText(r))}</b> ${esc(r.score_rating || '')}${r.score_provisional ? ' (provisional)' : ''}</p>${r.layers_missing ? `<p>Not checked: ${esc(r.layers_missing.replace(/,/g, ', '))}</p>` : ''}<p><a href="${esc(linkFor(r))}" target="_blank" rel="noopener">Open full report</a></p></div>`;
  }

  function renderList() {
    const list = $('list');
    list.innerHTML = state.results.map((r, i) => `<li class="ex-item" tabindex="0" data-i="${i}">
      <div class="ex-score" style="background:${scoreColor(r.score)}">${esc(scoreText(r))}${r.score_provisional ? '<small>prov.</small>' : ''}</div>
      <div><h3>${esc(r.parcel_id)} ${landTypeChip(r.land_type)}</h3><div class="ex-meta">${esc(place(r))}${r.layers_missing ? ` · not checked: ${esc(r.layers_missing.replace(/,/g, ', '))}` : ''}</div>
      <div class="ex-facts">${factsHtml(r)}</div>
      <a href="${esc(linkFor(r))}" target="_blank" rel="noopener">Open full report</a></div></li>`).join('') || '<li class="ex-meta">No vacant parcels match these filters.</li>';
    $('pageInfo').textContent = state.total ? `${fmt(state.offset + 1, 0)}-${fmt(state.offset + state.results.length, 0)} of ${fmt(state.total, 0)}` : '';
    $('prev').disabled = state.offset <= 0;
    $('next').disabled = state.offset + state.results.length >= state.total;
  }

  function focusResult(i, openPopup = true) {
    const r = state.results[i]; if (!r) return;
    doc.querySelectorAll('.ex-item.active').forEach(el => el.classList.remove('active'));
    doc.querySelector(`.ex-item[data-i="${i}"]`)?.classList.add('active');
    map.setView([r.lat, r.lng], Math.max(map.getZoom(), OUTLINE_ZOOM));
    if (openPopup) markers.get(r.parcel_id)?.openPopup();
  }

  function renderPins(fit) {
    pins.clearLayers(); markers.clear();
    const pts = [];
    state.results.forEach((r, i) => {
      if (!Number.isFinite(r.lat) || !Number.isFinite(r.lng)) return;
      const m = L.circleMarker([r.lat, r.lng], { radius: 7, weight: 1.5, color: '#fff', fillColor: scoreColor(r.score), fillOpacity: 0.95 }).bindPopup(popupHtml(r));
      m.on('click', () => doc.querySelector(`.ex-item[data-i="${i}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
      m.addTo(pins); markers.set(r.parcel_id, m); pts.push([r.lat, r.lng]);
    });
    if (fit && pts.length) map.fitBounds(pts, { padding: [24, 24], maxZoom: 15 });
  }

  function renderUnknown(counts) {
    $('unknown').innerHTML = unknownMessages(counts).map(m => `<li>${esc(m)}</li>`).join('');
  }

  function queryString() {
    const data = new FormData(form);
    const p = new URLSearchParams();
    for (const [k, v] of data.entries()) { if (k === 'in_view') continue; const s = String(v).trim(); if (s !== '' && s !== 'any') p.set(k, s); }
    if (!p.get('max_slope')) p.delete('slope_stat');
    if ($('inView').checked) {
      const b = map.getBounds();
      p.set('bbox', [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map(n => n.toFixed(6)).join(','));
    }
    p.set('sort', state.sort);
    p.set('limit', String(PAGE));
    if (state.offset) p.set('offset', String(state.offset));
    return p.toString();
  }

  async function search({ fit = true } = {}) {
    const seq = ++state.seq;
    setStatus('Searching…');
    let body;
    try {
      const res = await fetch(`/api/explore/search?${queryString()}`, { headers: { Accept: 'application/json' } });
      body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Search failed (${res.status})`);
    } catch (error) {
      if (seq === state.seq) setStatus(error.message || 'Search failed.', true);
      return;
    }
    if (seq !== state.seq) return;
    Object.assign(state, { total: body.total || 0, results: body.results || [], county: body.county, countyName: body.countyName || '', st: body.state || '' });
    state.shapes.clear(); outlines.clearLayers();
    setStatus(statusText(state.total, state.countyName));
    if (state.countyName) { $('pageTitle').textContent = `Vacant land in ${state.countyName} County`; doc.title = `AcresX Explore: vacant land in ${state.countyName} County`; }
    renderUnknown(body.unknownCounts);
    renderList();
    renderPins(fit && !$('inView').checked);
    loadOutlines();
  }

  async function loadOutlines() {
    if (map.getZoom() < OUTLINE_ZOOM || !state.county) return;
    const bounds = map.getBounds().pad(0.2);
    const ids = state.results.filter(r => !state.shapes.has(r.parcel_id) && bounds.contains([r.lat, r.lng])).map(r => r.parcel_id).slice(0, MAX_SHAPE_IDS);
    if (!ids.length) return;
    ids.forEach(id => state.shapes.set(id, true));
    const county = state.county;
    try {
      const res = await fetch(`/api/explore/shapes?${new URLSearchParams({ county, ids: ids.join(',') })}`);
      if (!res.ok) throw new Error(String(res.status));
      const fc = await res.json();
      if (county === state.county) outlines.addData(fc);
    } catch { ids.forEach(id => state.shapes.delete(id)); }
  }

  async function loadMeta() {
    const select = $('county');
    try {
      const res = await fetch('/api/explore/meta');
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Index unavailable');
      select.innerHTML = (body.counties || []).map(c => `<option value="${esc(c.key)}">${esc(c.name)}, ${esc(c.state || '')} (${fmt(c.parcels, 0)} parcels${c.lastRunAt ? `, updated ${esc(String(c.lastRunAt).slice(0, 10))}` : ''})</option>`).join('');
      if (body.defaultCounty) select.value = body.defaultCounty;
    } catch (error) {
      select.innerHTML = '<option value="">Default county</option>';
      setStatus(error.message || 'The parcel index is unavailable right now.', true);
    }
  }

  let moveTimer = null;
  map.on('moveend', () => {
    loadOutlines();
    if ($('inView').checked) { clearTimeout(moveTimer); moveTimer = setTimeout(() => { state.offset = 0; search({ fit: false }); }, 500); }
  });
  form.addEventListener('submit', e => { e.preventDefault(); state.offset = 0; search(); if (root.matchMedia?.('(max-width:860px)').matches) $('filtersBox').open = false; });
  $('reset').addEventListener('click', () => { const c = $('county').value; form.reset(); $('county').value = c; state.offset = 0; search(); });
  $('county').addEventListener('change', () => { $('inView').checked = false; state.offset = 0; search(); });
  $('prev').addEventListener('click', () => { state.offset = Math.max(0, state.offset - PAGE); search({ fit: false }); });
  $('next').addEventListener('click', () => { state.offset += PAGE; search({ fit: false }); });
  doc.querySelectorAll('.ex-sort button').forEach(b => b.addEventListener('click', () => {
    state.sort = b.dataset.sort; state.offset = 0;
    doc.querySelectorAll('.ex-sort button').forEach(x => x.classList.toggle('active', x === b));
    search({ fit: false });
  }));
  $('list').addEventListener('click', e => { if (e.target.closest('a')) return; const li = e.target.closest('.ex-item'); if (li) focusResult(Number(li.dataset.i)); });
  $('list').addEventListener('keydown', e => { if (e.key !== 'Enter' || e.target.closest('a')) return; const li = e.target.closest('.ex-item'); if (li) focusResult(Number(li.dataset.i)); });

  loadMeta().then(() => search());
})(typeof window !== 'undefined' ? window : globalThis);
