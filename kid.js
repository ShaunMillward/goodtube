// GoodTube on a device handed to a child. The Worker decides what's allowed (src/kids.js): this page shows the
// child's time left, lets them pick a session length, lists only videos that fit, and plays them with simple
// controls. Time is counted from actual playing and reported every 30 seconds ("ticks"); the server keeps
// the total, so reloading the page or clearing its data doesn't reset anything.

import { load, save, isVid, makeSkipper, timeOfDay, chapterAt } from "./shared.js";

const API = "/api";
const $ = id => document.getElementById(id);
// Bright versions of the children's colours: dark text stays readable on every one
const COLORS = { green: "#4ade80", blue: "#60a5fa", purple: "#c084fc", orange: "#fb923c", pink: "#f472b6", teal: "#2dd4bf" };
const TICK_MS = 30000;

let child = null;              // {name, color, sessions, skip, longest}
let budgetLeft = 0;            // seconds left today (from the server, counted down locally while playing)
let sessionLeft = 0;           // seconds left in the session the child chose
let watched = [];              // today's videos, for the finished screen
let player = null, current = null, ytReady = null;
let playing = false, lastNow = 0, unsent = 0, lastPos = 0, jumpOkUntil = 0, warned = false, everPlayed = false, stillFor = 0;
let secTimer = null, tickTimer = null, ccOn = false;
let today = null;              // the server's view of today: {remaining, reason, opens, closes, ...}
let ask = null;                // today's latest request for more time: {status, minutes}
let skippedUnsent = 0;         // seconds skipped ahead (when a parent allows it), for their history
let waitTimer = null;          // checks back with the server while a finished screen is showing

const mk = (tag, cls, text, fn) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; if (fn) e.onclick = fn; return e; };
const minsText = s => { const m = Math.max(0, Math.ceil(s / 60)); return `${m} minute${m === 1 ? "" : "s"}`; };
/** Inline SVG from fixed markup only (never from data). */
const svg = html => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstChild; };
const pie = frac => {
  const a = Math.min(.999, Math.max(.001, frac)) * 2 * Math.PI, x = 20 + 16 * Math.sin(a), y = 20 - 16 * Math.cos(a);
  return svg(`<svg width="40" height="40" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="16" fill="#fff" stroke="#1e293b" stroke-width="3"/><path d="M20 20V4A16 16 0 ${a > Math.PI ? 1 : 0} 1 ${x.toFixed(1)} ${y.toFixed(1)}z" fill="#1e293b"/></svg>`);
};
const ring = (left, total) => {
  const c = 2 * Math.PI * 42, f = total > 0 ? Math.max(0, Math.min(1, left / total)) : 0;
  const el = mk("span", "ring");
  el.append(svg(`<svg width="104" height="104" viewBox="0 0 104 104" aria-hidden="true"><circle cx="52" cy="52" r="42" fill="none" stroke="#e2e8f0" stroke-width="14"/>${f > 0 ? `<circle cx="52" cy="52" r="42" fill="none" stroke="var(--kid)" stroke-width="14" stroke-linecap="round" stroke-dasharray="${(c * f).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 52 52)"/>` : ""}</svg>`),
    mk("span", "", String(Math.floor(left / 60))));
  return el;
};
const STAR = `<svg class="bob" width="140" height="140" viewBox="0 0 150 150" aria-hidden="true"><path d="M75 10l18 38 42 6-30 29 7 42-37-20-37 20 7-42-30-29 42-6z" fill="#fde047" stroke="#1e293b" stroke-width="5" stroke-linejoin="round"/><circle cx="62" cy="72" r="5" fill="#1e293b"/><circle cx="88" cy="72" r="5" fill="#1e293b"/><path d="M62 88c8 8 18 8 26 0" fill="none" stroke="#1e293b" stroke-width="4.5" stroke-linecap="round"/></svg>`;
const MOON = `<svg class="bob" width="130" height="130" viewBox="0 0 130 130" aria-hidden="true"><path d="M86 18a50 50 0 1 0 26 74A42 42 0 0 1 86 18z" fill="#fde68a" stroke="#1e293b" stroke-width="5" stroke-linejoin="round"/><path d="M52 70c5 4 11 4 16 0" fill="none" stroke="#1e293b" stroke-width="4" stroke-linecap="round"/><path d="M46 58h8M66 58h8" stroke="#1e293b" stroke-width="4" stroke-linecap="round"/></svg>`;
const SUN = `<svg class="deco" style="right:-6px;top:-6px" width="96" height="96" viewBox="0 0 96 96" aria-hidden="true"><circle cx="48" cy="48" r="24" fill="#fde047" stroke="#1e293b" stroke-width="3"/><path d="M48 8v10M48 78v10M8 48h10M78 48h10M20 20l7 7M69 69l7 7M20 76l7-7M69 27l7-7" stroke="#1e293b" stroke-width="3" stroke-linecap="round"/></svg>`;
const CONFETTI = `<svg class="deco" style="left:0;top:0" width="100%" height="220" viewBox="0 0 390 220" preserveAspectRatio="xMidYMin slice" aria-hidden="true"><rect x="40" y="30" width="14" height="8" rx="2" fill="#f472b6" transform="rotate(-25 47 34)"/><rect x="330" y="40" width="14" height="8" rx="2" fill="#60a5fa" transform="rotate(30 337 44)"/><rect x="70" y="150" width="12" height="7" rx="2" fill="#4ade80" transform="rotate(15 76 153)"/><rect x="315" y="160" width="12" height="7" rx="2" fill="#fb923c" transform="rotate(-40 321 163)"/><circle cx="355" cy="110" r="5" fill="#c084fc"/><circle cx="28" cy="96" r="5" fill="#fde047" stroke="#1e293b" stroke-width="2"/><circle cx="270" cy="22" r="4" fill="#4ade80"/><circle cx="120" cy="16" r="4" fill="#fb923c"/></svg>`;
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
  const mins = s => `${Math.max(0, Math.ceil(s / 60))} min`;
  $("left").textContent = why === "early" ? `Starts ${timeOfDay(today.opens)}` : why === "late" ? "All done today"
    : why === "ended" ? "All done today" : budgetLeft >= 1 ? (sessionLeft > 0 && sessionLeft < budgetLeft ? mins(sessionLeft) : `${mins(budgetLeft)} left`) : "All done today";
  if (sessionLeft > 0 && sessionLeft < budgetLeft) $("left").append(mk("small", "", "this session"));
  else if (byHours && budgetLeft >= 1 && !why) $("left").append(mk("small", "", `until ${timeOfDay(today.closes)}`));
}

