# MongoDB vs PostgreSQL: the same fleet planner, built twice

Both versions serve the same API to the same UI, use the same planner and the same VROOM/OSRM routing, and return the same recommendations. Only the data layer differs.

| | MongoDB (`src/server.js`, `src/db.js`) | PostgreSQL + PostGIS (`src/pg/`, `postgres/schema.sql`) |
| --- | --- | --- |
| Data-layer code (non-blank, non-comment lines) | 237 | 436 (100 schema, 129 mapping and seed, 207 API) |
| Storage for one route plan | 1 document | 4 tables: `route_plans`, `route_stops`, `route_stop_shipments`, `shipments` (plus `vehicles` for the vehicle details) |
| Reading active routes | `find({status:'active'})` | 1 query joining 5 tables with 3 correlated subqueries and `json_agg` to rebuild the nested shape |
| Writes to dispatch one route with 5 stops | 3 | 12 (3, plus one per stop, plus one per stop that handles shipments) |
| Translating rows to JSON | none: documents are already the API shape | `toVehicle`, `toShipment`, `toPlan`, `ST_AsGeoJSON` on every read, `ST_GeomFromGeoJSON` on every write |
| Geo index and nearest-vehicle query | `2dsphere` + `$geoNear` | GiST + `<->` KNN with `ST_Distance` (PostGIS, an extension) |
| Routes within 2 km of a point | `$geoNear` on a stored LineString | `ST_DWithin` on a stored geography LineString |
| Live updates | change streams: no schema objects, resumable via resume token, can carry the full document | 3 triggers + a plpgsql function + `LISTEN`; 8 KB payload limit; events sent while the listener is down are lost; needs a dedicated connection (not through PgBouncer transaction pooling) |
| Expiring suggestions | TTL index | `setInterval` cleanup job (or `pg_cron`) |
| Planner output stored as-is | native | JSONB column |
| New vehicle attribute | add the field | `ALTER TABLE` migration, or move attributes into JSONB |
| Drivers | 1 collection; licence classes and certificates (with expiry) are arrays in the driver document | 3 tables: `drivers`, `driver_certifications`, `driver_shifts` |
| Finding a qualified driver | one `$geoNear` with `$elemMatch` per required certificate | join to today's shift, double `NOT EXISTS` over certificates, KNN order |
| Driver's trip screen | 1 document: stops, manifest, driver snapshot and proof of delivery | 1 query over 9 tables, rebuilt into JSON with nested `json_agg` |
| Who drove a trip, months later | snapshot copied onto the trip at dispatch, so it stays true | foreign key to the current driver row; a true history needs extra snapshot columns |
| Recording proof of delivery | one `$push` onto the trip (plus the shipment status) | a row per shipment in `pod_events`, then a count of remaining drop-offs to decide whether the trip is done |
| Reset with 1M records loaded | drop the collections (instant) and recreate search indexes | `TRUNCATE ... CASCADE` (instant) |

## Search features: dispatcher search and similar incidents

Built on both, with the same UI. Measured here: **the code is not smaller on MongoDB for these features** (264 lines vs 173). MongoDB's index definitions are written out in full JSON, and there's a fallback for servers without `$rankFusion`. Don't use line count for search. The differences are in what each version does:

| | MongoDB (Atlas Search + Vector Search) | PostgreSQL (full-text + pg_trgm + pgvector) |
| --- | --- | --- |
| Typos | fuzzy matching on every searched field (`insulen` finds insulin) | trigram similarity on the customer-name columns only; `insulen` finds nothing |
| Synonyms | stored in a collection, applied by the index, in both languages | a table the app reads to rewrite every query by hand (managed Postgres doesn't allow custom dictionary files) |
| Arabic | `lucene.arabic` analyzer | `arabic` text search config. **Comparable.** |
| Search as you type | `autocomplete` index type, with typo tolerance | prefix matching (`:*`), no typo tolerance |
| Facet counts | returned by the same `$search` stage | a separate `GROUP BY` per facet over the matched rows |
| Relevance ranking | BM25 (Lucene) | `ts_rank`, which doesn't weigh rare words like BM25 does |
| Vector search | `$vectorSearch` with filters | `<=>` with an HNSW index. **Comparable.** |
| Hybrid search | one `$rankFusion` stage | hand-written reciprocal rank fusion in SQL (two CTEs and a `UNION`) |
| Keeping indexes in sync | automatic | automatic (generated columns). **Comparable.** |
| Scaling search | search runs in its own process (`mongot`); on Atlas it can run on dedicated search nodes, away from operational load | search queries compete with transactions on the same server |

**The honest summary for search:** pgvector and Postgres's Arabic full-text search are solid, and an expert will say so. MongoDB's advantage is one search engine built for the job (typo tolerance everywhere, synonyms, autocomplete, facets, BM25 ranking, hybrid search in one stage) and the option to scale it separately. Postgres gets most of the way there with more moving parts, and the gaps (typos outside names, synonym handling in app code, ranking quality) show up quickly in a live demo.

## Where Postgres did well (say this out loud: it builds credibility)

- PostGIS is the richer geo engine. KNN ordering (`<->`) and `ST_DWithin` were easy and fast.
- `NOTIFY` is transactional: notifications only go out on commit, as with change streams.
- Foreign keys and `CHECK` constraints enforce integrity in the database. In MongoDB you'd use schema validation for the equivalent.
- The suggestions table shows that Postgres teams reach for JSONB as soon as the data is nested and read whole. That's the document model, inside a relational database.

## The honest summary

Postgres can do everything this demo needs. The difference is how much has to be built around it: a schema of 6 tables, a mapping layer, GeoJSON conversion on every read and write, triggers for live updates, and a cleanup job. In MongoDB the data is stored in the shape the routing engine, API and map already use, and live updates, expiry and geo come built in.
