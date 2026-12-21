import { load, save, isVid, timeOfDay, CHANNEL_RE, parseVid, clampSpeed, classify, makeSkipper, itemFor, mergeRemote, prune, projectKv, diffKv, applyKv, playNeeds, mindStale, mindLeft } from "./shared.js";

const VERSION = "2.7";            // bumped with every update so you can tell a change has landed
const BUILD_NOTE = "Mindful mode";
const API = "/api";   // the API lives on the same address as the app (one Worker serves both)
let IS_BETA = false, WATCH_URL = "";   // filled in from the Worker's /api/config

const $ = id => document.getElementById(id);
// A device handed to a child runs kid.html instead; nothing below starts on it (see the end of this file)
const CHILD_DEVICE = load("child", null);
if (CHILD_DEVICE) location.replace("/kid.html");

// ---- Signing in ----
// Two ways in: a passcode (sent with each request; progress stays on this device) or an account
// (username + password; the Worker sets an httpOnly session cookie this code never sees; everything syncs).
let pass = load("pass", "");
let account = load("account", null);   // {username} while signed in to an account
const authed = () => !!pass || !!account;
const hdr = () => (pass ? { headers: { "X-Passcode": pass } } : {});
const postJson = (path, body) => fetch(`${API}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
class AuthError extends Error {}
function forgetPass() { pass = ""; save("pass", ""); }

let authTab = "pass";
function showAuth(tab) {
  const accounts = !!cfg.accounts;
  authTab = tab;
  if (!accounts) tab = "pass";
  for (const t of ["pass", "login", "signup"]) {
    $("f_" + t).hidden = t !== tab;
    const b = $("tab_" + t); b.classList.toggle("on", t === tab); b.hidden = !accounts; b.setAttribute("aria-selected", t === tab);
  }
  $("su_passRow").hidden = !!pass;   // a passcode user creating an account doesn't retype the passcode
  $("lockCancel").hidden = !authed();
}
function showLock(msg, tab) {
  if (msg === undefined && $("lock").classList.contains("on")) return;   // already showing: keep its message
  $("lockmsg").textContent = msg || "";
  showAuth(tab || (load("lastUser", "") && cfg.accounts ? "login" : "pass"));
  $("lock").classList.add("on");
}
for (const t of ["pass", "login", "signup"]) $("tab_" + t).onclick = () => { $("lockmsg").textContent = ""; showAuth(t); };
$("lockCancel").onclick = () => $("lock").classList.remove("on");

// A request came back 401: the passcode was revoked, or the account session expired or was signed out elsewhere.
function authLost() {
  $("refresh").textContent = "↻";
  for (const id of ["panel", "linkp"]) $(id).classList.remove("on");
  if (account) { account = null; save("account", null); syncOn = false; return showLock("You've been signed out. Please sign in again.", "login"); }
  forgetPass(); showLock("Passcode not accepted.", "pass");
}

$("f_pass").onsubmit = async e => {
  e.preventDefault();
  const v = $("pass").value.trim(); if (!v) return;
  $("lockmsg").textContent = "Checking…";
  try {
    const r = await fetch(`${API}/check`, { headers: { "X-Passcode": v } });
    if (r.status === 401) { $("lockmsg").textContent = "Passcode not accepted."; return; }
    if (r.status === 429) { $("lockmsg").textContent = "Too many tries. Wait a minute."; return; }
    if (!r.ok) throw 0;
    if (account) await signOutAccount({ quiet: true });
    pass = v; save("pass", pass); $("pass").value = ""; $("lockmsg").textContent = "";
    $("lock").classList.remove("on"); refresh(); openPending();
  } catch { $("lockmsg").textContent = "Couldn't reach the server."; }
};
const LOGIN_ERRORS = {
  401: { login: "Username or password not recognised.", passcode: "Passcode not accepted." },
  409: { taken: "That username is taken. Try another." },
  400: { username: "Usernames are 3 to 32 letters, numbers, dots, dashes or underscores.", password: "Use a password of at least 12 characters." },
};
async function accountRequest(path, body) {
  $("lockmsg").textContent = path === "/signup" ? "Creating your account…" : "Signing in…";
  let r;
  try { r = await postJson(path, body); } catch { $("lockmsg").textContent = "Couldn't reach the server."; return null; }
  if (r.ok) return (await r.json()).username;
  const err = (await r.json().catch(() => ({}))).error;
  $("lockmsg").textContent = r.status === 429 ? "Too many tries. Wait a minute."
    : r.status === 501 ? "Accounts aren't set up on this GoodTube server."
    : (LOGIN_ERRORS[r.status] || {})[err] || "Something went wrong. Try again.";
  return null;
}
$("f_login").onsubmit = async e => {
  e.preventDefault();
  const username = await accountRequest("/login", { username: $("li_user").value.trim(), password: $("li_pw").value });
  if (username) { $("li_pw").value = ""; signedIn(username); }
};
$("f_signup").onsubmit = async e => {
  e.preventDefault();
  if ($("su_pw").value !== $("su_pw2").value) { $("lockmsg").textContent = "The two passwords don't match."; return; }
  const passcode = pass || $("su_pass").value.trim();
  const username = await accountRequest("/signup", { passcode, username: $("su_user").value.trim(), password: $("su_pw").value });
  if (username) { for (const id of ["su_pw", "su_pw2", "su_pass"]) $(id).value = ""; signedIn(username); }
};

// After signing in, this device's channels and progress are merged into the account: the server's copy wins
// where both have something, and anything only this device has is added. Signing in as someone else first
// clears what the previous account left on this device.
function signedIn(username) {
  if (load("lastUser", "") && load("lastUser", "") !== username) clearSynced();
  account = { username }; save("account", account); save("lastUser", username);
  forgetPass();
  lastSync = 0; save("lastSync", 0); kvSnap = {}; save("kvSnap", kvSnap);
  syncOn = !!cfg.sync;
  $("lockmsg").textContent = ""; $("lock").classList.remove("on");
  toast(`Signed in as ${username}`);
  if ($("panel").classList.contains("on")) { renderChannels(); renderChildren(true); renderAccount(); }
  checkAsks();
  pullSync().then(() => refresh());
  openPending();
}
// Removes everything that belongs to an account from this device (settings like speed are kept).
function clearSynced() {
  channels = []; linked = []; videos = []; seen = {}; progress = {}; chCache = {}; dirty = {}; kvDirty = {}; kvSnap = {}; lastSync = 0;
  for (const [k, v] of Object.entries({ channels, linked, videos, seen, progress, chCache, dirty, kvDirty, kvSnap, lastSync })) save(k, v);
}
async function signOutAccount({ all = false, quiet = false } = {}) {
  await pushSync({ now: true });   // send anything unsent before the session ends
  try { await postJson("/logout", { all }); } catch { /* offline: the cookie still expires on its own */ }
  account = null; save("account", null); syncOn = false;
  clearSynced(); save("lastUser", "");
  if (!quiet) { $("panel").classList.remove("on"); render(); showLock("Signed out. Your channels and progress are kept in your account.", "login"); }
}

// ---- Account panel (inside Channels) ----
function renderAccount() {
  const box = $("acct"); box.textContent = "";
  const msg = mkEl("div", "err"); msg.style.cssText = "padding:0 0 8px;text-align:left";
  if (account) {
    box.append(mkEl("h2", "", "Account"),
      mkEl("p", "note", `Signed in as ${account.username}. Your channels, tags, links, progress and speed sync to every device you sign in on.`));
    const pwRow = mkEl("div", "add"), cur = mkEl("input"), nw = mkEl("input");
    cur.type = nw.type = "password"; cur.placeholder = "Current password"; nw.placeholder = "New password (12+ characters)";
    cur.autocomplete = "current-password"; nw.autocomplete = "new-password";
    pwRow.style.flexDirection = "column"; pwRow.hidden = true;
    pwRow.append(cur, nw, mkEl("button", "", "Change password", async () => {
      msg.textContent = "Saving…";
      try {
        const r = await postJson("/password", { current: cur.value, password: nw.value });
        msg.textContent = r.ok ? "Password changed. Other devices have been signed out." : r.status === 401 ? "Current password not recognised."
          : r.status === 400 ? "Use a password of at least 12 characters." : r.status === 429 ? "Too many tries. Wait a minute." : "Couldn't change it. Try again.";
        if (r.ok) { cur.value = nw.value = ""; pwRow.hidden = true; }
      } catch { msg.textContent = "Couldn't reach the server."; }
    }));
    box.append(mkEl("button", "pill2", "Change password", () => { pwRow.hidden = !pwRow.hidden; }), pwRow,
      mkEl("button", "pill2", "Sign out", () => signOutAccount()),
      mkEl("button", "pill2", "Sign out on every device", () => signOutAccount({ all: true })));
    const del = mkEl("button", "pill2", "Delete account");
    del.style.color = "#b42318";
    del.onclick = async () => {
      const pw = prompt("This deletes your account and everything synced to it. Type your password to confirm.");
      if (!pw) return;
      try {
        const r = await postJson("/account/delete", { password: pw });
        if (!r.ok) { msg.textContent = r.status === 401 ? "Password not recognised." : "Couldn't delete it. Try again."; return; }
        account = null; save("account", null); syncOn = false; clearSynced(); save("lastUser", "");
        $("panel").classList.remove("on"); render(); showLock("Your account has been deleted.", "pass");
      } catch { msg.textContent = "Couldn't reach the server."; }
    };
    box.append(del, msg);
    renderPeople(box);
    return;
  }
  box.append(mkEl("h2", "", "Account"));
  if (cfg.accounts) {
    box.append(mkEl("p", "note", "You're using a passcode, so progress stays on this device. Create an account (or sign in) to sync your channels, progress and settings across devices."),
      mkEl("button", "pill2", "Create an account", () => showLock("", "signup")),
      mkEl("button", "pill2", "Sign in to an account", () => showLock("", "login")));
  }
  box.append(mkEl("button", "pill2", "Forget passcode", () => { forgetPass(); $("panel").classList.remove("on"); showLock(""); }));
}

/** For admins (usernames in the Worker's ADMINS setting): everyone with an account, and Remove. Hidden for everyone else. */
async function renderPeople(box) {
  let users;
  try {
    const r = await fetch(`${API}/admin/users`);
    if (!r.ok) return;   // not an admin: nothing to show
    users = (await r.json()).users;
  } catch { return; }
  if (!$("panel").classList.contains("on") || !box.isConnected) return;
  const sec = mkEl("div", "people"), msg = mkEl("div", "err");
  sec.append(mkEl("h2", "", "People with accounts"),
    mkEl("p", "note", "Only you see this, because your username is in the Worker's ADMINS setting. Removing an account deletes everything stored for it and signs it out on every device."));
  const day = t => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  for (const u of users) {
    const row = mkEl("div", "prow"), info = mkEl("div");
    const facts = [`joined ${day(u.created)}`, u.lastSeen ? `active ${ago(u.lastSeen)}` : "not signed in",
      `${u.devices} device${u.devices === 1 ? "" : "s"}`];
    if (u.children) facts.push(`${u.children} child${u.children === 1 ? "" : "ren"}`);
    facts.push(u.passcode ? `passcode ${u.passcode}` : "an old passcode");
    info.append(mkEl("div", "kvt", u.username + (u.you ? " (you)" : u.admin ? " (admin)" : "")), mkEl("div", "ctags", facts.join(" · ")));
    row.append(info);
    if (!u.you && !u.admin) {
      row.append(mkEl("button", "kvh kdel", "Remove", async () => {
        const pw = prompt(`Remove ${u.username}'s account? Their channels, progress and any children's profiles are deleted, and they're signed out everywhere. They can only make a new account with a current passcode.\n\nType your own password to confirm.`);
        if (!pw) return;
        msg.textContent = "Removing…";
        try {
          const r = await postJson("/admin/delete", { username: u.username, password: pw });
          msg.textContent = r.ok ? `${u.username}'s account has been removed.` : r.status === 401 ? "Password not recognised."
            : r.status === 429 ? "Too many tries. Wait a minute." : "Couldn't remove it. Try again.";
          if (r.ok) { toast(`${u.username}'s account has been removed.`, 3000); sec.remove(); renderPeople(box); }
        } catch { msg.textContent = "Couldn't reach the server."; }
      }));
    }
    sec.append(row);
  }
  sec.append(msg);
  box.append(sec);
}

