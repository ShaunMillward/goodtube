# Changelog

All notable changes to GoodTube. Format: [Keep a Changelog](https://keepachangelog.com/).

## [2.4] - 2026-12-19

### Added
- Accounts: username and password sign-in alongside passcodes. A passcode is needed to create an account, so passcodes work as invites.
- Account holders sync channels, tags, kids approvals, played links, progress, watched marks, speed and Ad Skip between devices.
- Account page under Channels: change password (signs out other devices), sign out, sign out everywhere, delete account (removes all synced data).
- Sessions use an httpOnly, Secure, SameSite=Strict cookie (90 days from last use); only its hash is stored.
- Passwords are hashed with salted PBKDF2-SHA256 (`PBKDF2_ITERATIONS`, default 20,000 for the free plan; upgraded on next sign-in when raised).

### Changed
- Sync and the iPhone Safari hand-off are now for accounts only. Passcode users keep everything on the device.
- API POSTs must be JSON (blocks cross-site form posts).

## [2.3] - 2026-12-19

### Added
- Progress sync through the Worker (Cloudflare D1): positions and watched marks follow you between devices.
- The iPhone "Open in Safari" player sends your place back to the app, using a 12-hour token for that one video (the passcode never leaves the app).
- Rate limits on the API (10 login checks and 150 calls a minute per IP).
- Security headers for the site (`_headers`): Content-Security-Policy, `frame-ancestors 'none'`, `nosniff`, Referrer-Policy, Permissions-Policy.
- Tests (Node's built-in test runner, no extra packages), linting (ESLint), GitHub Actions CI and Dependabot.
- Worker logs (observability) with failed passcode attempts.
- `LICENSE` (PolyForm Noncommercial 1.0.0).

### Changed
- App and Safari-player scripts moved out of the HTML into `app.js`, `watch.js` and `shared.js` (needed for the Content-Security-Policy, and removes the duplicated player code).
- Passcodes are compared in constant time, and every passcode is checked on each request.
- The service worker caches only the app's own files, without query strings, so share links and titles no longer pile up in the cache.
- Stored history is capped (3,000 watched, 500 part-watched) and removed channels are dropped from the feed cache.

### Fixed
- Videos from a channel vanished after its name was filled in, because the app matched channels by name. It now uses the channel ID.
- Shorts could appear when the Worker fell back to a channel's full feed. They're now filtered out.
- Worker errors and slow YouTube responses returned Cloudflare's error page; they now return a clear error after 8 seconds.
- `/api/channel` returned an empty name instead of "not found"; channel names with `<`, `>` or numeric entities showed raw codes.
- Overlapping refreshes when returning to the app.
- One malformed feed entry dropped the whole channel.
- Kids mode accepted any PIN if the PIN record was missing.
- Video IDs from feeds weren't checked before being placed into the page.
- Odd speed values in the Safari player link are clamped to the offered speeds.
