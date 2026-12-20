// GoodTube: one Cloudflare Worker that serves the static site AND the API.
//
// Settings > Variables and Secrets (in the Cloudflare dashboard):
//   PASSCODES   (Secret)  comma-separated passcodes, e.g.  alice-long-phrase,bob-long-phrase
//   LIVE_HOST   (optional) hostname of your real site, e.g.  goodtube.example.com
//               Any other address (previews, workers.dev) shows a BETA tag.
//   WATCH_URL   (optional) full address of watch.html if you host it somewhere other than the app's own
//               address. Normally leave it unset: the iPhone "Open in Safari" button uses /watch.html.
//
//   PBKDF2_ITERATIONS (optional) password hashing work factor. Default 20000 keeps sign-in (and password changes, which hash twice) inside the free plan's 10ms CPU
//               limit; raise it (max 100000) on Workers Paid. Existing passwords are upgraded at next sign-in.
//
// Bindings (wrangler.jsonc):
//   DB          D1 database for accounts and sync (optional: without it, only passcodes work and nothing syncs).
//   API_LIMIT, LOGIN_LIMIT   rate limiters (optional: without them, no rate limiting).
//
// Two ways in:
//   passcode   X-Passcode header. Feeds, lookups and playback; progress stays on the device.
//   account    username + password, then an httpOnly session cookie. Everything a passcode gets, plus sync.
//              Creating an account needs a valid passcode, so passcodes work as invites.
//
// Routes (all under /api; "any" = passcode or account, "acct" = account only):
//   GET  /api/config            public   {"liveHost","watchUrl","sync","accounts"}
//   GET  /api/check             any      "ok" if the passcode or session is valid
//   GET  /api/feed?id=UC...     any      channel's long-form videos feed (XML)
//   GET  /api/resolve?handle=@n any      {"id","name","avatar"}
//   GET  /api/channel?id=UC...  any      {"id","name","avatar"}
//   GET  /api/video?id=VIDEOID  any      {"id","title","author"}
//   POST /api/signup            public*  {"passcode","username","password"} -> session   (*needs a valid passcode)
//   POST /api/login             public   {"username","password"} -> session
//   POST /api/logout            acct     {"all"?: true} ends this session (or every session)
//   GET  /api/me                acct     {"username"}
//   POST /api/password          acct     {"current","password"} -> other sessions are signed out
//   POST /api/account/delete    acct     {"password"} deletes the account and all its data
//   GET  /api/sync?since=MS     acct     {"now","more","items":[{v,t,d,seen,u}],"kv":[{k,v,u}]}
//   POST /api/sync              acct     {"items":[{v,t,d,seen}],"kv":[{k,v}]}
//   POST /api/handoff           acct     {"v"} -> {"token","exp"}   short-lived token for watch.html
//   POST /api/progress          token    {"t","d","seen"}  (Authorization: Bearer <token>)
//   GET  /api/progress          token    {"t","d","seen"} for the token's video
// Everything else is served from the static files (wrangler.jsonc: assets).

const CHANNEL_RE = /^UC[\w-]{22}$/;
const VIDEO_RE = /^[\w-]{11}$/;
const HANDLE_RE = /^@?[\w.-]{3,40}$/;
const UPSTREAM_TIMEOUT_MS = 8000;
const HANDOFF_TTL_S = 12 * 3600;
const MAX_SYNC_ITEMS = 200;
const SESSION_TTL_MS = 90 * 86400 * 1000;
const SESSION_COOKIE = "__Host-gt_session";
const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 256;
const KV_KEY_RE = /^(ch:UC[\w-]{22}|link:[\w-]{11}|set:(speed|skipOn))$/;
const MAX_KV_BYTES = 4096;
const enc = new TextEncoder();

// ---------- small helpers ----------

const SEC_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
export const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { ...SEC_HEADERS, "Content-Type": "application/json", ...extra } });
const text = (body, status = 200, extra = {}) =>
  new Response(body, { status, headers: { ...SEC_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...extra } });

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sha256 = async s => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = x => Uint8Array.from(atob(x), c => c.charCodeAt(0));
const randomHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));

