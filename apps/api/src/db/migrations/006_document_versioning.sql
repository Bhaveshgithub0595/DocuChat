-- Document versioning. Additive only: earlier migrations and existing rows are untouched.
-- (document_id, n) uniqueness, one_active_version and active_must_be_ready already exist (001, 005).

ALTER TABLE document_versions
  -- Set once the physical file is confirmed gone. NULL means a file may still be on disk (this is what quota counts).
  ADD COLUMN file_deleted_at     timestamptz,
  -- Retired by the retention rule: hidden from every query until cleanup removes the file and the row.
  ADD COLUMN pruned_at           timestamptz,
  -- Version-level cleanup state, mirroring documents (see 005).
  ADD COLUMN cleanup_attempts    int         NOT NULL DEFAULT 0,
  ADD COLUMN next_cleanup_at     timestamptz,
  ADD COLUMN cleanup_locked_until timestamptz,
  ADD COLUMN cleanup_error       text;

-- Only one version per document may be waiting for or undergoing processing.
CREATE UNIQUE INDEX document_versions_one_inflight ON document_versions(document_id)
  WHERE status IN ('uploaded', 'processing');

CREATE INDEX document_versions_history_idx ON document_versions(document_id, n DESC) WHERE pruned_at IS NULL;
CREATE INDEX document_versions_cleanup_idx ON document_versions(next_cleanup_at) WHERE next_cleanup_at IS NOT NULL;

-- Lets version-level removals be traced, and recorded idempotently, in the append-only audit table.
ALTER TABLE deletion_audit ADD COLUMN version_id uuid;
CREATE INDEX deletion_audit_version_idx ON deletion_audit(version_id) WHERE version_id IS NOT NULL;
