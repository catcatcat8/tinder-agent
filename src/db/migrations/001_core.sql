-- A person. One contact can have threads on several platforms (Tinder -> Instagram -> WhatsApp).
CREATE TABLE contacts (
  id               INTEGER PRIMARY KEY,
  name             TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','archived')),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_activity_at TEXT
);

-- One conversation on one platform.
CREATE TABLE threads (
  id           INTEGER PRIMARY KEY,
  contact_id   INTEGER NOT NULL REFERENCES contacts(id),
  platform     TEXT NOT NULL,          -- tinder | instagram | telegram | whatsapp | ...
  display_name TEXT,                   -- her name as the app shows it
  external_id  TEXT,                   -- chat/thread id from an export, if any
  matched_at   TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (platform, external_id)
);
CREATE INDEX threads_contact ON threads(contact_id);

CREATE TABLE messages (
  id          INTEGER PRIMARY KEY,
  thread_id   INTEGER NOT NULL REFERENCES threads(id),
  seq         REAL NOT NULL,           -- order inside the thread; fractional to insert between
  sender      TEXT NOT NULL CHECK (sender IN ('me','her','system')),
  text        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'text', -- text | photo | video | voice | sticker | gif | link | reaction | call | other
  sent_at     TEXT,                    -- ISO UTC when known
  status      TEXT NOT NULL DEFAULT 'observed' CHECK (status IN ('observed','reported_sent','partial')),
  source      TEXT NOT NULL,           -- import:telegram | import:instagram | import:whatsapp | screenshot | user
  source_ref  TEXT,                    -- imports.id / uploads.id
  external_id TEXT,                    -- message id from an export, for dedupe
  gap_before  INTEGER NOT NULL DEFAULT 0,  -- 1 = something is missing before this message
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (thread_id, external_id)
);
CREATE INDEX messages_thread_seq ON messages(thread_id, seq);

CREATE TABLE imports (
  id          INTEGER PRIMARY KEY,
  platform    TEXT NOT NULL,
  file_path   TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  stats_json  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- What we know. contact_id NULL = about me.
-- kind: fact (stated / seen) | interpretation | hypothesis | event | plan | preference
CREATE TABLE memory_items (
  id            INTEGER PRIMARY KEY,
  contact_id    INTEGER REFERENCES contacts(id),
  kind          TEXT NOT NULL CHECK (kind IN ('fact','interpretation','hypothesis','event','plan','preference')),
  text          TEXT NOT NULL,
  confidence    REAL,
  source        TEXT NOT NULL,         -- user | chat | profile | model
  evidence_json TEXT,                  -- message ids / quotes
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','rejected')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX memory_contact ON memory_items(contact_id, status);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
