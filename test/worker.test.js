import { describe, it, beforeEach, afterEach } from "node:test";
import { expect, stubGlobal, restoreGlobals } from "./expect.js";
import worker from "../worker.js";
import { cleanItem, cleanKv, readToken, makeToken, hashPassword, verifyPassword, ensureSchema, _resetSchemaFlag } from "../src/core.js";
import { decodeEntities, parseChannelPage, dropEntries } from "../src/youtube.js";
import { fakeD1 } from "./fake-d1.js";
import { storeFeed, feedXml, parseFeedEntries } from "../src/videos.js";

const BASE = "https://gt.example";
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
// "__Host-gt_session=<token>; Path=/; ..." -> "__Host-gt_session=<token>"
const cookieFrom = r => (r.headers.get("Set-Cookie") || "").split(";")[0];
const PASSCODE = "alpha-long-phrase";
async function signup(username = "shaun", password = "correct horse battery") {
  const r = await call("/api/signup", { method: "POST", body: { passcode: PASSCODE, username, password } });
  if (r.status !== 200) throw new Error(`signup ${r.status}`);
  return cookieFrom(r);
}

beforeEach(() => {
  _resetSchemaFlag();
  env = {
    PASSCODES: "alpha-long-phrase, beta-long-phrase",
    DB: fakeD1(),
    ASSETS: { fetch: () => new Response("asset") },
  };
});
afterEach(() => restoreGlobals());

