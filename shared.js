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

// ---- Mindful mode: a session of a chosen length, and only videos that fit in what's left of it ----

/** Seconds of playing a video still needs at this speed (picking up where you left off), or null if its length isn't known. */
export function playNeeds(len, prog, isSeen, speed = 1) {
  if (!len) return null;
  const from = !isSeen && prog && prog.t > 0 ? Math.min(prog.t, len) : 0;
  return Math.max(0, len - from) / Math.max(0.25, speed);
}

/** A session is over for good after an hour away from the app; then GoodTube asks again. */
export const MIND_IDLE_MS = 3600000;
export const mindStale = (s, now = Date.now()) => !s || now - (s.at || 0) > MIND_IDLE_MS;
/** Seconds left in a session, Infinity for "no limit". */
export const mindLeft = s => (!s || s.budget === null ? Infinity : Math.max(0, s.budget - (s.used || 0)));

/** Minutes after midnight -> "7am", "7:30pm", "midnight". */
export function timeOfDay(m) {
  m = Math.round(Number(m) || 0);
  if (m <= 0 || m >= 1440) return "midnight";
  const h = Math.floor(m / 60), mm = m % 60, h12 = h % 12 || 12;
  return `${h12}${mm ? ":" + String(mm).padStart(2, "0") : ""}${h < 12 ? "am" : "pm"}`;
}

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
// Seconds into a video before it counts as started (so it resumes, and shows "Keep watching" for children)
export const MIN_PROGRESS_S = 5;
export function classify(t, d) {
  if (!d || !Number.isFinite(t) || !Number.isFinite(d)) return null;
  if (t / d >= 0.9 || d - t < 45) return "seen";
  if (t >= MIN_PROGRESS_S) return "progress";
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

// ---- Account sync of channels, linked videos and settings ----
// Local state is projected to a flat {key: value} map, the same shape the Worker stores. Comparing it with
// the last state the server confirmed (the "snapshot") tells us what changed here and needs sending.

/** Local state -> {"ch:UC…": {...}, "link:<id>": {...}, "set:speed": 1.25, "set:skipOn": true}. */
export function projectKv({ channels = [], linked = [], speed, skipOn, mindful, showSeen }) {
  const out = {};
  for (const c of channels) out["ch:" + c.id] = { name: c.name || "", avatar: c.avatar || "", tags: c.tags || [], kids: !!c.kids, kidsOnly: !!c.kidsOnly, added: c.added || 0 };
  for (const v of linked) out["link:" + v.id] = { title: v.title || "", author: v.author || "", cid: v.cid || "", at: v.at || 0 };
  if (speed !== undefined) out["set:speed"] = speed;
  if (skipOn !== undefined) out["set:skipOn"] = !!skipOn;
  if (mindful !== undefined) out["set:mindful"] = !!mindful;
  if (showSeen !== undefined) out["set:showSeen"] = !!showSeen;
  return out;
}

/** Keys whose value differs between the current projection and the snapshot (removed keys included). */
export function diffKv(current, snap) {
  const keys = new Set([...Object.keys(current), ...Object.keys(snap)]);
  return [...keys].filter(k => JSON.stringify(current[k] ?? null) !== JSON.stringify(snap[k] ?? null));
}

/**
 * Applies server entries [{k, v}] to local state. v === null removes the channel or link.
 * Entries whose key has unsent local changes (in `dirty`) are skipped. Returns {state, changed}.
 */
export function applyKv(state, entries, dirty = {}) {
  let { channels = [], linked = [], speed, skipOn, mindful, showSeen } = state;
  let changed = false;
  for (const { k, v } of entries || []) {
    if (typeof k !== "string" || dirty[k]) continue;
    const [kind, id] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
    if (kind === "ch" && CHANNEL_RE.test(id)) {
      const rest = channels.filter(c => c.id !== id);
      channels = v ? [...rest, { ...(channels.find(c => c.id === id) || {}), id, name: String(v.name || id), avatar: String(v.avatar || ""),
        tags: Array.isArray(v.tags) ? v.tags.map(String) : [], kids: !!v.kids, kidsOnly: !!v.kidsOnly, added: Number(v.added) || 0 }] : rest;
      changed = true;
    } else if (kind === "link" && isVid(id)) {
      const rest = linked.filter(x => x.id !== id);
      linked = v ? [...rest, { id, title: String(v.title || "YouTube video"), author: String(v.author || ""), cid: String(v.cid || ""), at: Number(v.at) || 0, published: null }] : rest;
      changed = true;
    } else if (k === "set:speed" && v !== null) { speed = clampSpeed(v); changed = true; }
    else if (k === "set:skipOn" && v !== null) { skipOn = !!v; changed = true; }
    else if (k === "set:showSeen" && v !== null) { showSeen = !!v; changed = true; }
    else if (k === "set:mindful" && v !== null) { mindful = !!v; changed = true; }
  }
  channels = [...channels].sort((a, b) => (a.added || 0) - (b.added || 0));
  linked = [...linked].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 30);
  return { state: { channels, linked, speed, skipOn, mindful, showSeen }, changed };
}

