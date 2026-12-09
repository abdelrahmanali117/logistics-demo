# Fleet planner: a logistics demo on MongoDB

Select shipments, and the app suggests the vehicle that fits best and gives it an optimised route on real roads. Data lives in MongoDB Atlas; maps and routing are open source (OpenStreetMap, OSRM, VROOM, MapLibre).

```
Browser (MapLibre + OpenFreeMap tiles)
   │
Node API  ──►  MongoDB Atlas (data, geo queries, transactions, change streams)
   │
   └──────►  VROOM (vehicle routing optimiser)  ──►  OSRM (road network, UAE/GCC OpenStreetMap)
```

Road speeds are free-flow: no traffic or congestion, by design.

## Run it

Needs an Atlas cluster (the free M0 tier is enough) and Docker with about 8 GB of RAM.

1. **Atlas:** create a cluster, add a database user, and under *Network Access* allow your IP (or `0.0.0.0/0` for a throwaway demo cluster). Copy the connection string from *Connect > Drivers*.
2. **Configure:** `cp .env.example .env` and paste the connection string into `MONGODB_URI`.
3. **Start:**

```bash
./scripts/prepare-osrm.sh   # once: downloads the GCC map and builds the routing graph (10 to 25 min)
docker compose up -d --build
open http://localhost:8080
```

The app seeds itself on first start: 8 vehicles, 6 Dubai collection points and 30 shipments. **Reset demo data** in the top bar puts everything back.

Collections and indexes (including the `2dsphere` and TTL indexes) are created on startup, so they're visible in the Atlas Data Explorer straight away.

**Running the app without Docker:** `npm install`, then `npm start` (it reads `.env`), with VROOM on port 3000.

**If VROOM isn't running**, the app keeps working with a straight-line estimate and labels it in the UI (`ROUTING_MODE=auto`). Set `ROUTING_MODE=vroom` to make it fail instead.

## Demo script (about 5 minutes)

1. **Pick a few shipments** from one collection point (use the *From* filter or click a hub square on the map). The selection bar totals weight and volume.
2. **Suggest vehicle.** The route sheet shows the recommended vehicle, its trip cost, load use, and the numbered stops on the map. Switch between the other vehicles that fit to compare costs.
3. Open **MongoDB queries behind this suggestion**. It shows the aggregation that totals the load and the `$geoNear` that finds vehicles that fit, nearest first, in a single query.
4. **Confirm and dispatch.** One multi-document ACID transaction marks the vehicle busy, assigns the shipments and stores the route. Open a second browser tab first: it updates on its own through change streams.
5. **Cold chain:** select a shipment tagged *Cold chain* (from RAK). Only the reefer qualifies (`features: {$all: ["refrigerated"]}`), so the flexible schema does the filtering.
6. **Split load:** tick the header checkbox to select everything. No single truck fits, so VROOM splits the load across the fleet (routes A, B, C and so on) and reports anything that fits nowhere.
7. **Routes tab, then Find routes near a point:** click anywhere on the map. `$geoNear` on the stored route LineStrings returns every active route within 2 km.
8. **Mark delivered:** the vehicle becomes available again at its last drop, so the next suggestion starts from there.

## How the suggestion works

1. An aggregation totals the selected shipments' weight and volume, collects their required equipment, and takes the centroid of their pickup points.
2. A `$geoNear` on `vehicles` keeps only available vehicles with enough weight capacity, volume capacity and equipment, sorted by distance to the pickups (top 4).
3. For each candidate, VROOM solves a pickup-and-delivery problem: every pickup comes before its drop, and capacity is checked on both weight and volume at every stop. The route starts at the vehicle's position and ends at the last drop.
4. Candidates are ranked by trip cost (route km times the vehicle's cost per km). The empty run to the first pickup is included, so a big truck far away loses to a nearby van.
5. If no single vehicle fits, VROOM gets the whole available fleet and splits the load.

## Data model

| Collection | Holds | Indexes |
| --- | --- | --- |
| `vehicles` | capacity `{weightKg, volumeM3}`, `costPerKm`, `features[]`, `status`, GeoJSON `location` | `2dsphere` on location, compound on status and capacity |
| `collectionPoints` | hubs with GeoJSON `location` | `2dsphere` |
| `shipments` | weight, volume, `requires[]`, embedded `pickup` and `destination` (extended reference), `status` | `2dsphere` on pickup and destination, status |
| `routePlans` | vehicle snapshot, ordered `stops[]`, road `geometry` as a LineString, km, minutes, cost, utilisation | `2dsphere` on geometry, status |
| `suggestions` | short-lived planner output, confirmed by id | TTL, expires after 15 minutes |

## Files

- `src/server.js`: API routes, MongoDB queries, transactions, change stream to Server-Sent Events
- `src/planner.js`: candidate ranking and route assembly
- `src/routing.js`: VROOM client, polyline decoding, straight-line fallback
- `src/seedData.js`: Dubai demo data (fictional customers)
- `public/`: the UI (`app.js`, `app.css`, design tokens in `tokens.css`)
- `test/`: `npm test` runs the planner and routing tests

Map data © OpenStreetMap contributors. Tiles from OpenFreeMap.
