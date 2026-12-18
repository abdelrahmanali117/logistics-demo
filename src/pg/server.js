// Fleet planner API on PostgreSQL + PostGIS. Same endpoints and responses as src/server.js
// (the MongoDB version), so the same UI runs against either database.
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../config.js';
import { solve } from '../routing.js';
import { suggest, buildRoute } from '../planner.js';
import { solveStraightLine } from '../routing.js';
import { BENCH_TESTS, SEARCH_QUERIES, INCIDENT_QUERIES, runBench, benchParams, benchCors } from '../benchStats.js';
import { scaleSizes, scaleShipment, scaleIncident, scalePlan, newProgress } from '../scaleData.js';
import { assignDrivers, tripShape } from '../drivers.js';
import { randomUUID } from 'node:crypto';
import { pool, tx, applySchema, seed, seedDriversPg, ensureShifts, VEHICLE_COLS, toVehicle, SHIPMENT_SELECT, toShipment, PLAN_SELECT, toPlan, toVector } from './db.js';
import { embedQuery, embedPassages, warmUp } from '../embed.js';
import { incidentCategoryLabel } from '../searchData.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', '..', 'public')));
app.use('/vendor/maplibre', express.static(path.join(__dirname, '..', '..', 'node_modules', 'maplibre-gl', 'dist')));

const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message });
});
const httpError = (status, message) => Object.assign(new Error(message), { status });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (id) => {
  if (!UUID.test(String(id))) throw httpError(400, `Invalid id: ${id}`);
  return String(id);
};
const tidy = (sql) => sql.replace(/\n\s+/g, '\n  ').trim();

// ---------- read ----------
app.get('/api/state', wrap(async (_req, res) => {
  const [v, cp, s, p] = await Promise.all([
    pool.query(`SELECT ${VEHICLE_COLS} FROM vehicles v ORDER BY v.weight_kg`),
    pool.query(`SELECT id, code, name, area, ST_AsGeoJSON(location)::json AS location FROM collection_points`),
    pool.query(`${SHIPMENT_SELECT} WHERE s.status IN ('pending', 'assigned') ORDER BY s.ref`),
    pool.query(`${PLAN_SELECT} WHERE p.status = 'active' ORDER BY p.created_at DESC`)
  ]);
  res.json({
    vehicles: v.rows.map(toVehicle),
    collectionPoints: cp.rows.map((r) => ({ _id: r.id, code: r.code, name: r.name, area: r.area, location: r.location })),
    shipments: s.rows.map(toShipment),
    plans: p.rows.map(toPlan),
    routingMode: config.routingMode
  });
}));

app.get('/api/stats', wrap(async (_req, res) => {
  const { rows: [r] } = await pool.query(`
    SELECT
      (SELECT json_build_object('count', count(*), 'weightKg', coalesce(sum(weight_kg), 0), 'volumeM3', coalesce(sum(volume_m3), 0))
         FROM shipments WHERE status = 'pending') AS pending,
      (SELECT count(*)::int FROM shipments WHERE status = 'delivered') AS delivered,
      (SELECT coalesce(json_object_agg(status, n), '{}'::json) FROM (SELECT status, count(*) n FROM vehicles GROUP BY status) f) AS fleet,
      (SELECT json_build_object('count', count(*), 'distanceKm', coalesce(sum(distance_km), 0), 'avgWeightPct', coalesce(avg(util_weight_pct), 0))
         FROM route_plans WHERE status = 'active') AS "activeRoutes"`);
  res.json(r);
}));

// ---------- suggest ----------
const TOTALS_SQL = `
  SELECT count(*)::int AS count,
         coalesce(sum(s.weight_kg), 0) AS weight_kg,
         coalesce(sum(s.volume_m3), 0) AS volume_m3,
         coalesce((SELECT array_agg(DISTINCT r) FROM shipments s2, unnest(s2.requires) r WHERE s2.id = ANY($1::uuid[])), '{}') AS requires,
         ST_AsGeoJSON(ST_Centroid(ST_Collect(cp.location::geometry)))::json AS anchor
  FROM shipments s
  JOIN collection_points cp ON cp.id = s.pickup_point_id
  WHERE s.id = ANY($1::uuid[]) AND s.status = 'pending'`;

const FIT_SQL = `
  SELECT ${VEHICLE_COLS},
         ST_Distance(v.location, ST_GeomFromGeoJSON($4)::geography) AS distance_m
  FROM vehicles v
  WHERE v.status = 'available'
    AND v.weight_kg >= $1 AND v.volume_m3 >= $2
    AND v.features @> $3::text[]
  ORDER BY v.location <-> ST_GeomFromGeoJSON($4)::geography
  LIMIT $5`;

// Licence classes are an array column; certificates and shifts are their own tables
const DRIVER_SQL = `
  SELECT d.id, d.employee_id, d.name, d.name_ar, d.phone, d.licence_number, sh.minutes_left,
         ST_Distance(cp.location, ST_GeomFromGeoJSON($1)::geography) AS distance_m,
         coalesce((SELECT array_agg(c.type ORDER BY c.type) FROM driver_certifications c
                   WHERE c.driver_id = d.id AND c.expires_on > current_date), '{}') AS certifications
  FROM drivers d
  JOIN collection_points cp ON cp.id = d.base_point_id
  JOIN driver_shifts sh ON sh.driver_id = d.id AND sh.shift_date = current_date
  WHERE d.status = 'available'
    AND NOT (d.id = ANY($2::uuid[]))
    AND $3 = ANY(d.licence_classes)
    AND d.licence_expires > current_date
    AND sh.minutes_left >= $4
    AND NOT EXISTS (
      SELECT 1 FROM unnest($5::text[]) AS need(type)
      WHERE NOT EXISTS (SELECT 1 FROM driver_certifications c
                        WHERE c.driver_id = d.id AND c.type = need.type AND c.expires_on > current_date))
  ORDER BY cp.location <-> ST_GeomFromGeoJSON($1)::geography
  LIMIT 1`;

const toDriverMatch = (r) => ({
  _id: r.id, employeeId: r.employee_id, name: r.name, nameAr: r.name_ar, phone: r.phone,
  licenceNumber: r.licence_number, certifications: r.certifications, minutesLeft: r.minutes_left, distanceM: r.distance_m
});

