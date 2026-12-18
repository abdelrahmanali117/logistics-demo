-- Fleet planner on PostgreSQL + PostGIS
-- Same domain as the MongoDB version, modelled the way a Postgres team typically would:
-- normalised tables, PostGIS geography columns, triggers + LISTEN/NOTIFY for live updates.

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pg_trgm;   -- typo-tolerant matching
CREATE EXTENSION IF NOT EXISTS vector;    -- pgvector, for incident similarity

CREATE TABLE IF NOT EXISTS collection_points (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code      text UNIQUE NOT NULL,
  name      text NOT NULL,
  area      text NOT NULL,
  location  geography(Point, 4326) NOT NULL
);

CREATE TABLE IF NOT EXISTS vehicles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plate        text UNIQUE NOT NULL,
  name         text NOT NULL,
  type         text NOT NULL,
  weight_kg    numeric NOT NULL,
  volume_m3    numeric NOT NULL,
  cost_per_km  numeric NOT NULL,
  features     text[] NOT NULL DEFAULT '{}',
  status       text NOT NULL CHECK (status IN ('available', 'on_route', 'maintenance')),
  location     geography(Point, 4326) NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS route_plans (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id       uuid NOT NULL REFERENCES vehicles(id),
  status           text NOT NULL CHECK (status IN ('active', 'completed')),
  engine           text NOT NULL,
  geometry         geography(LineString, 4326) NOT NULL,
  distance_km      numeric NOT NULL,
  duration_min     integer NOT NULL,
  deadhead_km      numeric NOT NULL,
  cost_aed         numeric NOT NULL,
  load_weight_kg   numeric NOT NULL,
  load_volume_m3   numeric NOT NULL,
  util_weight_pct  integer NOT NULL,
  util_volume_pct  integer NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);

CREATE TABLE IF NOT EXISTS route_stops (
  plan_id        uuid NOT NULL REFERENCES route_plans(id) ON DELETE CASCADE,
  seq            integer NOT NULL,
  type           text NOT NULL CHECK (type IN ('start', 'pickup', 'drop')),
  name           text NOT NULL,
  location       geography(Point, 4326) NOT NULL,
  arrival_min    integer NOT NULL,
  cumulative_km  numeric NOT NULL,
  PRIMARY KEY (plan_id, seq)
);

CREATE TABLE IF NOT EXISTS shipments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref              text UNIQUE NOT NULL,
  consignee        text NOT NULL,
  weight_kg        numeric NOT NULL,
  volume_m3        numeric NOT NULL,
  requires         text[] NOT NULL DEFAULT '{}',
  pickup_point_id  uuid NOT NULL REFERENCES collection_points(id),
  dest_name        text NOT NULL,
  dest_location    geography(Point, 4326) NOT NULL,
  status           text NOT NULL CHECK (status IN ('pending', 'assigned', 'delivered')),
  plan_id          uuid REFERENCES route_plans(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  assigned_at      timestamptz,
  delivered_at     timestamptz
);

-- ---------- Feature 1: shipment search ----------
-- English and Arabic need separate text-search columns (one language config each),
-- trigram indexes for typos, and a synonyms table the app expands queries with
-- (managed Postgres doesn't let you upload a synonym dictionary file).
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS consignee_ar text;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS dest_name_ar text;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS search_en tsvector GENERATED ALWAYS AS
  (to_tsvector('english', ref || ' ' || consignee || ' ' || coalesce(description, '') || ' ' || dest_name)) STORED;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS search_ar tsvector GENERATED ALWAYS AS
  (to_tsvector('arabic', coalesce(consignee_ar, '') || ' ' || coalesce(dest_name_ar, ''))) STORED;

CREATE TABLE IF NOT EXISTS search_synonyms (
  set_id  integer NOT NULL,
  term    text NOT NULL,
  PRIMARY KEY (set_id, term)
);

-- ---------- Feature 2: incident history ----------
CREATE TABLE IF NOT EXISTS incidents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  note          text NOT NULL,
  category      text NOT NULL,
  variant       text,
  resolution    text,
  hub           text NOT NULL,
  plate         text,
  shipment_ref  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  embedding     vector(384) NOT NULL,
  note_tsv      tsvector GENERATED ALWAYS AS
    (to_tsvector('english', note || ' ' || coalesce(plate, '') || ' ' || coalesce(shipment_ref, '')) || to_tsvector('arabic', note)) STORED
);

-- Which shipments are handled at each stop (many-to-many)
CREATE TABLE IF NOT EXISTS route_stop_shipments (
  plan_id      uuid NOT NULL,
  seq          integer NOT NULL,
  shipment_id  uuid NOT NULL REFERENCES shipments(id),
  PRIMARY KEY (plan_id, seq, shipment_id),
  FOREIGN KEY (plan_id, seq) REFERENCES route_stops(plan_id, seq) ON DELETE CASCADE
);

-- Planner output is a nested tree that is only read back whole, so it goes in JSONB
CREATE TABLE IF NOT EXISTS suggestions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payload     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------- Feature 3: drivers and proof of delivery ----------
-- A driver holds several licence classes and certificates that each expire, works one shift
-- a day, and is linked to the trips they drive. Proof of delivery is one row per shipment.
CREATE TABLE IF NOT EXISTS drivers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id      text UNIQUE NOT NULL,
  name             text NOT NULL,
  name_ar          text,
  phone            text NOT NULL,
  languages        text[] NOT NULL DEFAULT '{}',
  licence_number   text NOT NULL,
  licence_classes  text[] NOT NULL,
  licence_expires  date NOT NULL,
  base_point_id    uuid NOT NULL REFERENCES collection_points(id),
  status           text NOT NULL CHECK (status IN ('available', 'on_trip', 'off_duty')),
  current_plan_id  uuid
);

