// Account admin: lets the people named in ADMINS (a comma-separated list of usernames, set as a Worker
// variable in Cloudflare) see who has an account and remove one. Only someone who can change the Worker's
// settings can make anyone an admin. To everyone else these routes don't exist (404).
//
//   GET  /api/admin/users    admin  {"users":[{username, created, lastSeen, devices, children, passcode, admin, you}]}
//   POST /api/admin/delete   admin  {"username","password"} removes that account and everything stored for it

import { MAX_PASSWORD, hex, json, log, readBody, sha256, verifyPassword } from "./core.js";

const admins = env => (env.ADMINS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
export const isAdminName = (env, username) => admins(env).includes(username);
export const isAdmin = (env, account) => !!account && !account.child && isAdminName(env, account.username);

/**
 * Handles /admin/* for an account session. `deleteStatements(db, userId)` returns the statements that
 * remove an account and its data (shared with the user's own Delete account).
 */
export async function handleAdmin(request, env, route, method, account, deleteStatements) {
  const notFound = () => json({ error: "not found" }, 404);
  if (!isAdmin(env, account)) return notFound();
  const db = env.DB, now = Date.now();

  if (route === "/admin/users" && method === "GET") {
    // Which passcode each person joined with, by its position in PASSCODES (the codes themselves aren't sent)
    const codes = (env.PASSCODES || "").split(",").map(s => s.trim()).filter(Boolean);
    const prefixes = await Promise.all(codes.map(async c => hex(await sha256(c)).slice(0, 8)));
    const { results } = await db.prepare(
      "SELECT u.id AS id, u.username AS username, u.created AS created, u.invited_by AS invited, " +
      "(SELECT MAX(seen) FROM sessions s WHERE s.user_id = u.id) AS last, " +
      "(SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires > ?1) AS devices, " +
      "(SELECT COUNT(*) FROM profiles p WHERE p.user_id = u.id) AS children " +
      "FROM users u ORDER BY u.username",
    ).bind(now).all();
    const adminNames = admins(env);
    return json({
      users: (results || []).map(r => ({
        username: r.username, created: r.created, lastSeen: r.last || null, devices: r.devices, children: r.children,
        passcode: prefixes.indexOf(r.invited) + 1 || null,   // 1-based; null if it was a code you've since removed
        admin: adminNames.includes(r.username), you: r.id === account.id,
      })),
    });
  }

  if (route === "/admin/delete" && method === "POST") {
    const body = await readBody(request, 2048);
    // Your own password, so a phone left signed in can't be used to remove people
    const me = await db.prepare("SELECT pw FROM users WHERE id = ?1").bind(account.id).first();
    const pw = String((body && body.password) || "").slice(0, MAX_PASSWORD);
    if (!me || !(await verifyPassword(pw, me.pw))) { log("reauth_failed", { route }); return json({ error: "login" }, 401); }
    const username = String((body && body.username) || "").trim().toLowerCase();
    const target = await db.prepare("SELECT id FROM users WHERE username = ?1").bind(username).first();
    if (!target) return json({ error: "no such account" }, 404);
    if (target.id === account.id || admins(env).includes(username)) return json({ error: "admin" }, 400);   // use Delete account for yourself
    await db.batch(await deleteStatements(db, target.id));
    log("admin_removed_account");
    return json({ ok: true });
  }
  return notFound();
}
