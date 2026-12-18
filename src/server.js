import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObjectId } from 'mongodb';
import { config } from './config.js';
import { connect, col, client, seed, db, seedDriversMongo } from './db.js';
import { solve } from './routing.js';
import { suggest, buildRoute } from './planner.js';
import { solveStraightLine } from './routing.js';
import { BENCH_TESTS, SEARCH_QUERIES, INCIDENT_QUERIES, runBench, benchParams, benchCors, circlePolygon } from './benchStats.js';
import { scaleSizes, scaleShipment, scaleIncident, scalePlan, newProgress } from './scaleData.js';
import { assignDrivers, driverSnapshot, tripShape } from './drivers.js';
import { embedQuery, embedPassages, warmUp } from './embed.js';
import { ensureSearchIndexes, isSearchReady, storedSourceReady, searchIndexesBusy } from './searchIndexes.js';
import { synonymSets, incidentCategoryLabel } from './searchData.js';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/vendor/maplibre', express.static(path.join(__dirname, '..', 'node_modules', 'maplibre-gl', 'dist')));

const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message });
});
const httpError = (status, message) => Object.assign(new Error(message), { status });
const oid = (id) => {
  try { return new ObjectId(String(id)); } catch { throw httpError(400, `Invalid id: ${id}`); }
};

// ---------- read ----------
// The dispatch screen doesn't show each trip's manifest, so it isn't read
const PLAN_LIST_FIELDS = { manifest: 0 };

app.get('/api/state', wrap(async (_req, res) => {
  const [vehicles, collectionPoints, shipments, plans] = await Promise.all([
    col.vehicles().find().sort({ 'capacity.weightKg': 1 }).toArray(),
    col.collectionPoints().find().toArray(),
    col.shipments().find({ status: { $in: ['pending', 'assigned'] } }).sort({ ref: 1 }).toArray(),
    col.routePlans().find({ status: 'active' }, { projection: PLAN_LIST_FIELDS }).sort({ createdAt: -1 }).toArray()
  ]);
  res.json({ vehicles, collectionPoints, shipments, plans, routingMode: config.routingMode });
}));

app.get('/api/stats', wrap(async (_req, res) => {
  const [ship] = await col.shipments().aggregate([
    { $facet: {
      pending: [{ $match: { status: 'pending' } }, { $group: { _id: null, count: { $sum: 1 }, weightKg: { $sum: '$weightKg' }, volumeM3: { $sum: '$volumeM3' } } }],
      delivered: [{ $match: { status: 'delivered' } }, { $count: 'count' }]
    } }
  ]).toArray();
  const fleet = await col.vehicles().aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray();
  const [plans] = await col.routePlans().aggregate([
    { $match: { status: 'active' } },
    { $group: { _id: null, count: { $sum: 1 }, distanceKm: { $sum: '$distanceKm' }, avgWeightPct: { $avg: '$utilization.weightPct' } } }
  ]).toArray();
  res.json({
    pending: ship.pending[0] || { count: 0, weightKg: 0, volumeM3: 0 },
    delivered: ship.delivered[0]?.count || 0,
    fleet: Object.fromEntries(fleet.map((f) => [f._id, f.count])),
    activeRoutes: plans || { count: 0, distanceKm: 0, avgWeightPct: 0 }
  });
}));

// ---------- suggest ----------
app.post('/api/suggest', wrap(async (req, res) => {
  const ids = (req.body.shipmentIds || []).map(oid);
  if (!ids.length) throw httpError(400, 'Select at least one shipment');

  const queries = [];

  // 1) Load totals + required equipment, straight from MongoDB
  const totalsPipeline = [
    { $match: { _id: { $in: ids }, status: 'pending' } },
    { $group: { _id: null, count: { $sum: 1 }, weightKg: { $sum: '$weightKg' }, volumeM3: { $sum: '$volumeM3' }, requires: { $push: '$requires' }, pickups: { $push: '$pickup.location.coordinates' } } },
    { $project: {
      _id: 0, count: 1, weightKg: 1, volumeM3: 1,
      requires: { $reduce: { input: '$requires', initialValue: [], in: { $setUnion: ['$$value', '$$this'] } } },
      anchor: { type: 'Point', coordinates: [{ $avg: { $map: { input: '$pickups', in: { $arrayElemAt: ['$$this', 0] } } } }, { $avg: { $map: { input: '$pickups', in: { $arrayElemAt: ['$$this', 1] } } } }] }
    } }
  ];
  const [agg] = await col.shipments().aggregate(totalsPipeline).toArray();
  if (!agg || agg.count !== ids.length) throw httpError(409, 'Some selected shipments are no longer pending — refresh and try again');
  queries.push({ label: 'Total load & required equipment', collection: 'shipments', pipeline: totalsPipeline.map(redactIds) });

  // 2) Vehicles that can carry everything alone, nearest to the pickups first
  const fitFilter = {
    status: 'available',
    'capacity.weightKg': { $gte: agg.weightKg },
    'capacity.volumeM3': { $gte: agg.volumeM3 },
    ...(agg.requires.length ? { features: { $all: agg.requires } } : {})
  };
  const fitPipeline = [
    { $geoNear: { near: agg.anchor, distanceField: 'distanceToPickupsM', spherical: true, query: fitFilter } },
    { $limit: config.candidatesToEvaluate }
  ];
  const fitting = await col.vehicles().aggregate(fitPipeline).toArray();
  queries.push({ label: 'Vehicles that fit, nearest first', collection: 'vehicles', pipeline: fitPipeline });

  const shipments = await col.shipments().find({ _id: { $in: ids } }).sort({ ref: 1 }).toArray();
  const available = fitting.length ? [] : await col.vehicles().find({ status: 'available' }).toArray();

  // 3) Optimizer (VROOM + OSRM) builds and scores the routes
  const result = await suggest({ shipments, fitting, available, solve, candidates: config.candidatesToEvaluate });

  // 4) A qualified driver for each route: licence class, valid certificates, hours left, nearest base
  let lastDriverPipeline = null;
  await assignDrivers(result, async (near, needs, exclude) => {
    lastDriverPipeline = driverPipeline(near, needs, exclude);
    const [d] = await col.drivers().aggregate(lastDriverPipeline).toArray();
    return d || null;
  }, shipments);
  if (lastDriverPipeline) queries.push({ label: 'Qualified driver, nearest to the vehicle', collection: 'drivers', pipeline: lastDriverPipeline });

  const doc = { createdAt: new Date(), shipmentIds: ids, ...result };
  const { insertedId } = await col.suggestions().insertOne(doc);
  res.json({ suggestionId: insertedId, ...result, queries });
}));

