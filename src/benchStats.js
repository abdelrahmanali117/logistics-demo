// Latency benchmark runner shared by both backends.
// Times only the database work (driver call to result), with a warm-up, fixed iterations and
// optional concurrency, and reports percentiles.

export const BENCH_TESTS = [
  { id: 'point_read', label: 'Read one shipment by reference', what: 'Indexed lookup by shipment ref' },
  { id: 'state_read', label: 'Load the dispatch screen', what: 'Vehicles, collection points, open shipments and active routes' },
  { id: 'fit_vehicles', label: 'Nearest vehicles that fit a load', what: 'Capacity filter plus nearest-first geo query' },
  { id: 'plan_read', label: 'Read one full route plan', what: 'One document vs a 5-table join', needs: 'a dispatched trip' },
  { id: 'trip_read', label: 'Driver’s trip screen', what: 'Stops, manifest, driver and proof of delivery: one document vs a 9-table query', needs: 'a dispatched trip' },
  { id: 'match_driver', label: 'Qualified driver nearest a hub', what: 'Licence, unexpired certificates and shift hours, nearest first' },
  { id: 'routes_near', label: 'Routes within 2 km of a point', what: 'Up to 50 stored route lines passing within 2 km, unsorted', needs: 'a dispatched trip' },
  { id: 'search_text', label: 'Shipment search', what: 'Typo, synonym and Arabic queries' },
  { id: 'vector_search', label: 'Similar incidents by meaning', what: 'Vector search with precomputed query vectors' },
  { id: 'hybrid_search', label: 'Similar incidents, hybrid', what: 'Vector plus keyword search, rank fusion' },
  { id: 'dispatch_tx', label: 'Dispatch transaction', what: 'Vehicle, route plan, stops and shipments, then rolled back', serial: true }
];

export const SEARCH_QUERIES = ['pharmacy', 'pharmcy', 'reefer', 'JLT', 'صيدلية', 'furniture', 'insulen', 'مبرد'];
export const INCIDENT_QUERIES = [
  'gate closed, security refused entry to the driver',
  'customer did not pick up the phone',
  'cold chain broken, chiller too warm',
  'الأمن منع السائق من الدخول',
  'box was crushed and wet when unloaded',
  'DXB-T 1187'
];

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
const r2 = (x) => Math.round(x * 100) / 100;

export async function runBench(fn, { n = 200, concurrency = 1, warmup = 20 } = {}) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const times = [];
  let next = 0;
  const t0 = performance.now();
  async function worker() {
    while (next < n) {
      const i = next++;
      const s = performance.now();
      await fn(i);
      times.push(performance.now() - s);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  const wall = performance.now() - t0;
  times.sort((a, b) => a - b);
  return {
    n: times.length,
    concurrency,
    p50: r2(pct(times, 50)),
    p95: r2(pct(times, 95)),
    p99: r2(pct(times, 99)),
    mean: r2(times.reduce((a, b) => a + b, 0) / times.length),
    min: r2(times[0]),
    max: r2(times[times.length - 1]),
    opsPerSec: Math.round((times.length / wall) * 1000)
  };
}

// One fixed protocol for every run, so results are always comparable:
// 20 warm-up calls, then 200 timed calls from 8 concurrent clients (the transaction runs one at a time).
// The comparison page repeats each test 3 times and reports the median round.
export const BENCH_PROTOCOL = { warmup: 20, n: 200, concurrency: 8, rounds: 3 };

export function benchParams(test) {
  return { n: BENCH_PROTOCOL.n, warmup: BENCH_PROTOCOL.warmup, concurrency: test?.serial ? 1 : BENCH_PROTOCOL.concurrency };
}

// Benchmark endpoints are called from the comparison page on the other port
export function benchCors(req, res, next) {
  res.set('access-control-allow-origin', '*');
  next();
}

// A 2 km disc as a 32-sided polygon, for "lines passing within 2 km" on MongoDB ($geoIntersects).
// Postgres uses ST_DWithin with the same radius; the polygon sits inside the true circle, within 0.5%.
export function circlePolygon([lng, lat], meters, sides = 32) {
  const R = 6371008.8;
  const d = meters / R;
  const la = (lat * Math.PI) / 180, lo = (lng * Math.PI) / 180;
  const ring = [];
  for (let k = 0; k < sides; k++) {
    const b = (2 * Math.PI * k) / sides;
    const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
    const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
    ring.push([(lo2 * 180) / Math.PI, (la2 * 180) / Math.PI]);
  }
  ring.reverse(); // counter-clockwise
  ring.push(ring[0]);
  return { type: 'Polygon', coordinates: [ring] };
}
