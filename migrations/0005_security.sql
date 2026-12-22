-- December 2026 security fixes: a random key for hand-off tokens, made by the Worker on first use
-- (it no longer comes from PASSCODES). Keep in step with ensureSchema in src/core.js.
CREATE TABLE IF NOT EXISTS app_secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL);
