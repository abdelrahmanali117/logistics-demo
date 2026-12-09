import * as maplibregl from '/vendor/maplibre/maplibre-gl.mjs';

// Fleet planner UI. Talks to the Node API; MongoDB, OSRM and VROOM sit behind it.
const $ = (sel) => document.querySelector(sel);
const fmt = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
const fmt2 = new Intl.NumberFormat('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clock = (min) => new Date(Date.now() + min * 60000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const TYPE_LABEL = { motorbike: 'Motorbike', van: 'Van', light_truck: 'Light truck', medium_truck: 'Medium truck', heavy_truck: 'Heavy truck', trailer: 'Trailer' };
const LETTERS = 'ABCDEFGHIJ';
const STATUS_LABEL = { available: 'Available', on_route: 'On a route', maintenance: 'Maintenance' };

const state = {
  data: null,
  loadError: null,
  selected: new Set(),
  suggestion: null,
  optionIndex: 0,
  focusPlan: null,
  nearMode: false,
  tab: 'queue',
  hub: ''
};

// ---------- URL state ----------
function readUrl() {
  const p = new URLSearchParams(location.search);
  state.tab = ['queue', 'routes', 'fleet'].includes(p.get('tab')) ? p.get('tab') : 'queue';
  state.hub = p.get('hub') || '';
}
function writeUrl() {
  const p = new URLSearchParams();
  if (state.tab !== 'queue') p.set('tab', state.tab);
  if (state.hub) p.set('hub', state.hub);
  const q = p.toString();
  history.replaceState(null, '', q ? `?${q}` : location.pathname);
}

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

let toastTimer;
function toast(msg, kind = 'info') {
  const t = $('#toast');
  t.textContent = msg;
  t.dataset.kind = kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4200);
}

// ---------- colours from tokens (MapLibre needs rgb) ----------
const colorCache = {};
function tokenColor(name) {
  if (colorCache[name]) return colorCache[name];
  const c = document.createElement('canvas');
  c.width = c.height = 1;
  const x = c.getContext('2d');
  x.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  x.fillRect(0, 0, 1, 1);
  const [r, g, b] = x.getImageData(0, 0, 1, 1).data;
  return (colorCache[name] = `rgb(${r}, ${g}, ${b})`);
}