app.post('/api/suggest', wrap(async (req, res) => {
  const ids = (req.body.shipmentIds || []).map(uuid);
  if (!ids.length) throw httpError(400, 'Select at least one shipment');

  const { rows: [agg] } = await pool.query(TOTALS_SQL, [ids]);
  if (!agg || agg.count !== ids.length) throw httpError(409, 'Some selected shipments are no longer pending — refresh and try again');

  const fitting = (await pool.query(FIT_SQL, [agg.weight_kg, agg.volume_m3, agg.requires, JSON.stringify(agg.anchor), config.candidatesToEvaluate])).rows.map(toVehicle);
  const shipments = (await pool.query(`${SHIPMENT_SELECT} WHERE s.id = ANY($1::uuid[]) ORDER BY s.ref`, [ids])).rows.map(toShipment);
  const available = fitting.length ? [] : (await pool.query(`SELECT ${VEHICLE_COLS} FROM vehicles v WHERE v.status = 'available'`)).rows.map(toVehicle);

  const result = await suggest({ shipments, fitting, available, solve, candidates: config.candidatesToEvaluate });
  await assignDrivers(result, async (near, needs, exclude) => {
    const { rows: [d] } = await pool.query(DRIVER_SQL, [JSON.stringify(near), exclude, needs.licenceClass, needs.minutes, needs.certs]);
    return d ? toDriverMatch(d) : null;
  }, shipments);
  const { rows: [{ id }] } = await pool.query(`INSERT INTO suggestions (payload) VALUES ($1) RETURNING id`, [{ shipmentIds: ids, ...result }]);

  res.json({
    suggestionId: id,
    ...result,
    queries: [
      { label: 'Total load & required equipment', sql: tidy(TOTALS_SQL) },
      { label: 'Vehicles that fit, nearest first', sql: tidy(FIT_SQL) },
      { label: 'Qualified driver, nearest to the vehicle', sql: tidy(DRIVER_SQL) }
    ]
  });
}));

