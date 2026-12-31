// GoodTube: one Cloudflare Worker that serves the static site AND the API.
//
// Settings > Variables and Secrets (in the Cloudflare dashboard):
//   PASSCODES   (Secret)  comma-separated passcodes, e.g.  alice-long-phrase,bob-long-phrase
//   ADMINS      (Variable, optional)  comma-separated usernames who can see and remove other accounts
//   LIVE_HOST   (optional) hostname of your real site, e.g.  goodtube.example.com
//               Any other address (previews, workers.dev) shows a BETA tag.
//   WATCH_URL   (optional) full address of watch.html if you host it somewhere other than the app's own
//               address. Normally leave it unset: the iPhone "Open in Safari" button uses /watch.html.
//
//   YT_API_KEY  (Secret, needed for children's profiles) YouTube Data API key, used to look up video lengths.
//   TIMEZONE    (optional) the household's time zone for "today" in children's budgets. Default Europe/London.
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
//   GET  /api/config            public   {"liveHost","watchUrl","sync","accounts","kids"}
//   GET  /api/check             any      "ok" if the passcode or session is valid
//   GET  /api/desc?id=VIDEO      any      a video's description (cached a day; YT_API_KEY)
//   GET  /api/feed?id=UC...     any      channel's long-form videos feed (XML; X-Feed says saved/youtube/api/old)
//   GET  /api/resolve?handle=@n any      {"id","name","avatar"}
//   GET  /api/channel?id=UC...  any      {"id","name","avatar"}
//   GET  /api/video?id=VIDEOID  any      {"id","title","author"}
//   POST /api/signup            public*  {"passcode","username","password"} -> session   (*needs a valid passcode)
//   POST /api/login             public   {"username","password"} -> session
//   POST /api/logout            acct     {"all"?: true} ends this session (or every session)
//   GET  /api/me                acct     {"username"}
//   POST /api/password          acct     {"current","password"} -> other sessions and children's devices are signed out, PIN cleared
//   POST /api/account/delete    acct     {"password"} deletes the account and all its data
//   GET  /api/sync?since=MS     acct     {"now","more","items":[{v,t,d,seen,u}],"kv":[{k,v,u}]}
//   POST /api/sync              acct     {"items":[{v,t,d,seen}],"kv":[{k,v}]}
//   POST /api/handoff           any      {"v"} -> {"token","exp"}   short-lived token watch.html needs to play
//   GET  /api/lengths?ids=a,b   any      {"lengths":{id:seconds},"pending":[ids]} for up to 50 videos seen in a feed (mindful mode; needs YT_API_KEY)
//   POST /api/progress          token    {"t","d","seen"}  (Authorization: Bearer <token>)
//   GET  /api/admin/users       admin    who has an account (admins are the usernames in ADMINS; see src/admin.js)
//   POST /api/admin/delete      admin    {"username","password"} removes someone's account
//   GET  /api/progress          token    {"t","d","seen"} for the token's video
//
// Children's profiles (src/kids.js). "parent" = account session; "child" = a device handed to a child:
//   GET  /api/profiles                     parent  {"ready","hasPin","pinLocked","children":[{id,name,settings,channels,today,asks}]}
//   POST /api/profiles                     parent  {"name","settings","channels"} -> {"id"}
//   POST /api/profiles/<id>                parent  update name, settings, channels
//   POST /api/profiles/<id>/delete         parent  delete the profile and its history
//   POST /api/profiles/<id>/extra          parent  {"minutes"} extra time today (also undoes End now)
//   POST /api/profiles/<id>/end            parent  End now: no more watching today
//   GET  /api/profiles/<id>/history        parent  the last 7 days: per video, time played, how far, skips
//   POST /api/profiles/<id>/hide           parent  {"v","hidden"} hide a video from this child (or show it again)
//   POST /api/profiles/<id>/answer         parent  {"id","answer":"yes"|"no"} answer a request for more time
//   GET  /api/asks                         parent  open requests for more time, today
//   POST /api/profiles/<id>/handover       parent  this device becomes the child's (needs a parent PIN)
//   POST /api/pin                          parent  {"password","pin"} set the parent PIN
//   GET  /api/kid/state                    child   name, settings, today's budget and what was watched
//   GET  /api/kid/videos?fits=SECONDS      child   up to 12 videos that fit
//   POST /api/kid/tick                     child   {"v","played","pos","dur","skipped"} every 30s of playing
//   POST /api/kid/ask                      child   {"minutes"} ask a parent for more time today
//   POST /api/kid/exit                     child   {"pin"} or {"password"} -> the device is the parent's again
// A child's device can call only /check, /me and /kid/*.
// Everything else is served from the static files (wrangler.jsonc: assets).

