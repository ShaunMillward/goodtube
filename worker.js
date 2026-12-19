// GoodTube: one Cloudflare Worker that serves the static site AND the API.
//
// Settings > Variables and Secrets (in the Cloudflare dashboard):
//   PASSCODES   (Secret)  comma-separated passcodes, e.g.  alice-long-phrase,bob-long-phrase
//   LIVE_HOST   (optional) hostname of your real site, e.g.  goodtube.example.com
//               Any other address (previews, workers.dev) shows a BETA tag.
//   WATCH_URL   (optional) full address of watch.html if you host it somewhere other than the app's own
//               address. Normally leave it unset: the iPhone "Open in Safari" button uses /watch.html.
//
// Bindings (wrangler.jsonc):
//   DB          D1 database for progress sync (optional: without it, sync is switched off and the app
//               keeps progress on each device only).
//   API_LIMIT, LOGIN_LIMIT   rate limiters (optional: without them, no rate limiting).
//
// Routes (all under /api; "auth" = X-Passcode header):
//   GET  /api/config            public   {"liveHost","watchUrl","sync"}
//   GET  /api/check             auth     "ok" if the passcode is valid
//   GET  /api/feed?id=UC...     auth     channel's long-form videos feed (XML)
//   GET  /api/resolve?handle=@n auth     {"id","name","avatar"}
//   GET  /api/channel?id=UC...  auth     {"id","name","avatar"}
//   GET  /api/video?id=VIDEOID  auth     {"id","title","author"}
//   GET  /api/sync?since=MS     auth     {"now","items":[{v,t,d,seen,u}]}  progress changed since MS
//   POST /api/sync              auth     body {"items":[{v,t,d,seen}]}    save progress
//   POST /api/handoff           auth     body {"v"}  -> {"token","exp"}   short-lived token for watch.html
//   POST /api/progress          token    body {"t","d","seen"}  (Authorization: Bearer <token>)
//   GET  /api/progress          token    {"t","d","seen"} for the token's video
// Everything else is served from the static files (wrangler.jsonc: assets).

export const CHANNEL_RE = /^UC[\w-]{22}$/;
export const VIDEO_RE = /^[\w-]{11}$/;
export const HANDLE_RE = /^@?[\w.-]{3,40}$/;
const UPSTREAM_TIMEOUT_MS = 8000;
const HANDOFF_TTL_S = 12 * 3600;
const MAX_SYNC_ITEMS = 200;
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

// HMAC key for hand-off tokens, derived from the passcode secret so there is nothing extra to set up.
// Changing PASSCODES invalidates every outstanding token, which is what you want when revoking someone.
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
    const unb64 = x => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
    const body = new TextDecoder().decode(unb64(b));
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64(s), enc.encode(body));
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
// Keep in step with migrations/0001_progress.sql.
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS progress (user TEXT NOT NULL, vid TEXT NOT NULL, t REAL NOT NULL DEFAULT 0, " +
    "d REAL NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, PRIMARY KEY (user, vid))",
  ).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS progress_user_updated ON progress (user, updated)").run();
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

async function readBody(request, maxBytes = 32768) {
  const raw = await request.text();
  if (raw.length > maxBytes) throw new Error("too large");
  return JSON.parse(raw);
}

// ---------- request handling ----------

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
      log("api_error", { path: url.pathname, error: String(e && e.message || e).slice(0, 200) });
      return json({ error: "server error" }, 500);
    }
  },
};

async function handleApi(request, env, url) {
  const route = url.pathname.slice(4);   // "/api/feed" -> "/feed"
  const method = request.method;
  const POSTS = ["/sync", "/handoff", "/progress"];
  if (!(method === "GET" || method === "HEAD" || (method === "POST" && POSTS.includes(route)))) {
    return text("method not allowed", 405);
  }

  if (route === "/config") return json({ liveHost: env.LIVE_HOST || "", watchUrl: env.WATCH_URL || "", sync: !!env.DB });

  // Rate limits run BEFORE the passcode check, so guessing is capped whatever the outcome.
  // /check is the login route and gets a much tighter limit than everyday feed loading.
  const who = ip(request);
  if (await limited(route === "/check" ? env.LOGIN_LIMIT : env.API_LIMIT, `${route === "/check" ? "login" : "api"}:${who}`)) {
    log("rate_limited", { route });
    return text("too many requests", 429, { "Retry-After": "60" });
  }

  // Hand-off token routes (used by watch.html in Safari, which never sees the passcode)
  if (route === "/progress") {
    if (!env.DB) return json({ error: "sync off" }, 501);
    const tok = await readToken(env, (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""));
    if (!tok) return text("unauthorised", 401);
    if (method === "POST") {
      const item = cleanItem(await readBody(request, 1024), tok.v);
      if (!item) return json({ error: "bad item" }, 400);
      await saveItems(env.DB, tok.user, [item], Date.now());
      return json({ ok: true });
    }
    await ensureSchema(env.DB);
    const row = await env.DB.prepare("SELECT t, d, seen FROM progress WHERE user = ?1 AND vid = ?2").bind(tok.user, tok.v).first();
    return json(row || {});
  }

  const user = await checkPasscode(env, request.headers.get("X-Passcode") || "");
  if (!user) {
    log("auth_failed", { route });
    return text("unauthorised", 401);
  }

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

  if (route === "/handoff") {
    if (!env.DB) return json({ error: "sync off" }, 501);
    const body = await readBody(request, 256);
    if (!VIDEO_RE.test((body && body.v) || "")) return json({ error: "bad id" }, 400);
    return json(await makeToken(env, user, body.v));
  }

  if (route === "/sync") {
    if (!env.DB) return json({ error: "sync off" }, 501);
    const now = Date.now();
    if (method === "POST") {
      const body = await readBody(request);
      const raw = Array.isArray(body && body.items) ? body.items : null;
      if (!raw || raw.length > MAX_SYNC_ITEMS) return json({ error: "bad items" }, 400);
      const items = raw.map(x => cleanItem(x)).filter(Boolean);
      if (items.length) await saveItems(env.DB, user, items, now);
      return json({ ok: true, saved: items.length, now });
    }
    const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
    await ensureSchema(env.DB);
    const { results } = await env.DB.prepare(
      "SELECT vid AS v, t, d, seen, updated AS u FROM progress WHERE user = ?1 AND updated > ?2 ORDER BY updated LIMIT 2000",
    ).bind(user, since).all();
    const rows = results || [];
    // A full page means there may be more: hand back a cursor just before the last row instead of "now".
    // (One batch is at most MAX_SYNC_ITEMS rows sharing a timestamp, so this always moves forward.)
    return json({ now: rows.length === 2000 ? rows[rows.length - 1].u - 1 : now, more: rows.length === 2000, items: rows });
  }

  return json({ error: "not found" }, 404);
}