/** A plain-English note about channels that couldn't be checked, or "" when everything loaded. */
export function feedMessage(failed, oldNames, total) {
  const names = failed.map(e => e.message.replace(/ \([^)]*\)$/, "")).concat(oldNames);
  if (!names.length) return "";
  if (failed.length === total && failed.every(e => e.code === "no connection")) {
    return { text: "You're offline. Showing your saved videos.", soft: true };
  }
  const who = names.length === total ? "any channels"
    : names.length <= 3 ? names.slice(0, -1).join(", ") + (names.length > 1 ? " and " : "") + names[names.length - 1]
    : `${names.length} channels`;
  return { text: `Couldn't check ${who} for new videos just now, so you're seeing the last saved ones. GoodTube will try again in a few minutes.`, soft: true };
}

/**
 * Splits a video description into plain text, web links and timestamps, so the player can make links tappable
 * and timestamps jump to that point. Returns [{type: "text"|"link"|"time", text, url?, s?}].
 */
export function descParts(desc) {
  const out = [], re = /(https?:\/\/[^\s<>"]+)|(\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b)/g;
  const str = String(desc || "");
  let last = 0, m;
  const push = (type, text, extra) => { if (text) out.push({ type, text, ...extra }); };
  while ((m = re.exec(str))) {
    let text = m[0], tail = "";
    if (m[1]) {
      // Punctuation at the end belongs to the sentence, not the link; so does a ")" with no "(" to close
      for (;;) {
        const c = text.slice(-1), open = text.split("(").length, close = text.split(")").length;
        if (!(/[.,;:!?'\]]/.test(c) || (c === ")" && close > open))) break;
        tail = c + tail; text = text.slice(0, -1);
      }
      let ok = false; try { ok = /^https?:$/.test(new URL(text).protocol); } catch { /* not a real link */ }
      push("text", str.slice(last, m.index));
      if (ok) push("link", text, { url: text }); else push("text", text);
    } else {
      const n = text.split(":").map(Number), s = n.reduce((a, x) => a * 60 + x, 0);
      const fine = n.slice(1).every(x => x < 60);
      push("text", str.slice(last, m.index));
      push(fine ? "time" : "text", text, fine ? { s } : {});
    }
    push("text", tail);
    last = m.index + m[0].length;
  }
  push("text", str.slice(last));
  // Join neighbouring text pieces
  return out.reduce((a, p) => { const l = a[a.length - 1]; if (l && l.type === "text" && p.type === "text") l.text += p.text; else a.push(p); return a; }, []);
}

/**
 * Creator chapters from a description, following YouTube's rules: timestamps at the start of lines, the first at
 * 0:00, at least three, each later than the one before and at least 10 seconds long. Returns [{s, title}] or [] when
 * the description doesn't have valid chapters (then YouTube shows none either).
 */
export function chaptersFrom(desc, duration = 0) {
  const out = [];
  for (const line of String(desc || "").split(/\r?\n/)) {
    const m = line.match(/^\s*[[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?\s*(?:[-–—:|.)]\s*)?(.*)$/);
    if (!m) continue;
    const n = m[1].split(":").map(Number);
    if (n.slice(1).some(x => x >= 60)) continue;
    out.push({ s: n.reduce((a, x) => a * 60 + x, 0), title: m[2].trim().slice(0, 100) });
  }
  if (out.length < 3 || out[0].s !== 0) return [];
  for (let i = 1; i < out.length; i++) if (out[i].s - out[i - 1].s < 10) return [];
  if (duration && duration - out[out.length - 1].s < 10) return [];
  return out;
}

/** The chapter playing at time t (seconds), or null. */
export function chapterAt(chapters, t) {
  let c = null;
  for (const x of chapters) { if (x.s <= t) c = x; else break; }
  return c;
}
