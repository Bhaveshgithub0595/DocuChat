-- Google Sign-In was removed. Return users to password-only accounts.
-- Refuses to run if any account has no password (it would become unusable); nothing is deleted.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE password_hash IS NULL) THEN
    RAISE EXCEPTION 'Cannot remove Google sign-in: some users have no password';
  END IF;
END $$;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_has_login_method;
ALTER TABLE users DROP COLUMN IF EXISTS google_id;
ALTER TABLE users ALTER COLUMN password_hash SET NOT NULL;