// Certificates are an array of {type, expires} inside each driver document
function driverPipeline(near, needs, exclude = []) {
  const now = new Date();
  return [
    { $geoNear: {
      near, key: 'base.location', distanceField: 'distanceM', spherical: true,
      query: {
        status: 'available',
        ...(exclude.length ? { _id: { $nin: exclude } } : {}),
        'licence.classes': needs.licenceClass,
        'licence.expires': { $gt: now },
        minutesLeft: { $gte: needs.minutes },
        ...(needs.certs.length ? { certifications: { $all: needs.certs.map((type) => ({ $elemMatch: { type, expires: { $gt: now } } })) } } : {})
      }
    } },
    { $limit: 1 }
  ];
}

const manifestItem = (s) => ({
  ref: s.ref, consignee: s.consignee, consigneeAr: s.consigneeAr, description: s.description,
  weightKg: s.weightKg, volumeM3: s.volumeM3, requires: s.requires,
  pickup: { code: s.pickup.code, name: s.pickup.name }, destination: { name: s.destination.name, nameAr: s.destination.nameAr }
});

function redactIds(stage) {
  // keep the displayed pipeline readable
  return JSON.parse(JSON.stringify(stage, (k, v) => (k === '$in' && Array.isArray(v) ? [`…${v.length} selected ids`] : v)));
}

// ---------- confirm (ACID transaction across 3 collections) ----------
app.post('/api/suggestions/:id/confirm', wrap(async (req, res) => {
  const sug = await col.suggestions().findOne({ _id: oid(req.params.id) });
  if (!sug) throw httpError(404, 'Suggestion expired — please plan again');
  const option = sug.options[Number(req.body.optionIndex || 0)];
  if (!option) throw httpError(400, 'Unknown option');
  if (option.routes.some((r) => !r.driver)) throw httpError(409, 'No qualified driver is available for this option');

  // The trip carries a copy of what the driver needs: the manifest and who is driving
  const shipDocs = await col.shipments().find({ _id: { $in: option.routes.flatMap((r) => r.shipmentIds) } }).toArray();
  const manifestOf = (route) => shipDocs.filter((s) => route.shipmentIds.some((id) => id.equals(s._id))).map(manifestItem);

  const session = client.startSession();
  const planIds = [];
  try {
    await session.withTransaction(async () => {
      planIds.length = 0;
      for (const route of option.routes) {
        const v = await col.vehicles().updateOne(
          { _id: route.vehicleId, status: 'available' },
          { $set: { status: 'on_route', updatedAt: new Date() } },
          { session }
        );
        if (v.modifiedCount !== 1) throw httpError(409, `${route.vehicle.plate} is no longer available`);

        const planId = new ObjectId();
        const d = await col.drivers().updateOne(
          { _id: route.driver.driverId, status: 'available' },
          { $set: { status: 'on_trip', currentPlanId: planId } },
          { session }
        );
        if (d.modifiedCount !== 1) throw httpError(409, `${route.driver.name} is no longer available`);

        const { insertedId } = await col.routePlans().insertOne(
          { _id: planId, ...route, manifest: manifestOf(route), pod: [], status: 'active', engine: sug.engine, suggestionId: sug._id, createdAt: new Date() },
          { session }
        );
        planIds.push(insertedId);

        const s = await col.shipments().updateMany(
          { _id: { $in: route.shipmentIds }, status: 'pending' },
          { $set: { status: 'assigned', planId: insertedId, vehiclePlate: route.vehicle.plate, assignedAt: new Date() } },
          { session }
        );
        if (s.modifiedCount !== route.shipmentIds.length) throw httpError(409, 'Some shipments were already assigned');
      }
    });
  } finally {
    await session.endSession();
  }
  await col.suggestions().deleteOne({ _id: sug._id });
  res.json({ planIds });
}));

// ---------- complete a route (resets vehicle at its final stop) ----------
async function completeTrip(plan, session) {
  const lastStop = plan.stops[plan.stops.length - 1];
  await col.routePlans().updateOne({ _id: plan._id }, { $set: { status: 'completed', completedAt: new Date() } }, { session });
  await col.shipments().updateMany({ planId: plan._id, status: 'assigned' }, { $set: { status: 'delivered', deliveredAt: new Date() } }, { session });
  await col.vehicles().updateOne({ _id: plan.vehicleId }, { $set: { status: 'available', location: lastStop.location, updatedAt: new Date() } }, { session });
  if (plan.driver) {
    await col.drivers().updateOne({ _id: plan.driver.driverId }, [
      { $set: { status: 'available', minutesLeft: { $max: [0, { $subtract: ['$minutesLeft', plan.durationMin] }] } } },
      { $unset: 'currentPlanId' }
    ], { session });
  }
}

