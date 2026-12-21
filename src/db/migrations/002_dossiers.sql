-- Model-made analysis of a whole conversation history. Reviewed by the user before it becomes memory.
CREATE TABLE dossiers (
  id         INTEGER PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id),
  model      TEXT NOT NULL,
  upto_message_id INTEGER,          -- last message included
  json       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX dossiers_contact ON dossiers(contact_id, id);
