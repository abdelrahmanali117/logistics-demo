// Command-line benchmark: MongoDB vs PostgreSQL, same tests and fixed protocol as the /bench.html page.
//   node scripts/bench.mjs                       # both local apps
//   node scripts/bench.mjs --mongo http://host:8080 --pg http://host:8081 --out results.json
// Loads the 1M-record test data first if needed (one database at a time), then runs every test:
// 20 warm-up calls, 200 timed calls from 8 clients, 3 rounds alternating which database goes first.
// The table shows the median round, then storage on disk for both databases.
import fs from 'node:fs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const cfg = {
  mongo: args.mongo || 'http://localhost:8080',
  pg: args.pg || 'http://localhost:8081',
  rounds: 3,
  out: args.out || null
};
const DBS = [['mongo', 'MongoDB'], ['pg', 'PostgreSQL']];

async function get(url) {
  const res = await fetch(url);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]; };
const f = (v) => (v == null ? '-' : v < 10 ? v.toFixed(2) : v.toFixed(1)).padStart(7);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const [id, name] of DBS) {
  try { await get(`${cfg[id]}/api/bench/scale`); } catch (e) {
    console.error(`${name} app not reachable at ${cfg[id]}: ${e.message}`);
    process.exit(1);
  }
}
// load the test data, one database at a time
for (const [id, name] of DBS) {
  const r = await fetch(`${cfg[id]}/api/bench/scale`, { method: 'POST' }).then((x) => x.json());
  if (r.state === 'loaded') continue;
  for (;;) {
    const { state, job } = await get(`${cfg[id]}/api/bench/scale`);
    if (state === 'loaded') break;
    if (job && !job.running && job.error) { console.error(`${name}: ${job.error}`); process.exit(1); }
    process.stdout.write(`  loading ${name}: ${job?.phase || 'starting'} ${job ? Math.round((job.done / job.total) * 100) : 0}%`.padEnd(60) + '\r');
    await sleep(2000);
  }
}
// wait for MongoDB's search indexes to catch up
let lists = {};
for (let i = 0; ; i++) {
  for (const [id] of DBS) lists[id] = (await get(`${cfg[id]}/api/bench`)).tests;
  const lag = lists.mongo.find((t) => t.unavailable?.startsWith('Search index still catching up'));
  if (!lag || i > 360) break;
  process.stdout.write(`  ${lag.unavailable}`.padEnd(80) + '\r');
  await sleep(5000);
}
const tests = lists.mongo;
const skipped = tests.filter((t) => t.unavailable || lists.pg.find((x) => x.id === t.id)?.unavailable);
for (const t of skipped) console.log(`Skipping ${t.id}: ${t.unavailable || lists.pg.find((x) => x.id === t.id).unavailable}`);
const run = tests.filter((t) => !skipped.includes(t));

console.log(`\n${run.length} tests, 200 calls from 8 clients each, ${cfg.rounds} rounds\n`);
const raw = {};
for (let round = 1; round <= cfg.rounds; round++) {
  for (const [i, t] of run.entries()) {
    const order = (i + round) % 2 === 0 ? DBS : [...DBS].reverse();
    for (const [id, name] of order) {
      process.stdout.write(`  round ${round}: ${t.id} on ${name}`.padEnd(60) + '\r');
      const r = await get(`${cfg[id]}/api/bench/${t.id}`).catch((e) => ({ error: e.message }));
      ((raw[t.id] ??= { mongo: [], pg: [] })[id]).push(r);
    }
  }
}
process.stdout.write(' '.repeat(60) + '\r');

console.log(`${'test'.padEnd(16)} ${'MongoDB p50'.padStart(11)} ${'p95'.padStart(7)} ${'p99'.padStart(7)}   ${'Postgres p50'.padStart(12)} ${'p95'.padStart(7)} ${'p99'.padStart(7)}   at p95`);
const summary = {};
for (const t of run) {
  const agg = {};
  for (const [id] of DBS) {
    const ok = raw[t.id][id].filter((r) => !r.error);
    agg[id] = ok.length ? { p50: median(ok.map((r) => r.p50)), p95: median(ok.map((r) => r.p95)), p99: median(ok.map((r) => r.p99)) } : null;
  }
  summary[t.id] = agg;
  const m = agg.mongo, p = agg.pg;
  let verdict = 'error';
  if (m && p) {
    const ratio = Math.max(m.p95, p.p95) / Math.max(Math.min(m.p95, p.p95), 0.001);
    verdict = ratio < 1.1 ? 'about the same' : `${m.p95 < p.p95 ? 'MongoDB' : 'PostgreSQL'} ${ratio.toFixed(1)}x faster`;
  }
  console.log(`${t.id.padEnd(16)} ${f(m?.p50).padStart(11)} ${f(m?.p95)} ${f(m?.p99)}   ${f(p?.p50).padStart(12)} ${f(p?.p95)} ${f(p?.p99)}   ${verdict}`);
}
console.log('\nMilliseconds, median of the rounds. Run on the same machine, one database at a time.');

const gb = (b) => (b == null ? '-' : `${(b / 1024 ** 3).toFixed(2)} GB`);
const storage = {};
for (const [id] of DBS) storage[id] = await get(`${cfg[id]}/api/bench/storage`).catch((e) => ({ error: e.message }));
const m = storage.mongo, p = storage.pg;
if (!m.error && !p.error) {
  console.log('\nStorage on disk (measure again a minute after loading, once MongoDB has checkpointed)');
  console.log(`  MongoDB:    ${gb(m.total.raw)} of documents stored as ${gb(m.total.data)} (${(m.total.raw / m.total.data).toFixed(1)}x), indexes ${gb(m.total.indexes)}, total ${gb(m.total.data + m.total.indexes)}`);
  console.log(`  PostgreSQL: data ${gb(p.total.data)}, indexes ${gb(p.total.indexes)}, total ${gb(p.total.data + p.total.indexes)}`);
}

if (cfg.out) {
  fs.writeFileSync(cfg.out, JSON.stringify({ config: cfg, finishedAt: new Date().toISOString(), summary, raw, storage }, null, 2));
  console.log(`Wrote ${cfg.out}`);
}
