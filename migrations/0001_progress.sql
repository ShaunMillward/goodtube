-- GoodTube progress sync. The Worker also creates this on first use (worker.js ensureSchema),
-- so running this migration is optional. Keep the two in step.
CREATE TABLE IF NOT EXISTS progress (
  user    TEXT    NOT NULL,            -- account id (users.id)
  vid     TEXT    NOT NULL,            -- YouTube video id
  t       REAL    NOT NULL DEFAULT 0,  -- position in seconds
  d       REAL    NOT NULL DEFAULT 0,  -- duration in seconds
  seen    INTEGER NOT NULL DEFAULT 0,  -- 1 = watched
  updated INTEGER NOT NULL,            -- server time (ms) of the last change
  PRIMARY KEY (user, vid)
);
CREATE INDEX IF NOT EXISTS progress_user_updated ON progress (user, updated);
