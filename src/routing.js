// Routing layer: VROOM (optimizer) on top of OSRM (road network from OpenStreetMap).
// Free-flow road speeds only — no congestion — which is OSRM's default behaviour.
// If VROOM is unreachable and ROUTING_MODE=auto, falls back to a straight-line heuristic
// so the UI still works (clearly labelled as "straight-line estimate").

import { config } from './config.js';

const SERVICE_SECONDS = 300; // 5 min handling time at each pickup / drop

// ---------- helpers ----------
export function haversineKm([lng1, lat1], [lng2, lat2]) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Google encoded polyline (precision 5) -> [[lng, lat], ...]
export function decodePolyline(str, precision = 5) {
  const factor = 10 ** precision;
  const coords = [];
  let index = 0, lat = 0, lng = 0;
  while (index < str.length) {
    for (const which of ['lat', 'lng']) {
      let result = 0, shift = 0, b;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 'lat') lat += delta; else lng += delta;
    }
    coords.push([lng / factor, lat / factor]);
  }
  return coords;
}

// Integer amounts for VROOM: [kg, litres]
const amountOf = (weightKg, volumeM3) => [Math.ceil(weightKg), Math.ceil(volumeM3 * 1000)];
const capacityOf = (v) => [Math.floor(v.capacity.weightKg), Math.floor(v.capacity.volumeM3 * 1000)];

// ---------- VROOM ----------
export function buildVroomRequest(vehicles, shipments) {
  // VROOM skills are integers: map feature names to ids
  const skillIds = new Map();
  const skill = (name) => {
    if (!skillIds.has(name)) skillIds.set(name, skillIds.size + 1);
    return skillIds.get(name);
  };
  shipments.forEach((s) => (s.requires || []).forEach(skill));

  return {
    vehicles: vehicles.map((v, i) => ({
      id: i + 1,
      profile: 'car',
      description: v.plate,
      start: v.location.coordinates,
      // no "end": open route that finishes at the last drop
      capacity: capacityOf(v),
      skills: (v.features || []).filter((f) => skillIds.has(f)).map(skill)
    })),
    shipments: shipments.map((s, j) => ({
      amount: amountOf(s.weightKg, s.volumeM3),
      skills: (s.requires || []).map(skill),
      pickup: { id: j + 1, location: s.pickup.location.coordinates, service: SERVICE_SECONDS, description: s.ref },
      delivery: { id: j + 1, location: s.destination.location.coordinates, service: SERVICE_SECONDS, description: s.ref }
    })),
    options: { g: true }
  };
}

async function solveWithVroom(vehicles, shipments) {
  const body = buildVroomRequest(vehicles, shipments);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  let res;
  try {
    res = await fetch(config.vroomUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
  } finally {
    clearTimeout(t);
  }
  const json = await res.json();
  if (json.code !== 0) throw new Error(`VROOM error ${json.code}: ${json.error}`);

  const routes = json.routes.map((r) => ({
    vehicleIndex: r.vehicle - 1,
    distanceM: r.distance ?? 0,
    durationS: r.duration + (r.service ?? 0),
    geometry: r.geometry ? decodePolyline(r.geometry) : r.steps.map((s) => s.location),
    steps: r.steps
      .filter((s) => s.type !== 'end')
      .map((s) => ({
        type: s.type === 'delivery' ? 'drop' : s.type, // start | pickup | drop
        shipmentIndex: s.type === 'start' ? null : s.id - 1,
        location: s.location,
        arrivalS: s.arrival,
        distanceM: s.distance ?? 0
      }))
  }));
  const unassigned = (json.unassigned || []).filter((u) => u.type === 'pickup').map((u) => u.id - 1);
  return { engine: 'vroom+osrm', routes, unassigned };
}

// ---------- Fallback: straight-line heuristic ----------
// Greedy assignment + nearest-neighbour with pickup-before-drop precedence.
const ROAD_FACTOR = 1.3; // straight line -> rough road distance
const AVG_KMH = 45;

function fits(v, load, s) {
  return (
    load.w + s.weightKg <= v.capacity.weightKg &&
    load.v + s.volumeM3 <= v.capacity.volumeM3 &&
    (s.requires || []).every((r) => (v.features || []).includes(r))
  );
}

export function solveStraightLine(vehicles, shipments) {
  const loads = vehicles.map(() => ({ w: 0, v: 0, items: [] }));
  const unassigned = [];
  const order = shipments.map((s, i) => i).sort((a, b) => shipments[b].weightKg - shipments[a].weightKg);
  for (const j of order) {
    const s = shipments[j];
    let best = -1, bestD = Infinity;
    vehicles.forEach((v, i) => {
      if (!fits(v, loads[i], s)) return;
      // prefer vehicles already used (consolidation), then nearest
      const d = haversineKm(v.location.coordinates, s.pickup.location.coordinates) - (loads[i].items.length ? 50 : 0);
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best < 0) unassigned.push(j);
    else { loads[best].w += s.weightKg; loads[best].v += s.volumeM3; loads[best].items.push(j); }
  }

  const routes = [];
  loads.forEach((l, i) => {
    if (!l.items.length) return;
    const v = vehicles[i];
    let pos = v.location.coordinates;
    let t = 0, dist = 0;
    const steps = [{ type: 'start', shipmentIndex: null, location: pos, arrivalS: 0, distanceM: 0 }];
    const pending = l.items.map((j) => ({ j, type: 'pickup', loc: shipments[j].pickup.location.coordinates }));
    while (pending.length) {
      let k = 0, kd = Infinity;
      pending.forEach((p, idx) => {
        const d = haversineKm(pos, p.loc);
        if (d < kd) { kd = d; k = idx; }
      });
      const p = pending.splice(k, 1)[0];
      const km = kd * ROAD_FACTOR;
      dist += km;
      t += (km / AVG_KMH) * 3600;
      steps.push({ type: p.type === 'pickup' ? 'pickup' : 'drop', shipmentIndex: p.j, location: p.loc, arrivalS: Math.round(t), distanceM: Math.round(dist * 1000) });
      t += SERVICE_SECONDS;
      pos = p.loc;
      if (p.type === 'pickup') pending.push({ j: p.j, type: 'drop', loc: shipments[p.j].destination.location.coordinates });
    }
    routes.push({ vehicleIndex: i, distanceM: Math.round(dist * 1000), durationS: Math.round(t), geometry: steps.map((s) => s.location), steps });
  });
  return { engine: 'straight-line estimate', routes, unassigned };
}

// ---------- public ----------
export async function solve(vehicles, shipments) {
  if (config.routingMode === 'fallback') return solveStraightLine(vehicles, shipments);
  try {
    return await solveWithVroom(vehicles, shipments);
  } catch (err) {
    if (config.routingMode === 'vroom') throw err;
    console.warn(`[routing] VROOM unavailable (${err.message}) — using straight-line fallback`);
    return solveStraightLine(vehicles, shipments);
  }
}
