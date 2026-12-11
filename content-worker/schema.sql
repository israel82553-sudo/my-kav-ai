CREATE TABLE IF NOT EXISTS feed_state (
  source TEXT PRIMARY KEY,
  cursor TEXT NOT NULL DEFAULT '',
  checked_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS updates (
  source TEXT NOT NULL,
  id TEXT NOT NULL,
  published INTEGER NOT NULL,
  version INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  PRIMARY KEY (source, id)
);
CREATE INDEX IF NOT EXISTS updates_playback ON updates (source, published, id) WHERE deleted = 0;

CREATE TABLE IF NOT EXISTS heard (
  caller TEXT NOT NULL,
  source TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (caller, source, id)
);

CREATE TABLE IF NOT EXISTS playback (
  call TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  mode TEXT NOT NULL,
  id TEXT NOT NULL,
  published INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS playback_expiry ON playback (expires);
