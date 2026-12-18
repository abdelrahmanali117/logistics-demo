#!/usr/bin/env bash
# One-off repair for a local MongoDB that never becomes primary after its container was recreated
# ("No primary exists currently" in `docker compose logs mongo`, "not primary" in the app log).
# The replica set config still names the old container hostname; this points it at the fixed
# hostname "mongodb" set in docker-compose.yml. Data is kept.
set -euo pipefail
cd "$(dirname "$0")/.."

docker compose up -d --no-deps mongo
echo "Waiting for mongod to answer…"
for i in $(seq 1 30); do
  docker compose exec -T mongo mongosh --quiet --eval 'db.adminCommand("ping").ok' >/dev/null 2>&1 && break
  sleep 2
done

docker compose exec -T mongo mongosh --quiet --eval '
  const want = "mongodb:27017";
  const cfg = rs.conf();
  if (cfg.members[0].host === want) {
    print("Replica set already uses " + want);
  } else {
    print("Replica set host was " + cfg.members[0].host + ", changing it to " + want);
    cfg.members[0].host = want;
    rs.reconfig(cfg, { force: true });
  }
  for (let i = 0; i < 30 && !db.hello().isWritablePrimary; i++) sleep(1000);
  print(db.hello().isWritablePrimary ? "MongoDB is primary again." : "Still not primary: send `docker compose logs --tail 60 mongo`.");
'
echo "Now start everything: docker compose up -d   (add -f docker-compose.yml -f docker-compose.bench.yml for the benchmark limits)"