// Constant-time comparison of two equal-length byte arrays. Workers provide crypto.subtle.timingSafeEqual;
// the fallback (used by the Node test runner) is a plain XOR loop with no early exit.
function safeEqual(a, b) {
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

const iterations = env => Math.min(100000, Math.max(10000, Number(env.PBKDF2_ITERATIONS) || 20000));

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
const DUMMY_SALT = "A".repeat(22) + "==", DUMMY_HASH = "A".repeat(43) + "=";   // valid base64: 16 and 32 zero bytes

const cookieOf = request => {
  const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([0-9a-f]{64})`));
  return m ? m[1] : null;
};
const sessionCookie = (token, maxAgeS) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeS}`;

async function startSession(db, userId, now = Date.now()) {
  const token = randomHex(32);   // 256 bits; only its hash is stored
  await db.prepare("INSERT INTO sessions (token_hash, user_id, created, expires, seen) VALUES (?1, ?2, ?3, ?4, ?3)")
    .bind(hex(await sha256(token)), userId, now, now + SESSION_TTL_MS).run();
  return sessionCookie(token, SESSION_TTL_MS / 1000);
}

/** Looks up the session cookie. Returns {id, username, tokenHash, refresh} or null. */
async function sessionUser(request, env, now = Date.now()) {
  const token = cookieOf(request);
  if (!token || !env.DB) return null;
  await ensureSchema(env.DB);
  const th = hex(await sha256(token));
  const row = await env.DB.prepare(
    "SELECT s.user_id AS id, u.username AS username, s.seen AS seen, s.expires AS expires " +
    "FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1",
  ).bind(th).first();
  if (!row || row.expires < now) return null;
  // Sliding expiry, written at most once a day per session to keep database writes down
  let refresh = null;
  if (now - row.seen > 86400 * 1000) {
    await env.DB.prepare("UPDATE sessions SET seen = ?2, expires = ?3 WHERE token_hash = ?1").bind(th, now, now + SESSION_TTL_MS).run();
    refresh = sessionCookie(token, SESSION_TTL_MS / 1000);
  }
  return { id: row.id, username: row.username, tokenHash: th, refresh };
}

// HMAC key for hand-off tokens, derived from the passcode secret so there is nothing extra to set up.
// Changing PASSCODES invalidates every outstanding token.
async function hmacKey(env) {
  const raw = await sha256("goodtube-handoff:" + (env.PASSCODES || ""));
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
    if (!/^[0-9a-f]{32}$/.test(user) || !VIDEO_RE.test(v) || !(Number(exp) > now / 1000)) return null;
    return { user, v };
  } catch { return null; }
}

// Decode the HTML entities YouTube uses in <meta> attributes.
export function decodeEntities(s) {
  return (s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");   // last, so "&amp;lt;" becomes "&lt;" and not "<"
}

const pick = (html, re) => (html.match(re) || [])[1];

/** Pulls channel id, name and avatar out of a YouTube channel page. Exported for tests. */
export function parseChannelPage(html) {
  const avatar = pick(html, /<meta property="og:image" content="([^"]*)"/) || "";
  return {
    id: pick(html, /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/) ||
      pick(html, /"channelId":"(UC[\w-]{22})"/),
    name: decodeEntities(pick(html, /<meta property="og:title" content="([^"]*)"/)),
    // only accept https avatars; ask YouTube for a 96px square
    avatar: /^https:\/\//.test(avatar) ? avatar.replace(/=s\d+.*$/, "=s96-c-k-c0x00ffffff-no-rj") : "",
  };
}

/** Removes <entry> blocks whose video id is in `drop`. Used to strip Shorts from the fallback feed. */
export function dropEntries(xml, drop) {
  if (!drop.size) return xml;
  return xml.replace(/<entry>[\s\S]*?<\/entry>\s*/g, e => {
    const id = pick(e, /<yt:videoId>([\w-]{11})<\/yt:videoId>/);
    return id && drop.has(id) ? "" : e;
  });
}

const upstream = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });

