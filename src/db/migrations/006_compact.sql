-- Compacted views over raw logs. Raw rows are never deleted: a summary only says
-- "everything up to upto_id is covered by this text", so the prompt can show the summary instead.
--   discussion: my conversation with the bot about one contact (turns.id)
--   general:    the free chat (general_turns.id)
--   style:      digest of my corrections and lessons (feedback.id)
CREATE TABLE summaries (
  id         INTEGER PRIMARY KEY,
  scope      TEXT NOT NULL CHECK (scope IN ('discussion','general','style')),
  contact_id INTEGER REFERENCES contacts(id),
  upto_id    INTEGER NOT NULL,
  text       TEXT NOT NULL,
  model      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX summaries_scope ON summaries(scope, contact_id, id);

-- Dossiers built before this migration: they covered every message that existed when they were made.
UPDATE dossiers SET upto_message_id = (
  SELECT MAX(m.id) FROM messages m JOIN threads t ON t.id = m.thread_id
   WHERE t.contact_id = dossiers.contact_id AND m.created_at <= dossiers.created_at
) WHERE upto_message_id IS NULL;