CREATE TABLE IF NOT EXISTS driver_certifications (
  driver_id   uuid NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  type        text NOT NULL,
  expires_on  date NOT NULL,
  PRIMARY KEY (driver_id, type)
);

CREATE TABLE IF NOT EXISTS driver_shifts (
  driver_id     uuid NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  shift_date    date NOT NULL,
  minutes_left  integer NOT NULL,
  PRIMARY KEY (driver_id, shift_date)
);

ALTER TABLE route_plans ADD COLUMN IF NOT EXISTS driver_id uuid REFERENCES drivers(id);

CREATE TABLE IF NOT EXISTS pod_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id      uuid NOT NULL REFERENCES route_plans(id) ON DELETE CASCADE,
  seq          integer NOT NULL,
  shipment_id  uuid NOT NULL REFERENCES shipments(id),
  status       text NOT NULL CHECK (status IN ('delivered', 'failed')),
  received_by  text,
  note         text,
  at           timestamptz NOT NULL DEFAULT now(),
  location     geography(Point, 4326),
  UNIQUE (plan_id, shipment_id)
);

-- Records that the 1M-record benchmark data finished loading
CREATE TABLE IF NOT EXISTS bench_meta (
  key       text PRIMARY KEY,
  complete  boolean NOT NULL,
  at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS drivers_status_idx      ON drivers (status);
CREATE INDEX IF NOT EXISTS plans_driver_idx        ON route_plans (driver_id, status);
CREATE INDEX IF NOT EXISTS pod_events_plan_idx     ON pod_events (plan_id, seq);

CREATE INDEX IF NOT EXISTS vehicles_location_gix   ON vehicles USING gist (location);
CREATE INDEX IF NOT EXISTS vehicles_fit_idx        ON vehicles (status, weight_kg, volume_m3);
CREATE INDEX IF NOT EXISTS cp_location_gix         ON collection_points USING gist (location);
CREATE INDEX IF NOT EXISTS shipments_status_idx    ON shipments (status, created_at DESC);
CREATE INDEX IF NOT EXISTS shipments_status_ref_idx ON shipments (status, ref); -- dispatch screen order
CREATE INDEX IF NOT EXISTS shipments_dest_gix      ON shipments USING gist (dest_location);
CREATE INDEX IF NOT EXISTS shipments_plan_idx      ON shipments (plan_id);
CREATE INDEX IF NOT EXISTS plans_geometry_gix      ON route_plans USING gist (geometry);
CREATE INDEX IF NOT EXISTS plans_status_idx        ON route_plans (status, created_at DESC);
CREATE INDEX IF NOT EXISTS suggestions_created_idx ON suggestions (created_at);
CREATE INDEX IF NOT EXISTS shipments_search_en_gin  ON shipments USING gin (search_en);
CREATE INDEX IF NOT EXISTS shipments_search_ar_gin  ON shipments USING gin (search_ar);
CREATE INDEX IF NOT EXISTS shipments_consignee_trgm ON shipments USING gin (consignee gin_trgm_ops);
CREATE INDEX IF NOT EXISTS shipments_consignee_ar_trgm ON shipments USING gin (consignee_ar gin_trgm_ops);
CREATE INDEX IF NOT EXISTS incidents_embedding_hnsw ON incidents USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS incidents_tsv_gin        ON incidents USING gin (note_tsv);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS variant text;
CREATE INDEX IF NOT EXISTS incidents_hub_idx        ON incidents (hub, created_at DESC);

-- Live updates: every change fires NOTIFY on commit.
-- Payload is limited to ~8 KB and is lost if no listener is connected at that moment.
CREATE OR REPLACE FUNCTION notify_fleet_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('fleet_changes', json_build_object('table', TG_TABLE_NAME, 'op', TG_OP)::text);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS shipments_notify ON shipments;
CREATE TRIGGER shipments_notify AFTER INSERT OR UPDATE OR DELETE ON shipments
  FOR EACH STATEMENT EXECUTE FUNCTION notify_fleet_change();
DROP TRIGGER IF EXISTS vehicles_notify ON vehicles;
CREATE TRIGGER vehicles_notify AFTER INSERT OR UPDATE OR DELETE ON vehicles
  FOR EACH STATEMENT EXECUTE FUNCTION notify_fleet_change();
DROP TRIGGER IF EXISTS drivers_notify ON drivers;
CREATE TRIGGER drivers_notify AFTER INSERT OR UPDATE OR DELETE ON drivers
  FOR EACH STATEMENT EXECUTE FUNCTION notify_fleet_change();
DROP TRIGGER IF EXISTS route_plans_notify ON route_plans;
CREATE TRIGGER route_plans_notify AFTER INSERT OR UPDATE OR DELETE ON route_plans
  FOR EACH STATEMENT EXECUTE FUNCTION notify_fleet_change();

-- Vector search effort: MongoDB's $vectorSearch uses numCandidates 150 in this demo, so pgvector
-- searches the same number of HNSW candidates (default is 40, which is faster but less accurate).
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET hnsw.ef_search = 150', current_database());
EXCEPTION WHEN others THEN
  RAISE NOTICE 'could not set hnsw.ef_search: %', SQLERRM;
END $$;
