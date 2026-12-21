// Talking to YouTube: feeds, channel pages and (in youtube-meta) video details.

import { UPSTREAM_TIMEOUT_MS } from "./core.js";

// Decode the HTML entities YouTube uses in <meta> attributes.
export function decodeEntities(s) {
  return (s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");   // last, so "&amp;lt;" becomes "&lt;" and not "<"
}

export const pick = (html, re) => (html.match(re) || [])[1];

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

export const upstream = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });

export const FEED_HEADERS = {
  "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  "Accept": "application/atom+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9",
};
// cache successful feeds for 15 minutes at Cloudflare's edge; never cache errors
export const FEED_CACHE = { cacheEverything: true, cacheTtlByStatus: { "200-299": 900, "300-599": 0 } };
export const feedUrl = q => `https://www.youtube.com/feeds/videos.xml?${q}`;

/** Reads a YouTube channel page. Returns {id, name, avatar}, or {failed: true} if YouTube couldn't be reached. */
export async function scrape(path) {
  let res;
  try {
    res = await upstream(`https://www.youtube.com/${path}`, { headers: { "Accept-Language": "en", "User-Agent": "Mozilla/5.0" } });
  } catch { return { id: null, name: "", avatar: "", failed: true }; }
  if (!res.ok) return { id: null, name: "", avatar: "", failed: res.status === 429 || res.status >= 500 };
  return parseChannelPage(await res.text());
}

