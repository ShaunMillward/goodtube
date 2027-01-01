import { describe, it, beforeEach, afterEach } from "node:test";
import { expect, stubGlobal, restoreGlobals } from "./expect.js";
import worker from "../worker.js";
import { _resetSchemaFlag } from "../src/core.js";
import { cleanSettings, dayOf, DEFAULT_SETTINGS } from "../src/kids.js";
import { parseDuration, parseFeedEntries } from "../src/videos.js";
import { fakeD1 } from "./fake-d1.js";

const BASE = "https://gt.example";
const PASSCODE = "alpha-long-phrase";
const CH = "UC" + "k".repeat(22);
let env;

const call = (path, { pass, cookie, method = "GET", body, headers = {} } = {}) =>
  worker.fetch(new Request(BASE + path, {
    method,
    headers: {
      ...(pass ? { "X-Passcode": pass } : {}), ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}), ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
const cookieFrom = r => (r.headers.get("Set-Cookie") || "").split(";")[0];
async function signup(username = "parent", password = "correct horse battery") {
  const r = await call("/api/signup", { method: "POST", body: { passcode: PASSCODE, username, password } });
  return cookieFrom(r);
}
async function addChild(cookie, extra = {}) {
  const r = await call("/api/profiles", { cookie, method: "POST", body: { name: "Ava", channels: [CH], ...extra } });
  return (await r.json()).id;
}
async function setPin(cookie, pin = "2468") {
  return call("/api/pin", { cookie, method: "POST", body: { password: "correct horse battery", pin } });
}
async function handOver(cookie, id) {
  const r = await call(`/api/profiles/${id}/handover`, { cookie, method: "POST", body: {} });
  return { r, child: cookieFrom(r) };
}

// A fake YouTube: one channel feed, and Data API details for its videos
const VIDS = {
  fits600: { dur: 600 },
  long1200: { dur: 1200 },
  short30: { dur: 30 },
  tooLong99: { dur: 99 * 60 },
  ageRestr1: { dur: 300, age: true },
  partWatch: { dur: 900 },
};
const vid = k => (k + "xxxxxxxxxxx").slice(0, 11);
function fakeYouTube() {
  const calls = { feed: 0, api: 0 };
  stubGlobal("fetch", async (url, init = {}) => {
    url = String(url);
    if (url.includes("/feeds/videos.xml")) {
      calls.feed++;
      if (url.includes("UUSH")) return new Response("<feed></feed>");
      const entries = Object.keys(VIDS).map((k, i) => `<entry><yt:videoId>${vid(k)}</yt:videoId><title>${k} &amp; co</title>` +
        `<author><name>Kid Chan</name></author><published>2026-12-${String(10 + i).padStart(2, "0")}T00:00:00+00:00</published></entry>`).join("");
      return new Response(`<feed>${entries}</feed>`);
    }
    if (url.startsWith("https://www.googleapis.com/youtube/v3/videos")) {
      calls.api++;
      if (init.headers["X-Goog-Api-Key"] !== "test-key") return new Response("{}", { status: 403 });
      const ids = new URL(url).searchParams.get("id").split(",");
      const items = Object.entries(VIDS).filter(([k]) => ids.includes(vid(k))).map(([k, v]) => ({
        id: vid(k),
        contentDetails: { duration: `PT${Math.floor(v.dur / 60)}M${v.dur % 60}S`, contentRating: v.age ? { ytRating: "ytAgeRestricted" } : {} },
        snippet: { liveBroadcastContent: "none" }, status: { madeForKids: false },
      }));
      return new Response(JSON.stringify({ items }));
    }
    throw new Error("unexpected fetch " + url);
  });
  return calls;
}

beforeEach(() => {
  _resetSchemaFlag();
  env = { PASSCODES: PASSCODE, DB: fakeD1(), ASSETS: { fetch: () => new Response("asset") }, YT_API_KEY: "test-key" };
});
afterEach(() => restoreGlobals());

describe("child profiles (parent side)", () => {
  it("creates a profile with cleaned settings and lists it with today's budget", async () => {
    const cookie = await signup();
    await addChild(cookie, { settings: { weekday: 9999, sessions: [15, 7, 30, 30], color: "neon" } });
    const list = await (await call("/api/profiles", { cookie })).json();
    expect(list.ready).toBe(true);
    expect(list.hasPin).toBe(false);
    expect(list.children).toMatchObject([{ name: "Ava", channels: [CH], settings: { weekday: 600, sessions: [15, 30], color: "green" } }]);
    expect(list.children[0].today.used).toBe(0);
  });
  it("is account-only and keeps households apart", async () => {
    expect((await call("/api/profiles", { pass: PASSCODE })).status).toBe(403);
    const a = await signup("alice"), b = await signup("bob");
    const id = await addChild(a);
    expect((await (await call("/api/profiles", { cookie: b })).json()).children).toEqual([]);
    expect((await call(`/api/profiles/${id}`, { cookie: b, method: "POST", body: { name: "Hacked" } })).status).toBe(404);
    expect((await call(`/api/profiles/${id}/handover`, { cookie: b, method: "POST", body: {} })).status).toBe(404);
  });
  it("needs the account password to set a PIN, and digits only", async () => {
    const cookie = await signup();
    expect((await call("/api/pin", { cookie, method: "POST", body: { password: "wrong", pin: "1234" } })).status).toBe(401);
    expect((await setPin(cookie, "12ab")).status).toBe(400);
    expect((await setPin(cookie, "1234")).status).toBe(200);
    expect((await (await call("/api/profiles", { cookie })).json()).hasPin).toBe(true);
  });
  it("won't hand a device over until a PIN is set", async () => {
    const cookie = await signup();
    const id = await addChild(cookie);
    expect((await handOver(cookie, id)).r.status).toBe(409);
  });
  it("hand-over swaps the parent session for a child session", async () => {
    const cookie = await signup();
    const id = await addChild(cookie);
    await setPin(cookie);
    const { r, child } = await handOver(cookie, id);
    expect(await r.json()).toEqual({ child: { id, name: "Ava" } });
    expect((await call("/api/me", { cookie })).status).toBe(401);   // the parent session on this device is gone
    expect(await (await call("/api/me", { cookie: child })).json()).toEqual({ child: { name: "Ava" } });
  });
  it("adds extra minutes for today", async () => {
    const cookie = await signup();
    const id = await addChild(cookie, { settings: { weekday: 10, weekend: 10 } });
    const r = await call(`/api/profiles/${id}/extra`, { cookie, method: "POST", body: { minutes: 15 } });
    expect((await r.json()).today.budget).toBe(25 * 60);
  });
  it("deleting the account removes children and everything recorded for them", async () => {
    const cookie = await signup();
    const id = await addChild(cookie);
    await setPin(cookie);
    const { child } = await handOver(cookie, id);
    await call("/api/kid/tick", { cookie: child, method: "POST", body: { v: vid("fits600"), played: 30, pos: 100, dur: 600 } });
    const parent = cookieFrom(await call("/api/login", { method: "POST", body: { username: "parent", password: "correct horse battery" } }));
    await call("/api/account/delete", { cookie: parent, method: "POST", body: { password: "correct horse battery" } });
    for (const t of ["profiles", "profile_channels", "child_sessions", "parent_pins", "watch_log", "progress"]) {
      expect(env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n).toBe(0);
    }
  });
});

describe("a child's device", () => {
  let child;
  beforeEach(async () => {
    const cookie = await signup();
    const id = await addChild(cookie, { settings: { weekday: 30, weekend: 30, longest: 25 } });
    await setPin(cookie);
    ({ child } = await handOver(cookie, id));
  });

  it("can only use its own routes", async () => {
    for (const [path, method] of [["/api/sync", "GET"], ["/api/profiles", "GET"], ["/api/resolve?handle=@x", "GET"],
      [`/api/feed?id=${CH}`, "GET"], ["/api/handoff", "POST"], ["/api/logout", "POST"], ["/api/password", "POST"]]) {
      const r = await call(path, { cookie: child, method, body: method === "POST" ? {} : undefined });
      expect([path, r.status]).toEqual([path, 403]);
    }
    expect((await call("/api/kid/state", { cookie: child })).status).toBe(200);
  });
  it("lists only videos that fit, leaving out Shorts, age-restricted and over-long ones", async () => {
    const calls = fakeYouTube();
    const r = await (await call("/api/kid/videos?fits=900", { cookie: child })).json();
    expect(r.items.map(i => i.id).sort()).toEqual([vid("fits600"), vid("partWatch")].sort());
    expect(r.items[0].title).toContain("& co");
    expect(calls.api).toBe(1);   // details for all six fetched in one call
    await call("/api/kid/videos?fits=900", { cookie: child });
    expect(calls.api).toBe(1);   // and stored, so not fetched again
  });
  it("caps the list at today's time left", async () => {
    fakeYouTube();
    const r = await (await call("/api/kid/videos?fits=99999", { cookie: child })).json();
    expect(r.fits).toBe(30 * 60);
    expect(r.items.map(i => i.id).sort()).toEqual([vid("fits600"), vid("long1200"), vid("partWatch")].sort());
  });
  it("puts part-watched videos first and counts only what's left of them", async () => {
    fakeYouTube();
    await call("/api/kid/tick", { cookie: child, method: "POST", body: { v: vid("partWatch"), played: 30, pos: 600, dur: 900 } });
    const r = await (await call("/api/kid/videos?fits=600", { cookie: child })).json();
    expect(r.items.map(i => [i.id, i.t])).toEqual([[vid("partWatch"), 600], [vid("fits600"), 0]]);
  });
  it("shows a video watched for just a few seconds as 'keep watching'", async () => {
    fakeYouTube();
    // about 15 seconds on the clock, but YouTube buffered first: only 8 seconds of video played
    await call("/api/kid/tick", { cookie: child, method: "POST", body: { v: vid("fits600"), played: 8, pos: 8, dur: 600 } });
    const r = await (await call("/api/kid/videos?fits=900", { cookie: child })).json();
    expect(r.items.find(i => i.id === vid("fits600")).t).toBe(8);
  });
  it("counts ticks against today's budget, at most 35 seconds each", async () => {
    let r = await call("/api/kid/tick", { cookie: child, method: "POST", body: { v: vid("fits600"), played: 9999, pos: 50, dur: 600 } });
    expect((await r.json()).today).toMatchObject({ used: 35, budget: 1800, remaining: 1765 });
    r = await call("/api/kid/state", { cookie: child });
    expect((await r.json()).watched).toMatchObject([{ id: vid("fits600"), seconds: 35 }]);
  });
  it("drops finished videos from the list", async () => {
    fakeYouTube();
    await call("/api/kid/tick", { cookie: child, method: "POST", body: { v: vid("fits600"), played: 30, pos: 599, dur: 600 } });
    const r = await (await call("/api/kid/videos?fits=900", { cookie: child })).json();
    expect(r.items.map(i => i.id)).toEqual([vid("partWatch")]);
  });
  it("says setup is needed without a YouTube API key", async () => {
    delete env.YT_API_KEY;
    expect((await call("/api/kid/videos?fits=600", { cookie: child })).status).toBe(503);
  });
  it("gives the device back with the PIN, ending the child session", async () => {
    expect((await call("/api/kid/exit", { cookie: child, method: "POST", body: { pin: "0000" } })).status).toBe(401);
    const r = await call("/api/kid/exit", { cookie: child, method: "POST", body: { pin: "2468" } });
    expect(await r.json()).toEqual({ username: "parent" });
    expect((await call("/api/me", { cookie: cookieFrom(r) })).status).toBe(200);
    expect((await call("/api/kid/state", { cookie: child })).status).toBe(401);
  });
  it("locks the PIN after 10 wrong tries; the password still works and resets it", async () => {
    for (let i = 0; i < 10; i++) await call("/api/kid/exit", { cookie: child, method: "POST", body: { pin: "0000" } });
    expect((await call("/api/kid/exit", { cookie: child, method: "POST", body: { pin: "2468" } })).status).toBe(423);
    const r = await call("/api/kid/exit", { cookie: child, method: "POST", body: { password: "correct horse battery" } });
    expect(r.status).toBe(200);
    expect(env.DB.raw.prepare("SELECT fails FROM parent_pins").get().fails).toBe(0);
  });
});

describe("helpers", () => {
  it("cleanSettings fills defaults and clamps", () => {
    expect(cleanSettings({})).toEqual(DEFAULT_SETTINGS);
    expect(cleanSettings({ longest: 1, weekend: -5, skip: 1, sessions: "x" })).toMatchObject({ longest: 5, weekend: 0, skip: true, sessions: [15, 30] });
  });
  it("dayOf uses the household's time zone and spots weekends", () => {
    // 2026-12-19 23:30 UTC is still Saturday in London, already Sunday in Tokyo
    const t = Date.UTC(2026, 11, 19, 23, 30);
    expect(dayOf(t, "Europe/London")).toEqual({ day: "2026-12-19", weekend: true, secs: 23 * 3600 + 30 * 60 });
    expect(dayOf(t, "Asia/Tokyo")).toEqual({ day: "2026-12-20", weekend: true, secs: 8 * 3600 + 30 * 60 });
    expect(dayOf(Date.UTC(2026, 11, 21, 12), "Europe/London")).toEqual({ day: "2026-12-21", weekend: false, secs: 12 * 3600 });
    expect(dayOf(Date.UTC(2026, 6, 1, 23, 15), "Europe/London").secs).toBe(15 * 60);   // BST: 00:15 the next day
  });
  it("cleanSettings keeps sensible watching hours and drops the rest", () => {
    const h = { weekday: [420, 1170], weekend: [480, 1200] };
    expect(cleanSettings({ hours: h }).hours).toEqual(h);
    expect(cleanSettings({ hours: { weekday: [1170, 420], weekend: [480, 1200] } }).hours).toBeNull();   // backwards
    expect(cleanSettings({ hours: { weekday: [420, 1170] } }).hours).toBeNull();                         // half set
    expect(cleanSettings({ hours: { weekday: ["x", null], weekend: [0, 1440] } }).hours).toBeNull();
    expect(cleanSettings({ hours: "always" }).hours).toBeNull();
  });
  it("parseDuration reads YouTube's ISO 8601 lengths", () => {
    expect(parseDuration("PT1H2M3S")).toBe(3723);
    expect(parseDuration("PT45S")).toBe(45);
    expect(parseDuration("P1DT1M")).toBe(86460);
    expect(parseDuration("PT")).toBeNull();
    expect(parseDuration("rubbish")).toBeNull();
  });
  it("parseFeedEntries decodes titles and skips bad ids", () => {
    const xml = "<feed><entry><yt:videoId>aaaaaaaaaaa</yt:videoId><title>Tom &amp; Jerry</title><author><name>A</name></author><published>2026-01-01</published></entry>" +
      "<entry><yt:videoId>bad</yt:videoId></entry></feed>";
    expect(parseFeedEntries(xml)).toEqual([{ vid: "aaaaaaaaaaa", title: "Tom & Jerry", author: "A", published: "2026-01-01" }]);
  });
});

// ---------- phase 2: hours, End now, history, hidden videos, requests for more time ----------

/** Minutes after midnight in London right now, as the Worker sees it. */
const nowMins = () => Math.floor(dayOf(Date.now(), "Europe/London").secs / 60);
async function childOf(settings = {}) {
  const cookie = await signup();
  const id = await addChild(cookie, { settings: { weekday: 60, weekend: 60, ...settings } });
  await setPin(cookie);
  const { child } = await handOver(cookie, id);
  const parent = cookieFrom(await call("/api/login", { method: "POST", body: { username: "parent", password: "correct horse battery" } }));
  return { parent, child, id };
}
const state = async child => (await call("/api/kid/state", { cookie: child })).json();

describe("watching hours", () => {
  it("before the hours start: nothing to watch, and says when it opens", async () => {
    const m = nowMins();
    if (m > 1430) return;   // too close to midnight to make a window that starts later today
    const span = [m + 5, 1440];
    const { child } = await childOf({ hours: { weekday: span, weekend: span } });
    fakeYouTube();
    const d = await state(child);
    expect(d.today).toMatchObject({ remaining: 0, reason: "early", opens: m + 5 });
    expect((await (await call("/api/kid/videos?fits=3600", { cookie: child })).json()).items).toEqual([]);
  });
  it("after the hours end: nothing to watch", async () => {
    const m = nowMins();
    if (m < 2) return;
    const span = [0, m - 1];
    const { child } = await childOf({ hours: { weekday: span, weekend: span } });
    expect((await state(child)).today).toMatchObject({ remaining: 0, reason: "late" });
  });
  it("during the hours: time left never runs past the end of them", async () => {
    const m = nowMins();
    if (m > 1430) return;
    const span = [0, m + 5];
    const { child } = await childOf({ hours: { weekday: span, weekend: span } });
    const t = (await state(child)).today;
    expect(t.reason).toBeNull();
    expect(t.closes).toBe(m + 5);
    expect(t.remaining <= 5 * 60).toBe(true);
    expect(t.remaining > 4 * 60 - 1).toBe(true);
  });
});

describe("End now and extra time", () => {
  it("End now stops today on the child's device, and adding time undoes it", async () => {
    const { parent, child, id } = await childOf();
    expect((await call(`/api/profiles/${id}/end`, { cookie: parent, method: "POST", body: {} })).status).toBe(200);
    expect((await state(child)).today).toMatchObject({ remaining: 0, reason: "ended" });
    // a tick after End now still answers with nothing left, so a playing video stops
    const tk = await call("/api/kid/tick", { cookie: child, method: "POST", body: { v: vid("fits600"), played: 30, pos: 30, dur: 600 } });
    expect((await tk.json()).today.remaining).toBe(0);
    await call(`/api/profiles/${id}/extra`, { cookie: parent, method: "POST", body: { minutes: 15 } });
    const t = (await state(child)).today;
    expect(t.reason).toBeNull();
    expect(t.remaining).toBe(75 * 60 - 30);
  });
  it("a child's device can't end or add time itself", async () => {
    const { child, id } = await childOf();
    expect((await call(`/api/profiles/${id}/end`, { cookie: child, method: "POST", body: {} })).status).toBe(403);
    expect((await call(`/api/profiles/${id}/extra`, { cookie: child, method: "POST", body: {} })).status).toBe(403);
  });
});

describe("history and hidden videos", () => {
  it("records time played, how far it got and skips (only when skipping is allowed)", async () => {
    const { parent, child, id } = await childOf({ skip: true });
    fakeYouTube();
    await call("/api/kid/videos?fits=3600", { cookie: child });   // stores titles and lengths
    await call("/api/kid/tick", { cookie: child, method: "POST", body: { v: vid("fits600"), played: 30, pos: 30, dur: 600 } });
    await call("/api/kid/tick", { cookie: child, method: "POST", body: { v: vid("fits600"), played: 30, pos: 360, dur: 600, skipped: 300 } });
    const h = await (await call(`/api/profiles/${id}/history`, { cookie: parent })).json();
    expect(h.days.length).toBe(1);
    expect(h.days[0].seconds).toBe(60);
    expect(h.days[0].videos).toEqual([{ id: vid("fits600"), title: "fits600 & co", author: "Kid Chan", seconds: 60, reached: 360, dur: 600, skipped: 300, hidden: false, offList: false }]);
  });
  it("ignores reported skips when skipping is off, and caps them at the video's length", async () => {
    const off = await childOf();
    await call("/api/kid/tick", { cookie: off.child, method: "POST", body: { v: vid("fits600"), played: 30, pos: 300, dur: 600, skipped: 250 } });
    const h = await (await call(`/api/profiles/${off.id}/history`, { cookie: off.parent })).json();
    expect(h.days[0].videos[0].skipped).toBe(0);
    expect(env.DB.raw.prepare("SELECT MAX(skipped) AS s FROM watch_detail").get().s).toBe(0);
  });
  it("history is the parent's own: another household and the child get nothing", async () => {
    const { child, id } = await childOf();
    const other = await signup("mallory");
    expect((await call(`/api/profiles/${id}/history`, { cookie: other })).status).toBe(404);
    expect((await call(`/api/profiles/${id}/history`, { cookie: child })).status).toBe(403);
  });
  it("a hidden video drops off the child's list and comes back when shown again", async () => {
    const { parent, child, id } = await childOf();
    fakeYouTube();
    const list = async () => (await (await call("/api/kid/videos?fits=3600", { cookie: child })).json()).items.map(v => v.id);
    expect(await list()).toContain(vid("fits600"));
    await call(`/api/profiles/${id}/hide`, { cookie: parent, method: "POST", body: { v: vid("fits600") } });
    expect(await list()).not.toContain(vid("fits600"));
    const h = await (await call(`/api/profiles/${id}/history`, { cookie: parent })).json();
    expect(h.hidden).toEqual([{ id: vid("fits600"), title: "fits600 & co" }]);
    await call(`/api/profiles/${id}/hide`, { cookie: parent, method: "POST", body: { v: vid("fits600"), hidden: false } });
    expect(await list()).toContain(vid("fits600"));
    expect((await call(`/api/profiles/${id}/hide`, { cookie: parent, method: "POST", body: { v: "../../etc" } })).status).toBe(400);
  });
});

describe("asking for more time", () => {
  it("a child asks, the parent sees it and says yes, and the time is added", async () => {
    const { parent, child, id } = await childOf();
    const a = await (await call("/api/kid/ask", { cookie: child, method: "POST", body: { minutes: 15 } })).json();
    expect(a.ask).toEqual({ status: "open", minutes: 15 });
    // asking again while one is open doesn't make a second
    await call("/api/kid/ask", { cookie: child, method: "POST", body: { minutes: 15 } });
    const asks = (await (await call("/api/asks", { cookie: parent })).json()).asks;
    expect(asks.length).toBe(1);
    expect(asks[0]).toMatchObject({ minutes: 15, child: { id, name: "Ava" } });
    const r = await (await call(`/api/profiles/${id}/answer`, { cookie: parent, method: "POST", body: { id: asks[0].id, answer: "yes" } })).json();
    expect(r.status).toBe("yes");
    expect((await state(child)).today.budget).toBe(75 * 60);
    expect((await state(child)).ask).toEqual({ status: "yes", minutes: 15 });
    expect((await call(`/api/profiles/${id}/answer`, { cookie: parent, method: "POST", body: { id: asks[0].id, answer: "yes" } })).status).toBe(409);
  });
  it("a no adds nothing, and a child can ask at most 3 times a day", async () => {
    const { parent, child, id } = await childOf();
    for (let i = 0; i < 3; i++) {
      await call("/api/kid/ask", { cookie: child, method: "POST", body: {} });
      const [ask] = (await (await call("/api/asks", { cookie: parent })).json()).asks;
      await call(`/api/profiles/${id}/answer`, { cookie: parent, method: "POST", body: { id: ask.id, answer: "no" } });
    }
    expect((await call("/api/kid/ask", { cookie: child, method: "POST", body: {} })).status).toBe(429);
    expect((await state(child)).today.budget).toBe(60 * 60);
  });
  it("can't ask after End now, and another household can't answer", async () => {
    const { parent, child, id } = await childOf();
    await call("/api/kid/ask", { cookie: child, method: "POST", body: {} });
    const [ask] = (await (await call("/api/asks", { cookie: parent })).json()).asks;
    const other = await signup("mallory");
    expect((await call(`/api/profiles/${id}/answer`, { cookie: other, method: "POST", body: { id: ask.id, answer: "yes" } })).status).toBe(404);
    await call(`/api/profiles/${id}/end`, { cookie: parent, method: "POST", body: {} });
    expect((await (await call("/api/asks", { cookie: parent })).json()).asks).toEqual([]);   // End now closes open requests
    expect((await call("/api/kid/ask", { cookie: child, method: "POST", body: {} })).status).toBe(409);
  });
  it("only a child's device can ask, and asks are removed with the profile", async () => {
    const { parent, child, id } = await childOf();
    expect((await call("/api/kid/ask", { cookie: parent, method: "POST", body: {} })).status).toBe(403);
    await call("/api/kid/ask", { cookie: child, method: "POST", body: {} });
    await call(`/api/profiles/${id}/hide`, { cookie: parent, method: "POST", body: { v: vid("fits600") } });
    await call(`/api/profiles/${id}/end`, { cookie: parent, method: "POST", body: {} });
    await call(`/api/profiles/${id}/delete`, { cookie: parent, method: "POST", body: {} });
    for (const t of ["kid_asks", "kid_hidden", "kid_end", "watch_detail"]) expect(env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n).toBe(0);
  });
});

describe("getting a new child's channels ready", () => {
  it("saving a profile reads its feeds and looks up lengths in the background", async () => {
    const calls = fakeYouTube();
    const waits = [];
    const cookie = await signup();
    await worker.fetch(new Request(BASE + "/api/profiles", {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Ava", channels: [CH] }),
    }), env, { waitUntil: p => waits.push(p) });
    await Promise.all(waits);
    expect(calls.feed > 0).toBe(true);
    expect(calls.api).toBe(1);
    expect(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM video_meta").get().n).toBe(Object.keys(VIDS).length);
  });
});

describe("chapters for children", () => {
  function withDescription(desc) {
    const youtube = globalThis.fetch, asked = [];
    stubGlobal("fetch", async (url, init) => {
      url = String(url);
      if (url.startsWith("https://www.googleapis.com/youtube/v3/videos") && new URL(url).searchParams.get("part") === "snippet") {
        asked.push(new URL(url).searchParams.get("id"));
        return Response.json({ items: [{ snippet: { description: desc } }] });
      }
      return youtube(url, init);
    });
    return asked;
  }
  const DESC = "Watch this!\nhttps://example.com/shop\n0:00 Start\n2:00 Building it\n5:30 Does it fly?";
  it("sends the chapters (times and names only, no description or links) when skipping is allowed", async () => {
    const { child } = await childOf({ skip: true });
    fakeYouTube();
    await call("/api/kid/videos?fits=3600", { cookie: child });   // stores this child's channel's videos
    withDescription(DESC);
    const r = await call(`/api/kid/chapters?id=${vid("fits600")}`, { cookie: child });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toEqual({ chapters: [{ s: 0, title: "Start" }, { s: 120, title: "Building it" }, { s: 330, title: "Does it fly?" }] });
    expect(JSON.stringify(body).includes("example.com")).toBe(false);
  });
  it("sends none, and asks YouTube nothing, when skipping isn't allowed", async () => {
    const { child } = await childOf();
    fakeYouTube();
    await call("/api/kid/videos?fits=3600", { cookie: child });
    const asked = withDescription(DESC);
    expect(await (await call(`/api/kid/chapters?id=${vid("fits600")}`, { cookie: child })).json()).toEqual({ chapters: [] });
    expect(asked).toEqual([]);
  });
  it("only for videos from the child's own channels", async () => {
    const { child } = await childOf({ skip: true });
    fakeYouTube();
    await call("/api/kid/videos?fits=3600", { cookie: child });
    const asked = withDescription(DESC);
    expect((await call("/api/kid/chapters?id=notMineXXXX", { cookie: child })).status).toBe(404);
    expect((await call("/api/kid/chapters?id=bad", { cookie: child })).status).toBe(400);
    expect(asked).toEqual([]);
  });
});
