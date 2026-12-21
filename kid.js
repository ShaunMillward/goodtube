// GoodTube on a device handed to a child. The Worker decides what's allowed (src/kids.js): this page shows the
// child's time left, lets them pick a session length, lists only videos that fit, and plays them with simple
// controls. Time is counted from actual playing and reported every 30 seconds ("ticks"); the server keeps
// the total, so reloading the page or clearing its data doesn't reset anything.

import { load, save, isVid, makeSkipper, timeOfDay } from "./shared.js";

const API = "/api";
const $ = id => document.getElementById(id);
const COLORS = { green: "#16a34a", blue: "#2563eb", purple: "#7c3aed", orange: "#ea580c", pink: "#db2777", teal: "#0d9488" };
const TICK_MS = 30000;

let child = null;              // {name, color, sessions, skip, longest}
let budgetLeft = 0;            // seconds left today (from the server, counted down locally while playing)
let sessionLeft = 0;           // seconds left in the session the child chose
let watched = [];              // today's videos, for the finished screen
let player = null, current = null, ytReady = null;
let playing = false, lastNow = 0, unsent = 0, lastPos = 0, jumpOkUntil = 0, warned = false, everPlayed = false;
let secTimer = null, tickTimer = null, ccOn = false;
let today = null;              // the server's view of today: {remaining, reason, opens, closes, ...}
let ask = null;                // today's latest request for more time: {status, minutes}
let skippedUnsent = 0;         // seconds skipped ahead (when a parent allows it), for their history
let waitTimer = null;          // checks back with the server while a finished screen is showing

const mk = (tag, cls, text, fn) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; if (fn) e.onclick = fn; return e; };
const minsText = s => { const m = Math.max(0, Math.ceil(s / 60)); return `${m} minute${m === 1 ? "" : "s"}`; };
const clock = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

// ---- Talking to the Worker ----
async function api(path, body) {
  const r = await fetch(API + path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true,
  });
  // 401: the child session ended (a parent deleted the profile or signed out everywhere). 403: this isn't a
  // child's device. Either way, go back to the normal app, which will ask for a sign-in if needed.
  if (r.status === 401 || r.status === 403) { save("child", null); location.replace("/"); throw new Error("not a child session"); }
  return r;
}

function showLeft() {
  // Say "until 7:30pm" when the watching hours, not the daily budget, are what will end today's watching
  const byHours = today && today.closes && today.remaining < today.budget - today.used;
  const why = today && today.reason;
  $("left").textContent = why === "early" ? `Starts at ${timeOfDay(today.opens)}` : why === "late" ? "Finished for today"
    : why === "ended" ? "No more today" : budgetLeft >= 1 ? `${minsText(budgetLeft)} left ${byHours ? `(until ${timeOfDay(today.closes)})` : "today"}` : "No time left today";
  if (sessionLeft > 0 && sessionLeft < budgetLeft) {
    const s = mk("small", "", `${minsText(sessionLeft)} left in this session`); $("left").append(s);
  }
}

// ---- Screens ----
function screen(...nodes) { const m = $("main"); m.textContent = ""; m.append(...nodes); scrollTo(0, 0); }

function showPick() {
  sessionLeft = 0; showLeft(); stopWaiting();
  if (today && today.reason) return showFinished(today.reason);
  if (budgetLeft < 60) return showFinished("day");
  const mins = Math.floor(budgetLeft / 60);
  const choices = child.sessions.filter(m => m <= mins);
  const box = mk("div", "big");
  for (const m of choices) box.append(mk("button", "", `${m} minutes`, () => startSession(m * 60)));
  if (!choices.includes(mins)) {
    const b = mk("button", "", `${mins} minutes`, () => startSession(budgetLeft)); b.append(mk("small", "", "all the time left today")); box.append(b);
  }
  screen(mk("h2", "", "How long do you want to watch?"), box);
}

function startSession(seconds) {
  sessionLeft = Math.min(seconds, budgetLeft);
  loadList();
}