// ---------- map ----------
let map;
const markers = { base: [], drops: [], stops: [], probe: null };
const TILE_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const blankStyle = () => ({ version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': tokenColor('--color-paper-2') } }] });
const emptyFC = { type: 'FeatureCollection', features: [] };

function initMap() {
  map = new maplibregl.Map({
    container: 'map',
    style: TILE_STYLE,
    center: [55.24, 25.12],
    zoom: 9.6,
    attributionControl: { compact: false, customAttribution: 'Routing: OSRM and VROOM on OpenStreetMap data' }
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');

  let loaded = false;
  const fallback = () => {
    if (loaded) return;
    loaded = true;
    $('#map-note').hidden = false;
    map.setStyle(blankStyle());
  };
  const timer = setTimeout(fallback, 7000);
  map.on('error', (e) => { if (!map.isStyleLoaded()) { clearTimeout(timer); fallback(); } else console.warn(e.error?.message); });
  map.on('style.load', () => {
    loaded = true;
    clearTimeout(timer);
    addLayers();
    drawPlans();
    drawSuggestion();
  });
  map.on('click', onMapClick);
}

function addLayers() {
  if (map.getSource('plans')) return;
  map.addSource('plans', { type: 'geojson', data: emptyFC });
  map.addSource('suggest', { type: 'geojson', data: emptyFC });
  map.addLayer({ id: 'plans-line', type: 'line', source: 'plans', layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': ['case', ['get', 'focus'], tokenColor('--color-route'), tokenColor('--color-route-other')], 'line-width': ['case', ['get', 'focus'], 5, 3], 'line-opacity': ['case', ['get', 'focus'], 1, 0.45], 'line-dasharray': [2, 1.5] } });
  const routeColor = ['case', ['==', ['%', ['get', 'k'], 2], 0], tokenColor('--color-route'), tokenColor('--color-ink')];
  map.addLayer({ id: 'suggest-casing', type: 'line', source: 'suggest', filter: ['<', ['get', 'k'], 2], layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': tokenColor('--color-paper-3'), 'line-width': 8 } });
  map.addLayer({ id: 'suggest-line', type: 'line', source: 'suggest', filter: ['<', ['get', 'k'], 2], layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': routeColor, 'line-width': 4 } });
  map.addLayer({ id: 'suggest-line-dashed', type: 'line', source: 'suggest', filter: ['>=', ['get', 'k'], 2], layout: { 'line-join': 'round' },
    paint: { 'line-color': routeColor, 'line-width': 4, 'line-dasharray': [2, 1] } });
}

function marker(lngLat, cls, text, popupHtml, onClick) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = `mk ${cls}`;
  if (text != null) el.textContent = text;
  el.setAttribute('aria-label', popupHtml ? popupHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : text || 'Map point');
  const m = new maplibregl.Marker({ element: el }).setLngLat(lngLat);
  if (popupHtml) m.setPopup(new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(popupHtml));
  if (onClick) el.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return m.addTo(map);
}
const clear = (arr) => { arr.forEach((m) => m.remove()); arr.length = 0; };

function drawBase() {
  if (!map || !state.data) return;
  clear(markers.base);
  const pendingBy = {};
  state.data.shipments.filter((s) => s.status === 'pending').forEach((s) => (pendingBy[s.pickup.code] = (pendingBy[s.pickup.code] || 0) + 1));
  for (const v of state.data.vehicles) {
    const cls = v.status === 'available' ? 'mk--vehicle' : v.status === 'on_route' ? 'mk--busy' : 'mk--maintenance';
    markers.base.push(marker(v.location.coordinates, cls, null,
      `<strong>${esc(v.name)}</strong>${esc(v.plate)}<br>${fmt.format(v.capacity.weightKg)} kg, ${fmt.format(v.capacity.volumeM3)} m³<br>${STATUS_LABEL[v.status]}`));
  }
  for (const c of state.data.collectionPoints) {
    const m = marker(c.location.coordinates, 'mk--hub', c.code,
      `<strong>${esc(c.name)}</strong>${pendingBy[c.code] || 0} pending`, () => {
        setHub(c.code);
        setTab('queue');
      });
    markers.base.push(m);
  }
  fitFleet();
}

let fittedOnce = false;
function fitFleet() {
  if (fittedOnce || !map || !state.data) return;
  if (!map.isStyleLoaded()) { map.once('idle', fitFleet); return; }
  fittedOnce = true;
  map.resize();
  const b = new maplibregl.LngLatBounds();
  state.data.collectionPoints.forEach((c) => b.extend(c.location.coordinates));
  state.data.vehicles.forEach((v) => b.extend(v.location.coordinates));
  const small = window.matchMedia('(max-width: 60rem)').matches;
  map.fitBounds(b, { padding: small ? 32 : { top: 80, bottom: 60, left: 220, right: 80 }, duration: 0 });
}

function drawDrops() {
  if (!map || !state.data) return;
  clear(markers.drops);
  if (state.suggestion) return;
  for (const s of selectedShipments()) {
    markers.drops.push(marker(s.destination.location.coordinates, 'mk--drop', null, `<strong>${esc(s.destination.name)}</strong>${esc(s.ref)}`));
  }
}

function drawPlans() {
  if (!map?.getSource('plans') || !state.data) return;
  map.getSource('plans').setData({
    type: 'FeatureCollection',
    features: state.data.plans.map((p) => ({ type: 'Feature', geometry: p.geometry, properties: { id: p._id, focus: p._id === state.focusPlan } }))
  });
}

function currentOption() {
  return state.suggestion?.options[state.optionIndex];
}

function drawSuggestion() {
  if (!map) return;
  clear(markers.stops);
  const opt = currentOption();
  map.getSource('suggest')?.setData(opt
    ? { type: 'FeatureCollection', features: opt.routes.map((r, k) => ({ type: 'Feature', geometry: r.geometry, properties: { k } })) }
    : emptyFC);
  drawDrops();
  if (!opt) return;
  const bounds = new maplibregl.LngLatBounds();
  const multi = opt.routes.length > 1;
  opt.routes.forEach((r, k) => {
    const L = multi ? LETTERS[k] : '';
    r.geometry.coordinates.forEach((c) => bounds.extend(c));
    r.stops.forEach((s, i) => {
      const cls = s.type === 'start' ? 'mk--start' : s.type === 'pickup' ? 'mk--stop' : 'mk--stop mk--stop-drop';
      markers.stops.push(marker(s.location.coordinates, cls, `${L}${i === 0 ? 'S' : i}`,
        `<strong>${L ? `${esc(r.vehicle.name)}, ` : ''}${i === 0 ? 'start' : `stop ${i}`}: ${esc(s.name)}</strong>${s.type === 'start' ? esc(r.vehicle.name) : `${s.type === 'pickup' ? 'Pick up' : 'Drop'} ${esc(s.shipmentRefs.join(', '))}`}`));
    });
  });
  const pad = window.matchMedia('(max-width: 60rem)').matches ? 40 : { top: 60, bottom: 60, left: 60, right: 440 };
  map.fitBounds(bounds, { padding: pad, maxZoom: 13, duration: 0 });
}

// ---------- data ----------
async function load({ quiet = false } = {}) {
  if (!state.data && !quiet) renderQueue();
  try {
    state.data = await api('/api/state');
    state.loadError = null;
    const pendingIds = new Set(state.data.shipments.filter((s) => s.status === 'pending').map((s) => s._id));
    for (const id of state.selected) if (!pendingIds.has(id)) state.selected.delete(id);
  } catch (e) {
    state.loadError = e.message;
  }
  renderAll();
}

function selectedShipments() {
  return state.data ? state.data.shipments.filter((s) => state.selected.has(s._id)) : [];
}

// ---------- rendering ----------
function renderAll() {
  renderHubs();
  renderQueue();
  renderSelbar();
  renderRoutes();
  renderFleet();
  renderCounts();
  drawBase();
  drawPlans();
  drawDrops();
}

function renderCounts() {
  const d = state.data;
  $('#c-queue').textContent = d ? d.shipments.filter((s) => s.status === 'pending').length : '';
  $('#c-routes').textContent = d ? d.plans.length : '';
  $('#c-fleet').textContent = d ? d.vehicles.length : '';
}

function renderHubs() {
  const sel = $('#hub-filter');
  if (!state.data) { sel.disabled = true; return; }
  sel.disabled = false;
  if (sel.options.length === 1) {
    for (const c of state.data.collectionPoints) sel.add(new Option(`${c.code}, ${c.area}`, c.code));
  }
  sel.value = state.hub;
}

function renderQueue() {
  const region = $('#queue-region');
  if (!state.data && !state.loadError) {
    region.setAttribute('aria-busy', 'true');
    region.innerHTML = `<div class="skeleton" aria-label="Loading shipments">${'<span></span>'.repeat(7)}</div>`;
    return;
  }
  region.setAttribute('aria-busy', 'false');
  if (state.loadError && !state.data) {
    region.innerHTML = `<div class="state state--error"><h3>Could not load shipments</h3><p>${esc(state.loadError)}. Check that the API and MongoDB are running.</p><button type="button" class="btn" data-action="retry">Try again</button></div>`;
    return;
  }
  const rows = state.data.shipments.filter((s) => s.status === 'pending' && (!state.hub || s.pickup.code === state.hub));
  if (!rows.length) {
    const anyPending = state.data.shipments.some((s) => s.status === 'pending');
    region.innerHTML = anyPending
      ? `<div class="state"><h3>Nothing pending from ${esc(state.hub)}</h3><p>Every shipment at this collection point is on a route.</p><button type="button" class="btn" data-action="all-hubs">Show all collection points</button></div>`
      : `<div class="state"><h3>No pending shipments</h3><p>Every shipment is on a route or delivered. Reset the demo data to load a fresh set of 30.</p><button type="button" class="btn" data-action="reset-now">Reset demo data</button></div>`;
    return;
  }
  const allOn = rows.every((s) => state.selected.has(s._id));
  const someOn = rows.some((s) => state.selected.has(s._id));
  region.innerHTML = `
    <table>
      <thead><tr>
        <th scope="col"><label class="check"><input type="checkbox" id="sel-all" aria-label="Select all shown" ${allOn ? 'checked' : ''}></label></th>
        <th scope="col">Shipment</th>
        <th scope="col">Route</th>
        <th scope="col" class="num">Load</th>
      </tr></thead>
      <tbody>${rows.map((s) => {
        const on = state.selected.has(s._id);
        return `<tr data-id="${s._id}" data-selectable aria-selected="${on}">
          <td><label class="check"><input type="checkbox" data-id="${s._id}" aria-label="Select ${esc(s.ref)}" ${on ? 'checked' : ''}></label></td>
          <td><span class="ref">${esc(s.ref)}</span><span class="sub">${esc(s.consignee)}</span>${s.requires.includes('refrigerated') ? '<span class="tag tag--warn">Cold chain</span>' : ''}</td>
          <td>${esc(s.pickup.code)}<span class="sub">to ${esc(s.destination.name)}</span></td>
          <td class="num">${fmt.format(s.weightKg)} kg<span class="sub">${fmt.format(s.volumeM3)} m³</span></td>
        </tr>`;
      }).join('')}</tbody>
    </table>`;
  const all = $('#sel-all');
  all.indeterminate = someOn && !allOn;
}

function renderSelbar() {
  const sel = selectedShipments();
  const w = sel.reduce((a, s) => a + s.weightKg, 0);
  const v = sel.reduce((a, s) => a + s.volumeM3, 0);
  $('#t-count').textContent = sel.length;
  $('#t-weight').textContent = fmt.format(w);
  $('#t-volume').textContent = fmt.format(v);
  $('#suggest').disabled = !sel.length;
  $('#clear-sel').disabled = !sel.length;
  $('#suggest').classList.toggle('btn--primary', !state.suggestion);
  $('#suggest').textContent = state.suggestion ? 'Plan again' : 'Suggest vehicle';
}

function renderRoutes() {
  const region = $('#routes-region');
  if (!state.data) {
    region.innerHTML = state.loadError
      ? `<div class="state state--error"><h3>Could not load routes</h3><p>${esc(state.loadError)}.</p><button type="button" class="btn" data-action="retry">Try again</button></div>`
      : `<div class="skeleton" aria-label="Loading routes">${'<span></span>'.repeat(3)}</div>`;
    return;
  }
  if (!state.data.plans.length) {
    region.innerHTML = `<div class="state"><h3>No active routes</h3><p>Select shipments, get a suggestion and confirm it. The trip shows up here and on the map.</p><button type="button" class="btn" data-action="goto-queue">Go to shipments</button></div>`;
    return;
  }
  region.innerHTML = `<ul class="rows">${state.data.plans.map((p) => `
    <li class="row" data-plan="${p._id}" aria-current="${p._id === state.focusPlan}" tabindex="0">
      <span class="row__name">${esc(p.vehicle.name)}</span>
      <span class="row__meta"><span>${esc(p.vehicle.plate)}</span><span>${p.shipmentRefs.length} shipments</span><span>${fmt.format(p.distanceKm)} km</span><span>${p.durationMin} min</span><span>AED ${fmt2.format(p.costAED)}</span></span>
      <button type="button" class="btn btn--sm" data-complete="${p._id}">Mark delivered</button>
    </li>`).join('')}</ul>`;
}

function renderFleet() {
  const region = $('#fleet-region');
  if (!state.data) {
    region.innerHTML = state.loadError
      ? `<div class="state state--error"><h3>Could not load the fleet</h3><p>${esc(state.loadError)}.</p><button type="button" class="btn" data-action="retry">Try again</button></div>`
      : `<div class="skeleton" aria-label="Loading fleet">${'<span></span>'.repeat(5)}</div>`;
    return;
  }
  if (!state.data.vehicles.length) {
    region.innerHTML = `<div class="state"><h3>No vehicles</h3><p>Reset the demo data to load the fleet of eight.</p><button type="button" class="btn" data-action="reset-now">Reset demo data</button></div>`;
    return;
  }
  region.innerHTML = `<table>
    <thead><tr><th scope="col">Vehicle</th><th scope="col" class="num">Payload</th><th scope="col" class="num col-vol">Volume</th><th scope="col">Status</th></tr></thead>
    <tbody>${state.data.vehicles.map((v) => `<tr>
      <td><span class="ref">${esc(v.name)}</span><span class="sub">${esc(v.plate)}, ${TYPE_LABEL[v.type] || esc(v.type)}${v.features.length ? `, ${esc(v.features.join(', ').replace('_', ' '))}` : ''}</span></td>
      <td class="num">${fmt.format(v.capacity.weightKg)} kg</td>
      <td class="num col-vol">${fmt.format(v.capacity.volumeM3)} m³</td>
      <td><span class="pill pill--${v.status}">${STATUS_LABEL[v.status] || esc(v.status)}</span></td>
    </tr>`).join('')}</tbody></table>`;
}

// ---------- the route sheet ----------
function openSheet(html, title = 'Suggested trip') {
  $('#sheet-title').textContent = title;
  $('#sheet-body').innerHTML = html;
  $('#sheet').hidden = false;
}
function closeSheet() {
  $('#sheet').hidden = true;
  state.suggestion = null;
  drawSuggestion();
  renderSelbar();
}

function meter(label, pct) {
  const p = Math.max(0, Math.min(100, pct));
  return `<div class="meter"><span>${label}</span><span class="meter__track" role="img" aria-label="${label} ${pct}%"><span class="meter__fill" style="width:${p}%"></span></span><b>${pct}%</b></div>`;
}

function stopsList(route, L = '') {
  return `<ol class="stops">${route.stops.map((s, i) => `
    <li class="stop stop--${s.type}">
      <span class="stop__n" aria-hidden="true">${L}${i === 0 ? 'S' : i}</span>
      <span><span class="stop__name">${esc(s.type === 'start' ? `${route.vehicle.name} sets off` : s.name)}</span>
        <span class="stop__refs">${s.type === 'start' ? 'Current position' : `${s.type === 'pickup' ? 'Pick up' : 'Drop'} ${esc(s.shipmentRefs.join(', '))}`}</span></span>
      <span class="stop__eta">${i === 0 ? 'Now' : clock(s.arrivalMin)}</span>
    </li>`).join('')}</ol>`;
}

function renderSheet() {
  const sug = state.suggestion;
  const opt = currentOption();
  if (!opt) {
    openSheet(`<section class="state"><h3>No vehicle can take this load</h3>
      <p>${esc(sug.options.length ? '' : `${fmt.format(sug.totals.weightKg)} kg and ${fmt.format(sug.totals.volumeM3)} m³${sug.totals.requires.length ? `, needing ${sug.totals.requires.join(', ')}` : ''}. No available vehicle fits it, alone or split.`)}</p>
      <p>Deselect some shipments, or mark an active route delivered to free a vehicle.</p></section>`);
    return;
  }
  const fallback = sug.engine !== 'vroom+osrm';
  const engineLine = `<p class="engine ${fallback ? 'engine--fallback' : ''}">${fallback ? 'Straight-line estimate: VROOM is not reachable, so distances are approximate.' : 'Road routing by VROOM on OSRM, free-flow speeds, no traffic.'}</p>`;

  let head;
  if (opt.mode === 'single') {
    const r = opt.routes[0];
    head = `<div class="plate">
      <div class="plate__top">
        <div><span class="plate__kind">${state.optionIndex === 0 ? 'Recommended' : 'Alternative'}</span>
          <div class="plate__name">${esc(r.vehicle.name)}</div><span class="plate__reg">${esc(r.vehicle.plate)}, ${fmt.format(r.vehicle.capacity.weightKg)} kg payload</span></div>
        <div class="plate__figure"><strong>${fmt2.format(r.costAED)}</strong><span>AED trip cost</span></div>
      </div>
      <dl><div><dt>Distance</dt><dd>${fmt.format(r.distanceKm)} km</dd></div><div><dt>Time</dt><dd>${r.durationMin} min</dd></div><div><dt>Empty run</dt><dd>${fmt.format(r.deadheadKm)} km</dd></div></dl>
    </div>`;
  } else {
    head = `<div class="plate">
      <div class="plate__top">
        <div><span class="plate__kind">Split load</span><div class="plate__name">${opt.routes.length} vehicles</div><span class="plate__reg">No single vehicle fits</span></div>
        <div class="plate__figure"><strong>${fmt2.format(opt.costAED)}</strong><span>AED total</span></div>
      </div>
      <dl><div><dt>Distance</dt><dd>${fmt.format(opt.distanceKm)} km</dd></div><div><dt>Longest</dt><dd>${opt.durationMin} min</dd></div><div><dt>Shipments</dt><dd>${sug.totals.count - sug.unassignedRefs.length}</dd></div></dl>
    </div>`;
  }

  const multi = opt.routes.length > 1;
  const routesHtml = opt.routes.map((r, k) => `
    <section>
      <h3>${multi ? `Route ${LETTERS[k]}, ${esc(r.vehicle.name)}` : 'Load'}</h3>
      ${multi ? `<p class="engine">${fmt.format(r.distanceKm)} km, ${r.durationMin} min, AED ${fmt2.format(r.costAED)}, line ${k % 2 ? 'ink' : 'blue'}${k >= 2 ? ' dashed' : ''}</p>` : ''}
      ${meter('Weight', r.utilization.weightPct)}${meter('Volume', r.utilization.volumePct)}
    </section>
    <section><h3>${multi ? `Route ${LETTERS[k]} stops` : 'Stops'}</h3>${stopsList(r, multi ? LETTERS[k] : '')}</section>`).join('');

  const alts = sug.options.length > 1 ? `<section><fieldset class="choices"><legend>Other vehicles that fit</legend>
    ${sug.options.map((o, i) => `<input type="radio" name="opt" id="opt-${i}" value="${i}" ${i === state.optionIndex ? 'checked' : ''}><label for="opt-${i}"><span>${esc(o.routes[0].vehicle.name)}${i === 0 ? ', recommended' : ''}</span><b>AED ${fmt2.format(o.costAED)}</b></label>`).join('')}
  </fieldset></section>` : '';

  const unassigned = sug.unassignedRefs.length ? `<section class="state state--error"><h3>${sug.unassignedRefs.length} left out</h3><p>${esc(sug.unassignedRefs.join(', '))} fit no available vehicle.</p></section>` : '';

  const queries = sug.queries?.length ? `<section><details><summary>MongoDB queries behind this suggestion</summary>
    ${sug.queries.map((q) => `<div class="q"><p>${esc(q.label)}: db.${esc(q.collection)}.aggregate()</p><pre>${esc(JSON.stringify(q.pipeline, null, 2))}</pre></div>`).join('')}
  </details></section>` : '';

  openSheet(`
    <section>${head}</section>
    <section><ul class="reasons">${opt.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></section>
    ${routesHtml}${alts}${unassigned}${queries}
    <section class="confirm">${engineLine}<button type="button" class="btn btn--primary" id="confirm">Confirm and dispatch</button></section>`,
    opt.mode === 'single' ? 'Suggested trip' : 'Suggested split');
}

async function runSuggest() {
  const ids = [...state.selected];
  if (!ids.length) return;
  const btn = $('#suggest');
  btn.setAttribute('aria-busy', 'true');
  btn.disabled = true;
  state.suggestion = null;
  drawSuggestion();
  openSheet(`<section class="state" aria-busy="true"><h3>Asking the optimizer</h3><p>Finding vehicles that fit in MongoDB, then routing each one.</p></section><div class="skeleton">${'<span></span>'.repeat(5)}</div>`);
  try {
    state.suggestion = await api('/api/suggest', { method: 'POST', body: { shipmentIds: ids } });
    state.optionIndex = 0;
    renderSheet();
    drawSuggestion();
  } catch (e) {
    openSheet(`<section class="state state--error"><h3>Could not plan this trip</h3><p>${esc(e.message)}.</p><button type="button" class="btn" data-action="suggest-again">Try again</button></section>`);
  } finally {
    btn.removeAttribute('aria-busy');
    renderSelbar();
  }
}

async function confirmSuggestion(btn) {
  btn.setAttribute('aria-busy', 'true');
  btn.disabled = true;
  btn.textContent = 'Dispatching';
  try {
    const { planIds } = await api(`/api/suggestions/${state.suggestion.suggestionId}/confirm`, { method: 'POST', body: { optionIndex: state.optionIndex } });
    const opt = currentOption();
    toast(`Dispatched ${opt.routes.map((r) => r.vehicle.name).join(' and ')}.`);
    state.selected.clear();
    state.focusPlan = planIds[0];
    closeSheet();
    await load({ quiet: true });
    setTab('routes');
  } catch (e) {
    btn.removeAttribute('aria-busy');
    btn.disabled = false;
    btn.textContent = 'Confirm and dispatch';
    toast(e.message, 'error');
  }
}

// ---------- routes near a point ($geoNear on stored LineStrings) ----------
async function onMapClick(e) {
  if (!state.nearMode) return;
  const { lng, lat } = e.lngLat;
  markers.probe?.remove();
  markers.probe = marker([lng, lat], 'mk--probe', null, null);
  const region = $('#near-region');
  region.hidden = false;
  region.innerHTML = '<p>Searching routes within 2 km</p>';
  try {
    const { plans, query } = await api(`/api/plans/near?lng=${lng.toFixed(5)}&lat=${lat.toFixed(5)}&km=2`);
    region.innerHTML = `
      <p><strong>${plans.length ? `${plans.length} route${plans.length > 1 ? 's' : ''} pass within 2 km` : 'No active route passes within 2 km'}</strong></p>
      ${plans.length ? `<ul>${plans.map((p) => `<li>${esc(p.vehicle.name)}, ${fmt.format(p.distanceM / 1000)} km away</li>`).join('')}</ul>` : ''}
      <details><summary>The query</summary><pre>db.${query.collection}.aggregate(${esc(JSON.stringify(query.pipeline, null, 2))})</pre></details>`;
  } catch (err) {
    region.innerHTML = `<p class="state--error">${esc(err.message)}</p>`;
  }
}

// ---------- tabs ----------
function setTab(tab) {
  state.tab = tab;
  for (const t of ['queue', 'routes', 'fleet']) {
    const btn = $(`#tab-${t}`);
    const on = t === tab;
    btn.setAttribute('aria-selected', on);
    btn.tabIndex = on ? 0 : -1;
    $(`#${t}-panel`).hidden = !on;
  }
  writeUrl();
}
function setHub(code) {
  state.hub = code;
  $('#hub-filter').value = code;
  writeUrl();
  renderQueue();
}

// ---------- events ----------
function toggleShipment(id) {
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  renderQueue();
  renderSelbar();
  drawDrops();
}

function bind() {
  document.querySelector('.tabs').addEventListener('click', (e) => {
    const t = e.target.closest('[role="tab"]');
    if (t) setTab(t.id.replace('tab-', ''));
  });
  document.querySelector('.tabs').addEventListener('keydown', (e) => {
    const order = ['queue', 'routes', 'fleet'];
    const i = order.indexOf(state.tab);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const next = order[(i + (e.key === 'ArrowRight' ? 1 : 2)) % 3];
      setTab(next);
      $(`#tab-${next}`).focus();
    }
  });

  $('#hub-filter').addEventListener('change', (e) => setHub(e.target.value));

  $('#queue-region').addEventListener('change', (e) => {
    if (e.target.id === 'sel-all') {
      const rows = state.data.shipments.filter((s) => s.status === 'pending' && (!state.hub || s.pickup.code === state.hub));
      rows.forEach((s) => (e.target.checked ? state.selected.add(s._id) : state.selected.delete(s._id)));
      renderQueue(); renderSelbar(); drawDrops();
    } else if (e.target.dataset.id) toggleShipment(e.target.dataset.id);
  });
  $('#queue-region').addEventListener('click', (e) => {
    if (e.target.closest('input, label.check')) return;
    const tr = e.target.closest('tr[data-id]');
    if (tr) toggleShipment(tr.dataset.id);
  });

  document.body.addEventListener('click', (e) => {
    const a = e.target.closest('[data-action]');
    if (!a) return;
    const act = a.dataset.action;
    if (act === 'retry') load();
    if (act === 'all-hubs') setHub('');
    if (act === 'reset-now') doReset();
    if (act === 'goto-queue') setTab('queue');
    if (act === 'suggest-again') runSuggest();
  });

  $('#suggest').addEventListener('click', runSuggest);
  $('#clear-sel').addEventListener('click', () => { state.selected.clear(); renderQueue(); renderSelbar(); drawDrops(); });
  $('#sheet-close').addEventListener('click', closeSheet);
  $('#sheet-body').addEventListener('change', (e) => {
    if (e.target.name === 'opt') { state.optionIndex = Number(e.target.value); renderSheet(); drawSuggestion(); $(`#opt-${state.optionIndex}`).focus({ preventScroll: true }); }
  });
  $('#sheet-body').addEventListener('click', (e) => { if (e.target.id === 'confirm') confirmSuggestion(e.target); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });

  $('#routes-region').addEventListener('click', async (e) => {
    const done = e.target.closest('[data-complete]');
    if (done) {
      done.disabled = true;
      done.setAttribute('aria-busy', 'true');
      try {
        await api(`/api/plans/${done.dataset.complete}/complete`, { method: 'POST' });
        toast('Route delivered. The vehicle is available at its last stop.');
        await load({ quiet: true });
      } catch (err) { toast(err.message, 'error'); done.disabled = false; done.removeAttribute('aria-busy'); }
      return;
    }
    const row = e.target.closest('[data-plan]');
    if (row) focusPlan(row.dataset.plan);
  });
  $('#routes-region').addEventListener('keydown', (e) => {
    const row = e.target.closest('[data-plan]');
    if (row && (e.key === 'Enter' || e.key === ' ') && e.target === row) { e.preventDefault(); focusPlan(row.dataset.plan); }
  });

  $('#near-toggle').addEventListener('click', (e) => {
    state.nearMode = !state.nearMode;
    e.currentTarget.setAttribute('aria-pressed', state.nearMode);
    e.currentTarget.textContent = state.nearMode ? 'Click the map to search' : 'Find routes near a point';
    map.getCanvas().style.cursor = state.nearMode ? 'crosshair' : '';
    if (!state.nearMode) { markers.probe?.remove(); $('#near-region').hidden = true; }
  });

  let armTimer;
  $('#reset').addEventListener('click', (e) => {
    const b = e.currentTarget;
    if (b.dataset.armed === 'true') { clearTimeout(armTimer); b.dataset.armed = 'false'; b.textContent = 'Reset demo data'; doReset(); return; }
    b.dataset.armed = 'true';
    b.textContent = 'Click again to reset';
    armTimer = setTimeout(() => { b.dataset.armed = 'false'; b.textContent = 'Reset demo data'; }, 4000);
  });
}

function focusPlan(id) {
  state.focusPlan = state.focusPlan === id ? null : id;
  renderRoutes();
  drawPlans();
  const p = state.data.plans.find((x) => x._id === id);
  if (p && state.focusPlan) {
    const b = new maplibregl.LngLatBounds();
    p.geometry.coordinates.forEach((c) => b.extend(c));
    map.fitBounds(b, { padding: 60, maxZoom: 13, duration: 0 });
  }
}

async function doReset() {
  try {
    await api('/api/reset', { method: 'POST' });
    state.selected.clear();
    state.focusPlan = null;
    closeSheet();
    await load({ quiet: true });
    toast('Demo data reset: 8 vehicles, 6 collection points, 30 shipments.');
  } catch (e) { toast(e.message, 'error'); }
}

// ---------- health + live updates ----------
async function health() {
  const db = $('#st-db'), rt = $('#st-routing');
  try {
    const h = await api('/api/health');
    db.textContent = h.atlas ? 'Atlas connected' : 'MongoDB connected'; db.dataset.state = 'ok';
    const vroomOk = h.vroom === 'up' && h.routingMode !== 'fallback';
    rt.textContent = vroomOk ? 'VROOM + OSRM' : 'Straight-line estimate';
    rt.dataset.state = vroomOk ? 'ok' : 'warn';
  } catch {
    db.textContent = 'Not reachable'; db.dataset.state = 'bad';
    rt.textContent = 'Unknown'; rt.dataset.state = 'warn';
  }
}

function live() {
  const el = $('#st-live');
  if (!('EventSource' in window)) { el.textContent = 'Manual refresh'; return; }
  const es = new EventSource('/api/events');
  let t;
  es.onopen = () => { el.textContent = 'Live, change streams'; el.dataset.state = 'ok'; };
  es.onerror = () => { el.textContent = 'Reconnecting'; el.dataset.state = 'warn'; };
  es.onmessage = () => { clearTimeout(t); t = setTimeout(() => load({ quiet: true }), 200); };
}

// ---------- boot ----------
readUrl();
bind();
setTab(state.tab);
initMap();
load();
health();
live();
