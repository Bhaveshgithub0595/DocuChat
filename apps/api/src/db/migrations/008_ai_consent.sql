-- Per-user consent to send questions and document excerpts to Google Gemini (retrieval milestone). Additive only.
-- ai_consent_version is the version of the disclosure text the user accepted; when the text changes, the API version is
-- raised and users are asked again.
ALTER TABLE users
  ADD COLUMN ai_consent_at      timestamptz,
  ADD COLUMN ai_consent_version int,
  ADD CONSTRAINT ai_consent_complete CHECK ((ai_consent_at IS NULL) = (ai_consent_version IS NULL));
