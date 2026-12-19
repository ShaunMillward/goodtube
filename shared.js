// Shared by the app (app.js) and the Safari player page (watch.js).
// Keep this file free of top-level DOM access so the pure helpers can be unit-tested in Node.

export const VIDEO_RE = /^[\w-]{11}$/;
export const CHANNEL_RE = /^UC[\w-]{22}$/;
export const isVid = id => typeof id === "string" && VIDEO_RE.test(id);
export const SPEEDS = [1, 1.25, 1.5, 1.75, 2];
/** Snap any speed to the nearest one the player offers (guards against odd values from URLs or storage). */
export const clampSpeed = (s, fallback = 1.25) => {
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  return SPEEDS.reduce((best, x) => (Math.abs(x - n) < Math.abs(best - n) ? x : best), SPEEDS[0]);
};

export const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
export const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };

/** Finds a YouTube video id in a pasted link, a share-sheet text, or a bare id. Returns null if none. */
export function parseVid(input) {
  let t = String(input || "").trim();
  const um = t.match(/https?:\/\/\S+/); if (um) t = um[0];
  if (isVid(t)) return t;
  try {
    const u = new URL(t.includes("://") ? t : "https://" + t), host = u.hostname.replace(/^(www|m|music)\./, "");
    let id = null;
    if (host === "youtu.be") id = u.pathname.slice(1, 12);
    else if (host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtube-nocookie.com") {
      id = u.searchParams.get("v") || ((u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/) || [])[1]);
    }
    return id && isVid(id.slice(0, 11)) ? id.slice(0, 11) : null;
  } catch { return null; }
}

/** Decides what a playback position means: "seen" (finished), "progress" (real watching), or null (a peek). */
export function classify(t, d) {
  if (!d || !Number.isFinite(t) || !Number.isFinite(d)) return null;
  if (t / d >= 0.9 || d - t < 45) return "seen";
  if (t >= 15) return "progress";
  return null;
}

// ---- SponsorBlock: skip sponsor reads, self-promo and subscribe reminders ----
const MARGIN = 3;   // stay 3s clear of each end of a marked section in case it's marked badly

/** Looks up segments for a video. Only a 4-character prefix of the id's SHA-256 leaves the device. */
export async function fetchSegments(id) {
  try {
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)))]
      .map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 4);
    const cats = encodeURIComponent('["sponsor","selfpromo","interaction"]');
    const r = await fetch(`https://sponsor.ajay.app/api/skipSegments/${hash}?categories=${cats}`);
    if (!r.ok) return [];
    const hit = (await r.json()).find(x => x.videoID === id);
    return hit ? hit.segments.map(s => s.segment).filter(s => Array.isArray(s) && s.length === 2 && s.every(Number.isFinite)) : [];
  } catch { return []; }
}

/** Returns {i, to} for the segment that should be skipped at time t, or null. Pure, for tests. */
export function findSkip(segs, t, declined = new Set()) {
  for (let i = 0; i < segs.length; i++) {
    const from = segs[i][0] + MARGIN, to = segs[i][1] - MARGIN;
    if (to - from < 2 || declined.has(i)) continue;
    if (t >= from && t < to - 0.5) return { i, to };
  }
  return null;
}

/** Skip state for one player: call reset() per video, check() every 500ms, undo() from the toast. */
export function makeSkipper({ player, isOn, toast }) {
  let segs = [], declined = new Set(), last = null, forId = null;
  return {
    async load(id) { forId = id; segs = []; declined = new Set(); last = null; const s = await fetchSegments(id); if (forId === id) segs = s; },
    reset() { forId = null; segs = []; declined = new Set(); last = null; },
    check() {
      const p = player();
      if (!isOn() || !p || !p.getCurrentTime || !segs.length) return;
      const t = p.getCurrentTime(), hit = findSkip(segs, t, declined);
      if (!hit) return;
      last = { t, i: hit.i }; p.seekTo(hit.to, true);
      toast(`Skipped ${Math.round(hit.to - t)}s · tap to go back`, 6000);
    },
    undo() {
      const p = player();
      if (!last || !p) return false;
      declined.add(last.i); p.seekTo(last.t, true); last = null; return true;
    },
  };
}

// ---- Progress sync ----

/** Turns local state for one video into the item the Worker stores. */
export function itemFor(id, seen, progress) {
  if (seen[id]) return { v: id, t: 0, d: 0, seen: 1 };
  const p = progress[id];
  return p ? { v: id, t: p.t, d: p.d, seen: 0 } : { v: id, t: 0, d: 0, seen: 0 };
}

/**
 * Applies items from the server to local seen/progress maps (mutated in place).
 * Videos with unsent local changes (in `dirty`) are skipped: the local change is newer and will be pushed.
 * Returns true if anything changed.
 */
export function mergeRemote(items, seen, progress, dirty = {}) {
  let changed = false;
  for (const it of items || []) {
    const v = it && it.v;
    if (!isVid(v) || dirty[v]) continue;
    const at = Number(it.u) || Date.now();
    if (it.seen) {
      if (!seen[v] || progress[v]) { seen[v] = at; delete progress[v]; changed = true; }
    } else if (it.t > 0 && it.d > 0) {
      const p = progress[v];
      if (seen[v] || !p || Math.abs(p.t - it.t) >= 1 || p.d !== it.d) { progress[v] = { t: it.t, d: it.d, at }; delete seen[v]; changed = true; }
    } else if (seen[v] || progress[v]) {   // marked unwatched elsewhere
      delete seen[v]; delete progress[v]; changed = true;
    }
  }
  return changed;
}

/** Keeps the newest `max` entries of a {id: value} map, where value is a timestamp or {at}. Old data had value 1. */
export function prune(map, max, keep = new Set()) {
  const ids = Object.keys(map);
  if (ids.length <= max) return map;
  const at = id => (typeof map[id] === "number" ? map[id] : (map[id] && map[id].at) || 0);
  const ordered = ids.sort((a, b) => at(b) - at(a));
  const out = {};
  let n = 0;
  for (const id of ordered) if (n++ < max || keep.has(id)) out[id] = map[id];
  return out;
}
