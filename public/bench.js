// Latency benchmark page: runs the same tests on both apps, one database at a time.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ms = (v) => (v == null ? '' : v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v).toString());
const DBS = [
  { id: 'mongo', name: 'MongoDB' },
  { id: 'pg', name: 'PostgreSQL' }
];

// One fixed protocol (the apps enforce the same numbers server-side)
const PROTOCOL = { warmup: 20, n: 200, concurrency: 8, rounds: 3 };

const state = {
  tests: [],          // merged test list
  avail: { mongo: null, pg: null },
  counts: { mongo: null, pg: null },
  scale: { mongo: null, pg: null },
  loading: false,
  loadedAt: null,     // when this page saw the load finish (storage settles after a checkpoint)
  storage: { mongo: null, pg: null, at: null, error: null },
  results: {},        // results[testId][db] = median stats | { error }
  rounds: {},         // rounds[testId][db] = [stats, stats, stats]
  running: false,
  config: null
};

// ---------- endpoints ----------
function defaultUrls() {
  const p = new URLSearchParams(location.search);
  const here = new URL(location.origin);
  const other = (port) => { const u = new URL(here); u.port = port; return u.origin; };
  const onPg = here.port === '8081';
  return {
    mongo: p.get('mongo') || (onPg ? other('8080') : here.origin),
    pg: p.get('pg') || (onPg ? here.origin : other('8081'))
  };
}