app.post('/api/plans/:id/complete', wrap(async (req, res) => {
  const plan = await col.routePlans().findOne({ _id: oid(req.params.id), status: 'active' });
  if (!plan) throw httpError(404, 'Active plan not found');
  const session = client.startSession();
  try {
    await session.withTransaction(() => completeTrip(plan, session));
  } finally {
    await session.endSession();
  }
  res.json({ ok: true });
}));

// ---------- drivers ----------
app.get('/api/drivers', wrap(async (_req, res) => {
  const drivers = await col.drivers().find().sort({ employeeId: 1 }).toArray();
  res.json({ drivers, query: { collection: 'drivers', op: 'find, sorted by employeeId' } });
}));

// ---------- the driver's trip: one document read ----------
app.get('/api/trips', wrap(async (_req, res) => {
  const trips = await col.routePlans().find({ status: 'active' }, { projection: { 'vehicle.plate': 1, 'vehicle.name': 1, driver: 1, createdAt: 1 } }).sort({ createdAt: -1 }).toArray();
  res.json({ trips });
}));

const tripOf = (plan) => tripShape({ plan, vehicle: plan.vehicle, driver: plan.driver, stops: plan.stops, manifest: plan.manifest || [], pod: plan.pod || [] });

app.get('/api/trips/:id', wrap(async (req, res) => {
  const plan = await col.routePlans().findOne({ _id: oid(req.params.id) });
  if (!plan) throw httpError(404, 'Trip not found');
  res.json({ trip: tripOf(plan), query: { label: 'The whole trip', collection: 'routePlans', op: 'findOne({ _id })', reads: '1 document' } });
}));

// ---------- proof of delivery: one $push, and the trip completes itself after the last drop ----------
app.post('/api/trips/:id/pod', wrap(async (req, res) => {
  const plan = await col.routePlans().findOne({ _id: oid(req.params.id), status: 'active' });
  if (!plan) throw httpError(404, 'Active trip not found');
  const seq = Number(req.body.seq);
  const status = req.body.status === 'failed' ? 'failed' : 'delivered';
  const stop = plan.stops.find((s) => s.seq === seq && s.type === 'drop');
  if (!stop) throw httpError(400, 'Not a drop-off stop on this trip');
  const receivedBy = String(req.body.receivedBy || '').trim().slice(0, 80);
  if (status === 'delivered' && !receivedBy) throw httpError(400, 'Who received it?');
  const event = { seq, refs: stop.shipmentRefs, status, receivedBy: receivedBy || null, note: String(req.body.note || '').trim().slice(0, 300) || null, at: new Date(), location: stop.location };
  const drops = plan.stops.filter((s) => s.type === 'drop').length;
  const done = (plan.pod || []).length + 1 >= drops;

  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      const u = await col.routePlans().updateOne({ _id: plan._id, status: 'active', 'pod.seq': { $ne: seq } }, { $push: { pod: event } }, { session });
      if (u.modifiedCount !== 1) throw httpError(409, 'Delivery already recorded for this stop');
      if (status === 'delivered') {
        await col.shipments().updateMany({ ref: { $in: stop.shipmentRefs }, planId: plan._id }, { $set: { status: 'delivered', deliveredAt: event.at } }, { session });
      } else {
        // failed delivery: the shipment goes back to the pending list for another trip
        await col.shipments().updateMany({ ref: { $in: stop.shipmentRefs }, planId: plan._id }, { $set: { status: 'pending' }, $unset: { planId: '', vehiclePlate: '', assignedAt: '' } }, { session });
      }
      if (done) await completeTrip(plan, session);
    });
  } finally {
    await session.endSession();
  }
  res.json({ ok: true, completed: done });
}));

// ---------- geo query on stored routes ----------
app.get('/api/plans/near', wrap(async (req, res) => {
  const lng = Number(req.query.lng), lat = Number(req.query.lat), km = Number(req.query.km || 2);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) throw httpError(400, 'lng and lat are required');
  const pipeline = [
    { $geoNear: { near: { type: 'Point', coordinates: [lng, lat] }, distanceField: 'distanceM', maxDistance: km * 1000, spherical: true, query: { status: 'active' } } },
    { $project: { 'vehicle.plate': 1, 'vehicle.name': 1, distanceM: { $round: ['$distanceM', 0] }, shipmentRefs: 1 } }
  ];
  const plans = await col.routePlans().aggregate(pipeline).toArray();
  res.json({ plans, query: { collection: 'routePlans', pipeline } });
}));

// ---------- feature 1: shipment search (Atlas Search) ----------
async function requireSearch(name) {
  if (!(await isSearchReady(name))) throw httpError(503, 'Search indexes are still building (first start only), try again in a few seconds');
}

