-- Gives the application's database role data access only (no schema changes).
-- Run as the role that owns the schema (the migration role), e.g.:
--   psql "$DATABASE_URL" -v app_role=asrs_app -f database/grant-app-role.sql
-- ALTER DEFAULT PRIVILEGES makes tables and sequences created by later
-- migrations (run by this same role) available to the app role as well.
\set ON_ERROR_STOP on

GRANT USAGE ON SCHEMA public TO :"app_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_role";

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";
