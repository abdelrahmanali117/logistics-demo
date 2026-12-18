// Driver app: one trip, its stops, the manifest at each stop, and proof of delivery.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
const time = (d) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const CERT_LABEL = { cold_chain: 'Cold chain', adr: 'Dangerous goods', forklift: 'Forklift' };

const params = new URLSearchParams(location.search);
const tripId = params.get('id');
const state = { trip: null, query: null, error: null, open: null, dbName: '' };

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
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
  toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

async function health() {
  try {
    const h = await api('/api/health');
    state.dbName = h.db === 'postgres' ? 'PostgreSQL' : 'MongoDB';
  } catch { state.dbName = 'Database not reachable'; }
  $('#db').textContent = state.dbName;
}

// ---------- trip picker ----------
async function renderPicker() {
  const main = $('#main');
  main.innerHTML = `<h1>Pick your trip</h1><div class="skeleton" aria-label="Loading trips"><span></span><span></span></div>`;
  try {
    const { trips } = await api('/api/trips');
    if (!trips.length) {
      main.innerHTML = `<h1>No trips on the road</h1><p>Dispatch a trip in the planner and it shows up here for its driver.</p><a class="btn" href="/">Open the planner</a>`;
      return;
    }
    main.innerHTML = `<h1>Pick your trip</h1><ul class="trips">${trips.map((t) => `
      <li><a href="/trip.html?id=${t._id}"><b>${esc(t.driver?.name || 'No driver assigned')}</b><span class="sub">${esc(t.vehicle.name)}, ${esc(t.vehicle.plate)}</span></a></li>`).join('')}</ul>`;
  } catch (e) {
    main.innerHTML = `<h1>Could not load trips</h1><p class="err">${esc(e.message)}</p><button type="button" class="btn" id="retry">Try again</button>`;
    $('#retry').onclick = renderPicker;
  }
}

// ---------- one trip ----------
async function loadTrip() {
  try {
    const r = await api(`/api/trips/${encodeURIComponent(tripId)}`);
    state.trip = r.trip;
    state.query = r.query;
    state.error = null;
  } catch (e) {
    state.error = e.message;
  }
  renderTrip();
}

function itemHtml(m) {
  return `<li><b>${esc(m.ref)}</b> ${esc(m.consignee)} <span lang="ar" dir="rtl">${esc(m.consigneeAr)}</span>
    <span class="sub">${esc(m.description)}, ${fmt.format(m.weightKg)} kg, ${fmt.format(m.volumeM3)} m³</span>
    ${m.requires?.includes('refrigerated') ? '<span class="tag">Keep cold</span>' : ''}</li>`;
}

function podForm(st) {
  return `<form data-seq="${st.seq}" novalidate>
    <label>Received by<input name="receivedBy" autocomplete="name" maxlength="80" required aria-describedby="err-${st.seq}"></label>
    <label>Note, optional<textarea name="note" rows="2" maxlength="300"></textarea></label>
    <p class="err" id="err-${st.seq}" hidden></p>
    <div class="acts">
      <button type="submit" class="btn btn--primary" name="status" value="delivered">Delivered</button>
      <button type="submit" class="btn" name="status" value="failed">Couldn’t deliver</button>
    </div>
  </form>`;
}

