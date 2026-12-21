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
    expect(dayOf(t, "Europe/London")).toEqual({ day: "2026-12-19", weekend: true });
    expect(dayOf(t, "Asia/Tokyo")).toEqual({ day: "2026-12-20", weekend: true });
    expect(dayOf(Date.UTC(2026, 11, 21, 12), "Europe/London")).toEqual({ day: "2026-12-21", weekend: false });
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