async function loadList() {
  showLeft();
  const fits = Math.floor(Math.min(sessionLeft, budgetLeft));
  if (fits < 60) return showFinished(endReason());
  stopWaiting();
  screen(mk("p", "note", "Finding videos that fit…"));
  let d;
  try {
    const r = await api(`/kid/videos?fits=${fits}`);
    d = await r.json();
    if (!r.ok) return screen(mk("h2", "", "Not ready yet"), mk("p", "note", d.error === "setup" ? "A parent needs to finish setting GoodTube up." : "Something went wrong. Try again in a minute."));
  } catch (e) { if (e.message !== "not a child session") screen(mk("p", "err", "Couldn't reach GoodTube. Check the Wi-Fi and try again."), mk("button", "pill", "Try again", loadList)); return; }
  budgetLeft = Math.min(budgetLeft, d.today.remaining); showLeft();
  const items = (d.items || []).filter(v => isVid(v.id));
  if (!items.length) return showFinished("nothing");
  const grid = mk("div", "grid");
  for (const v of items) {
    const b = mk("button", "card", "", () => play(v)), th = mk("div", "th"), img = mk("img");
    img.src = `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`; img.alt = ""; img.loading = "lazy";
    th.append(img, mk("span", "len", v.t ? `${minsText(v.dur - v.t)} left` : minsText(v.dur)));
    b.append(th, mk("span", "t", v.title), mk("span", "a", v.author));
    grid.append(b);
  }
  screen(mk("h2", "", "Pick a video"), mk("p", "note", `These all fit in your ${minsText(fits)}.`), grid);
}

/** Why watching stopped: the server's reason (ended, early, late) if there is one, else the day or the session ran out. */
const endReason = () => (today && today.reason) || (budgetLeft < 60 ? "day" : "session");

function showFinished(why) {
  sessionLeft = 0; showLeft();
  const box = mk("div", "done");
  const titles = { day: "That's it for today", nothing: "Nothing else fits", session: "That's your session", ended: "That's it for today", early: "Not yet", late: "Time to rest" };
  const texts = {
    day: "You've used today's watch time. See you tomorrow!",
    nothing: `None of your videos fit in the time left. You have ${minsText(budgetLeft)} left today.`,
    session: `You have ${minsText(budgetLeft)} left today.`,
    ended: "A grown-up has finished watching for today.",
    early: `Videos start at ${timeOfDay(today && today.opens)}.`,
    late: "Videos are back tomorrow. Sleep well!",
  };
  box.append(mk("h2", "", titles[why] || titles.session), mk("p", "note", texts[why] || texts.session));
  if (why === "day") box.append(askBlock());
  if (watched.length) {
    const ul = mk("ul");
    for (const w of watched) { const m = Math.max(1, Math.round(w.seconds / 60)); ul.append(mk("li", "", `${w.title || "A video"} · ${m} minute${m === 1 ? "" : "s"}`)); }
    box.append(mk("p", "", "Today you watched:"), ul);
  }
  if ((why === "session" || why === "nothing") && budgetLeft >= 60) box.append(mk("button", "pill", "Choose another session", showPick));
  screen(box);
  // Keep checking: a parent may add time, answer a request, or the watching hours may start
  if (why !== "session" && why !== "nothing") startWaiting(ask && ask.status === "open" ? 15000 : 60000);
}

/** "Ask for 15 more minutes", or how the last request went. */
function askBlock() {
  const box = mk("div", "ask");
  if (ask && ask.status === "open") box.append(mk("p", "note", `You asked for ${ask.minutes} more minutes. Waiting for a grown-up…`));
  else {
    if (ask && ask.status === "no") box.append(mk("p", "note", "A grown-up said not today."));
    const b = mk("button", "pill", "Ask for 15 more minutes", async () => {
      b.disabled = true;
      try {
        const r = await api("/kid/ask", { minutes: 15 });
        const d = await r.json().catch(() => ({}));
        if (r.ok) { ask = d.ask; return showFinished("day"); }
        box.append(mk("p", "note", r.status === 429 ? "You've asked enough times today." : "You can't ask right now."));
      } catch (e) { if (e.message !== "not a child session") box.append(mk("p", "err", "Couldn't send that. Try again.")); }
    });
    box.append(b);
  }
  return box;
}

function stopWaiting() { clearInterval(waitTimer); waitTimer = null; }
function startWaiting(ms) {
  stopWaiting();
  waitTimer = setInterval(async () => {
    if (document.hidden || player) return;
    const before = ask && ask.status;
    try { await refreshState(); } catch { return; }
    if (!today.reason && budgetLeft >= 60) {
      if (before === "open" && ask && ask.status === "yes") notice(`Yes! You have ${ask.minutes} more minutes.`, 6000);
      showPick();
    } else if (ask && before !== ask.status) showFinished(endReason());
  }, ms);
}