// ---------- confirm (one transaction across vehicles, route_plans, route_stops, route_stop_shipments, shipments) ----------
app.post('/api/suggestions/:id/confirm', wrap(async (req, res) => {
  const { rows: [sug] } = await pool.query(`SELECT payload FROM suggestions WHERE id = $1`, [uuid(req.params.id)]);
  if (!sug) throw httpError(404, 'Suggestion expired — please plan again');
  const option = sug.payload.options[Number(req.body.optionIndex || 0)];
  if (!option) throw httpError(400, 'Unknown option');
  if (option.routes.some((r) => !r.driver)) throw httpError(409, 'No qualified driver is available for this option');

  const planIds = await tx(async (c) => {
    const ids = [];
    for (const r of option.routes) {
      const v = await c.query(`UPDATE vehicles SET status = 'on_route', updated_at = now() WHERE id = $1 AND status = 'available'`, [r.vehicleId]);
      if (v.rowCount !== 1) throw httpError(409, `${r.vehicle.plate} is no longer available`);

      const { rows: [plan] } = await c.query(
        `INSERT INTO route_plans (vehicle_id, driver_id, status, engine, geometry, distance_km, duration_min, deadhead_km, cost_aed,
                                  load_weight_kg, load_volume_m3, util_weight_pct, util_volume_pct)
         VALUES ($1, $12, 'active', $2, ST_GeomFromGeoJSON($3)::geography, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [r.vehicleId, sug.payload.engine, JSON.stringify(r.geometry), r.distanceKm, r.durationMin, r.deadheadKm, r.costAED,
         r.load.weightKg, r.load.volumeM3, r.utilization.weightPct, r.utilization.volumePct, r.driver.driverId]
      );
      ids.push(plan.id);

      const d = await c.query(`UPDATE drivers SET status = 'on_trip', current_plan_id = $1 WHERE id = $2 AND status = 'available'`, [plan.id, r.driver.driverId]);
      if (d.rowCount !== 1) throw httpError(409, `${r.driver.name} is no longer available`);

      const s = await c.query(
        `UPDATE shipments SET status = 'assigned', plan_id = $1, assigned_at = now() WHERE id = ANY($2::uuid[]) AND status = 'pending'`,
        [plan.id, r.shipmentIds]
      );
      if (s.rowCount !== r.shipmentIds.length) throw httpError(409, 'Some shipments were already assigned');

      for (const st of r.stops) {
        await c.query(
          `INSERT INTO route_stops (plan_id, seq, type, name, location, arrival_min, cumulative_km)
           VALUES ($1, $2, $3, $4, ST_GeomFromGeoJSON($5)::geography, $6, $7)`,
          [plan.id, st.seq, st.type, st.name, JSON.stringify(st.location), st.arrivalMin, st.cumulativeKm]
        );
        if (st.shipmentRefs.length) {
          await c.query(
            `INSERT INTO route_stop_shipments (plan_id, seq, shipment_id) SELECT $1, $2, id FROM shipments WHERE ref = ANY($3::text[])`,
            [plan.id, st.seq, st.shipmentRefs]
          );
        }
      }
    }
    await c.query(`DELETE FROM suggestions WHERE id = $1`, [req.params.id]);
    return ids;
  });
  res.json({ planIds });
}));

// ---------- complete a route ----------
async function completeTrip(c, id) {
  const { rows: [p] } = await c.query(
    `UPDATE route_plans SET status = 'completed', completed_at = now() WHERE id = $1 AND status = 'active'
     RETURNING vehicle_id, driver_id, duration_min`, [id]);
  if (!p) throw httpError(404, 'Active plan not found');
  await c.query(`UPDATE shipments SET status = 'delivered', delivered_at = now() WHERE plan_id = $1 AND status = 'assigned'`, [id]);
  await c.query(
    `UPDATE vehicles SET status = 'available', updated_at = now(),
       location = (SELECT location FROM route_stops WHERE plan_id = $1 ORDER BY seq DESC LIMIT 1)
     WHERE id = $2`, [id, p.vehicle_id]);
  if (p.driver_id) {
    await c.query(`UPDATE drivers SET status = 'available', current_plan_id = NULL WHERE id = $1`, [p.driver_id]);
    await c.query(`UPDATE driver_shifts SET minutes_left = greatest(0, minutes_left - $2) WHERE driver_id = $1 AND shift_date = current_date`, [p.driver_id, p.duration_min]);
  }
}

app.post('/api/plans/:id/complete', wrap(async (req, res) => {
  const id = uuid(req.params.id);
  await tx((c) => completeTrip(c, id));
  res.json({ ok: true });
}));

// ---------- drivers ----------
const DRIVERS_SQL = `
  SELECT d.id, d.employee_id, d.name, d.name_ar, d.phone, d.languages, d.licence_number, d.licence_classes, d.licence_expires,
         d.status, d.current_plan_id, json_build_object('code', cp.code, 'name', cp.name) AS base,
         coalesce(sh.minutes_left, 0) AS minutes_left,
         coalesce((SELECT json_agg(json_build_object('type', c.type, 'expires', c.expires_on) ORDER BY c.type)
                   FROM driver_certifications c WHERE c.driver_id = d.id), '[]'::json) AS certifications
  FROM drivers d
  JOIN collection_points cp ON cp.id = d.base_point_id
  LEFT JOIN driver_shifts sh ON sh.driver_id = d.id AND sh.shift_date = current_date
  ORDER BY d.employee_id`;

app.get('/api/drivers', wrap(async (_req, res) => {
  await ensureShifts();
  const { rows } = await pool.query(DRIVERS_SQL);
  res.json({
    drivers: rows.map((r) => ({
      _id: r.id, employeeId: r.employee_id, name: r.name, nameAr: r.name_ar, phone: r.phone, languages: r.languages,
      licence: { number: r.licence_number, classes: r.licence_classes, expires: r.licence_expires },
      certifications: r.certifications, status: r.status, currentPlanId: r.current_plan_id, base: r.base, minutesLeft: r.minutes_left
    })),
    query: { sql: tidy(DRIVERS_SQL) }
  });
}));

// ---------- the driver's trip: 9 tables ----------
const TRIP_SQL = `
  SELECT p.id, p.status, p.distance_km, p.duration_min, ST_AsGeoJSON(p.geometry)::json AS geometry,
         json_build_object('plate', v.plate, 'name', v.name, 'type', v.type) AS vehicle,
         CASE WHEN d.id IS NULL THEN NULL ELSE json_build_object(
           'driverId', d.id, 'employeeId', d.employee_id, 'name', d.name, 'nameAr', d.name_ar, 'phone', d.phone,
           'licenceNumber', d.licence_number,
           'certifications', coalesce((SELECT json_agg(c.type ORDER BY c.type) FROM driver_certifications c WHERE c.driver_id = d.id), '[]'::json)) END AS driver,
         (SELECT coalesce(json_agg(json_build_object(
                   'seq', rs.seq, 'type', rs.type, 'name', rs.name, 'location', ST_AsGeoJSON(rs.location)::json, 'arrivalMin', rs.arrival_min,
                   'shipmentRefs', coalesce((SELECT json_agg(sh.ref ORDER BY sh.ref) FROM route_stop_shipments rss
                                             JOIN shipments sh ON sh.id = rss.shipment_id
                                             WHERE rss.plan_id = rs.plan_id AND rss.seq = rs.seq), '[]'::json)) ORDER BY rs.seq), '[]'::json)
            FROM route_stops rs WHERE rs.plan_id = p.id) AS stops,
         (SELECT coalesce(json_agg(json_build_object(
                   'ref', sh.ref, 'consignee', sh.consignee, 'consigneeAr', sh.consignee_ar, 'description', sh.description,
                   'weightKg', sh.weight_kg, 'volumeM3', sh.volume_m3, 'requires', sh.requires,
                   'pickup', json_build_object('code', cp.code, 'name', cp.name),
                   'destination', json_build_object('name', sh.dest_name, 'nameAr', sh.dest_name_ar)) ORDER BY sh.ref), '[]'::json)
            FROM shipments sh JOIN collection_points cp ON cp.id = sh.pickup_point_id
            WHERE sh.id IN (SELECT shipment_id FROM route_stop_shipments WHERE plan_id = p.id)) AS manifest,
         (SELECT coalesce(json_agg(json_build_object('seq', e.seq, 'ref', sh.ref, 'status', e.status, 'receivedBy', e.received_by,
                   'note', e.note, 'at', e.at) ORDER BY e.seq, sh.ref), '[]'::json)
            FROM pod_events e JOIN shipments sh ON sh.id = e.shipment_id WHERE e.plan_id = p.id) AS pod
  FROM route_plans p
  JOIN vehicles v ON v.id = p.vehicle_id
  LEFT JOIN drivers d ON d.id = p.driver_id
  WHERE p.id = $1`;

const tripOf = (r) => tripShape({
  plan: { _id: r.id, status: r.status, distanceKm: r.distance_km, durationMin: r.duration_min, geometry: r.geometry },
  vehicle: r.vehicle, driver: r.driver, stops: r.stops, manifest: r.manifest, pod: r.pod
});

app.get('/api/trips', wrap(async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT p.id, json_build_object('plate', v.plate, 'name', v.name) AS vehicle,
           CASE WHEN d.id IS NULL THEN NULL ELSE json_build_object('name', d.name, 'employeeId', d.employee_id) END AS driver
    FROM route_plans p JOIN vehicles v ON v.id = p.vehicle_id LEFT JOIN drivers d ON d.id = p.driver_id
    WHERE p.status = 'active' ORDER BY p.created_at DESC`);
  res.json({ trips: rows.map((r) => ({ _id: r.id, vehicle: r.vehicle, driver: r.driver })) });
}));

app.get('/api/trips/:id', wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(TRIP_SQL, [uuid(req.params.id)]);
  if (!r) throw httpError(404, 'Trip not found');
  res.json({ trip: tripOf(r), query: { label: 'The whole trip', sql: tidy(TRIP_SQL), reads: '9 tables' } });
}));

// ---------- proof of delivery: a row per shipment, then check whether the trip is finished ----------
app.post('/api/trips/:id/pod', wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const seq = Number(req.body.seq);
  const status = req.body.status === 'failed' ? 'failed' : 'delivered';
  const receivedBy = String(req.body.receivedBy || '').trim().slice(0, 80);
  if (status === 'delivered' && !receivedBy) throw httpError(400, 'Who received it?');
  const note = String(req.body.note || '').trim().slice(0, 300) || null;

  const completed = await tx(async (c) => {
    const { rows: [p] } = await c.query(`SELECT status FROM route_plans WHERE id = $1 FOR UPDATE`, [id]);
    if (!p || p.status !== 'active') throw httpError(404, 'Active trip not found');
    const { rows: [st] } = await c.query(`SELECT type FROM route_stops WHERE plan_id = $1 AND seq = $2`, [id, seq]);
    if (!st || st.type !== 'drop') throw httpError(400, 'Not a drop-off stop on this trip');
    const ins = await c.query(
      `INSERT INTO pod_events (plan_id, seq, shipment_id, status, received_by, note, location)
       SELECT rss.plan_id, rss.seq, rss.shipment_id, $3, $4, $5, rs.location
       FROM route_stop_shipments rss JOIN route_stops rs USING (plan_id, seq)
       WHERE rss.plan_id = $1 AND rss.seq = $2
       ON CONFLICT (plan_id, shipment_id) DO NOTHING`, [id, seq, status, receivedBy || null, note]);
    if (ins.rowCount === 0) throw httpError(409, 'Delivery already recorded for this stop');
    const atStop = `SELECT shipment_id FROM route_stop_shipments WHERE plan_id = $1 AND seq = $2`;
    if (status === 'delivered') {
      await c.query(`UPDATE shipments SET status = 'delivered', delivered_at = now() WHERE id IN (${atStop})`, [id, seq]);
    } else {
      await c.query(`UPDATE shipments SET status = 'pending', plan_id = NULL, assigned_at = NULL WHERE id IN (${atStop})`, [id, seq]);
    }
    const { rows: [{ left }] } = await c.query(
      `SELECT count(*)::int AS left FROM route_stops rs
       WHERE rs.plan_id = $1 AND rs.type = 'drop'
         AND NOT EXISTS (SELECT 1 FROM pod_events e WHERE e.plan_id = rs.plan_id AND e.seq = rs.seq)`, [id]);
    if (left === 0) await completeTrip(c, id);
    return left === 0;
  });
  res.json({ ok: true, completed });
}));