function shipmentSearchPipeline(q, opts = {}) {
  const filter = [{ in: { path: 'status', value: opts.statuses || ['pending', 'assigned'] } }];
  if (opts.hub) filter.push({ equals: { path: 'pickup.code', value: String(opts.hub) } });
  if (opts.status) filter.push({ equals: { path: 'status', value: String(opts.status) } });
  if (opts.requires) filter.push({ equals: { path: 'requires', value: String(opts.requires) } });

  const operator = {
    compound: {
      should: [
        // typos: "insulen", "pharmcy"
        { text: { query: q, path: ['ref', 'consignee', 'description', 'destination.name'], fuzzy: { maxEdits: 1, prefixLength: 1 } } },
        // synonyms: "reefer" finds "chilled", "مبرد" finds "frozen"
        { text: { query: q, path: ['consignee', 'description', 'destination.name'], synonyms: 'fleet_en' } },
        // Arabic with Arabic stemming: "صيدليه" finds "صيدلية"
        { text: { query: q, path: ['consigneeAr', 'destination.nameAr'], synonyms: 'fleet_ar' } },
        // search as you type, both languages
        { autocomplete: { query: q, path: 'consignee', fuzzy: { maxEdits: 1, prefixLength: 1 } } },
        { autocomplete: { query: q, path: 'consigneeAr' } }
      ],
      filter,
      minimumShouldMatch: 1
    }
  };
  const pipeline = [
    {
      $search: {
        index: 'shipments_search',
        facet: {
          operator,
          facets: {
            status: { type: 'string', path: 'status' },
            hub: { type: 'string', path: 'pickup.code' },
            requires: { type: 'string', path: 'requires' }
          }
        },
        count: { type: 'total' },
        ...(opts.stored ? { returnStoredSource: true } : {})
      }
    },
    { $limit: 30 },
    { $addFields: { score: { $meta: 'searchScore' } } },
    { $facet: { docs: [], meta: [{ $replaceWith: '$$SEARCH_META' }, { $limit: 1 }] } }
  ];

  return pipeline;
}

app.get('/api/search/shipments', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (!q) throw httpError(400, 'Type something to search');
  await requireSearch('shipments_search');

  const pipeline = shipmentSearchPipeline(q, { ...req.query, stored: await storedSourceReady() });

  const t0 = performance.now();
  const [out] = await col.shipments().aggregate(pipeline).toArray();
  const tookMs = Math.round((performance.now() - t0) * 10) / 10;
  const meta = out.meta[0];
  const buckets = (name) => (meta?.facet?.[name]?.buckets || []).map((b) => ({ key: b._id, count: b.count }));
  res.json({
    results: out.docs,
    total: meta?.count?.total ?? 0,
    facets: { status: buckets('status'), hub: buckets('hub'), requires: buckets('requires') },
    tookMs,
    query: { collection: 'shipments', pipeline }
  });
}));

// ---------- feature 2: similar incidents (Vector Search, Atlas Search, hybrid) ----------
const INCIDENT_FIELDS = { note: 1, category: 1, variant: 1, resolution: 1, hub: 1, plate: 1, shipmentRef: 1, createdAt: 1 };

function incidentStages({ q, vector, hub, limit }) {
  const vectorStage = {
    $vectorSearch: {
      index: 'incidents_vector',
      path: 'embedding',
      queryVector: vector,
      numCandidates: 150,
      limit,
      ...(hub ? { filter: { hub } } : {})
    }
  };
  const textStage = {
    $search: {
      index: 'incidents_text',
      compound: {
        should: [{ text: { query: q, path: ['note', { value: 'note', multi: 'ar' }, 'plate', 'shipmentRef'], fuzzy: { maxEdits: 1, prefixLength: 2 } } }],
        filter: hub ? [{ equals: { path: 'hub', value: hub } }] : [],
        minimumShouldMatch: 1
      }
    }
  };
  return { vectorStage, textStage };
}

function hybridPipeline(vectorStage, textStage, limit, project) {
  return [
    { $rankFusion: { input: { pipelines: { meaning: [vectorStage], keywords: [textStage, { $limit: 40 }] } }, combination: { weights: { meaning: 1, keywords: 1 } } } },
    { $limit: limit },
    project
  ];
}

// Reciprocal rank fusion, used only if the server doesn't support $rankFusion
function rrf(lists, limit, k = 60) {
  const scores = new Map();
  const docs = new Map();
  for (const list of lists) {
    list.forEach((d, i) => {
      const id = String(d._id);
      docs.set(id, d);
      scores.set(id, (scores.get(id) || 0) + 1 / (k + i + 1));
    });
  }
  return [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id, score]) => ({ ...docs.get(id), score }));
}

app.get('/api/incidents/search', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 500);
  if (!q) throw httpError(400, 'Describe the problem first');
  const mode = ['vector', 'text', 'hybrid'].includes(req.query.mode) ? req.query.mode : 'hybrid';
  const hub = req.query.hub ? String(req.query.hub) : null;
  const limit = 20; // the UI groups repeated notes, so fetch enough to show several distinct ones
  if (mode !== 'text') await requireSearch('incidents_vector');
  if (mode !== 'vector') await requireSearch('incidents_text');

  const t0 = performance.now();
  const vector = mode === 'text' ? null : await embedQuery(q);
  const embedMs = Math.round(performance.now() - t0);
  const { vectorStage, textStage } = incidentStages({ q, vector, hub, limit: mode === 'hybrid' ? 40 : limit });
  const project = { $project: { ...INCIDENT_FIELDS, score: { $meta: mode === 'vector' ? 'vectorSearchScore' : mode === 'text' ? 'searchScore' : 'score' } } };

  let pipeline;
  let results;
  let method = mode;
  const t1 = performance.now();
  if (mode === 'vector') {
    pipeline = [vectorStage, project];
    results = await col.incidents().aggregate(pipeline).toArray();
  } else if (mode === 'text') {
    pipeline = [textStage, { $limit: limit }, project];
    results = await col.incidents().aggregate(pipeline).toArray();
  } else {
    pipeline = hybridPipeline(vectorStage, textStage, limit, project);
    try {
      results = await col.incidents().aggregate(pipeline).toArray();
      method = 'hybrid ($rankFusion)';
    } catch (e) {
      // older server: run both searches and fuse in the app
      const plain = { $project: INCIDENT_FIELDS };
      const [v, t] = await Promise.all([
        col.incidents().aggregate([vectorStage, plain]).toArray(),
        col.incidents().aggregate([textStage, { $limit: 40 }, plain]).toArray()
      ]);
      results = rrf([v, t], limit);
      method = 'hybrid (app-side rank fusion)';
      pipeline = [{ meaning: [vectorStage, plain] }, { keywords: [textStage, { $limit: 40 }, plain] }];
    }
  }
  const searchMs = Math.round((performance.now() - t1) * 10) / 10;

  res.json({
    results: results.map((r) => ({ ...r, categoryLabel: incidentCategoryLabel[r.category] || r.category })),
    method,
    embedMs,
    tookMs: searchMs,
    query: { collection: 'incidents', pipeline: redactVector(pipeline) }
  });
}));