// ---- Screens ----
function screen(...nodes) { const m = $("main"); m.textContent = ""; m.append(...nodes); m.scrollTop = 0; }

function showPick() {
  sessionLeft = 0; showLeft(); stopWaiting();
  if (today && today.reason) return showFinished(today.reason);
  if (budgetLeft < 60) return showFinished("day");
  const mins = Math.floor(budgetLeft / 60);
  const choices = child.sessions.filter(m => m <= mins);
  const box = mk("div", "big");
  choices.forEach((m, i) => { const b = mk("button", "c" + (i % 4), "", () => startSession(m * 60)); b.append(pie(m / Math.max(mins, 1)), document.createTextNode(`${m} minutes`)); box.append(b); });
  if (!choices.includes(mins)) {
    const b = mk("button", "c" + (choices.length % 4), "", () => startSession(budgetLeft)), t = mk("span", "", "All my time");
    t.append(mk("small", "", `${mins} minute${mins === 1 ? "" : "s"}`)); b.append(pie(1), t); box.append(b);
  }
  const card = mk("section", "timecard stk");
  card.append(ring(budgetLeft, today ? today.budget : budgetLeft), mk("p", "", `minute${mins === 1 ? "" : "s"} of watching left today`));
  screen(svg(SUN), mk("h1", "hi", `Hi ${child.name}!`), card, mk("h2", "", "How long do you want to watch?"), box);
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
    const b = mk("button", "card stk", "", () => play(v)), th = mk("div", "th"), img = mk("img");
    img.src = `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`; img.alt = ""; img.loading = "lazy";
    const m = Math.max(1, Math.ceil((v.dur - (v.t || 0)) / 60));
    th.append(img, mk("span", "len", `${m} min`));
    if (v.t) th.append(mk("span", "keep", "Keep watching"));
    b.append(th, mk("span", "t", v.title), mk("span", "a", v.author));
    b.setAttribute("aria-label", `${v.title}, ${m} minute${m === 1 ? "" : "s"}${v.t ? ", keep watching" : ""}`);
    grid.append(b);
  }
  const head = mk("div", "listhead"), back = mk("button", "round", "", showPick);
  back.setAttribute("aria-label", "Change how long");
  back.append(svg('<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>'));
  head.append(back, mk("h2", "", "Pick a video"));
  screen(head, mk("p", "note", `These all fit in your ${minsText(fits)}`), grid);
}

/** Why watching stopped: the server's reason (ended, early, late) if there is one, else the day or the session ran out. */
const endReason = () => (today && today.reason) || (budgetLeft < 60 ? "day" : "session");

