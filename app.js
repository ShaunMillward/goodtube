import { load, save, isVid, CHANNEL_RE, parseVid, clampSpeed, classify, makeSkipper, itemFor, mergeRemote, prune } from "./shared.js";

const VERSION = "2.3";            // bumped with every update so you can tell a change has landed
const BUILD_NOTE = "Progress sync";
const API = "/api";   // the API lives on the same address as the app (one Worker serves both)
let IS_BETA = false, WATCH_URL = "";   // filled in from the Worker's /api/config

const $ = id => document.getElementById(id);

let pass = load("pass", "");
const hdr = () => ({ headers: { "X-Passcode": pass } });
class AuthError extends Error {}
function showLock(msg) { $("lockmsg").textContent = msg || ""; $("lock").classList.add("on"); }
function forgetPass() { pass = ""; save("pass", ""); }
$("unlock").onclick = async () => {
  const v = $("pass").value.trim(); if (!v) return;
  $("lockmsg").textContent = "Checking…";
  try {
    const r = await fetch(`${API}/check`, { headers: { "X-Passcode": v } });
    if (r.status === 401) { $("lockmsg").textContent = "Passcode not accepted."; return; }
    if (!r.ok) throw 0;
    pass = v; save("pass", pass); $("pass").value = ""; $("lockmsg").textContent = "";
    $("lock").classList.remove("on"); refresh(); pullSync(); openPending();
  } catch { $("lockmsg").textContent = "Couldn't reach the server."; }
};
$("signout").onclick = () => { forgetPass(); $("panel").classList.remove("on"); showLock(""); };

let lastOk = load("lastOk", 0), chCache = load("chCache", {});
const stale = () => !videos.length || Date.now() - lastOk > 600000;
let filter = load("filter", ""), chan = null, feedY = 0, kid = load("kid", false);
let editing = null;
let channels = load("channels", []);   // [{id, name}]
let seen = load("seen", {});           // {videoId: time marked}  finished or marked watched (older versions stored 1)
let progress = load("progress", {});   // {videoId: {t, d, at}}  partly watched
let videos = load("videos", []).filter(v => v && isVid(v.id));
let speed = clampSpeed(load("speed", 1.25));
let skipTimer = null, toastT = null, skipOn = load("skipOn", true);
let pipMode = load("pip", !(matchMedia("(display-mode: standalone)").matches || navigator.standalone));   // on by default in Safari, off in the home-screen app
let ccDone = false, uiT = null, uiPlaying = false;
let current = null, player = null, timer = null, ytReady = null;

const ago = d => {
  const s = (Date.now() - new Date(d)) / 1000;
  for (const [n, u] of [[86400*365,"year"],[86400*30,"month"],[86400*7,"week"],[86400,"day"],[3600,"hour"],[60,"minute"]])
    if (s >= n) { const c = Math.floor(s / n); return `${c} ${u}${c > 1 ? "s" : ""} ago`; }
  return "just now";
};

const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone;
let installEvt = null;
addEventListener("beforeinstallprompt", e => { e.preventDefault(); installEvt = e; render(); });
addEventListener("appinstalled", () => { save("tipDone", true); installEvt = null; render(); });
const mkEl = (tag, cls, text, fn) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; if (fn) e.onclick = fn; return e; };
const visible = () => kid ? channels.filter(c => c.kids) : channels;
// Channels are matched by id. Only links played before the channel was known fall back to the name.
const chOf = v => (v.cid ? channels.find(c => c.id === v.cid) : channels.find(c => c.name === v.author));
const allTags = () => [...new Set(visible().flatMap(c => c.tags || []))].sort((a, b) => a.localeCompare(b));
const tagsFor = v => (chOf(v) || {}).tags || [];
function avatar(c, size) {
  const el = mkEl("span", "avatar"); el.style.width = el.style.height = size + "px"; el.style.fontSize = size * 0.45 + "px";
  const initial = () => ((c && c.name) || "?").replace(/^@/, "").charAt(0).toUpperCase();
  if (c && c.avatar) { const i = document.createElement("img"); i.alt = ""; i.src = c.avatar; i.onerror = () => { i.remove(); el.textContent = initial(); }; el.append(i); }
  else el.textContent = initial();
  return el;
}
function openChannel(id) { feedY = window.scrollY; chan = id; render(); window.scrollTo(0, 0); }
function backToFeed() { chan = null; render(); window.scrollTo(0, feedY); }
function renderFilters() {
  const box = $("filters"), tags = allTags(); box.textContent = "";
  box.style.display = tags.length && !chan ? "flex" : "none";
  for (const t of ["", ...tags]) {
    const b = mkEl("button", "chip" + (filter === t ? " on" : ""), t || "All");
    b.onclick = () => { filter = t; save("filter", t); render(); window.scrollTo(0, 0); };
    box.append(b);
  }
}
function card(v) {
  const c = chOf(v), d = mkEl("div", "v" + (seen[v.id] ? " seen" : ""));
  const open = mkEl("button", "open", "", () => play(v)), th = mkEl("div", "th");
  const img = document.createElement("img"); img.loading = "lazy"; img.alt = ""; img.src = `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`; th.append(img);
  const p = progress[v.id];
  if (p && !seen[v.id]) { const bar = document.createElement("i"); bar.style.width = Math.min(100, p.t / p.d * 100) + "%"; th.append(bar); }
  open.append(th);
  const go = () => { if (c) openChannel(c.id); };
  const av = mkEl("button", "avb", "", go); av.setAttribute("aria-label", v.author); av.append(avatar(c, 36));
  const m = mkEl("div", "m"); m.append(mkEl("button", "chn", v.author, go), document.createTextNode(` • ${ago(v.published)}`));
  const txt = mkEl("div", "txt"); txt.append(mkEl("button", "t", v.title, () => play(v)), m);
  const desc = mkEl("div", "desc"); desc.append(av, txt);
  d.append(open, desc); return d;
}

