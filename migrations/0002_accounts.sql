-- GoodTube accounts (username + password) and synced channels/links/settings.
-- The Worker creates these on first use (worker.js ensureSchema), so running this is optional.
CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,         -- random 128-bit id, used as progress.user and kv.user
  username   TEXT NOT NULL UNIQUE,     -- lower case
  pw         TEXT NOT NULL,            -- pbkdf2$<iterations>$<salt b64>$<hash b64>
  invited_by TEXT NOT NULL,            -- first 8 hex chars of SHA-256 of the passcode used to sign up
  created    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,         -- SHA-256 of the cookie value; the cookie itself is never stored
  user_id    TEXT NOT NULL,
  created    INTEGER NOT NULL,
  expires    INTEGER NOT NULL,         -- sliding 90 days
  seen       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
CREATE TABLE IF NOT EXISTS kv (
  user    TEXT NOT NULL,
  k       TEXT NOT NULL,               -- ch:<channel id> | link:<video id> | set:speed | set:skipOn
  v       TEXT,                        -- JSON, or NULL when deleted (so other devices remove it too)
  updated INTEGER NOT NULL,
  PRIMARY KEY (user, k)
);
CREATE INDEX IF NOT EXISTS kv_user_updated ON kv (user, updated);
