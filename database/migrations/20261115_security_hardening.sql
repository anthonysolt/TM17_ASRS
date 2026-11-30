-- Security hardening for production (AWS) deployment.
-- Runs in one transaction: if any step fails, none of them is applied and
-- the migration stays pending.
BEGIN;

-- 1. Self-registered "public" accounts may only take surveys. They previously
--    had reporting.view, which exposed every report and survey response.
DELETE FROM role_permission
WHERE user_type_id IN (SELECT user_type_id FROM user_type WHERE type = 'public')
  AND permission_id IN (SELECT permission_id FROM permission WHERE key = 'reporting.view');

-- 2. Request rate limits shared by every app server (fixed windows).
--    bucket_key is "<limit name>:<sha256 hex>"; window_start holds an
--    ISO-8601 UTC timestamp, like the other *_at columns.
CREATE TABLE IF NOT EXISTS rate_limit (
  bucket_key TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_window_start ON rate_limit(window_start);

-- 3. The profile picture column used to be added by the app at request time
--    (ALTER TABLE on every profile request). It now belongs to the schema.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS profile_picture TEXT;

-- 4. Verification tokens are stored as 'sha256:' || SHA-256 hex digest, like
--    session tokens are stored hashed. Hash the pending raw tokens so links
--    already emailed keep working. Values that already carry the prefix are
--    left alone, so running this step again (or after the new app version
--    has stored hashes) never hashes a token twice.
UPDATE "user"
SET verification_token = 'sha256:' || encode(sha256(convert_to(verification_token, 'UTF8')), 'hex')
WHERE verification_token IS NOT NULL
  AND verification_token NOT LIKE 'sha256:%';

COMMIT;
