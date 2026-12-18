# Fleet planner: a logistics demo on MongoDB, with a PostgreSQL twin

Select shipments, and the app suggests the vehicle that fits best and gives it an optimised route on real roads. Dispatchers can search shipments in English and Arabic, and look up similar past incidents with how they were resolved.

The same app runs on **MongoDB** (port 8080) and on **PostgreSQL** (port 8081), with the same UI, planner and routing, so you can compare them side by side. Everything runs locally in Docker. Maps and routing are open source (OpenStreetMap, OSRM, VROOM, MapLibre).

```
Browser (MapLibre + OpenFreeMap tiles)
   │
   ├── :8080 Node API ──► MongoDB (Atlas local image: Atlas Search + Vector Search)
   └── :8081 Node API ──► PostgreSQL + PostGIS + pg_trgm + pgvector
            │
            └──► VROOM (route optimiser) ──► OSRM (UAE/GCC road network)
```

Road speeds are free-flow: no traffic or congestion, by design.

## Run it

Needs Docker with about 12 GB of memory for the benchmark at 1M records (Docker Desktop > Settings > Resources).

```bash
docker compose up -d --build
open http://localhost:8080   # MongoDB
open http://localhost:8081   # PostgreSQL
```

**First start:** Docker downloads the GCC road map (about 1 GB) and builds the routing graph. That takes 10 to 25 minutes, once; the files stay in `data/osrm`. Until it's ready, the top bar shows *Routing: Straight-line estimate* and the planner still works. Follow progress with `docker compose logs -f osrm-download osrm-prepare`. To do this ahead of a demo instead, run `./scripts/prepare-osrm.sh`.

**For the benchmark, give both databases equal limits** (3 CPUs and 6 GB each, sized for Docker with 10 CPUs and 15 GB; edit the file for other machines):

```bash
docker compose -f docker-compose.yml -f docker-compose.bench.yml up -d
docker stats --no-stream   # mongo and postgres should show "/ 6GiB"
```

Don't go below 6 GB for MongoDB with the 1M records loaded: the local image runs the database and its search engine in one container, and at 5 GB Docker stops it for running out of memory.

**Check the apps:** `docker compose ps` should list mongo and postgres as *healthy*, and osrm and vroom as *running*. The apps wait for their database to be healthy (for MongoDB: accepting writes) before starting.

**If the MongoDB app keeps restarting with "not primary"**, the local MongoDB was recreated under a different hostname and can't find itself in its replica set config. Run `./scripts/fix-mongo-hostname.sh` once; it repoints the config at the fixed hostname `mongodb` and keeps your data.

On first start, each app seeds itself with 8 vehicles, 12 drivers, 6 Dubai collection points, 30 shipments and 240 past incidents. MongoDB also creates its Atlas Search and Vector Search indexes, which take a few seconds to become ready. **Reset demo data** in the top bar deletes everything in that app's database, including the 1M-record benchmark data, and reloads the demo set. On MongoDB it drops the collections (dropping is instant even with a million documents, where `deleteMany` takes minutes) and recreates the search indexes; on Postgres it truncates every table. A reset during a benchmark load cancels the load first.

**The embedding model** (multilingual-e5-small, about 120 MB) downloads from Hugging Face the first time an app starts and is cached in a Docker volume. Run the stack once before the demo so it's cached. Nothing leaves the machine after that: no API keys and no external calls.

**Using MongoDB Atlas instead of the local MongoDB:** `cp .env.example .env`, set `MONGODB_URI` to your Atlas connection string, then `docker compose up -d --build`.

**Running without Docker:** `npm install`, then `npm start` (MongoDB, needs `MONGODB_URI`) or `npm run start:pg` (needs `DATABASE_URL`), with VROOM on port 3000.

**If VROOM isn't running**, the app keeps working with a straight-line estimate and labels it in the UI (`ROUTING_MODE=auto`). Set `ROUTING_MODE=vroom` to make it fail instead.

## Demo script

### Planning (about 5 minutes)