// ---------- geo query on stored routes ----------
const NEAR_SQL = `
  SELECT p.id, json_build_object('plate', v.plate, 'name', v.name) AS vehicle,
         round(ST_Distance(p.geometry, q.pt)) AS distance_m
  FROM route_plans p
  JOIN vehicles v ON v.id = p.vehicle_id,
       (SELECT ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography AS pt) q
  WHERE p.status = 'active' AND ST_DWithin(p.geometry, q.pt, $3)
  ORDER BY distance_m`;

app.get('/api/plans/near', wrap(async (req, res) => {
  const lng = Number(req.query.lng), lat = Number(req.query.lat), km = Number(req.query.km || 2);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) throw httpError(400, 'lng and lat are required');
  const { rows } = await pool.query(NEAR_SQL, [lng, lat, km * 1000]);
  res.json({ plans: rows.map((r) => ({ _id: r.id, vehicle: r.vehicle, distanceM: r.distance_m })), query: { sql: tidy(NEAR_SQL) } });
}));

// ---------- feature 1: shipment search (full-text + pg_trgm + app-side synonyms) ----------
const tokensOf = (q) => (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).slice(0, 8);

// Synonyms have to be expanded by the app: build "(term:* | syn1 | syn2) & (…)" for to_tsquery
async function buildTsQuery(q) {
  const tokens = tokensOf(q);
  if (!tokens.length) return null;
  const { rows } = await pool.query(
    `SELECT a.term AS token, b.term AS synonym FROM search_synonyms a JOIN search_synonyms b USING (set_id)
     WHERE a.term = ANY($1) AND b.term <> a.term`, [tokens]);
  return tokens.map((t) => {
    const alts = [`${t}:*`, ...rows.filter((r) => r.token === t).map((r) => tokensOf(r.synonym).join(' <-> '))];
    return `(${alts.join(' | ')})`;
  }).join(' & ');
}

const SHIPMENT_SEARCH_SQL = `
  WITH p AS (
    SELECT to_tsquery('english', $2) AS en_q, to_tsquery('arabic', $2) AS ar_q, $1::text AS raw
  ),
  matched AS (
    SELECT s.id, s.status, s.requires, cp.code AS hub,
           greatest(ts_rank(s.search_en, p.en_q), ts_rank(s.search_ar, p.ar_q),
                    similarity(s.consignee, p.raw), similarity(coalesce(s.consignee_ar, ''), p.raw)) AS score
    FROM shipments s
    JOIN collection_points cp ON cp.id = s.pickup_point_id, p
    WHERE s.status = ANY ($6::text[])
      AND (s.search_en @@ p.en_q OR s.search_ar @@ p.ar_q
           OR s.consignee % p.raw OR s.consignee_ar % p.raw)
      AND ($3::text IS NULL OR cp.code = $3)
      AND ($4::text IS NULL OR s.status = $4)
      AND ($5::text IS NULL OR $5 = ANY (s.requires))
  )
  SELECT
    (SELECT coalesce(json_agg(json_build_object('id', id, 'score', score) ORDER BY score DESC), '[]')
       FROM (SELECT id, score FROM matched ORDER BY score DESC LIMIT 30) top) AS hits,
    (SELECT count(*)::int FROM matched) AS total,
    (SELECT coalesce(json_agg(json_build_object('key', status, 'count', n) ORDER BY n DESC), '[]')
       FROM (SELECT status, count(*) n FROM matched GROUP BY status) f) AS status_facet,
    (SELECT coalesce(json_agg(json_build_object('key', hub, 'count', n) ORDER BY n DESC), '[]')
       FROM (SELECT hub, count(*) n FROM matched GROUP BY hub) f) AS hub_facet,
    (SELECT coalesce(json_agg(json_build_object('key', r, 'count', n) ORDER BY n DESC), '[]')
       FROM (SELECT r, count(*) n FROM matched, unnest(requires) r GROUP BY r) f) AS requires_facet`;

app.get('/api/search/shipments', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (!q) throw httpError(400, 'Type something to search');
  const t0 = performance.now();
  const tsq = await buildTsQuery(q);
  if (!tsq) return res.json({ results: [], total: 0, facets: { status: [], hub: [], requires: [] }, tookMs: 0, query: { sql: tidy(SHIPMENT_SEARCH_SQL) } });
  const { rows: [r] } = await pool.query(SHIPMENT_SEARCH_SQL, [q, tsq, req.query.hub || null, req.query.status || null, req.query.requires || null, ['pending', 'assigned']]);
  const ids = r.hits.map((h) => h.id);
  const docs = ids.length ? (await pool.query(`${SHIPMENT_SELECT} WHERE s.id = ANY($1::uuid[])`, [ids])).rows.map(toShipment) : [];
  const byId = new Map(docs.map((d) => [d._id, d]));
  const tookMs = Math.round((performance.now() - t0) * 10) / 10;
  res.json({
    results: r.hits.map((h) => ({ ...byId.get(h.id), score: h.score })),
    total: r.total,
    facets: { status: r.status_facet, hub: r.hub_facet, requires: r.requires_facet },
    tookMs,
    query: { sql: `-- to_tsquery built by the app, with synonyms expanded:\n-- ${tsq}\n${tidy(SHIPMENT_SEARCH_SQL)}` }
  });
}));

// ---------- feature 2: similar incidents (pgvector, full-text, hybrid via SQL rank fusion) ----------
const INCIDENT_COLS = `i.id, i.note, i.category, i.variant, i.resolution, i.hub, i.plate, i.shipment_ref, i.created_at`;
const toIncident = (r) => ({
  _id: r.id, note: r.note, category: r.category, variant: r.variant, categoryLabel: incidentCategoryLabel[r.category] || r.category,
  resolution: r.resolution, hub: r.hub, plate: r.plate, shipmentRef: r.shipment_ref, createdAt: r.created_at, score: r.score
});

const INCIDENT_SQL = {
  vector: `
    SELECT ${INCIDENT_COLS}, 1 - (i.embedding <=> $1::vector) AS score
    FROM incidents i
    WHERE ($2::text IS NULL OR i.hub = $2)
    ORDER BY i.embedding <=> $1::vector
    LIMIT 20`,
  text: `
    SELECT ${INCIDENT_COLS}, ts_rank(i.note_tsv, q.q) AS score
    FROM incidents i, (SELECT websearch_to_tsquery('english', $1) || websearch_to_tsquery('arabic', $1) AS q) q
    WHERE i.note_tsv @@ q.q AND ($2::text IS NULL OR i.hub = $2)
    ORDER BY score DESC
    LIMIT 20`,
  hybrid: `
    WITH meaning AS (
      SELECT i.id, row_number() OVER (ORDER BY i.embedding <=> $1::vector) AS rank
      FROM incidents i
      WHERE ($3::text IS NULL OR i.hub = $3)
      ORDER BY i.embedding <=> $1::vector
      LIMIT 40
    ),
    keywords AS (
      SELECT i.id, row_number() OVER (ORDER BY ts_rank(i.note_tsv, q.q) DESC) AS rank
      FROM incidents i, (SELECT websearch_to_tsquery('english', $2) || websearch_to_tsquery('arabic', $2) AS q) q
      WHERE i.note_tsv @@ q.q AND ($3::text IS NULL OR i.hub = $3)
      ORDER BY ts_rank(i.note_tsv, q.q) DESC
      LIMIT 40
    ),
    fused AS (
      SELECT id, sum(1.0 / (60 + rank)) AS score
      FROM (SELECT * FROM meaning UNION ALL SELECT * FROM keywords) u
      GROUP BY id
    )
    SELECT ${INCIDENT_COLS}, f.score
    FROM fused f JOIN incidents i ON i.id = f.id
    ORDER BY f.score DESC
    LIMIT 20`
};