function showFinished(why) {
  sessionLeft = 0; showLeft();
  const box = mk("div", "done");
  const titles = { day: "That's it for today!", nothing: "Nothing else fits", session: "That's your session!", ended: "That's it for today!", early: "Not yet!", late: "Time to rest" };
  const texts = {
    day: `Great watching, ${child.name}. See you tomorrow!`,
    nothing: `None of your videos fit in the time left. You have ${minsText(budgetLeft)} left today.`,
    session: `You have ${minsText(budgetLeft)} left today.`,
    ended: "A grown-up has finished watching for today.",
    early: `Videos start at ${timeOfDay(today && today.opens)}.`,
    late: "Videos are back tomorrow. Sleep well!",
  };
  box.append(svg(why === "late" || why === "early" ? MOON : STAR), mk("h2", "", titles[why] || titles.session), mk("p", "note", texts[why] || texts.session));
  if ((why === "session" || why === "nothing") && budgetLeft >= 60) box.append(mk("button", "pill", "Choose another session", showPick));
  if (why === "day") box.append(askBlock());
  if (watched.length) {
    const w = mk("section", "watched stk"), tints = ["#86efac", "#fde047", "#f9a8d4", "#93c5fd"];
    w.append(mk("h3", "", "You watched"));
    watched.forEach((x, i) => {
      const m = Math.max(1, Math.round(x.seconds / 60)), row = mk("div"), tick = mk("i");
      tick.style.background = tints[i % 4];
      tick.append(svg('<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#1e293b" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'));
      row.append(tick, mk("span", "", x.title || "A video"), mk("em", "", `${m} min`));
      w.append(row);
    });
    box.append(w);
  }
  screen(why === "day" || why === "ended" || why === "session" ? svg(CONFETTI) : document.createTextNode(""), box);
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
    box.append(b, mk("p", "note", "A grown-up will say yes or not today"));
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
  current = v; warned = false; everPlayed = false; playing = false; unsent = 0; skippedUnsent = 0; lastPos = v.t || 0; stillFor = 0;
  stopWaiting();
  $("player").classList.add("on"); $("player").classList.remove("played"); $("pp").textContent = "Pause"; $("shield").hidden = true; $("seekRow").hidden = !child.skip; dragging = false;
  loadChapters(v.id);
  $("slot").innerHTML = '<div id="yt"></div><div class="guard t" aria-hidden="true"></div><div class="guard b" aria-hidden="true"></div>';
  for (const g of $("slot").querySelectorAll(".guard")) g.onclick = () => { if (player && player.playVideo && !playing) player.playVideo(); };
  await loadYT();
  skipper.load(v.id);
  player = new window.YT.Player("yt", {
    host: "https://www.youtube-nocookie.com", width: "100%", height: "100%", videoId: v.id,
    playerVars: { controls: 0, disablekb: 1, fs: 0, rel: 0, playsinline: 1, iv_load_policy: 3, autoplay: 1, start: Math.floor(v.t || 0), cc_load_policy: 0 },
    events: {
      onReady: e => { e.target.setPlaybackRate(1); setCaps(e.target); e.target.playVideo(); },
      onStateChange: e => {
        accrue();
        playing = e.data === 1;
        // Stopped: measure from here, so movement from just before the pause isn't taken as still playing (which
        // flipped the button back to Pause and, 3 seconds later, gave back more seconds than had been counted)
        if (!playing) lastPos = e.target.getCurrentTime();
        $("pp").textContent = playing ? "Pause" : "Play";
        wake();   // controls show on any change, and fade again only while playing
        // Once it's playing, cover the video so taps can't reach YouTube's own links and controls
        if (playing && !everPlayed) {
          everPlayed = true; $("shield").hidden = false; $("player").classList.add("played");
          // YouTube can switch captions on as playback starts (a remembered choice or the device's
          // accessibility setting) whatever cc_load_policy says, so apply the CC button's state again
          const p = e.target; setTimeout(() => setCaps(p), 300); setTimeout(() => setCaps(p), 1500);
        }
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
  // If YouTube never said "playing" (its state reports can go missing on iPhone) but the video is moving, it is
  // playing: count this second and treat it as playing from now on, so the time reaches the history and budget
  if (!playing && pos > lastPos + 0.3 && pos <= lastPos + 4) {
    const d = pos - lastPos; unsent += d; budgetLeft -= d; sessionLeft -= d;
    playing = true; $("pp").textContent = "Pause"; wake();
    if (!everPlayed) { everPlayed = true; $("shield").hidden = false; $("player").classList.add("played"); }
  }
  // And the other way: counted as playing but not moving for 3 seconds (a pause or buffering YouTube didn't
  // report) stops the count, and those seconds are given back
  stillFor = playing && Math.abs(pos - lastPos) < 0.05 ? stillFor + 1 : 0;
  if (stillFor >= 3) { unsent -= stillFor; budgetLeft += stillFor; sessionLeft += stillFor; stillFor = 0; playing = false; $("pp").textContent = "Play"; }
  lastPos = pos;
  if (child.skip) showSeek(pos, dur);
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
  player = null; current = null; clearTimeout(quietT);
  $("player").classList.remove("on", "quiet"); $("notice").classList.remove("on");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  await refreshState();
}
async function finishVideo() { await closePlayer(); loadList(); }
async function stopForTime() { await closePlayer(); showFinished(endReason()); }

$("pp").onclick = () => {
  if (!player) return;
  // set the state here too, in case YouTube's own report of it goes missing
  if (playing) { player.pauseVideo(); accrue(); playing = false; $("pp").textContent = "Play"; lastPos = player.getCurrentTime(); } else player.playVideo();
};
$("back10").onclick = () => { if (!player) return; const p = Math.max(0, player.getCurrentTime() - 10); lastPos = p; player.seekTo(p, true); };
// The progress bar: shown only when a parent allows skipping ahead. Dragging moves through the video; a jump forward
// is noted for the parent's history by everySecond, not counted as watching time.
let dragging = false;
// Creator chapters (only when skipping is allowed, as that's when the bar shows): marks on the bar, and the name of
// the chapter you're in, or dragging to. The server sends times and names only, never the description's links.
let chapters = [], marksFor = 0;
async function loadChapters(id) {
  chapters = []; marksFor = 0; $("sMarks").textContent = ""; $("sChap").hidden = true;
  if (!child.skip) return;
  try {
    const r = await api(`/kid/chapters?id=${encodeURIComponent(id)}`);
    const got = r.ok ? (await r.json()).chapters || [] : [];
    if (current && current.id === id) chapters = got;
  } catch { /* no chapters then */ }
}
function showChapter(t, dur) {
  if (!chapters.length || !dur) return;
  if (marksFor !== dur) {   // a mark where each chapter after the first starts
    const m = $("sMarks"); m.textContent = "";
    for (const c of chapters.slice(1)) if (c.s < dur) { const i = document.createElement("div"); i.style.left = `${c.s / dur * 100}%`; m.append(i); }
    marksFor = dur;
  }
  const c = chapterAt(chapters, t);
  $("sChap").hidden = !c || !c.title; $("sChap").textContent = c ? c.title : "";
}
function showSeek(pos, dur) {
  const r = $("seek");
  if (!dragging) { r.max = Math.max(1, Math.round(dur)); r.value = Math.round(pos); $("sNow").textContent = clock(pos); showChapter(pos, dur); }
  $("sDur").textContent = clock(dur);
  r.style.setProperty("--p", `${(r.value / r.max) * 100}%`);
}
$("seek").addEventListener("input", () => {
  dragging = true; wake();
  const r = $("seek"); $("sNow").textContent = clock(r.value); r.style.setProperty("--p", `${(r.value / r.max) * 100}%`);
  showChapter(Number(r.value), Number(r.max));
});
$("seek").addEventListener("change", () => {
  dragging = false;
  if (!player || !child.skip) return;
  const end = (player.getDuration() || current.dur) - 2;
  player.seekTo(Math.min(end, Number($("seek").value)), true);
});
// Make the player's captions match the CC button. Off is the default; a child's choice lasts until the page reloads.
function setCaps(p) {
  if (!p || p !== player) return;   // a later video has replaced this player
  try {
    if (ccOn) { p.loadModule("captions"); p.setOption("captions", "track", { languageCode: "en" }); }
    else { p.setOption("captions", "track", {}); p.unloadModule("captions"); }
  } catch { /* captions API not ready, or no captions */ }
}
$("cc").onclick = () => {
  if (!player) return;
  ccOn = !ccOn; $("cc").setAttribute("aria-pressed", ccOn);
  setCaps(player);
};
$("fs").onclick = () => {
  const el = $("player");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (el.requestFullscreen) el.requestFullscreen().catch(() => notice("Turn the device sideways for a bigger picture"));
  else notice("Turn the device sideways for a bigger picture");
};
$("close").onclick = async () => { await closePlayer(); loadList(); };

// Sideways on a phone the controls float over the video: a tap on the video shows them (or hides them again),
// and they fade after a few seconds of playing. Any tap on a control keeps them up a little longer.
const sideways = matchMedia("(orientation: landscape) and (max-height: 500px)");
let quietT = null;
function wake() {
  $("player").classList.remove("quiet"); clearTimeout(quietT);
  quietT = setTimeout(() => { if (player && playing && sideways.matches) $("player").classList.add("quiet"); }, 3500);
}
$("shield").onclick = () => {
  if ($("player").classList.contains("quiet") || !sideways.matches) wake();
  else if (playing) { clearTimeout(quietT); $("player").classList.add("quiet"); }
};
document.querySelector("#player .ctl").addEventListener("click", wake, true);
sideways.addEventListener("change", wake);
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