1. **Pick a few shipments** from one collection point (use the *From* filter or click a hub square on the map). The selection bar totals weight and volume.
2. **Suggest vehicle.** The route sheet shows the recommended vehicle, its trip cost, load use, and the numbered stops on the map. Switch between the other vehicles that fit to compare costs.
3. Open **MongoDB queries behind this suggestion**. It shows the aggregation that totals the load and the `$geoNear` that finds vehicles that fit, nearest first, in a single query.
4. **Confirm and dispatch.** One multi-document ACID transaction marks the vehicle busy, assigns the shipments and stores the route. Open a second browser tab first: it updates on its own through change streams.
5. **Cold chain:** select a shipment tagged *Cold chain* (from RAK). Only the reefer qualifies (`features: {$all: ["refrigerated"]}`), so the flexible schema does the filtering.
6. **Split load:** tick the header checkbox to select everything. No single truck fits, so VROOM splits the load across the fleet (routes A, B, C and so on) and reports anything that fits nowhere.
7. **Routes tab, then Find routes near a point:** click anywhere on the map. `$geoNear` on the stored route LineStrings returns every active route within 2 km.
8. **Mark delivered:** the vehicle becomes available again at its last drop, so the next suggestion starts from there.

### Drivers and the driver app (about 3 minutes)

1. Open the **Drivers** tab. Each driver has licence classes, certificates that expire, and hours left in today's shift. Khalid's cold-chain certificate has expired, Tariq has only 2 hours left, and Faisal is off duty.
2. Select a *Cold chain* shipment from RAK and press **Suggest vehicle**. The sheet now names a driver: the nearest one with the right licence class, a valid cold-chain certificate and enough hours for the trip. Khalid and Tariq are skipped. Open the queries: on MongoDB it's one `$geoNear` on the drivers, with `$elemMatch` on the certificate array; on Postgres it's a join to shifts plus a double `NOT EXISTS` over the certificates table.
3. Dispatch, then open **Driver view** on the route (it works well on a phone). The trip screen shows the stops, what to pick up and drop at each one in English and Arabic, and the driver. Open *How this screen was read*: **1 document** on MongoDB, **a 9-table query** on Postgres.
4. Record a delivery: enter who received it and press **Delivered**. Mark one as **Couldn't deliver** and that shipment goes back to the pending list. After the last drop-off the trip completes itself, and the vehicle and driver become available again, with the driver's hours reduced.

**What to say:** the trip document carries a copy of the driver and the manifest as they were at dispatch (the extended reference pattern), so the driver app reads one document and the trip stays a true record even if the driver's details change later. Proof of delivery is one `$push`. The Postgres version, modelled the usual way, links to the current driver row, so an old trip shows today's driver details unless you add snapshot columns, and it writes a row per shipment for proof of delivery.

### Search: Atlas Search (about 3 minutes)

Type in the search box above the shipments list, on both apps side by side.

| Type this | What happens | MongoDB | PostgreSQL |
| --- | --- | --- | --- |
| `pharmcy` | typo in the customer name | finds Oasis Pharmacy | finds it too (trigram match on the name) |
| `insulen` | typo in the goods | finds the insulin shipment | **finds nothing**: trigram typo matching only covers the customer name |
| `reefer` | synonym | finds chilled and frozen goods | finds them, via synonyms the app expands itself |
| `مبرد` | Arabic word for "chilled" | finds chilled and frozen goods | finds them the same way |
| `صيدلية` | Arabic customer name | finds صيدلية الواحة | finds it (Arabic text search config) |
| `JLT` | area abbreviation | finds Jumeirah Lakes Towers | finds it |
| `oas` | typing in progress | autocomplete matches Oasis Pharmacy | prefix match |

Then click a facet (status, collection point, cold chain), select a result and plan it as usual. Open **Atlas Search pipeline** or **SQL** to compare the queries.

**What to say:** Postgres can do most of this, but it's assembled from separate pieces: two text-search columns (one per language), trigram indexes, a synonyms table the app expands by hand (managed Postgres doesn't allow custom dictionary files), and `GROUP BY` queries for the counts. On MongoDB, it's one Atlas Search index and one `$search` stage, with fuzzy matching on every field.

### Similar incidents: Vector Search and hybrid search (about 3 minutes)

Open the **Incidents** tab.

1. Click **Gate security**. Hybrid search finds past "access denied" incidents with how they were resolved, including notes written in Arabic.
2. Switch to **Keywords**: nothing, because no past note uses those exact words. Switch to **Meaning**: the right incidents come back. That's the difference vector search makes.
3. Click **الأمن منع السائق** (Arabic for "security stopped the driver"), then **A plate number**. Hybrid search combines meaning with exact keywords, so the plate number matches exactly.
4. Type a new problem, choose a collection point and click **Log as new incident**. The app embeds it, suggests a category from the most similar past incidents, and it's searchable straight away. There's no sync job to wait for.

