// Scale-up data for the latency benchmark. Deterministic: record i is the same in both databases.
// Shipments and route plans are historical (status 'delivered' / 'completed'), so the dispatch
// screen stays usable; the benchmark's search and plan tests run across all of them.
import fs from 'node:fs';
import { collectionPoints, destinations, vehicles } from './seedData.js';
import { consigneeAr, placeAr, goodsFor } from './searchData.js';
import { seedDrivers, LICENCE_FOR } from './drivers.js';

const DRIVERS = seedDrivers();

// The benchmark always runs on this data set: 1M shipments, 200k incidents, 100k completed trips
export const SCALE_SIZES = { shipments: 1_000_000, incidents: 200_000, plans: 100_000 };
// Smaller set for automated tests only (SCALE_SIZES_OVERRIDE=test)
export const TEST_SIZES = { shipments: 2_000, incidents: 500, plans: 400 };
export const scaleSizes = () => (process.env.SCALE_SIZES_OVERRIDE === 'test' ? TEST_SIZES : SCALE_SIZES);
export const SCALE_REF_BASE = 2_000_000; // scale shipments are SHP-2000000 and up
export const firstScaleRef = () => `SHP-${SCALE_REF_BASE}`;

const incidentsSeed = JSON.parse(fs.readFileSync(new URL('./incidents.seed.json', import.meta.url), 'utf8'));
const consignees = Object.keys(goodsFor);
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 16);

// mulberry32: small, fast, seedable
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

export function scaleShipment(i) {
  const r = rng(1_000_003 * (i + 1));
  const cp = pick(r, collectionPoints);
  const dest = pick(r, destinations);
  const consignee = pick(r, consignees);
  const b = r();
  const weightKg = b < 0.15 ? Math.round(2 + r() * 18) : b < 0.7 ? Math.round(60 + r() * 440) : Math.round(600 + r() * 1900);
  const volumeM3 = b < 0.15 ? round(0.01 + r() * 0.04, 2) : b < 0.7 ? round(0.3 + r() * 2.2, 1) : round(2 + r() * 6, 1);
  const created = NOW - Math.floor(r() * 365) * DAY;
  return {
    ref: `SHP-${SCALE_REF_BASE + i}`,
    consignee,
    consigneeAr: consigneeAr[consignee],
    description: pick(r, goodsFor[consignee]),
    weightKg,
    volumeM3,
    requires: cp.code === 'RAK' && r() < 0.8 ? ['refrigerated'] : [],
    pickupCode: cp.code,
    pickupName: cp.name,
    pickupLocation: cp.location,
    destName: dest.name,
    destNameAr: placeAr[dest.name],
    destLocation: { type: 'Point', coordinates: [round(dest.location.coordinates[0] + (r() - 0.5) * 0.02, 5), round(dest.location.coordinates[1] + (r() - 0.5) * 0.02, 5)] },
    status: 'delivered',
    createdAt: new Date(created),
    deliveredAt: new Date(created + DAY)
  };
}

export function scaleIncident(i) {
  const base = incidentsSeed[i % incidentsSeed.length];
  const r = rng(2_000_003 * (i + 1));
  // nearby vector: same meaning as the seed note, slightly different, still unit length
  const v = base.embedding.map((x) => x + (r() - 0.5) * 0.03);
  const norm = Math.hypot(...v);
  return {
    note: base.note,
    category: base.category,
    variant: base.variant,
    resolution: base.resolution,
    hub: pick(r, collectionPoints).code,
    plate: base.plate,
    shipmentRef: `SHP-${SCALE_REF_BASE + Math.floor(r() * 1_000_000)}`,
    createdAt: new Date(NOW - Math.floor(r() * 730) * DAY),
    embedding: v.map((x) => round(x / norm, 5))
  };
}