app.get('/api/incidents/search', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 500);
  if (!q) throw httpError(400, 'Describe the problem first');
  const mode = ['vector', 'text', 'hybrid'].includes(req.query.mode) ? req.query.mode : 'hybrid';
  const hub = req.query.hub ? String(req.query.hub) : null;

  const t0 = performance.now();
  const vector = mode === 'text' ? null : toVector(await embedQuery(q));
  const embedMs = Math.round(performance.now() - t0);
  const params = mode === 'vector' ? [vector, hub] : mode === 'text' ? [q, hub] : [vector, q, hub];
  const t1 = performance.now();
  const { rows } = await pool.query(INCIDENT_SQL[mode], params);
  const tookMs = Math.round((performance.now() - t1) * 10) / 10;
  res.json({
    results: rows.map(toIncident),
    method: mode === 'hybrid' ? 'hybrid (rank fusion in SQL)' : mode,
    embedMs,
    tookMs,
    query: { sql: tidy(INCIDENT_SQL[mode]) }
  });
}));

app.post('/api/incidents', wrap(async (req, res) => {
  const note = String(req.body.note || '').trim().slice(0, 500);
  const hub = String(req.body.hub || '');
  if (!note) throw httpError(400, 'Write the incident note first');
  if (!hub) throw httpError(400, 'Choose the collection point first');
  const [embedding] = await embedPassages([note]);
  const vec = toVector(embedding);
  const { rows: [top] } = await pool.query(`SELECT category FROM incidents ORDER BY embedding <=> $1::vector LIMIT 1`, [vec]);
  const category = top?.category || 'unclassified';
  const { rows: [ins] } = await pool.query(
    `INSERT INTO incidents (note, category, hub, plate, embedding) VALUES ($1, $2, $3, $4, $5::vector) RETURNING id`,
    [note, category, hub, req.body.plate || null, vec]);
  res.json({ _id: ins.id, category, categoryLabel: incidentCategoryLabel[category] || category });
}));

// ---------- latency benchmark (same operations as the MongoDB version, see src/server.js) ----------
let benchVectors = null;
async function benchContext() {
  benchVectors ??= (await Promise.all(INCIDENT_QUERIES.map((q) => embedQuery(q)))).map(toVector);
  // random samples, so reads spread across the whole data set rather than hitting one cached record
  const [refs, points, plans, vehicle, pending] = await Promise.all([
    pool.query('SELECT ref FROM shipments ORDER BY random() LIMIT 2000').then((r) => r.rows.map((x) => x.ref)),
    pool.query('SELECT ST_AsGeoJSON(location)::json AS location FROM collection_points').then((r) => r.rows.map((x) => x.location)),
    pool.query(`SELECT id, ST_AsGeoJSON(ST_StartPoint(geometry::geometry))::json AS start FROM route_plans ORDER BY random() LIMIT 500`)
      .then((r) => r.rows.map((x) => ({ id: x.id, start: x.start.coordinates }))),
    pool.query(`SELECT ${VEHICLE_COLS} FROM vehicles v WHERE v.status = 'available' AND v.weight_kg >= 3000 LIMIT 1`).then((r) => (r.rows[0] ? toVehicle(r.rows[0]) : null)),
    pool.query(`${SHIPMENT_SELECT} WHERE s.status = 'pending' AND cardinality(s.requires) = 0 ORDER BY s.weight_kg LIMIT 3`).then((r) => r.rows.map(toShipment))
  ]);
  let txRoute = null;
  if (vehicle && pending.length) {
    const solved = solveStraightLine([vehicle], pending);
    if (solved.routes.length) txRoute = buildRoute(solved.routes[0], vehicle, pending);
  }
  return { refs, points, plans, plan: plans[0] || null, vehicle, txRoute, vectors: benchVectors, driverNeeds: DRIVER_NEEDS };
}

async function counts() {
  const { rows: [r] } = await pool.query(`SELECT (SELECT count(*) FROM shipments)::int AS shipments,
    (SELECT count(*) FROM incidents)::int AS incidents, (SELECT count(*) FROM route_plans)::int AS "routePlans",
    (SELECT count(*) FROM drivers)::int AS drivers`);
  return r;
}

// all stored routes (active and historical), up to 50 nearest, same as the MongoDB benchmark
// Up to 50 stored routes passing within 2 km, unsorted: the same work as the MongoDB test
const BENCH_NEAR_SQL = `
  SELECT p.id, json_build_object('plate', v.plate, 'name', v.name) AS vehicle,
         (SELECT array_agg(sh.ref) FROM shipments sh WHERE sh.plan_id = p.id) AS shipment_refs
  FROM route_plans p
  JOIN vehicles v ON v.id = p.vehicle_id
  WHERE ST_DWithin(p.geometry, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
  LIMIT 50`;

function benchUnavailable(t, ctx) {
  if (t.needs === 'a dispatched trip' && !ctx.plan) return 'Dispatch at least one trip first';
  if (t.id === 'dispatch_tx' && !ctx.txRoute) return 'Needs an available 3-ton or bigger vehicle and a pending shipment';
  return null;
}

// Mixed driver searches: van or truck licence, sometimes cold chain, 1 to 4 hours of driving
const DRIVER_NEEDS = Array.from({ length: 12 }, (_, i) => ({ licenceClass: i % 2 ? 'heavy' : 'light', certs: i % 3 === 0 ? ['cold_chain'] : [], minutes: 60 + (i % 4) * 60 }));

