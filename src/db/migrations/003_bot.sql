-- One batch of screenshots (or a profile) sent to the bot.
CREATE TABLE uploads (
  id               INTEGER PRIMARY KEY,
  contact_id       INTEGER REFERENCES contacts(id),
  thread_id        INTEGER REFERENCES threads(id),
  tg_message_ids_json TEXT NOT NULL,
  file_paths_json  TEXT NOT NULL,
  caption          TEXT,
  extraction_json  TEXT,
  status           TEXT NOT NULL DEFAULT 'pending', -- pending | awaiting_contact | done | reverted | failed
  stats_json       TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- My conversation with the bot, per contact.
CREATE TABLE turns (
  id             INTEGER PRIMARY KEY,
  contact_id     INTEGER NOT NULL REFERENCES contacts(id),
  role           TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text           TEXT NOT NULL,
  upload_id      INTEGER REFERENCES uploads(id),
  tg_message_id  INTEGER,
  model          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX turns_contact ON turns(contact_id, id);
CREATE INDEX turns_tg ON turns(tg_message_id);

-- Suggested replies and what happened to them.
CREATE TABLE drafts (
  id               INTEGER PRIMARY KEY,
  contact_id       INTEGER NOT NULL REFERENCES contacts(id),
  turn_id          INTEGER REFERENCES turns(id),
  bubbles_json     TEXT NOT NULL,
  translation_json TEXT,
  status           TEXT NOT NULL DEFAULT 'proposed', -- proposed | sent_as_is | sent_edited | replaced | discarded
  sent_json        TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX drafts_contact ON drafts(contact_id, id);

-- Learning signals: edit pairs, replacements, critiques.
CREATE TABLE feedback (
  id           INTEGER PRIMARY KEY,
  contact_id   INTEGER REFERENCES contacts(id),
  draft_id     INTEGER REFERENCES drafts(id),
  kind         TEXT NOT NULL, -- edit_pair | replaced | critique
  payload_json TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'new',
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE profiles (
  id             INTEGER PRIMARY KEY,
  contact_id     INTEGER NOT NULL REFERENCES contacts(id),
  upload_id      INTEGER REFERENCES uploads(id),
  extracted_json TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE llm_calls (
  id         INTEGER PRIMARY KEY,
  profile    TEXT NOT NULL,
  model      TEXT NOT NULL,
  in_tok     INTEGER,
  out_tok    INTEGER,
  ms         INTEGER,
  status     TEXT NOT NULL,
  error      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
