// Explore page (public/explore.html; docs/explore-index.md Phase 1 step 3).
// Filters (left) -> GET /api/explore/pins (every match, drawn on one canvas layer) and
// GET /api/explore/search (one page of compact cards in the results panel, right). Clicking a pin
// opens a quick summary card (GET /api/explore/parcel when the parcel is not on the current page)
// with a "More details" link to the full report in the main app, in the deep-link form of
// public/deep-link.js (/?state=..&county=..&parcel=..). Outlines come from GET
// /api/explore/shapes once the map is zoomed in.
// Not injected by maybeInjectUiPolish(); plain script, no build step.
(function (root) {
  'use strict';
  const doc = root.document;
  const PAGE = 40;
  const OUTLINE_ZOOM = 15;
  const MAX_SHAPE_IDS = 200;
  const MOBILE = '(max-width:860px)';

  // ---- Pure helpers (also used by test/explore.test.js)
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n, digits = 1) => (n === null || n === undefined || n === '' || !Number.isFinite(Number(n)) ? null : Number(n).toLocaleString('en-US', { maximumFractionDigits: digits }));
  // 0 not scored, 1 under 5.5, 2 5.5-6.9, 3 7-8.4, 4 8.5+ (low to high).
  const scoreBucket = s => (s === null || s === undefined || !Number.isFinite(Number(s)) ? 0 : s >= 8.5 ? 4 : s >= 7 ? 3 : s >= 5.5 ? 2 : 1);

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
  const LAND_TYPE_HELP = 'Improved land: a mapped distribution power line within 300 ft and road access (a road within 100 ft of the parcel line, or public road frontage); no buildings. Unknown when either is not mapped.';

  // Power line, as the index stores it (power_line_source, src/services/explore.js): a distance
  // only from a usable distribution line map; otherwise why there is none, never a fake distance.
  const POWER_UNKNOWN_WHY = {
    no_line_data: 'no line map',
    transmission_only: 'only a transmission line mapped',
    unconfirmed_osm: 'mapped line not confirmed',
    utility_map_none_within: 'no line on the utility map within 1 mile'
  };
  // { ft: '120' | null, text: 'Power 120 ft' | 'Power: unknown (no line map)' | null }
  function powerText(r) {
    const ft = fmt(r.power_line_distance_ft, 0);
    if (ft !== null) return { ft, text: `Power ${ft} ft${r.power_line_source === 'osm_mapped' ? ' (OSM)' : ''}` };
    const why = POWER_UNKNOWN_WHY[r.power_line_source];
    return { ft: null, text: why ? `Power: unknown (${why})` : null };
  }
  function landTypeChip(type) {
    const t = LAND_TYPE_LABELS[type] ? type : 'unknown';
    return `<span class="ex-chip ex-chip-${t}" title="${esc(LAND_TYPE_HELP)}">${esc(LAND_TYPE_LABELS[t])}</span>`;
  }
  // "1,234 vacant parcels match in Kootenai County." With inView, the count is the map area's.
  function statusText(total, countyName, inView = false) {
    if (!total) return inView ? 'No vacant parcels match in this map area.' : 'No vacant parcels match these filters.';
    const head = `${fmt(total, 0)} vacant parcel${total === 1 ? '' : 's'} match${total === 1 ? 'es' : ''}`;
    return inView ? `${head} in this map area.` : `${head} in ${countyName} County.`;
  }
  // Phone map bar (next to the score chips): "1,234 parcels".
  const shortCount = total => (!total ? 'No matches' : `${fmt(total, 0)} parcel${total === 1 ? '' : 's'}`);
  // "Showing 1–40 of 19,783"
  function pageText(offset, shown, total) {
    if (!total || !shown) return '';
    return `Showing ${fmt(offset + 1, 0)}–${fmt(offset + shown, 0)} of ${fmt(total, 0)}`;
  }

  // The summary card's facts, [label, text or null]; null is shown as "unknown".
  const WET = { none: 'None mapped', nearby: 'Nearby, not on the parcel', present: 'Mapped on the parcel' };
  const WATER = { served: 'Served', likely: 'Likely available', none: 'Not available' };
  function summaryFacts(r) {
    const flood = r.flood_share_pct === null || r.flood_share_pct === undefined ? null : Number(r.flood_share_pct) === 0 ? 'Not in a flood zone' : `${fmt(r.flood_share_pct, 0)}% in a flood zone`;
    const slope = [r.slope_median_pct != null ? `${fmt(r.slope_median_pct, 0)}% typical` : null, r.slope_max_pct != null ? `${fmt(r.slope_max_pct, 0)}% steepest` : null].filter(Boolean).join(', ') || null;
    const zoning = [r.zoning_code, r.zoning_name].filter(Boolean).join(' · ') || null;
    const pw = powerText(r);
    const why = POWER_UNKNOWN_WHY[r.power_line_source];
    const line = pw.ft !== null ? `${pw.ft} ft to a distribution line${r.power_line_source === 'osm_mapped' ? ' (OpenStreetMap)' : ''}` : `line distance unknown${why ? ` (${why})` : ''}`;
    const power = pw.ft === null && !r.power_provider && !why ? null : [line, r.power_provider || null].filter(Boolean).join(' · ');
    const buildable = fmt(r.buildable_acres, 2);
    const well = fmt(r.well_depth_ft, 0);
    return [
      ['Buildable', buildable === null ? null : `${buildable} ac`],
      ['Zoning', zoning],
      ['Flood', flood],
      ['Wetlands', WET[r.wetlands_category] || null],
      ['Slope', slope],
      ['Septic', r.septic_grade ? r.septic_grade.charAt(0).toUpperCase() + r.septic_grade.slice(1) : null],
      ['Well depth', well === null ? null : `about ${well} ft`],
      ['Power', power],
      ['Public water', WATER[r.public_water] || null],
      ['Nearest city', r.situs_city || null]
    ];
  }

  // ---- Map pins: one colour; past a zoom/density threshold, Zillow-style score pills.
  const PIN_COLOR = '#1f5fd1';
  const PIN_ACTIVE = '#0b2a66';
  const LABEL_ZOOM = 13;          // pills from this zoom on, however many pins are in view
  const LABEL_MIN_ZOOM = 11;      // ...and from this zoom on when the view holds few pins
  const LABEL_MAX_VISIBLE = 400;  // "few pins"
  const MAX_LABELS = 400;         // most pills drawn at once
  // Pills instead of dots? zoom is the map zoom, visible the number of pins in view.
  const labelMode = (zoom, visible) => zoom >= LABEL_ZOOM || (zoom >= LABEL_MIN_ZOOM && visible <= LABEL_MAX_VISIBLE);
  // "8.4"; null when not scored (those stay dots).
  const scoreLabel = s => (s === null || s === undefined || s === '' || !Number.isFinite(Number(s)) ? null : Number(s).toFixed(1));
  // Greedy collision skip: boxes [{x, y, w, h}] (centre and size, screen px) in priority order ->
  // indices of the boxes to draw, none overlapping (gap px apart), at most max. Uniform grid, so
  // each box is checked only against placed boxes in the cells it touches.
  function placeLabels(boxes, { max = MAX_LABELS, gap = 2, cell = 64 } = {}) {
    const grid = new Map(), placed = [];
    for (let k = 0; k < boxes.length && placed.length < max; k++) {
      const b = boxes[k];
      const x0 = b.x - b.w / 2 - gap, x1 = b.x + b.w / 2 + gap, y0 = b.y - b.h / 2 - gap, y1 = b.y + b.h / 2 + gap;
      const cx0 = Math.floor(x0 / cell), cx1 = Math.floor(x1 / cell), cy0 = Math.floor(y0 / cell), cy1 = Math.floor(y1 / cell);
      let clash = false;
      for (let cx = cx0; cx <= cx1 && !clash; cx++) {
        for (let cy = cy0; cy <= cy1 && !clash; cy++) {
          for (const o of grid.get(`${cx},${cy}`) || []) { if (x0 < o[2] && x1 > o[0] && y0 < o[3] && y1 > o[1]) { clash = true; break; } }
        }
      }
      if (clash) continue;
      const rect = [x0, y0, x1, y1];
      for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) { const key = `${cx},${cy}`; if (!grid.has(key)) grid.set(key, []); grid.get(key).push(rect); }
      placed.push(k);
    }
    return placed;
  }

  // Score badge on result cards and the summary card: one style for every score, the same blue
  // pill as the map (explore.css .ex-badge), one decimal. The rating stays in words beside it.
  function badgeHtml(r) {
    const label = scoreLabel(r?.score);
    const title = label === null ? 'Not scored' : `AcresX score ${label} of 10${r.score_rating ? ` (${r.score_rating})` : ''}`;
    return `<span class="ex-badge${label === null ? ' ex-badge-none' : ''}" title="${esc(title)}">${esc(label ?? '–')}${r?.score_provisional ? '<small>prov.</small>' : ''}</span>`;
  }
  // "Strong" etc. as a word next to the badge on result cards; '' when there is none.
  const ratingHtml = r => (scoreLabel(r?.score) !== null && r.score_rating ? `<span class="ex-rating">${esc(r.score_rating)}</span>` : '');

  // Phone quick score filter: the min_score input value -> the chip that matches it ('' = Any),
  // or null when the value is not one of the chips (set in the Filters panel, e.g. 6.5).
  const QUICK_SCORES = ['', '6', '7', '8'];
  function quickScoreKey(value) {
    const v = String(value ?? '').trim();
    if (v === '') return '';
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return QUICK_SCORES.find(k => k !== '' && Number(k) === n) ?? null;
  }

  // Phones: where to move the map so the selected pin (and its outline box, when loaded) sits in the
  // strip of map left above the bottom sheet. pt and box are container px; width and strip are the
  // strip's size. -> null (already inside, or no room), { pan: [dx, dy] } for map.panBy (no zoom
  // change), or { fit: true } when the box is bigger than the strip (fit it, zooming out only).
  function stripMove({ pt, box = null, width, strip, margin = 24 }) {
    if (!(strip >= 80) || !(width > 0)) return null;
    const b = box ? { x0: Math.min(box.x0, pt.x), y0: Math.min(box.y0, pt.y), x1: Math.max(box.x1, pt.x), y1: Math.max(box.y1, pt.y) } : { x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y };
    if (b.x1 - b.x0 > width - 2 * margin || b.y1 - b.y0 > strip - 2 * margin) return { fit: true };
    if (b.x0 >= margin && b.x1 <= width - margin && b.y0 >= margin && b.y1 <= strip - margin) return null;
    return { pan: [Math.round((b.x0 + b.x1) / 2 - width / 2) || 0, Math.round((b.y0 + b.y1) / 2 - strip / 2) || 0] };
  }

  // /api/explore/pins body -> columns (typed arrays for the canvas layer).
  function decodePins(body) {
    const fields = body?.fields || [];
    const at = name => fields.indexOf(name);
    const [iId, iLat, iLng, iScore, iLand] = ['id', 'lat', 'lng', 'score', 'land_type'].map(at);
    const rows = (body?.rows || []).filter(r => Number.isFinite(r[iLat]) && Number.isFinite(r[iLng]));
    const n = rows.length;
    const out = { n, ids: new Array(n), lat: new Float64Array(n), lng: new Float64Array(n), score: new Array(n), bucket: new Uint8Array(n), land: new Array(n) };
    rows.forEach((r, i) => {
      out.ids[i] = String(r[iId]); out.lat[i] = r[iLat]; out.lng[i] = r[iLng];
      out.score[i] = r[iScore] ?? null; out.bucket[i] = scoreBucket(r[iScore]); out.land[i] = r[iLand] || 'unknown';
    });
    return out;
  }

  root.AcresXExplore = { reportLink, powerText, unknownMessages, badgeHtml, ratingHtml, quickScoreKey, QUICK_SCORES, shortCount, stripMove, esc, landTypeChip, statusText, pageText, summaryFacts, decodePins, labelMode, scoreLabel, placeLabels, PIN_COLOR };
  if (!doc || !root.L || !doc.getElementById('map')) return;

  // ---- Page
  const L = root.L;
  const $ = id => doc.getElementById(id);
  const form = $('filters');
  const layout = $('layout');
  const isMobile = () => Boolean(root.matchMedia?.(MOBILE).matches);
  const state = {
    sort: 'score', offset: 0, total: 0, results: [], county: null, countyName: '', st: '',
    shapes: new Map(), seq: 0, pinSeq: 0, pinKey: null, filterKey: null, pins: decodePins(null),
    hover: null, selected: null, selectedLatLng: null, summaries: new Map()
  };
  const stats = root.__exploreStats = { pinsFetchMs: null, pinsDrawMs: null, lastDrawMs: null, pinCount: 0 };

  const map = L.map('map', { preferCanvas: true, zoomControl: true }).setView([47.67, -116.78], 9);
  const street = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
  const imagery = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Tiles © Esri' });
  L.control.layers({ Map: street, Imagery: imagery }, null, { position: 'topright' }).addTo(map);
  const outlines = L.geoJSON(null, { style: { color: '#1d5d3a', weight: 2, fillOpacity: 0.08 }, interactive: false }).addTo(map);
  // The selected parcel's outline, at any zoom (only that one parcel's shape is fetched).
  const selectedOutline = L.geoJSON(null, { style: { color: PIN_ACTIVE, weight: 3, opacity: 1, fillColor: PIN_COLOR, fillOpacity: 0.12 }, interactive: false }).addTo(map);
  map.createPane('exPins').style.zIndex = 450;

  // ---- One canvas for every pin. Points are projected once to Web Mercator (0..1) and scaled per
  // zoom on each draw. Zoomed out: one path of same-colour dots. Zoomed in (labelMode): score
  // pills for the best-scored pins in view that fit without overlapping, dots for the rest. Clicks
  // and hovers are hit-tested against the last draw (pills first, then dots); the canvas itself
  // takes no pointer events, so map dragging is untouched.
  const LABEL_FONT = '700 12.5px "DM Sans", system-ui, sans-serif';
  const LABEL_H = 22;
  const PinLayer = L.Layer.extend({
    initialize() { this._d = decodePins(null); this._mx = new Float64Array(0); this._my = new Float64Array(0); this._sx = new Float32Array(0); this._sy = new Float32Array(0); this._byScore = []; this._labels = []; this._widths = new Map(); this._frame = null; this._zooming = false; },
    setData(d) {
      this._d = d;
      const n = d.n;
      this._mx = new Float64Array(n); this._my = new Float64Array(n);
      this._sx = new Float32Array(n); this._sy = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const s = Math.sin(Math.max(-85.0511, Math.min(85.0511, d.lat[i])) * Math.PI / 180);
        this._mx[i] = (d.lng[i] + 180) / 360;
        this._my[i] = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
      }
      // Pill priority: best score first; unscored pins never get a pill.
      this._byScore = [];
      for (let i = 0; i < n; i++) if (scoreLabel(d.score[i]) !== null) this._byScore.push(i);
      this._byScore.sort((a, b) => d.score[b] - d.score[a]);
      this.redraw(true);
    },
    onAdd(map) {
      const c = this._canvas = L.DomUtil.create('canvas', 'ex-pins');
      c.style.pointerEvents = 'none';
      const animated = map.options.zoomAnimation && L.Browser.any3d;
      L.DomUtil.addClass(c, `leaflet-zoom-${animated ? 'animated' : 'hide'}`);
      map.getPane('exPins').appendChild(c);
      this._ctx = c.getContext('2d');
      this._reset();
    },
    onRemove() { L.DomUtil.remove(this._canvas); },
    getEvents() {
      const e = { viewreset: this._reset, moveend: this._reset, resize: this._reset, zoomstart: this._zoomStart, zoomend: this._zoomEnd };
      if (this._map.options.zoomAnimation && L.Browser.any3d) e.zoomanim = this._animateZoom;
      return e;
    },
    // While a zoom runs the canvas is CSS-scaled, which would stretch the pills: draw dots only from
    // zoomstart and the pills again from zoomend (moveend redraws). Pans never fire these.
    _zoomStart() { this._zooming = true; if (this._labels.length) this.redraw(true); },
    _zoomEnd() { this._zooming = false; this.redraw(); },
    _animateZoom(e) {
      const scale = this._map.getZoomScale(e.zoom);
      const offset = this._map._getCenterOffset(e.center)._multiplyBy(-scale).subtract(this._map._getMapPanePos());
      L.DomUtil.setTransform(this._canvas, offset, scale);
    },
    _reset() {
      const map = this._map; if (!map) return;
      const size = map.getSize();
      L.DomUtil.setPosition(this._canvas, map.containerPointToLayerPoint([0, 0]));
      const dpr = root.devicePixelRatio || 1;
      if (this._canvas.width !== Math.round(size.x * dpr) || this._canvas.height !== Math.round(size.y * dpr)) {
        this._canvas.width = Math.round(size.x * dpr); this._canvas.height = Math.round(size.y * dpr);
        this._canvas.style.width = `${size.x}px`; this._canvas.style.height = `${size.y}px`;
      }
      this.redraw(true);
    },
    radius() { const z = this._map.getZoom(); return z < 9 ? 2.4 : z < 11 ? 3.2 : z < 13 ? 4.2 : z < 15 ? 5.5 : 7; },
    redraw(now = false) {
      if (!this._map) return;
      if (now) { if (this._frame) { root.cancelAnimationFrame(this._frame); this._frame = null; } this._draw(); return; }
      if (!this._frame) this._frame = root.requestAnimationFrame(() => { this._frame = null; this._draw(); });
    },
    _labelWidth(text) {
      let w = this._widths.get(text);
      if (w === undefined) { this._ctx.font = LABEL_FONT; w = Math.ceil(this._ctx.measureText(text).width) + 16; this._widths.set(text, w); }
      return w;
    },
    _pill(x, y, w, h, fill, text) {
      const ctx = this._ctx, r = h / 2, x0 = x - w / 2, y0 = y - h / 2;
      ctx.beginPath();
      ctx.moveTo(x0 + r, y0); ctx.lineTo(x0 + w - r, y0); ctx.arc(x0 + w - r, y0 + r, r, -Math.PI / 2, Math.PI / 2);
      ctx.lineTo(x0 + r, y0 + h); ctx.arc(x0 + r, y0 + r, r, Math.PI / 2, Math.PI * 1.5); ctx.closePath();
      ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 4; ctx.shadowOffsetY = 1;
      ctx.fillStyle = fill; ctx.fill();
      ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.fillText(text, x, y + 0.5);
    },
    _dot(x, y, r, fill, ring) {
      const ctx = this._ctx;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill; ctx.fill();
      ctx.lineWidth = ring; ctx.strokeStyle = '#fff'; ctx.stroke();
    },
    _draw() {
      const t0 = root.performance?.now?.() ?? 0;
      const map = this._map, ctx = this._ctx, d = this._d;
      const size = map.getSize();
      const dpr = root.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size.x, size.y);
      const zoom = map.getZoom();
      const scale = 256 * Math.pow(2, zoom);
      // container point = projected pixel - pixel origin + map pane offset
      const origin = map.getPixelOrigin(), pane = map._getMapPanePos();
      const ox = pane.x - origin.x, oy = pane.y - origin.y;
      const r = this.radius(), pad = Math.max(r + 2, 30);
      const sx = this._sx, sy = this._sy;
      let visible = 0;
      for (let i = 0; i < d.n; i++) {
        const x = this._mx[i] * scale + ox, y = this._my[i] * scale + oy;
        if (x < -pad || y < -pad || x > size.x + pad || y > size.y + pad) { sx[i] = NaN; continue; }
        sx[i] = x; sy[i] = y; visible++;
      }
      const special = [];
      for (const id of [state.selected, state.hover]) { const i = id == null ? -1 : this.indexOf(id); if (i >= 0 && !Number.isNaN(sx[i]) && !special.includes(i)) special.push(i); }
      this._labels = [];
      const labelled = new Set();
      if (!this._zooming && labelMode(zoom, visible)) {
        // Selected and hovered pins claim their spot first, then the best scores.
        const cand = [...special.filter(i => scoreLabel(d.score[i]) !== null), ...this._byScore.filter(i => !Number.isNaN(sx[i]) && !special.includes(i))];
        const boxes = cand.map(i => ({ x: sx[i], y: sy[i], w: this._labelWidth(scoreLabel(d.score[i])), h: LABEL_H }));
        for (const k of placeLabels(boxes)) { labelled.add(cand[k]); this._labels.push({ i: cand[k], x: boxes[k].x, y: boxes[k].y, w: boxes[k].w, h: LABEL_H }); }
      }
      // Dots for everything without a pill, one path.
      const dotR = labelled.size ? Math.min(r, 4) : r;
      ctx.beginPath();
      let any = false;
      for (let i = 0; i < d.n; i++) {
        if (Number.isNaN(sx[i]) || labelled.has(i)) continue;
        ctx.moveTo(sx[i] + dotR, sy[i]); ctx.arc(sx[i], sy[i], dotR, 0, Math.PI * 2); any = true;
      }
      if (any) {
        ctx.fillStyle = PIN_COLOR; ctx.globalAlpha = 0.9; ctx.fill(); ctx.globalAlpha = 1;
        if (zoom >= 11) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.stroke(); }
      }
      // Pills, then the hovered and selected pin (dark, larger) on top.
      ctx.font = LABEL_FONT; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const l of this._labels) if (!special.includes(l.i)) this._pill(l.x, l.y, l.w, l.h, PIN_COLOR, scoreLabel(d.score[l.i]));
      for (const i of [...special].reverse()) {
        if (labelled.has(i)) { ctx.font = '800 13.5px "DM Sans", system-ui, sans-serif'; this._pill(sx[i], sy[i], this._labelWidth(scoreLabel(d.score[i])) + 6, LABEL_H + 4, PIN_ACTIVE, scoreLabel(d.score[i])); ctx.font = LABEL_FONT; }
        else this._dot(sx[i], sy[i], r + 3, PIN_ACTIVE, 2.5);
      }
      // Topmost pill first when hit-testing.
      this._labels.sort((a, b) => (special.includes(a.i) ? 1 : 0) - (special.includes(b.i) ? 1 : 0)).reverse();
      stats.lastDrawMs = (root.performance?.now?.() ?? 0) - t0;
      stats.labelCount = this._labels.length;
    },
    indexOf(id) {
      if (this._idIndex?.src !== this._d) { const m = new Map(); this._d.ids.forEach((v, i) => m.set(v, i)); this._idIndex = { src: this._d, m }; }
      const i = this._idIndex.m.get(id); return i === undefined ? -1 : i;
    },
    // The pill under a container point, else the nearest dot within the touch radius, else -1.
    hit(pt, extra = 4) {
      for (const l of this._labels) {
        if (Math.abs(pt.x - l.x) <= l.w / 2 + extra / 2 && Math.abs(pt.y - l.y) <= l.h / 2 + extra / 2) return l.i;
      }
      const r = (this._labels.length ? Math.min(this.radius(), 4) : this.radius()) + extra; let best = -1, bestD = r * r;
      const sx = this._sx, sy = this._sy;
      for (let i = 0; i < this._d.n; i++) {
        const x = sx[i]; if (Number.isNaN(x)) continue;
        const dx = x - pt.x, dy = sy[i] - pt.y, dd = dx * dx + dy * dy;
        if (dd <= bestD) { bestD = dd; best = i; }
      }
      return best;
    }
  });
  const pinLayer = new PinLayer().addTo(map);

  // ---- Formatting
  function setStatus(text, error = false, short = null) { const el = $('status'); el.textContent = text; el.className = `ex-status${error ? ' error' : ''}`; const m = $('mobileCount'); m.textContent = short ?? text.replace(/\.$/, ''); m.title = text; m.classList.toggle('error', error); }
  const linkFor = r => reportLink({ state: r.state || state.st, county: r.county || state.countyName, parcel: r.parcel_id });
  const badge = badgeHtml;
  const unk = '<span class="unk">unknown</span>';

  function cardHtml(r, i) {
    const facts = [];
    const b = fmt(r.buildable_acres, 1); facts.push(b === null ? `<span>Buildable ${unk}</span>` : `<span>${esc(b)} ac buildable</span>`);
    const slope = fmt(r.slope_max_pct, 0); facts.push(slope === null ? `<span>Slope ${unk}</span>` : `<span>${esc(slope)}% max slope</span>`);
    facts.push(r.flood_share_pct === null ? `<span>Flood ${unk}</span>` : Number(r.flood_share_pct) === 0 ? '<span>No flood zone</span>' : `<span>${esc(fmt(r.flood_share_pct, 0))}% flood zone</span>`);
    const pw = powerText(r); facts.push(pw.text === null ? `<span>Power ${unk}</span>` : `<span>${esc(pw.text)}</span>`);
    const line = [r.zoning_code ? `Zoning ${esc(r.zoning_code)}` : `Zoning ${unk}`, r.situs_city ? esc(r.situs_city) : null].filter(Boolean).join(' · ');
    return `<li class="ex-card" tabindex="0" data-i="${i}" data-id="${esc(r.parcel_id)}">
      <div class="ex-card-top">${badge(r)}${ratingHtml(r)}<span class="ex-acres">${esc(fmt(r.acres, 2) ?? '?')} ac</span>${landTypeChip(r.land_type)}</div>
      <div class="ex-card-line">${line}</div>
      <div class="ex-card-facts">${facts.join('')}</div>
      <div class="ex-card-foot"><span class="ex-pid">Parcel ${esc(r.parcel_id)}</span><a href="${esc(linkFor(r))}" target="_blank" rel="noopener">More details</a></div></li>`;
  }

  // The card starts with an aerial photo slot; mountAerial() puts the mini-map in it.
  const aerialSlot = '<div class="ex-sum-aerial" aria-label="Aerial photo of the parcel" role="img"></div>';
  function summaryHtml(r, { loading = false, error = '' } = {}) {
    const head = `${aerialSlot}<div class="ex-sum-head"><div class="ex-sum-top">${badge(r)}<span class="ex-sum-acres">${r.acres == null ? '' : `${esc(fmt(r.acres, 2))} acres`}</span>${r.land_type ? landTypeChip(r.land_type) : ''}</div>
      <div class="ex-sum-sub">Parcel ${esc(r.parcel_id)}${state.countyName ? ` · ${esc(state.countyName)} County` : ''}</div></div>`;
    if (loading || error) return `<div class="ex-sum">${head}<div class="ex-sum-body"><p class="ex-sum-loading">${esc(error || 'Loading summary…')}</p></div></div>`;
    const rating = r.score === null || r.score === undefined ? 'Not scored' : `Score ${fmt(r.score, 1)} / 10${r.score_rating ? ` · ${r.score_rating}` : ''}${r.score_provisional ? ' (provisional)' : ''}`;
    const rows = summaryFacts(r).map(([label, value]) => `<dt>${esc(label)}</dt><dd>${value === null ? unk : esc(value)}</dd>`).join('');
    return `<div class="ex-sum">${head}<div class="ex-sum-body"><div class="ex-sum-rating">${esc(rating)}</div>
      <dl class="ex-sum-grid">${rows}</dl>
      <div class="ex-sum-actions"><a class="ex-more" href="${esc(linkFor(r))}" target="_blank" rel="noopener">More details</a></div>
      <p class="ex-sum-note">Screening info from public GIS data. Verify with the responsible agency.</p></div></div>`;
  }

  // ---- Results panel
  function renderList() {
    const list = $('list');
    list.innerHTML = state.results.map(cardHtml).join('') || '<li class="ex-empty">No vacant parcels match these filters.</li>';
    const shown = pageText(state.offset, state.results.length, state.total);
    $('showing').textContent = shown;
    $('pageInfo').textContent = shown;
    $('prev').disabled = state.offset <= 0;
    $('next').disabled = state.offset + state.results.length >= state.total;
    $('scroll').scrollTop = 0;
    markCards();
  }
  function markCards() {
    doc.querySelectorAll('.ex-card').forEach(el => {
      el.classList.toggle('hover', el.dataset.id === state.hover);
      el.classList.toggle('active', el.dataset.id === state.selected);
    });
  }
  // Scroll the results panel (never the page) so a card is visible.
  function revealCard(id) {
    const el = [...doc.querySelectorAll('.ex-card')].find(c => c.dataset.id === id);
    const box = $('scroll');
    if (!el || !box) return;
    const top = el.offsetTop - box.offsetTop, bottom = top + el.offsetHeight;
    if (top < box.scrollTop) box.scrollTop = top - 8;
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight + 8;
  }
  function setHover(id) {
    if (state.hover === id) return;
    state.hover = id; markCards(); pinLayer.redraw();
  }
  function renderUnknown(counts) {
    $('unknown').innerHTML = unknownMessages(counts).map(m => `<li>${esc(m)}</li>`).join('');
  }

  // ---- Aerial photo in the summary card: a small, non-interactive Leaflet map on Esri World
  // Imagery, fitted to the parcel outline (GET /api/explore/shapes), or centred on the point with
  // a dot when there is no outline. Made when the card opens, removed when it closes; when the
  // card's content is redrawn for the same parcel (loading -> loaded) the map element is moved over.
  const IMAGERY_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  const shapeGeom = new Map(); // `${county}|${id}` -> GeoJSON geometry or null (no outline)
  let aerial = null; // { id, el, map }
  function destroyAerial() { if (aerial) { aerial.map.remove(); aerial = null; } }
  const shapePending = new Map(); // key -> in-flight promise (the aerial photo and the map outline ask at once)
  function shapeFor(county, id) {
    const key = `${county}|${id}`;
    if (shapeGeom.has(key)) return Promise.resolve(shapeGeom.get(key));
    if (shapePending.has(key)) return shapePending.get(key);
    const p = (async () => {
      try {
        const res = await fetch(`/api/explore/shapes?${new URLSearchParams({ county, ids: id })}`, { headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(String(res.status));
        const fc = await res.json();
        const g = (fc.features || []).find(f => f?.properties?.parcel_id === id)?.geometry || null;
        shapeGeom.set(key, g);
        return g;
      } catch { return null; } finally { shapePending.delete(key); }
    })();
    shapePending.set(key, p);
    return p;
  }

  // ---- Selected parcel outline on the main map: drawn once its shape is loaded, whatever the zoom;
  // removed when the card closes or another parcel is picked.
  let outlineFor = null; // `${county}|${id}` currently drawn or loading
  function clearSelectedOutline() { outlineFor = null; selectedOutline.clearLayers(); }
  async function showSelectedOutline(id) {
    const county = state.county, key = `${county}|${id}`;
    if (outlineFor === key) return;
    clearSelectedOutline();
    outlineFor = key;
    const geom = await shapeFor(county, id);
    if (outlineFor !== key || state.selected !== id || state.county !== county) return;
    if (geom) { selectedOutline.addData({ type: 'Feature', geometry: geom, properties: {} }); keepAboveSheet(); }
  }
  async function mountAerial(box, id, latlng) {
    const slot = box?.querySelector('.ex-sum-aerial');
    if (!slot) return;
    if (aerial && aerial.id === id) {
      if (aerial.el !== slot) { slot.replaceWith(aerial.el); aerial.map.invalidateSize(); }
      return;
    }
    destroyAerial();
    const m = L.map(slot, {
      zoomControl: false, attributionControl: true, dragging: false, touchZoom: false, scrollWheelZoom: false, doubleClickZoom: false,
      boxZoom: false, keyboard: false, tap: false, zoomAnimation: false, inertia: false
    });
    m.attributionControl.setPrefix(false);
    L.tileLayer(IMAGERY_URL, { maxNativeZoom: 18, maxZoom: 19, attribution: 'Imagery © Esri' }).addTo(m);
    m.setView(latlng, 16);
    const mine = aerial = { id, el: slot, map: m };
    const geom = await shapeFor(state.county, id);
    if (aerial !== mine) return;
    if (geom) {
      const outline = L.geoJSON(geom, { style: { color: '#ffd23f', weight: 3, opacity: 1, fill: false }, interactive: false }).addTo(m);
      m.fitBounds(outline.getBounds(), { padding: [18, 18], maxZoom: 18 });
    } else {
      slot.classList.add('ex-sum-aerial-point');
    }
  }

  // ---- Phones: keep the selected pin and its outline in the map strip above the bottom sheet.
  // Pans only; zooms out (never in) when the outline is taller or wider than the strip. Desktop
  // popups pan themselves (Leaflet autoPan), so nothing happens there.
  let sheetWait = false, mapZooming = false;
  map.on('zoomstart', () => { mapZooming = true; });
  map.on('zoomend', () => { mapZooming = false; });
  function keepAboveSheet() {
    const sheet = $('sheet');
    if (!isMobile() || sheet.hidden || !state.selected || !state.selectedLatLng) return;
    // A zoom still animating (e.g. a list card's setView) would re-centre the map over a pan: wait for it.
    if (mapZooming) { if (!sheetWait) { sheetWait = true; map.once('zoomend', () => { sheetWait = false; keepAboveSheet(); }); } return; }
    const rect = map.getContainer().getBoundingClientRect();
    const strip = Math.min(rect.height, sheet.getBoundingClientRect().top - rect.top);
    const ll = state.selectedLatLng;
    const pt = map.latLngToContainerPoint(ll);
    const hasOutline = selectedOutline.getLayers().length > 0;
    let box = null;
    if (hasOutline) {
      const b = selectedOutline.getBounds(), a = map.latLngToContainerPoint(b.getNorthWest()), c = map.latLngToContainerPoint(b.getSouthEast());
      box = { x0: Math.min(a.x, c.x), y0: Math.min(a.y, c.y), x1: Math.max(a.x, c.x), y1: Math.max(a.y, c.y) };
    }
    const move = stripMove({ pt, box, width: rect.width, strip });
    if (!move) return;
    if (move.fit && hasOutline) {
      map.fitBounds(selectedOutline.getBounds().extend(ll), { paddingTopLeft: [24, 24], paddingBottomRight: [24, rect.height - strip + 24], maxZoom: map.getZoom(), animate: true });
    } else if (move.pan) map.panBy(move.pan, { animate: true });
  }

  // ---- Summary card
  let popup = null, switching = false;
  function closeSummary() {
    state.selected = null; state.selectedLatLng = null; markCards(); pinLayer.redraw();
    clearSelectedOutline();
    destroyAerial();
    $('sheet').hidden = true; $('sheet').innerHTML = '';
    if (popup && map.hasLayer(popup)) map.closePopup(popup);
  }
  function showSummaryContent(latlng, html, id) {
    // Keep the aerial map's element out of the content being replaced, so it can be moved over.
    if (aerial && aerial.id === id) aerial.el.remove();
    if (isMobile()) {
      const sheet = $('sheet');
      sheet.innerHTML = `<button type="button" class="ex-sheet-close" aria-label="Close summary">&times;</button>${html}`;
      sheet.hidden = false;
      sheet.querySelector('.ex-sheet-close').addEventListener('click', closeSummary);
      mountAerial(sheet, id, latlng);
      keepAboveSheet();
      return;
    }
    if (!popup) {
      popup = L.popup({ className: 'ex-pop', maxWidth: 320, minWidth: 300, autoPanPaddingTopLeft: [60, 60], autoPanPaddingBottomRight: [20, 20], offset: [0, -4] });
      popup.on('remove', () => { destroyAerial(); if (!switching && state.selected) { state.selected = null; markCards(); pinLayer.redraw(); clearSelectedOutline(); } });
    }
    if (map.hasLayer(popup) && popup.getLatLng()?.equals(latlng)) { popup.setContent(html); mountAerial(popup.getElement(), id, latlng); return; }
    // Reopen (not move) so Leaflet pans the new card into view; keep the selection meanwhile.
    switching = true;
    if (map.hasLayer(popup)) map.closePopup(popup);
    switching = false;
    popup.setLatLng(latlng).setContent(html).openOn(map);
    mountAerial(popup.getElement(), id, latlng);
  }
  async function openSummary(id) {
    const i = pinLayer.indexOf(id);
    const fromPage = state.results.find(r => r.parcel_id === id);
    const latlng = fromPage ? L.latLng(fromPage.lat, fromPage.lng) : i >= 0 ? L.latLng(state.pins.lat[i], state.pins.lng[i]) : null;
    if (!latlng) return;
    state.selected = id; state.selectedLatLng = latlng; markCards(); pinLayer.redraw(); revealCard(id);
    showSelectedOutline(id);
    const county = state.county;
    let row = fromPage || state.summaries.get(`${county}|${id}`);
    if (!row) {
      const stub = { parcel_id: id, score: i >= 0 ? state.pins.score[i] : null, land_type: i >= 0 ? state.pins.land[i] : null };
      showSummaryContent(latlng, summaryHtml(stub, { loading: true }), id);
      try {
        const res = await fetch(`/api/explore/parcel?${new URLSearchParams({ county, id })}`, { headers: { Accept: 'application/json' } });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Summary failed (${res.status})`);
        row = body.result;
        state.summaries.set(`${county}|${id}`, row);
      } catch (error) {
        if (state.selected === id) showSummaryContent(latlng, summaryHtml(stub, { error: error.message || 'Summary unavailable.' }), id);
        return;
      }
      if (state.selected !== id || county !== state.county) return;
    }
    showSummaryContent(latlng, summaryHtml(row), id);
    loadOutlines([id]);
  }

  // ---- Requests
  function filterParams() {
    const data = new FormData(form);
    const p = new URLSearchParams();
    for (const [k, v] of data.entries()) { const s = String(v).trim(); if (s !== '' && s !== 'any') p.set(k, s); }
    if (!p.get('max_slope')) p.delete('slope_stat');
    return p;
  }
  function listQuery() {
    const p = filterParams();
    if ($('inView').checked) {
      const b = map.getBounds();
      const c = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      p.set('bbox', [c(b.getSouth(), -90, 90), c(b.getWest(), -180, 180), c(b.getNorth(), -90, 90), c(b.getEast(), -180, 180)].map(n => n.toFixed(6)).join(','));
    }
    p.set('sort', state.sort);
    p.set('limit', String(PAGE));
    if (state.offset) p.set('offset', String(state.offset));
    return p.toString();
  }
  function updateFilterCount() {
    const p = filterParams(); p.delete('county'); p.delete('slope_stat');
    const n = [...p.keys()].length;
    $('filterCount').textContent = n ? String(n) : '';
  }

  async function search() {
    const seq = ++state.seq;
    setStatus('Searching…');
    let body;
    try {
      const res = await fetch(`/api/explore/search?${listQuery()}`, { headers: { Accept: 'application/json' } });
      body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Search failed (${res.status})`);
    } catch (error) {
      if (seq === state.seq) setStatus(error.message || 'Search failed.', true);
      return;
    }
    if (seq !== state.seq) return;
    Object.assign(state, { total: body.total || 0, results: body.results || [], county: body.county, countyName: body.countyName || '', st: body.state || '' });
    state.shapes.clear(); outlines.clearLayers();
    setStatus(statusText(state.total, state.countyName, $('inView').checked), false, shortCount(state.total));
    $('filtersDone').textContent = state.total ? `Show ${fmt(state.total, 0)} results` : 'Show results';
    if (state.countyName) { $('pageTitle').textContent = `Vacant land in ${state.countyName} County`; doc.title = `AcresX Explore: vacant land in ${state.countyName} County`; }
    renderUnknown(body.unknownCounts);
    renderList();
    loadOutlines();
  }

  // Every match for the map (not the bbox: "Search as I move" limits the list, not the pins).
  async function loadPins({ fit = false } = {}) {
    const p = filterParams();
    const key = p.toString();
    if (key === state.pinKey && !fit) return;
    state.pinKey = key;
    const seq = ++state.pinSeq;
    $('mapNote').textContent = 'Loading parcels…';
    const t0 = root.performance.now();
    let body;
    try {
      const res = await fetch(`/api/explore/pins?${key}`, { headers: { Accept: 'application/json' } });
      body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Map pins failed (${res.status})`);
    } catch (error) {
      if (seq === state.pinSeq) { $('mapNote').textContent = error.message || 'Map pins unavailable.'; state.pinKey = null; }
      return;
    }
    if (seq !== state.pinSeq) return;
    const t1 = root.performance.now();
    state.pins = decodePins(body);
    pinLayer.setData(state.pins);
    const t2 = root.performance.now();
    Object.assign(stats, { pinsFetchMs: Math.round(t1 - t0), pinsDrawMs: Math.round(t2 - t1), pinCount: state.pins.n });
    $('mapNote').textContent = body.capped ? `Map shows the ${fmt(state.pins.n, 0)} highest-scored of ${fmt(body.total, 0)} matches.` : '';
    if (state.selected && pinLayer.indexOf(state.selected) < 0) closeSummary();
    if (fit && state.pins.n) {
      let s = 90, w = 180, n = -90, e = -180;
      for (let i = 0; i < state.pins.n; i++) { const a = state.pins.lat[i], o = state.pins.lng[i]; if (a < s) s = a; if (a > n) n = a; if (o < w) w = o; if (o > e) e = o; }
      map.fitBounds([[s, w], [n, e]], { padding: [20, 20], maxZoom: 15 });
    }
  }

  async function loadOutlines(extra = []) {
    if (map.getZoom() < OUTLINE_ZOOM || !state.county) return;
    const bounds = map.getBounds().pad(0.2);
    const ids = [...new Set([...extra, ...state.results.filter(r => bounds.contains([r.lat, r.lng])).map(r => r.parcel_id)])]
      .filter(id => !state.shapes.has(id)).slice(0, MAX_SHAPE_IDS);
    if (!ids.length) return;
    ids.forEach(id => state.shapes.set(id, true));
    const county = state.county;
    try {
      const res = await fetch(`/api/explore/shapes?${new URLSearchParams({ county, ids: ids.join(',') })}`);
      if (!res.ok) throw new Error(String(res.status));
      const fc = await res.json();
      const got = new Map((fc.features || []).map(f => [f?.properties?.parcel_id, f.geometry]));
      ids.forEach(id => { if (!shapeGeom.has(`${county}|${id}`)) shapeGeom.set(`${county}|${id}`, got.get(id) || null); });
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

  // Phone quick score chips <-> the Filters panel's min_score input (one filter, two controls).
  const minScoreInput = form.elements.namedItem('min_score');
  const quickChips = [...$('quickScore').querySelectorAll('button[data-score]')];
  function syncQuickScore() {
    const key = quickScoreKey(minScoreInput.value);
    quickChips.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.score === key)));
  }
  function setMinScore(value) {
    minScoreInput.value = value;
    syncQuickScore();
    clearTimeout(filterTimer);
    refresh();
  }
  quickChips.forEach(b => b.addEventListener('click', () => setMinScore(b.dataset.score)));

  // Any filter change: pins and the first page of the list again.
  function refresh({ fit = false } = {}) {
    syncQuickScore();
    state.filterKey = filterParams().toString();
    state.offset = 0;
    updateFilterCount();
    closeSummary();
    loadPins({ fit });
    search();
  }

  // ---- Events
  let filterTimer = null;
  // Only when a filter value really changed (a number input fires input and then change on blur).
  const refreshSoon = (ms = 350) => { clearTimeout(filterTimer); filterTimer = setTimeout(() => { if (filterParams().toString() !== state.filterKey) refresh(); }, ms); };
  form.addEventListener('submit', e => { e.preventDefault(); clearTimeout(filterTimer); refresh(); });
  form.addEventListener('change', e => { if (e.target.id === 'county') return; refreshSoon(150); });
  form.addEventListener('input', e => { if (e.target === minScoreInput) syncQuickScore(); if (e.target.matches('input[type="number"]')) refreshSoon(700); });
  $('county').addEventListener('change', () => { $('inView').checked = false; state.summaries.clear(); clearTimeout(filterTimer); refresh({ fit: true }); });
  $('reset').addEventListener('click', () => { const c = $('county').value; form.reset(); $('county').value = c; clearTimeout(filterTimer); refresh(); });
  $('sort').addEventListener('change', () => { state.sort = $('sort').value; state.offset = 0; search(); });
  $('prev').addEventListener('click', () => { state.offset = Math.max(0, state.offset - PAGE); search(); });
  $('next').addEventListener('click', () => { state.offset += PAGE; search(); });
  $('inView').addEventListener('change', () => { state.offset = 0; search(); });

  let moveTimer = null;
  map.on('moveend', () => {
    loadOutlines(state.selected ? [state.selected] : []);
    if ($('inView').checked) { clearTimeout(moveTimer); moveTimer = setTimeout(() => { state.offset = 0; search(); }, 400); }
  });

  // Pins: hover highlights the card, click opens the summary.
  let moveFrame = null, lastPt = null;
  map.on('mousemove', e => {
    lastPt = e.containerPoint;
    if (moveFrame) return;
    moveFrame = root.requestAnimationFrame(() => {
      moveFrame = null;
      const i = pinLayer.hit(lastPt, 2);
      map.getContainer().style.cursor = i >= 0 ? 'pointer' : '';
      setHover(i >= 0 ? state.pins.ids[i] : null);
    });
  });
  map.on('mouseout', () => { map.getContainer().style.cursor = ''; setHover(null); });
  map.on('click', e => {
    const i = pinLayer.hit(e.containerPoint, isMobile() ? 8 : 4);
    if (i >= 0) openSummary(state.pins.ids[i]);
    else if (isMobile()) closeSummary();
  });
  map.on('zoomend', () => pinLayer.redraw());

  // Cards: hover highlights the pin, click opens the summary on the map.
  const cardOf = e => (e.target.closest('a') ? null : e.target.closest('.ex-card'));
  $('list').addEventListener('mouseover', e => { const c = e.target.closest('.ex-card'); setHover(c ? c.dataset.id : null); });
  $('list').addEventListener('mouseleave', () => setHover(null));
  function pickCard(card) {
    const r = state.results[Number(card.dataset.i)]; if (!r) return;
    // Phones: size the map for the map view now, so a later invalidateSize does not fire a moveend
    // in the middle of the zoom below (which opened the card early and undid its pan).
    if (isMobile()) { setView('map'); map.invalidateSize(); }
    const ll = L.latLng(r.lat, r.lng);
    // Open the card once the map has settled, so the popup pans fully into view.
    if (!map.getBounds().pad(-0.1).contains(ll) || map.getZoom() < 12) {
      state.selected = r.parcel_id; markCards();
      map.once('moveend', () => openSummary(r.parcel_id));
      map.setView(ll, Math.max(map.getZoom(), 14));
    } else openSummary(r.parcel_id);
  }
  $('list').addEventListener('click', e => { const c = cardOf(e); if (c) pickCard(c); });
  $('list').addEventListener('keydown', e => { if (e.key !== 'Enter') return; const c = cardOf(e); if (c) pickCard(c); });

  // Phones: Map / List toggle and the Filters slide-over.
  function setView(view) {
    layout.dataset.view = view;
    $('viewToggle').textContent = view === 'map' ? 'List' : 'Map';
    if (view === 'map') setTimeout(() => map.invalidateSize(), 0);
    else { destroyAerial(); $('sheet').hidden = true; }
  }
  $('viewToggle').addEventListener('click', () => setView(layout.dataset.view === 'map' ? 'list' : 'map'));
  function setFilters(open) {
    $('filtersBox').classList.toggle('open', open);
    $('backdrop').hidden = !open;
    $('filtersOpen').setAttribute('aria-expanded', String(open));
  }
  $('filtersOpen').addEventListener('click', () => setFilters(true));
  $('filtersClose').addEventListener('click', () => setFilters(false));
  $('filtersDone').addEventListener('click', () => setFilters(false));
  $('backdrop').addEventListener('click', () => setFilters(false));
  doc.addEventListener('keydown', e => { if (e.key === 'Escape') { setFilters(false); if (!$('sheet').hidden) closeSummary(); } });
  root.matchMedia?.(MOBILE).addEventListener?.('change', () => { closeSummary(); setFilters(false); setView('map'); });

  loadMeta().then(() => refresh({ fit: true }));
})(typeof window !== 'undefined' ? window : globalThis);
