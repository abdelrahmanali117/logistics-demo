import { MongoClient } from 'mongodb';
import { config } from './config.js';
import { collectionPoints, vehicles, buildShipments } from './seedData.js';

if (!config.mongoUri) {
  console.error('MONGODB_URI is not set. Copy .env.example to .env and paste your Atlas connection string.');
  process.exit(1);
}
export const client = new MongoClient(config.mongoUri, { appName: 'fleet-planner-demo' });
export let db;

export async function connect() {
  await client.connect();
  db = client.db(config.dbName);
  await ensureIndexes();
  return db;
}

export const col = {
  vehicles: () => db.collection('vehicles'),
  collectionPoints: () => db.collection('collectionPoints'),
  shipments: () => db.collection('shipments'),
  routePlans: () => db.collection('routePlans'),
  suggestions: () => db.collection('suggestions')
};

export async function ensureIndexes() {
  await Promise.all([
    col.vehicles().createIndex({ location: '2dsphere' }),
    col.vehicles().createIndex({ status: 1, 'capacity.weightKg': 1, 'capacity.volumeM3': 1 }),
    col.collectionPoints().createIndex({ location: '2dsphere' }),
    col.shipments().createIndex({ status: 1, createdAt: -1 }),
    col.shipments().createIndex({ 'pickup.location': '2dsphere' }),
    col.shipments().createIndex({ 'destination.location': '2dsphere' }),
    col.routePlans().createIndex({ geometry: '2dsphere' }),
    col.routePlans().createIndex({ status: 1, createdAt: -1 }),
    // Suggestions are short-lived: TTL index removes them after 15 minutes
    col.suggestions().createIndex({ createdAt: 1 }, { expireAfterSeconds: 900 })
  ]);
}

export async function seed() {
  for (const c of Object.values(col)) await c().deleteMany({});
  await col.collectionPoints().insertMany(collectionPoints.map((c) => ({ ...c })));
  await col.vehicles().insertMany(vehicles.map((v) => ({ ...v, updatedAt: new Date() })));
  await col.shipments().insertMany(buildShipments(30));
}