function redactVector(p) {
  return JSON.parse(JSON.stringify(p, (k, v) => (k === 'queryVector' && Array.isArray(v) ? [`…${v.length} numbers from the embedding model`] : v)));
}

// Log a new incident: embed it and store it. It is searchable straight away.
app.post('/api/incidents', wrap(async (req, res) => {
  const note = String(req.body.note || '').trim().slice(0, 500);
  const hub = String(req.body.hub || '');
  if (!note) throw httpError(400, 'Write the incident note first');
  if (!hub) throw httpError(400, 'Choose the collection point first');
  const [embedding] = await embedPassages([note]);

  // Suggest a category from the most similar past incident
  let category = 'unclassified';
  if (await isSearchReady('incidents_vector')) {
    const [top] = await col.incidents().aggregate([
      { $vectorSearch: { index: 'incidents_vector', path: 'embedding', queryVector: embedding, numCandidates: 50, limit: 1 } },
      { $project: { category: 1 } }
    ]).toArray();
    if (top) category = top.category;
  }
  const doc = { note, category, resolution: null, hub, plate: req.body.plate || null, shipmentRef: null, createdAt: new Date(), embedding };
  const { insertedId } = await col.incidents().insertOne(doc);
  res.json({ _id: insertedId, category, categoryLabel: incidentCategoryLabel[category] || category });
}));

// ---------- latency benchmark (same operations as the Postgres version, see src/pg/server.js) ----------
let benchVectors = null;
async function benchContext() {
  benchVectors ??= await Promise.all(INCIDENT_QUERIES.map((q) => embedQuery(q)));
  // random samples, so reads spread across the whole data set rather than hitting one cached record
  const [refs, points, plans, vehicle, pending] = await Promise.all([
    col.shipments().aggregate([{ $sample: { size: 2000 } }, { $project: { _id: 0, ref: 1 } }]).toArray().then((r) => r.map((x) => x.ref)),
    col.collectionPoints().find().project({ location: 1 }).toArray(),
    col.routePlans().aggregate([{ $sample: { size: 500 } }, { $project: { start: { $first: '$geometry.coordinates' } } }]).toArray(),
    col.vehicles().findOne({ status: 'available', 'capacity.weightKg': { $gte: 3000 } }),
    col.shipments().find({ status: 'pending', requires: { $size: 0 } }).sort({ weightKg: 1 }).limit(3).toArray()
  ]);
  let txRoute = null;
  if (vehicle && pending.length) {
    const solved = solveStraightLine([vehicle], pending);
    if (solved.routes.length) txRoute = buildRoute(solved.routes[0], vehicle, pending);
  }
  return { refs, points: points.map((p) => p.location), plans, plan: plans[0] || null, vehicle, txRoute, vectors: benchVectors, driverNeeds: DRIVER_NEEDS, stored: await storedSourceReady() };
}

// Atlas Search indexes catch up with new data asynchronously. Timing search while the index is
// still catching up would make MongoDB look faster than it is (fewer documents), so refuse.
async function searchLag() {
  const busy = await searchIndexesBusy();
  if (busy) return busy;
  const checks = [
    { coll: 'shipments', index: 'shipments_search', path: 'ref', label: 'shipments' },
    { coll: 'incidents', index: 'incidents_text', path: 'note', label: 'incidents' }
  ];
  for (const c of checks) {
    const [meta] = await col[c.coll]().aggregate([{ $searchMeta: { index: c.index, exists: { path: c.path }, count: { type: 'total' } } }]).toArray().catch(() => []);
    const indexed = meta?.count?.total ?? 0;
    const total = await col[c.coll]().estimatedDocumentCount();
    if (indexed < total) return `Search index still catching up: ${indexed.toLocaleString('en')} of ${total.toLocaleString('en')} ${c.label} indexed`;
  }
  return null;
}

async function counts() {
  const [shipments, incidents, routePlans, drivers] = await Promise.all([
    col.shipments().estimatedDocumentCount(),
    col.incidents().estimatedDocumentCount(),
    col.routePlans().estimatedDocumentCount(),
    col.drivers().estimatedDocumentCount()
  ]);
  return { shipments, incidents, routePlans, drivers };
}

function benchUnavailable(t, ctx) {
  if (t.needs === 'a dispatched trip' && !ctx.plan) return 'Dispatch at least one trip first';
  if (t.id === 'dispatch_tx' && !ctx.txRoute) return 'Needs an available 3-ton or bigger vehicle and a pending shipment';
  return null;
}

// Mixed driver searches: van or truck licence, sometimes cold chain, 1 to 4 hours of driving
const DRIVER_NEEDS = Array.from({ length: 12 }, (_, i) => ({ licenceClass: i % 2 ? 'heavy' : 'light', certs: i % 3 === 0 ? ['cold_chain'] : [], minutes: 60 + (i % 4) * 60 }));