// ---- Mindful mode ----
// When it's on, GoodTube asks how long you want to watch whenever you open it after an hour away, shows only
// videos that fit in the time left (at your playback speed, from where you left off), counts only time spent
// playing, and offers a calm stop when the time's up. The setting syncs; the session belongs to this device.
const minsText = s => { const m = Math.max(1, Math.ceil(s / 60)); return `${m} minute${m === 1 ? "" : "s"}`; };
const watchedText = s => { const m = Math.max(1, Math.round(s / 60)); return `${m} minute${m === 1 ? "" : "s"}`; };
const clock = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, "0"); return h ? `${h}:${String(m).padStart(2, "0")}:${x}` : `${m}:${x}`; };
const mindOn = () => mindful && !!mind && !mindStale(mind);
let mindLast = 0, mindWarned = false, mindSaveAt = 0;
function saveMind() { save("mindSession", mind); showMindPill(); }
function mindNote(bold, rest = "") { const n = mkEl("div", "mindnote"); if (bold) n.append(mkEl("b", "", bold)); n.append(document.createTextNode(rest)); return n; }

/** The time-left chip at the start of the filter row. */
function showMindPill() {
  const pill = $("mindPill"), on = mindOn();
  if (!!pill !== on) return renderFilters();
  if (!on) return;
  const left = mindLeft(mind);
  pill.textContent = mind.budget === null ? "No limit" : mind.over ? "Time's up" : `${Math.ceil(left / 60)} min left`;
  pill.classList.toggle("low", mind.budget !== null && (mind.over || left < 300));
}