function render(error) {
  const y = window.scrollY; // keep your place in the list
  if (filter && !allTags().includes(filter)) { filter = ""; save("filter", ""); }
  if (chan && !visible().some(c => c.id === chan)) chan = null;
  renderFilters();
  const el = $("list"); el.textContent = "";
  const ios = isIOS(), android = /Android/.test(navigator.userAgent);
  if ((ios || android) && !isStandalone() && !load("tipDone", false)) {
    const tip = mkEl("div", "tip"), x = mkEl("button", "", "Got it");
    x.onclick = () => { save("tipDone", true); render(); };
    const text = ios ? "Tip: tap Share, then Add to Home Screen to install GoodTube as an app."
      : installEvt ? "Install GoodTube as an app on this phone."
      : "Tip: open your browser's menu (the three dots), then tap Install app or Add to Home screen.";
    tip.append(mkEl("span", "", text));
    if (installEvt) tip.append(mkEl("button", "", "Install", async () => { installEvt.prompt(); installEvt = null; render(); }));
    tip.append(x); el.append(tip);
  }
  if (error) el.append(mkEl("div", "err", error));
  if (!channels.length) { el.append(mkEl("div", "empty", "Welcome to GoodTube. Tap Channels to add a channel by its @handle, or tap ? for a quick guide.")); return; }
  if (kid && !visible().length) { el.append(mkEl("div", "empty", "No channels are approved for kids mode yet. A parent can approve some under Parent, then Tags.")); return; }
  const cur = chan && channels.find(c => c.id === chan);
  let shown = videos.filter(v => visible().includes(chOf(v)));
  if (cur) {
    const info = mkEl("div"); info.append(mkEl("div", "cname", cur.name), mkEl("div", "ctags", (cur.tags || []).join(" · ")));
    const back = mkEl("button", "back", "‹", backToFeed); back.setAttribute("aria-label", "Back");
    const head = mkEl("div", "chead"); head.append(back, avatar(cur, 56), info); el.append(head);
    shown = shown.filter(v => chOf(v) === cur);
  } else if (filter) shown = shown.filter(v => tagsFor(v).includes(filter));
  if (!shown.length && (cur || filter)) el.append(mkEl("div", "empty", cur ? "No videos loaded for this channel yet." : `No videos tagged "${filter}" yet.`));
  for (const v of shown) el.append(card(v));
  window.scrollTo(0, y);
  syncLayers();
}

// Run tasks with at most n in flight, returning results shaped like Promise.allSettled
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      try { out[k] = { status: "fulfilled", value: await fn(items[k]) }; } catch (e) { out[k] = { status: "rejected", reason: e }; }
    }
  }));
  return out;
}