const benchOps = {
  trip_read: (ctx) => (i) => col.routePlans().findOne({ _id: ctx.plans[i % ctx.plans.length]._id }).then(tripOf),
  match_driver: (ctx) => (i) => col.drivers().aggregate(driverPipeline(ctx.points[i % ctx.points.length], ctx.driverNeeds[i % ctx.driverNeeds.length])).toArray(),
  point_read: (ctx) => (i) => col.shipments().findOne({ ref: ctx.refs[i % ctx.refs.length] }),
  state_read: () => () => Promise.all([
    col.vehicles().find().sort({ 'capacity.weightKg': 1 }).toArray(),
    col.collectionPoints().find().toArray(),
    col.shipments().find({ status: { $in: ['pending', 'assigned'] } }).sort({ ref: 1 }).toArray(),
    col.routePlans().find({ status: 'active' }, { projection: PLAN_LIST_FIELDS }).sort({ createdAt: -1 }).toArray()
  ]),
  fit_vehicles: (ctx) => (i) => col.vehicles().aggregate([
    { $geoNear: { near: ctx.points[i % ctx.points.length], distanceField: 'distanceToPickupsM', spherical: true,
      query: { status: 'available', 'capacity.weightKg': { $gte: 200 + (i % 5) * 400 }, 'capacity.volumeM3': { $gte: 1 } } } },
    { $limit: 4 }
  ]).toArray(),
  plan_read: (ctx) => (i) => col.routePlans().findOne({ _id: ctx.plans[i % ctx.plans.length]._id }),
  // all stored routes (active and historical): up to 50 that pass within 2 km, unsorted
  routes_near: (ctx) => (i) => {
    const [lng, lat] = ctx.plans[i % ctx.plans.length].start;
    return col.routePlans().find(
      { geometry: { $geoIntersects: { $geometry: circlePolygon([lng + 0.005, lat + 0.005], 2000) } } },
      { projection: { 'vehicle.plate': 1, 'vehicle.name': 1, shipmentRefs: 1 }, limit: 50 }
    ).toArray();
  },
  // across all shipments, including delivered history
  search_text: (ctx) => (i) => col.shipments().aggregate(shipmentSearchPipeline(SEARCH_QUERIES[i % SEARCH_QUERIES.length], { statuses: ['pending', 'assigned', 'delivered'], stored: ctx.stored })).toArray(),
  vector_search: (ctx) => (i) => {
    const { vectorStage } = incidentStages({ q: '', vector: ctx.vectors[i % ctx.vectors.length], hub: null, limit: 20 });
    return col.incidents().aggregate([vectorStage, { $project: INCIDENT_FIELDS }]).toArray();
  },
  hybrid_search: (ctx) => (i) => {
    const k = i % INCIDENT_QUERIES.length;
    const { vectorStage, textStage } = incidentStages({ q: INCIDENT_QUERIES[k], vector: ctx.vectors[k], hub: null, limit: 40 });
    if (ctx.hybridAppSide) {
      return Promise.all([
        col.incidents().aggregate([vectorStage, { $project: INCIDENT_FIELDS }]).toArray(),
        col.incidents().aggregate([textStage, { $limit: 40 }, { $project: INCIDENT_FIELDS }]).toArray()
      ]).then(([v, t]) => rrf([v, t], 20));
    }
    return col.incidents().aggregate(hybridPipeline(vectorStage, textStage, 20, { $project: { ...INCIDENT_FIELDS, score: { $meta: 'score' } } })).toArray();
  },
  // The real dispatch writes (vehicle, route plan, shipments) in one transaction, then rolled back
  dispatch_tx: (ctx) => async () => {
    const session = client.startSession();
    const r = ctx.txRoute;
    try {
      session.startTransaction();
      await col.vehicles().updateOne({ _id: r.vehicleId, status: 'available' }, { $set: { status: 'on_route', updatedAt: new Date() } }, { session });
      await col.routePlans().insertOne({ ...r, status: 'active', engine: 'bench', createdAt: new Date() }, { session });
      await col.shipments().updateMany({ _id: { $in: r.shipmentIds }, status: 'pending' }, { $set: { status: 'assigned', assignedAt: new Date() } }, { session });
    } finally {
      await session.abortTransaction().catch(() => {});
      await session.endSession();
    }
  }
};

app.use('/api/bench', benchCors);

// ---------- scale-up test data (same records as the Postgres loader, see src/scaleData.js) ----------
// The benchmark always runs on the full data set (1M shipments). The comparison page starts the
// load automatically; a marker document records that it finished.
let scaleJob = null;
const BATCH = 5000;
const META = () => db.collection('benchMeta');

async function scaleState() {
  const marker = await META().findOne({ _id: 'scale' });
  if (marker?.complete) return 'loaded';
  if (scaleJob?.running) return 'loading';
  const partial = await col.shipments().findOne({ ref: /^SHP-2/ }, { projection: { _id: 1 } });
  return partial ? 'partial' : 'empty';
}