**What to say:** pgvector is good, and the Postgres version does the same with hand-written rank fusion in SQL. MongoDB's advantage is that text search, vector search, filters and live operational data are in one place with one query language, and hybrid search is a single `$rankFusion` stage.

**About the model:** the demo uses a small local model so it runs offline. It matches meaning well within a language and only partly across languages: "gate closed, security refused entry to the driver" brings up Arabic notes, while shorter English phrasings mostly return English ones. For production, use a stronger multilingual embedding model, such as Voyage AI.

## Benchmark: MongoDB vs PostgreSQL on 1M records

Open **http://localhost:8080/bench.html** (or *Latency benchmark* in the top bar). There's nothing to set. The page:

1. **Loads the test data automatically**, one database at a time: 1,000,000 shipments, 200,000 incidents and 100,000 completed trips with drivers and proof of delivery. The records are identical in both databases (generated deterministically; the incident vectors are real embeddings with small variations, so they cluster the way real notes do). Expect a few minutes per database. If an earlier load was interrupted, that database is reset and loaded again.
2. **Waits for MongoDB's search indexes** to index every document. Timing search over a partly built index would flatter MongoDB, so those tests stay locked until it's done.
3. **Runs every test with one fixed protocol:** 20 warm-up calls, then 200 timed calls from 8 concurrent clients (the dispatch transaction runs one at a time), 3 rounds per test alternating which database goes first, median round reported. The apps enforce the same numbers, so every run is comparable.
4. **Measures storage on disk**, a little over a minute after loading so MongoDB has written its compressed checkpoint: MongoDB's document size before compression, its data and index size on disk, and Postgres's data (including TOAST) and index size. Postgres has no page compression; its index size includes the full-text, trigram, GiST and HNSW indexes. MongoDB's Atlas Search and Vector Search indexes live in the search process and aren't included, so say that when you show the totals.

The same thing from the command line, with the storage summary at the end:

```bash
node scripts/bench.mjs
node scripts/bench.mjs --mongo http://host:8080 --pg http://host:8081 --out results.json
```

| Test | What runs on MongoDB | What runs on PostgreSQL |
| --- | --- | --- |
| Read one shipment by reference | `findOne` on an indexed field | `SELECT` with the collection-point join |
| Load the dispatch screen | 4 `find`s | 4 queries, including the route-plan join |
| Nearest vehicles that fit a load | `$geoNear` with a capacity filter | KNN `<->` with a capacity filter |
| Read one full route plan | `findOne` by `_id` | the 5-table join that rebuilds the plan |
| Driver's trip screen | `findOne` by `_id` | one query over 9 tables: plans, vehicles, drivers, certificates, stops, stop links, shipments, collection points, proof of delivery |
| Qualified driver nearest a hub | `$geoNear` with `$elemMatch` on certificates | join to shifts, `NOT EXISTS` over certificates, KNN order |
| Routes within 2 km of a point | up to 50 stored LineStrings that pass within 2 km, unsorted: `$geoIntersects` with a 2 km disc | the same with `ST_DWithin` |
| Shipment search | the Atlas Search pipeline the app uses | the synonym lookup plus the full-text and trigram query the app uses |
| Similar incidents by meaning | `$vectorSearch` | pgvector `<=>` with HNSW |
| Similar incidents, hybrid | `$rankFusion` | rank fusion written in SQL |
| Dispatch transaction | vehicle, driver, route plan and shipments in one transaction, rolled back | vehicle, route plan, each stop, stop links and shipments in one transaction, rolled back |

**Tuning applied to both, the way an expert would build each:**
- MongoDB: the search index stores the fields the results list shows, so results come straight from the search engine (`returnStoredSource`) without a second fetch per result; the dispatch screen skips each trip's manifest; an index on `{status, ref}` serves the dispatch screen in order.
- Postgres: the matching `(status, ref)` index; queries already select only the columns they need.
- The routes test returns routes within 2 km without sorting by distance on both, which is what a dispatcher needs.
- Not changed on purpose: vector search effort stays equal (150 candidates on both). Lowering it would be faster and less accurate, and would rig the result.

After upgrading, the app updates the existing shipment search index in the background. The benchmark stays locked until that rebuild has finished, because the search engine shares the MongoDB container while it works.

