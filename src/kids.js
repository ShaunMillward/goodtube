// Children's profiles: per-child channels and a daily watch-time budget, enforced here on the server.
//
// A parent (account session) manages profiles, sets a parent PIN, and hands a device to a child. Handing over
// swaps the device's parent session for a child session (src/core.js startChildSession), which can only call
// the /kid routes below. Taking the device back needs the parent PIN (or the account password), checked here.
//
// Time is counted from what the child's player reports while a video is actually playing ("ticks", at most
// 35 seconds each), so pausing, skipping or rewinding never changes how much of the budget is used.

import {
  CHANNEL_RE, VIDEO_RE, MAX_PASSWORD, json, text, randomHex, readBody, iterations, hashPassword, verifyPassword,
  startSession, startChildSession, saveItems, log,
} from "./core.js";
import { fetchChannelFeed, parseFeedEntries, storeFeed, ensureDetails } from "./videos.js";
import { classify } from "../shared.js";

export const COLORS = ["green", "blue", "purple", "orange", "pink", "teal"];
const SESSION_CHOICES = [10, 15, 20, 30, 45, 60];
export const DEFAULT_SETTINGS = { color: "green", weekday: 45, weekend: 90, sessions: [15, 30], longest: 25, skip: false };
const MAX_PROFILES = 20, MAX_CHANNELS = 60, LIST_SIZE = 12, MIN_VIDEO_S = 60;
const PIN_RE = /^\d{4,8}$/, PIN_MAX_FAILS = 10;
const FEED_STALE_MS = 60 * 60 * 1000, FEEDS_PER_CALL = 6;
const NAME_MAX = 30;

const int = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);

/** Validates profile settings from a parent, filling gaps with defaults. */
export function cleanSettings(x = {}) {
  const d = DEFAULT_SETTINGS;
  const sessions = [...new Set((Array.isArray(x.sessions) ? x.sessions : d.sessions).map(Number))]
    .filter(n => SESSION_CHOICES.includes(n)).sort((a, b) => a - b);
  return {
    color: COLORS.includes(x.color) ? x.color : d.color,
    weekday: int(x.weekday, 0, 600, d.weekday),
    weekend: int(x.weekend, 0, 600, d.weekend),
    sessions: sessions.length ? sessions : d.sessions,
    longest: int(x.longest, 5, 180, d.longest),
    skip: !!x.skip,
  };
}
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const cleanName = n => String(n || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, NAME_MAX);
const cleanChannels = list => [...new Set((Array.isArray(list) ? list : []).filter(c => CHANNEL_RE.test(c)))].slice(0, MAX_CHANNELS);

/** The household's calendar day and whether it's a weekend, in its time zone (TIMEZONE, default Europe/London). */
export function dayOf(now, tz = "Europe/London") {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  }).formatToParts(new Date(now)).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, weekend: parts.weekday === "Sat" || parts.weekday === "Sun" };
}

/** Today's budget, use and remaining seconds for a profile. */
export async function todayFor(db, profileId, settings, env, now = Date.now()) {
  const { day, weekend } = dayOf(now, env.TIMEZONE || "Europe/London");
  const s = cleanSettings(settings);
  const [used, extra] = await db.batch([
    db.prepare("SELECT COALESCE(SUM(seconds), 0) AS s FROM watch_log WHERE profile_id = ?1 AND day = ?2").bind(profileId, day),
    db.prepare("SELECT minutes FROM kid_extra WHERE profile_id = ?1 AND day = ?2").bind(profileId, day),
  ]);
  const usedS = Math.round(((used.results || [])[0] || {}).s || 0);
  const budget = ((weekend ? s.weekend : s.weekday) + ((((extra.results || [])[0]) || {}).minutes || 0)) * 60;
  return { day, used: usedS, budget, remaining: Math.max(0, budget - usedS) };
}

async function profilesOf(db, userId) {
  const [p, c] = await db.batch([
    db.prepare("SELECT id, name, settings FROM profiles WHERE user_id = ?1 ORDER BY created").bind(userId),
    db.prepare("SELECT pc.profile_id AS pid, pc.cid AS cid FROM profile_channels pc JOIN profiles p ON p.id = pc.profile_id WHERE p.user_id = ?1").bind(userId),
  ]);
  return (p.results || []).map(r => ({
    id: r.id, name: r.name, settings: cleanSettings(JSON.parse(r.settings)),
    channels: (c.results || []).filter(x => x.pid === r.id).map(x => x.cid),
  }));
}

