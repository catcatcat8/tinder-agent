-- Free conversation with the assistant, not tied to one contact.
CREATE TABLE general_turns (
  id             INTEGER PRIMARY KEY,
  role           TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text           TEXT NOT NULL,
  tg_message_id  INTEGER,
  model          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX general_turns_tg ON general_turns(tg_message_id);
