// Channel feeds and video details, stored in D1 so children's video lists can be built on the server.
//
// channel_videos  every video seen in a channel's feed (public YouTube data, shared by all households)
// channel_feeds   when each channel's feed was last read
// video_meta      length, age restriction and made-for-kids flag from the YouTube Data API, fetched once

import { CHANNEL_RE, VIDEO_RE, log } from "./core.js";
import { upstream, FEED_HEADERS, FEED_CACHE, feedUrl, decodeEntities, dropEntries } from "./youtube.js";

const pick = (s, re) => (s.match(re) || [])[1];

/** Atom feed XML -> [{vid, title, author, published}] (entries without a valid video id are skipped). */
export function parseFeedEntries(xml) {
  const out = [];
  for (const e of String(xml || "").match(/<entry>[\s\S]*?<\/entry>/g) || []) {
    const vid = pick(e, /<yt:videoId>([\w-]{11})<\/yt:videoId>/);
    if (!vid || !VIDEO_RE.test(vid)) continue;
    out.push({
      vid,
      title: decodeEntities(pick(e, /<title>([\s\S]*?)<\/title>/) || "").slice(0, 300),
      author: decodeEntities(pick(e, /<author>\s*<name>([\s\S]*?)<\/name>/) || "").slice(0, 120),
      published: pick(e, /<published>([^<]+)<\/published>/) || "",
    });
  }
  return out;
}

/**
 * Reads a channel's long-form uploads feed (UULF…), falling back to the full channel feed with anything in
 * its Shorts playlist (UUSH…) removed. Returns {xml} on success or {codes} listing what failed.
 */
export async function fetchChannelFeed(id) {
  const codes = [];
  try {
    const res = await upstream(feedUrl(`playlist_id=UULF${id.slice(2)}`), { headers: FEED_HEADERS, cf: FEED_CACHE });
    if (res.ok) return { xml: await res.text() };
    codes.push(res.status);
  } catch { codes.push("net"); }
  if (codes.some(c => c === 429 || c >= 500)) return { codes };   // YouTube is struggling: don't ask again
  try {
    const [all, shorts] = await Promise.all([
      upstream(feedUrl(`channel_id=${id}`), { headers: FEED_HEADERS, cf: FEED_CACHE }),
      upstream(feedUrl(`playlist_id=UUSH${id.slice(2)}`), { headers: FEED_HEADERS, cf: FEED_CACHE }).catch(() => null),
    ]);
    if (all.ok) {
      const shortIds = shorts && shorts.ok ? new Set(parseFeedEntries(await shorts.text()).map(e => e.vid)) : new Set();
      return { xml: dropEntries(await all.text(), shortIds) };
    }
    codes.push(all.status);
  } catch { codes.push("net"); }
  return { codes };
}

/** Saves a feed's entries (new videos only) and when the feed was read. */
export async function storeFeed(db, cid, entries, now = Date.now()) {
  if (!CHANNEL_RE.test(cid)) return;
  await db.batch([
    ...entries.map(e => db.prepare(
      "INSERT OR IGNORE INTO channel_videos (vid, cid, title, author, published) VALUES (?1, ?2, ?3, ?4, ?5)",
    ).bind(e.vid, cid, e.title, e.author, e.published)),
    db.prepare("INSERT INTO channel_feeds (cid, fetched) VALUES (?1, ?2) ON CONFLICT (cid) DO UPDATE SET fetched = excluded.fetched").bind(cid, now),
  ]);
}

/** ISO 8601 duration ("PT1H2M3S", "P1DT2H") -> seconds, or null. */
export function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(iso || ""));
  if (!m || iso === "P" || iso === "PT") return null;
  const [, d, h, mi, s] = m.map(x => Number(x || 0));
  return Math.round(d * 86400 + h * 3600 + mi * 60 + s);
}

/**
 * Looks up up to 50 videos with the YouTube Data API (1 quota unit per call).
 * Returns Map vid -> {dur, age, kids, live}. Videos YouTube doesn't return (private, deleted) get dur 0.
 */
