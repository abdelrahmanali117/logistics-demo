// Vehicle suggestion + route assembly. Pure logic: MongoDB queries live in server.js,
// routing lives in routing.js. This file turns solver output into options the UI can show.

const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

export function totalsOf(shipments) {
  return {
    count: shipments.length,
    weightKg: round(shipments.reduce((a, s) => a + s.weightKg, 0), 1),
    volumeM3: round(shipments.reduce((a, s) => a + s.volumeM3, 0), 2),
    requires: [...new Set(shipments.flatMap((s) => s.requires || []))]
  };
}

// 2dsphere-safe LineString: no consecutive duplicates, at least 2 distinct vertices
function cleanLine(coords) {
  const out = [];
  for (const c of coords) {
    const p = out[out.length - 1];
    if (!p || p[0] !== c[0] || p[1] !== c[1]) out.push(c);
  }
  if (out.length < 2) out.push([out[0][0] + 0.0001, out[0][1]]);
  return out;
}

// Merge consecutive steps at the same place into one stop
function toStops(steps, shipments) {
  const stops = [];
  for (const st of steps) {
    const s = st.shipmentIndex == null ? null : shipments[st.shipmentIndex];
    const name = st.type === 'start' ? 'Vehicle start' : st.type === 'pickup' ? s.pickup.name : s.destination.name;
    const last = stops[stops.length - 1];
    if (last && last.type === st.type && last.name === name) {
      if (s) last.shipmentRefs.push(s.ref);
      continue;
    }
    stops.push({
      seq: stops.length,
      type: st.type,
      name,
      location: { type: 'Point', coordinates: st.location },
      shipmentRefs: s ? [s.ref] : [],
      arrivalMin: Math.round(st.arrivalS / 60),
      cumulativeKm: round(st.distanceM / 1000)
    });
  }
  return stops;
}

export function buildRoute(solverRoute, vehicle, shipments) {
  const carried = solverRoute.steps.filter((s) => s.type === 'pickup').map((s) => shipments[s.shipmentIndex]);
  const load = totalsOf(carried);
  const distanceKm = round(solverRoute.distanceM / 1000);
  const firstPickup = solverRoute.steps.find((s) => s.type === 'pickup');
  return {
    vehicleId: vehicle._id,
    vehicle: { plate: vehicle.plate, name: vehicle.name, type: vehicle.type, capacity: vehicle.capacity, costPerKm: vehicle.costPerKm, features: vehicle.features },
    shipmentIds: carried.map((s) => s._id),
    shipmentRefs: carried.map((s) => s.ref),
    stops: toStops(solverRoute.steps, shipments),
    geometry: { type: 'LineString', coordinates: cleanLine(solverRoute.geometry) },
    distanceKm,
    durationMin: Math.round(solverRoute.durationS / 60),
    deadheadKm: firstPickup ? round(firstPickup.distanceM / 1000) : 0,
    costAED: round(distanceKm * vehicle.costPerKm, 2),
    load: { weightKg: load.weightKg, volumeM3: load.volumeM3 },
    utilization: {
      weightPct: Math.round((load.weightKg / vehicle.capacity.weightKg) * 100),
      volumePct: Math.round((load.volumeM3 / vehicle.capacity.volumeM3) * 100)
    }
  };
}

function summarize(routes) {
  return {
    distanceKm: round(routes.reduce((a, r) => a + r.distanceKm, 0)),
    durationMin: Math.max(0, ...routes.map((r) => r.durationMin)),
    costAED: round(routes.reduce((a, r) => a + r.costAED, 0), 2)
  };
}

/**
 * @param shipments  selected pending shipments
 * @param fitting    available vehicles that can carry the whole load alone, nearest first ($geoNear)
 * @param available  every available vehicle (used when no single vehicle fits)
 * @param solve      async (vehicles, shipments) => solver result
 */
export async function suggest({ shipments, fitting, available, solve, candidates = 4 }) {
  const totals = totalsOf(shipments);

  // --- Mode 1: one vehicle can carry everything -> evaluate the nearest few, rank by trip cost
  if (fitting.length) {
    const pool = fitting.slice(0, candidates);
    const results = await Promise.all(pool.map((v) => solve([v], shipments).then((r) => ({ v, r }))));
    let engine = results[0].r.engine;
    const options = results
      .filter(({ r }) => r.routes.length && r.unassigned.length === 0)
      .map(({ v, r }) => {
        engine = r.engine;
        const route = buildRoute(r.routes[0], v, shipments);
        return { mode: 'single', routes: [route], ...summarize([route]) };
      })
      .sort((a, b) => a.costAED - b.costAED);

    options.forEach((o, i) => {
      const r = o.routes[0];
      const reasons = [];
      if (i === 0) reasons.push(pool.length > 1 ? `Lowest trip cost of ${options.length} vehicles that fit` : 'Only available vehicle that fits');
      else reasons.push(`AED ${(o.costAED - options[0].costAED).toFixed(2)} more than the recommendation`);
      reasons.push(`Load uses ${r.utilization.weightPct}% of weight and ${r.utilization.volumePct}% of volume`);
      reasons.push(`${r.deadheadKm} km empty run to first pickup`);
      if (totals.requires.length) reasons.push(`Has required equipment: ${totals.requires.join(', ')}`);
      o.reasons = reasons;
    });

    return { totals, engine, mode: 'single', options, unassignedRefs: [] };
  }

  // --- Mode 2: nothing fits alone -> let the optimizer split across the available fleet
  const r = await solve(available, shipments);
  const routes = r.routes.map((sr) => buildRoute(sr, available[sr.vehicleIndex], shipments));
  const unassignedRefs = r.unassigned.map((j) => shipments[j].ref);
  const options = routes.length
    ? [{
        mode: 'split',
        routes,
        ...summarize(routes),
        reasons: [
          `No single available vehicle can carry ${totals.weightKg.toLocaleString('en')} kg and ${totals.volumeM3.toLocaleString('en')} m³${totals.requires.length ? ` with ${totals.requires.join(', ')} equipment` : ''}`,
          `Split across ${routes.length} vehicles by the optimizer`,
          ...(unassignedRefs.length ? [`${unassignedRefs.length} ${unassignedRefs.length === 1 ? 'shipment fits' : 'shipments fit'} no available vehicle`] : [])
        ]
      }]
    : [];
  return { totals, engine: r.engine, mode: 'split', options, unassignedRefs };
}
