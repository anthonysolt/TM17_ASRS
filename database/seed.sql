-- Development seed: the reference data plus a test admin account with a
-- published password. NEVER run this against a production database; use
-- database/seed-reference.sql there.
\ir seed-reference.sql

BEGIN;

-- Password: temporary1!
-- This is an application-compatible scrypt hash; plaintext is never stored.
INSERT INTO "user" (first_name, last_name, email, password, user_type_id, verified)
SELECT 'System', 'Administrator', 'admin@test.com',
  'scrypt$16384$8$1$49e6b5a71bc065905e3ebf3f829dc791$4ebf5ef23171ec6811e8b4340ce391d0ef6b05b3c8846b48e970da78103462779748dcb6f03c4f7469daacac919b0326507951877892ecc15bcea94df5f3391d',
  user_type_id, 1
FROM user_type
WHERE type = 'admin'
ON CONFLICT (email) DO UPDATE
SET password = EXCLUDED.password,
    user_type_id = EXCLUDED.user_type_id,
    verified = 1,
    verification_token = NULL,
    token_expires_at = NULL;

COMMIT;