function km([lng1, lat1], [lng2, lat2]) {
  const toRad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lng2 - lng1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

// Plan p carries scale shipments 2p and 2p+1
export function scalePlan(p) {
  const ships = [scaleShipment(2 * p), scaleShipment(2 * p + 1)];
  const weight = ships.reduce((a, s) => a + s.weightKg, 0);
  const volume = round(ships.reduce((a, s) => a + s.volumeM3, 0), 2);
  const cold = ships.some((s) => s.requires.length);
  // a vehicle that could actually carry this load (rotating among the ones that fit)
  const fits = vehicles.filter((x) => x.type !== 'motorbike' && x.capacity.weightKg >= weight && x.capacity.volumeM3 >= volume && (!cold || x.features.includes('refrigerated')));
  const v = fits.length ? fits[p % fits.length] : vehicles[vehicles.length - 1];
  const start = v.location.coordinates;
  const raw = [
    { type: 'start', name: 'Vehicle start', at: start, refs: [] },
    ...ships.map((s) => ({ type: 'pickup', name: s.pickupName, at: s.pickupLocation.coordinates, refs: [s.ref] })),
    ...ships.map((s) => ({ type: 'drop', name: s.destName, at: s.destLocation.coordinates, refs: [s.ref] }))
  ];
  // merge consecutive stops at the same place
  const stops = [];
  for (const st of raw) {
    const last = stops[stops.length - 1];
    if (last && last.type === st.type && last.name === st.name) { last.refs.push(...st.refs); continue; }
    stops.push({ ...st, refs: [...st.refs] });
  }
  let cum = 0;
  let min = 0;
  const out = stops.map((st, i) => {
    if (i > 0) {
      const d = km(stops[i - 1].at, st.at) * 1.3;
      cum += d;
      min += (d / 45) * 60 + 5;
    }
    return { seq: i, type: st.type, name: st.name, location: { type: 'Point', coordinates: st.at }, shipmentRefs: st.refs, arrivalMin: Math.round(min), cumulativeKm: round(cum, 1) };
  });
  const coords = [];
  for (const st of out) {
    const c = st.location.coordinates;
    const l = coords[coords.length - 1];
    if (!l || l[0] !== c[0] || l[1] !== c[1]) coords.push(c);
  }
  if (coords.length < 2) coords.push([coords[0][0] + 0.0001, coords[0][1]]);
  const distanceKm = round(cum, 1);
  const created = ships[0].createdAt.getTime();
  // a driver who could have driven it (licence class, cold chain when needed), rotating
  const cls = LICENCE_FOR[v.type];
  const able = DRIVERS.filter((d) => d.licence.classes.includes(cls) && (!cold || d.certifications.some((c) => c.type === 'cold_chain')));
  const driver = (able.length ? able : DRIVERS)[p % (able.length || DRIVERS.length)];
  const completedAt = new Date(created + DAY);
  return {
    driverEmployeeId: driver.employeeId,
    manifest: ships.map((s) => ({
      ref: s.ref, consignee: s.consignee, consigneeAr: s.consigneeAr, description: s.description,
      weightKg: s.weightKg, volumeM3: s.volumeM3, requires: s.requires,
      pickup: { code: s.pickupCode, name: s.pickupName }, destination: { name: s.destName, nameAr: s.destNameAr }
    })),
    pod: out.filter((st) => st.type === 'drop').map((st, k) => ({
      seq: st.seq, refs: st.shipmentRefs, status: 'delivered', receivedBy: `Reception, ${st.name}`, note: null,
      at: new Date(created + DAY - (out.length - k) * 600_000), location: st.location
    })),
    plate: v.plate,
    vehicle: { plate: v.plate, name: v.name, type: v.type, capacity: v.capacity, costPerKm: v.costPerKm, features: v.features },
    shipmentRefs: ships.map((s) => s.ref),
    stops: out,
    geometry: { type: 'LineString', coordinates: coords },
    distanceKm,
    durationMin: Math.round(min),
    deadheadKm: out[1]?.cumulativeKm ?? 0,
    costAED: round(distanceKm * v.costPerKm, 2),
    load: { weightKg: weight, volumeM3: volume },
    utilization: { weightPct: Math.min(100, Math.round((weight / v.capacity.weightKg) * 100)), volumePct: Math.min(100, Math.round((volume / v.capacity.volumeM3) * 100)) },
    createdAt: new Date(created),
    completedAt
  };
}

// Progress tracking for one load job per app
export function newProgress(sizes) {
  return { running: true, cancelled: false, phase: 'starting', done: 0, total: sizes.shipments + sizes.incidents + sizes.plans, sizes, startedAt: new Date().toISOString(), finishedAt: null, error: null };
}