const benchOps = {
  trip_read: (ctx) => (i) => pool.query(TRIP_SQL, [ctx.plans[i % ctx.plans.length].id]).then((r) => tripOf(r.rows[0])),
  match_driver: (ctx) => (i) => {
    const n = ctx.driverNeeds[i % ctx.driverNeeds.length];
    return pool.query(DRIVER_SQL, [JSON.stringify(ctx.points[i % ctx.points.length]), [], n.licenceClass, n.minutes, n.certs]);
  },
  point_read: (ctx) => (i) => pool.query(`${SHIPMENT_SELECT} WHERE s.ref = $1`, [ctx.refs[i % ctx.refs.length]]),
  state_read: () => () => Promise.all([
    pool.query(`SELECT ${VEHICLE_COLS} FROM vehicles v ORDER BY v.weight_kg`),
    pool.query(`SELECT id, code, name, area, ST_AsGeoJSON(location)::json AS location FROM collection_points`),
    pool.query(`${SHIPMENT_SELECT} WHERE s.status IN ('pending', 'assigned') ORDER BY s.ref`),
    pool.query(`${PLAN_SELECT} WHERE p.status = 'active' ORDER BY p.created_at DESC`)
  ]),
  fit_vehicles: (ctx) => (i) => pool.query(FIT_SQL, [200 + (i % 5) * 400, 1, [], JSON.stringify(ctx.points[i % ctx.points.length]), 4]),
  plan_read: (ctx) => (i) => pool.query(`${PLAN_SELECT} WHERE p.id = $1`, [ctx.plans[i % ctx.plans.length].id]),
  routes_near: (ctx) => (i) => {
    const [lng, lat] = ctx.plans[i % ctx.plans.length].start;
    return pool.query(BENCH_NEAR_SQL, [lng + 0.005, lat + 0.005, 2000]);
  },
  search_text: () => async (i) => {
    const q = SEARCH_QUERIES[i % SEARCH_QUERIES.length];
    const tsq = await buildTsQuery(q);
    return pool.query(SHIPMENT_SEARCH_SQL, [q, tsq, null, null, null, ['pending', 'assigned', 'delivered']]); // all shipments, including history
  },
  vector_search: (ctx) => (i) => pool.query(INCIDENT_SQL.vector, [ctx.vectors[i % ctx.vectors.length], null]),
  hybrid_search: (ctx) => (i) => {
    const k = i % INCIDENT_QUERIES.length;
    return pool.query(INCIDENT_SQL.hybrid, [ctx.vectors[k], INCIDENT_QUERIES[k], null]);
  },
  // The real dispatch writes (vehicle, route plan, stops, stop links, shipments) in one transaction, then rolled back
  dispatch_tx: (ctx) => async () => {
    const r = ctx.txRoute;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE vehicles SET status = 'on_route', updated_at = now() WHERE id = $1 AND status = 'available'`, [r.vehicleId]);
      const { rows: [plan] } = await c.query(
        `INSERT INTO route_plans (vehicle_id, status, engine, geometry, distance_km, duration_min, deadhead_km, cost_aed,
                                  load_weight_kg, load_volume_m3, util_weight_pct, util_volume_pct)
         VALUES ($1, 'active', 'bench', ST_GeomFromGeoJSON($2)::geography, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [r.vehicleId, JSON.stringify(r.geometry), r.distanceKm, r.durationMin, r.deadheadKm, r.costAED,
         r.load.weightKg, r.load.volumeM3, r.utilization.weightPct, r.utilization.volumePct]);
      await c.query(`UPDATE shipments SET status = 'assigned', plan_id = $1, assigned_at = now() WHERE id = ANY($2::uuid[]) AND status = 'pending'`, [plan.id, r.shipmentIds]);
      for (const st of r.stops) {
        await c.query(
          `INSERT INTO route_stops (plan_id, seq, type, name, location, arrival_min, cumulative_km)
           VALUES ($1, $2, $3, $4, ST_GeomFromGeoJSON($5)::geography, $6, $7)`,
          [plan.id, st.seq, st.type, st.name, JSON.stringify(st.location), st.arrivalMin, st.cumulativeKm]);
        if (st.shipmentRefs.length) {
          await c.query(`INSERT INTO route_stop_shipments (plan_id, seq, shipment_id) SELECT $1, $2, id FROM shipments WHERE ref = ANY($3::text[])`,
            [plan.id, st.seq, st.shipmentRefs]);
        }
      }
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  }
};

app.use('/api/bench', benchCors);

// ---------- scale-up test data (same records as the MongoDB loader, see src/scaleData.js) ----------
// The benchmark always runs on the full data set (1M shipments); the comparison page starts the load.
let scaleJob = null;
const BATCH = 5000;
const geo = (g) => JSON.stringify(g);

async function scaleState() {
  const { rows: [m] } = await pool.query(`SELECT complete FROM bench_meta WHERE key = 'scale'`);
  if (m?.complete) return 'loaded';
  if (scaleJob?.running) return 'loading';
  const { rows } = await pool.query(`SELECT 1 FROM shipments WHERE ref LIKE 'SHP-2%' LIMIT 1`);
  return rows.length ? 'partial' : 'empty';
}

