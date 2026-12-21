// Minimal player page for the iPhone "Open in Safari" hand-off, where Picture in Picture works.
// Query: v=video id, t=start seconds, s=speed, k=1/0 Ad Skip, n=title, a=author,
//        h=hand-off token (optional) that lets this page send progress back to the app via the Worker.
import { load, save, isVid, clampSpeed, classify, makeSkipper } from "./shared.js";

const $ = id => document.getElementById(id);
const q = new URLSearchParams(location.search);
const id = (q.get("v") || "").trim().slice(0, 11);

// The token arrives in the address. Move it to this tab's session storage and take it out of the address
// bar, so it isn't left in Safari's history or copied if the link is shared. It only covers this one video.
const tokenKey = "h:" + id;
if (q.has("h")) {
  try { sessionStorage.setItem(tokenKey, q.get("h")); } catch { /* private mode: token kept in memory only */ }
}
const token = q.get("h") || (() => { try { return sessionStorage.getItem(tokenKey); } catch { return null; } })();
if (q.has("h")) { q.delete("h"); history.replaceState(null, "", location.pathname + "?" + q); }

let speed = clampSpeed(q.has("s") ? q.get("s") : load("speed", 1.25));
let skipOn = q.has("k") ? q.get("k") === "1" : load("skipOn", true);
save("speed", speed); save("skipOn", skipOn);
let player = null, toastT = null, saveT = null, skipT = null, ccDone = false;

$("title").textContent = q.get("n") || "YouTube video";
$("by").textContent = q.get("a") || "";
document.title = (q.get("n") || "Video") + " · GoodTube";
$("speed").value = String(speed);
if (token) $("syncNote").hidden = false;
const showSkip = () => { $("skipBtn").textContent = "Ad Skip: " + (skipOn ? "On" : "Off"); };
showSkip();

function toast(msg, ms = 2000) {
  const t = $("toast"); t.textContent = msg; t.classList.add("on");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), ms);
}
const skipper = makeSkipper({ player: () => player, isOn: () => skipOn, toast });
$("speed").onchange = () => { speed = clampSpeed($("speed").value); save("speed", speed); if (player && player.setPlaybackRate) player.setPlaybackRate(speed); };
$("skipBtn").onclick = () => { skipOn = !skipOn; save("skipOn", skipOn); showSkip(); toast(skipOn ? "Sponsor skipping on" : "Sponsor skipping off"); };
$("toast").onclick = () => { if (skipper.undo()) $("toast").classList.remove("on"); };

// ---- Progress: kept in Safari, and sent to the Worker when there is a token ----
let lastSent = null;
function send(item, keepalive) {
  if (!token) return;
  const key = `${item.seen}:${Math.round(item.t / 5)}`;   // skip sends that would change nothing
  if (key === lastSent) return;
  lastSent = key;
  fetch("/api/progress", {
    method: "POST", keepalive,
    headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(item),
  }).then(r => { if (!r.ok) lastSent = null; }).catch(() => { lastSent = null; });
}
function saveProgress(keepalive = false) {
  if (!player || !player.getCurrentTime) return;
  const t = player.getCurrentTime(), d = player.getDuration(), kind = classify(t, d);
  if (kind === "seen") { localStorage.removeItem("p:" + id); send({ t: 0, d: 0, seen: 1 }, keepalive); }
  else if (kind === "progress") { save("p:" + id, t); send({ t, d, seen: 0 }, keepalive); }
}
addEventListener("pagehide", () => saveProgress(true));
document.addEventListener("visibilitychange", () => { if (document.hidden) saveProgress(true); });

// ---- Player (YouTube IFrame API, with YouTube's own full-screen button so Safari offers Picture in Picture) ----
// The page only plays with a valid hand-off token from the GoodTube app, so it can't be used as an open player.
async function tokenOk() {
  if (!token) return false;
  try { return (await fetch("/api/progress", { headers: { "Authorization": "Bearer " + token } })).ok; } catch { return false; }
}
if (!isVid(id)) {
  $("slot").outerHTML = '<div class="err">That video link is missing or not valid.</div>';
} else if (!(await tokenOk())) {
  $("slot").outerHTML = '<div class="err">Open videos from the GoodTube app: this link has expired or isn\'t valid.</div>';
  for (const el of document.querySelectorAll("main > :not(.err)")) el.style.display = "none";
} else {
  skipper.load(id);
  const tq = Number(q.get("t"));
  const start = Math.max(0, Math.floor(q.has("t") && Number.isFinite(tq) ? tq : load("p:" + id, 0)) - 3);
  window.onYouTubeIframeAPIReady = () => {
    player = new window.YT.Player("yt", {
      host: "https://www.youtube-nocookie.com", width: "100%", height: "100%", videoId: id,
      playerVars: { playsinline: 1, rel: 0, autoplay: 1, start, origin: location.origin, fs: 1, cc_load_policy: 0 },
      events: {
        onReady: e => { e.target.setPlaybackRate(speed); try { e.target.setOption("captions", "track", {}); } catch { /* captions API not ready */ } },
        onStateChange: e => {
          clearInterval(saveT); clearInterval(skipT);
          if (e.data === 1) {
            if (e.target.getPlaybackRate() !== speed) e.target.setPlaybackRate(speed);
            if (!ccDone) { ccDone = true; setTimeout(() => { try { e.target.setOption("captions", "track", {}); } catch { /* ignore */ } }, 400); }
            // local save every 5s is cheap; the network send inside is throttled to real changes (~every 30s)
            let n = 0;
            saveT = setInterval(() => { if (++n % 6 === 0) saveProgress(); else { const t = player.getCurrentTime(), d = player.getDuration(); if (classify(t, d) === "progress") save("p:" + id, t); } }, 5000);
            skipT = setInterval(skipper.check, 500);
          } else if (e.data === 2) saveProgress();
          if (e.data === 0) { localStorage.removeItem("p:" + id); send({ t: 0, d: 0, seen: 1 }); }
        },
      },
    });
  };
  const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api"; document.head.append(s);
}