/** The full-screen question: "How long do you want to watch?", or what to do with the current session. */
function showMindSheet(kind) {
  const sheet = $("mind"), btns = $("mindBtns"); btns.textContent = "";
  const b = (text, fn, cls = "") => btns.append(mkEl("button", cls, text, fn));
  if (kind === "session" && mindOn()) {
    $("mindTitle").textContent = mind.budget === null ? "No time limit" : mind.over ? "Time's up" : `${minsText(mindLeft(mind))} left`;
    $("mindText").textContent = `You've watched for ${watchedText(mind.used || 0)} this session.`;
    if (mind.budget !== null) b("5 more minutes", () => { mindMore(300); closeMindSheet(); }, "main");
    b("Start a new session", () => showMindSheet("ask"));
    b("End this session", () => { mind = { budget: 0, used: mind.used || 0, at: Date.now(), over: true }; saveMind(); closeMindSheet(); render(); });
    b("Back", closeMindSheet, "quiet");
  } else {
    $("mindTitle").textContent = "How long do you want to watch?";
    $("mindText").textContent = "GoodTube will show only videos that fit, and let you know when the time's up.";
    const grid = mkEl("div", "mgrid");
    for (const m of [15, 30, 45, 60]) grid.append(mkEl("button", m === 30 ? "main" : "", `${m} minutes`, () => startMind(m * 60)));
    btns.append(grid);
    b("No limit this time", () => startMind(null));
    b("Turn off mindful mode", () => { setMindful(false); closeMindSheet(); }, "quiet");
  }
  sheet.classList.add("on");
}
function closeMindSheet() { $("mind").classList.remove("on"); }
function startMind(budget) {
  mind = { budget, used: 0, at: Date.now(), over: false }; mindWarned = false;
  saveMind(); closeMindSheet(); window.scrollTo(0, 0); render(); fetchLengths();
}
function mindMore(secs) {
  mind.budget = Math.max(mind.budget || 0, mind.used || 0) + secs; mind.over = false; mind.at = Date.now(); mindWarned = false;
  saveMind(); render();
}
/** Asks if mindful mode is on and there's no session from the last hour. Not over a playing video or the lock screen. */
function maybeAskMind() {
  if (!mindful || CHILD_DEVICE || !authed() || $("player").classList.contains("on") || $("lock").classList.contains("on")) return;
  if (mindStale(mind)) showMindSheet("ask");
  else { mind.at = Date.now(); saveMind(); }
}
function setMindful(on) {
  mindful = on; save("mindful", on); noteLocal();
  if (!on) { mind = null; save("mindSession", null); closeMindSheet(); } else mind = null;
  showMindPill(); render(); renderMindSetting();
}
function mindOverBlock() {
  const box = mkEl("div", "mindover");
  box.append(mkEl("h2", "", "That's your time"),
    mkEl("p", "note", `You watched for ${watchedText(mind.used || 0)}. Nice one.`),
    mkEl("button", "pill2", "5 more minutes", () => mindMore(300)),
    mkEl("button", "pill2", "Start a new session", () => showMindSheet("ask")));
  return box;
}
function renderMindSetting() {
  const box = $("mindset"); box.textContent = "";
  const lab = mkEl("label", "kcheck"), cb = mkEl("input"); cb.type = "checkbox"; cb.checked = mindful;
  cb.onchange = () => setMindful(cb.checked);
  lab.append(cb, mkEl("span", "", "Ask how long I want to watch"));
  box.append(mkEl("h2", "", "Mindful watching"), lab,
    mkEl("p", "note", "When you open GoodTube after an hour away, it asks how long you want to watch, then shows only videos that fit in that time, at your playback speed. Only time spent playing counts. When the time's up you can finish the video or stop. Videos opened in Safari aren't counted."));
}

// Count playing time once a second
setInterval(() => {
  const now = performance.now(), dt = Math.min(5, (now - mindLast) / 1000); mindLast = now;
  if (!player || !uiPlaying || !mindOn() || dt <= 0) return;
  mind.used = (mind.used || 0) + dt; mind.at = Date.now();
  if (Date.now() - mindSaveAt > 5000) { mindSaveAt = Date.now(); saveMind(); } else showMindPill();
  if (mind.budget === null) return;
  const left = mindLeft(mind);
  if (left <= 60 && !mindWarned) { mindWarned = true; toast("1 minute left", 3000); }
  if (left <= 0 && $("mindUp").hidden) mindTimeUp();
}, 1000);
function mindTimeUp() {
  try { player.pauseVideo(); } catch { /* player not ready */ }
  saveMind();
  let rest = 0;
  try { rest = Math.max(0, (player.getDuration() - player.getCurrentTime()) / speed); } catch { /* unknown */ }
  $("mindUpText").textContent = `You set ${minsText(mind.budget)}.` + (rest > 20 ? ` This video has ${minsText(rest)} to go.` : "");
  $("mindFinish").hidden = rest <= 20;
  $("mindFinish").textContent = `Finish this video (${minsText(rest)})`;
  $("mindFinish").onclick = () => { mindMore(Math.ceil(rest) + 15); $("mindUp").hidden = true; try { player.playVideo(); } catch { /* ignore */ } };
  $("mindStop").onclick = () => { mind.over = true; saveMind(); closePlayer(); };
  $("mindUp").hidden = false;
}

/** Looks up lengths this device doesn't know yet, 50 at a time, then redraws. */
let lengthsBusy = false;
async function fetchLengths() {
  if (!mindOn() || !cfg.kids || lengthsBusy) return;
  const need = [...new Set(videos.map(v => v.id))].filter(id => !(id in lengths));
  if (!need.length) return;
  lengthsBusy = true;
  try {
    for (let i = 0; i < need.length && i < 200; i += 50) {
      const ids = need.slice(i, i + 50);
      const r = await fetch(`${API}/lengths?ids=${ids.join(",")}`, hdr());
      if (!r.ok) break;
      const got = (await r.json()).lengths || {};
      for (const id of ids) lengths[id] = got[id] || 0;
    }
    // Keep only videos still in the feed (and a few hundred at most)
    const keep = new Set(videos.map(v => v.id));
    lengths = Object.fromEntries(Object.entries(lengths).filter(([id]) => keep.has(id)).slice(-500));
    save("lengths", lengths);
  } catch { /* offline: try again after the next refresh */ } finally { lengthsBusy = false; }
  if (!$("player").classList.contains("on")) render();
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) maybeAskMind(); });