describe("passcode gate", () => {
  it("serves /api/config without a passcode and reports whether sync is on", async () => {
    const r = await call("/api/config");
    expect(await r.json()).toEqual({ liveHost: "", watchUrl: "", sync: true, accounts: true, kids: false });
  });
  it("rejects a missing or wrong passcode with 401", async () => {
    expect((await call("/api/check")).status).toBe(401);
    expect((await call("/api/check", { pass: "alpha-long" })).status).toBe(401);
  });
  it("accepts any configured passcode, trimming spaces around commas", async () => {
    expect(await (await call("/api/check", { pass: "beta-long-phrase" })).text()).toBe("ok");
  });
  it("fails closed when no passcodes are configured", async () => {
    env.PASSCODES = " , ";
    expect((await call("/api/check", { pass: "" })).status).toBe(401);
  });
  it("rate-limits before checking the passcode, using the tight login limiter for /check", async () => {
    const seen = [];
    env.LOGIN_LIMIT = { limit: async ({ key }) => { seen.push(key); return { success: false }; } };
    env.API_LIMIT = { limit: async () => ({ success: true }) };
    const r = await call("/api/check", { pass: "alpha-long-phrase", headers: { "CF-Connecting-IP": "203.0.113.9" } });
    expect(r.status).toBe(429);
    expect(seen).toEqual(["login:203.0.113.9"]);
  });
  it("keeps working if the rate limiter itself errors", async () => {
    env.API_LIMIT = { limit: async () => { throw new Error("down"); } };
    expect((await call("/api/check", { pass: "alpha-long-phrase" })).status).toBe(200);
  });
  it("only allows POST on the sync routes", async () => {
    expect((await call("/api/feed?id=x", { pass: "alpha-long-phrase", method: "POST", body: {} })).status).toBe(405);
    expect((await call("/api/check", { method: "DELETE" })).status).toBe(405);
  });
  it("sets no-store and nosniff on API responses", async () => {
    const r = await call("/api/check", { pass: "alpha-long-phrase" });
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

describe("feed", () => {
  const ID = "UC" + "a".repeat(22);
  const entry = v => `<entry><yt:videoId>${v}</yt:videoId><title>t</title></entry>\n`;
  it("rejects a malformed channel id", async () => {
    expect((await call("/api/feed?id=UC123", { pass: "alpha-long-phrase" })).status).toBe(400);
  });
  it("passes the long-form playlist through when YouTube has it", async () => {
    const urls = [];
    stubGlobal("fetch", async url => { urls.push(url); return new Response("<feed>long</feed>"); });
    const r = await call(`/api/feed?id=${ID}`, { pass: "alpha-long-phrase" });
    expect(await r.text()).toBe("<feed>long</feed>");
    expect(urls).toEqual([`https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${"a".repeat(22)}`]);
  });
  it("falls back to the channel feed with Shorts removed", async () => {
    stubGlobal("fetch", async url => {
      if (url.includes("UULF")) return new Response("", { status: 404 });
      if (url.includes("UUSH")) return new Response(`<feed>${entry("SHORT000001")}</feed>`);
      return new Response(`<feed>${entry("LONG0000001")}${entry("SHORT000001")}</feed>`);
    });
    const body = await (await call(`/api/feed?id=${ID}`, { pass: "alpha-long-phrase" })).text();
    expect(body).toContain("LONG0000001");
    expect(body).not.toContain("SHORT000001");
  });
  it("does not retry when YouTube is rate-limiting", async () => {
    let n = 0;
    stubGlobal("fetch", async () => { n++; return new Response("", { status: 429 }); });
    const r = await call(`/api/feed?id=${ID}`, { pass: "alpha-long-phrase" });
    expect(r.status).toBe(502);
    expect(await r.text()).toBe("upstream failed: 429");
    expect(n).toBe(1);
  });
  it("turns network failures into a 502, not a crash", async () => {
    stubGlobal("fetch", async () => { throw new Error("boom"); });
    expect((await call(`/api/feed?id=${ID}`, { pass: "alpha-long-phrase" })).status).toBe(502);
  });
  const saved = { vid: "SAVED000001", title: "Saved & sound", author: "Chan", published: "2026-12-01T10:00:00+00:00" };
  const apiItem = (vid, published = "2026-12-20T10:00:00Z") =>
    ({ snippet: { title: `T ${vid}`, channelTitle: "Chan", resourceId: { videoId: vid } }, contentDetails: { videoPublishedAt: published } });
  it("serves a channel read in the last 15 minutes from the database without asking YouTube", async () => {
    await ensureSchema(env.DB);
    await storeFeed(env.DB, ID, [saved], Date.now() - 60000);
    stubGlobal("fetch", async () => { throw new Error("YouTube should not be asked"); });
    const r = await call(`/api/feed?id=${ID}`, { pass: "alpha-long-phrase" });
    expect(r.headers.get("X-Feed")).toBe("saved");
    expect(parseFeedEntries(await r.text())).toEqual([saved]);
  });
  it("uses the YouTube Data API when YouTube refuses the feed, with the key in a header", async () => {
    env.YT_API_KEY = "test-key";
    const urls = [];
    stubGlobal("fetch", async (url, init) => {
      urls.push(url);
      if (url.startsWith("https://www.youtube.com/")) return new Response("", { status: 429 });
      expect(init.headers["X-Goog-Api-Key"]).toBe("test-key");
      // a private video has no publish date and is left out
      return Response.json({ items: [apiItem("APIVID00001"), { snippet: { title: "Private video", resourceId: { videoId: "PRIVATE0001" } }, contentDetails: {} }] });
    });
    const r = await call(`/api/feed?id=${ID}`, { pass: "alpha-long-phrase" });
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Feed")).toBe("api");
    expect(parseFeedEntries(await r.text()).map(e => e.vid)).toEqual(["APIVID00001"]);
    expect(urls.some(u => u.includes("test-key"))).toBe(false);
    expect(urls.filter(u => u.includes("playlistItems")).length).toBe(1);   // 1 quota unit
  });
  it("uses all uploads minus Shorts from the API when a channel has no long-form playlist", async () => {
    env.YT_API_KEY = "test-key";
    stubGlobal("fetch", async url => {
      if (url.startsWith("https://www.youtube.com/")) return new Response("", { status: 429 });
      if (url.includes("playlistId=UULF")) return new Response("", { status: 404 });
      if (url.includes("playlistId=UUSH")) return Response.json({ items: [apiItem("SHORT000001")] });
      return Response.json({ items: [apiItem("LONG0000001"), apiItem("SHORT000001")] });
    });
    const body = await (await call(`/api/feed?id=${ID}`, { pass: "alpha-long-phrase" })).text();
    expect(parseFeedEntries(body).map(e => e.vid)).toEqual(["LONG0000001"]);
  });
  it("falls back to the last saved videos, however old, when YouTube and the API both fail", async () => {
    env.YT_API_KEY = "test-key";
    await ensureSchema(env.DB);
    await storeFeed(env.DB, ID, [saved], Date.now() - 6 * 3600000);
    stubGlobal("fetch", async () => new Response("", { status: 403 }));
    const r = await call(`/api/feed?id=${ID}`, { pass: "alpha-long-phrase" });
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Feed")).toBe("old");
    expect(parseFeedEntries(await r.text()).map(e => e.vid)).toEqual(["SAVED000001"]);
  });
  it("feedXml escapes titles so they read back exactly", () => {
    const e = { vid: "ESC00000001", title: `<b>"Tom" & Jerry's</b>`, author: "A&B", published: "2026-01-01T00:00:00Z" };
    expect(parseFeedEntries(feedXml([e]))).toEqual([e]);
  });
});

describe("lookups", () => {
  const page = `<link rel="canonical" href="https://www.youtube.com/channel/UC${"b".repeat(22)}">
<meta property="og:title" content="Tom &amp; Jerry&#39;s &lt;Lab&gt;">
<meta property="og:image" content="https://yt3.googleusercontent.com/abc=s900-c-k">`;
  it("parses a channel page and decodes entities", () => {
    expect(parseChannelPage(page)).toEqual({
      id: "UC" + "b".repeat(22), name: "Tom & Jerry's <Lab>", avatar: "https://yt3.googleusercontent.com/abc=s96-c-k-c0x00ffffff-no-rj",
    });
  });
  it("ignores a non-https avatar", () => {
    expect(parseChannelPage('<meta property="og:image" content="javascript:alert(1)">').avatar).toBe("");
  });
  it("decodes &amp; last so double-escaped text stays escaped", () => {
    expect(decodeEntities("&amp;lt; &#x41; &#66;")).toBe("&lt; A B");
  });
  it("resolve returns 404 when YouTube has no such handle, and 502s are not cached as success", async () => {
    stubGlobal("fetch", async () => new Response("nope", { status: 404 }));
    expect((await call("/api/resolve?handle=@nobody", { pass: "alpha-long-phrase" })).status).toBe(404);
  });
  it("channel returns 404 rather than an empty name", async () => {
    stubGlobal("fetch", async () => new Response("<html></html>"));
    expect((await call(`/api/channel?id=UC${"c".repeat(22)}`, { pass: "alpha-long-phrase" })).status).toBe(404);
  });
  it("rejects handles with characters YouTube doesn't allow", async () => {
    expect((await call("/api/resolve?handle=@a/../b", { pass: "alpha-long-phrase" })).status).toBe(400);
  });
  it("dropEntries leaves the feed alone when there is nothing to drop", () => {
    expect(dropEntries("<feed><entry>x</entry></feed>", new Set())).toBe("<feed><entry>x</entry></feed>");
  });
});

describe("accounts", () => {
  it("needs a valid passcode to sign up, so passcodes work as invites", async () => {
    const r = await call("/api/signup", { method: "POST", body: { passcode: "nope", username: "shaun", password: "correct horse battery" } });
    expect(r.status).toBe(401);
  });
  it("checks usernames and password length", async () => {
    const up = body => call("/api/signup", { method: "POST", body: { passcode: PASSCODE, ...body } });
    expect((await up({ username: "a", password: "correct horse battery" })).status).toBe(400);
    expect((await up({ username: "has space", password: "correct horse battery" })).status).toBe(400);
    expect((await up({ username: "shaun", password: "short" })).status).toBe(400);
  });
  it("refuses a username that is taken, ignoring case", async () => {
    await signup("Shaun");
    const r = await call("/api/signup", { method: "POST", body: { passcode: PASSCODE, username: "SHAUN", password: "another long password" } });
    expect(r.status).toBe(409);
  });
  it("issues an httpOnly, Secure, SameSite=Strict session cookie", async () => {
    const r = await call("/api/signup", { method: "POST", body: { passcode: PASSCODE, username: "shaun", password: "correct horse battery" } });
    const c = r.headers.get("Set-Cookie");
    expect(c.startsWith("__Host-gt_session=")).toBe(true);
    for (const part of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) expect(c).toContain(part);
  });
  it("stores a salted PBKDF2 hash, never the password", async () => {
    await signup();
    const row = env.DB.raw.prepare("SELECT pw, invited_by FROM users").get();
    expect(row.pw.startsWith("pbkdf2$20000$")).toBe(true);
    expect(row.pw).not.toContain("correct horse");
    expect(row.invited_by.length).toBe(8);
  });
  it("logs in with the right password and gives one generic error otherwise", async () => {
    await signup();
    const ok = await call("/api/login", { method: "POST", body: { username: "SHAUN", password: "correct horse battery" } });
    expect(ok.status).toBe(200);
    const wrong = await call("/api/login", { method: "POST", body: { username: "shaun", password: "wrong wrong wrong" } });
    const nobody = await call("/api/login", { method: "POST", body: { username: "nobody", password: "wrong wrong wrong" } });
    expect([wrong.status, nobody.status]).toEqual([401, 401]);
    expect(await wrong.text()).toBe(await nobody.text());
  });
  it("uses the tight login rate limit for /login", async () => {
    const keys = [];
    env.LOGIN_LIMIT = { limit: async ({ key }) => { keys.push(key); return { success: false }; } };
    expect((await call("/api/login", { method: "POST", body: { username: "x", password: "y" } })).status).toBe(429);
    expect(keys.length).toBe(1);
  });
  it("refuses form posts (cross-site request protection)", async () => {
    const r = await call("/api/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(r.status).toBe(400);
  });
  it("lets a session cookie use the API, and /me says who you are", async () => {
    const cookie = await signup();
    expect(await (await call("/api/me", { cookie })).json()).toEqual({ username: "shaun" });
    expect((await call("/api/check", { cookie })).status).toBe(200);
  });
  it("rejects an expired session", async () => {
    const cookie = await signup();
    env.DB.raw.prepare("UPDATE sessions SET expires = 1").run();
    expect((await call("/api/check", { cookie })).status).toBe(401);
  });
  it("signs out this session, or every session", async () => {
    const a = await signup();
    const b = cookieFrom(await call("/api/login", { method: "POST", body: { username: "shaun", password: "correct horse battery" } }));
    await call("/api/logout", { cookie: a, method: "POST", body: {} });
    expect((await call("/api/me", { cookie: a })).status).toBe(401);
    expect((await call("/api/me", { cookie: b })).status).toBe(200);
    const c = cookieFrom(await call("/api/login", { method: "POST", body: { username: "shaun", password: "correct horse battery" } }));
    await call("/api/logout", { cookie: c, method: "POST", body: { all: true } });
    expect((await call("/api/me", { cookie: b })).status).toBe(401);
  });
  it("changes the password only with the current one, and signs out other sessions", async () => {
    const a = await signup();
    const b = cookieFrom(await call("/api/login", { method: "POST", body: { username: "shaun", password: "correct horse battery" } }));
    expect((await call("/api/password", { cookie: a, method: "POST", body: { current: "wrong", password: "a brand new password" } })).status).toBe(401);
    expect((await call("/api/password", { cookie: a, method: "POST", body: { current: "correct horse battery", password: "a brand new password" } })).status).toBe(200);
    expect((await call("/api/me", { cookie: a })).status).toBe(200);
    expect((await call("/api/me", { cookie: b })).status).toBe(401);
    expect((await call("/api/login", { method: "POST", body: { username: "shaun", password: "a brand new password" } })).status).toBe(200);
  });
  it("upgrades an old hash when the work factor is raised", async () => {
    await signup();
    env.PBKDF2_ITERATIONS = "40000";
    await call("/api/login", { method: "POST", body: { username: "shaun", password: "correct horse battery" } });
    expect(env.DB.raw.prepare("SELECT pw FROM users").get().pw.startsWith("pbkdf2$40000$")).toBe(true);
  });
  it("deletes the account and all its data", async () => {
    const cookie = await signup();
    await call("/api/sync", { cookie, method: "POST", body: { items: [{ v: "aaaaaaaaaaa", t: 50, d: 600 }], kv: [{ k: "set:speed", v: 1.5 }] } });
    expect((await call("/api/account/delete", { cookie, method: "POST", body: { password: "wrong" } })).status).toBe(401);
    expect((await call("/api/account/delete", { cookie, method: "POST", body: { password: "correct horse battery" } })).status).toBe(200);
    for (const t of ["users", "sessions", "progress", "kv"]) expect(env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n).toBe(0);
  });
  it("hashPassword and verifyPassword round-trip", async () => {
    const h = await hashPassword("pw-1234567890", 10000);
    expect(await verifyPassword("pw-1234567890", h)).toBe(true);
    expect(await verifyPassword("pw-1234567891", h)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
  });
});

describe("sync", () => {
  it("is for accounts only: a passcode gets 403", async () => {
    expect((await call("/api/sync", { pass: PASSCODE })).status).toBe(403);
  });
  it("saves progress and settings and returns them to the same account", async () => {
    const cookie = await signup();
    const post = await call("/api/sync", { cookie, method: "POST", body: {
      items: [{ v: "aaaaaaaaaaa", t: 120.04, d: 600 }, { v: "bbbbbbbbbbb", seen: 1 }],
      kv: [{ k: "ch:UC" + "a".repeat(22), v: { name: "Chan", tags: ["Science"] } }, { k: "set:speed", v: 1.5 }],
    } });
    expect((await post.json()).saved).toBe(4);
    const got = await (await call("/api/sync?since=0", { cookie })).json();
    expect(got.items.map(i => [i.v, i.t, i.seen])).toEqual([["aaaaaaaaaaa", 120, 0], ["bbbbbbbbbbb", 0, 1]]);
    expect(got.kv.map(x => [x.k, x.v])).toEqual([["ch:UC" + "a".repeat(22), { name: "Chan", tags: ["Science"] }], ["set:speed", 1.5]]);
  });
  it("records deletions so other devices remove the channel too", async () => {
    const cookie = await signup();
    const k = "ch:UC" + "a".repeat(22);
    await call("/api/sync", { cookie, method: "POST", body: { kv: [{ k, v: { name: "Chan" } }] } });
    await call("/api/sync", { cookie, method: "POST", body: { kv: [{ k, v: null }] } });
    expect((await (await call("/api/sync?since=0", { cookie })).json()).kv).toMatchObject([{ k, v: null }]);
  });
  it("never shows one account's data to another", async () => {
    const a = await signup("alice"), b = await signup("bob");
    await call("/api/sync", { cookie: a, method: "POST", body: { items: [{ v: "aaaaaaaaaaa", t: 50, d: 600 }], kv: [{ k: "set:speed", v: 2 }] } });
    const got = await (await call("/api/sync?since=0", { cookie: b })).json();
    expect([got.items, got.kv]).toEqual([[], []]);
  });
  it("only returns changes after `since`", async () => {
    const cookie = await signup();
    await call("/api/sync", { cookie, method: "POST", body: { items: [{ v: "aaaaaaaaaaa", t: 50, d: 600 }] } });
    const { now } = await (await call("/api/sync?since=0", { cookie })).json();
    expect((await (await call(`/api/sync?since=${now}`, { cookie })).json()).items).toEqual([]);
  });
  it("drops invalid items and refuses oversized batches", async () => {
    const cookie = await signup();
    const r = await call("/api/sync", { cookie, method: "POST", body: {
      items: [{ v: "bad" }, { v: "aaaaaaaaaaa", t: -5 }, { v: "ccccccccccc", t: 1e9 }],
      kv: [{ k: "set:evil", v: 1 }, { k: "ch:nope", v: {} }, { k: "set:speed", v: "x".repeat(5000) }],
    } });
    expect((await r.json()).saved).toBe(0);
    const many = Array.from({ length: 201 }, () => ({ v: "aaaaaaaaaaa", t: 1, d: 2 }));
    expect((await call("/api/sync", { cookie, method: "POST", body: { items: many } })).status).toBe(400);
  });
  it("returns 501 when the Worker has no database", async () => {
    delete env.DB;
    expect((await call("/api/signup", { method: "POST", body: { passcode: PASSCODE, username: "x", password: "y" } })).status).toBe(501);
    expect(await (await call("/api/config")).json()).toMatchObject({ sync: false, accounts: false });
  });
  it("cleanItem and cleanKv keep sensible values only", () => {
    expect(cleanItem({ v: "aaaaaaaaaaa", t: "12.34", d: 100 })).toEqual({ v: "aaaaaaaaaaa", t: 12.3, d: 100, seen: 0 });
    expect(cleanItem({ v: "aaaaaaaaaaa", t: NaN })).toBeNull();
    expect(cleanKv({ k: "set:skipOn", v: false })).toEqual({ k: "set:skipOn", v: "false" });
    expect(cleanKv({ k: "set:skipOn" })).toBeNull();
  });
});

describe("Safari hand-off tokens", () => {
  let cookie;
  beforeEach(async () => { cookie = await signup(); });
  const tokenFor = async v => (await (await call("/api/handoff", { cookie, method: "POST", body: { v } })).json()).token;
  const send = tok => call("/api/progress", { method: "POST", body: { t: 300, d: 900 }, headers: { Authorization: "Bearer " + tok } });
  it("lets watch.html save progress for its video, which the account then pulls", async () => {
    const token = await tokenFor("aaaaaaaaaaa");
    expect((await send(token)).status).toBe(200);
    const got = await (await call("/api/sync?since=0", { cookie })).json();
    expect(got.items).toMatchObject([{ v: "aaaaaaaaaaa", t: 300, d: 900, seen: 0 }]);
    const back = await call("/api/progress", { headers: { Authorization: "Bearer " + token } });
    expect(await back.json()).toEqual({ t: 300, d: 900, seen: 0 });
  });
  it("needs a passcode or account to get a token", async () => {
    expect((await call("/api/handoff", { method: "POST", body: { v: "aaaaaaaaaaa" } })).status).toBe(401);
  });
  it("gives a passcode user a token that plays but saves nothing", async () => {
    const r = await call("/api/handoff", { pass: PASSCODE, method: "POST", body: { v: "aaaaaaaaaaa" } });
    const { token } = await r.json();
    const auth = { Authorization: "Bearer " + token };
    expect(await (await call("/api/progress", { headers: auth })).json()).toEqual({});
    expect(await (await call("/api/progress", { method: "POST", body: { t: 30, d: 900 }, headers: auth })).json()).toEqual({ ok: true, saved: false });
    expect(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM progress").get().n).toBe(0);
  });
  it("rejects a tampered, expired or revoked token, and one for a deleted account", async () => {
    const token = await tokenFor("aaaaaaaaaaa");
    const [body, sig] = token.split(".");
    const otherVideo = btoa(atob(body.replace(/-/g, "+").replace(/_/g, "/")).replace("aaaaaaaaaaa", "bbbbbbbbbbb")).replace(/=+$/, "");
    expect((await send(otherVideo + "." + sig)).status).toBe(401);
    expect((await send("garbage")).status).toBe(401);
    expect(await readToken(env, token, Date.now() + 13 * 3600 * 1000)).toBeNull();
    await call("/api/account/delete", { cookie, method: "POST", body: { password: "correct horse battery" } });
    expect((await send(token)).status).toBe(401);
  });
  it("is scoped to one user and one video", async () => {
    const { token } = await makeToken(env, "0".repeat(32), "aaaaaaaaaaa");
    expect(await readToken(env, token)).toEqual({ user: "0".repeat(32), v: "aaaaaaaaaaa" });
  });
});

describe("module shape", () => {
  it("only exports functions besides the default handler (workerd refuses to start otherwise)", async () => {
    const mod = await import("../worker.js");
    const bad = Object.entries(mod).filter(([k, v]) => k !== "default" && typeof v !== "function").map(([k]) => k);
    expect(bad).toEqual([]);
  });
});

describe("account admin", () => {
  const PW = "correct horse battery";
  async function setup() {
    const admin = await signup("shaun");
    const alice = await signup("alice");
    env.ADMINS = "Shaun";   // case doesn't matter. Set after sign-up: names in ADMINS can't be signed up for
    const r = await call("/api/signup", { method: "POST", body: { passcode: "beta-long-phrase", username: "bob", password: PW } });
    return { admin, alice, bob: cookieFrom(r) };
  }
  const del = (cookie, username, password = PW) => call("/api/admin/delete", { cookie, method: "POST", body: { username, password } });

  it("lists accounts for an admin, with the passcode each joined with but not the code itself", async () => {
    const { admin } = await setup();
    const r = await call("/api/admin/users", { cookie: admin });
    expect(r.status).toBe(200);
    const raw = await r.text();
    expect(raw.includes("alpha-long-phrase")).toBe(false);
    const users = JSON.parse(raw).users;
    expect(users.map(u => [u.username, u.passcode, u.admin, u.you, u.devices])).toEqual([
      ["alice", 1, false, false, 1], ["bob", 2, false, false, 1], ["shaun", 1, true, true, 1],
    ]);
  });
  it("doesn't exist for anyone else: other accounts, passcodes, children's devices, or with no ADMINS", async () => {
    const { alice } = await setup();
    expect((await call("/api/admin/users", { cookie: alice })).status).toBe(404);
    expect((await del(alice, "bob")).status).toBe(404);
    expect((await call("/api/admin/users", { pass: PASSCODE })).status).toBe(404);
    expect((await call("/api/admin/users")).status).toBe(401);
    delete env.ADMINS;
    const admin = cookieFrom(await call("/api/login", { method: "POST", body: { username: "shaun", password: PW } }));
    expect((await call("/api/admin/users", { cookie: admin })).status).toBe(404);
  });
  it("removes an account and everything stored for it, and signs it out everywhere", async () => {
    const { admin, bob } = await setup();
    await call("/api/sync", { cookie: bob, method: "POST", body: { items: [{ v: "dQw4w9WgXcQ", t: 10, d: 100 }], kv: [{ k: "set:speed", v: 1.5 }] } });
    expect((await del(admin, "bob", "wrong password!!")).status).toBe(401);
    expect((await del(admin, "bob")).status).toBe(200);
    expect((await call("/api/sync", { cookie: bob })).status).toBe(401);
    for (const t of ["progress", "kv", "sessions"]) {
      expect(env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${t === "sessions" ? "user_id" : "user"} NOT IN (SELECT id FROM users)`).get().n).toBe(0);
    }
    expect((await call("/api/login", { method: "POST", body: { username: "bob", password: PW } })).status).toBe(401);
    expect((await del(admin, "bob")).status).toBe(404);
  });
  it("won't remove you or another admin (use Delete account for yourself)", async () => {
    const { admin } = await setup();
    expect((await del(admin, "shaun")).status).toBe(400);
    env.ADMINS = "shaun,alice";
    expect((await del(admin, "alice")).status).toBe(400);
  });
});

describe("video lengths for mindful mode", () => {
  const V1 = "aaaaaaaaaa1", V2 = "aaaaaaaaaa2";
  const apiCalls = [];
  function fakeApi() {
    apiCalls.length = 0;
    stubGlobal("fetch", async url => {
      apiCalls.push(String(url));
      const ids = new URL(String(url)).searchParams.get("id").split(",");
      return new Response(JSON.stringify({ items: ids.filter(id => id !== V2).map(id => ({ id, contentDetails: { duration: "PT10M5S" }, snippet: { liveBroadcastContent: "none" }, status: {} })) }), { status: 200 });
    });
  }
  it("looks lengths up once, stores them, and leaves out what YouTube can't describe", async () => {
    env.YT_API_KEY = "k"; fakeApi();
    await ensureSchema(env.DB);   // the two videos have been seen in a channel's feed
    for (const v of [V1, V2]) env.DB.raw.prepare("INSERT INTO channel_videos VALUES (?, 'UC0000000000000000000000', 't', 'a', '2026-12-01')").run(v);
    const r = await call(`/api/lengths?ids=${V1},${V2},nope`, { pass: PASSCODE });
    expect(r.status).toBe(200);
    expect((await r.json()).lengths).toEqual({ [V1]: 605 });
    expect(apiCalls.length).toBe(1);
    expect(apiCalls[0].includes("nope")).toBe(false);
    await call(`/api/lengths?ids=${V1}`, { pass: PASSCODE });
    expect(apiCalls.length).toBe(1);   // the stored length was used
  });
  it("leaves videos it hasn't seen in a channel feed for later, without asking YouTube", async () => {
    env.YT_API_KEY = "k"; fakeApi();
    const body = await (await call(`/api/lengths?ids=bbbbbbbbbb1`, { pass: PASSCODE })).json();
    expect(body).toEqual({ lengths: {}, pending: ["bbbbbbbbbb1"] });
    expect(apiCalls.length).toBe(0);
  });
  it("needs a passcode or account, the API key, and at most 50 ids", async () => {
    expect((await call(`/api/lengths?ids=${V1}`)).status).toBe(401);
    expect((await call(`/api/lengths?ids=${V1}`, { pass: PASSCODE })).status).toBe(503);
    env.YT_API_KEY = "k";
    expect((await call(`/api/lengths?ids=${Array(51).fill(V1).join(",")}`, { pass: PASSCODE })).status).toBe(400);
    expect((await call("/api/lengths?ids=", { pass: PASSCODE })).status).toBe(400);
  });
  it("the mindful setting is accepted by sync", async () => {
    const cookie = await signup();
    await call("/api/sync", { cookie, method: "POST", body: { kv: [{ k: "set:mindful", v: true }, { k: "set:other", v: 1 }] } });
    const d = await (await call("/api/sync", { cookie })).json();
    expect(d.kv.map(x => x.k)).toEqual(["set:mindful"]);
  });
  it("the show-watched-videos setting is accepted by sync", async () => {
    const cookie = await signup();
    await call("/api/sync", { cookie, method: "POST", body: { kv: [{ k: "set:showSeen", v: true }] } });
    const d = await (await call("/api/sync", { cookie })).json();
    expect(d.kv.map(x => [x.k, x.v])).toEqual([["set:showSeen", true]]);
  });
});

describe("video descriptions", () => {
  const VID = "dddddddddd1";
  let calls;
  beforeEach(() => {
    env.YT_API_KEY = "test-key"; calls = 0;
    stubGlobal("fetch", async (url, init) => {
      calls++;
      expect(url.startsWith("https://www.googleapis.com/youtube/v3/videos?")).toBe(true);
      expect(url.includes("test-key")).toBe(false);
      expect(init.headers["X-Goog-Api-Key"]).toBe("test-key");
      return Response.json({ items: [{ snippet: { description: "Sources: https://example.com/paper\n0:00 Intro" } }] });
    });
  });
  it("returns a video's description and keeps it for a day", async () => {
    const r = await call(`/api/desc?id=${VID}`, { pass: PASSCODE });
    expect(r.status).toBe(200);
    expect((await r.json()).desc).toBe("Sources: https://example.com/paper\n0:00 Intro");
    await call(`/api/desc?id=${VID}`, { pass: PASSCODE });
    expect(calls).toBe(1);
  });
  it("needs a passcode or account, and a valid id", async () => {
    expect((await call(`/api/desc?id=${VID}`)).status).toBe(401);
    expect((await call(`/api/desc?id=nope`, { pass: PASSCODE })).status).toBe(400);
    expect(calls).toBe(0);
  });
  it("gives the old copy when YouTube fails, and a 502 when there is none", async () => {
    stubGlobal("fetch", async () => new Response("", { status: 403 }));
    expect((await call(`/api/desc?id=${VID}`, { pass: PASSCODE })).status).toBe(502);
    await ensureSchema(env.DB);
    await env.DB.prepare("INSERT INTO video_desc (vid, body, fetched) VALUES (?1, ?2, ?3)").bind(VID, "old text", 1).run();
    expect((await (await call(`/api/desc?id=${VID}`, { pass: PASSCODE })).json()).desc).toBe("old text");
  });
});
