import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObjectId } from 'mongodb';
import { config } from './config.js';
import { connect, col, client, seed, db } from './db.js';
import { solve } from './routing.js';
import { suggest } from './planner.js';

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
app.get('/api/state', wrap(async (_req, res) => {
  const [vehicles, collectionPoints, shipments, plans] = await Promise.all([
    col.vehicles().find().sort({ 'capacity.weightKg': 1 }).toArray(),
    col.collectionPoints().find().toArray(),
    col.shipments().find({ status: { $in: ['pending', 'assigned'] } }).sort({ ref: 1 }).toArray(),
    col.routePlans().find({ status: 'active' }).sort({ createdAt: -1 }).toArray()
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

  const doc = { createdAt: new Date(), shipmentIds: ids, ...result };
  const { insertedId } = await col.suggestions().insertOne(doc);
  res.json({ suggestionId: insertedId, ...result, queries });
}));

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

        const { insertedId } = await col.routePlans().insertOne(
          { ...route, status: 'active', engine: sug.engine, suggestionId: sug._id, createdAt: new Date() },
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
app.post('/api/plans/:id/complete', wrap(async (req, res) => {
  const plan = await col.routePlans().findOne({ _id: oid(req.params.id), status: 'active' });
  if (!plan) throw httpError(404, 'Active plan not found');
  const lastStop = plan.stops[plan.stops.length - 1];
  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      await col.routePlans().updateOne({ _id: plan._id }, { $set: { status: 'completed', completedAt: new Date() } }, { session });
      await col.shipments().updateMany({ planId: plan._id }, { $set: { status: 'delivered', deliveredAt: new Date() } }, { session });
      await col.vehicles().updateOne({ _id: plan.vehicleId }, { $set: { status: 'available', location: lastStop.location, updatedAt: new Date() } }, { session });
    });
  } finally {
    await session.endSession();
  }
  res.json({ ok: true });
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

app.post('/api/reset', wrap(async (_req, res) => {
  await seed();
  res.json({ ok: true });
}));

app.get('/api/health', wrap(async (_req, res) => {
  await db.command({ ping: 1 });
  let vroom = 'down';
  try {
    const r = await fetch(`${config.vroomUrl}/health`, { signal: AbortSignal.timeout(2000) });
    vroom = r.ok ? 'up' : 'down';
  } catch {}
  res.json({ mongo: 'up', atlas: /\.mongodb\.net/.test(config.mongoUri), vroom, routingMode: config.routingMode });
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

function startChangeStream() {
  try {
    const stream = db.watch(
      [{ $match: { 'ns.coll': { $in: ['shipments', 'vehicles', 'routePlans'] } } }],
      { fullDocument: 'updateLookup' }
    );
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
startChangeStream();
app.listen(config.port, () => console.log(`Logistics demo on http://localhost:${config.port} (routing: ${config.routingMode})`));