const FEED_HEADERS = {
  "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  "Accept": "application/atom+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9",
};
// cache successful feeds for 15 minutes at Cloudflare's edge; never cache errors
const FEED_CACHE = { cacheEverything: true, cacheTtlByStatus: { "200-299": 900, "300-599": 0 } };
const feedUrl = q => `https://www.youtube.com/feeds/videos.xml?${q}`;

async function scrape(path) {
  const res = await upstream(`https://www.youtube.com/${path}`, {
    headers: { "Accept-Language": "en", "User-Agent": "Mozilla/5.0" },
  });
  if (!res.ok) return { id: null, name: "", avatar: "" };
  return parseChannelPage(await res.text());
}

// ---------- progress sync (D1) ----------

let schemaReady = false;
// Creates the table on first use, so a freshly provisioned (empty) database needs no manual migration.
// Keep in step with migrations/.
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS progress (user TEXT NOT NULL, vid TEXT NOT NULL, t REAL NOT NULL DEFAULT 0, " +
    "d REAL NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, PRIMARY KEY (user, vid))",
  ).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS progress_user_updated ON progress (user, updated)").run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pw TEXT NOT NULL, " +
    "invited_by TEXT NOT NULL, created INTEGER NOT NULL)",
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER NOT NULL, " +
    "expires INTEGER NOT NULL, seen INTEGER NOT NULL)",
  ).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)").run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS kv (user TEXT NOT NULL, k TEXT NOT NULL, v TEXT, updated INTEGER NOT NULL, PRIMARY KEY (user, k))",
  ).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS kv_user_updated ON kv (user, updated)").run();
  schemaReady = true;
}
export const _resetSchemaFlag = () => { schemaReady = false; };   // tests only

/** Validates one progress item from a client. Returns a clean item or null. */
export function cleanItem(x, v = x && x.v) {
  if (!x || typeof x !== "object" || !VIDEO_RE.test(v || "")) return null;
  const num = (n, max) => (Number.isFinite(n) && n >= 0 && n <= max ? n : null);
  const t = num(Number(x.t ?? 0), 86400 * 3), d = num(Number(x.d ?? 0), 86400 * 3);
  if (t === null || d === null) return null;
  return { v, t: Math.round(t * 10) / 10, d: Math.round(d * 10) / 10, seen: x.seen ? 1 : 0 };
}

const UPSERT =
  "INSERT INTO progress (user, vid, t, d, seen, updated) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
  "ON CONFLICT (user, vid) DO UPDATE SET t = excluded.t, d = excluded.d, seen = excluded.seen, updated = excluded.updated";

async function saveItems(db, user, items, now) {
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
const KV_UPSERT =
  "INSERT INTO kv (user, k, v, updated) VALUES (?1, ?2, ?3, ?4) " +
  "ON CONFLICT (user, k) DO UPDATE SET v = excluded.v, updated = excluded.updated";

async function readBody(request, maxBytes = 32768) {
  // JSON only: a cross-site form can't send this content type without a CORS preflight we never allow
  if (!/^application\/json\b/i.test(request.headers.get("Content-Type") || "")) throw new BadRequest("json only");
  const raw = await request.text();
  if (raw.length > maxBytes) throw new Error("too large");
  return JSON.parse(raw);
}

// ---------- request handling ----------

class BadRequest extends Error {}
const ip = request => request.headers.get("CF-Connecting-IP") || "unknown";
async function limited(limiter, key) {
  if (!limiter) return false;
  try { return !(await limiter.limit({ key })).success; } catch { return false; }   // limiter trouble: don't lock people out
}
const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);   // safety net
    try {
      return await handleApi(request, env, url);
    } catch (e) {
      if (e instanceof BadRequest || e instanceof SyntaxError) return json({ error: "bad request" }, 400);
      log("api_error", { path: url.pathname, error: String(e && e.message || e).slice(0, 200) });
      return json({ error: "server error" }, 500);
    }
  },
};