async function loadScale(sizes) {
  const job = scaleJob;
  const check = () => { if (job.cancelled) throw new Error('cancelled'); };
  stopChangeStream(); // a million change events would flood the live-update stream
  try {
    const vehiclesByPlate = new Map((await col.vehicles().find().toArray()).map((v) => [v.plate, v._id]));
    const driversByEmp = new Map((await col.drivers().find().toArray()).map((d) => [d.employeeId, d]));
    const planIds = Array.from({ length: sizes.plans }, () => new ObjectId());
    const shipmentIds = new Array(sizes.shipments);

    job.phase = 'shipments';
    for (let i = 0; i < sizes.shipments; i += BATCH) {
      check();
      const docs = [];
      for (let k = i; k < Math.min(i + BATCH, sizes.shipments); k++) {
        const s = scaleShipment(k);
        const _id = (shipmentIds[k] = new ObjectId());
        const planIdx = Math.floor(k / 2);
        docs.push({
          _id, ref: s.ref, consignee: s.consignee, consigneeAr: s.consigneeAr, description: s.description,
          weightKg: s.weightKg, volumeM3: s.volumeM3, requires: s.requires,
          pickup: { code: s.pickupCode, name: s.pickupName, location: s.pickupLocation },
          destination: { name: s.destName, nameAr: s.destNameAr, location: s.destLocation },
          status: s.status, createdAt: s.createdAt, deliveredAt: s.deliveredAt,
          ...(planIdx < sizes.plans ? { planId: planIds[planIdx] } : {})
        });
      }
      await col.shipments().insertMany(docs, { ordered: false });
      job.done += docs.length;
    }

    job.phase = 'incidents';
    for (let i = 0; i < sizes.incidents; i += BATCH) {
      check();
      const docs = [];
      for (let k = i; k < Math.min(i + BATCH, sizes.incidents); k++) docs.push(scaleIncident(k));
      await col.incidents().insertMany(docs, { ordered: false });
      job.done += docs.length;
    }

    job.phase = 'trips';
    for (let i = 0; i < sizes.plans; i += BATCH) {
      check();
      const docs = [];
      for (let p = i; p < Math.min(i + BATCH, sizes.plans); p++) {
        const pl = scalePlan(p);
        const dr = driversByEmp.get(pl.driverEmployeeId);
        docs.push({
          _id: planIds[p], vehicleId: vehiclesByPlate.get(pl.plate), vehicle: pl.vehicle,
          driver: dr ? driverSnapshot(dr) : null,
          shipmentIds: [shipmentIds[2 * p], shipmentIds[2 * p + 1]], shipmentRefs: pl.shipmentRefs,
          stops: pl.stops, geometry: pl.geometry, distanceKm: pl.distanceKm, durationMin: pl.durationMin,
          deadheadKm: pl.deadheadKm, costAED: pl.costAED, load: pl.load, utilization: pl.utilization,
          manifest: pl.manifest, pod: pl.pod,
          status: 'completed', engine: 'scale data', createdAt: pl.createdAt, completedAt: pl.completedAt
        });
      }
      await col.routePlans().insertMany(docs, { ordered: false });
      job.done += docs.length;
    }
    await META().updateOne({ _id: 'scale' }, { $set: { complete: true, sizes, at: new Date() } }, { upsert: true });
    job.phase = 'done';
  } catch (e) {
    job.error = job.cancelled ? 'Cancelled by a reset' : e.message;
    if (!job.cancelled) console.error('[scale]', e);
  } finally {
    job.running = false;
    job.finishedAt = new Date().toISOString();
    startChangeStream();
  }
}

// Starts the load if it isn't loaded yet. Idempotent, so the comparison page can call it on open.
app.post('/api/bench/scale', wrap(async (_req, res) => {
  const state = await scaleState();
  if (state === 'loaded' || state === 'loading') return res.json({ state, job: scaleJob, counts: await counts() });
  if (state === 'partial') {
    // an earlier load was interrupted: start clean
    await seed();
    ensureSearchIndexes();
  }
  const sizes = scaleSizes();
  scaleJob = newProgress(sizes);
  loadScale(sizes);
  res.status(202).json({ state: 'loading', job: scaleJob, counts: await counts() });
}));

app.get('/api/bench/scale', wrap(async (_req, res) => {
  res.json({ state: await scaleState(), job: scaleJob, counts: await counts() });
}));

// ---------- storage: data size before and after compression ----------
const STORAGE_GROUPS = [
  { label: 'Shipments', colls: ['shipments'] },
  { label: 'Trips (plans, stops, manifest, proof of delivery)', colls: ['routePlans'] },
  { label: 'Incidents (text and vectors)', colls: ['incidents'] },
  { label: 'Everything else', colls: ['vehicles', 'collectionPoints', 'drivers', 'suggestions', 'searchSynonyms'] }
];

app.get('/api/bench/storage', wrap(async (_req, res) => {
  const stats = {};
  let compressor = null;
  for (const name of STORAGE_GROUPS.flatMap((g) => g.colls)) {
    const [st] = await db.collection(name).aggregate([{ $collStats: { storageStats: {} } }]).toArray().catch(() => []);
    const ss = st?.storageStats || {};
    stats[name] = { count: ss.count || 0, raw: ss.size || 0, data: ss.storageSize || 0, indexes: ss.totalIndexSize || 0 };
    compressor ??= /block_compressor=(\w+)/.exec(ss.wiredTiger?.creationString || '')?.[1] || null;
  }
  const groups = STORAGE_GROUPS.map((g) => {
    const t = { label: g.label, count: 0, raw: 0, data: 0, indexes: 0 };
    for (const c of g.colls) for (const k of ['count', 'raw', 'data', 'indexes']) t[k] += stats[c][k];
    return t;
  });
  const total = groups.reduce((a, g) => ({ raw: a.raw + g.raw, data: a.data + g.data, indexes: a.indexes + g.indexes }), { raw: 0, data: 0, indexes: 0 });
  res.json({
    db: 'mongodb',
    compression: compressor ? `${compressor} block compression (WiredTiger)` : 'WiredTiger block compression',
    groups, total,
    notes: ['Atlas Search and Vector Search indexes are stored by the search process (mongot) and are not included in the index size.']
  });
}));

