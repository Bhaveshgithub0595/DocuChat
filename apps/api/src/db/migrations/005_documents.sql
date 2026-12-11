-- Document upload and management. Adds columns/tables only; earlier migrations and existing data are untouched.
-- The document tables are empty when this is first applied. This guard makes it fail loudly (and roll back)
-- if that ever stops being true, because the new NOT NULL columns have no sensible default for old rows.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM document_versions) OR EXISTS (SELECT 1 FROM deletion_audit) THEN
    RAISE EXCEPTION '005_documents expects empty document_versions and deletion_audit tables';
  END IF;
END $$;

ALTER TABLE document_versions
  ADD COLUMN original_name   text        NOT NULL,
  ADD COLUMN file_type       text        NOT NULL CHECK (file_type IN ('pdf','docx','txt')),
  ADD COLUMN size_bytes      bigint      NOT NULL CHECK (size_bytes > 0),
  ADD COLUMN sha256          text        NOT NULL,
  ADD COLUMN warning         text,
  ADD COLUMN attempts        int         NOT NULL DEFAULT 0,
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN locked_until    timestamptz,
  -- Changes every time a worker claims the job; only the holder of the current token may finish it.
  ADD COLUMN lease_token     uuid,
  ADD COLUMN started_at      timestamptz,
  ADD COLUMN finished_at     timestamptz,
  ADD CONSTRAINT active_must_be_ready CHECK (NOT is_active OR status = 'ready');

CREATE UNIQUE INDEX document_versions_storage_key_uq ON document_versions(storage_key);
CREATE INDEX document_versions_user_idx  ON document_versions(user_id);
CREATE INDEX document_versions_queue_idx ON document_versions(next_attempt_at) WHERE status = 'uploaded';
CREATE INDEX document_versions_lease_idx ON document_versions(locked_until)    WHERE status = 'processing';

ALTER TABLE documents
  ADD COLUMN cleanup_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN next_cleanup_at  timestamptz,
  ADD COLUMN locked_until     timestamptz,
  ADD COLUMN last_error       text,
  ADD CONSTRAINT deleting_has_deleted_at CHECK (status <> 'deleting' OR deleted_at IS NOT NULL);
CREATE INDEX documents_cleanup_idx   ON documents(next_cleanup_at)          WHERE status = 'deleting';
CREATE INDEX documents_user_list_idx ON documents(user_id, created_at DESC) WHERE status = 'active';

-- Ledger of files that were (or are about to be) written but are not yet owned by a version row.
-- No foreign keys on purpose, so nothing can cascade it away while the file is still on disk.
CREATE TABLE storage_pending (
  storage_key text PRIMARY KEY,
  user_id     uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX storage_pending_created_idx ON storage_pending(created_at);

-- deletion_audit has no foreign keys (see 001), so its rows survive document and user deletion.
-- Make it append-only so the history can't be edited or removed by the application.
ALTER TABLE deletion_audit
  ADD COLUMN user_id uuid NOT NULL,
  ADD CONSTRAINT deletion_audit_step_chk CHECK (step IN ('requested','file_deleted','rows_deleted','completed'));
CREATE INDEX deletion_audit_doc_idx ON deletion_audit(document_id, at);

CREATE FUNCTION deletion_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION 'deletion_audit is append-only'; END $$;
CREATE TRIGGER deletion_audit_no_change BEFORE UPDATE OR DELETE ON deletion_audit
  FOR EACH ROW EXECUTE FUNCTION deletion_audit_append_only();
