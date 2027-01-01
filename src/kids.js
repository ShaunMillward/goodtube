// Children's profiles: per-child channels and a daily watch-time budget, enforced here on the server.
//
// A parent (account session) manages profiles, sets a parent PIN, and hands a device to a child. Handing over
// swaps the device's parent session for a child session (src/core.js startChildSession), which can only call
// the /kid routes below. Taking the device back needs the parent PIN (or the account password), checked here.
//
// Time is counted from what the child's player reports while a video is actually playing ("ticks", at most
// 35 seconds each), so pausing, skipping or rewinding never changes how much of the budget is used.
//
// On top of the daily budget a parent can set watching hours, end today early ("End now"), hide single videos,
// see what each child watched, and answer a child's request for more time.

import {
  CHANNEL_RE, VIDEO_RE, MAX_PASSWORD, json, text, randomHex, readBody, iterations, hashPassword, verifyPassword,
  startSession, startChildSession, saveItems, log,
} from "./core.js";
import { channelFeed, storeFeed, ensureDetails, descriptionFor } from "./videos.js";
import { classify, MIN_PROGRESS_S, chaptersFrom } from "../shared.js";

export const COLORS = ["green", "blue", "purple", "orange", "pink", "teal"];
const SESSION_CHOICES = [10, 15, 20, 30, 45, 60];
// hours: null (any time), or {weekday: [from, to], weekend: [from, to]} in minutes after midnight
export const DEFAULT_SETTINGS = { color: "green", weekday: 45, weekend: 90, sessions: [15, 30], longest: 25, skip: false, hours: null };
const MAX_PROFILES = 20, MAX_CHANNELS = 60, LIST_SIZE = 12, MIN_VIDEO_S = 60;
const ASKS_PER_DAY = 3, HISTORY_DAYS = 7, WARM_FEEDS = 10;
const PIN_RE = /^\d{4,8}$/, PIN_MAX_FAILS = 10;
const FEED_STALE_MS = 60 * 60 * 1000, FEEDS_PER_CALL = 6;
const NAME_MAX = 30;

const int = (v, lo, hi, d) => (v !== null && v !== "" && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
/** A [from, to] span in minutes after midnight, or null if it isn't a sensible one. */
const cleanSpan = x => {
  if (!Array.isArray(x)) return null;
  const from = int(x[0], 0, 1440, null), to = int(x[1], 0, 1440, null);
  return from !== null && to !== null && from < to ? [from, to] : null;
};
function cleanHours(h) {
  if (!h || typeof h !== "object") return null;
  const weekday = cleanSpan(h.weekday), weekend = cleanSpan(h.weekend);
  return weekday && weekend ? { weekday, weekend } : null;
}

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
    hours: cleanHours(x.hours),
  };
}
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const cleanName = n => String(n || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, NAME_MAX);
const cleanChannels = list => [...new Set((Array.isArray(list) ? list : []).filter(c => CHANNEL_RE.test(c)))].slice(0, MAX_CHANNELS);

/**
 * The household's calendar day, whether it's a weekend, and the time of day in seconds, in its time zone
 * (TIMEZONE, default Europe/London).
 */
export function dayOf(now, tz = "Europe/London") {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(now)).map(p => [p.type, p.value]));
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    weekend: parts.weekday === "Sat" || parts.weekday === "Sun",
    secs: (Number(parts.hour) % 24) * 3600 + Number(parts.minute) * 60 + Number(parts.second),
  };
}

/**
 * Today's budget, use and remaining seconds for a profile. `remaining` is what the child can watch right now:
 * 0 if a parent ended today early ("ended") or it's outside the watching hours ("early"/"late"), and never
 * more than the time until the watching hours end. `opens`/`closes` are minutes after midnight.
 */