// One refresh at a time: the button, returning to the app and backfill() can all ask for one.
let refreshing = null;
function refresh(force) {
  if (!refreshing) refreshing = doRefresh(force === true).finally(() => { refreshing = null; });
  return refreshing;
}
// Reads the Atom feed the Worker passes through. Entries with a missing or odd video id are skipped.
function parseFeed(xmlText, c) {
  const xml = new DOMParser().parseFromString(xmlText, "text/xml");
  if (xml.getElementsByTagName("parsererror").length) throw Object.assign(new Error(`${c.name} (bad feed)`), { code: "bad feed" });
  const get = (e, tag) => { const n = e.getElementsByTagName(tag)[0]; return n ? n.textContent : ""; };
  return [...xml.getElementsByTagName("entry")]
    .map(e => ({ id: get(e, "yt:videoId"), title: get(e, "title"), published: get(e, "published"), author: c.name, cid: c.id }))
    .filter(v => isVid(v.id));
}
async function doRefresh(force) {
  if (!pass) return showLock();
  if (!visible().length) { pullSync(); return render(); }
  $("refresh").textContent = "…";
  try {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    let throttled = false;
    const ttl = (force ? 3 : 15) * 60000;   // reuse a channel's feed fetched recently
    const results = await pool(visible(), 4, async c => {
      const hit = chCache[c.id];
      if (hit && Date.now() - hit.at < ttl) return hit.items;
      if (throttled) throw Object.assign(new Error(`${c.name} (skipped)`), { code: "skipped" });
      await sleep(120);
      let r;
      try { r = await fetch(`${API}/feed?id=${c.id}`, hdr()); } catch { throw Object.assign(new Error(`${c.name} (no connection)`), { code: "no connection" }); }
      if (r.status === 401) throw new AuthError("auth");
      if (!r.ok) {
        const why = r.status === 502 ? (await r.text()).replace("upstream failed:", "").trim() : "";
        if (r.status === 429 || r.status === 503 || /429|503/.test(why)) throttled = true;
        throw Object.assign(new Error(`${c.name} (error ${r.status})`), { code: `error ${r.status}`, why });
      }
      const items = parseFeed(await r.text(), c);
      chCache[c.id] = { at: Date.now(), items };
      return items;
    });
    for (const id of Object.keys(chCache)) if (!channels.some(c => c.id === id)) delete chCache[id];   // forget removed channels
    save("chCache", chCache);
    if (results.some(r => r.status === "rejected" && r.reason instanceof AuthError)) {
      forgetPass(); $("refresh").textContent = "↻"; return showLock("Passcode not accepted.");
    }
    const ok = results.filter(r => r.status === "fulfilled").flatMap(r => r.value);
    const failedRs = results.filter(r => r.status === "rejected").map(r => r.reason);
    const failedList = failedRs.map(e => e.message);
    const failedIds = visible().filter((c, i) => results[i].status === "rejected").map(c => c.id);
    if (ok.length) {
      // keep last-known videos from any channel that failed this time
      videos = ok.concat(videos.filter(v => failedIds.includes(v.cid))).sort((a, b) => new Date(b.published) - new Date(a.published)).slice(0, 80);
      save("videos", videos);
    }
    const why0 = (failedRs.find(e => e.why) || {}).why;
    const msg = !failedRs.length ? "" : failedRs.length > 3
      ? `Couldn't load ${failedRs.length} of ${results.length} channels (${[...new Set(failedRs.filter(e => e.code !== "skipped").map(e => e.code))].join(", ")}${why0 ? "; YouTube replied " + why0 : ""}).${throttled ? " YouTube is limiting requests, so I stopped early." : ""} Showing saved videos. Wait 10 to 15 minutes before trying again.`
      : "Couldn't load: " + failedList.join(", ");
    if (!failedRs.length) { lastOk = Date.now(); save("lastOk", lastOk); }
    render(msg);
    backfill();
    pullSync();
  } catch { render("Could not reach the feed. Showing the last saved list."); }
  $("refresh").textContent = "↻";
}

// ---- Player with progress tracking (YouTube IFrame API) ----
function loadYT() {
  if (ytReady) return ytReady;
  ytReady = new Promise((res, rej) => {
    if (window.YT && window.YT.Player) return res();
    window.onYouTubeIframeAPIReady = res;
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api"; s.onerror = () => { ytReady = null; rej(); };
    document.head.append(s);
  });
  return ytReady;
}

function toast(msg, ms = 2000) {
  const t = $("toast"); t.textContent = msg; t.classList.add("on");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), ms);
}
// ---- SponsorBlock (shared.js): skip sponsor reads, self-promo and subscribe reminders ----
const skipper = makeSkipper({ player: () => player, isOn: () => skipOn, toast });

// Turn captions off by default (you can still switch them on from the player's CC button)
function noCaps(p) { try { p.setOption("captions", "track", {}); } catch { /* captions API not ready yet */ } }

function updateToggle() { $("toggle").textContent = seen[current.id] ? "Mark unwatched" : "Mark watched"; }

