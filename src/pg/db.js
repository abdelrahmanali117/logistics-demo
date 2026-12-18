// PostgreSQL + PostGIS data layer for the fleet planner.
// The UI and planner work with nested JSON objects, so every read is mapped from rows
// and every write is flattened into rows. That mapping lives here.
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectionPoints, vehicles, buildShipments } from '../seedData.js';
import { synonymSets } from '../searchData.js';
import { seedDrivers, SHIFT_MINUTES } from '../drivers.js';
import { config } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set, e.g. postgres://fleet:fleet@localhost:5432/fleet');
  process.exit(1);
}

// numeric -> JS number (pg returns numeric as strings by default)
pg.types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: config.poolSize
});

export async function applySchema() {
  const sql = fs.readFileSync(path.join(__dirname, '..', '..', 'postgres', 'schema.sql'), 'utf8');
  await pool.query(sql);
}

export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// ---------- row <-> object mapping ----------
export const VEHICLE_COLS = `v.id, v.plate, v.name, v.type, v.weight_kg, v.volume_m3, v.cost_per_km, v.features, v.status,
  ST_AsGeoJSON(v.location)::json AS location`;

export const toVehicle = (r) => ({
  _id: r.id,
  plate: r.plate,
  name: r.name,
  type: r.type,
  capacity: { weightKg: r.weight_kg, volumeM3: r.volume_m3 },
  costPerKm: r.cost_per_km,
  features: r.features,
  status: r.status,
  location: r.location,
  ...(r.distance_m != null ? { distanceToPickupsM: r.distance_m } : {})
});

export const SHIPMENT_SELECT = `
  SELECT s.id, s.ref, s.consignee, s.consignee_ar, s.description, s.weight_kg, s.volume_m3, s.requires, s.status, s.created_at,
         cp.code AS pickup_code, cp.name AS pickup_name, ST_AsGeoJSON(cp.location)::json AS pickup_location,
         s.dest_name, s.dest_name_ar, ST_AsGeoJSON(s.dest_location)::json AS dest_location
  FROM shipments s
  JOIN collection_points cp ON cp.id = s.pickup_point_id`;

export const toShipment = (r) => ({
  _id: r.id,
  ref: r.ref,
  consignee: r.consignee,
  consigneeAr: r.consignee_ar,
  description: r.description,
  weightKg: r.weight_kg,
  volumeM3: r.volume_m3,
  requires: r.requires,
  status: r.status,
  createdAt: r.created_at,
  pickup: { code: r.pickup_code, name: r.pickup_name, location: r.pickup_location },
  destination: { name: r.dest_name, nameAr: r.dest_name_ar, location: r.dest_location }
});

// One route plan = route_plans + vehicles + route_stops + route_stop_shipments + shipments
export const PLAN_SELECT = `
  SELECT p.id, p.status, p.engine, ST_AsGeoJSON(p.geometry)::json AS geometry,
         p.distance_km, p.duration_min, p.deadhead_km, p.cost_aed,
         p.load_weight_kg, p.load_volume_m3, p.util_weight_pct, p.util_volume_pct, p.created_at,
         p.vehicle_id,
         json_build_object('plate', v.plate, 'name', v.name, 'type', v.type,
           'capacity', json_build_object('weightKg', v.weight_kg, 'volumeM3', v.volume_m3),
           'costPerKm', v.cost_per_km, 'features', v.features) AS vehicle,
         (SELECT coalesce(json_agg(st ORDER BY st.seq), '[]'::json) FROM (
            SELECT rs.seq, rs.type, rs.name, ST_AsGeoJSON(rs.location)::json AS location,
                   rs.arrival_min AS "arrivalMin", rs.cumulative_km AS "cumulativeKm",
                   coalesce((SELECT array_agg(sh.ref ORDER BY sh.ref)
                             FROM route_stop_shipments rss JOIN shipments sh ON sh.id = rss.shipment_id
                             WHERE rss.plan_id = rs.plan_id AND rss.seq = rs.seq), '{}') AS "shipmentRefs"
            FROM route_stops rs WHERE rs.plan_id = p.id) st) AS stops,
         (SELECT coalesce(array_agg(sh.id ORDER BY sh.ref), '{}') FROM shipments sh WHERE sh.plan_id = p.id) AS shipment_ids,
         (SELECT coalesce(array_agg(sh.ref ORDER BY sh.ref), '{}') FROM shipments sh WHERE sh.plan_id = p.id) AS shipment_refs
  FROM route_plans p
  JOIN vehicles v ON v.id = p.vehicle_id`;