export async function todayFor(db, profileId, settings, env, now = Date.now()) {
  const { day, weekend, secs } = dayOf(now, env.TIMEZONE || "Europe/London");
  const s = cleanSettings(settings);
  const [used, extra, ended] = await db.batch([
    db.prepare("SELECT COALESCE(SUM(seconds), 0) AS s FROM watch_log WHERE profile_id = ?1 AND day = ?2").bind(profileId, day),
    db.prepare("SELECT minutes FROM kid_extra WHERE profile_id = ?1 AND day = ?2").bind(profileId, day),
    db.prepare("SELECT 1 AS x FROM kid_end WHERE profile_id = ?1 AND day = ?2").bind(profileId, day),
  ]);
  const usedS = Math.round(((used.results || [])[0] || {}).s || 0);
  const budget = ((weekend ? s.weekend : s.weekday) + ((((extra.results || [])[0]) || {}).minutes || 0)) * 60;
  const out = { day, weekend, used: usedS, budget, remaining: Math.max(0, budget - usedS), reason: null, opens: null, closes: null };
  if ((ended.results || []).length) return { ...out, remaining: 0, reason: "ended" };
  if (s.hours) {
    const [from, to] = weekend ? s.hours.weekend : s.hours.weekday;
    if (secs < from * 60) return { ...out, remaining: 0, reason: "early", opens: from, closes: to };
    if (secs >= to * 60) return { ...out, remaining: 0, reason: "late", closes: to };
    out.remaining = Math.min(out.remaining, to * 60 - secs);
    out.closes = to;
  }
  return out;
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
  return ["profile_channels", "child_sessions", "watch_log", "watch_detail", "kid_extra", "kid_end", "kid_hidden", "kid_asks"]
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

/** Adds minutes for today (capped at 600 extra) and lifts End now. */
const addTime = (db, pid, day, minutes) => [
  db.prepare("INSERT INTO kid_extra (profile_id, day, minutes) VALUES (?1, ?2, ?3) " +
    "ON CONFLICT (profile_id, day) DO UPDATE SET minutes = MIN(minutes + excluded.minutes, 600)").bind(pid, day, minutes),
  db.prepare("DELETE FROM kid_end WHERE profile_id = ?1 AND day = ?2").bind(pid, day),
];

/**
 * What a child watched over the last week, newest day first: per video, seconds actually played, how far it
 * got, the video's length and any time skipped ahead. Plus the videos a parent has hidden.
 */
export async function historyFor(env, pid, now = Date.now()) {
  const tz = env.TIMEZONE || "Europe/London";
  const since = dayOf(now - (HISTORY_DAYS - 1) * 86400000, tz).day;
  const [rows, hidden] = await env.DB.batch([
    env.DB.prepare(
      "SELECT w.day AS day, w.vid AS vid, w.seconds AS seconds, COALESCE(d.skipped, 0) AS skipped, " +
      "COALESCE(d.reached, 0) AS reached, COALESCE(NULLIF(d.dur, 0), m.dur, 0) AS dur, " +
      "COALESCE(v.title, '') AS title, COALESCE(v.author, '') AS author, h.vid IS NOT NULL AS hidden, " +
      // Not from any of the child's channels (their device played something it wasn't offered)
      "NOT EXISTS (SELECT 1 FROM channel_videos cv JOIN profile_channels pc ON pc.cid = cv.cid AND pc.profile_id = w.profile_id WHERE cv.vid = w.vid) AS offList " +
      "FROM watch_log w LEFT JOIN watch_detail d ON d.profile_id = w.profile_id AND d.day = w.day AND d.vid = w.vid " +
      "LEFT JOIN video_meta m ON m.vid = w.vid LEFT JOIN channel_videos v ON v.vid = w.vid " +
      "LEFT JOIN kid_hidden h ON h.profile_id = w.profile_id AND h.vid = w.vid " +
      "WHERE w.profile_id = ?1 AND w.day >= ?2 ORDER BY w.day DESC, w.rowid",
    ).bind(pid, since),
    env.DB.prepare("SELECT h.vid AS vid, COALESCE(v.title, '') AS title FROM kid_hidden h LEFT JOIN channel_videos v ON v.vid = h.vid WHERE h.profile_id = ?1")
      .bind(pid),
  ]);
  const days = [];
  for (const r of rows.results || []) {
    let d = days[days.length - 1];
    if (!d || d.day !== r.day) { d = { day: r.day, seconds: 0, videos: [] }; days.push(d); }
    const seconds = Math.round(r.seconds);
    d.seconds += seconds;
    d.videos.push({ id: r.vid, title: r.title, author: r.author, seconds, reached: r.reached, dur: r.dur, skipped: r.skipped, hidden: !!r.hidden, offList: !!r.offList });
  }
  return { days, hidden: (hidden.results || []).map(r => ({ id: r.vid, title: r.title })) };
}

/**
 * Gets a child's channels ready to watch after a parent saves the profile, so the first list isn't short:
 * reads the feeds that are out of date and looks up the lengths of their newest videos.
 */
export async function warmProfile(env, pid, now = Date.now()) {
  if (!env.YT_API_KEY) return;
  await refreshFeeds(env, pid, now, WARM_FEEDS);
  const { results } = await env.DB.prepare(
    "SELECT cv.vid AS vid FROM channel_videos cv JOIN profile_channels pc ON pc.cid = cv.cid AND pc.profile_id = ?1 " +
    "LEFT JOIN video_meta m ON m.vid = cv.vid WHERE m.vid IS NULL ORDER BY cv.published DESC LIMIT 100",
  ).bind(pid).all();
  if ((results || []).length) await ensureDetails(env, results.map(r => r.vid), now);
}

// ---------- parent routes (account session) ----------

/**
 * /profiles, /profiles/<id>[/handover|/extra|/end|/history|/hide|/answer|/delete], /pin and /asks.
 * `account` is a parent session. Returns a Response, or null if the route isn't one of these.
 */
export async function handleParentKids(request, env, route, method, account, ctx) {
  const m = route.match(/^\/profiles(?:\/([0-9a-f]{32})(?:\/(handover|extra|end|history|hide|answer|delete))?)?$/);
  if (!m && route !== "/pin" && route !== "/asks") return null;
  const db = env.DB, uid = account.id, now = Date.now();
  const warm = id => { if (ctx && ctx.waitUntil) ctx.waitUntil(warmProfile(env, id, now).catch(e => log("warm_error", { error: String(e.message).slice(0, 100) }))); };

  if (route === "/asks") {   // polled by the parent's app: open requests from children, today
    const { day } = dayOf(now, env.TIMEZONE || "Europe/London");
    const { results } = await db.prepare(
      "SELECT a.id AS id, a.minutes AS minutes, a.created AS created, p.id AS pid, p.name AS name FROM kid_asks a " +
      "JOIN profiles p ON p.id = a.profile_id WHERE p.user_id = ?1 AND a.day = ?2 AND a.status = 'open' ORDER BY a.created",
    ).bind(uid, day).all();
    return json({ asks: (results || []).map(r => ({ id: r.id, minutes: r.minutes, created: r.created, child: { id: r.pid, name: r.name } })) });
  }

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
      const { day } = dayOf(now, env.TIMEZONE || "Europe/London");
      for (const k of kids) {
        k.today = await todayFor(db, k.id, k.settings, env, now);
        const { results } = await db.prepare("SELECT id, minutes, created FROM kid_asks WHERE profile_id = ?1 AND day = ?2 AND status = 'open' ORDER BY created")
          .bind(k.id, day).all();
        k.asks = results || [];
      }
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
    warm(id);
    return json({ id });
  }

  // Everything below acts on one profile, which must belong to this account
  const prof = await db.prepare("SELECT id, name, settings FROM profiles WHERE id = ?1 AND user_id = ?2").bind(pid, uid).first();
  if (!prof) return json({ error: "not found" }, 404);
  if (action === "history") {
    if (method !== "GET") return text("method not allowed", 405);
    return json(await historyFor(env, pid, now));
  }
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
    warm(pid);
    return json({ ok: true });
  }
  if (action === "delete") {
    await db.batch(deleteProfileStatements(db, pid));
    return json({ ok: true });
  }
  const { day } = dayOf(now, env.TIMEZONE || "Europe/London");
  if (action === "extra") {   // "Add 15 minutes" for today only. Also undoes End now.
    const body = await readBody(request, 256);
    await db.batch(addTime(db, pid, day, int(body.minutes, 1, 240, 15)));
    return json({ today: await todayFor(db, pid, JSON.parse(prof.settings), env, now) });
  }
  if (action === "end") {   // End now: no more watching today, on any device (until a parent adds time)
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO kid_end (profile_id, day) VALUES (?1, ?2)").bind(pid, day),
      db.prepare("UPDATE kid_asks SET status = 'no', answered = ?3 WHERE profile_id = ?1 AND day = ?2 AND status = 'open'").bind(pid, day, now),
    ]);
    return json({ today: await todayFor(db, pid, JSON.parse(prof.settings), env, now) });
  }
  if (action === "hide") {   // hide (or show again) one video for this child
    const body = await readBody(request, 256);
    if (!VIDEO_RE.test(body.v || "")) return json({ error: "video" }, 400);
    await db.prepare(body.hidden === false ? "DELETE FROM kid_hidden WHERE profile_id = ?1 AND vid = ?2"
      : "INSERT OR IGNORE INTO kid_hidden (profile_id, vid) VALUES (?1, ?2)").bind(pid, body.v).run();
    return json({ ok: true });
  }
  if (action === "answer") {   // a parent's answer to a child's request for more time
    const body = await readBody(request, 256);
    const ask = await db.prepare("SELECT id, day, minutes, status FROM kid_asks WHERE id = ?1 AND profile_id = ?2")
      .bind(String(body.id || ""), pid).first();
    if (!ask) return json({ error: "not found" }, 404);
    if (ask.status !== "open") return json({ error: "answered", status: ask.status }, 409);
    const yes = body.answer === "yes" && ask.day === day;   // a request from an earlier day can only be closed
    await db.batch([
      db.prepare("UPDATE kid_asks SET status = ?2, answered = ?3 WHERE id = ?1").bind(ask.id, yes ? "yes" : "no", now),
      ...(yes ? addTime(db, pid, day, ask.minutes) : []),
    ]);
    return json({ status: yes ? "yes" : "no", today: await todayFor(db, pid, JSON.parse(prof.settings), env, now) });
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
    const ask = await db.prepare("SELECT id, minutes, status FROM kid_asks WHERE profile_id = ?1 AND day = ?2 ORDER BY created DESC LIMIT 1")
      .bind(kid.id, today.day).first();
    return json({
      child: { name: kid.name, color: settings.color, sessions: settings.sessions, skip: settings.skip, longest: settings.longest },
      ready: !!env.YT_API_KEY,
      today,
      ask: ask ? { status: ask.status, minutes: ask.minutes } : null,
      watched: (results || []).map(r => ({ id: r.vid, title: r.title, seconds: Math.round(r.seconds) })),
    });
  }

  if (route === "/kid/ask" && method === "POST") {   // ask a parent for more time today
    const body = await readBody(request, 256);
    const today = await todayFor(db, kid.id, settings, env, now);
    if (today.reason) return json({ error: today.reason }, 409);   // ended by a parent, or outside watching hours
    const { results } = await db.prepare("SELECT id, minutes, status FROM kid_asks WHERE profile_id = ?1 AND day = ?2 ORDER BY created DESC")
      .bind(kid.id, today.day).all();
    const asks = results || [];
    if (asks[0] && asks[0].status === "open") return json({ ask: { status: "open", minutes: asks[0].minutes } });
    if (asks.length >= ASKS_PER_DAY) return json({ error: "too many" }, 429);
    const minutes = int(body.minutes, 5, 60, 15);
    await db.prepare("INSERT INTO kid_asks (id, profile_id, day, minutes, status, created) VALUES (?1, ?2, ?3, ?4, 'open', ?5)")
      .bind(randomHex(16), kid.id, today.day, minutes, now).run();
    log("kid_ask");
    return json({ ask: { status: "open", minutes } });
  }

  if (route === "/kid/videos") {
    if (!env.YT_API_KEY) return json({ error: "setup", items: [] }, 503);
    const today = await todayFor(db, kid.id, settings, env, now);
    const fits = Math.min(today.remaining, int(url.searchParams.get("fits"), 0, 86400, today.remaining));
    if (fits < MIN_VIDEO_S) return json({ fits, today, items: [] });
    await refreshFeeds(env, kid.id, now);
    const items = await fittingVideos(env, kid.id, settings, fits, now);
    return json({ fits, today, items });
  }

  if (route === "/kid/chapters") {
    // A video's creator chapters (times and names only: never the description itself, whose links lead off
    // GoodTube), for the progress bar. Only for videos from this child's own channels, and only if skipping is allowed.
    const id = url.searchParams.get("id") || "";
    if (!VIDEO_RE.test(id)) return json({ error: "bad id" }, 400);
    if (!settings.skip || !env.YT_API_KEY) return json({ chapters: [] });
    const mine = await db.prepare("SELECT 1 FROM channel_videos cv JOIN profile_channels pc ON pc.cid = cv.cid AND pc.profile_id = ?1 WHERE cv.vid = ?2")
      .bind(kid.id, id).first();
    if (!mine) return json({ error: "not found" }, 404);
    const r = await descriptionFor(env, id, now);
    return json({ chapters: r.error ? [] : chaptersFrom(r.desc) });
  }

  if (route === "/kid/tick" && method === "POST") {
    const body = await readBody(request, 1024);
    const played = int(body.played, 0, 35, 0);
    const v = VIDEO_RE.test(body.v || "") ? body.v : null;
    const { day } = dayOf(now, env.TIMEZONE || "Europe/London");
    const pos = Number(body.pos), dur = Number(body.dur);
    const okPos = Number.isFinite(pos) && Number.isFinite(dur) && dur > 0 && dur < 86400 && pos >= 0 && pos <= dur + 5;
    // Skipped ahead (only possible when a parent allowed it): for the parent's history, not the budget
    const skipped = settings.skip ? int(body.skipped, 0, okPos ? Math.round(dur) : 0, 0) : 0;
    const writes = [];
    if (v && played > 0) {
      writes.push(db.prepare("INSERT INTO watch_log (profile_id, day, vid, seconds) VALUES (?1, ?2, ?3, ?4) " +
        "ON CONFLICT (profile_id, day, vid) DO UPDATE SET seconds = seconds + excluded.seconds").bind(kid.id, day, v, played));
    }
    if (v && okPos && (played > 0 || skipped > 0)) {
      writes.push(db.prepare("INSERT INTO watch_detail (profile_id, day, vid, skipped, reached, dur) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
        "ON CONFLICT (profile_id, day, vid) DO UPDATE SET skipped = MIN(skipped + excluded.skipped, excluded.dur), " +
        "reached = MAX(reached, excluded.reached), dur = excluded.dur")
        .bind(kid.id, day, v, skipped, Math.round(Math.min(pos, dur)), Math.round(dur)));
    }
    if (writes.length) await db.batch(writes);
    log("kid_tick", { played, pos: okPos ? Math.round(pos) : null });   // so a report that went missing shows in the Worker's logs
    // Progress, so part-watched videos resume and finished ones drop off the list
    if (v && okPos) {
      const kind = classify(pos, dur);
      if (kind) await saveItems(db, kid.id, [{ v, t: kind === "seen" ? 0 : Math.round(pos), d: Math.round(dur), seen: kind === "seen" ? 1 : 0 }], now);
    }
    return json({ today: await todayFor(db, kid.id, settings, env, now) });
  }

  if (route === "/kid/exit" && method === "POST") {
    const body = await readBody(request, 1024);
    let ok = false;
    if (body.password) {   // the account password always works, and clears a PIN lockout
      const u = await db.prepare("SELECT pw FROM users WHERE id = ?1").bind(account.id).first();
      ok = !!u && await verifyPassword(String(body.password).slice(0, MAX_PASSWORD), u.pw);
    } else {
      // Use up one of the allowed tries BEFORE checking, in a single statement, so guesses sent at the same
      // moment can't all slip past the lockout while the (slow) PIN check runs. A right PIN resets the count.
      const pinRow = await db.prepare(
        "UPDATE parent_pins SET fails = fails + 1 WHERE user_id = ?1 AND fails < ?2 RETURNING pin",
      ).bind(account.id, PIN_MAX_FAILS).first();
      if (!pinRow) {
        const exists = await db.prepare("SELECT 1 AS x FROM parent_pins WHERE user_id = ?1").bind(account.id).first();
        if (exists) return json({ error: "locked" }, 423);
      } else if (PIN_RE.test(String(body.pin || ""))) {
        ok = await verifyPassword(String(body.pin), pinRow.pin);
      }
    }
    if (!ok) {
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
async function refreshFeeds(env, profileId, now, max = FEEDS_PER_CALL) {
  const { results } = await env.DB.prepare(
    "SELECT pc.cid AS cid, COALESCE(f.fetched, 0) AS fetched FROM profile_channels pc " +
    "LEFT JOIN channel_feeds f ON f.cid = pc.cid WHERE pc.profile_id = ?1 ORDER BY fetched",
  ).bind(profileId).all();
  const stale = (results || []).filter(r => now - r.fetched > FEED_STALE_MS).slice(0, max);
  await Promise.all(stale.map(async r => {
    const feed = await channelFeed(env, r.cid, now);
    if (feed.store) await storeFeed(env.DB, r.cid, feed.entries, now);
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
    "WHERE NOT EXISTS (SELECT 1 FROM kid_hidden h WHERE h.profile_id = ?1 AND h.vid = cv.vid) " +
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
    .map(r => ({ id: r.vid, title: r.title, author: r.author, published: r.published, dur: r.dur, t: r.t >= MIN_PROGRESS_S ? r.t : 0, pu: r.pu || 0 }))
    .filter(r => r.dur - r.t <= fits)
    .sort((a, b) => (b.t > 0) - (a.t > 0) || (a.t > 0 ? b.pu - a.pu : 0) || (b.published > a.published ? 1 : b.published < a.published ? -1 : 0))
    .slice(0, LIST_SIZE)
    .map(r => ({ id: r.id, title: r.title, author: r.author, published: r.published, dur: r.dur, t: r.t }));
}