async function play(v) {
  if (!v || !isVid(v.id)) return;
  current = v;
  $("player").classList.add("on");
  document.documentElement.classList.add("lock");
  updateToggle();
  const pc = chOf(v), vch = $("vch");
  $("vtitle").textContent = v.title; vch.textContent = ""; vch.append(avatar(pc, 36), mkEl("span", "", v.author ? `${v.author}${v.published ? " • " + ago(v.published) : ""}` : "Shared link"));
  vch.onclick = () => { if (pc) { closePlayer(); openChannel(pc.id); } };
  skipper.load(v.id); prefetchHandoff(v.id); ccDone = false; uiPlaying = false; showUi();
  const slot = $("slot"); slot.innerHTML = '<div id="yt"></div><div class="edge l"></div><div class="edge r"></div>'; fitPlayer();
  const start = !seen[v.id] && progress[v.id] ? Math.max(0, Math.floor(progress[v.id].t) - 3) : 0;
  try {
    await loadYT();
    player = new window.YT.Player("yt", {
      host: "https://www.youtube-nocookie.com",
      width: "100%", height: "100%", videoId: v.id,
      playerVars: { playsinline: 1, rel: 0, autoplay: 1, start, origin: location.origin, fs: pipOn() ? 1 : 0, cc_load_policy: 0 },
      events: {
        onReady: e => { e.target.setPlaybackRate(speed); noCaps(e.target); fitPlayer(); },
        onStateChange: e => {
          uiPlaying = e.data === 1; showUi();
          if (e.data === 1) { if (e.target.getPlaybackRate() !== speed) e.target.setPlaybackRate(speed);
            if (!ccDone) { ccDone = true; setTimeout(() => noCaps(e.target), 300); setTimeout(() => noCaps(e.target), 1500); } clearInterval(timer); timer = setInterval(saveProgress, 5000); clearInterval(skipTimer); skipTimer = setInterval(skipper.check, 500); }
          else { clearInterval(timer); clearInterval(skipTimer); if (e.data === 2) saveProgress(); }
          if (e.data === 0) { setSeen(v.id, true); updateToggle(); }
        },
      },
    });
  } catch {
    // API blocked: plain embed, no progress tracking. Built with DOM calls, never an HTML string.
    const f = document.createElement("iframe");
    f.allow = "autoplay; picture-in-picture; fullscreen"; f.allowFullscreen = true;
    const q = new URLSearchParams({ playsinline: 1, rel: 0, autoplay: 1, fs: pipOn() ? 1 : 0, cc_load_policy: 0, start });
    f.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(v.id)}?${q}`;
    slot.textContent = ""; slot.append(f);
  }
}

// Every change to watched state goes through these two, so it is saved and queued for sync.
function setSeen(id, on) {
  if (on) { seen[id] = Date.now(); delete progress[id]; } else { delete seen[id]; delete progress[id]; }
  save("seen", seen); save("progress", progress); markDirty(id);
}
function saveProgress() {
  if (!player || !player.getCurrentTime || !current) return;
  const t = player.getCurrentTime(), d = player.getDuration(), id = current.id;
  const kind = classify(t, d);
  if (kind === "seen") { if (!seen[id]) setSeen(id, true); }                   // effectively finished
  else if (kind === "progress") {                                              // real watching, not a peek
    const p = progress[id];
    if (p && Math.abs(p.t - t) < 1) return;                                    // paused: nothing new to save
    progress[id] = { t, d, at: Date.now() }; delete seen[id];
    save("seen", seen); save("progress", progress); markDirty(id);
  }
}

function closePlayer(skipSave) {
  if (!skipSave) saveProgress();
  pushSync({ now: true });
  clearInterval(timer); clearInterval(skipTimer); uiPlaying = false; clearTimeout(uiT); $("player").classList.remove("hide-ui"); skipper.reset(); $("toast").classList.remove("on");
  try { player && player.destroy(); } catch { /* player already gone */ }
  player = null;
  $("slot").textContent = "";
  $("player").classList.remove("on");
  document.documentElement.classList.remove("lock");
  render();
}
$("speed").value = String(speed);
$("speed").onchange = () => { speed = clampSpeed($("speed").value); save("speed", speed); if (player && player.setPlaybackRate) player.setPlaybackRate(speed); };
const showSkip = () => { $("skipBtn").textContent = "Ad Skip: " + (skipOn ? "On" : "Off"); };
showSkip();
$("skipBtn").onclick = () => { skipOn = !skipOn; save("skipOn", skipOn); showSkip(); toast(skipOn ? "Sponsor skipping on" : "Sponsor skipping off"); };
$("toast").onclick = () => { if (skipper.undo()) $("toast").classList.remove("on"); };
// Landscape: the on-screen buttons fade a few seconds after playback starts.
// Tap the black space beside the video to bring them back.
function showUi() {
  const pl = $("player"); pl.classList.remove("hide-ui"); clearTimeout(uiT);
  if (uiPlaying) uiT = setTimeout(() => pl.classList.add("hide-ui"), 3500);
}
$("player").addEventListener("click", e => { if (!e.target.closest("button,select,iframe")) showUi(); });
$("player").addEventListener("touchstart", e => { if (e.target.closest("button,select")) showUi(); }, { passive: true });
// Size the video box explicitly and tell YouTube's player, so it re-lays out after rotating
function fitPlayer() {
  const slot = $("slot");
  if (matchMedia("(orientation:landscape)").matches) {
    const w = Math.min(innerWidth, innerHeight * 16 / 9);
    slot.style.width = w + "px"; slot.style.height = (w * 9 / 16) + "px";
  } else { slot.style.width = ""; slot.style.height = ""; }
  try { if (player && player.setSize) player.setSize(slot.clientWidth, slot.clientHeight); } catch { /* player not ready yet */ }
}
const refit = () => { showUi(); fitPlayer(); setTimeout(fitPlayer, 300); };
addEventListener("resize", refit); addEventListener("orientationchange", refit);
// Experimental: bring back YouTube's own full-screen button, which opens the system player (with Picture in Picture)
// iPhone/iPad home-screen app only: hand the video to a GoodTube player page in Safari, where Picture in Picture works
const isIOS = () => /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let handoff = load("handoff", "scheme");
function launch(url) {   // different ways of asking iOS to leave the home-screen app; which one works is device-dependent
  if (handoff === "link") { const a = document.createElement("a"); a.href = url; a.target = "_blank"; a.rel = "noopener"; document.body.append(a); a.click(); a.remove(); }
  else if (handoff === "same") location.href = url;
  else if (handoff === "scheme") location.href = url.replace(/^https:/, "x-safari-https:");
  else window.open(url, "_blank");
}
$("hoSel").value = handoff;
$("hoSel").onchange = () => { handoff = $("hoSel").value; save("handoff", handoff); };
const showSafari = () => { $("hoRow").style.display = isIOS() && isStandalone() ? "" : "none"; $("safariBtn").style.display = isIOS() && isStandalone() && !kid ? "" : "none"; };
// A hand-off token lets the Safari page save progress for this one video without knowing the passcode.
// It is fetched when the video opens, because iOS only lets the button leave the app straight from the tap.
const handoffTokens = {};
async function prefetchHandoff(id) {
  if (!syncOn || !isIOS() || !isStandalone() || kid || handoffTokens[id]) return;
  try {
    const r = await fetch(`${API}/handoff`, { method: "POST", headers: { "X-Passcode": pass, "Content-Type": "application/json" }, body: JSON.stringify({ v: id }) });
    if (r.ok) handoffTokens[id] = (await r.json()).token;
  } catch { /* no token: Safari keeps its progress to itself, as before */ }
}
$("safariBtn").onclick = () => {
  if (!current) return;
  saveProgress();
  const t = player && player.getCurrentTime ? Math.floor(player.getCurrentTime()) : 0;
  const q = { v: current.id, t, s: speed, k: skipOn ? 1 : 0, n: current.title || "", a: current.author || "" };
  if (handoffTokens[current.id]) q.h = handoffTokens[current.id];
  awayForHandoff = true;
  launch(WATCH_URL + "?" + new URLSearchParams(q));
  closePlayer();
};
// iOS only offers Picture in Picture in Safari, not in the home-screen app, so the button only appears in Safari
const pipOn = () => pipMode && !isStandalone();
const showPip = () => { $("pipBtn").style.display = isStandalone() ? "none" : ""; $("pipBtn").textContent = "PiP: " + (pipMode ? "On" : "Off"); };
showPip();
$("pipBtn").onclick = () => { pipMode = !pipMode; save("pip", pipMode); showPip(); toast(pipMode ? "PiP on: applies from the next video" : "PiP off: applies from the next video", 3000); };
$("close").onclick = () => closePlayer();
$("toggle").onclick = () => {
  setSeen(current.id, !seen[current.id]);
  closePlayer(true);
};
// Save (and send) when the app is backgrounded or the screen locks; catch up when it comes back
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { if (player) saveProgress(); pushSync({ now: true }); }
  else {
    pullSync().then(() => { if (awayForHandoff) { awayForHandoff = false; render(); } });
    if (!$("player").classList.contains("on") && stale()) refresh();
  }
});
addEventListener("pagehide", () => { if (player) saveProgress(); pushSync({ now: true }); });

// ---- Progress sync through the Worker (D1). Off when the Worker has no database. ----
let syncOn = false, awayForHandoff = false;
let dirty = load("dirty", {});           // {videoId: n}  changed here, not yet sent
let lastSync = load("lastSync", 0);      // server time of the last pull
let pushT = null, pulling = null;
function markDirty(id) {
  dirty[id] = (dirty[id] || 0) + 1; save("dirty", dirty);
  if (syncOn && !pushT) pushT = setTimeout(() => pushSync({ now: true }), 30000);   // at most one send per 30s while playing
}
function pushSync({ now } = {}) {
  if (!now || !syncOn || !pass) return;
  clearTimeout(pushT); pushT = null;
  const ids = Object.keys(dirty).slice(0, 200);
  if (!ids.length) return;
  const sent = Object.fromEntries(ids.map(id => [id, dirty[id]]));
  // keepalive lets the request finish even if the app is being closed or sent to the background
  fetch(`${API}/sync`, {
    method: "POST", keepalive: true,
    headers: { "X-Passcode": pass, "Content-Type": "application/json" },
    body: JSON.stringify({ items: ids.map(id => itemFor(id, seen, progress)) }),
  }).then(r => {
    if (r.status === 501) { syncOn = false; return; }
    if (!r.ok) return;
    for (const id of ids) if (dirty[id] === sent[id]) delete dirty[id];   // keep anything changed again meanwhile
    save("dirty", dirty);
    if (Object.keys(dirty).length) pushSync({ now: true });
  }).catch(() => { /* offline: stays dirty, sent next time */ });
}
function pullSync() {
  if (!syncOn || !pass) return Promise.resolve();
  if (!pulling) pulling = (async () => {
    try {
      for (let page = 0; page < 10; page++) {
        // overlap by 5s so a write that landed while the last pull ran isn't missed
        const r = await fetch(`${API}/sync?since=${Math.max(0, lastSync - 5000)}`, hdr());
        if (r.status === 501) { syncOn = false; return; }
        if (!r.ok) return;
        const d = await r.json();
        if (mergeRemote(d.items, seen, progress, dirty)) {
          save("seen", seen); save("progress", progress);
          if (!$("player").classList.contains("on")) render();
          if ($("linkp").classList.contains("on")) renderLinks();
        }
        lastSync = d.now; save("lastSync", lastSync);
        if (!d.more) return;
      }
    } catch { /* offline: try again next time */ } finally { pulling = null; }
  })();
  return pulling;
}

// ---- Channels ----
let backfilled = false;
async function backfill() {
  if (backfilled || !pass) return; backfilled = true;
  let changed = false, renamed = false;
  for (const c of channels) {
    if (c.avatar && c.name !== c.id) continue;
    try {
      const r = await fetch(`${API}/channel?id=${c.id}`, hdr()); if (!r.ok) continue;
      const d = await r.json();
      if (d.avatar) { c.avatar = d.avatar; changed = true; }
      if (d.name && c.name === c.id) { c.name = d.name; changed = renamed = true; }
    } catch { /* keep the old name and avatar */ }
  }
  if (changed) { save("channels", channels); render(); if (renamed) { chCache = {}; save("chCache", chCache); refresh(); } }
}

const enc = new TextEncoder();
const hashPin = async (pin, salt) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(salt + ":" + pin)))].map(b => b.toString(16).padStart(2, "0")).join("");
let pinRes = null, pinFails = 0, pinWait = 0;
function askPin(title) {
  return new Promise(res => { pinRes = res; $("pinTitle").textContent = title || "Parent PIN"; $("pinmsg").textContent = ""; $("pinIn").value = ""; $("pin").classList.add("on"); $("pinIn").focus(); });
}
$("pinOk").onclick = async () => {
  if (Date.now() < pinWait) { $("pinmsg").textContent = "Too many tries. Wait a moment."; return; }
  const d = load("pinData", null);
  // Fail closed: with no PIN on record nothing unlocks (clearing the site's data resets kids mode)
  if (!d) { $("pinmsg").textContent = "No parent PIN is set on this device. Clear GoodTube's website data to reset kids mode."; return; }
  if ((await hashPin($("pinIn").value, d.salt)) !== d.hash) {
    if (++pinFails >= 5) { pinFails = 0; pinWait = Date.now() + 30000; }
    $("pinmsg").textContent = "Wrong PIN."; $("pinIn").value = ""; return;
  }
  pinFails = 0; $("pin").classList.remove("on"); pinRes(true);
};
$("pinCancel").onclick = () => { $("pin").classList.remove("on"); pinRes(false); };
const applyKidUi = () => { $("edit").textContent = kid ? "Parent" : "Channels"; $("linkBtn").style.display = kid ? "none" : ""; showSafari(); };
function renderKids() {
  const box = $("kids"); box.textContent = "";
  box.append(mkEl("h2", "", "Kids mode"), mkEl("p", "note", "Locks GoodTube to channels you approve. Tap Tags on a channel, then Approve for kids. Leaving kids mode or changing channels needs your PIN."));
  const msg = mkEl("div", "err"); msg.style.cssText = "padding:0 0 8px;text-align:left";
  if (!load("pinData", null)) {
    const row = mkEl("div", "add"), inp = mkEl("input"); inp.type = "password"; inp.inputMode = "numeric"; inp.maxLength = 8; inp.placeholder = "Choose a PIN (4 to 8 digits)";
    row.append(inp, mkEl("button", "", "Save PIN", async () => {
      if (!/^\d{4,8}$/.test(inp.value)) { msg.textContent = "Use 4 to 8 digits."; return; }
      const salt = crypto.randomUUID(); save("pinData", { salt, hash: await hashPin(inp.value, salt) }); renderKids();
    }));
    box.append(row, msg); return;
  }
  if (kid) box.append(mkEl("button", "pill2", "Turn off kids mode", () => { kid = false; save("kid", false); applyKidUi(); renderKids(); renderChannels(); render(); refresh(); }));
  else {
    box.append(mkEl("button", "pill2", "Turn on kids mode", () => {
      if (!channels.some(c => c.kids)) { msg.textContent = "Approve at least one channel first."; return; }
      kid = true; save("kid", true); editing = null; chan = null; applyKidUi(); $("panel").classList.remove("on"); render(); refresh();
    }));
    box.append(mkEl("button", "pill2", "Change PIN", async () => { if (await askPin("Current PIN")) { save("pinData", null); renderKids(); } }));
  }
  box.append(msg);
}

function renderChannels() {
  const box = $("chans"); box.textContent = "";
  const mk = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
  for (const c of channels) {
    const wrap = mk("div", "", "crow"), row = mk("div", "", "row"), info = mk("div"), act = mk("span");
    info.append(mk("div", c.name), mk("div", [...(c.kids ? ["Approved for kids"] : []), ...(c.tags || [])].join(" · ") || "No tags", "ctags"));
    const tb = mk("button", editing === c.id ? "Done" : "Tags"); tb.style.color = "var(--acc)";
    tb.onclick = () => { editing = editing === c.id ? null : c.id; renderChannels(); };
    const rb = mk("button", "Remove");
    rb.onclick = () => { channels = channels.filter(x => x.id !== c.id); save("channels", channels); renderChannels(); };
    act.append(tb, rb); row.append(info, act); wrap.append(row);
    if (editing === c.id) {
      const ed = mk("div", "", "ed"), chips = mk("div", "", "chips");
      for (const t of allTags()) {
        const on = (c.tags || []).includes(t), b = mk("button", t, "chip" + (on ? " on" : ""));
        b.onclick = () => { c.tags = on ? c.tags.filter(x => x !== t) : [...(c.tags || []), t]; save("channels", channels); renderChannels(); };
        chips.append(b);
      }
      const add = mk("div", "", "add"), inp = mk("input"); inp.placeholder = "New tag, e.g. Science"; inp.maxLength = 24;
      const ab = mk("button", "Add");
      ab.onclick = () => {
        const t = inp.value.trim(); if (!t) return;
        const name = allTags().find(x => x.toLowerCase() === t.toLowerCase()) || t;
        if (!(c.tags || []).includes(name)) c.tags = [...(c.tags || []), name];
        save("channels", channels); renderChannels();
      };
      const ap = mk("button", c.kids ? "✓ Approved for kids" : "Approve for kids", "chip" + (c.kids ? " on" : "")); ap.style.marginBottom = "10px";
      ap.onclick = () => { c.kids = !c.kids; save("channels", channels); renderChannels(); };
      add.append(inp, ab); ed.append(ap, chips, add); wrap.append(ed);
    }
    box.append(wrap);
  }
}
$("edit").onclick = async () => { if (kid && !(await askPin("Parent PIN"))) return; $("panel").classList.add("on"); renderChannels(); renderKids(); };
$("done").onclick = () => {
  editing = null;
  $("panel").classList.remove("on");
  videos = videos.filter(v => channels.some(c => c.id === v.cid));
  render(); refresh();
};
$("addBtn").onclick = async () => {
  const val = $("handle").value.trim().replace(/\/+$/, ""); if (!val) return;
  $("msg").textContent = "Looking up…";
  try {
    let ch;
    if (CHANNEL_RE.test(val)) ch = { id: val, name: val };
    else {
      const r = await fetch(`${API}/resolve?handle=${encodeURIComponent(val)}`, hdr());
      if (r.status === 401) { forgetPass(); $("panel").classList.remove("on"); return showLock("Passcode not accepted."); }
      if (!r.ok) throw 0;
      ch = await r.json();
      if (!CHANNEL_RE.test(ch.id || "")) throw 0;
    }
    if (!channels.some(c => c.id === ch.id)) channels.push(ch);
    save("channels", channels); $("handle").value = ""; $("msg").textContent = ""; renderChannels();
  } catch { $("msg").textContent = "Couldn't find that channel. Check the handle or paste its UC… ID."; }
};
// ---- Back button / back gesture closes the top-most screen instead of leaving the app ----
const dom = (id, btn) => ({ isOpen: () => $(id).classList.contains("on"), close: () => $(btn).click() });
const LAYERS = [dom("player", "close"), dom("panel", "done"), dom("help", "helpDone"), dom("linkp", "linkDone"), dom("pin", "pinCancel"),
  { isOpen: () => !!chan, close: () => backToFeed() }];
let stack = [], sentinel = false, skipPops = 0, settleT = null;
function settle() {
  clearTimeout(settleT);
  settleT = setTimeout(() => {
    if (stack.length && !sentinel) { history.pushState({ gt: 1 }, ""); sentinel = true; }
    else if (!stack.length && sentinel) { skipPops++; sentinel = false; history.back(); }
  }, 250);
}
function syncLayers() {
  for (const l of LAYERS) { const i = stack.indexOf(l); if (l.isOpen()) { if (i < 0) stack.push(l); } else if (i >= 0) stack.splice(i, 1); }
  settle();
}
for (const id of ["player", "panel", "help", "linkp", "pin"]) new MutationObserver(syncLayers).observe($(id), { attributes: true, attributeFilter: ["class"] });
addEventListener("popstate", () => {
  if (skipPops) { skipPops--; return; }
  sentinel = false;
  const l = stack.pop(); if (l) l.close();
  syncLayers();
});
$("refresh").onclick = () => refresh(true);

// ---- Play a link ----
let linked = load("linked", []).filter(v => v && isVid(v.id));   // [{id, title, author, cid}] newest first
function renderLinks() {
  const box = $("linkList"); box.textContent = "";
  if (!linked.length) { box.append(mkEl("div", "note", "Nothing yet. Links you play appear here.")); return; }
  for (const v of linked) {
    const row = mkEl("div", "lrow"), p = progress[v.id];
    const status = seen[v.id] ? "Watched" : p ? Math.round(p.t / p.d * 100) + "% watched" : "";
    const t = mkEl("button", "lt"); t.append(mkEl("div", "", v.title), mkEl("div", "ls", [v.author, status].filter(Boolean).join(" • ")));
    t.onclick = () => { $("linkp").classList.remove("on"); play(v); };
    row.append(t, mkEl("button", "rm", "Remove", () => { linked = linked.filter(x => x.id !== v.id); save("linked", linked); renderLinks(); }));
    box.append(row);
  }
}
async function playLink(input) {
  const id = parseVid(input), msg = $("linkMsg");
  if (!id) { msg.textContent = "That doesn't look like a YouTube link."; return; }
  msg.textContent = "Looking up…";
  let v = { id, title: "YouTube video", author: "", published: null };
  try {
    const r = await fetch(`${API}/video?id=${id}`, hdr());
    if (r.status === 401) { forgetPass(); $("linkp").classList.remove("on"); return showLock("Passcode not accepted."); }
    if (r.status === 404) { msg.textContent = "That video can't be played here. It may be private, removed, or not allowed to be embedded."; return; }
    if (r.ok) { const d = await r.json(); v.title = d.title || v.title; v.author = d.author || ""; }
  } catch { /* network trouble: play anyway with a placeholder title */ }
  const ch = v.author && channels.find(c => c.name.toLowerCase() === v.author.toLowerCase());
  if (ch) v.cid = ch.id;
  linked = [v, ...linked.filter(x => x.id !== id)].slice(0, 30); save("linked", linked);
  msg.textContent = ""; $("linkIn").value = ""; $("linkp").classList.remove("on");
  play(v);
}
$("linkBtn").onclick = () => { $("linkMsg").textContent = ""; renderLinks(); $("linkp").classList.add("on"); };
$("linkDone").onclick = () => $("linkp").classList.remove("on");
$("linkGo").onclick = () => playLink($("linkIn").value);
$("linkPaste").onclick = async () => {
  try { const t = await navigator.clipboard.readText(); $("linkIn").value = t; playLink(t); }
  catch { $("linkMsg").textContent = "Couldn't read the clipboard. Paste into the box instead."; }
};
// A link can also arrive as ?v=<id or link>, e.g. from an iOS Shortcut
const qp = new URLSearchParams(location.search);
let pendingV = qp.get("v") || qp.get("url") || qp.get("text") || qp.get("title");
function openPending() {
  if (!pendingV || !pass || kid) return;
  const x = pendingV; pendingV = null; history.replaceState(null, "", location.pathname); playLink(x);
}
const probe = document.createElement("div");
probe.style.cssText = "position:fixed;visibility:hidden;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)";
document.body.append(probe);
$("helpBtn").onclick = () => {
  const c = getComputedStyle(probe);
  $("dbg").textContent = `Screen ${innerWidth}×${innerHeight}, safe insets top/right/bottom/left: ${[c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft].map(parseInt).join("/")}`;
  $("help").classList.add("on");
};
$("helpDone").onclick = () => $("help").classList.remove("on");

let cfg = load("cfg", {}), betaApplied = false;
function applyConfig() {
  syncOn = !!cfg.sync;
  IS_BETA = !!cfg.liveHost && location.hostname !== cfg.liveHost;   // any address other than the live one counts as beta
  WATCH_URL = cfg.watchUrl || (location.origin + "/watch.html");   // the Safari link works even on the app's own address
  const verText = `GoodTube v${VERSION} · ${BUILD_NOTE}${IS_BETA ? " · BETA" : ""}`;
  $("ver").textContent = verText + " · tap to reload";
  $("verHelp").textContent = "Version: " + verText;
  if (IS_BETA && !betaApplied) {
    betaApplied = true;
    document.title = "GoodTube Beta";
    const mt = document.querySelector('meta[name="apple-mobile-web-app-title"]'); if (mt) mt.content = "GoodTube Beta";
    const ic = document.querySelector('link[rel="apple-touch-icon"]'); if (ic) ic.href = "icon-beta.png";
    const tag = mkEl("span", "", "BETA"); tag.style.cssText = "background:#f59e0b;color:#000;font-size:10px;font-weight:700;border-radius:6px;padding:1px 6px;margin-left:8px;letter-spacing:0";
    document.querySelector("header .logo").append(tag);
  }
  showSafari();
}
applyConfig();
fetch(`${API}/config`).then(r => r.ok ? r.json() : null).then(c => { if (c) { cfg = c; save("cfg", c); applyConfig(); pullSync(); } }).catch(() => {});
// Tap the version to clear cached copies of the app and reload it fresh
$("ver").onclick = async () => {
  try {
    for (const k of await caches.keys()) await caches.delete(k);
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  } catch { /* caches or service worker unavailable: just reload */ }
  location.reload();
};

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
// Keep stored history bounded: newest 3000 watched, 500 part-watched (anything still in the feed is kept)
{
  const keep = new Set([...videos.map(v => v.id), ...linked.map(v => v.id)]);
  seen = prune(seen, 3000, keep); progress = prune(progress, 500, keep);
  save("seen", seen); save("progress", progress);
}
applyKidUi(); render(); if (stale()) refresh(); else pullSync(); openPending();