async function loadScale(sizes) {
  const job = scaleJob;
  const check = () => { if (job.cancelled) throw new Error('cancelled'); };
  try {
    const planIds = Array.from({ length: sizes.plans }, () => randomUUID());

    // route_plans first: shipments reference them
    job.phase = 'trips';
    const allStops = [];
    const allPod = [];
    for (let i = 0; i < sizes.plans; i += BATCH) {
      check();
      const cols = { id: [], plate: [], emp: [], geom: [], km: [], min: [], dead: [], cost: [], w: [], v: [], uw: [], uv: [], created: [], completed: [] };
      for (let p = i; p < Math.min(i + BATCH, sizes.plans); p++) {
        const pl = scalePlan(p);
        cols.id.push(planIds[p]); cols.plate.push(pl.plate); cols.emp.push(pl.driverEmployeeId); cols.geom.push(geo(pl.geometry)); cols.km.push(pl.distanceKm);
        cols.min.push(pl.durationMin); cols.dead.push(pl.deadheadKm); cols.cost.push(pl.costAED); cols.w.push(pl.load.weightKg);
        cols.v.push(pl.load.volumeM3); cols.uw.push(pl.utilization.weightPct); cols.uv.push(pl.utilization.volumePct);
        cols.created.push(pl.createdAt); cols.completed.push(pl.completedAt);
        for (const st of pl.stops) allStops.push([planIds[p], st]);
        for (const e of pl.pod) allPod.push([planIds[p], e]);
      }
      await pool.query(
        `INSERT INTO route_plans (id, vehicle_id, driver_id, status, engine, geometry, distance_km, duration_min, deadhead_km, cost_aed,
                                  load_weight_kg, load_volume_m3, util_weight_pct, util_volume_pct, created_at, completed_at)
         SELECT u.id, v.id, d.id, 'completed', 'scale data', ST_GeomFromGeoJSON(u.geom)::geography, u.km, u.min, u.dead, u.cost,
                u.w, u.v, u.uw, u.uv, u.created, u.completed
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::numeric[], $5::int[], $6::numeric[], $7::numeric[], $8::numeric[],
                     $9::numeric[], $10::int[], $11::int[], $12::timestamptz[], $13::timestamptz[], $14::text[])
              AS u(id, plate, geom, km, min, dead, cost, w, v, uw, uv, created, completed, emp)
         JOIN vehicles v ON v.plate = u.plate
         LEFT JOIN drivers d ON d.employee_id = u.emp`,
        [cols.id, cols.plate, cols.geom, cols.km, cols.min, cols.dead, cols.cost, cols.w, cols.v, cols.uw, cols.uv, cols.created, cols.completed, cols.emp]
      );
      job.done += cols.id.length;
    }

    job.phase = 'shipments';
    for (let i = 0; i < sizes.shipments; i += BATCH) {
      check();
      const c = { ref: [], cons: [], consAr: [], desc: [], w: [], v: [], req: [], pcode: [], dname: [], dnameAr: [], dloc: [], created: [], delivered: [], plan: [] };
      for (let k = i; k < Math.min(i + BATCH, sizes.shipments); k++) {
        const s = scaleShipment(k);
        const planIdx = Math.floor(k / 2);
        c.ref.push(s.ref); c.cons.push(s.consignee); c.consAr.push(s.consigneeAr); c.desc.push(s.description); c.w.push(s.weightKg);
        c.v.push(s.volumeM3); c.req.push(s.requires.join(',')); c.pcode.push(s.pickupCode); c.dname.push(s.destName);
        c.dnameAr.push(s.destNameAr); c.dloc.push(geo(s.destLocation)); c.created.push(s.createdAt); c.delivered.push(s.deliveredAt);
        c.plan.push(planIdx < sizes.plans ? planIds[planIdx] : null);
      }
      await pool.query(
        `INSERT INTO shipments (ref, consignee, consignee_ar, description, weight_kg, volume_m3, requires, pickup_point_id,
                                dest_name, dest_name_ar, dest_location, status, created_at, delivered_at, plan_id)
         SELECT u.ref, u.cons, u.cons_ar, u.descr, u.w, u.v, coalesce(string_to_array(nullif(u.req, ''), ','), '{}'), cp.id,
                u.dname, u.dname_ar, ST_GeomFromGeoJSON(u.dloc)::geography, 'delivered', u.created, u.delivered, u.plan
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::numeric[], $6::numeric[], $7::text[], $8::text[],
                     $9::text[], $10::text[], $11::text[], $12::timestamptz[], $13::timestamptz[], $14::uuid[])
              AS u(ref, cons, cons_ar, descr, w, v, req, pcode, dname, dname_ar, dloc, created, delivered, plan)
         JOIN collection_points cp ON cp.code = u.pcode`,
        [c.ref, c.cons, c.consAr, c.desc, c.w, c.v, c.req, c.pcode, c.dname, c.dnameAr, c.dloc, c.created, c.delivered, c.plan]
      );
      job.done += c.ref.length;
    }

    job.phase = 'stops and proof of delivery';
    for (let i = 0; i < allStops.length; i += BATCH) {
      check();
      const c = { plan: [], seq: [], type: [], name: [], loc: [], arr: [], km: [] };
      const links = { plan: [], seq: [], ref: [] };
      for (const [planId, st] of allStops.slice(i, i + BATCH)) {
        c.plan.push(planId); c.seq.push(st.seq); c.type.push(st.type); c.name.push(st.name); c.loc.push(geo(st.location));
        c.arr.push(st.arrivalMin); c.km.push(st.cumulativeKm);
        for (const ref of st.shipmentRefs) { links.plan.push(planId); links.seq.push(st.seq); links.ref.push(ref); }
      }
      await pool.query(
        `INSERT INTO route_stops (plan_id, seq, type, name, location, arrival_min, cumulative_km)
         SELECT u.plan, u.seq, u.type, u.name, ST_GeomFromGeoJSON(u.loc)::geography, u.arr, u.km
         FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[], $5::text[], $6::int[], $7::numeric[]) AS u(plan, seq, type, name, loc, arr, km)`,
        [c.plan, c.seq, c.type, c.name, c.loc, c.arr, c.km]
      );
      await pool.query(
        `INSERT INTO route_stop_shipments (plan_id, seq, shipment_id)
         SELECT u.plan, u.seq, s.id FROM unnest($1::uuid[], $2::int[], $3::text[]) AS u(plan, seq, ref) JOIN shipments s ON s.ref = u.ref`,
        [links.plan, links.seq, links.ref]
      );
    }
    for (let i = 0; i < allPod.length; i += BATCH) {
      check();
      const c = { plan: [], seq: [], ref: [], by: [], at: [], loc: [] };
      for (const [planId, e] of allPod.slice(i, i + BATCH)) {
        for (const ref of e.refs) { c.plan.push(planId); c.seq.push(e.seq); c.ref.push(ref); c.by.push(e.receivedBy); c.at.push(e.at); c.loc.push(geo(e.location)); }
      }
      await pool.query(
        `INSERT INTO pod_events (plan_id, seq, shipment_id, status, received_by, at, location)
         SELECT u.plan, u.seq, s.id, 'delivered', u.by, u.at, ST_GeomFromGeoJSON(u.loc)::geography
         FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[], $5::timestamptz[], $6::text[]) AS u(plan, seq, ref, by, at, loc)
         JOIN shipments s ON s.ref = u.ref`,
        [c.plan, c.seq, c.ref, c.by, c.at, c.loc]
      );
    }

    job.phase = 'incidents';
    for (let i = 0; i < sizes.incidents; i += BATCH) {
      check();
      const c = { note: [], cat: [], variant: [], res: [], hub: [], plate: [], ref: [], created: [], emb: [] };
      for (let k = i; k < Math.min(i + BATCH, sizes.incidents); k++) {
        const x = scaleIncident(k);
        c.note.push(x.note); c.cat.push(x.category); c.variant.push(x.variant); c.res.push(x.resolution); c.hub.push(x.hub);
        c.plate.push(x.plate); c.ref.push(x.shipmentRef); c.created.push(x.createdAt); c.emb.push(toVector(x.embedding));
      }
      await pool.query(
        `INSERT INTO incidents (note, category, variant, resolution, hub, plate, shipment_ref, created_at, embedding)
         SELECT u.note, u.cat, u.variant, u.res, u.hub, u.plate, u.ref, u.created, u.emb::vector
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::timestamptz[], $9::text[])
              AS u(note, cat, variant, res, hub, plate, ref, created, emb)`,
        [c.note, c.cat, c.variant, c.res, c.hub, c.plate, c.ref, c.created, c.emb]
      );
      job.done += c.note.length;
    }
    job.phase = 'updating statistics';
    await pool.query('ANALYZE');
    await pool.query(`INSERT INTO bench_meta (key, complete) VALUES ('scale', true) ON CONFLICT (key) DO UPDATE SET complete = true, at = now()`);
    job.phase = 'done';
  } catch (e) {
    job.error = job.cancelled ? 'Cancelled by a reset' : e.message;
    if (!job.cancelled) console.error('[scale]', e);
  } finally {
    job.running = false;
    job.finishedAt = new Date().toISOString();
  }
}