// ---- Player: YouTube's own controls are hidden; ours have no skip-ahead unless a parent allowed it ----
function loadYT() {
  if (!ytReady) ytReady = new Promise(res => {
    window.onYouTubeIframeAPIReady = res;
    const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api"; document.head.append(s);
  });
  return ytReady;
}
const skipper = makeSkipper({ player: () => player, isOn: () => load("skipOn", true), toast: msg => { jumpOkUntil = performance.now() + 2500; notice(msg, 4000); } });

let noticeT = null;
function notice(msg, ms = 5000) {
  const n = $("notice"); n.textContent = msg; n.classList.add("on");
  clearTimeout(noticeT); noticeT = setTimeout(() => n.classList.remove("on"), ms);
}

// Count playing time since the last call
function accrue() {
  const now = performance.now();
  if (playing) { const d = (now - lastNow) / 1000; unsent += d; budgetLeft -= d; sessionLeft -= d; }
  lastNow = now;
}

async function tick(final) {
  accrue();
  if (!current || (unsent < 1 && !final)) return;
  // The server accepts at most 35 seconds a tick; a final report sends any backlog in a few
  if (final && unsent > 35) await sendTick();
  if (final && unsent > 35) await sendTick();
  await sendTick();
}
async function sendTick() {
  const played = Math.min(35, Math.round(unsent));
  unsent -= played;
  const skipped = Math.round(skippedUnsent); skippedUnsent = 0;
  const pos = player && player.getCurrentTime ? player.getCurrentTime() : 0;
  const dur = player && player.getDuration ? player.getDuration() : 0;
  try {
    const r = await api("/kid/tick", { v: current.id, played, pos, dur, skipped });
    if (r.ok) {
      const d = await r.json();
      today = d.today;
      budgetLeft = Math.min(budgetLeft, d.today.remaining - Math.max(0, unsent));   // the server's count wins if it's lower (End now, bedtime)
    }
  } catch { unsent += played; skippedUnsent += skipped; }   // offline: send it next time
}

async function play(v) {
  current = v; warned = false; everPlayed = false; playing = false; unsent = 0; skippedUnsent = 0; lastPos = v.t || 0;
  stopWaiting();
  $("player").classList.add("on"); $("pp").textContent = "Pause"; $("shield").hidden = true;
  $("slot").innerHTML = '<div id="yt"></div><div class="guard t" aria-hidden="true"></div><div class="guard b" aria-hidden="true"></div>';
  for (const g of $("slot").querySelectorAll(".guard")) g.onclick = () => { if (player && player.playVideo && !playing) player.playVideo(); };
  await loadYT();
  skipper.load(v.id);
  player = new window.YT.Player("yt", {
    host: "https://www.youtube-nocookie.com", width: "100%", height: "100%", videoId: v.id,
    playerVars: { controls: 0, disablekb: 1, fs: 0, rel: 0, playsinline: 1, iv_load_policy: 3, autoplay: 1, start: Math.floor(v.t || 0), cc_load_policy: 0 },
    events: {
      onReady: e => { e.target.setPlaybackRate(1); e.target.playVideo(); },
      onStateChange: e => {
        accrue();
        playing = e.data === 1;
        $("pp").textContent = playing ? "Pause" : "Play";
        // Once it's playing, cover the video so taps can't reach YouTube's own links and controls
        if (playing && !everPlayed) { everPlayed = true; $("shield").hidden = false; }
        if (e.data === 0) finishVideo();
      },
    },
  });
  clearInterval(secTimer); clearInterval(tickTimer);
  secTimer = setInterval(everySecond, 1000);
  tickTimer = setInterval(() => tick(false), TICK_MS);
}

function everySecond() {
  if (!player || !player.getCurrentTime) return;
  accrue();
  if (playing) skipper.check();
  const pos = player.getCurrentTime(), dur = player.getDuration() || current.dur;
  // No skipping ahead: a jump forward that wasn't Ad Skip's is undone. If skipping is allowed, it's noted for the parent.
  if (pos > lastPos + 4 && performance.now() > jumpOkUntil) {
    if (!child.skip) { player.seekTo(lastPos, true); notice("Skipping ahead is turned off"); return; }
    skippedUnsent += pos - lastPos;
  }
  lastPos = pos;
  const timeLeft = Math.min(sessionLeft, budgetLeft), videoLeft = dur - pos;
  $("tl").textContent = `${clock(timeLeft)} left`;
  showLeft();
  // A rewind can mean the video no longer fits: say so as soon as it happens
  if (videoLeft > timeLeft + 2 && !warned) { warned = true; notice(`Heads up: your time will run out ${clock(videoLeft - timeLeft)} before this video ends`, 7000); }
  if (videoLeft <= timeLeft) warned = false;
  if (timeLeft <= 0) stopForTime();
}