async function getJson(url) {
  const res = await fetch(url);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

async function checkApps() {
  const urls = { mongo: $('#url-mongo').value.trim(), pg: $('#url-pg').value.trim() };
  await Promise.all(DBS.map(async (d) => {
    const el = $(`#st-${d.id}`);
    el.textContent = 'Checking';
    el.dataset.state = '';
    try {
      const j = await getJson(`${urls[d.id]}/api/bench`);
      state.avail[d.id] = j.tests;
      state.counts[d.id] = j.counts;
      state.scale[d.id] = j.scale;
      const expect = d.id === 'mongo' ? 'mongodb' : 'postgres';
      el.textContent = j.db === expect ? 'Connected' : `Connected, but this is ${j.db}`;
      el.dataset.state = j.db === expect ? 'ok' : 'bad';
    } catch (e) {
      state.avail[d.id] = null;
      el.textContent = 'Not reachable';
      el.dataset.state = 'bad';
    }
  }));
  renderCounts();
  state.tests = (state.avail.mongo || state.avail.pg || []).map((t) => ({
    ...t,
    reason: [state.avail.mongo?.find((x) => x.id === t.id)?.unavailable, state.avail.pg?.find((x) => x.id === t.id)?.unavailable].find(Boolean) || null
  }));
  renderTests();
  renderRunButton();
}

const bothLoaded = () => state.scale.mongo === 'loaded' && state.scale.pg === 'loaded';
// Run only when every test is ready on both sides: a partial run is easy to misread
const readyTests = () => (state.tests.some((t) => t.reason && !/^(Dispatch at least|Needs an available)/.test(t.reason)) ? [] : state.tests.filter((t) => !t.reason));

function renderRunButton() {
  const btn = $('#run');
  if (state.running) return;
  btn.disabled = !bothLoaded() || !readyTests().length || state.loading;
}

function renderTests() {
  const box = $('#tests-list');
  if (!state.tests.length) {
    box.innerHTML = `<li class="test-opt"><span>Neither app is reachable. Start them with <code>docker compose up -d</code>, check the app addresses below, then reload.</span></li>`;
    return;
  }
  box.innerHTML = state.tests.map((t) => `
    <li class="test-opt" ${t.reason ? 'data-unavailable' : ''}>
      <b>${esc(t.label)}</b><span>${esc(t.what)}</span>${t.reason ? `<em>${esc(t.reason)}</em>` : ''}${t.serial ? '<em>Runs with 1 client</em>' : ''}
    </li>`).join('');
}

// ---------- run ----------
const median = (xs) => { const v = [...xs].sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
function medianRound(list) {
  const ok = list.filter((r) => r && !r.error);
  if (!ok.length) return list.find((r) => r?.error) || null;
  const out = { ...ok[0], rounds: ok.length };
  for (const k of ['p50', 'p95', 'p99', 'mean', 'min', 'max', 'opsPerSec']) out[k] = median(ok.map((r) => r[k]));
  return out;
}

async function run(e) {
  e.preventDefault();
  if (state.running) return;
  const err = $('#form-error');
  if (!state.avail.mongo || !state.avail.pg) { err.textContent = 'Both apps need to be reachable. Check the app addresses and that both are running.'; err.hidden = false; return; }
  if (!bothLoaded()) { err.textContent = 'Wait for the 1M-record test data to finish loading into both databases.'; err.hidden = false; return; }
  const tests = readyTests().map((t) => t.id);
  if (!tests.length) { err.textContent = 'No test is ready yet. The reasons are listed under each test.'; err.hidden = false; return; }
  err.hidden = true;

  const urls = { mongo: $('#url-mongo').value.trim(), pg: $('#url-pg').value.trim() };
  state.config = { protocol: PROTOCOL, counts: state.counts, urls, startedAt: new Date().toISOString(), userAgent: navigator.userAgent };
  state.results = {};
  state.rounds = {};
  state.running = true;
  const btn = $('#run');
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  btn.textContent = 'Running';
  $('#download').disabled = true;
  render();

  const steps = tests.length * 2 * PROTOCOL.rounds;
  let done = 0;
  for (const [i, id] of tests.entries()) {
    state.results[id] = {};
    state.rounds[id] = { mongo: [], pg: [] };
    for (let r = 0; r < PROTOCOL.rounds; r++) {
      // alternate which database goes first, so neither always runs on a warmer machine
      const order = (i + r) % 2 === 0 ? DBS : [...DBS].reverse();
      for (const d of order) {
        $('#run-status').textContent = `${labelOf(id)}: round ${r + 1} of ${PROTOCOL.rounds} on ${d.name} (${done + 1} of ${steps})`;
        let res;
        try { res = await getJson(`${urls[d.id]}/api/bench/${id}`); } catch (e2) { res = { error: e2.message }; }
        state.rounds[id][d.id].push(res);
        state.results[id][d.id] = medianRound(state.rounds[id][d.id]);
        done++;
        render();
      }
    }
  }
  state.running = false;
  btn.removeAttribute('aria-busy');
  btn.textContent = 'Run again';
  renderRunButton();
  $('#download').disabled = false;
  $('#run-status').textContent = `Finished ${tests.length} tests, ${PROTOCOL.rounds} rounds each, on ${fmtN(state.counts.mongo?.shipments)} shipments.`;
}

// ---------- test data: loaded automatically, one database at a time ----------
const fmtN = (n) => (n == null ? '-' : Number(n).toLocaleString('en'));
function renderCounts() {
  const c = state.counts;
  $('#dataset-counts').innerHTML = `
    <span></span><span class="h">Shipments</span><span class="h">Incidents</span><span class="h">Trips</span>
    ${DBS.map((d) => `<dt>${d.name}</dt><dd>${fmtN(c[d.id]?.shipments)}</dd><dd>${fmtN(c[d.id]?.incidents)}</dd><dd>${fmtN(c[d.id]?.routePlans)}</dd>`).join('')}`;
}

const loadLines = { mongo: '', pg: '' };
function renderLoad() {
  $('#load-status').innerHTML = DBS.map((d) => {
    const st = state.scale[d.id];
    const line = loadLines[d.id] || (st === 'loaded' ? 'Loaded' : st === 'loading' ? 'Loading' : st ? 'Waiting to load' : 'Checking');
    return `<p><b>${d.name}:</b> ${line}</p>`;
  }).join('');
}

async function ensureLoaded() {
  if (state.loading || !state.avail.mongo || !state.avail.pg) return;
  if (bothLoaded()) { renderLoad(); return; }
  const urls = { mongo: $('#url-mongo').value.trim(), pg: $('#url-pg').value.trim() };
  state.loading = true;
  renderRunButton();
  try {
    for (const d of DBS) {
      if (state.scale[d.id] === 'loaded') { loadLines[d.id] = 'Loaded'; renderLoad(); continue; }
      const res = await fetch(`${urls[d.id]}/api/bench/scale`, { method: 'POST' });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${d.name}: ${j.error || res.status}`);
      const t0 = Date.now();
      for (;;) {
        const { job, counts, state: st } = await getJson(`${urls[d.id]}/api/bench/scale`);
        state.counts[d.id] = counts;
        state.scale[d.id] = st;
        renderCounts();
        if (st === 'loaded') { loadLines[d.id] = `Loaded in ${Math.round((Date.now() - t0) / 1000)} s`; renderLoad(); break; }
        if (job && !job.running && job.error) throw new Error(`${d.name}: ${job.error}`);
        const pct = job ? Math.round((job.done / job.total) * 100) : 0;
        loadLines[d.id] = `${esc(job?.phase || 'starting')}, ${pct}% (${Math.round((Date.now() - t0) / 1000)} s)<span class="progress" aria-hidden="true"><span style="width:${pct}%"></span></span>`;
        renderLoad();
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    state.loadedAt = Date.now();
  } catch (e) {
    $('#form-error').textContent = `Loading stopped: ${e.message}. Reload the page to try again.`;
    $('#form-error').hidden = false;
  } finally {
    state.loading = false;
    await checkApps();
    renderLoad();
    pollCatchUp();
    scheduleStorage();
  }
}

// ---------- storage ----------
const fmtB = (b) => {
  if (b == null) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 && i > 0 ? v.toFixed(2) : v < 100 && i > 0 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
};

let storageTimer = null;
function scheduleStorage() {
  clearTimeout(storageTimer);
  if (!bothLoaded()) { renderStorage(); return; }
  // MongoDB writes compressed pages at its checkpoint, about every 60 s: measure after it
  const wait = state.loadedAt ? Math.max(0, 75_000 - (Date.now() - state.loadedAt)) : 0;
  if (wait > 0) {
    state.storage.waitUntil = Date.now() + wait;
    renderStorage();
    storageTimer = setTimeout(measureStorage, wait);
  } else measureStorage();
}

async function measureStorage() {
  const urls = { mongo: $('#url-mongo').value.trim(), pg: $('#url-pg').value.trim() };
  state.storage.waitUntil = null;
  state.storage.measuring = true;
  renderStorage();
  try {
    const [m, p] = await Promise.all(DBS.map((d) => getJson(`${urls[d.id]}/api/bench/storage`)));
    Object.assign(state.storage, { mongo: m, pg: p, at: new Date().toISOString(), error: null });
  } catch (e) {
    state.storage.error = e.message;
  }
  state.storage.measuring = false;
  $('#measure').disabled = false;
  renderStorage();
}

function renderStorage() {
  const region = $('#storage-region');
  const st = state.storage;
  if (!bothLoaded()) {
    region.innerHTML = `<div class="state"><h3>Waiting for the test data</h3><p>Storage is measured once both databases hold the same 1M records.</p></div>`;
    return;
  }
  if (st.waitUntil) {
    region.innerHTML = `<div class="state"><h3>Measuring in ${Math.ceil((st.waitUntil - Date.now()) / 1000)} s</h3><p>MongoDB compresses pages when it writes its next checkpoint, about a minute after loading. Measuring before that would show uncompressed sizes.</p></div>`;
    setTimeout(() => { if (state.storage.waitUntil) renderStorage(); }, 1000);
    return;
  }
  if (st.error) { region.innerHTML = `<div class="state state--error"><h3>Could not measure storage</h3><p>${esc(st.error)}</p></div>`; return; }
  if (!st.mongo || !st.pg) { region.innerHTML = `<div class="skeleton" aria-label="Measuring storage"><span></span><span></span></div>`; return; }
  const m = st.mongo, p = st.pg;
  const mTotal = m.total.data + m.total.indexes, pTotal = p.total.data + p.total.indexes;
  const ratio = m.total.raw && m.total.data ? m.total.raw / m.total.data : null;
  const smaller = pTotal && mTotal ? pTotal / mTotal : null;
  region.innerHTML = `
    <div class="storage__lead">
      <div class="stat stat--mongo"><span>MongoDB data compression</span><b>${ratio ? `${ratio.toFixed(1)}×` : '-'}</b><span>${fmtB(m.total.raw)} of documents stored in ${fmtB(m.total.data)}</span></div>
      <div class="stat stat--mongo"><span>MongoDB, data and indexes</span><b>${fmtB(mTotal)}</b><span>${esc(m.compression)}</span></div>
      <div class="stat stat--pg"><span>PostgreSQL, data and indexes</span><b>${fmtB(pTotal)}</b><span>${smaller ? (smaller >= 1 ? `${smaller.toFixed(1)}× the MongoDB size` : `${(1 / smaller).toFixed(1)}× smaller than MongoDB`) : ''}</span></div>
    </div>
    <table>
      <caption class="sr-only">Storage per kind of data</caption>
      <thead>
        <tr><th scope="col" rowspan="2">Data</th><th scope="colgroup" colspan="3" class="grp">MongoDB</th><th scope="colgroup" colspan="2" class="grp">PostgreSQL</th></tr>
        <tr><th scope="col" class="num">Before compression</th><th scope="col" class="num">Data on disk</th><th scope="col" class="num">Indexes</th><th scope="col" class="num">Data on disk</th><th scope="col" class="num">Indexes</th></tr>
      </thead>
      <tbody>${m.groups.map((g, i) => {
        const q = p.groups[i] || {};
        return `<tr><th scope="row">${esc(g.label)}</th><td class="num cell-mongo">${fmtB(g.raw)}</td><td class="num">${fmtB(g.data)}</td><td class="num">${fmtB(g.indexes)}</td><td class="num cell-pg">${fmtB(q.data)}</td><td class="num">${fmtB(q.indexes)}</td></tr>`;
      }).join('')}
      <tr><th scope="row">Total</th><td class="num cell-mongo"><b>${fmtB(m.total.raw)}</b></td><td class="num"><b>${fmtB(m.total.data)}</b></td><td class="num"><b>${fmtB(m.total.indexes)}</b></td><td class="num cell-pg"><b>${fmtB(p.total.data)}</b></td><td class="num"><b>${fmtB(p.total.indexes)}</b></td></tr>
      </tbody>
    </table>
    <p class="note">PostgreSQL: ${esc(p.compression)} ${p.notes.map(esc).join(' ')} MongoDB: ${m.notes.map(esc).join(' ')} Measured ${new Date(st.at).toLocaleTimeString('en-GB')}.</p>`;
}

// While MongoDB's search index catches up, re-check every 5 seconds so the tests unlock on their own
let catchUpTimer = null;
function pollCatchUp() {
  clearTimeout(catchUpTimer);
  if (!state.tests.some((t) => t.reason?.startsWith('Search index still catching up'))) return;
  catchUpTimer = setTimeout(async () => { if (!state.running) await checkApps(); pollCatchUp(); }, 5000);
}

const labelOf = (id) => state.tests.find((t) => t.id === id)?.label || id;
const pctSel = () => document.querySelector('input[name="pct"]:checked').value;

// ---------- render ----------
function render() {
  renderChart();
  renderTable();
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
}

function renderChart() {
  const region = $('#chart-region');
  const ids = Object.keys(state.results);
  const pct = pctSel();
  if (!ids.length) {
    region.innerHTML = `<div class="state"><h3>No results yet</h3><p>Once the test data is in both databases, press Run benchmark. Every test runs 3 rounds on each database and the bars compare the median round.</p></div>`;
    return;
  }
  const vals = ids.flatMap((id) => DBS.map((d) => state.results[id][d.id]?.[pct]).filter((v) => v != null));
  const max = niceMax(Math.max(...vals, 0.01));
  const bar = (id, d) => {
    const r = state.results[id][d.id];
    if (!r) return `<div class="bar bar--missing" aria-hidden="true"></div>`;
    if (r.error) return `<div class="bar bar--missing" title="${esc(r.error)}"></div>`;
    const w = Math.max(0.5, (r[pct] / max) * 100);
    return `<div class="bar bar--${d.id}" style="width:${w}%" tabindex="0" data-id="${id}" data-db="${d.id}" aria-label="${esc(labelOf(id))}, ${d.name}: ${pct} ${ms(r[pct])} ms"></div>`;
  };
  region.innerHTML = `
    <div class="chart__top">
      <span class="chart__title">${pct} latency in milliseconds, shorter is better</span>
      <ul class="legend-inline" aria-label="Legend">
        <li><span class="swatch swatch--mongo" aria-hidden="true"></span>MongoDB</li>
        <li><span class="swatch swatch--pg" aria-hidden="true"></span>PostgreSQL</li>
      </ul>
    </div>
    <div class="chart" role="img" aria-label="${pct} latency per test for MongoDB and PostgreSQL. The table below has every value.">
      ${ids.map((id) => `<div class="chart__row"><span class="chart__label">${esc(labelOf(id))}</span><div class="chart__bars">${DBS.map((d) => bar(id, d)).join('')}</div></div>`).join('')}
    </div>
    <div class="chart__axis" aria-hidden="true"><span></span><div class="chart__ticks">${[0, 0.25, 0.5, 0.75, 1].map((f) => `<span>${ms(max * f)}</span>`).join('')}</div></div>`;
}

function diffCell(m, p, pct) {
  if (!m || !p || m.error || p.error) return '<td></td>';
  const a = m[pct], b = p[pct];
  const ratio = Math.max(a, b) / Math.max(Math.min(a, b), 0.001);
  if (ratio < 1.1) return `<td class="diff--same">About the same</td>`;
  const who = a < b ? 'MongoDB' : 'PostgreSQL';
  return `<td><span class="winner">${who}</span> ${ratio.toFixed(1)}× faster</td>`;
}

function cells(r, cls) {
  if (!r) return `<td class="${cls}" colspan="4">${state.running ? 'Waiting' : ''}</td>`;
  if (r.error) return `<td class="${cls} err" colspan="4">${esc(r.error)}</td>`;
  return `<td class="num ${cls}">${ms(r.p50)}</td><td class="num">${ms(r.p95)}</td><td class="num">${ms(r.p99)}</td><td class="num">${r.opsPerSec.toLocaleString('en')}</td>`;
}

function renderTable() {
  const region = $('#table-region');
  const ids = Object.keys(state.results);
  if (!ids.length) { region.innerHTML = ''; return; }
  const pct = pctSel();
  region.innerHTML = `<table>
    <caption class="sr-only">Latency in milliseconds and throughput per test</caption>
    <thead>
      <tr><th scope="col" rowspan="2">Test</th><th scope="colgroup" colspan="4" class="grp">MongoDB, ms</th><th scope="colgroup" colspan="4" class="grp">PostgreSQL, ms</th><th scope="col" rowspan="2">At ${pct}</th></tr>
      <tr>${['p50', 'p95', 'p99', 'ops/s', 'p50', 'p95', 'p99', 'ops/s'].map((h) => `<th scope="col" class="num">${h}</th>`).join('')}</tr>
    </thead>
    <tbody>${ids.map((id) => {
      const m = state.results[id].mongo, p = state.results[id].pg;
      const notes = [m?.note && `MongoDB: ${m.note}`, p?.note && `PostgreSQL: ${p.note}`].filter(Boolean);
      return `<tr><th scope="row">${esc(labelOf(id))}${notes.map((x) => `<span class="cell-note">${esc(x)}</span>`).join('')}</th>${cells(m, 'cell-mongo')}${cells(p, 'cell-pg')}${diffCell(m, p, pct)}</tr>`;
    }).join('')}</tbody></table>`;
}

// ---------- tooltip ----------
function showTip(el) {
  const r = state.results[el.dataset.id]?.[el.dataset.db];
  if (!r || r.error) return;
  const tip = $('#tooltip');
  tip.innerHTML = `<b>${esc(labelOf(el.dataset.id))}</b><br>${el.dataset.db === 'mongo' ? 'MongoDB' : 'PostgreSQL'}<br>p50 ${ms(r.p50)} ms, p95 ${ms(r.p95)} ms, p99 ${ms(r.p99)} ms<br>${r.opsPerSec.toLocaleString('en')} operations per second`;
  tip.hidden = false;
  const b = el.getBoundingClientRect();
  const x = Math.min(b.right + 8, window.innerWidth - tip.offsetWidth - 8);
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, b.top - 8)}px`;
}
const hideTip = () => { $('#tooltip').hidden = true; };

// ---------- download ----------
function download() {
  const blob = new Blob([JSON.stringify({ config: state.config, results: state.results, rounds: state.rounds, storage: { mongodb: state.storage.mongo, postgres: state.storage.pg, measuredAt: state.storage.at } }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `benchmark-mongodb-vs-postgres-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- boot ----------
const urls = defaultUrls();
$('#url-mongo').value = urls.mongo;
$('#url-pg').value = urls.pg;
$('#bench-form').addEventListener('submit', run);
for (const id of ['#url-mongo', '#url-pg']) $(id).addEventListener('change', () => checkApps().then(ensureLoaded));
document.querySelectorAll('input[name="pct"]').forEach((i) => i.addEventListener('change', render));
$('#download').addEventListener('click', download);
$('#measure').addEventListener('click', () => { state.loadedAt = null; measureStorage(); });
$('#chart-region').addEventListener('mouseover', (e) => { const b = e.target.closest('.bar[data-id]'); if (b) showTip(b); });
$('#chart-region').addEventListener('mouseout', (e) => { if (e.target.closest('.bar[data-id]')) hideTip(); });
$('#chart-region').addEventListener('focusin', (e) => { const b = e.target.closest('.bar[data-id]'); if (b) showTip(b); });
$('#chart-region').addEventListener('focusout', hideTip);
render();
renderLoad();
renderStorage();
checkApps().then(async () => {
  renderLoad();
  pollCatchUp();
  if (bothLoaded()) scheduleStorage();
  await ensureLoaded();
});
