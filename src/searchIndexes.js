// Atlas Search and Atlas Vector Search index definitions, created automatically at startup.
// They work on Atlas and on the local mongodb/mongodb-atlas-local image. They stay in sync with
// the collections on their own: no ETL, no second system.
import { col } from './db.js';
import { EMBED_DIMS } from './embed.js';

export const SEARCH_INDEXES = [
  {
    coll: 'shipments',
    name: 'shipments_search',
    type: 'search',
    definition: {
      analyzer: 'lucene.standard',
      mappings: {
        dynamic: false,
        fields: {
          ref: { type: 'string' },
          consignee: [
            { type: 'string' },
            { type: 'autocomplete', tokenization: 'edgeGram', minGrams: 2, maxGrams: 15, foldDiacritics: true }
          ],
          consigneeAr: [
            { type: 'string', analyzer: 'lucene.arabic' },
            { type: 'autocomplete', tokenization: 'edgeGram', minGrams: 2, maxGrams: 15 }
          ],
          description: { type: 'string' },
          status: { type: 'token' },
          requires: { type: 'token' },
          pickup: { type: 'document', fields: { code: { type: 'token' } } },
          destination: {
            type: 'document',
            fields: {
              name: { type: 'string' },
              nameAr: { type: 'string', analyzer: 'lucene.arabic' },
              location: { type: 'geo' }
            }
          }
        }
      },
      // The fields the results list shows are stored in the search index, so results come straight
      // from the search engine (returnStoredSource) without fetching each document from the database
      storedSource: {
        include: ['ref', 'consignee', 'consigneeAr', 'description', 'weightKg', 'volumeM3', 'requires', 'status',
          'pickup.code', 'pickup.name', 'destination.name', 'destination.nameAr']
      },
      synonyms: [
        { name: 'fleet_en', analyzer: 'lucene.standard', source: { collection: 'searchSynonyms' } },
        { name: 'fleet_ar', analyzer: 'lucene.arabic', source: { collection: 'searchSynonyms' } }
      ]
    }
  },
  {
    coll: 'incidents',
    name: 'incidents_text',
    type: 'search',
    definition: {
      mappings: {
        dynamic: false,
        fields: {
          note: { type: 'string', analyzer: 'lucene.standard', multi: { ar: { type: 'string', analyzer: 'lucene.arabic' } } },
          plate: { type: 'string' },
          shipmentRef: { type: 'string' },
          hub: { type: 'token' },
          category: { type: 'token' }
        }
      }
    }
  },
  {
    coll: 'incidents',
    name: 'incidents_vector',
    type: 'vectorSearch',
    definition: {
      fields: [
        { type: 'vector', path: 'embedding', numDimensions: EMBED_DIMS, similarity: 'cosine' },
        { type: 'filter', path: 'hub' },
        { type: 'filter', path: 'category' }
      ]
    }
  }
];

const ready = new Set();

async function ensureOne(ix) {
  const c = col[ix.coll]();
  const [existing] = await c.listSearchIndexes(ix.name).toArray();
  if (!existing) {
    await c.createSearchIndex({ name: ix.name, type: ix.type, definition: ix.definition });
    console.log(`[search] creating index ${ix.name}`);
    return;
  }
  // Upgrade an index made by an earlier version of the app (stored source added later).
  // The old version keeps answering queries while the new one builds.
  if (ix.definition.storedSource && !existing.latestDefinition?.storedSource) {
    await c.updateSearchIndex(ix.name, ix.definition);
    console.log(`[search] updating index ${ix.name} (adding stored fields)`);
  }
}

// Stored source can only be read once the version of the index that has it is fully built
let storedReady = false;
export async function storedSourceReady() {
  if (storedReady) return true;
  const [info] = await col.shipments().listSearchIndexes('shipments_search').toArray().catch(() => []);
  storedReady = Boolean(info?.status === 'READY' && info.latestDefinition?.storedSource);
  return storedReady;
}

// Any search index not fully READY (building, or rebuilding after an update): the search
// process is busy and shares the machine with the database
export async function searchIndexesBusy() {
  for (const ix of SEARCH_INDEXES) {
    const [info] = await col[ix.coll]().listSearchIndexes(ix.name).toArray().catch(() => []);
    if (!info) return `Search index ${ix.name} not created yet`;
    if (info.status !== 'READY') return `Search index ${ix.name} is ${String(info.status).toLowerCase()}`;
  }
  return null;
}

// Create/update all indexes, retrying while the search process (mongot) starts up
export async function ensureSearchIndexes() {
  for (let attempt = 1; attempt <= 30; attempt++) {
    try {
      for (const ix of SEARCH_INDEXES) await ensureOne(ix);
      return;
    } catch (e) {
      if (attempt === 30) return console.warn('[search] could not create search indexes:', e.message);
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

export async function isSearchReady(name) {
  if (ready.has(name)) return true;
  const ix = SEARCH_INDEXES.find((x) => x.name === name);
  const [info] = await col[ix.coll]().listSearchIndexes(name).toArray().catch(() => []);
  if (info?.queryable) ready.add(name);
  return ready.has(name);
}