async function closePlayer() {
  clearInterval(secTimer); clearInterval(tickTimer);
  if (player && player.pauseVideo) try { player.pauseVideo(); } catch { /* already gone */ }
  accrue(); playing = false;
  await tick(true);
  if (current) {
    const w = watched.find(x => x.id === current.id);
    if (!w) watched.push({ id: current.id, title: current.title, seconds: 0 });
  }
  try { if (player && player.destroy) player.destroy(); } catch { /* ignore */ }
  player = null; current = null;
  $("player").classList.remove("on"); $("notice").classList.remove("on");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  await refreshState();
}
async function finishVideo() { await closePlayer(); loadList(); }
async function stopForTime() { await closePlayer(); showFinished(endReason()); }

$("pp").onclick = () => { if (!player) return; if (playing) player.pauseVideo(); else player.playVideo(); };
$("back10").onclick = () => { if (!player) return; const p = Math.max(0, player.getCurrentTime() - 10); lastPos = p; player.seekTo(p, true); };
$("cc").onclick = () => {
  if (!player) return;
  ccOn = !ccOn; $("cc").setAttribute("aria-pressed", ccOn);
  try { if (ccOn) { player.loadModule("captions"); player.setOption("captions", "track", { languageCode: "en" }); } else player.unloadModule("captions"); } catch { /* captions not available */ }
};
$("fs").onclick = () => {
  const el = $("player");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (el.requestFullscreen) el.requestFullscreen().catch(() => notice("Turn the device sideways for a bigger picture"));
  else notice("Turn the device sideways for a bigger picture");
};
$("close").onclick = async () => { await closePlayer(); loadList(); };
document.addEventListener("visibilitychange", () => {
  if (document.hidden && player) { try { player.pauseVideo(); } catch { /* ignore */ } tick(true); }
});
addEventListener("pagehide", () => { if (player) tick(true); });

// ---- Taking the device back ----
let usePw = false;
$("parent").onclick = () => { usePw = false; $("pinIn").hidden = false; $("pwIn").hidden = true; $("usePw").hidden = false; $("pinmsg").textContent = ""; $("pinIn").value = $("pwIn").value = ""; $("pin").classList.add("on"); $("pinIn").focus(); };
$("pinCancel").onclick = () => $("pin").classList.remove("on");
$("usePw").onclick = () => { usePw = true; $("pinIn").hidden = true; $("pwIn").hidden = false; $("usePw").hidden = true; $("pwIn").focus(); };
$("pinOk").onclick = async () => {
  if (player) await closePlayer();
  $("pinmsg").textContent = "Checking…";
  let r;
  try { r = await fetch(`${API}/kid/exit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(usePw ? { password: $("pwIn").value } : { pin: $("pinIn").value }) }); }
  catch { $("pinmsg").textContent = "Couldn't reach GoodTube."; return; }
  if (r.ok) { save("child", null); location.replace("/"); return; }
  $("pinmsg").textContent = r.status === 423 ? "Too many wrong tries. Use the account password instead."
    : r.status === 429 ? "Too many tries. Wait a minute." : usePw ? "Password not recognised." : "Wrong PIN.";
  if (r.status === 423) $("usePw").click();
};

// ---- Start ----
async function refreshState() {
  const r = await api("/kid/state");
  const d = await r.json();
  child = d.child; watched = d.watched || []; today = d.today; ask = d.ask;
  budgetLeft = Math.max(0, d.today.remaining - Math.max(0, unsent));
  $("name").textContent = child.name;
  $("dot").textContent = (child.name || "?").slice(0, 1).toUpperCase();
  $("dot").style.background = COLORS[child.color] || COLORS.green;
  document.documentElement.style.setProperty("--kid", COLORS[child.color] || COLORS.green);
  document.title = `GoodTube · ${child.name}`;
  showLeft();
  return d;
}
(async () => {
  try {
    const d = await refreshState();
    if (!d.ready) return screen(mk("h2", "", "Not ready yet"), mk("p", "note", "A parent needs to finish setting GoodTube up."));
    showPick();
  } catch (e) {
    if (e.message !== "not a child session") screen(mk("p", "err", "Couldn't reach GoodTube. Check the Wi-Fi and try again."), mk("button", "pill", "Try again", () => location.reload()));
  }
})();