// Starts the load if it isn't loaded yet. Idempotent, so the comparison page can call it on open.
app.post('/api/bench/scale', wrap(async (_req, res) => {
  const state = await scaleState();
  if (state === 'loaded' || state === 'loading') return res.json({ state, job: scaleJob, counts: await counts() });
  if (state === 'partial') await seed(); // an earlier load was interrupted: start clean
  const sizes = scaleSizes();
  scaleJob = newProgress(sizes);
  loadScale(sizes);
  res.status(202).json({ state: 'loading', job: scaleJob, counts: await counts() });
}));

app.get('/api/bench/scale', wrap(async (_req, res) => {
  res.json({ state: await scaleState(), job: scaleJob, counts: await counts() });
}));

// ---------- storage: data and index size on disk ----------
const STORAGE_GROUPS = [
  { label: 'Shipments', tables: ['shipments'] },
  { label: 'Trips (plans, stops, manifest, proof of delivery)', tables: ['route_plans', 'route_stops', 'route_stop_shipments', 'pod_events'] },
  { label: 'Incidents (text and vectors)', tables: ['incidents'] }
];

app.get('/api/bench/storage', wrap(async (_req, res) => {
  // pg_table_size includes TOAST; pg_indexes_size covers GiST, GIN, trigram and HNSW indexes
  const { rows } = await pool.query(`
    SELECT c.relname AS name, pg_table_size(c.oid)::bigint AS data, pg_indexes_size(c.oid)::bigint AS indexes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'`);
  const byName = new Map(rows.map((r) => [r.name, { data: Number(r.data), indexes: Number(r.indexes) }]));
  const named = new Set(STORAGE_GROUPS.flatMap((g) => g.tables));
  const groups = [...STORAGE_GROUPS, { label: 'Everything else', tables: rows.map((r) => r.name).filter((n) => !named.has(n) && !n.startsWith('spatial_ref_sys')) }]
    .map((g) => g.tables.reduce((t, name) => {
      const r = byName.get(name) || { data: 0, indexes: 0 };
      return { ...t, data: t.data + r.data, indexes: t.indexes + r.indexes };
    }, { label: g.label, raw: null, data: 0, indexes: 0 }));
  const total = groups.reduce((a, g) => ({ raw: null, data: a.data + g.data, indexes: a.indexes + g.indexes }), { raw: null, data: 0, indexes: 0 });
  res.json({
    db: 'postgres',
    compression: 'No page compression. TOAST compresses single values over about 2 KB only.',
    groups, total,
    notes: ['Index size includes the full-text, trigram, GiST and HNSW indexes used by search.']
  });
}));

app.get('/api/bench', wrap(async (_req, res) => {
  const state = await scaleState();
  const notReady = state === 'loaded' ? null : state === 'loading' ? 'Test data is loading' : 'The 1M-record test data is not loaded yet';
  const [ctx, n] = await Promise.all([benchContext(), counts()]);
  res.json({
    db: 'postgres',
    counts: n,
    scale: state,
    loading: scaleJob?.running ? scaleJob : null,
    tests: BENCH_TESTS.map((t) => ({ ...t, unavailable: notReady || benchUnavailable(t, ctx) }))
  });
}));

app.get('/api/bench/:test', wrap(async (req, res) => {
  const t = BENCH_TESTS.find((x) => x.id === req.params.test);
  if (!t) throw httpError(404, 'Unknown test');
  if ((await scaleState()) !== 'loaded') throw httpError(409, 'The 1M-record test data is not loaded yet');
  const ctx = await benchContext();
  const why = benchUnavailable(t, ctx);
  if (why) throw httpError(409, why);
  const stats = await runBench(benchOps[t.id](ctx), benchParams(t));
  const note = t.id === 'hybrid_search' ? 'rank fusion written in SQL' : t.id === 'search_text' ? 'includes the synonym lookup the app runs before each search' : null;
  res.json({ db: 'postgres', test: t.id, ...stats, note });
}));

// Reset deletes everything, including the 1M-record test data, and reloads the 30-shipment demo
app.post('/api/reset', wrap(async (_req, res) => {
  if (scaleJob?.running) {
    scaleJob.cancelled = true;
    for (let i = 0; i < 120 && scaleJob.running; i++) await new Promise((r) => setTimeout(r, 250));
  }
  await seed();
  res.json({ ok: true, counts: await counts() });
}));

app.get('/api/health', wrap(async (_req, res) => {
  await pool.query('SELECT 1');
  let vroom = 'down';
  try {
    // VROOM answers even while OSRM is still building its road graph, so check both
    const [v, o] = await Promise.all([
      fetch(`${config.vroomUrl}/health`, { signal: AbortSignal.timeout(2000) }),
      fetch(`${config.osrmUrl}/nearest/v1/driving/55.27,25.2`, { signal: AbortSignal.timeout(2000) })
    ]);
    vroom = v.ok && o.ok ? 'up' : 'down';
  } catch {}
  res.json({ db: 'postgres', live: 'LISTEN/NOTIFY', vroom, routingMode: config.routingMode });
}));

// ---------- live updates: LISTEN/NOTIFY ----------
// Needs its own dedicated connection (not usable through PgBouncer in transaction mode).
// Notifications sent while this listener is disconnected are lost: there is no resume point.
const sseClients = new Set();
app.get('/api/events', (req, res) => {
  res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

async function listen() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  let timer = null;
  client.on('notification', (n) => {
    clearTimeout(timer); // a transaction fires several notifications
    timer = setTimeout(() => {
      const { table, op } = JSON.parse(n.payload);
      const msg = JSON.stringify({ coll: table, op, at: Date.now() });
      for (const c of sseClients) c.write(`data: ${msg}\n\n`);
    }, 150);
  });
  client.on('error', (e) => {
    console.warn('[listen] connection lost, reconnecting:', e.message);
    setTimeout(listen, 2000);
  });
  await client.connect();
  await client.query('LISTEN fleet_changes');
}

// ---------- suggestion expiry (no TTL index in Postgres) ----------
setInterval(() => {
  pool.query(`DELETE FROM suggestions WHERE created_at < now() - interval '15 minutes'`).catch((e) => console.warn('[cleanup]', e.message));
  ensureShifts().catch((e) => console.warn('[shifts]', e.message)); // a new day opens new shifts
}, 60_000).unref();

// ---------- boot ----------
await applySchema();
const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM vehicles');
const { rows: [{ m }] } = await pool.query('SELECT count(*)::int AS m FROM incidents');
if (n === 0 || m === 0) {
  await seed();
  console.log('Seeded demo data.');
}
const { rows: [{ k }] } = await pool.query('SELECT count(*)::int AS k FROM drivers');
if (k === 0) await tx((c) => seedDriversPg(c)); // database from before drivers existed
await ensureShifts();
warmUp().then(() => console.log('Embedding model ready.')).catch((e) => console.warn(e.message));
await listen();
app.listen(config.port, () => console.log(`Logistics demo (PostgreSQL) on http://localhost:${config.port} (routing: ${config.routingMode})`));