function renderTrip() {
  const main = $('#main');
  if (state.error) {
    main.innerHTML = `<h1>Could not load this trip</h1><p class="err">${esc(state.error)}</p><div class="acts"><button type="button" class="btn" id="retry">Try again</button><a class="btn" href="/trip.html">All trips</a></div>`;
    $('#retry').onclick = loadTrip;
    return;
  }
  const t = state.trip;
  if (!t) { main.innerHTML = `<div class="skeleton" aria-label="Loading trip"><span></span><span></span><span></span></div>`; return; }
  const drops = t.stops.filter((s) => s.type === 'drop');
  const done = drops.filter((s) => s.pod).length;
  const next = t.status === 'active' ? drops.find((s) => !s.pod) : null;
  const d = t.driver;

  main.innerHTML = `
    <section class="card card--ink">
      <span class="sub">${t.status === 'active' ? 'Your trip' : 'Trip complete'}</span>
      <p class="big">${esc(d?.name || 'No driver')}</p>
      ${d ? `<span class="sub"><span lang="ar" dir="rtl">${esc(d.nameAr)}</span>, ${esc(d.employeeId)}, licence ${esc(d.licenceNumber)}${d.certifications?.length ? `, ${d.certifications.map((c) => esc(CERT_LABEL[c] || c)).join(', ')}` : ''}</span>` : ''}
      <div class="row"><span>${esc(t.vehicle.name)}, ${esc(t.vehicle.plate)}</span><span>${fmt.format(t.distanceKm)} km</span><span>${t.durationMin} min</span></div>
      <div class="progress" role="img" aria-label="${done} of ${drops.length} drop-offs done"><span style="width:${drops.length ? (done / drops.length) * 100 : 0}%"></span></div>
      <span class="sub">${done} of ${drops.length} drop-offs done</span>
    </section>
    <ol class="stops">${t.stops.map((st, i) => {
      const isNext = next && st.seq === next.seq;
      const kind = st.type === 'start' ? 'Start' : st.type === 'pickup' ? 'Pick up' : 'Drop off';
      let foot = '';
      if (st.type === 'drop' && st.pod) {
        foot = st.pod.status === 'delivered'
          ? `<p class="done">Delivered at ${time(st.pod.at)}, received by ${esc(st.pod.receivedBy)}</p>`
          : `<p class="failed">Not delivered at ${time(st.pod.at)}. Back on the pending list.</p>`;
        if (st.pod.note) foot += `<span class="sub">${esc(st.pod.note)}</span>`;
      } else if (st.type === 'drop' && t.status === 'active') {
        foot = state.open === st.seq ? podForm(st) : `<button type="button" class="btn ${isNext ? 'btn--primary' : ''}" data-open="${st.seq}">Record delivery</button>`;
      }
      return `<li class="stop ${st.type === 'drop' && st.pod ? 'stop--done' : ''} ${isNext ? 'stop--next' : ''}">
        <div class="stop__head"><div><span class="stop__kind">${i === 0 ? '' : `${i}. `}${kind}</span><h2>${esc(st.type === 'start' ? t.vehicle.name : st.name)}</h2></div>
          ${i > 0 ? `<span class="stop__eta">${st.arrivalMin} min</span>` : ''}</div>
        ${st.shipments.length ? `<ul class="items">${st.shipments.map(itemHtml).join('')}</ul>` : ''}
        ${foot}
      </li>`;
    }).join('')}</ol>
    ${state.query ? `<details><summary>How this screen was read from ${esc(state.dbName)}: ${esc(state.query.reads)}</summary>
      <pre>${esc(state.query.sql || `db.${state.query.collection}.${state.query.op}`)}</pre></details>` : ''}
    <a class="btn" href="/trip.html">All trips</a>`;

  const f = main.querySelector('form');
  if (f) f.querySelector('input').focus({ preventScroll: false });
}

async function submitPod(form, status, btn) {
  const seq = Number(form.dataset.seq);
  const input = form.receivedBy;
  const err = form.querySelector('.err');
  if (status === 'delivered' && !input.value.trim()) {
    input.setAttribute('aria-invalid', 'true');
    err.textContent = 'Enter the name of the person who received it.';
    err.hidden = false;
    input.focus();
    return;
  }
  for (const b of form.querySelectorAll('button')) b.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  try {
    const r = await api(`/api/trips/${encodeURIComponent(tripId)}/pod`, { method: 'POST', body: { seq, status, receivedBy: input.value, note: form.note.value } });
    state.open = null;
    toast(r.completed ? 'Last drop-off recorded. Trip complete.' : status === 'delivered' ? 'Delivery recorded.' : 'Recorded as not delivered.');
    await loadTrip();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
    for (const b of form.querySelectorAll('button')) b.disabled = false;
    btn.removeAttribute('aria-busy');
  }
}

function bind() {
  const main = $('#main');
  main.addEventListener('click', (e) => {
    const o = e.target.closest('[data-open]');
    if (o) { state.open = Number(o.dataset.open); renderTrip(); }
  });
  main.addEventListener('submit', (e) => {
    e.preventDefault();
    const btn = e.submitter || e.target.querySelector('[value="delivered"]');
    submitPod(e.target, btn.value, btn);
  });
  main.addEventListener('input', (e) => {
    if (e.target.name === 'receivedBy') { e.target.removeAttribute('aria-invalid'); const er = e.target.form.querySelector('.err'); if (er) er.hidden = true; }
  });
  // live: when the planner changes the trip, refresh (but not while the driver is typing)
  if ('EventSource' in window) {
    const es = new EventSource('/api/events');
    let t;
    es.onmessage = () => { clearTimeout(t); t = setTimeout(() => { if (state.open == null) loadTrip(); }, 300); };
  }
}

health();
if (tripId) { bind(); renderTrip(); loadTrip(); } else renderPicker();