/** Deletes a profile and everything recorded for it. */
function deleteProfileStatements(db, profileId) {
  return ["profile_channels", "child_sessions", "watch_log", "kid_extra"]
    .map(t => db.prepare(`DELETE FROM ${t} WHERE profile_id = ?1`).bind(profileId))
    .concat([
      db.prepare("DELETE FROM progress WHERE user = ?1").bind(profileId),
      db.prepare("DELETE FROM profiles WHERE id = ?1").bind(profileId),
    ]);
}
/** Statements that remove every child profile and the parent PIN of an account (used when it's deleted). */
export async function deleteChildrenStatements(db, userId) {
  const { results } = await db.prepare("SELECT id FROM profiles WHERE user_id = ?1").bind(userId).all();
  return (results || []).flatMap(r => deleteProfileStatements(db, r.id))
    .concat([db.prepare("DELETE FROM parent_pins WHERE user_id = ?1").bind(userId)]);
}

// ---------- parent routes (account session) ----------

/**
 * /profiles, /profiles/<id>[/handover|/extra|/delete], /pin. `account` is a parent session.
 * Returns a Response, or null if the route isn't one of these.
 */
export async function handleParentKids(request, env, route, method, account) {
  const m = route.match(/^\/profiles(?:\/([0-9a-f]{32})(?:\/(handover|extra|delete))?)?$/);
  if (!m && route !== "/pin") return null;
  const db = env.DB, uid = account.id, now = Date.now();

  if (route === "/pin") {
    const body = await readBody(request, 1024);
    const row = await db.prepare("SELECT pw FROM users WHERE id = ?1").bind(uid).first();
    if (!row || !(await verifyPassword(String(body.password || "").slice(0, MAX_PASSWORD), row.pw))) {
      log("pin_set_failed");
      return json({ error: "login" }, 401);
    }
    if (!PIN_RE.test(String(body.pin || ""))) return json({ error: "pin" }, 400);
    await db.prepare("INSERT INTO parent_pins (user_id, pin, fails) VALUES (?1, ?2, 0) ON CONFLICT (user_id) DO UPDATE SET pin = excluded.pin, fails = 0")
      .bind(uid, await hashPassword(String(body.pin), iterations(env))).run();
    return json({ ok: true });
  }

  const [, pid, action] = m;
  if (!pid) {
    if (method === "GET") {
      const [kids, pin] = await Promise.all([profilesOf(db, uid), db.prepare("SELECT fails FROM parent_pins WHERE user_id = ?1").bind(uid).first()]);
      for (const k of kids) k.today = await todayFor(db, k.id, k.settings, env, now);
      return json({ ready: !!env.YT_API_KEY, hasPin: !!pin, pinLocked: !!pin && pin.fails >= PIN_MAX_FAILS, children: kids });
    }
    // create
    const body = await readBody(request, 16384);
    const name = cleanName(body.name);
    if (!name) return json({ error: "name" }, 400);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM profiles WHERE user_id = ?1").bind(uid).first();
    if (count && count.n >= MAX_PROFILES) return json({ error: "too many" }, 400);
    const id = randomHex(16), channels = cleanChannels(body.channels);
    await db.batch([
      db.prepare("INSERT INTO profiles (id, user_id, name, settings, created) VALUES (?1, ?2, ?3, ?4, ?5)")
        .bind(id, uid, name, JSON.stringify(cleanSettings(body.settings)), now),
      ...channels.map(c => db.prepare("INSERT INTO profile_channels (profile_id, cid) VALUES (?1, ?2)").bind(id, c)),
    ]);
    return json({ id });
  }

  // Everything below acts on one profile, which must belong to this account
  const prof = await db.prepare("SELECT id, name, settings FROM profiles WHERE id = ?1 AND user_id = ?2").bind(pid, uid).first();
  if (!prof) return json({ error: "not found" }, 404);
  if (method !== "POST") return text("method not allowed", 405);

  if (!action) {   // update name, settings and channels
    const body = await readBody(request, 16384);
    const name = cleanName(body.name);
    if (!name) return json({ error: "name" }, 400);
    const channels = cleanChannels(body.channels);
    await db.batch([
      db.prepare("UPDATE profiles SET name = ?2, settings = ?3 WHERE id = ?1").bind(pid, name, JSON.stringify(cleanSettings(body.settings))),
      db.prepare("DELETE FROM profile_channels WHERE profile_id = ?1").bind(pid),
      ...channels.map(c => db.prepare("INSERT INTO profile_channels (profile_id, cid) VALUES (?1, ?2)").bind(pid, c)),
    ]);
    return json({ ok: true });
  }
  if (action === "delete") {
    await db.batch(deleteProfileStatements(db, pid));
    return json({ ok: true });
  }
  if (action === "extra") {   // "Add 15 minutes" for today only
    const body = await readBody(request, 256);
    const minutes = int(body.minutes, 1, 240, 15);
    const { day } = dayOf(now, env.TIMEZONE || "Europe/London");
    await db.prepare("INSERT INTO kid_extra (profile_id, day, minutes) VALUES (?1, ?2, ?3) " +
      "ON CONFLICT (profile_id, day) DO UPDATE SET minutes = MIN(minutes + excluded.minutes, 600)").bind(pid, day, minutes).run();
    return json({ today: await todayFor(db, pid, JSON.parse(prof.settings), env, now) });
  }
  // handover: this device becomes the child's. Needs a PIN so it can be taken back.
  const pin = await db.prepare("SELECT fails FROM parent_pins WHERE user_id = ?1").bind(uid).first();
  if (!pin) return json({ error: "no pin" }, 409);
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(account.tokenHash).run();
  log("handover");
  return json({ child: { id: pid, name: prof.name } }, 200, { "Set-Cookie": await startChildSession(db, uid, pid, now) });
}

