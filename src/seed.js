import { connect, seed, client } from './db.js';

await connect();
await seed();
console.log('Seeded vehicles, collection points and 30 shipments.');
await client.close();
