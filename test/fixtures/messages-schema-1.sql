-- The schema of messages.db as the build e8bf0d5 wrote it (schema_version 1): no outbox_parts.mark, no outbox.writer,
-- no outbox.kind, no outbox_turns. Copied from that build; do not edit.
CREATE TABLE IF NOT EXISTS meta (
  schema_version INTEGER NOT NULL,
  min_reader     INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  last_alive_at  INTEGER NOT NULL,
  last_stop      TEXT
);
CREATE TABLE IF NOT EXISTS inbox (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  intake_key    TEXT    NOT NULL UNIQUE,
  platform      TEXT    NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('message','edit','press')),
  conv_key      TEXT    NOT NULL,
  chat_id       TEXT    NOT NULL,
  thread_id     TEXT,
  message_id    TEXT,
  album_key     TEXT,
  merged_into   INTEGER REFERENCES inbox(id) ON DELETE SET NULL,
  edit_of       INTEGER REFERENCES inbox(id) ON DELETE SET NULL,
  payload       TEXT    NOT NULL,
  state         TEXT    NOT NULL CHECK (state IN
                  ('received','prepared','routed','waiting','handed','read','answered',
                   'refused','expired','dropped','done','merged')),
  reason        TEXT,
  step          TEXT,
  step_at       INTEGER,
  target        TEXT,
  spawn_token   TEXT,
  prepared      TEXT,
  files         TEXT,
  transcript_raw TEXT,
  is_repeat     INTEGER NOT NULL DEFAULT 0,
  late_ok       INTEGER NOT NULL DEFAULT 0,
  asked_at      INTEGER,
  notice_id     TEXT,
  outcome       TEXT,
  trace         TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  received_at   INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  settled_at    INTEGER
);
CREATE INDEX IF NOT EXISTS inbox_open    ON inbox (conv_key, id)        WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS inbox_settled ON inbox (settled_at)          WHERE settled_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS inbox_message ON inbox (chat_id, message_id);
CREATE INDEX IF NOT EXISTS inbox_spawn   ON inbox (spawn_token)         WHERE spawn_token IS NOT NULL AND settled_at IS NULL;
CREATE INDEX IF NOT EXISTS inbox_album   ON inbox (album_key)           WHERE album_key IS NOT NULL AND settled_at IS NULL;
CREATE TABLE IF NOT EXISTS waits (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id  INTEGER NOT NULL REFERENCES inbox(id) ON DELETE CASCADE,
  reason    TEXT    NOT NULL CHECK (reason IN
              ('starting','not-connected','needs-choice','held','quota','locked','rate-limit',
               'transcription-failed','download-failed','start-failed','backend-down','stale','interrupted')),
  detail    TEXT,
  since     INTEGER NOT NULL,
  ended_at  INTEGER,
  ended_by  TEXT
);
CREATE INDEX IF NOT EXISTS waits_open ON waits (inbox_id) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS outbox (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  idem_key    TEXT    NOT NULL,
  body_key    TEXT    NOT NULL,
  source      TEXT    NOT NULL,
  klass       TEXT    NOT NULL CHECK (klass IN ('answer','notice')),
  session     TEXT,
  turn        INTEGER,
  inbox_id    INTEGER,
  target      TEXT    NOT NULL,
  reply_to    TEXT,
  format      TEXT,
  level       TEXT,
  buttons     INTEGER REFERENCES buttons(id) ON DELETE SET NULL,
  state       TEXT    NOT NULL CHECK (state IN ('pending','sending','sent','failed','dropped')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER,
  last_error  TEXT,
  created_at  INTEGER NOT NULL,
  settled_at  INTEGER
);
CREATE INDEX IF NOT EXISTS outbox_open    ON outbox (next_try_at)           WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS outbox_dedup   ON outbox (idem_key, created_at);
CREATE INDEX IF NOT EXISTS outbox_settled ON outbox (settled_at)            WHERE settled_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS outbox_parts (
  outbox_id   INTEGER NOT NULL REFERENCES outbox(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  kind        TEXT    NOT NULL CHECK (kind IN ('text','file','photo')),
  body        TEXT,
  path        TEXT,
  optional    INTEGER NOT NULL DEFAULT 0,
  state       TEXT    NOT NULL CHECK (state IN ('pending','sending','sent','unknown','failed','skipped')),
  message_id  TEXT,
  started_at  INTEGER,
  sent_at     INTEGER,
  error       TEXT,
  may_repeat  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (outbox_id, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS buttons (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL,
  ref         TEXT    NOT NULL,
  message_id  TEXT,
  dm          INTEGER NOT NULL DEFAULT 0,
  inbox_id    INTEGER REFERENCES inbox(id)  ON DELETE SET NULL,
  outbox_id   INTEGER REFERENCES outbox(id) ON DELETE SET NULL,
  payload     TEXT    NOT NULL,
  state       TEXT    NOT NULL CHECK (state IN ('live','claimed','done','expired','void')),
  claimed_by  TEXT,
  press_key   TEXT,
  result      TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  settled_at  INTEGER,
  UNIQUE (kind, ref)
);
CREATE INDEX IF NOT EXISTS buttons_live    ON buttons (expires_at) WHERE state = 'live';
CREATE INDEX IF NOT EXISTS buttons_message ON buttons (message_id);
