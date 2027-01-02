// Shared building blocks for the Worker: constants, responses, crypto, passwords, sessions,
// hand-off tokens, the D1 schema and request helpers.

export const CHANNEL_RE = /^UC[\w-]{22}$/;
export const VIDEO_RE = /^[\w-]{11}$/;
export const HANDLE_RE = /^@?[\w.-]{3,40}$/;
export const UPSTREAM_TIMEOUT_MS = 8000;
export const HANDOFF_TTL_S = 12 * 3600;
export const MAX_SYNC_ITEMS = 200;
export const SESSION_TTL_MS = 90 * 86400 * 1000;
export const SESSION_COOKIE = "__Host-gt_session";
export const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;
export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 256;
export const KV_KEY_RE = /^(ch:UC[\w-]{22}|link:[\w-]{11}|set:(speed|skipOn|mindful|showSeen))$/;
export const MAX_KV_BYTES = 4096;
export const enc = new TextEncoder();

// ---------- small helpers ----------

export const SEC_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  // API responses are data, never pages: nothing in them may run, load or be framed
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "Strict-Transport-Security": "max-age=31536000",   // browsers only ever use https here once they've visited
};
export const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { ...SEC_HEADERS, "Content-Type": "application/json", ...extra } });
export const text = (body, status = 200, extra = {}) =>
  new Response(body, { status, headers: { ...SEC_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...extra } });

export const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
export const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const sha256 = async s => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
export const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
export const unb64 = x => Uint8Array.from(atob(x), c => c.charCodeAt(0));
export const randomHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));

// Constant-time comparison of two equal-length byte arrays. Workers provide crypto.subtle.timingSafeEqual;
// the fallback (used by the Node test runner) is a plain XOR loop with no early exit.
export function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Returns a stable, non-reversible user id for a valid passcode, or null. Checks every passcode
 *  (no early exit) and compares SHA-256 digests in constant time, so timing reveals nothing. */
export async function checkPasscode(env, given) {
  const allowed = (env.PASSCODES || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!allowed.length || !given) return null;   // fail closed: no passcodes configured means nobody gets in
  const g = await sha256(given);
  let match = null;
  for (const p of allowed) {
    const h = await sha256(p);
    if (safeEqual(h, g)) match = h;
  }
  return match ? hex(match).slice(0, 32) : null;
}

// ---------- passwords and sessions ----------

export const iterations = env => Math.min(100000, Math.max(10000, Number(env.PBKDF2_ITERATIONS) || 20000));

/** PBKDF2-SHA256 with a 16-byte random salt. Stored as "pbkdf2$<iterations>$<salt b64>$<hash b64>". */
export async function hashPassword(password, iter, salt = crypto.getRandomValues(new Uint8Array(16))) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
  return `pbkdf2$${iter}$${b64(salt)}$${b64(bits)}`;
}
export async function verifyPassword(password, stored) {
  try {
    const [alg, iter, salt, want] = (stored || "").split("$");
    if (alg !== "pbkdf2") return false;
    const got = (await hashPassword(password, Number(iter), unb64(salt))).split("$")[3];
    return safeEqual(unb64(got), unb64(want));
  } catch { return false; }   // malformed stored value
}
export const DUMMY_SALT = "A".repeat(22) + "==", DUMMY_HASH = "A".repeat(43) + "=";   // valid base64: 16 and 32 zero bytes