async function handleApi(request, env, url) {
  const route = url.pathname.slice(4);   // "/api/feed" -> "/feed"
  const method = request.method;
  const POSTS = ["/sync", "/handoff", "/progress", "/signup", "/login", "/logout", "/password", "/account/delete"];
  if (!(method === "GET" || method === "HEAD" || (method === "POST" && POSTS.includes(route)))) {
    return text("method not allowed", 405);
  }

  if (route === "/config") {
    return json({ liveHost: env.LIVE_HOST || "", watchUrl: env.WATCH_URL || "", sync: !!env.DB, accounts: !!env.DB });
  }

  // Rate limits run BEFORE any credential check, so guessing is capped whatever the outcome.
  // Routes that check a password or passcode directly get a much tighter limit than everyday feed loading.
  const who = ip(request);
  const LOGIN_ROUTES = ["/check", "/signup", "/login", "/password", "/account/delete"];
  const strict = LOGIN_ROUTES.includes(route);
  if (await limited(strict ? env.LOGIN_LIMIT : env.API_LIMIT, `${strict ? "login" : "api"}:${who}`)) {
    log("rate_limited", { route });
    return text("too many requests", 429, { "Retry-After": "60" });
  }

  // Hand-off token routes (used by watch.html in Safari, which never sees the password or passcode)
  if (route === "/progress") {
    if (!env.DB) return json({ error: "sync off" }, 501);
    const tok = await readToken(env, (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""));
    if (!tok) return text("unauthorised", 401);
    await ensureSchema(env.DB);
    if (!(await env.DB.prepare("SELECT 1 AS ok FROM users WHERE id = ?1").bind(tok.user).first())) return text("unauthorised", 401);
    if (method === "POST") {
      const item = cleanItem(await readBody(request, 1024), tok.v);
      if (!item) return json({ error: "bad item" }, 400);
      await saveItems(env.DB, tok.user, [item], Date.now());
      return json({ ok: true });
    }
    const row = await env.DB.prepare("SELECT t, d, seen FROM progress WHERE user = ?1 AND vid = ?2").bind(tok.user, tok.v).first();
    return json(row || {});
  }

  if (route === "/signup" || route === "/login") {
    if (!env.DB) return json({ error: "accounts off" }, 501);
    await ensureSchema(env.DB);
    const body = await readBody(request, 2048);
    const username = String((body && body.username) || "").trim().toLowerCase();
    const password = String((body && body.password) || "");
    const iter = iterations(env);
    if (route === "/signup") {
      const invitedBy = await checkPasscode(env, String((body && body.passcode) || ""));
      if (!invitedBy) { log("signup_bad_passcode"); return json({ error: "passcode" }, 401); }
      if (!USERNAME_RE.test(username)) return json({ error: "username" }, 400);
      if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) return json({ error: "password" }, 400);
      const id = randomHex(16);
      try {
        await env.DB.prepare("INSERT INTO users (id, username, pw, invited_by, created) VALUES (?1, ?2, ?3, ?4, ?5)")
          .bind(id, username, await hashPassword(password, iter), invitedBy.slice(0, 8), Date.now()).run();
      } catch (e) {
        if (/UNIQUE/i.test(String(e && e.message))) return json({ error: "taken" }, 409);
        throw e;
      }
      log("signup", { invited_by: invitedBy.slice(0, 8) });
      return json({ username }, 200, { "Set-Cookie": await startSession(env.DB, id) });
    }
    // login: same work whether or not the username exists, and one generic error for both
    const row = USERNAME_RE.test(username)
      ? await env.DB.prepare("SELECT id, username, pw FROM users WHERE username = ?1").bind(username).first()
      : null;
    // An unknown username is checked against a dummy hash (never matches) so it costs the same one PBKDF2 run
    const ok = await verifyPassword(password.slice(0, MAX_PASSWORD), row ? row.pw : `pbkdf2$${iter}$${DUMMY_SALT}$${DUMMY_HASH}`);
    if (!row || !ok) { log("login_failed"); return json({ error: "login" }, 401); }
    if (Number(row.pw.split("$")[1]) < iter) {   // work factor was raised since this password was set
      await env.DB.prepare("UPDATE users SET pw = ?2 WHERE id = ?1").bind(row.id, await hashPassword(password, iter)).run();
    }
    return json({ username: row.username }, 200, { "Set-Cookie": await startSession(env.DB, row.id) });
  }

  // Everything below needs a passcode or an account session
  const account = await sessionUser(request, env);
  const passcodeUser = account ? null : await checkPasscode(env, request.headers.get("X-Passcode") || "");
  if (!account && !passcodeUser) {
    log("auth_failed", { route });
    return text("unauthorised", 401);
  }
  const res = await handleAuthed(request, env, url, route, method, account);
  if (account && account.refresh && !res.headers.has("Set-Cookie")) {
    const r = new Response(res.body, res);
    r.headers.set("Set-Cookie", account.refresh);
    return r;
  }
  return res;
}

