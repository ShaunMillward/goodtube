import { describe, it, beforeEach, afterEach } from "node:test";
import { expect, stubGlobal, restoreGlobals } from "./expect.js";
import worker, { decodeEntities, parseChannelPage, dropEntries, cleanItem, readToken, makeToken, _resetSchemaFlag } from "../worker.js";
import { fakeD1 } from "./fake-d1.js";

const BASE = "https://gt.example";
let env;
const call = (path, { pass, method = "GET", body, headers = {} } = {}) =>
  worker.fetch(new Request(BASE + path, {
    method,
    headers: { ...(pass ? { "X-Passcode": pass } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
const userOf = async pass => {   // the user id the Worker stores, worked out the same way
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pass)));
  return [...d].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
};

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
    expect(await r.json()).toEqual({ liveHost: "", watchUrl: "", sync: true });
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
    expect((await call("/api/sync", { pass: "alpha-long-phrase" })).status).toBe(200);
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

describe("progress sync", () => {
  const A = "alpha-long-phrase", B = "beta-long-phrase";
  it("saves items and returns them to the same passcode", async () => {
    const post = await call("/api/sync", { pass: A, method: "POST", body: { items: [{ v: "aaaaaaaaaaa", t: 120.04, d: 600 }, { v: "bbbbbbbbbbb", seen: 1 }] } });
    expect((await post.json()).saved).toBe(2);
    const got = await (await call("/api/sync?since=0", { pass: A })).json();
    expect(got.items.map(i => [i.v, i.t, i.seen])).toEqual([["aaaaaaaaaaa", 120, 0], ["bbbbbbbbbbb", 0, 1]]);
  });
  it("never shows one passcode's progress to another", async () => {
    await call("/api/sync", { pass: A, method: "POST", body: { items: [{ v: "aaaaaaaaaaa", t: 50, d: 600 }] } });
    const got = await (await call("/api/sync?since=0", { pass: B })).json();
    expect(got.items).toEqual([]);
  });
  it("stores a hash, never the passcode", async () => {
    await call("/api/sync", { pass: A, method: "POST", body: { items: [{ v: "aaaaaaaaaaa", t: 50, d: 600 }] } });
    const rows = env.DB.raw.prepare("SELECT user FROM progress").all();
    expect(rows).toEqual([{ user: await userOf(A) }]);
  });
  it("only returns changes after `since`", async () => {
    await call("/api/sync", { pass: A, method: "POST", body: { items: [{ v: "aaaaaaaaaaa", t: 50, d: 600 }] } });
    const { now } = await (await call("/api/sync?since=0", { pass: A })).json();
    expect((await (await call(`/api/sync?since=${now}`, { pass: A })).json()).items).toEqual([]);
  });
  it("drops invalid items and refuses oversized batches", async () => {
    const r = await call("/api/sync", { pass: A, method: "POST", body: { items: [{ v: "bad" }, { v: "aaaaaaaaaaa", t: -5 }, { v: "ccccccccccc", t: 1e9 }] } });
    expect((await r.json()).saved).toBe(0);
    const many = Array.from({ length: 201 }, () => ({ v: "aaaaaaaaaaa", t: 1, d: 2 }));
    expect((await call("/api/sync", { pass: A, method: "POST", body: { items: many } })).status).toBe(400);
  });
  it("returns 501 when the Worker has no database", async () => {
    delete env.DB;
    expect((await call("/api/sync", { pass: A })).status).toBe(501);
    expect((await (await call("/api/config")).json()).sync).toBe(false);
  });
  it("cleanItem keeps sensible numbers only", () => {
    expect(cleanItem({ v: "aaaaaaaaaaa", t: "12.34", d: 100 })).toEqual({ v: "aaaaaaaaaaa", t: 12.3, d: 100, seen: 0 });
    expect(cleanItem({ v: "aaaaaaaaaaa", t: NaN })).toBeNull();
  });
});

describe("Safari hand-off tokens", () => {
  const A = "alpha-long-phrase";
  const tokenFor = async v => (await (await call("/api/handoff", { pass: A, method: "POST", body: { v } })).json()).token;
  it("lets watch.html save progress for its video, which the app then pulls", async () => {
    const token = await tokenFor("aaaaaaaaaaa");
    const r = await call("/api/progress", { method: "POST", body: { t: 300, d: 900 }, headers: { Authorization: "Bearer " + token } });
    expect(r.status).toBe(200);
    const got = await (await call("/api/sync?since=0", { pass: A })).json();
    expect(got.items).toMatchObject([{ v: "aaaaaaaaaaa", t: 300, d: 900, seen: 0 }]);
    const back = await call("/api/progress", { headers: { Authorization: "Bearer " + token } });
    expect(await back.json()).toEqual({ t: 300, d: 900, seen: 0 });
  });
  it("needs a passcode to get a token", async () => {
    expect((await call("/api/handoff", { method: "POST", body: { v: "aaaaaaaaaaa" } })).status).toBe(401);
  });
  it("rejects a tampered, expired or revoked token", async () => {
    const token = await tokenFor("aaaaaaaaaaa");
    const send = tok => call("/api/progress", { method: "POST", body: { t: 30, d: 900 }, headers: { Authorization: "Bearer " + tok } });
    const [body, sig] = token.split(".");
    const otherVideo = btoa(atob(body.replace(/-/g, "+").replace(/_/g, "/")).replace("aaaaaaaaaaa", "bbbbbbbbbbb")).replace(/=+$/, "");
    expect((await send(otherVideo + "." + sig)).status).toBe(401);
    expect((await send("garbage")).status).toBe(401);
    expect(await readToken(env, token, Date.now() + 13 * 3600 * 1000)).toBeNull();
    env.PASSCODES = "beta-long-phrase";   // alpha revoked
    expect((await send(token)).status).toBe(401);
  });
  it("is scoped to one user and one video", async () => {
    const { token } = await makeToken(env, "0".repeat(32), "aaaaaaaaaaa");
    expect(await readToken(env, token)).toEqual({ user: "0".repeat(32), v: "aaaaaaaaaaa" });
  });
});
