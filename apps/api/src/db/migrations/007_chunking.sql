-- Text chunks for retrieval (milestone: extraction and chunking). Additive only; migrations 001-006 are untouched.
-- chunks.embedding already exists in 001 and allows NULL, so chunks can be stored before they are embedded.

ALTER TABLE document_versions
  -- Set in the same transaction that stores the chunks: extraction finished and every chunk row exists.
  ADD COLUMN chunks_complete_at     timestamptz,
  -- Set only once every chunk of this version has a valid embedding (zero-chunk versions need no embedding).
  ADD COLUMN embeddings_complete_at timestamptz,
  -- Number of chunks stored; 0 means the document has no readable text.
  ADD COLUMN chunk_count            int;

ALTER TABLE document_versions
  ADD CONSTRAINT embeddings_need_chunks CHECK (embeddings_complete_at IS NULL OR chunks_complete_at IS NOT NULL),
  ADD CONSTRAINT chunk_count_matches_marker CHECK ((chunks_complete_at IS NULL) = (chunk_count IS NULL));

ALTER TABLE chunks ADD COLUMN chunk_index int;
CREATE UNIQUE INDEX chunks_version_index_uniq ON chunks(version_id, chunk_index);
