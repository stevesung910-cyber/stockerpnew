#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(pwd)
pgbin=$(pg_config --bindir)
port=${STOCKERP_REHEARSAL_PORT:-55462}
if [[ ! $port =~ ^[1-9][0-9]{3,4}$ ]] || (( port < 1024 || port > 65535 )); then
  printf 'Set STOCKERP_REHEARSAL_PORT to a port from 1024 through 65535.\n' >&2
  exit 1
fi
work=$(mktemp -d /tmp/stockerp-phase2-pg.XXXXXXXX)
printf 'Rehearsal evidence and retained cluster: %s\n' "$work"
unset PGHOSTADDR PGDATABASE PGSERVICE PGSERVICEFILE PGOPTIONS
as_pg=()
if [[ $(id -u) == 0 ]]; then
  chown postgres "$work"
  as_pg=(runuser -u postgres --)
fi
"${as_pg[@]}" "$pgbin/initdb" -D "$work/data" -U phase2_owner --auth=trust --no-locale >/dev/null
"${as_pg[@]}" "$pgbin/pg_ctl" -D "$work/data" -l "$work/server.log" -o "-h 127.0.0.1 -p $port -k $work" -w start
trap '"${as_pg[@]}" "$pgbin/pg_ctl" -D "$work/data" -m fast -w stop' EXIT
export PGHOST=127.0.0.1 PGPORT=$port PGUSER=phase2_owner
base=postgresql://phase2_owner@127.0.0.1:$port
mkdir -p "$work/baseline/prisma"
cp "$root/database/prisma/schema.prisma" "$work/baseline/prisma/"
mkdir "$work/baseline/prisma/migrations"
cp -R "$root/database/prisma/migrations/migration_lock.toml" "$root"/database/prisma/migrations/2026112[45]* "$work/baseline/prisma/migrations/"
createdb phase2_seed_test
createdb phase2_upgrade_test
createdb phase2_shadow_test
createdb phase2_fresh_test
export SHADOW_DATABASE_URL="$base/phase2_shadow_test" DATABASE_URL="$base/phase2_seed_test"
node node_modules/prisma/build/index.js migrate deploy --schema "$work/baseline/prisma/schema.prisma"
psql -X -d phase2_seed_test -f database/prisma/tests/phase2_upgrade_fixture.sql
pg_dump -Fc -f "$work/seed.dump" phase2_seed_test
pg_restore --list "$work/seed.dump" >/dev/null
pg_restore --exit-on-error --single-transaction -d phase2_upgrade_test "$work/seed.dump"
verification=database/prisma/verification
psql -X -d phase2_seed_test -At -f "$verification/phase2_legacy.sql" > "$work/source-counts"
psql -X -d phase2_upgrade_test -At -f "$verification/phase2_legacy.sql" > "$work/restore-counts"
diff -u "$work/source-counts" "$work/restore-counts"
cat "$work/restore-counts"
export DATABASE_URL="$base/phase2_fresh_test"
node node_modules/prisma/build/index.js migrate deploy --schema database/prisma/schema.prisma
psql -X -d phase2_fresh_test -f database/prisma/tests/phase2_catalog.sql
export DATABASE_URL="$base/phase2_upgrade_test"
node node_modules/prisma/build/index.js migrate deploy --schema database/prisma/schema.prisma
node node_modules/prisma/build/index.js migrate status --schema database/prisma/schema.prisma
psql -X -d phase2_upgrade_test -f database/prisma/tests/phase2_catalog.sql
psql -X -d phase2_upgrade_test -At -f "$verification/phase2_legacy.sql" > "$work/upgraded-counts"
diff -u "$work/restore-counts" "$work/upgraded-counts"
export APP_ENV=development NODE_ENV=development EMAIL_DELIVERY_PROVIDER=http
node --import tsx --test backend/src/modules/inventory/inventory.integration.test.ts
psql -X -d phase2_upgrade_test -f database/prisma/tests/phase2_runtime_role.sql
psql -X -U stockerp_phase2_test_runtime -d phase2_upgrade_test -v migration_role=phase2_owner -f "$verification/phase2_permissions.sql"
export DATABASE_URL="postgresql://stockerp_phase2_test_runtime@127.0.0.1:$port/phase2_upgrade_test"
STOCKERP_VERIFY_UPGRADE=1 node --import tsx --test backend/src/modules/inventory/posting.integration.test.ts
