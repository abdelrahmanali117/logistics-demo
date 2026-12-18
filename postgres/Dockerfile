# PostgreSQL 17 + PostGIS + pgvector (pg_trgm is built in).
# Built on the official postgres image so it runs natively on Apple Silicon (arm64) and Intel (amd64);
# the postgis/postgis image is amd64-only. Packages come from the PostgreSQL project's apt repository,
# which the official image already has configured. All of these extensions are available on
# Azure Database for PostgreSQL.
FROM postgres:17
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      postgresql-17-postgis-3 \
      postgresql-17-postgis-3-scripts \
      postgresql-17-pgvector \
 && rm -rf /var/lib/apt/lists/*
