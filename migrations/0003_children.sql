-- GoodTube children's profiles and the shared video store.
-- The Worker creates these on first use (src/core.js SCHEMA), so running this is optional. Keep the two in step.
CREATE TABLE IF NOT EXISTS profiles (
  id       TEXT PRIMARY KEY,           -- random 128-bit id; also the "user" for the child's rows in progress
  user_id  TEXT NOT NULL,              -- the parent account (users.id)
  name     TEXT NOT NULL,
  settings TEXT NOT NULL,              -- JSON: color, weekday, weekend (minutes), sessions, longest (minutes), skip
  created  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS profiles_user ON profiles (user_id);
CREATE TABLE IF NOT EXISTS profile_channels (profile_id TEXT NOT NULL, cid TEXT NOT NULL, PRIMARY KEY (profile_id, cid));
CREATE TABLE IF NOT EXISTS child_sessions (
  token_hash TEXT PRIMARY KEY,         -- SHA-256 of the cookie value
  profile_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  created    INTEGER NOT NULL,
  expires    INTEGER NOT NULL,
  seen       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS child_sessions_user ON child_sessions (user_id);
CREATE TABLE IF NOT EXISTS parent_pins (
  user_id TEXT PRIMARY KEY,
  pin     TEXT NOT NULL,               -- pbkdf2$<iterations>$<salt>$<hash>
  fails   INTEGER NOT NULL DEFAULT 0   -- 10 wrong PINs lock it until the account password is used
);
CREATE TABLE IF NOT EXISTS watch_log (
  profile_id TEXT NOT NULL,
  day        TEXT NOT NULL,            -- YYYY-MM-DD in the household's time zone
  vid        TEXT NOT NULL,
  seconds    REAL NOT NULL DEFAULT 0,  -- seconds actually played
  PRIMARY KEY (profile_id, day, vid)
);
CREATE TABLE IF NOT EXISTS kid_extra (profile_id TEXT NOT NULL, day TEXT NOT NULL, minutes INTEGER NOT NULL, PRIMARY KEY (profile_id, day));
-- Public YouTube data, shared by every household
CREATE TABLE IF NOT EXISTS channel_feeds (cid TEXT PRIMARY KEY, fetched INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS channel_videos (vid TEXT PRIMARY KEY, cid TEXT NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL, published TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS channel_videos_cid ON channel_videos (cid, published);
CREATE TABLE IF NOT EXISTS video_meta (vid TEXT PRIMARY KEY, dur INTEGER NOT NULL, age INTEGER NOT NULL, kids INTEGER NOT NULL, fetched INTEGER NOT NULL);