import { BadRequest, CHANNEL_RE, DUMMY_HASH, DUMMY_SALT, HANDLE_RE, KV_UPSERT, MAX_PASSWORD, MAX_SYNC_ITEMS, MIN_PASSWORD, SEC_HEADERS, USERNAME_RE, VIDEO_RE, checkPasscode, cleanItem, cleanKv, ensureSchema, hashPassword, ip, iterations, json, limited, log, makeToken, randomHex, readBody, readToken, saveItems, sessionCookie, sessionUser, startSession, text, verifyPassword } from "./src/core.js";
import { scrape, upstream } from "./src/youtube.js";
import { handleAdmin, isAdminName } from "./src/admin.js";
import { channelFeed, lengthsFor, storeFeed, descriptionFor } from "./src/videos.js";
import { handleParentKids, handleChild, deleteChildrenStatements } from "./src/kids.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);   // safety net
    try {
      return await handleApi(request, env, url, ctx);
    } catch (e) {
      if (e instanceof BadRequest || e instanceof SyntaxError) return json({ error: "bad request" }, 400);
      log("api_error", { path: url.pathname, error: String(e && e.message || e).slice(0, 200) });
      return json({ error: "server error" }, 500);
    }
  },
};

const MAX_KV_ROWS = 2000, MAX_PROGRESS_ROWS = 50000;
const POSTS = ["/sync", "/handoff", "/progress", "/signup", "/login", "/logout", "/password", "/account/delete", "/pin", "/kid/tick", "/kid/ask", "/kid/exit", "/admin/delete"];
const POST_RE = /^\/profiles(\/[0-9a-f]{32}(\/(handover|extra|end|hide|answer|delete))?)?$/;