export const cookieOf = request => {
  const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([0-9a-f]{64})`));
  return m ? m[1] : null;
};
export const sessionCookie = (token, maxAgeS) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeS}`;

export async function startSession(db, userId, now = Date.now()) {
  const token = randomHex(32);   // 256 bits; only its hash is stored
  await db.prepare("INSERT INTO sessions (token_hash, user_id, created, expires, seen) VALUES (?1, ?2, ?3, ?4, ?3)")
    .bind(hex(await sha256(token)), userId, now, now + SESSION_TTL_MS).run();
  return sessionCookie(token, SESSION_TTL_MS / 1000);
}

/** A session for a device handed to a child: same cookie, but it can only do that child's things. */
export async function startChildSession(db, userId, profileId, now = Date.now()) {
  const token = randomHex(32);
  await db.prepare(
    "INSERT INTO child_sessions (token_hash, profile_id, user_id, created, expires, seen) VALUES (?1, ?2, ?3, ?4, ?5, ?4)",
  ).bind(hex(await sha256(token)), profileId, userId, now, now + SESSION_TTL_MS).run();
  return sessionCookie(token, SESSION_TTL_MS / 1000);
}

/**
 * Looks up the session cookie. Returns {id, username, tokenHash, refresh, child} or null, where id is the
 * account's user id and child is null for a parent session or {id, name, settings} for a child's device.
 */
export async function sessionUser(request, env, now = Date.now()) {
  const token = cookieOf(request);
  if (!token || !env.DB) return null;
  await ensureSchema(env.DB);
  const th = hex(await sha256(token));
  const [parent, child] = await env.DB.batch([
    env.DB.prepare(
      "SELECT s.user_id AS id, u.username AS username, s.seen AS seen, s.expires AS expires " +
      "FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1",
    ).bind(th),
    env.DB.prepare(
      "SELECT c.user_id AS id, u.username AS username, c.seen AS seen, c.expires AS expires, " +
      "p.id AS pid, p.name AS pname, p.settings AS psettings " +
      "FROM child_sessions c JOIN users u ON u.id = c.user_id JOIN profiles p ON p.id = c.profile_id WHERE c.token_hash = ?1",
    ).bind(th),
  ]);
  const row = (parent.results || [])[0] || (child.results || [])[0];
  if (!row || row.expires < now) return null;
  const table = row.pid ? "child_sessions" : "sessions";
  // Sliding expiry, written at most once a day per session to keep database writes down
  let refresh = null;
  if (now - row.seen > 86400 * 1000) {
    await env.DB.prepare(`UPDATE ${table} SET seen = ?2, expires = ?3 WHERE token_hash = ?1`).bind(th, now, now + SESSION_TTL_MS).run();
    refresh = sessionCookie(token, SESSION_TTL_MS / 1000);
  }
  let childInfo = null;
  if (row.pid) {
    let settings = {};
    try { settings = JSON.parse(row.psettings); } catch { /* fall back to defaults */ }
    childInfo = { id: row.pid, name: row.pname, settings };
  }
  return { id: row.id, username: row.username, tokenHash: th, refresh, child: childInfo };
}

// HMAC key for hand-off tokens: a random secret made on first use and kept in D1, so there is nothing to set
// up and nobody can work it out (it used to come from PASSCODES, which everyone with a passcode knows).
// Without a database (passcode-only setups, where tokens can't save anything) it falls back to that old key.
let handoffSecret = null;
export async function hmacKey(env) {
  let raw;
  if (env.DB) {
    if (!handoffSecret) {
      await ensureSchema(env.DB);
      await env.DB.prepare("INSERT OR IGNORE INTO app_secrets (name, value) VALUES ('handoff', ?1)").bind(randomHex(32)).run();
      handoffSecret = (await env.DB.prepare("SELECT value FROM app_secrets WHERE name = 'handoff'").first()).value;
    }
    raw = await sha256("goodtube-handoff:" + handoffSecret);
  } else raw = await sha256("goodtube-handoff:" + (env.PASSCODES || ""));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Token = base64url(user.video.exp) + "." + base64url(HMAC). Scoped to one user and one video. */
export async function makeToken(env, user, v, now = Date.now()) {
  const exp = Math.floor(now / 1000) + HANDOFF_TTL_S;
  const body = `${user}.${v}.${exp}`;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body));
  return { token: b64url(enc.encode(body)) + "." + b64url(sig), exp };
}

