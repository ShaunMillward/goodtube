-- v2.6: children's history detail, End now, hidden videos and requests for more time.
-- The Worker also creates these on first use (src/core.js ensureSchema), so running this is optional.
CREATE TABLE IF NOT EXISTS watch_detail (profile_id TEXT NOT NULL, day TEXT NOT NULL, vid TEXT NOT NULL,
  skipped INTEGER NOT NULL DEFAULT 0, reached INTEGER NOT NULL DEFAULT 0, dur INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_id, day, vid));
CREATE TABLE IF NOT EXISTS kid_end (profile_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (profile_id, day));
CREATE TABLE IF NOT EXISTS kid_hidden (profile_id TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (profile_id, vid));
CREATE TABLE IF NOT EXISTS kid_asks (id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, day TEXT NOT NULL,
  minutes INTEGER NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, answered INTEGER);
CREATE INDEX IF NOT EXISTS kid_asks_profile ON kid_asks (profile_id, day);
