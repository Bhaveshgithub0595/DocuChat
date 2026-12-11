-- Lets us revoke every existing session of a user when their sign-in methods change.
ALTER TABLE users ADD COLUMN token_version integer NOT NULL DEFAULT 0;
