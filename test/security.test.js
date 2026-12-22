// Regression tests for the December 2026 security review. Each test names the finding it covers.
import { describe, it, beforeEach, afterEach } from "node:test";
import { expect, stubGlobal, restoreGlobals } from "./expect.js";
import worker from "../worker.js";
import { _resetSchemaFlag, ensureSchema, makeToken, readToken, sha256, enc } from "../src/core.js";
import { fakeD1 } from "./fake-d1.js";

const BASE = "https://gt.example";
const PASSCODE = "alpha-long-phrase";
const PW = "correct horse battery";
const CH = "UC" + "k".repeat(22);
let env;

const call = (path, { pass, cookie, method = "GET", body, headers = {}, raw } = {}, ctx) =>
  worker.fetch(new Request(BASE + path, {
    method,
    headers: {
      ...(pass ? { "X-Passcode": pass } : {}), ...(cookie ? { Cookie: cookie } : {}),
      ...(body || raw ? { "Content-Type": "application/json" } : {}), ...headers,
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  }), env, ctx);
const cookieFrom = r => (r.headers.get("Set-Cookie") || "").split(";")[0];
async function signup(username = "parent", password = PW) {
  return cookieFrom(await call("/api/signup", { method: "POST", body: { passcode: PASSCODE, username, password } }));
}
async function childDevice(parent, pin = "2468") {
  const id = (await (await call("/api/profiles", { cookie: parent, method: "POST", body: { name: "Ava", channels: [CH] } })).json()).id;
  await call("/api/pin", { cookie: parent, method: "POST", body: { password: PW, pin } });
  const login = await call("/api/login", { method: "POST", body: { username: "parent", password: PW } });
  const child = cookieFrom(await call(`/api/profiles/${id}/handover`, { cookie: cookieFrom(login), method: "POST", body: {} }));
  return { id, child };
}

beforeEach(() => {
  _resetSchemaFlag();
  env = { PASSCODES: PASSCODE, DB: fakeD1(), ASSETS: { fetch: () => new Response("asset") } };
});
afterEach(() => restoreGlobals());

describe("H1: children's devices after a password change or sign out everywhere", () => {
  it("changing the password signs out children's devices and clears the parent PIN", async () => {
    const parent = await signup();
    const { child } = await childDevice(parent);
    const r = await call("/api/password", { cookie: parent, method: "POST", body: { current: PW, password: "a brand new passphrase" } });
    expect(r.status).toBe(200);
    expect((await call("/api/kid/state", { cookie: child })).status).toBe(401);
    expect((await call("/api/kid/exit", { cookie: child, method: "POST", body: { pin: "2468" } })).status).toBe(401);
    expect((await (await call("/api/profiles", { cookie: parent })).json()).hasPin).toBe(false);
  });
  it("signing out everywhere also signs out children's devices", async () => {
    const parent = await signup();
    const { child } = await childDevice(parent);
    await call("/api/logout", { cookie: parent, method: "POST", body: { all: true } });
    expect((await call("/api/kid/state", { cookie: child })).status).toBe(401);
  });
  it("signing out just this device leaves children's devices alone", async () => {
    const parent = await signup();
    const { child } = await childDevice(parent);
    await call("/api/logout", { cookie: parent, method: "POST", body: {} });
    expect((await call("/api/kid/state", { cookie: child })).status).toBe(200);
  });
});

describe("H1b: the PIN lockout holds against guesses sent at the same moment", () => {
  it("allows at most 10 PIN checks however many guesses arrive together, so the right PIN sent 60th is refused", async () => {
    const parent = await signup();
    const { child } = await childDevice(parent);
    const guesses = Array.from({ length: 60 }, (_, i) => String(2409 + i));   // 2409..2468: the right one is last
    const res = await Promise.all(guesses.map(pin => call("/api/kid/exit", { cookie: child, method: "POST", body: { pin } })));
    const statuses = res.map(r => r.status);
    expect(statuses.filter(s => s === 200).length).toBe(0);
    expect(statuses.filter(s => s === 401).length).toBe(10);
    expect(statuses.filter(s => s === 423).length).toBe(50);
  });
  it("the right PIN still works, and resets the count of wrong ones", async () => {
    const parent = await signup();
    const { child } = await childDevice(parent);
    for (const pin of ["1111", "2222", "3333"]) await call("/api/kid/exit", { cookie: child, method: "POST", body: { pin } });
    const ok = await call("/api/kid/exit", { cookie: child, method: "POST", body: { pin: "2468" } });
    expect(ok.status).toBe(200);
    expect(env.DB.raw.prepare("SELECT fails FROM parent_pins").get().fails).toBe(0);
  });
});

describe("M1: admin usernames can't be claimed at sign-up", () => {
  it("refuses to create an account whose name is listed in ADMINS", async () => {
    env.ADMINS = "Shaun, other";
    const r = await call("/api/signup", { method: "POST", body: { passcode: PASSCODE, username: "shaun", password: PW } });
    expect(r.status).toBe(409);
    expect(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM users").get().n).toBe(0);
  });
  it("an existing account named in ADMINS is still an admin", async () => {
    const me = await signup("shaun");
    env.ADMINS = "shaun";
    expect((await call("/api/admin/users", { cookie: me })).status).toBe(200);
  });
});

describe("M2: passcode guessing on everyday routes", () => {
  it("a wrong passcode on /feed also counts against the strict login limit", async () => {
    const seen = [];
    env.LOGIN_LIMIT = { limit: async ({ key }) => { seen.push(key); return { success: true }; } };
    env.API_LIMIT = { limit: async () => ({ success: true }) };
    const r = await call(`/api/feed?id=${CH}`, { pass: "wrong-guess", headers: { "CF-Connecting-IP": "203.0.113.9" } });
    expect(r.status).toBe(401);
    expect(seen).toEqual(["login:203.0.113.9"]);
  });
  it("once the login limit is used up, wrong passcodes get 429", async () => {
    env.LOGIN_LIMIT = { limit: async () => ({ success: false }) };
    env.API_LIMIT = { limit: async () => ({ success: true }) };
    expect((await call(`/api/feed?id=${CH}`, { pass: "wrong-guess" })).status).toBe(429);
  });
  it("the right passcode never touches the login limit", async () => {
    let used = 0;
    env.LOGIN_LIMIT = { limit: async () => { used++; return { success: false }; } };
    env.API_LIMIT = { limit: async () => ({ success: true }) };
    stubGlobal("fetch", async () => new Response("<feed></feed>"));
    expect((await call(`/api/feed?id=${CH}`, { pass: PASSCODE })).status).toBe(200);
    expect(used).toBe(0);
  });
});

describe("M4: video lengths and feeds can't be used to burn database writes or YouTube quota", () => {
  const vid = i => `vid${String(i).padStart(8, "0")}`;
  it("only looks up videos GoodTube has seen in a channel feed, and says which it couldn't answer yet", async () => {
    env.YT_API_KEY = "k";
    let apiCalls = 0, asked = [];
    stubGlobal("fetch", async url => {
      apiCalls++; asked = new URL(url).searchParams.get("id").split(",");
      return new Response(JSON.stringify({ items: [{ id: vid(1), contentDetails: { duration: "PT10M" }, snippet: {}, status: {} }] }));
    });
    await ensureSchema(env.DB);
    env.DB.raw.prepare("INSERT INTO channel_videos VALUES (?, ?, 't', 'a', '2026-12-01')").run(vid(1), CH);
    const made = Array.from({ length: 49 }, (_, i) => vid(100 + i));
    const r = await call(`/api/lengths?ids=${[vid(1), ...made].join(",")}`, { pass: PASSCODE });
    const body = await r.json();
    expect(body.lengths).toEqual({ [vid(1)]: 600 });
    expect(body.pending.length).toBe(49);
    expect(apiCalls).toBe(1);
    expect(asked).toEqual([vid(1)]);
    expect(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM video_meta").get().n).toBe(1);
  });
  it("made-up ids cost nothing: no YouTube call and no rows written", async () => {
    env.YT_API_KEY = "k";
    let apiCalls = 0;
    stubGlobal("fetch", async () => { apiCalls++; return new Response(JSON.stringify({ items: [] })); });
    const ids = Array.from({ length: 50 }, (_, i) => vid(500 + i)).join(",");
    for (let n = 0; n < 3; n++) expect((await call(`/api/lengths?ids=${ids}`, { pass: PASSCODE })).status).toBe(200);
    expect(apiCalls).toBe(0);
    expect(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM video_meta").get().n).toBe(0);
  });
  it("a channel feed read again within 15 minutes isn't written to the database again", async () => {
    stubGlobal("fetch", async () => new Response(`<feed><entry><yt:videoId>${vid(1)}</yt:videoId><title>t</title><published>2026-12-01T00:00:00+00:00</published></entry></feed>`));
    const sqls = [];
    const prep = env.DB.prepare;
    env.DB.prepare = sql => { sqls.push(sql); return prep(sql); };
    const waits = [];
    for (let n = 0; n < 3; n++) await call(`/api/feed?id=${CH}`, { pass: PASSCODE }, { waitUntil: p => waits.push(p) });
    await Promise.all(waits);
    expect(sqls.filter(s => /INSERT INTO channel_feeds/.test(s)).length).toBe(1);
  });
});

describe("L3: a child's history shows videos that weren't from their channels", () => {
  it("marks a ticked video that isn't in any of the child's channels", async () => {
    const parent = await signup();
    const { id, child } = await childDevice(parent);
    env.DB.raw.prepare("INSERT INTO channel_videos VALUES ('listedVid01', ?, 'Listed', 'a', '2026-12-01')").run(CH);
    for (const v of ["listedVid01", "otherVid001"]) await call("/api/kid/tick", { cookie: child, method: "POST", body: { v, played: 30, pos: 60, dur: 600 } });
    const h = await (await call(`/api/profiles/${id}/history`, { cookie: parent })).json();
    const byId = Object.fromEntries(h.days[0].videos.map(v => [v.id, v]));
    expect(byId.listedVid01.offList).toBe(false);
    expect(byId.otherVid001.offList).toBe(true);
    expect(h.days[0].seconds).toBe(60);   // time still counts either way
  });
});

describe("L1: hand-off tokens use their own secret", () => {
  it("a token signed with a key made from the passcode is refused", async () => {
    await call("/api/check", { pass: PASSCODE });
    const forgedKey = await crypto.subtle.importKey("raw", await sha256("goodtube-handoff:" + PASSCODE), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const body = `${"0".repeat(32)}.dQw4w9WgXcQ.${Math.floor(Date.now() / 1000) + 600}`;
    const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const forged = b64u(enc.encode(body)) + "." + b64u(await crypto.subtle.sign("HMAC", forgedKey, enc.encode(body)));
    expect(await readToken(env, forged)).toBe(null);
  });
  it("tokens the Worker makes still work, and the secret is kept so they survive a restart", async () => {
    const { token } = await makeToken(env, "pc", "dQw4w9WgXcQ");
    _resetSchemaFlag();
    expect(await readToken(env, token)).toEqual({ user: "pc", v: "dQw4w9WgXcQ" });
  });
});

describe("tidy-ups", () => {
  it("API responses carry a locked-down content security policy", async () => {
    const r = await call("/api/config");
    expect(r.headers.get("Content-Security-Policy")).toBe("default-src 'none'; frame-ancestors 'none'; sandbox");
    expect(r.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
  });
  it("an oversized request body is a 400, not a server error", async () => {
    const r = await call("/api/handoff", { pass: PASSCODE, method: "POST", raw: JSON.stringify({ v: "dQw4w9WgXcQ", pad: "x".repeat(400) }) });
    expect(r.status).toBe(400);
  });
  it("signing in clears that account's expired sessions", async () => {
    await signup();
    env.DB.raw.prepare("INSERT INTO sessions VALUES ('old', (SELECT id FROM users), 0, 1, 0)").run();
    await call("/api/login", { method: "POST", body: { username: "parent", password: PW } });
    expect(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_hash = 'old'").get().n).toBe(0);
  });
  it("sync refuses new settings past a per-account limit, but still allows deletions", async () => {
    const me = await signup();
    const uid = env.DB.raw.prepare("SELECT id FROM users").get().id;
    const ins = env.DB.raw.prepare("INSERT INTO kv VALUES (?, ?, '1', 1)");
    for (let i = 0; i < 2000; i++) ins.run(uid, "link:" + String(i).padStart(11, "0"));
    const add = await call("/api/sync", { cookie: me, method: "POST", body: { kv: [{ k: "link:zzzzzzzzzzz", v: { t: 1 } }] } });
    expect(add.status).toBe(413);
    const del = await call("/api/sync", { cookie: me, method: "POST", body: { kv: [{ k: "link:00000000000", v: null }] } });
    expect(del.status).toBe(200);
  });
});
