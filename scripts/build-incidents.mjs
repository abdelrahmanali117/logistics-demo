// Generates the incident seed file (notes + precomputed embeddings) so the demo database
// loads instantly without running the model for every note at startup.
//   node scripts/build-incidents.mjs
import fs from 'node:fs';
import { incidentTemplates } from '../src/searchData.js';
import { collectionPoints, vehicles, destinations } from '../src/seedData.js';
import { embedPassages } from '../src/embed.js';

function rng(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
const r = rng(99);
const pick = (arr) => arr[Math.floor(r() * arr.length)];
const plates = vehicles.filter((v) => v.type !== 'motorbike').map((v) => v.plate);

const incidents = [];
for (let i = 0; i < 240; i++) {
  const t = pick(incidentTemplates);
  const dest = pick(destinations);
  let hub = pick(collectionPoints).code;
  if (t.category === 'temperature_excursion') hub = r() < 0.7 ? 'RAK' : hub;
  if (t.category === 'missing_documents') hub = r() < 0.6 ? 'JAFZA' : hub;
  const plate = pick(plates);
  const ref = `SHP-${900 + Math.floor(r() * 99)}`;
  const variant = Math.floor(r() * t.notes.length);
  let note = t.notes[variant].replace('{dest}', dest.name);
  if (r() < 0.35) note += ` (${ref}, ${plate})`;
  incidents.push({
    note,
    category: t.category,
    variant: `${t.category}:${variant}`, // same underlying problem, used to group repeats in the UI
    resolution: t.resolution,
    hub,
    plate,
    shipmentRef: ref,
    createdAt: new Date(Date.UTC(2026, 11, 16) - Math.floor(r() * 120 * 86400_000)).toISOString()
  });
}

console.log(`Embedding ${incidents.length} notes…`);
const vectors = [];
for (let i = 0; i < incidents.length; i += 32) {
  vectors.push(...(await embedPassages(incidents.slice(i, i + 32).map((x) => x.note))));
}
incidents.forEach((x, i) => (x.embedding = vectors[i].map((v) => Math.round(v * 1e5) / 1e5)));
fs.writeFileSync(new URL('../src/incidents.seed.json', import.meta.url), JSON.stringify(incidents));
console.log('Wrote src/incidents.seed.json');
