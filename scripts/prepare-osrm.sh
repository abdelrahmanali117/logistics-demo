#!/usr/bin/env bash
# Downloads the GCC States OpenStreetMap extract (UAE, KSA, Oman, Qatar, Bahrain, Kuwait)
# and preprocesses it for OSRM with the car profile (MLD algorithm).
# Free-flow road speeds only — no live traffic, which is what the demo wants.
# Needs ~6–8 GB RAM for Docker and takes roughly 10–25 minutes the first time.
# Optional: `docker compose up` now does the same thing automatically on first start
# (services osrm-download and osrm-prepare). Use this script to prepare the map ahead of time.
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p data/osrm
cd data/osrm

PBF=gcc-states-latest.osm.pbf
IMG=ghcr.io/project-osrm/osrm-backend:latest

if [ ! -s "$PBF" ]; then
  echo "Downloading $PBF from Geofabrik…"
  curl -L -o "$PBF" "https://download.geofabrik.de/asia/$PBF"
fi

echo "osrm-extract…"
docker run --rm -t -v "${PWD}:/data" "$IMG" osrm-extract -p /opt/car.lua "/data/$PBF"
echo "osrm-partition…"
docker run --rm -t -v "${PWD}:/data" "$IMG" osrm-partition /data/gcc-states-latest.osrm
echo "osrm-customize…"
docker run --rm -t -v "${PWD}:/data" "$IMG" osrm-customize /data/gcc-states-latest.osrm

echo "Done. Now run: docker compose up -d"
