-- Google Sign-In: Google users have no password, and may have a display name.
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE users ADD COLUMN full_name text;
ALTER TABLE users ADD COLUMN google_id text UNIQUE;
ALTER TABLE users ADD CONSTRAINT users_has_login_method CHECK (password_hash IS NOT NULL OR google_id IS NOT NULL);