export const toPlan = (r) => ({
  _id: r.id,
  status: r.status,
  engine: r.engine,
  vehicleId: r.vehicle_id,
  vehicle: r.vehicle,
  shipmentIds: r.shipment_ids,
  shipmentRefs: r.shipment_refs,
  stops: r.stops.map((s) => ({ ...s, location: s.location })),
  geometry: r.geometry,
  distanceKm: r.distance_km,
  durationMin: r.duration_min,
  deadheadKm: r.deadhead_km,
  costAED: r.cost_aed,
  load: { weightKg: r.load_weight_kg, volumeM3: r.load_volume_m3 },
  utilization: { weightPct: r.util_weight_pct, volumePct: r.util_volume_pct },
  createdAt: r.created_at
});

const geo = (g) => JSON.stringify(g);

export async function seed() {
  await tx(async (c) => {
    // TRUNCATE empties every table at once, including the 1M-record test data
    await c.query(`TRUNCATE pod_events, route_stop_shipments, route_stops, shipments, route_plans, driver_shifts, driver_certifications,
                   drivers, vehicles, collection_points, suggestions, incidents, search_synonyms, bench_meta CASCADE`);
    for (const cp of collectionPoints) {
      await c.query(
        `INSERT INTO collection_points (code, name, area, location) VALUES ($1, $2, $3, ST_GeomFromGeoJSON($4)::geography)`,
        [cp.code, cp.name, cp.area, geo(cp.location)]
      );
    }
    for (const v of vehicles) {
      await c.query(
        `INSERT INTO vehicles (plate, name, type, weight_kg, volume_m3, cost_per_km, features, status, location)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ST_GeomFromGeoJSON($9)::geography)`,
        [v.plate, v.name, v.type, v.capacity.weightKg, v.capacity.volumeM3, v.costPerKm, v.features, v.status, geo(v.location)]
      );
    }
    for (const s of buildShipments(30)) {
      await c.query(
        `INSERT INTO shipments (ref, consignee, consignee_ar, description, weight_kg, volume_m3, requires, pickup_point_id,
                                dest_name, dest_name_ar, dest_location, status, created_at)
         SELECT $1, $2, $3, $4, $5, $6, $7, cp.id, $9, $10, ST_GeomFromGeoJSON($11)::geography, $12, $13
         FROM collection_points cp WHERE cp.code = $8`,
        [s.ref, s.consignee, s.consigneeAr, s.description, s.weightKg, s.volumeM3, s.requires, s.pickup.code,
         s.destination.name, s.destination.nameAr, geo(s.destination.location), s.status, s.createdAt]
      );
    }
    await seedSearch(c);
    await seedDriversPg(c);
  });
}

// One driver = a drivers row, a row per certificate and a row for today's shift
export async function seedDriversPg(c) {
  for (const d of seedDrivers()) {
    const { rows: [{ id }] } = await c.query(
      `INSERT INTO drivers (employee_id, name, name_ar, phone, languages, licence_number, licence_classes, licence_expires, base_point_id, status)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, cp.id, $10 FROM collection_points cp WHERE cp.code = $9 RETURNING id`,
      [d.employeeId, d.name, d.nameAr, d.phone, d.languages, d.licence.number, d.licence.classes, d.licence.expires, d.baseCode, d.status]
    );
    for (const cert of d.certifications) {
      await c.query(`INSERT INTO driver_certifications (driver_id, type, expires_on) VALUES ($1, $2, $3)`, [id, cert.type, cert.expires]);
    }
    await c.query(`INSERT INTO driver_shifts (driver_id, shift_date, minutes_left) VALUES ($1, current_date, $2)`, [id, d.minutesLeft]);
  }
}

// Shifts are per day: open today's shift for every driver who doesn't have one yet
export const ensureShifts = (q = pool) =>
  q.query(`INSERT INTO driver_shifts (driver_id, shift_date, minutes_left) SELECT id, current_date, ${SHIFT_MINUTES} FROM drivers ON CONFLICT DO NOTHING`);

const incidentsSeed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'incidents.seed.json'), 'utf8'));
export const toVector = (v) => `[${v.join(',')}]`;

export async function seedSearch(c) {
  await c.query('TRUNCATE incidents, search_synonyms');
  for (const [i, set] of synonymSets.entries()) {
    for (const term of set) await c.query('INSERT INTO search_synonyms (set_id, term) VALUES ($1, $2) ON CONFLICT DO NOTHING', [i, term.toLowerCase()]);
  }
  for (const x of incidentsSeed) {
    await c.query(
      `INSERT INTO incidents (note, category, variant, resolution, hub, plate, shipment_ref, created_at, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::vector)`,
      [x.note, x.category, x.variant, x.resolution, x.hub, x.plate, x.shipmentRef, x.createdAt, toVector(x.embedding)]
    );
  }
}