app.get('/api/bench', wrap(async (_req, res) => {
  const state = await scaleState();
  const notReady = state === 'loaded' ? null : state === 'loading' ? 'Test data is loading' : 'The 1M-record test data is not loaded yet';
  const [ctx, lag, n] = await Promise.all([benchContext(), notReady ? null : searchLag(), counts()]);
  res.json({
    db: 'mongodb',
    counts: n,
    scale: state,
    loading: scaleJob?.running ? scaleJob : null,
    // While the search process is still indexing, it shares the machine with the database and slows
    // every MongoDB test, not just search. So nothing runs until it has caught up.
    tests: BENCH_TESTS.map((t) => ({ ...t, unavailable: notReady || lag || benchUnavailable(t, ctx) }))
  });
}));

app.get('/api/bench/:test', wrap(async (req, res, next) => {
  const t = BENCH_TESTS.find((x) => x.id === req.params.test);
  if (!t) throw httpError(404, 'Unknown test');
  if ((await scaleState()) !== 'loaded') throw httpError(409, 'The 1M-record test data is not loaded yet');
  if (['search_text'].includes(t.id)) await requireSearch('shipments_search');
  if (['vector_search', 'hybrid_search'].includes(t.id)) { await requireSearch('incidents_vector'); await requireSearch('incidents_text'); }
  const lag = await searchLag();
  if (lag) throw httpError(409, lag);
  const ctx = await benchContext();
  const why = benchUnavailable(t, ctx);
  if (why) throw httpError(409, why);
  let note = null;
  if (t.id === 'hybrid_search') {
    try {
      await benchOps.hybrid_search(ctx)(0);
      note = 'one $rankFusion stage';
    } catch {
      ctx.hybridAppSide = true;
      note = 'two queries fused in the app ($rankFusion not supported by this server)';
    }
  }
  const stats = await runBench(benchOps[t.id](ctx), benchParams(t));
  res.json({ db: 'mongodb', test: t.id, ...stats, note });
}));

// Reset deletes everything, including the 1M-record test data, and reloads the 30-shipment demo
app.post('/api/reset', wrap(async (_req, res) => {
  if (scaleJob?.running) {
    scaleJob.cancelled = true;
    for (let i = 0; i < 120 && scaleJob.running; i++) await new Promise((r) => setTimeout(r, 250));
  }
  await seed();
  ensureSearchIndexes(); // the indexes were dropped with the collections
  res.json({ ok: true, counts: await counts() });
}));

app.get('/api/health', wrap(async (_req, res) => {
  await db.command({ ping: 1 });
  let vroom = 'down';
  try {
    // VROOM answers even while OSRM is still building its road graph, so check both
    const [v, o] = await Promise.all([
      fetch(`${config.vroomUrl}/health`, { signal: AbortSignal.timeout(2000) }),
      fetch(`${config.osrmUrl}/nearest/v1/driving/55.27,25.2`, { signal: AbortSignal.timeout(2000) })
    ]);
    vroom = v.ok && o.ok ? 'up' : 'down';
  } catch {}
  res.json({ db: 'mongodb', live: 'change streams', mongo: 'up', atlas: /\.mongodb\.net/.test(config.mongoUri), vroom, routingMode: config.routingMode });
}));

// ---------- live updates via change streams ----------
const sseClients = new Set();
app.get('/api/events', (req, res) => {
  res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

let changeStream = null;
function stopChangeStream() {
  changeStream?.close().catch(() => {});
  changeStream = null;
}
function startChangeStream() {
  try {
    const stream = (changeStream = db.watch(
      [{ $match: { 'ns.coll': { $in: ['shipments', 'vehicles', 'routePlans', 'drivers'] } } }],
      { fullDocument: 'updateLookup' }
    ));
    let timer = null;
    stream.on('change', (ch) => {
      // debounce: a transaction emits several events
      clearTimeout(timer);
      timer = setTimeout(() => {
        const msg = JSON.stringify({ coll: ch.ns.coll, op: ch.operationType, at: Date.now() });
        for (const c of sseClients) c.write(`data: ${msg}\n\n`);
      }, 150);
    });
    stream.on('error', (e) => console.warn('[change stream]', e.message));
  } catch (e) {
    console.warn('[change stream] not available:', e.message);
  }
}

// ---------- boot ----------
await connect();
if ((await col.vehicles().estimatedDocumentCount()) === 0) {
  await seed();
  console.log('Empty database — seeded demo data.');
}
if ((await col.drivers().estimatedDocumentCount()) === 0) await seedDriversMongo(); // database from before drivers existed
if ((await col.incidents().estimatedDocumentCount()) === 0) {
  // database from an earlier version of the demo: add the incident history and synonyms
  const seedIncidents = JSON.parse(fs.readFileSync(new URL('./incidents.seed.json', import.meta.url), 'utf8'));
  await col.incidents().insertMany(seedIncidents.map((x) => ({ ...x, createdAt: new Date(x.createdAt) })));
  await col.searchSynonyms().deleteMany({});
  await col.searchSynonyms().insertMany(synonymSets.map((synonyms) => ({ mappingType: 'equivalent', synonyms })));
}
ensureSearchIndexes();
warmUp().then(() => console.log('Embedding model ready.')).catch((e) => console.warn(e.message));
startChangeStream();
app.listen(config.port, () => console.log(`Logistics demo on http://localhost:${config.port} (routing: ${config.routingMode})`));
