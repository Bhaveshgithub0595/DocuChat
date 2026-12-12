-- Uploaded file bytes live in Postgres so every API/worker sharing this database can read them.
-- The local uploads folder is only a cache of these rows.
CREATE TABLE file_blobs (
  storage_key text PRIMARY KEY,
  data        bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
