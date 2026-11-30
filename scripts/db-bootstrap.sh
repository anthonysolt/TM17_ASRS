#!/usr/bin/env bash
# First-time setup of an EMPTY database (e.g. a new RDS instance):
#   1. creates the tables (database/schema.sql)
#   2. loads reference data: initiatives, roles, permissions
#      (database/seed-reference.sql; no user accounts)
#   3. records/applies migrations (scripts/db-migrate.sh)
#   4. if APP_DB_ROLE is set, grants that role data-only access
#      (database/grant-app-role.sql)
#
# Usage (DATABASE_URL must connect as the schema-owning migration role):
#   DATABASE_URL=postgres://asrs_migrator:...@host:5432/asrs APP_DB_ROLE=asrs_app scripts/db-bootstrap.sh
#
# Refuses to run when the database already has the application's tables.
# Never loads database/seed.sql, which creates a test admin with a known password.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set (use the migration role's connection string)." >&2
  exit 1
fi

PSQL_BIN="$(which -a psql 2>/dev/null | grep -v '/node_modules/' | head -n 1 || true)"
if [ -z "$PSQL_BIN" ]; then
  echo "psql was not found. Install the PostgreSQL client tools." >&2
  exit 1
fi

psql_run() {
  PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning" "$PSQL_BIN" "$DATABASE_URL" -v ON_ERROR_STOP=1 -q "$@"
}

existing="$("$PSQL_BIN" "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAX -c "SELECT to_regclass('public.\"user\"') IS NOT NULL")"
if [ "$existing" = "t" ]; then
  echo "This database already has the application's tables; nothing was changed." >&2
  echo "For an existing database, run scripts/db-migrate.sh instead." >&2
  exit 1
fi

echo "1/4 Creating tables (database/schema.sql)"
psql_run -f "$ROOT_DIR/database/schema.sql"

echo "2/4 Loading reference data (database/seed-reference.sql)"
psql_run -f "$ROOT_DIR/database/seed-reference.sql"

echo "3/4 Migrations (scripts/db-migrate.sh)"
bash "$ROOT_DIR/scripts/db-migrate.sh"

if [ -n "${APP_DB_ROLE:-}" ]; then
  echo "4/4 Granting data access to role ${APP_DB_ROLE} (database/grant-app-role.sql)"
  psql_run -v app_role="$APP_DB_ROLE" -f "$ROOT_DIR/database/grant-app-role.sql"
else
  echo "4/4 Skipped: set APP_DB_ROLE to grant the application role access."
fi

cat <<'NEXT'

Database ready. Next:
  - Start the app and sign up with the first administrator's email address.
  - Promote that account (as the migration role):
      UPDATE "user" SET user_type_id = (SELECT user_type_id FROM user_type WHERE type = 'admin')
      WHERE email = 'you@example.org';
NEXT
