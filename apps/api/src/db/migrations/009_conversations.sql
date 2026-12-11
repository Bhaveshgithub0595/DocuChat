-- Conversational chat (Milestone 4). Additive only: 001-008 are untouched.
-- The `messages` table from 001 was never used; it is extended rather than replaced.

CREATE TABLE conversations (
  -- Chosen by the client so a retried first message cannot create a second conversation. Ownership is always checked.
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_idx ON conversations(user_id, updated_at DESC);

ALTER TABLE messages
  ADD COLUMN conversation_id    uuid REFERENCES conversations(id) ON DELETE CASCADE,
  -- Ties a question to its answer and makes a retried request idempotent.
  ADD COLUMN client_request_id  uuid,
  -- Assistant messages only: how the answer ended, and the validated sources it used (a snapshot: document name,
  -- version, location and a short excerpt, not whole documents).
  ADD COLUMN outcome            text CHECK (outcome IN ('answered', 'insufficient_evidence', 'unrelated', 'unsupported')),
  ADD COLUMN citations          jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Strict, gap-free ordering within a conversation.
  ADD COLUMN seq                bigint GENERATED ALWAYS AS IDENTITY;

CREATE UNIQUE INDEX messages_request_role_uniq ON messages(conversation_id, client_request_id, role) WHERE client_request_id IS NOT NULL;
CREATE INDEX messages_conversation_idx ON messages(conversation_id, seq);