async function handleApi(request, env, url, ctx) {
  const route = url.pathname.slice(4);   // "/api/feed" -> "/feed"
  const method = request.method;
  if (!(method === "GET" || method === "HEAD" || (method === "POST" && (POSTS.includes(route) || POST_RE.test(route))))) {
    return text("method not allowed", 405);
  }

  if (route === "/config") {
    return json({ liveHost: env.LIVE_HOST || "", watchUrl: env.WATCH_URL || "", sync: !!env.DB, accounts: !!env.DB, kids: !!(env.DB && env.YT_API_KEY) });
  }

  // Rate limits run BEFORE any credential check, so guessing is capped whatever the outcome.
  // Routes that check a password or passcode directly get a much tighter limit than everyday feed loading.
  const who = ip(request);
  const LOGIN_ROUTES = ["/check", "/signup", "/login", "/password", "/account/delete", "/pin", "/kid/exit", "/admin/delete"];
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
    // A passcode user's token lets the page play the video, but there's no account to save progress to
    if (tok.user === "pc") return json(method === "POST" ? { ok: true, saved: false } : {});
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
      // Names in ADMINS can't be claimed by signing up: create the account first, then add its name
      if (isAdminName(env, username)) { log("signup_admin_name"); return json({ error: "taken" }, 409); }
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
    await env.DB.batch(["sessions", "child_sessions"].map(t =>
      env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?1 AND expires < ?2`).bind(row.id, Date.now())));   // tidy up expired ones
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
    // A wrong passcode on an everyday route also counts against the strict limit, so passcodes can't be
    // guessed at the looser everyday rate (login routes were already counted above)
    if (!strict && request.headers.get("X-Passcode") && await limited(env.LOGIN_LIMIT, `login:${who}`)) {
      return text("too many requests", 429, { "Retry-After": "60" });
    }
    return text("unauthorised", 401);
  }
  const res = account && account.child
    ? await handleChild(request, env, url, route, method, account)   // a child's device: only its own routes
    : await handleAuthed(request, env, url, route, method, account, ctx);
  if (account && account.refresh && !res.headers.has("Set-Cookie")) {
    const r = new Response(res.body, res);
    r.headers.set("Set-Cookie", account.refresh);
    return r;
  }
  return res;
}

const accountOnly = () => json({ error: "account required" }, 403);

/** Everything that removes an account: its children, progress, synced settings, sessions and the user row. */
async function deleteAccountStatements(db, userId) {
  return (await deleteChildrenStatements(db, userId))
    .concat(["progress", "kv"].map(t => db.prepare(`DELETE FROM ${t} WHERE user = ?1`).bind(userId)))
    .concat([db.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(userId),
      db.prepare("DELETE FROM users WHERE id = ?1").bind(userId)]);
}

async function handleAuthed(request, env, url, route, method, account, ctx) {
  if (route === "/check") return text("ok");

  if (route.startsWith("/profiles") || route === "/pin" || route === "/asks") {
    if (!account) return accountOnly();
    return (await handleParentKids(request, env, route, method, account, ctx)) || json({ error: "not found" }, 404);
  }
  if (route.startsWith("/kid/")) return json({ error: "for children's devices" }, 403);
  if (route.startsWith("/admin/")) return account ? handleAdmin(request, env, route, method, account, deleteAccountStatements) : json({ error: "not found" }, 404);

  if (route === "/feed") {
    const id = url.searchParams.get("id") || "";
    if (!CHANNEL_RE.test(id)) return text("bad id", 400);
    const feed = await channelFeed(env, id);
    if (!feed.xml) return text(`upstream failed: ${[...new Set(feed.codes)].join(",")}`, 502);
    // Keep the shared video store fresh for children's lists and other devices, without delaying this response
    if (feed.store && env.DB && ctx && ctx.waitUntil) {
      ctx.waitUntil(storeFeed(env.DB, id, feed.entries).catch(e => log("store_feed_error", { error: String(e.message).slice(0, 100) })));
    }
    // "old" tells the app these are the last saved videos because YouTube couldn't be reached
    return new Response(feed.xml, { headers: { ...SEC_HEADERS, "Content-Type": "application/xml; charset=utf-8", "X-Feed": feed.source } });
  }

  if (route === "/resolve") {
    let handle = (url.searchParams.get("handle") || "").trim();
    if (!HANDLE_RE.test(handle)) return json({ error: "bad handle" }, 400);
    if (!handle.startsWith("@")) handle = "@" + handle;
    const d = await scrape(handle);   // HANDLE_RE allows only [@\w.-], so no encoding is needed
    if (d.failed) return json({ error: "upstream" }, 502);
    if (!d.id) return json({ error: "not found" }, 404);
    return json({ id: d.id, name: d.name || handle, avatar: d.avatar });
  }

  if (route === "/channel") {
    const id = url.searchParams.get("id") || "";
    if (!CHANNEL_RE.test(id)) return json({ error: "bad id" }, 400);
    const d = await scrape(`channel/${id}`);
    if (d.failed) return json({ error: "upstream" }, 502);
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
    // Everywhere includes devices handed to children
    if (body && body.all) await env.DB.batch(["sessions", "child_sessions"].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?1`).bind(account.id)));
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
        // A new password also signs out children's devices and clears the parent PIN, so someone who knew the
        // old password can't keep a way back in through a handed-over device
        env.DB.prepare("DELETE FROM child_sessions WHERE user_id = ?1").bind(account.id),
        env.DB.prepare("DELETE FROM parent_pins WHERE user_id = ?1").bind(account.id),
      ]);
      return json({ ok: true, pinCleared: true });
    }
    await env.DB.batch(await deleteAccountStatements(env.DB, account.id));
    log("account_deleted");
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
  }

  if (route === "/lengths") {   // video lengths for mindful mode
    if (!env.DB || !env.YT_API_KEY) return json({ error: "setup" }, 503);
    const ids = (url.searchParams.get("ids") || "").split(",").filter(id => VIDEO_RE.test(id));
    if (!ids.length || ids.length > 50) return json({ error: "ids" }, 400);
    await ensureSchema(env.DB);
    return json(await lengthsFor(env, ids));
  }

  if (route === "/desc") {   // a video's description, for its links and timestamps (your player only)
    if (!env.DB || !env.YT_API_KEY) return json({ error: "setup" }, 503);
    const id = url.searchParams.get("id") || "";
    if (!VIDEO_RE.test(id)) return json({ error: "bad id" }, 400);
    await ensureSchema(env.DB);
    const r = await descriptionFor(env, id);
    return r.error ? json(r, 502) : json(r);
  }

  if (route === "/handoff") {
    // Accounts get a token that saves progress; passcode users get one that only lets the page play
    const body = await readBody(request, 256);
    if (!VIDEO_RE.test((body && body.v) || "")) return json({ error: "bad id" }, 400);
    return json(await makeToken(env, account ? account.id : "pc", body.v));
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
      // A ceiling on what one account can store, far above real use; deletions are always allowed
      if (items.length || kv.some(x => x.v !== null)) {
        const n = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM kv WHERE user = ?1) AS k, (SELECT COUNT(*) FROM progress WHERE user = ?1) AS p").bind(user).first();
        if ((kv.some(x => x.v !== null) && n.k >= MAX_KV_ROWS) || (items.length && n.p >= MAX_PROGRESS_ROWS)) {
          log("sync_full");
          return json({ error: "storage full" }, 413);
        }
      }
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
