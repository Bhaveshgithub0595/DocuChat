-- Embedding progress for the background worker (additive only: 001-009 are untouched).
-- A large document is embedded in several Gemini requests. Each finished request is saved here so that a rate limit,
-- a crash or a lease timeout never makes the worker pay for the same chunks again. Rows are NOT searchable (retrieval only
-- reads `chunks` of active, completed versions) and are deleted when the version is activated, fails, or is removed.

CREATE TABLE embedding_stage (
  version_id     uuid        NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  user_id        uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chunk_index    int         NOT NULL,
  -- SHA-256 (hex) of the exact text sent to the embedding model, so a vector is reused only for identical input.
  content_sha256 text        NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  model          text        NOT NULL,
  dimensions     int         NOT NULL,
  embedding      vector(1536) NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version_id, chunk_index),
  CONSTRAINT embedding_stage_dimensions CHECK (dimensions = vector_dims(embedding))
);

CREATE INDEX embedding_stage_user_idx ON embedding_stage(user_id);