export async function fetchVideoDetails(key, ids) {
  const q = new URLSearchParams({
    part: "contentDetails,snippet,status",
    id: ids.join(","),
    maxResults: "50",
    fields: "items(id,contentDetails(duration,contentRating(ytRating)),snippet(liveBroadcastContent),status(madeForKids))",
  });
  // The key goes in a header, not the address, so it never appears in logs of the URL
  const res = await upstream(`https://www.googleapis.com/youtube/v3/videos?${q}`, { headers: { "X-Goog-Api-Key": key } });
  if (!res.ok) throw new Error(`youtube api ${res.status}`);
  const out = new Map(ids.map(id => [id, { dur: 0, age: 0, kids: 0, live: false }]));
  for (const it of (await res.json()).items || []) {
    if (!out.has(it.id)) continue;
    out.set(it.id, {
      dur: parseDuration(it.contentDetails && it.contentDetails.duration) || 0,
      age: it.contentDetails && it.contentDetails.contentRating && it.contentDetails.contentRating.ytRating === "ytAgeRestricted" ? 1 : 0,
      kids: it.status && it.status.madeForKids ? 1 : 0,
      live: !!(it.snippet && it.snippet.liveBroadcastContent && it.snippet.liveBroadcastContent !== "none"),
    });
  }
  return out;
}

/**
 * Fetches and stores details for videos not yet in video_meta (at most 100 per call: 2 quota units).
 * Live streams and upcoming premieres aren't stored, so they're checked again later.
 * Returns Map vid -> details for what it fetched; an API failure returns what it had and is logged.
 */
/**
 * Lengths in seconds for up to 50 videos: {lengths: {id: seconds}, pending: [ids]}. Known ones come from D1;
 * others are looked up (1 quota unit) and stored, but only if GoodTube has seen them in a channel feed, so
 * made-up ids can't spend YouTube quota or database writes. Those not seen yet are listed in `pending`, for the
 * app to ask again later. Live streams and videos YouTube can't describe are simply left out.
 */
export async function lengthsFor(env, ids, now = Date.now()) {
  ids = [...new Set(ids)].slice(0, 50);
  const lengths = {}, pending = [];
  if (!ids.length) return { lengths, pending };
  const marks = ids.map((_, i) => `?${i + 1}`).join(",");
  const [meta, feeds] = await env.DB.batch([
    env.DB.prepare(`SELECT vid, dur FROM video_meta WHERE vid IN (${marks})`).bind(...ids),
    env.DB.prepare(`SELECT vid FROM channel_videos WHERE vid IN (${marks})`).bind(...ids),
  ]);
  const known = new Set(), seen = new Set((feeds.results || []).map(r => r.vid));
  for (const r of meta.results || []) { known.add(r.vid); if (r.dur > 0) lengths[r.vid] = r.dur; }
  const lookup = ids.filter(id => !known.has(id) && seen.has(id));
  pending.push(...ids.filter(id => !known.has(id) && !seen.has(id)));
  if (lookup.length) for (const [vid, d] of await ensureDetails(env, lookup, now)) if (!d.live && d.dur > 0) lengths[vid] = d.dur;
  return { lengths, pending };
}

export async function ensureDetails(env, ids, now = Date.now()) {
  const got = new Map();
  if (!env.YT_API_KEY) return got;
  for (let i = 0; i < Math.min(ids.length, 100); i += 50) {
    let batch;
    try { batch = await fetchVideoDetails(env.YT_API_KEY, ids.slice(i, i + 50)); } catch (e) { log("youtube_api_error", { error: String(e.message).slice(0, 100) }); break; }
    const store = [...batch].filter(([, d]) => !d.live);
    if (store.length) {
      await env.DB.batch(store.map(([vid, d]) => env.DB.prepare(
        "INSERT OR REPLACE INTO video_meta (vid, dur, age, kids, fetched) VALUES (?1, ?2, ?3, ?4, ?5)",
      ).bind(vid, d.dur, d.age, d.kids, now)));
    }
    for (const [vid, d] of batch) got.set(vid, d);
  }
  return got;
}