// ---------- child routes (child session) ----------

/** Everything a child's device may call. Anything else is refused. */
export async function handleChild(request, env, url, route, method, account) {
  const db = env.DB, kid = account.child, now = Date.now();
  const settings = cleanSettings(kid.settings);

  if (route === "/check") return text("ok");
  if (route === "/me") return json({ child: { name: kid.name } });

  if (route === "/kid/state") {
    const today = await todayFor(db, kid.id, settings, env, now);
    const { results } = await db.prepare(
      "SELECT w.vid AS vid, w.seconds AS seconds, COALESCE(v.title, '') AS title FROM watch_log w " +
      "LEFT JOIN channel_videos v ON v.vid = w.vid WHERE w.profile_id = ?1 AND w.day = ?2 ORDER BY w.rowid",
    ).bind(kid.id, today.day).all();
    return json({
      child: { name: kid.name, color: settings.color, sessions: settings.sessions, skip: settings.skip, longest: settings.longest },
      ready: !!env.YT_API_KEY,
      today,
      watched: (results || []).map(r => ({ id: r.vid, title: r.title, seconds: Math.round(r.seconds) })),
    });
  }

  if (route === "/kid/videos") {
    if (!env.YT_API_KEY) return json({ error: "setup", items: [] }, 503);
    const today = await todayFor(db, kid.id, settings, env, now);
    const fits = Math.min(today.remaining, int(url.searchParams.get("fits"), 0, 86400, today.remaining));
    await refreshFeeds(env, kid.id, now);
    const items = await fittingVideos(env, kid.id, settings, fits, now);
    return json({ fits, today, items });
  }

  if (route === "/kid/tick" && method === "POST") {
    const body = await readBody(request, 1024);
    const played = int(body.played, 0, 35, 0);
    const v = VIDEO_RE.test(body.v || "") ? body.v : null;
    const { day } = dayOf(now, env.TIMEZONE || "Europe/London");
    const writes = [];
    if (v && played > 0) {
      writes.push(db.prepare("INSERT INTO watch_log (profile_id, day, vid, seconds) VALUES (?1, ?2, ?3, ?4) " +
        "ON CONFLICT (profile_id, day, vid) DO UPDATE SET seconds = seconds + excluded.seconds").bind(kid.id, day, v, played));
    }
    if (writes.length) await db.batch(writes);
    // Progress, so part-watched videos resume and finished ones drop off the list
    const pos = Number(body.pos), dur = Number(body.dur);
    if (v && Number.isFinite(pos) && Number.isFinite(dur) && dur > 0 && pos >= 0 && pos <= dur + 5) {
      const kind = classify(pos, dur);
      if (kind) await saveItems(db, kid.id, [{ v, t: kind === "seen" ? 0 : Math.round(pos), d: Math.round(dur), seen: kind === "seen" ? 1 : 0 }], now);
    }
    return json({ today: await todayFor(db, kid.id, settings, env, now) });
  }

  if (route === "/kid/exit" && method === "POST") {
    const body = await readBody(request, 1024);
    const pinRow = await db.prepare("SELECT pin, fails FROM parent_pins WHERE user_id = ?1").bind(account.id).first();
    let ok = false;
    if (body.password) {   // the account password always works, and clears a PIN lockout
      const u = await db.prepare("SELECT pw FROM users WHERE id = ?1").bind(account.id).first();
      ok = !!u && await verifyPassword(String(body.password).slice(0, MAX_PASSWORD), u.pw);
    } else if (pinRow && pinRow.fails >= PIN_MAX_FAILS) {
      return json({ error: "locked" }, 423);
    } else if (pinRow && PIN_RE.test(String(body.pin || ""))) {
      ok = await verifyPassword(String(body.pin), pinRow.pin);
    }
    if (!ok) {
      if (pinRow && !body.password) await db.prepare("UPDATE parent_pins SET fails = fails + 1 WHERE user_id = ?1").bind(account.id).run();
      log("kid_exit_failed");
      return json({ error: "pin" }, 401);
    }
    await db.batch([
      db.prepare("DELETE FROM child_sessions WHERE token_hash = ?1").bind(account.tokenHash),
      db.prepare("UPDATE parent_pins SET fails = 0 WHERE user_id = ?1").bind(account.id),
    ]);
    return json({ username: account.username }, 200, { "Set-Cookie": await startSession(db, account.id, now) });
  }

  return json({ error: "not allowed on a child's device" }, 403);
}