const accountOnly = () => json({ error: "account required" }, 403);

async function handleAuthed(request, env, url, route, method, account) {
  if (route === "/check") return text("ok");

  if (route === "/feed") {
    const id = url.searchParams.get("id") || "";
    if (!CHANNEL_RE.test(id)) return text("bad id", 400);
    const codes = [];
    // 1. the channel's long-form uploads playlist (UULF...) already leaves Shorts out
    try {
      const res = await upstream(feedUrl(`playlist_id=UULF${id.slice(2)}`), { headers: FEED_HEADERS, cf: FEED_CACHE });
      if (res.ok) return new Response(res.body, { headers: { ...SEC_HEADERS, "Content-Type": "application/xml; charset=utf-8" } });
      codes.push(res.status);
    } catch { codes.push("net"); }
    // 2. fallback: the full channel feed, minus anything in the channel's Shorts playlist (UUSH...)
    if (!codes.some(c => c === 429 || c >= 500)) {   // YouTube is struggling: don't ask again
      try {
        const [all, shorts] = await Promise.all([
          upstream(feedUrl(`channel_id=${id}`), { headers: FEED_HEADERS, cf: FEED_CACHE }),
          upstream(feedUrl(`playlist_id=UUSH${id.slice(2)}`), { headers: FEED_HEADERS, cf: FEED_CACHE }).catch(() => null),
        ]);
        if (all.ok) {
          const shortIds = shorts && shorts.ok ? new Set((await shorts.text()).match(/(?<=<yt:videoId>)[\w-]{11}(?=<\/yt:videoId>)/g) || []) : new Set();
          return new Response(dropEntries(await all.text(), shortIds), { headers: { ...SEC_HEADERS, "Content-Type": "application/xml; charset=utf-8" } });
        }
        codes.push(all.status);
      } catch { codes.push("net"); }
    }
    return text(`upstream failed: ${[...new Set(codes)].join(",")}`, 502);
  }

  if (route === "/resolve") {
    let handle = (url.searchParams.get("handle") || "").trim();
    if (!HANDLE_RE.test(handle)) return json({ error: "bad handle" }, 400);
    if (!handle.startsWith("@")) handle = "@" + handle;
    const d = await scrape(handle);   // HANDLE_RE allows only [@\w.-], so no encoding is needed
    if (!d.id) return json({ error: "not found" }, 404);
    return json({ id: d.id, name: d.name || handle, avatar: d.avatar });
  }

  if (route === "/channel") {
    const id = url.searchParams.get("id") || "";
    if (!CHANNEL_RE.test(id)) return json({ error: "bad id" }, 400);
    const d = await scrape(`channel/${id}`);
    if (!d.name) return json({ error: "not found" }, 404);
    return json({ id, name: d.name, avatar: d.avatar });
  }

  if (route === "/video") {
    const id = url.searchParams.get("id") || "";
    if (!VIDEO_RE.test(id)) return json({ error: "bad id" }, 400);
    const target = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
    const r = await upstream(`https://www.youtube.com/oembed?url=${target}&format=json`, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) return json({ error: "not playable" }, 404);
    const d = await r.json();
    return json({ id, title: String(d.title || ""), author: String(d.author_name || "") });
  }

  if (route === "/me") return account ? json({ username: account.username }) : accountOnly();

  if (route === "/logout") {
    if (!account) return accountOnly();
    const body = await readBody(request, 256).catch(() => ({}));
    if (body && body.all) await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(account.id).run();
    else await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(account.tokenHash).run();
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
  }

  if (route === "/password" || route === "/account/delete") {
    if (!account) return accountOnly();
    const body = await readBody(request, 2048);
    const row = await env.DB.prepare("SELECT pw FROM users WHERE id = ?1").bind(account.id).first();
    const current = String((body && (route === "/password" ? body.current : body.password)) || "").slice(0, MAX_PASSWORD);
    if (!row || !(await verifyPassword(current, row.pw))) { log("reauth_failed", { route }); return json({ error: "login" }, 401); }
    if (route === "/password") {
      const pw = String((body && body.password) || "");
      if (pw.length < MIN_PASSWORD || pw.length > MAX_PASSWORD) return json({ error: "password" }, 400);
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET pw = ?2 WHERE id = ?1").bind(account.id, await hashPassword(pw, iterations(env))),
        env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1 AND token_hash != ?2").bind(account.id, account.tokenHash),
      ]);
      return json({ ok: true });
    }
    await env.DB.batch(["progress", "kv"].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE user = ?1`).bind(account.id))
      .concat([env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(account.id),
        env.DB.prepare("DELETE FROM users WHERE id = ?1").bind(account.id)]));
    log("account_deleted");
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
  }

  if (route === "/handoff") {
    if (!account) return accountOnly();
    const body = await readBody(request, 256);
    if (!VIDEO_RE.test((body && body.v) || "")) return json({ error: "bad id" }, 400);
    return json(await makeToken(env, account.id, body.v));
  }

  if (route === "/sync") {
    if (!account) return accountOnly();
    const user = account.id, now = Date.now();
    if (method === "POST") {
      const body = await readBody(request, 262144);
      const rawItems = Array.isArray(body && body.items) ? body.items : [];
      const rawKv = Array.isArray(body && body.kv) ? body.kv : [];
      if (rawItems.length > MAX_SYNC_ITEMS || rawKv.length > MAX_SYNC_ITEMS) return json({ error: "too many" }, 400);
      const items = rawItems.map(x => cleanItem(x)).filter(Boolean);
      const kv = rawKv.map(cleanKv).filter(Boolean);
      if (items.length) await saveItems(env.DB, user, items, now);
      if (kv.length) await env.DB.batch(kv.map(x => env.DB.prepare(KV_UPSERT).bind(user, x.k, x.v, now)));
      return json({ ok: true, saved: items.length + kv.length, now });
    }
    const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
    await ensureSchema(env.DB);
    const PAGE = 2000;
    const [p, k] = await env.DB.batch([
      env.DB.prepare("SELECT vid AS v, t, d, seen, updated AS u FROM progress WHERE user = ?1 AND updated > ?2 ORDER BY updated LIMIT 2000").bind(user, since),
      env.DB.prepare("SELECT k, v, updated AS u FROM kv WHERE user = ?1 AND updated > ?2 ORDER BY updated LIMIT 2000").bind(user, since),
    ]);
    const items = (p && p.results) || [];
    const kv = ((k && k.results) || []).map(r => ({ k: r.k, v: r.v === null ? null : JSON.parse(r.v), u: r.u }));
    // A full page means there may be more: hand back a cursor just before the earliest page end instead of "now".
    // (One batch is at most MAX_SYNC_ITEMS rows sharing a timestamp, so this always moves forward.)
    const ends = [items, kv].filter(a => a.length === PAGE).map(a => a[a.length - 1].u - 1);
    return json({ now: ends.length ? Math.min(...ends) : now, more: ends.length > 0, items, kv });
  }

  return json({ error: "not found" }, 404);
}
