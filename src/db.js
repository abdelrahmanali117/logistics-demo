import { MongoClient } from 'mongodb';
import { config } from './config.js';
import fs from 'node:fs';
import { collectionPoints, vehicles, buildShipments } from './seedData.js';
import { synonymSets } from './searchData.js';
import { seedDrivers } from './drivers.js';

const incidentsSeed = JSON.parse(fs.readFileSync(new URL('./incidents.seed.json', import.meta.url), 'utf8'));

if (!config.mongoUri) {
  console.error('MONGODB_URI is not set. Copy .env.example to .env and paste your Atlas connection string.');
  process.exit(1);
}
export const client = new MongoClient(config.mongoUri, { appName: 'fleet-planner-demo', maxPoolSize: config.poolSize });
export let db;

export async function connect() {
  // The local Atlas image can take a little while to start: retry for up to ~2 minutes
  for (let attempt = 1; ; attempt++) {
    try {
      await client.connect();
      await client.db('admin').command({ ping: 1 });
      break;
    } catch (e) {
      if (attempt >= 24) throw e;
      console.log(`Waiting for MongoDB (${e.message})…`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  // A replica set answers pings before it has a primary; writes fail until then, so wait for it
  for (let attempt = 1; ; attempt++) {
    const hello = await client.db('admin').command({ hello: 1 });
    if (hello.isWritablePrimary) break;
    if (attempt >= 60) throw new Error('MongoDB is running but has no primary. If you recreated the container, run ./scripts/fix-mongo-hostname.sh');
    if (attempt === 1 || attempt % 6 === 0) console.log('Waiting for MongoDB to become primary…');
    await new Promise((r) => setTimeout(r, 5000));
  }
  db = client.db(config.dbName);
  await ensureIndexes();
  return db;
}

export const col = {
  vehicles: () => db.collection('vehicles'),
  collectionPoints: () => db.collection('collectionPoints'),
  shipments: () => db.collection('shipments'),
  routePlans: () => db.collection('routePlans'),
  suggestions: () => db.collection('suggestions'),
  incidents: () => db.collection('incidents'),
  searchSynonyms: () => db.collection('searchSynonyms'),
  drivers: () => db.collection('drivers')
};

export async function ensureIndexes() {
  await Promise.all([
    col.vehicles().createIndex({ location: '2dsphere' }),
    col.vehicles().createIndex({ status: 1, 'capacity.weightKg': 1, 'capacity.volumeM3': 1 }),
    col.collectionPoints().createIndex({ location: '2dsphere' }),
    col.shipments().createIndex({ status: 1, createdAt: -1 }),
    col.shipments().createIndex({ status: 1, ref: 1 }), // dispatch screen: pending shipments in ref order, no in-memory sort
    col.shipments().createIndex({ ref: 1 }, { unique: true }),
    col.shipments().createIndex({ 'pickup.location': '2dsphere' }),
    col.shipments().createIndex({ 'destination.location': '2dsphere' }),
    col.routePlans().createIndex({ geometry: '2dsphere' }),
    col.routePlans().createIndex({ status: 1, createdAt: -1 }),
    // Suggestions are short-lived: TTL index removes them after 15 minutes
    col.suggestions().createIndex({ createdAt: 1 }, { expireAfterSeconds: 900 }),
    col.incidents().createIndex({ hub: 1, createdAt: -1 }),
    col.drivers().createIndex({ 'base.location': '2dsphere' }),
    col.drivers().createIndex({ employeeId: 1 }, { unique: true }),
    col.routePlans().createIndex({ 'driver.driverId': 1, status: 1 })
  ]);
}

// Reset: drop every collection (fast even with a million documents, unlike deleteMany),
// then recreate indexes and the demo data. Atlas Search indexes go with the collections,
// so the caller recreates them.
export async function seed() {
  const existing = await db.listCollections({}, { nameOnly: true }).toArray();
  for (const { name } of existing) if (!name.startsWith('system.')) await db.collection(name).drop().catch(() => {});
  await ensureIndexes();
  await col.collectionPoints().insertMany(collectionPoints.map((c) => ({ ...c })));
  await col.vehicles().insertMany(vehicles.map((v) => ({ ...v, updatedAt: new Date() })));
  await col.shipments().insertMany(buildShipments(30));
  await col.incidents().insertMany(incidentsSeed.map((x) => ({ ...x, createdAt: new Date(x.createdAt) })));
  await col.searchSynonyms().insertMany(synonymSets.map((synonyms) => ({ mappingType: 'equivalent', synonyms })));
  await seedDriversMongo();
}

export async function seedDriversMongo() {
  const hubs = new Map(collectionPoints.map((c) => [c.code, c]));
  await col.drivers().insertMany(seedDrivers().map(({ baseCode, ...d }) => {
    const h = hubs.get(baseCode);
    return { ...d, base: { code: h.code, name: h.name, location: h.location } };
  }));
}