**What makes the comparison fair:**
- Both apps use the same number of database connections (`DB_POOL_SIZE`, 32 by default).
- Postgres gets production-style memory settings (`shared_buffers=1GB` and so on) instead of its 128 MB default.
- pgvector searches the same number of candidates as MongoDB's `numCandidates` (150).
- For equal CPU and memory limits, start with `docker compose -f docker-compose.yml -f docker-compose.bench.yml up -d`. The local MongoDB image runs the database and its search engine in one container, so they share those limits. On Atlas, search can run on dedicated search nodes.
- Don't run anything else heavy on the machine during a run.

**Say what these numbers are:** a laptop, no network between app and database, and a data set of a few GB that still fits in memory. Production on Azure adds network round trips, TLS and replication, and at 50 GB results depend on cache size and disks.

## How the suggestion works

1. An aggregation totals the selected shipments' weight and volume, collects their required equipment, and takes the centroid of their pickup points.
2. A `$geoNear` on `vehicles` keeps only available vehicles with enough weight capacity, volume capacity and equipment, sorted by distance to the pickups (top 4).
3. For each candidate, VROOM solves a pickup-and-delivery problem: every pickup comes before its drop, and capacity is checked on both weight and volume at every stop. The route starts at the vehicle's position and ends at the last drop.
4. Candidates are ranked by trip cost (route km times the vehicle's cost per km). The empty run to the first pickup is included, so a big truck far away loses to a nearby van.
5. If no single vehicle fits, VROOM gets the whole available fleet and splits the load.

## Data model (MongoDB)

| Collection | Holds | Indexes |
| --- | --- | --- |
| `vehicles` | capacity `{weightKg, volumeM3}`, `costPerKm`, `features[]`, `status`, GeoJSON `location` | `2dsphere` on location, compound on status and capacity |
| `collectionPoints` | hubs with GeoJSON `location` | `2dsphere` |
| `shipments` | weight, volume, `requires[]`, English and Arabic customer and area names, goods description, embedded `pickup` and `destination`, `status` | `2dsphere`, status, Atlas Search `shipments_search` |
| `routePlans` | vehicle and driver snapshots, ordered `stops[]`, the `manifest` (what each shipment is, in English and Arabic), proof of delivery `pod[]`, road `geometry` as a LineString, km, minutes, cost, utilisation | `2dsphere` on geometry, status, driver |
| `drivers` | licence `{number, classes[], expires}`, `certifications[]` of `{type, expires}`, `minutesLeft` in today's shift, `status`, embedded `base` hub with GeoJSON location | `2dsphere` on base location, unique employee id |
| `suggestions` | short-lived planner output, confirmed by id | TTL, expires after 15 minutes |
| `incidents` | note (English or Arabic), category, resolution, hub, plate, 384-number `embedding` | Atlas Search `incidents_text`, Atlas Vector Search `incidents_vector` |
| `searchSynonyms` | synonym sets used by Atlas Search | none |
| `benchMeta` | records that the 1M-record benchmark data finished loading | none |

If you change a search index definition in `src/searchIndexes.js`, drop that index (`db.<collection>.dropSearchIndex('<name>')`) and restart the app to recreate it.

## Files

- `src/server.js`: MongoDB API: planning, search, incidents, transactions, change streams
- `src/searchIndexes.js`: Atlas Search and Vector Search index definitions
- `src/pg/`, `postgres/`: the PostgreSQL version (API, data layer, schema, Docker image)
- `src/planner.js`, `src/routing.js`: vehicle ranking, VROOM client, straight-line fallback
- `src/drivers.js`: driver seed data, matching rules (licence, certificates, shift hours) and the trip view shape, shared by both backends
- `src/embed.js`: local multilingual embedding model
- `src/seedData.js`, `src/searchData.js`, `src/incidents.seed.json`: Dubai demo data in English and Arabic (fictional customers), with precomputed incident embeddings
- `scripts/build-incidents.mjs`: regenerates the incident data and embeddings
- `public/`: the planner, the driver app (`trip.html`) and the benchmark page (`bench.html`)
- `src/benchStats.js`, `src/scaleData.js`, `scripts/bench.mjs`: the fixed benchmark protocol, the 1M-record data generator and the command-line version
- `COMPARISON.md`: MongoDB vs PostgreSQL, measured on this app
- `test/`: `npm test` runs the planner, routing and driver-matching tests

Map data © OpenStreetMap contributors. Tiles from OpenFreeMap.