export async function readToken(env, token, now = Date.now()) {
  try {
    const [b, s] = (token || "").split(".");
    if (!b || !s) return null;
    const unb64url = x => unb64(x.replace(/-/g, "+").replace(/_/g, "/"));
    const body = new TextDecoder().decode(unb64url(b));
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64url(s), enc.encode(body));
    if (!ok) return null;
    const [user, v, exp] = body.split(".");
    // user is an account id, or "pc" for a passcode user (the page can play, but nothing is saved)
    if (!/^([0-9a-f]{32}|pc)$/.test(user) || !VIDEO_RE.test(v) || !(Number(exp) > now / 1000)) return null;
    return { user, v };
  } catch { return null; }
}

// ---------- progress sync (D1) ----------

let schemaReady = false;
// Creates the table on first use, so a freshly provisioned (empty) database needs no manual migration.
// Keep in step with migrations/.
export async function ensureSchema(db) {
  if (schemaReady) return;
  // One batch: a single round trip to D1 on a cold start
  await db.batch(SCHEMA.map(sql => db.prepare(sql)));
  schemaReady = true;
}
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS progress (user TEXT NOT NULL, vid TEXT NOT NULL, t REAL NOT NULL DEFAULT 0, " +
    "d REAL NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, PRIMARY KEY (user, vid))",
  "CREATE INDEX IF NOT EXISTS progress_user_updated ON progress (user, updated)",
  "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pw TEXT NOT NULL, " +
    "invited_by TEXT NOT NULL, created INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER NOT NULL, " +
    "expires INTEGER NOT NULL, seen INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)",
  "CREATE TABLE IF NOT EXISTS kv (user TEXT NOT NULL, k TEXT NOT NULL, v TEXT, updated INTEGER NOT NULL, PRIMARY KEY (user, k))",
  "CREATE INDEX IF NOT EXISTS kv_user_updated ON kv (user, updated)",
  // Children's profiles (see src/kids.js). A child's progress lives in `progress` under the profile id.
  "CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, " +
    "settings TEXT NOT NULL, created INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS profiles_user ON profiles (user_id)",
  "CREATE TABLE IF NOT EXISTS profile_channels (profile_id TEXT NOT NULL, cid TEXT NOT NULL, PRIMARY KEY (profile_id, cid))",
  "CREATE TABLE IF NOT EXISTS child_sessions (token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL, user_id TEXT NOT NULL, " +
    "created INTEGER NOT NULL, expires INTEGER NOT NULL, seen INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS child_sessions_user ON child_sessions (user_id)",
  "CREATE TABLE IF NOT EXISTS parent_pins (user_id TEXT PRIMARY KEY, pin TEXT NOT NULL, fails INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS watch_log (profile_id TEXT NOT NULL, day TEXT NOT NULL, vid TEXT NOT NULL, " +
    "seconds REAL NOT NULL DEFAULT 0, PRIMARY KEY (profile_id, day, vid))",
  "CREATE TABLE IF NOT EXISTS kid_extra (profile_id TEXT NOT NULL, day TEXT NOT NULL, minutes INTEGER NOT NULL, " +
    "PRIMARY KEY (profile_id, day))",
  "CREATE TABLE IF NOT EXISTS watch_detail (profile_id TEXT NOT NULL, day TEXT NOT NULL, vid TEXT NOT NULL, " +
    "skipped INTEGER NOT NULL DEFAULT 0, reached INTEGER NOT NULL DEFAULT 0, dur INTEGER NOT NULL DEFAULT 0, " +
    "PRIMARY KEY (profile_id, day, vid))",
  "CREATE TABLE IF NOT EXISTS kid_end (profile_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (profile_id, day))",
  "CREATE TABLE IF NOT EXISTS kid_hidden (profile_id TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (profile_id, vid))",
  "CREATE TABLE IF NOT EXISTS kid_asks (id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, day TEXT NOT NULL, " +
    "minutes INTEGER NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, answered INTEGER)",
  "CREATE INDEX IF NOT EXISTS kid_asks_profile ON kid_asks (profile_id, day)",
  // Public YouTube data, shared by every household (src/videos.js)
  "CREATE TABLE IF NOT EXISTS channel_feeds (cid TEXT PRIMARY KEY, fetched INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS channel_videos (vid TEXT PRIMARY KEY, cid TEXT NOT NULL, title TEXT NOT NULL, " +
    "author TEXT NOT NULL, published TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS channel_videos_cid ON channel_videos (cid, published)",
  "CREATE TABLE IF NOT EXISTS video_meta (vid TEXT PRIMARY KEY, dur INTEGER NOT NULL, age INTEGER NOT NULL, " +
    "kids INTEGER NOT NULL, fetched INTEGER NOT NULL)",
  // Secrets the Worker makes for itself (the hand-off token key)
  "CREATE TABLE IF NOT EXISTS app_secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
];
export const _resetSchemaFlag = () => { schemaReady = false; handoffSecret = null; };   // tests only