let lastOk = load("lastOk", 0), chCache = load("chCache", {});
const stale = () => !videos.length || Date.now() - lastOk > 600000;
let filter = load("filter", ""), chan = null, feedY = 0;
let editing = null;
let channels = load("channels", []);   // [{id, name}]
let seen = load("seen", {});           // {videoId: time marked}  finished or marked watched (older versions stored 1)
let progress = load("progress", {});   // {videoId: {t, d, at}}  partly watched
let videos = load("videos", []).filter(v => v && isVid(v.id));
let speed = clampSpeed(load("speed", 1.25));
let skipTimer = null, toastT = null, skipOn = load("skipOn", true);
let mindful = load("mindful", false);     // mindful mode: ask how long to watch, show only videos that fit (synced)
let mind = load("mindSession", null);     // this device's session: {budget: seconds or null for no limit, used, at, over}
let lengths = load("lengths", {});        // {videoId: seconds}; 0 = unknown (live, or YouTube couldn't say)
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
// Channels marked "children's channel" stay out of your feed; the Children's filter shows only them.
const KIDS_FILTER = "\u0000children";
const visible = () => channels.filter(c => !!c.kidsOnly === (filter === KIDS_FILTER));
const hasKidsChannels = () => channels.some(c => c.kidsOnly);
let kidsSeen = load("kidsSeen", 0);   // when you last looked at the Children's filter, for its "new" count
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
  const box = $("filters"), kids = hasKidsChannels(), tags = filter === KIDS_FILTER ? [] : allTags(); box.textContent = "";
  box.style.display = (tags.length || kids || mindOn()) && !chan ? "flex" : "none";
  if (mindOn()) { const m = mkEl("button", "chip mindchip", "", () => showMindSheet("session")); m.id = "mindPill"; box.append(m); showMindPill(); }
  const pick = t => () => { filter = t; save("filter", t); render(); window.scrollTo(0, 0); };
  if (tags.length || kids) for (const t of ["", ...tags]) box.append(mkEl("button", "chip" + (filter === t ? " on" : ""), t || "All", pick(t)));
  if (kids) {
    const kidIds = new Set(channels.filter(c => c.kidsOnly).map(c => c.id));
    const fresh = filter === KIDS_FILTER ? 0 : videos.filter(v => kidIds.has(v.cid) && new Date(v.published).getTime() > kidsSeen).length;
    const b = mkEl("button", "chip kidchip" + (filter === KIDS_FILTER ? " on" : ""), fresh ? `Children's · ${fresh} new` : "Children's", pick(KIDS_FILTER));
    box.append(b);
  }
  if (filter === KIDS_FILTER) { kidsSeen = Date.now(); save("kidsSeen", kidsSeen); }
}
function card(v) {
  const c = chOf(v), d = mkEl("div", "v" + (seen[v.id] ? " seen" : ""));
  const open = mkEl("button", "open", "", () => play(v)), th = mkEl("div", "th");
  const img = document.createElement("img"); img.loading = "lazy"; img.alt = ""; img.src = `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`; th.append(img);
  const p = progress[v.id];
  if (p && !seen[v.id]) { const bar = document.createElement("i"); bar.style.width = Math.min(100, p.t / p.d * 100) + "%"; th.append(bar); }
  if (lengths[v.id]) th.append(mkEl("span", "len", clock(lengths[v.id])));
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
  if (filter && !(filter === KIDS_FILTER ? hasKidsChannels() : allTags().includes(filter))) { filter = ""; save("filter", ""); }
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
  const cur = chan && channels.find(c => c.id === chan);
  let shown = videos.filter(v => visible().includes(chOf(v)));
  if (cur) {
    const info = mkEl("div"); info.append(mkEl("div", "cname", cur.name), mkEl("div", "ctags", (cur.tags || []).join(" · ")));
    const back = mkEl("button", "back", "‹", backToFeed); back.setAttribute("aria-label", "Back");
    const head = mkEl("div", "chead"); head.append(back, avatar(cur, 56), info); el.append(head);
    shown = shown.filter(v => chOf(v) === cur);
  } else if (filter && filter !== KIDS_FILTER) shown = shown.filter(v => tagsFor(v).includes(filter));
  if (mindOn() && mind.budget !== null) {
    if (mind.over) { el.append(mindOverBlock()); window.scrollTo(0, 0); syncLayers(); return; }
    const left = mindLeft(mind);
    if (!cfg.kids) el.append(mindNote("", "This GoodTube can't look up video lengths, so it's showing everything. Your time still counts down."));
    else {
      const fit = shown.filter(v => { const n = playNeeds(lengths[v.id], progress[v.id], !!seen[v.id], speed); return n !== null && n <= left; });
      const waiting = shown.some(v => !(v.id in lengths));
      const hidden = shown.length - fit.length;
      el.append(mindNote(`${fit.length} video${fit.length === 1 ? "" : "s"}`, ` fit in your ${minsText(left)}` +
        (hidden ? ` · ${hidden} longer one${hidden === 1 ? "" : "s"} hidden` : "") + (waiting ? " · checking lengths…" : "")));
      shown = fit;
    }
  }
  if (!shown.length && (cur || filter) && !mindOn()) el.append(mkEl("div", "empty", cur ? "No videos loaded for this channel yet." : `No videos tagged "${filter}" yet.`));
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
/** Newest first: up to 80 videos for your feed plus up to 40 from children's channels, so neither crowds out the other. */
function capFeed(list) {
  const kidIds = new Set(channels.filter(c => c.kidsOnly).map(c => c.id));
  const sorted = list.sort((a, b) => new Date(b.published) - new Date(a.published));
  const mine = sorted.filter(v => !kidIds.has(v.cid)).slice(0, 80), kids = sorted.filter(v => kidIds.has(v.cid)).slice(0, 40);
  return mine.concat(kids).sort((a, b) => new Date(b.published) - new Date(a.published));
}
async function doRefresh(force) {
  if (!authed()) return showLock();
  if (!channels.length) { pullSync(); return render(); }
  $("refresh").textContent = "…";
  try {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    let throttled = false;
    const ttl = (force ? 3 : 15) * 60000;   // reuse a channel's feed fetched recently
    const results = await pool(channels, 4, async c => {   // every channel, children's too, so the Children's filter is ready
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
    if (results.some(r => r.status === "rejected" && r.reason instanceof AuthError)) return authLost();
    const ok = results.filter(r => r.status === "fulfilled").flatMap(r => r.value);
    const failedRs = results.filter(r => r.status === "rejected").map(r => r.reason);
    const failedList = failedRs.map(e => e.message);
    const failedIds = channels.filter((c, i) => results[i].status === "rejected").map(c => c.id);
    if (ok.length) {
      // keep last-known videos from any channel that failed this time
      videos = capFeed(ok.concat(videos.filter(v => failedIds.includes(v.cid))));
      save("videos", videos);
    }
    const why0 = (failedRs.find(e => e.why) || {}).why;
    const msg = !failedRs.length ? "" : failedRs.length > 3
      ? `Couldn't load ${failedRs.length} of ${results.length} channels (${[...new Set(failedRs.filter(e => e.code !== "skipped").map(e => e.code))].join(", ")}${why0 ? "; YouTube replied " + why0 : ""}).${throttled ? " YouTube is limiting requests, so I stopped early." : ""} Showing saved videos. Wait 10 to 15 minutes before trying again.`
      : "Couldn't load: " + failedList.join(", ");
    if (!failedRs.length) { lastOk = Date.now(); save("lastOk", lastOk); }
    fetchLengths();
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
          uiPlaying = e.data === 1; showUi(); mindLast = performance.now();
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
  $("mindUp").hidden = true;
  // Less than a minute left: the session is over rather than showing an empty list
  if (mindOn() && mind.budget !== null && mindLeft(mind) < 60) { mind.over = true; saveMind(); }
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
$("speed").onchange = () => { speed = clampSpeed($("speed").value); save("speed", speed); noteLocal(); if (player && player.setPlaybackRate) player.setPlaybackRate(speed); };
const showSkip = () => { $("skipBtn").textContent = "Ad Skip: " + (skipOn ? "On" : "Off"); };
showSkip();
$("skipBtn").onclick = () => { skipOn = !skipOn; save("skipOn", skipOn); noteLocal(); showSkip(); toast(skipOn ? "Sponsor skipping on" : "Sponsor skipping off"); };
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
const showSafari = () => { $("hoRow").style.display = isIOS() && isStandalone() ? "" : "none"; $("safariBtn").style.display = isIOS() && isStandalone() ? "" : "none"; };
// The Safari page only plays with a hand-off token. An account's token also lets it save progress for this one
// video; a passcode's only lets it play. It is fetched when the video opens, because iOS only lets the button
// leave the app straight from the tap.
const handoffTokens = {};
async function prefetchHandoff(id) {
  if (!authed() || !isIOS() || !isStandalone() || handoffTokens[id]) return;
  try {
    const r = await fetch(`${API}/handoff`, { method: "POST", headers: { "Content-Type": "application/json", ...(pass ? { "X-Passcode": pass } : {}) }, body: JSON.stringify({ v: id }) });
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

// ---- Account sync through the Worker (D1). Accounts only: passcode users keep everything on the device. ----
let syncOn = false, awayForHandoff = false;
let dirty = load("dirty", {});           // {videoId: n}  progress changed here, not yet sent
let kvDirty = load("kvDirty", {});       // {"ch:UC…" | "link:id" | "set:x": n}  channels, links, settings not yet sent
let kvSnap = load("kvSnap", {});         // the channels/links/settings the server last confirmed
let lastSync = load("lastSync", 0);      // server time of the last pull
let pushT = null, pulling = null;
const kvNow = () => projectKv({ channels, linked, speed, skipOn, mindful });
function schedulePush(ms) { if (syncOn && !pushT) pushT = setTimeout(() => pushSync({ now: true }), ms); }
function markDirty(id) {
  dirty[id] = (dirty[id] || 0) + 1; save("dirty", dirty);
  schedulePush(30000);   // at most one send per 30s while playing
}
// Call after changing channels, links or settings: works out what differs from the server's copy
function noteLocal() {
  if (!account) return;
  const changed = diffKv(kvNow(), kvSnap);
  for (const k of changed) kvDirty[k] = (kvDirty[k] || 0) + 1;
  if (changed.length) { save("kvDirty", kvDirty); schedulePush(3000); }
}
function pushSync({ now } = {}) {
  if (!now || !syncOn || !account) return Promise.resolve();
  clearTimeout(pushT); pushT = null;
  const ids = Object.keys(dirty).slice(0, 200), keys = Object.keys(kvDirty).slice(0, 200);
  if (!ids.length && !keys.length) return Promise.resolve();
  const sent = { ...dirty }, sentKv = { ...kvDirty }, cur = kvNow();
  const kv = keys.map(k => ({ k, v: cur[k] ?? null }));
  // keepalive lets the request finish even if the app is being closed or sent to the background
  return fetch(`${API}/sync`, {
    method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items: ids.map(id => itemFor(id, seen, progress)), kv }),
  }).then(r => {
    if (r.status === 501) { syncOn = false; return; }
    if (r.status === 401) { if (account) authLost(); return; }
    if (!r.ok) return;
    for (const id of ids) if (dirty[id] === sent[id]) delete dirty[id];   // keep anything changed again meanwhile
    for (const { k, v } of kv) {
      if (v === null) delete kvSnap[k]; else kvSnap[k] = v;
      if (kvDirty[k] === sentKv[k]) delete kvDirty[k];
    }
    save("dirty", dirty); save("kvDirty", kvDirty); save("kvSnap", kvSnap);
    if (Object.keys(dirty).length || Object.keys(kvDirty).length) pushSync({ now: true });
  }).catch(() => { /* offline: stays dirty, sent next time */ });
}
function pullSync() {
  if (!syncOn || !account) return Promise.resolve();
  if (!pulling) pulling = (async () => {
    const first = lastSync === 0, remoteVids = new Set();
    try {
      for (let page = 0; page < 10; page++) {
        // overlap by 5s so a write that landed while the last pull ran isn't missed
        const r = await fetch(`${API}/sync?since=${Math.max(0, lastSync - 5000)}`);
        if (r.status === 501 || r.status === 403) { syncOn = false; return; }
        if (r.status === 401) return authLost();
        if (!r.ok) return;
        const d = await r.json();
        for (const it of d.items || []) remoteVids.add(it.v);
        let redraw = mergeRemote(d.items, seen, progress, dirty);
        if (redraw) { save("seen", seen); save("progress", progress); }
        const applied = applyKv({ channels, linked, speed, skipOn, mindful }, d.kv, kvDirty);
        for (const { k, v } of d.kv || []) if (!kvDirty[k]) { if (v === null) delete kvSnap[k]; else kvSnap[k] = v; }
        save("kvSnap", kvSnap);
        if (applied.changed) {
          const wasMindful = mindful;
          ({ channels, linked, speed, skipOn, mindful } = applied.state);
          mindful = !!mindful;
          save("channels", channels); save("linked", linked); save("speed", speed); save("skipOn", skipOn); save("mindful", mindful);
          if (mindful !== wasMindful) { showMindPill(); if (mindful) maybeAskMind(); else closeMindSheet(); }
          $("speed").value = String(speed); showSkip(); redraw = true;
        }
        if (redraw) {
          if (!$("player").classList.contains("on")) render();
          if ($("linkp").classList.contains("on")) renderLinks();
          if ($("panel").classList.contains("on")) renderChannels();
        }
        lastSync = d.now; save("lastSync", lastSync);
        if (!d.more) break;
      }
      if (first) {   // just signed in: send up anything only this device had
        for (const id of [...Object.keys(seen), ...Object.keys(progress)]) if (!remoteVids.has(id)) dirty[id] = (dirty[id] || 0) + 1;
        save("dirty", dirty);
        noteLocal(); pushSync({ now: true });
      }
    } catch { /* offline: try again next time */ } finally { pulling = null; }
  })();
  return pulling;
}

// ---- Channels ----
let backfilled = false;
async function backfill() {
  if (backfilled || !authed()) return; backfilled = true;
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
  if (changed) { save("channels", channels); noteLocal(); render(); if (renamed) { chCache = {}; save("chCache", chCache); refresh(); } }
}

// ---- Children's profiles (in the Channels panel). Stored and enforced by the Worker: see src/kids.js ----
const KID_COLORS = { green: "#16a34a", blue: "#2563eb", purple: "#7c3aed", orange: "#ea580c", pink: "#db2777", teal: "#0d9488" };
const SESSION_CHOICES = [10, 15, 20, 30, 45, 60], LONGEST_CHOICES = [10, 15, 20, 25, 30, 45, 60];
let kidsData = null, kidEdit = null;   // kidEdit: the profile id being edited, "new", or null
let kidHist = null;                    // the profile id whose history is open
const DEFAULT_HOURS = { weekday: [420, 1170], weekend: [450, 1200] };   // 7am to 7:30pm, 7:30am to 8pm
const minsLabel = s => (s < 60 ? `${Math.round(s)} sec` : `${Math.round(s / 60)} min`);
const errLine = () => { const m = mkEl("div", "err"); m.style.cssText = "padding:0 0 8px;text-align:left"; return m; };
const kidApi = (path, body) => (body === undefined ? fetch(`${API}${path}`) : postJson(path, body));

async function renderChildren(reload) {
  const box = $("kids"); box.textContent = "";
  box.append(mkEl("h2", "", "Children"));
  if (!account) {
    box.append(mkEl("p", "note", cfg.accounts ? "Children's profiles need an account. Create one or sign in under Account below."
      : "Children's profiles need an account, which this GoodTube server doesn't offer."));
    return;
  }
  if (reload || !kidsData) {
    box.append(mkEl("p", "note", "Loading…"));
    try {
      const r = await kidApi("/profiles");
      if (r.status === 401) return authLost();
      if (!r.ok) throw 0;
      kidsData = await r.json();
    } catch { box.lastChild.textContent = "Couldn't load children's profiles. Check your connection."; return; }
    return renderChildren();
  }
  const msg = errLine();
  box.append(mkEl("p", "note", "Each child gets their own channels and a daily watch time. Hand them this device and GoodTube only offers videos that fit in the time they have left. Taking it back needs your PIN."));
  if (!kidsData.ready) box.append(mkEl("p", "err", "Setup needed: add a YouTube Data API key to the Worker as the secret YT_API_KEY. Until then, children will have nothing to watch."));
  box.append(pinBlock(msg));
  for (const k of kidsData.children) box.append(kidEdit === k.id ? childForm(k, msg) : childCard(k, msg));
  if (kidEdit === "new") box.append(childForm(null, msg));
  else box.append(mkEl("button", "pill2", "Add a child", () => { kidEdit = "new"; renderChildren(); }));
  box.append(msg);
}

function pinBlock(msg) {
  const wrap = mkEl("div"), form = mkEl("div", "add"), pw = mkEl("input"), pin = mkEl("input");
  pw.type = "password"; pw.placeholder = "Your account password"; pw.autocomplete = "current-password";
  pin.type = "password"; pin.inputMode = "numeric"; pin.maxLength = 8; pin.placeholder = "New parent PIN (4 to 8 digits)"; pin.autocomplete = "off";
  form.style.flexDirection = "column";
  form.append(pw, pin, mkEl("button", "", "Save PIN", async () => {
    if (!/^\d{4,8}$/.test(pin.value)) { msg.textContent = "Use 4 to 8 digits for the PIN."; return; }
    msg.textContent = "Saving…";
    try {
      const r = await kidApi("/pin", { password: pw.value, pin: pin.value });
      if (r.ok) { msg.textContent = "PIN saved. It works on every device."; kidsData.hasPin = true; kidsData.pinLocked = false; pw.value = pin.value = ""; form.hidden = true; return; }
      msg.textContent = r.status === 401 ? "Password not recognised." : r.status === 429 ? "Too many tries. Wait a minute." : "Couldn't save the PIN.";
    } catch { msg.textContent = "Couldn't reach the server."; }
  }));
  if (kidsData.hasPin) {
    form.hidden = true;
    wrap.append(mkEl("p", "note", kidsData.pinLocked ? "Your parent PIN was locked after too many wrong tries. Set it again to unlock it." : "Parent PIN is set. You need it to take a device back from a child."),
      mkEl("button", "pill2", "Change PIN", () => { form.hidden = !form.hidden; }));
  } else {
    wrap.append(mkEl("p", "note", "First, set a parent PIN. You'll need it to take a device back from a child."));
  }
  wrap.append(form);
  return wrap;
}

function childCard(k, msg) {
  const card = mkEl("div", "crow"), row = mkEl("div", "row"), info = mkEl("div"), dot = mkEl("span", "kdot");
  dot.style.background = KID_COLORS[k.settings.color] || KID_COLORS.green;
  const name = mkEl("div"); name.append(dot, document.createTextNode(k.name));
  const t = k.today, h = k.settings.hours;
  const status = t.reason === "ended" ? "Ended for today" : `Today: ${Math.round(t.used / 60)} of ${Math.round(t.budget / 60)} min`;
  const span = h && (t.weekend ? h.weekend : h.weekday);
  const hours = span ? ` · ${timeOfDay(span[0])} to ${timeOfDay(span[1])}` : "";
  info.append(name, mkEl("div", "ctags", `${status}${hours} · ${k.channels.length} channel${k.channels.length === 1 ? "" : "s"}`));
  const edit = mkEl("button", "", "Edit", () => { kidEdit = k.id; renderChildren(); }); edit.style.color = "var(--acc)";
  row.append(info, edit);
  const acts = mkEl("div", "chips");
  acts.append(
    mkEl("button", "chip on", `Hand this device to ${k.name}`, () => handOver(k, msg)),
    mkEl("button", "chip", "+15 min today", async () => {
      try {
        const r = await kidApi(`/profiles/${k.id}/extra`, { minutes: 15 });
        if (!r.ok) throw 0;
        k.today = (await r.json()).today; msg.textContent = `${k.name} has 15 more minutes today.`; renderChildren();
      } catch { msg.textContent = "Couldn't add time. Try again."; }
    }));
  if (t.reason !== "ended") {
    acts.append(mkEl("button", "chip", "End now", async () => {
      if (!confirm(`End watching for ${k.name} today? Any video playing stops within half a minute. "+15 min today" undoes it.`)) return;
      try {
        const r = await kidApi(`/profiles/${k.id}/end`, {});
        if (!r.ok) throw 0;
        k.today = (await r.json()).today; k.asks = []; msg.textContent = `Watching has ended for ${k.name} today.`; renderChildren();
      } catch { msg.textContent = "Couldn't end it. Try again."; }
    }));
  }
  acts.append(mkEl("button", "chip" + (kidHist === k.id ? " on" : ""), "History", () => { kidHist = kidHist === k.id ? null : k.id; renderChildren(); }));
  card.append(row);
  for (const a of k.asks || []) card.append(askRow(k, a, msg));
  card.append(acts);
  if (kidHist === k.id) card.append(historyPanel(k, msg));
  return card;
}

/** "Ava is asking for 15 more minutes" with Yes and Not today. */
function askRow(k, a, msg, after) {
  const row = mkEl("div", "kask");
  row.append(mkEl("span", "", `${k.name} is asking for ${a.minutes} more minutes`));
  const answer = yes => async () => {
    try {
      const r = await kidApi(`/profiles/${k.id}/answer`, { id: a.id, answer: yes ? "yes" : "no" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok && r.status !== 409) throw 0;
      if (d.today) k.today = d.today;
      k.asks = (k.asks || []).filter(x => x.id !== a.id);
      const text = r.status === 409 ? "That request was already answered." : yes ? `${k.name} has ${a.minutes} more minutes.` : `Told ${k.name} not today.`;
      if (msg) msg.textContent = text; else toast(text, 3000);
      if (after) after(); else renderChildren();
    } catch { if (msg) msg.textContent = "Couldn't send your answer. Try again."; else toast("Couldn't send your answer.", 3000); }
  };
  row.append(mkEl("button", "chip on", "Yes", answer(true)), mkEl("button", "chip", "Not today", answer(false)));
  return row;
}

/** The last week of what a child watched, with Hide for anything you'd rather they didn't see again. */
function historyPanel(k, msg) {
  const box = mkEl("div", "khist");
  box.append(mkEl("p", "note", "Loading…"));
  (async () => {
    let d;
    try { const r = await kidApi(`/profiles/${k.id}/history`); if (!r.ok) throw 0; d = await r.json(); }
    catch { box.firstChild.textContent = "Couldn't load the history."; return; }
    box.textContent = "";
    const today = k.today.day;
    const dayName = day => {
      if (day === today) return "Today";
      const dt = new Date(day + "T12:00:00Z");
      return dt.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
    };
    const hide = (v, hidden) => async () => {
      try {
        const r = await kidApi(`/profiles/${k.id}/hide`, { v, hidden });
        if (!r.ok) throw 0;
        msg.textContent = hidden ? `Hidden from ${k.name}.` : `${k.name} can see it again.`; renderChildren();
      } catch { msg.textContent = "Couldn't change that. Try again."; }
    };
    if (!d.days.length) box.append(mkEl("p", "note", `Nothing watched in the last week.`));
    for (const day of d.days) {
      box.append(mkEl("h4", "", `${dayName(day.day)} · ${minsLabel(day.seconds)}`));
      for (const v of day.videos) {
        const row = mkEl("div", "kvid"), text = mkEl("div");
        const facts = [v.dur ? `${minsLabel(v.dur)} video` : "", `watched ${minsLabel(v.seconds)}`];
        if (v.dur && v.reached >= v.dur - 30) facts.push("finished");
        if (v.skipped >= 30) facts.push(`skipped ahead ${minsLabel(v.skipped)}`);
        text.append(mkEl("div", "kvt", v.title || "A video"), mkEl("div", "ctags", facts.filter(Boolean).join(" · ")));
        row.append(text, v.hidden ? mkEl("button", "kvh", "Show", hide(v.id, false)) : mkEl("button", "kvh", "Hide", hide(v.id, true)));
        box.append(row);
      }
    }
    if (d.hidden.length) {
      box.append(mkEl("h4", "", "Hidden videos"));
      for (const v of d.hidden) {
        const row = mkEl("div", "kvid");
        row.append(mkEl("div", "kvt", v.title || v.id), mkEl("button", "kvh", "Show", hide(v.id, false)));
        box.append(row);
      }
    }
  })();
  return box;
}

// ---- Requests from children, shown wherever you are in the app ----
let askBusy = false;
async function checkAsks() {
  if (!account || CHILD_DEVICE || document.hidden || askBusy || !cfg.kids) return;
  askBusy = true;
  try {
    const r = await fetch(`${API}/asks`);
    if (!r.ok) return;
    showAsks((await r.json()).asks || []);
  } catch { /* offline: try again later */ } finally { askBusy = false; }
}
function showAsks(asks) {
  let bar = $("askbar");
  if (!asks.length) { if (bar) bar.remove(); return; }
  if (!bar) { bar = mkEl("div"); bar.id = "askbar"; bar.setAttribute("role", "status"); document.body.append(bar); }
  bar.textContent = "";
  for (const a of asks) bar.append(askRow({ id: a.child.id, name: a.child.name }, a, null, () => { checkAsks(); if (kidsData) renderChildren(true); }));
}
setInterval(checkAsks, 60000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkAsks(); });

async function handOver(k, msg) {
  if (!kidsData.hasPin) { msg.textContent = "Set a parent PIN first, so you can take the device back."; return; }
  if (!kidsData.ready) { msg.textContent = "Add the YouTube API key first (see Setup needed above)."; return; }
  if (!k.channels.length) { msg.textContent = `Choose some channels for ${k.name} first (Edit).`; return; }
  if (!confirm(`Hand this device to ${k.name}? GoodTube will show only ${k.name}'s videos until you enter your PIN.`)) return;
  await pushSync({ now: true });   // send anything unsent before this device stops being yours
  try {
    const r = await kidApi(`/profiles/${k.id}/handover`, {});
    if (!r.ok) { msg.textContent = r.status === 409 ? "Set a parent PIN first." : "Couldn't hand the device over. Try again."; return; }
    save("child", { id: k.id, name: k.name });
    location.replace("/kid.html");
  } catch { msg.textContent = "Couldn't reach the server."; }
}

function childForm(k, msg) {
  const s = k ? k.settings : { color: "green", weekday: 45, weekend: 90, sessions: [15, 30], longest: 25, skip: false };
  const picked = new Set(k ? k.channels : []), sessions = new Set(s.sessions);
  let color = s.color;
  const f = mkEl("div", "kf crow");
  const label = t => mkEl("label", "", t);
  const name = mkEl("input"); name.value = k ? k.name : ""; name.placeholder = "Name"; name.maxLength = 30;
  const colors = mkEl("div", "chips");
  const drawColors = () => {
    colors.textContent = "";
    for (const [c, hex] of Object.entries(KID_COLORS)) {
      const b = mkEl("button", "chip swatch" + (c === color ? " on" : ""), "", () => { color = c; drawColors(); });
      b.style.background = hex; b.setAttribute("aria-label", c); b.setAttribute("aria-pressed", c === color);
      colors.append(b);
    }
  };
  drawColors();
  const num = (v, max) => { const i = mkEl("input"); i.type = "number"; i.min = "0"; i.max = String(max); i.value = String(v); i.inputMode = "numeric"; return i; };
  const wd = num(s.weekday, 600), we = num(s.weekend, 600);
  const times = mkEl("div", "kgrid");
  const lab = (t, el) => { const l = mkEl("label", "", t); l.append(el); return l; };
  times.append(lab("Mon to Fri", wd), lab("Sat and Sun", we));
  const sess = mkEl("div", "chips");
  const drawSess = () => {
    sess.textContent = "";
    for (const m of SESSION_CHOICES) sess.append(mkEl("button", "chip" + (sessions.has(m) ? " on" : ""), `${m} min`, () => { if (sessions.has(m)) sessions.delete(m); else sessions.add(m); drawSess(); }));
  };
  drawSess();
  const longest = mkEl("select");
  for (const m of LONGEST_CHOICES) { const o = mkEl("option", "", `${m} minutes`); o.value = String(m); longest.append(o); }
  longest.value = String(LONGEST_CHOICES.includes(s.longest) ? s.longest : 25);
  // Watching hours: off means any time of day
  const hoursOn = mkEl("input"); hoursOn.type = "checkbox"; hoursOn.checked = !!s.hours;
  const hoursLab = mkEl("label", "kcheck"); hoursLab.append(hoursOn, document.createTextNode("Only between set times"));
  const span = s.hours || DEFAULT_HOURS;
  const hhmm = m => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const timeIn = m => { const i = mkEl("input"); i.type = "time"; i.step = "300"; i.value = hhmm(Math.min(m, 1439)); return i; };
  const toMins = i => { const [h, m] = (i.value || "").split(":").map(Number); return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null; };
  const wdFrom = timeIn(span.weekday[0]), wdTo = timeIn(span.weekday[1]), weFrom = timeIn(span.weekend[0]), weTo = timeIn(span.weekend[1]);
  const hoursGrid = mkEl("div", "khours");
  const hrow = (t, a, b) => { const r = mkEl("div", "khr"); r.append(mkEl("span", "", t), a, mkEl("span", "", "to"), b); return r; };
  hoursGrid.append(hrow("Mon to Fri", wdFrom, wdTo), hrow("Sat and Sun", weFrom, weTo));
  hoursGrid.hidden = !hoursOn.checked;
  hoursOn.onchange = () => { hoursGrid.hidden = !hoursOn.checked; };
  const skipLab = mkEl("label", "kcheck"), skip = mkEl("input"); skip.type = "checkbox"; skip.checked = s.skip;
  skipLab.append(skip, document.createTextNode("Allow skipping ahead in videos"));
  const chList = mkEl("div", "kchans");
  if (!channels.length) chList.append(mkEl("p", "note", "Add some channels above first."));
  for (const c of channels) {
    const l = mkEl("label", "kcheck"), cb = mkEl("input"); cb.type = "checkbox"; cb.checked = picked.has(c.id);
    cb.onchange = () => { if (cb.checked) picked.add(c.id); else picked.delete(c.id); };
    l.append(cb, document.createTextNode(c.name)); chList.append(l);
  }
  const save_ = mkEl("button", "chip on", k ? "Save" : "Add child", async () => {
    if (!name.value.trim()) { msg.textContent = "Give the child a name."; return; }
    if (!sessions.size) { msg.textContent = "Choose at least one session length."; return; }
    let hours = null;
    if (hoursOn.checked) {
      // 23:59 as an end time means "until midnight"
      const end = i => { const m = toMins(i); return m === 1439 ? 1440 : m; };
      hours = { weekday: [toMins(wdFrom), end(wdTo)], weekend: [toMins(weFrom), end(weTo)] };
      if ([...hours.weekday, ...hours.weekend].some(m => m === null) || hours.weekday[0] >= hours.weekday[1] || hours.weekend[0] >= hours.weekend[1]) {
        msg.textContent = "Check the watching times: each one needs to start before it ends."; return;
      }
    }
    const body = {
      name: name.value.trim(), channels: [...picked],
      settings: { color, weekday: Number(wd.value), weekend: Number(we.value), sessions: [...sessions], longest: Number(longest.value), skip: skip.checked, hours },
    };
    msg.textContent = "Saving…";
    try {
      const r = await kidApi(k ? `/profiles/${k.id}` : "/profiles", body);
      if (!r.ok) { msg.textContent = r.status === 400 ? "Check the details and try again." : "Couldn't save. Try again."; return; }
      msg.textContent = ""; kidEdit = null; renderChildren(true);
    } catch { msg.textContent = "Couldn't reach the server."; }
  });
  const cancel = mkEl("button", "chip", "Cancel", () => { kidEdit = null; renderChildren(); });
  const btns = mkEl("div", "chips kbtns"); btns.append(save_, cancel);
  if (k) {
    const del = mkEl("button", "chip", "Delete", async () => {
      if (!confirm(`Delete ${k.name}'s profile and their watch history? Any device handed to ${k.name} is signed out.`)) return;
      try { const r = await kidApi(`/profiles/${k.id}/delete`, {}); if (!r.ok) throw 0; kidEdit = null; renderChildren(true); }
      catch { msg.textContent = "Couldn't delete. Try again."; }
    });
    del.className = "chip kdel"; btns.append(del);
  }
  f.append(mkEl("h3", "", k ? `Edit ${k.name}` : "New child"), label("Name"), name, label("Colour"), colors, label("Minutes a day"), times, label("Session lengths they can choose"), sess,
    label("Watching hours"), hoursLab, hoursGrid, label("Longest single video"), longest, skipLab, label("Channels they can watch"), chList, btns);
  return f;
}

function renderChannels() {
  const box = $("chans"); box.textContent = "";
  const mk = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
  for (const c of channels) {
    const wrap = mk("div", "", "crow"), row = mk("div", "", "row"), info = mk("div"), act = mk("span");
    const facts = [...(c.tags || [])];
    if (c.kidsOnly) facts.unshift("Children's channel");
    info.append(mk("div", c.name), mk("div", facts.join(" · ") || "No tags", "ctags"));
    const tb = mk("button", editing === c.id ? "Done" : "Edit"); tb.style.color = "var(--acc)";
    tb.onclick = () => { editing = editing === c.id ? null : c.id; renderChannels(); };
    const rb = mk("button", "Remove");
    rb.onclick = () => { channels = channels.filter(x => x.id !== c.id); save("channels", channels); noteLocal(); renderChannels(); };
    act.append(tb, rb); row.append(info, act); wrap.append(row);
    if (editing === c.id) {
      const ed = mk("div", "", "ed"), chips = mk("div", "", "chips");
      for (const t of allTags()) {
        const on = (c.tags || []).includes(t), b = mk("button", t, "chip" + (on ? " on" : ""));
        b.onclick = () => { c.tags = on ? c.tags.filter(x => x !== t) : [...(c.tags || []), t]; save("channels", channels); noteLocal(); renderChannels(); };
        chips.append(b);
      }
      const add = mk("div", "", "add"), inp = mk("input"); inp.placeholder = "New tag, e.g. Science"; inp.maxLength = 24;
      const ab = mk("button", "Add");
      ab.onclick = () => {
        const t = inp.value.trim(); if (!t) return;
        const name = allTags().find(x => x.toLowerCase() === t.toLowerCase()) || t;
        if (!(c.tags || []).includes(name)) c.tags = [...(c.tags || []), name];
        save("channels", channels); noteLocal(); renderChannels();
      };
      add.append(inp, ab);
      // Children's channel: kept out of your feed, shown under the Children's filter
      const kl = mk("label", "", "kcheck kidonly"), kc = mk("input"); kc.type = "checkbox"; kc.checked = !!c.kidsOnly;
      kc.onchange = () => { c.kidsOnly = kc.checked; save("channels", channels); noteLocal(); renderChannels(); };
      kl.append(kc, mk("span", "Children's channel: keep it out of my feed (see it under the Children's filter)"));
      ed.append(chips, add, kl); wrap.append(ed);
    }
    box.append(wrap);
  }
}
$("edit").onclick = () => { $("panel").classList.add("on"); renderChannels(); renderMindSetting(); renderChildren(true); renderAccount(); };
$("done").onclick = () => {
  editing = null;
  $("panel").classList.remove("on");
  videos = videos.filter(v => channels.some(c => c.id === v.cid));
  render(); refresh(); maybeAskMind();
};
$("addBtn").onclick = async () => {
  const val = $("handle").value.trim().replace(/\/+$/, ""); if (!val) return;
  $("msg").textContent = "Looking up…";
  try {
    let ch;
    if (CHANNEL_RE.test(val)) ch = { id: val, name: val };
    else {
      const r = await fetch(`${API}/resolve?handle=${encodeURIComponent(val)}`, hdr());
      if (r.status === 401) return authLost();
      if (!r.ok) throw 0;
      ch = await r.json();
      if (!CHANNEL_RE.test(ch.id || "")) throw 0;
    }
    if (!channels.some(c => c.id === ch.id)) channels.push({ ...ch, added: Date.now() });
    save("channels", channels); noteLocal(); $("handle").value = ""; $("msg").textContent = ""; renderChannels();
  } catch { $("msg").textContent = "Couldn't find that channel. Check the handle or paste its UC… ID."; }
};
// ---- Back button / back gesture closes the top-most screen instead of leaving the app ----
const dom = (id, btn) => ({ isOpen: () => $(id).classList.contains("on"), close: () => $(btn).click() });
const LAYERS = [dom("player", "close"), dom("panel", "done"), dom("help", "helpDone"), dom("linkp", "linkDone"),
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
for (const id of ["player", "panel", "help", "linkp"]) new MutationObserver(syncLayers).observe($(id), { attributes: true, attributeFilter: ["class"] });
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
    row.append(t, mkEl("button", "rm", "Remove", () => { linked = linked.filter(x => x.id !== v.id); save("linked", linked); noteLocal(); renderLinks(); }));
    box.append(row);
  }
}
async function playLink(input) {
  const id = parseVid(input), msg = $("linkMsg");
  if (!id) { msg.textContent = "That doesn't look like a YouTube link."; return; }
  msg.textContent = "Looking up…";
  let v = { id, title: "YouTube video", author: "", published: null, at: Date.now() };
  try {
    const r = await fetch(`${API}/video?id=${id}`, hdr());
    if (r.status === 401) return authLost();
    if (r.status === 404) { msg.textContent = "That video can't be played here. It may be private, removed, or not allowed to be embedded."; return; }
    if (r.ok) { const d = await r.json(); v.title = d.title || v.title; v.author = d.author || ""; }
  } catch { /* network trouble: play anyway with a placeholder title */ }
  const ch = v.author && channels.find(c => c.name.toLowerCase() === v.author.toLowerCase());
  if (ch) v.cid = ch.id;
  linked = [v, ...linked.filter(x => x.id !== id)].slice(0, 30); save("linked", linked); noteLocal();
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
  if (!pendingV || !authed()) return;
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
  syncOn = !!cfg.sync && !!account;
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
if (!CHILD_DEVICE) fetch(`${API}/config`).then(r => r.ok ? r.json() : null).then(c => { if (c) { cfg = c; save("cfg", c); applyConfig(); pullSync(); checkAsks(); showMindPill(); maybeAskMind(); fetchLengths(); if ($("lock").classList.contains("on")) showAuth(authTab === "pass" && load("lastUser", "") ? "login" : authTab); } }).catch(() => {});
// Tap the version to clear cached copies of the app and reload it fresh
$("ver").onclick = async () => {
  try {
    for (const k of await caches.keys()) await caches.delete(k);
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  } catch { /* caches or service worker unavailable: just reload */ }
  location.reload();
};

if ("serviceWorker" in navigator && !CHILD_DEVICE) navigator.serviceWorker.register("sw.js").catch(() => {});
// Keep stored history bounded: newest 3000 watched, 500 part-watched (anything still in the feed is kept)
{
  const keep = new Set([...videos.map(v => v.id), ...linked.map(v => v.id)]);
  seen = prune(seen, 3000, keep); progress = prune(progress, 500, keep);
  save("seen", seen); save("progress", progress);
}
// Kids mode before v2.5 was a lock kept on the device. Its replacement, children's profiles, is enforced by the
// server, so a device still in the old kids mode is signed out (keeping its data) until a parent signs in.
if (load("kid", false)) {
  save("kid", false); save("pinData", null); forgetPass(); account = null; save("account", null);
  showLock("Kids mode has been replaced by children's profiles. A parent needs to sign in to set them up.");
}
if (!CHILD_DEVICE) { render(); if (stale()) refresh(); else pullSync(); openPending(); }