/** Reads the feeds of a few of the child's channels that haven't been read in the last hour. */
async function refreshFeeds(env, profileId, now) {
  const { results } = await env.DB.prepare(
    "SELECT pc.cid AS cid, COALESCE(f.fetched, 0) AS fetched FROM profile_channels pc " +
    "LEFT JOIN channel_feeds f ON f.cid = pc.cid WHERE pc.profile_id = ?1 ORDER BY fetched",
  ).bind(profileId).all();
  const stale = (results || []).filter(r => now - r.fetched > FEED_STALE_MS).slice(0, FEEDS_PER_CALL);
  await Promise.all(stale.map(async r => {
    const feed = await fetchChannelFeed(r.cid);
    if (feed.xml) await storeFeed(env.DB, r.cid, parseFeedEntries(feed.xml), now);
  }));
}

/**
 * Up to 12 videos from the child's channels that fit in `fits` seconds: part-watched first (resuming where they
 * stopped), then newest. Leaves out finished videos, age-restricted ones, anything under a minute (Shorts) or
 * longer than the child's longest-video setting, and anything YouTube couldn't describe.
 */
export async function fittingVideos(env, profileId, settings, fits, now = Date.now()) {
  const { results } = await env.DB.prepare(
    "SELECT cv.vid AS vid, cv.title AS title, cv.author AS author, cv.published AS published, " +
    "m.dur AS dur, m.age AS age, m.fetched AS mf, p.t AS t, p.seen AS seen, p.updated AS pu " +
    "FROM channel_videos cv JOIN profile_channels pc ON pc.cid = cv.cid AND pc.profile_id = ?1 " +
    "LEFT JOIN video_meta m ON m.vid = cv.vid LEFT JOIN progress p ON p.user = ?1 AND p.vid = cv.vid " +
    "ORDER BY cv.published DESC LIMIT 300",
  ).bind(profileId).all();
  const rows = results || [];
  const missing = rows.filter(r => r.mf == null).map(r => r.vid);
  if (missing.length) {
    const got = await ensureDetails(env, missing, now);
    for (const r of rows) if (got.has(r.vid)) { const d = got.get(r.vid); r.dur = d.live ? 0 : d.dur; r.age = d.age; }
  }
  const maxLen = cleanSettings(settings).longest * 60;
  return rows
    .filter(r => r.dur >= MIN_VIDEO_S && !r.age && !r.seen && r.dur <= maxLen)
    .map(r => ({ id: r.vid, title: r.title, author: r.author, published: r.published, dur: r.dur, t: r.t >= 15 ? r.t : 0, pu: r.pu || 0 }))
    .filter(r => r.dur - r.t <= fits)
    .sort((a, b) => (b.t > 0) - (a.t > 0) || (a.t > 0 ? b.pu - a.pu : 0) || (b.published > a.published ? 1 : b.published < a.published ? -1 : 0))
    .slice(0, LIST_SIZE)
    .map(r => ({ id: r.id, title: r.title, author: r.author, published: r.published, dur: r.dur, t: r.t }));
}