/** Validates one progress item from a client. Returns a clean item or null. */
export function cleanItem(x, v = x && x.v) {
  if (!x || typeof x !== "object" || !VIDEO_RE.test(v || "")) return null;
  const num = (n, max) => (Number.isFinite(n) && n >= 0 && n <= max ? n : null);
  const t = num(Number(x.t ?? 0), 86400 * 3), d = num(Number(x.d ?? 0), 86400 * 3);
  if (t === null || d === null) return null;
  return { v, t: Math.round(t * 10) / 10, d: Math.round(d * 10) / 10, seen: x.seen ? 1 : 0 };
}

export const UPSERT =
  "INSERT INTO progress (user, vid, t, d, seen, updated) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
  "ON CONFLICT (user, vid) DO UPDATE SET t = excluded.t, d = excluded.d, seen = excluded.seen, updated = excluded.updated " +
  "WHERE excluded.t != progress.t OR excluded.d != progress.d OR excluded.seen != progress.seen";

export async function saveItems(db, user, items, now) {
  await ensureSchema(db);
  // updated is the server's clock, so devices with wrong clocks can't jump the queue
  await db.batch(items.map(i => db.prepare(UPSERT).bind(user, i.v, i.t, i.d, i.seen, now)));
}

/** Validates one synced setting/channel/link. v === null deletes. Returns {k, v: JSON string|null} or null. */
export function cleanKv(x) {
  if (!x || typeof x !== "object" || !KV_KEY_RE.test(x.k || "")) return null;
  if (x.v === null) return { k: x.k, v: null };
  if (x.v === undefined) return null;
  const v = JSON.stringify(x.v);
  return v.length <= MAX_KV_BYTES ? { k: x.k, v } : null;
}
export const KV_UPSERT =
  "INSERT INTO kv (user, k, v, updated) VALUES (?1, ?2, ?3, ?4) " +
  "ON CONFLICT (user, k) DO UPDATE SET v = excluded.v, updated = excluded.updated";

export async function readBody(request, maxBytes = 32768) {
  // JSON only: a cross-site form can't send this content type without a CORS preflight we never allow
  if (!/^application\/json\b/i.test(request.headers.get("Content-Type") || "")) throw new BadRequest("json only");
  if (Number(request.headers.get("Content-Length")) > maxBytes) throw new BadRequest("too large");   // don't read it at all
  const raw = await request.text();
  if (enc.encode(raw).length > maxBytes) throw new BadRequest("too large");
  return JSON.parse(raw);
}

// ---------- request handling ----------

export class BadRequest extends Error {}
export const ip = request => {
  const a = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!a.includes(":")) return a;
  const [l, r] = a.split("::").map(x => x.split(":").filter(Boolean));
  const full = r ? [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill("0"), ...r] : l;
  return full.slice(0, 4).join(":") + "::/64";
};
export async function limited(limiter, key) {
  if (!limiter) return false;
  try { return !(await limiter.limit({ key })).success; } catch { return false; }   // limiter trouble: don't lock people out
}
export const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));

