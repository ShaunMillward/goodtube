# GoodTube

**Watch on purpose.** GoodTube is a small installable web app (a PWA) that gives you a calm, algorithm-free feed of the YouTube channels you actually care about. No recommendations, no Shorts, no endless scroll.

It is deliberately small: static files plus a Cloudflare Worker, **all served by one Worker**, with a small D1 database for accounts and children's profiles. There is no build step.

> GoodTube is an independent hobby project. It is not affiliated with, endorsed by or sponsored by YouTube, Google or SponsorBlock.

## What it does

- **Channel feed.** Newest long-form videos from your channels, newest first. Shorts are left out.
- **Mindful mode.** Optional: GoodTube asks how long you want to watch, shows only videos that fit in that time (at your playback speed, from where you left off), counts only time spent playing, and offers a calm stop when the time's up. Turn it on under Settings → Mindful watching. Needs the YouTube Data API key (see [Children's profiles](#childrens-profiles)) for video lengths.
- **Tags and filtering.** Label channels (Science, Cooking...) and filter the feed with one tap. Channels you only follow for your children can be kept out of your feed and checked under a **Children's** filter, which shows how many new videos have arrived since you last looked.
- **Channel pages.** Tap a channel's logo or name to see just its videos.
- **Resume and watched state.** Remembers where you stopped. A video only counts as watched when you've actually finished it. Watched videos drop out of your feed (a note says how many are hidden), so it only shows what's new to you; turn on **Show watched videos** in Settings to see them again, and a channel's own page always shows everything.
- **Accounts and sync.** Sign in with a username and password and your channels, tags, played links, progress, watched marks and playback settings follow you between phone, tablet and the iPhone Safari player. Stored by your own Worker in a small Cloudflare D1 database.
- **Playback tools.** Default speed (1.25x), skipping of sponsor reads and subscribe reminders using [SponsorBlock](https://sponsor.ajay.app) data (see [SponsorBlock licence](#sponsorblock-licence)) with a 3 second safety margin and a tap-to-undo pill, captions off by default.
- **Play a link.** Paste any YouTube link to watch it with the same tools. On Android you can also share links to the installed app.
- **Children's profiles.** Each child gets their own channels and a daily watch time. Hand a device to a child and GoodTube offers only videos that fit in the time they have left, then stops. The limits are kept by your Worker, so clearing the app's data doesn't get round them. Inspired by [ClockwiseTV](https://clockwisetv.com).
- **Passcode gate.** Everything useful sits behind a passcode or an account. A passcode on its own gives the full app on one device (no sync); it's also the invite needed to create an account. You can revoke passcodes individually.
- **Simple layout.** Three tabs (Feed, Children, Settings). Pull down or tap the logo to refresh. Children's devices get their own bright, playful look with big buttons and a time-left ring.
- **Phone-friendly.** Landscape full-screen mode with fading controls, Android back-button handling, light and dark themes, install prompts.
- **Picture in Picture on iPhone.** iOS only allows PiP in Safari, not in Home Screen apps. GoodTube includes an "Open in Safari" hand-off page for that.
- **Video descriptions.** Upright, the video's description shows under the player's buttons (everything below the video scrolls together); sideways, the Description button opens it as a panel. Links can be tapped (they open outside GoodTube) and timestamps jump to that point. Needs `YT_API_KEY`; each description costs 1 quota unit and is kept for a day. Your player only, not children's devices.
- **Player controls.** GoodTube draws its own controls over the video (YouTube's are switched off): tap to show or hide, double-tap the left or right side to skip back or forward 10 seconds (each extra quick tap adds 10), play/pause, back and forward 10 seconds, a draggable progress bar with the time, and CC. When a video's description has creator chapters (timestamps from 0:00, at least three, each 10 seconds or more), the bar is split into them and the current chapter's name shows by the time. YouTube no longer lets embedded players choose video quality, so it picks it automatically. With the PiP option on (Safari only), videos use YouTube's own controls, because PiP needs its full-screen button.
- **Player buttons.** Close, Mark watched, Speed, Description and More. More holds the ones you need now and then: Ad Skip on/off, Open in Safari (iPhone Home Screen app only), Open in YouTube and PiP (Safari only). Sideways, they sit in one slim bar along the bottom that fades while the video plays.
- **Open in YouTube** (in More). Sends the video, at the point you're at, to the YouTube app, for example to cast it to a Chromecast. GoodTube's Ad Skip and watch tracking don't follow it there. Your player only.

### What it does not do

- It plays videos through **YouTube's own embedded player**, so YouTube's ads and sponsorship banners still appear. GoodTube cannot remove them.
- No offline viewing, and audio stops when the screen locks. (Both would need self-hosted video files, which is outside this project.)
- With a passcode only, everything lives **in the browser on that device**. Syncing needs an account (see [Accounts and sync](#accounts-and-sync)).
- Children's profiles limit what GoodTube shows, not the whole device. See [Children's profiles](#childrens-profiles).

## Licence

GoodTube is released under the [PolyForm Noncommercial License 1.0.0](LICENSE). In plain English: you're free to use, copy and change it for personal use, hobby projects, study, and by charities, schools, public bodies and similar organisations. Running it for yourself, friends and family as a hobby is fine. You may not use it for commercial purposes. That makes it *source-available* rather than open source in the strict sense. For anything commercial, please ask first by opening an issue on this repo. The full legal terms are in `LICENSE`, which is the only version that counts.

## How it works

```
Phone (PWA)  <-->  One Cloudflare Worker  -->  YouTube feeds, channel pages, oEmbed
                    |- serves the static site (index.html, watch.html, ...)
                    |- serves the API under /api/* (checks your passcode or account session)
                    |- keeps accounts and synced data in a D1 database

Phone  --> YouTube embedded player (video)
Phone  --> SponsorBlock API (segment lookup, sends only a short hash prefix)
```

The Worker exists because browsers are not allowed to read YouTube's feeds directly (CORS). It fetches public feed data for the app and refuses anyone without a valid passcode. Because the site and the API share one address, there is no CORS setup and no second Worker.

| File | Purpose |
| --- | --- |
| `index.html` | The app's page: markup and styles |
| `app.js` | The app's logic (feed, player, channels, children's profiles, sync) |
| `kid.html`, `kid.js` | What a device handed to a child shows: session picker, videos that fit, simple player |
| `fonts/` | Fredoka and Nunito (self-hosted, SIL Open Font Licence, licence files alongside) for children's devices |
| `shared.js` | Code shared by the app and the Safari player: link parsing, SponsorBlock skipping, sync merging |
| `watch.html`, `watch.js` | Minimal player page used by the iOS "Open in Safari" hand-off |
| `worker.js`, `src/` | The Worker: routing in `worker.js`; `src/core.js` (sessions, passwords, database), `src/youtube.js` and `src/videos.js` (feeds, video lengths), `src/kids.js` (children's profiles and time) |
| `wrangler.jsonc` | Tells Cloudflare to serve this repo's files, run `worker.js` for `/api/*`, and which database and rate limits to use |
| `_headers` | Security headers (Content-Security-Policy and friends) for the static files |
| `.assetsignore` | Keeps source and config files (like `worker.js`) from being published as web files |
| `manifest.webmanifest`, `sw.js`, `icon*.png` | PWA install files and icons |
| `migrations/` | The database table, for reference (the Worker creates it itself on first use) |
| `test/`, `eslint.config.js`, `package.json` | Tests and linting, run by GitHub Actions on every push |

API routes (all under `/api`). "Any" means a passcode (`X-Passcode` header) or an account session cookie; "account" means a session cookie only:

| Route | Who | Returns |
| --- | --- | --- |
| `/api/config` | public | `{liveHost, watchUrl, sync, accounts, kids}` (not sensitive) |
| `/api/check` | any | `ok` if the passcode or session is valid |
| `/api/feed?id=UC...` | any | A channel's latest long-form videos (Atom XML). Served from the database if the channel was read in the last 15 minutes; otherwise from YouTube's feed, then the YouTube Data API if YouTube refuses (with `YT_API_KEY`), then the last saved copy. The `X-Feed` header says which: `saved`, `youtube`, `api` or `old` (last saved, because YouTube couldn't be reached) |
| `/api/desc?id=VIDEO` | any | A video's description (`{desc}`), from the database if read in the last day, otherwise the YouTube Data API (needs `YT_API_KEY`) |
| `/api/resolve?handle=@name` | any | `{id, name, avatar}` for a channel handle |
| `/api/channel?id=UC...` | any | `{id, name, avatar}` for a channel ID |
| `/api/video?id=VIDEOID` | any | `{id, title, author}` for a video |
| `POST /api/signup` | public, with a passcode | `{passcode, username, password}`: creates an account and signs in |
| `POST /api/login` | public | `{username, password}`: signs in (sets the session cookie) |
| `POST /api/logout` | account | Ends this session, or every session with `{all: true}` |
| `GET /api/me` | account | `{username}` |
| `POST /api/password` | account | `{current, password}`: changes the password and signs out other devices |
| `POST /api/account/delete` | account | `{password}`: deletes the account and everything synced to it |
| `GET /api/sync?since=MS` | account | Changes since then: `{now, more, items: [{v, t, d, seen, u}], kv: [{k, v, u}]}` |
| `POST /api/sync` | account | Saves up to 200 progress items `{v, t, d, seen}` and 200 `kv` entries `{k, v}` (channels, links, settings) |
| `GET /api/lengths?ids=a,b,…` | any | `{lengths: {id: seconds}, pending: [ids]}` for up to 50 videos, for mindful mode (needs `YT_API_KEY`; looked up once and stored). Only videos GoodTube has seen in a channel feed are looked up; others come back in `pending` |
| `POST /api/handoff` | any | `{token, exp}`: a 12-hour token for one video, for the Safari player (a passcode's token plays but doesn't save progress) |
| `GET/POST /api/progress` | hand-off token | Reads or saves progress for the token's video (`Authorization: Bearer <token>`) |
| `GET /api/admin/users` | admin | Everyone with an account: joined, last active, devices, children, which passcode they joined with (its number in `PASSCODES`, never the code). 404 for anyone not in `ADMINS` |
| `POST /api/admin/delete` | admin | `{username, password}`: removes that account and everything stored for it (the password is the admin's own) |

Children's profiles. "Parent" is an account session; "child" is a device handed to a child, which can use only `/check`, `/me` and these child routes:

| Route | Who | Does |
| --- | --- | --- |
| `GET /api/profiles` | parent | Children with settings, channels, today's time and open requests; whether a PIN is set |
| `POST /api/profiles` | parent | `{name, settings, channels}`: adds a child |
| `POST /api/profiles/<id>` | parent | Updates a child's name, settings and channels |
| `POST /api/profiles/<id>/handover` | parent | This device becomes the child's (needs a parent PIN) |
| `POST /api/profiles/<id>/extra` | parent | `{minutes}`: extra time today; also undoes End now |
| `POST /api/profiles/<id>/end` | parent | End now: no more watching today, on any device |
| `GET /api/profiles/<id>/history` | parent | The last 7 days: per video, time played, how far it got, time skipped ahead; hidden videos |
| `POST /api/profiles/<id>/hide` | parent | `{v, hidden}`: hides a video from this child, or shows it again |
| `POST /api/profiles/<id>/answer` | parent | `{id, answer: "yes" or "no"}`: answers a request for more time |
| `POST /api/profiles/<id>/delete` | parent | Deletes the child and everything recorded for them |
| `GET /api/asks` | parent | Today's open requests for more time, across all children |
| `POST /api/pin` | parent | `{password, pin}`: sets the parent PIN |
| `GET /api/kid/state` | child | Name, settings, today's time (and why it's stopped, if it has), the latest request, what was watched |
| `GET /api/kid/videos?fits=SECONDS` | child | Up to 12 videos that fit |
| `GET /api/kid/chapters?id=VIDEO` | child | The video's creator chapters (`[{s, title}]`) when skipping ahead is allowed; only for videos from the child's own channels |
| `POST /api/kid/tick` | child | `{v, played, pos, dur, skipped}` every 30 seconds of playing; returns today's time |
| `POST /api/kid/ask` | child | `{minutes}`: asks a parent for more time (3 times a day at most) |
| `POST /api/kid/exit` | child | `{pin}` or `{password}`: the device is the parent's again |

## Set it up from scratch

You need a free [GitHub](https://github.com) account and a free [Cloudflare](https://dash.cloudflare.com) account. A custom domain is optional.

### 1. Copy the repository

Fork this repo, or create a new repository and upload the files. (GitHub's web uploader skips files that start with a dot. If you need `.assetsignore` or `.gitignore`, create them with **Add file > Create new file** instead. `.assetsignore` matters: without it, source files like `worker.js` get published as web files.)

### 2. Create the Worker from your repo

1. In Cloudflare, go to **Workers & Pages > Create > Import a repository** (connect to Git) and pick your copy of the repo.
2. Name the Worker **`goodtube`**, or change `"name"` in `wrangler.jsonc` to match whatever you call it. The two must agree.
3. Leave the build command empty and the deploy command as `npx wrangler deploy`.
4. After the first deploy, open the Worker's **Settings > Domains & Routes** and make sure the `workers.dev` address is enabled. Your site is now at `https://goodtube.your-subdomain.workers.dev`.

### 3. Set your passcode (required)

In the Worker's **Settings > Variables and Secrets**, add:

- `PASSCODES` as a **Secret**: one or more passcodes separated by commas, e.g. `three-random-words,another-long-phrase`. Give each person their own so you can revoke them individually. Use long passphrases: guesses are rate-limited (see below), not blocked outright.

Deploy again so it applies. Never commit passcodes to the repo.

Optional plain variables (they survive redeploys because `wrangler.jsonc` sets `keep_vars`):

- `LIVE_HOST`: the hostname of your real site, e.g. `goodtube.example.com`. Any other address (preview builds, `workers.dev`) then shows a **BETA** tag and amber icon, so test copies can't be mistaken for the real one.
- `ADMINS` (optional): usernames, comma-separated, who can see everyone with an account and remove an account, e.g. `shaun`. **Create the account first, then add its name:** a name listed in `ADMINS` can't be used to sign up, so nobody else can claim it. Admins see a **People with accounts** section under Settings → Family; nobody else can see or use it. Removing an account needs the admin's own password, deletes everything stored for it and signs it out everywhere. An admin can't remove themselves or another admin there (use Delete account for yourself).
- `PBKDF2_ITERATIONS`: how hard passwords are to crack if the database ever leaked. The default (20,000) fits the free plan's 10 ms CPU limit per request. On Workers Paid, set it to `100000`, the most Workers allows. Existing passwords are upgraded the next time each person signs in.
- `WATCH_URL`: normally leave this unset. The iPhone "Open in Safari" button opens `/watch.html` on your own site in Safari. Only set it if you host `watch.html` somewhere else.

### 4. Open it and add channels

1. Open your site and enter one of your passcodes.
2. Tap **Channels**, type a handle like `@somechannel` and tap **Add**. If a handle isn't found, paste the channel's ID (it starts with `UC`).
3. Tap **Done**.

### 5. Optional: use your own domain

If your domain's DNS is on Cloudflare: Worker **Settings > Domains & Routes > Add > Custom domain**, e.g. `goodtube.example.com`. Then set `LIVE_HOST` to it.

### 6. Install it on a phone

- **iPhone or iPad:** open the site in **Safari**, tap Share, then **Add to Home Screen**.
- **Android (Chrome):** menu, then **Install app** (or **Add to Home screen**). Chrome may show an Install button in the app.

The in-app Help page (the **?** button) repeats these instructions for your users.

### 7. Accounts, sync and rate limits (set up automatically)

`wrangler.jsonc` asks Cloudflare for two things, and both are created on deploy without extra steps:

- **A D1 database called `goodtube`** for accounts and sync. Wrangler creates it on the first deploy (Cloudflare's automatic provisioning, currently in open beta) and the Worker creates its tables on first use. If provisioning doesn't work for you, run `npx wrangler d1 create goodtube` and paste the `database_id` it prints into the `d1_databases` entry. To turn accounts and sync off, delete the `d1_databases` block: only passcodes then work, and everything stays on each device.
- **Two rate limits per IP address:** 10 a minute on routes that check a passcode, password or PIN (`/check`, `/login`, `/signup`, `/pin`, `/kid/exit`, password change, account deletion) and 150 API calls a minute overall. A wrong passcode on any route also counts against the 10-a-minute limit, so passcodes can't be guessed at the faster rate. They're counted per Cloudflare location, so they're approximate. The `namespace_id` values (7101, 7102) only need to be unique in your Cloudflare account. If a deploy ever rejects the `ratelimits` block, delete it: the Worker carries on without rate limiting.

On the free plan this stays well inside Cloudflare's daily allowances: the app sends progress at most every 30 seconds while a video plays, plus when you pause, close or leave it.

## Accounts and sync

There are two ways in:

| | Passcode | Account |
| --- | --- | --- |
| Feeds, playback, Ad Skip | Yes | Yes |
| Children's profiles | No | Yes |
| Channels, tags, links, progress, speed | On this device only | Synced to every device you sign in on |
| iPhone "Open in Safari" sends your place back | No (Safari keeps its own) | Yes |

**Creating an account needs a passcode**, so passcodes work as invites. Someone already using a passcode can tap **Settings → the account card → Create an account**. Whatever was on that device (channels, progress, settings) is added to the new account. Usernames are 3 to 32 letters, numbers, dots, dashes or underscores, and not case-sensitive. Passwords must be at least 12 characters.

**How sync works.** The app sends changes a few seconds after you make them (progress at most every 30 seconds while a video plays, and when you pause, close or leave it). It fetches changes from your other devices whenever you return to it. If both devices changed the same thing, the change that hasn't reached the server yet wins; otherwise the latest one does. Signing in on a device that already has channels adds them to the account, with the account's copy winning on anything both have. Signing out removes the account's channels and progress from that device (they stay in the account).

**Sessions.** Signing in sets an httpOnly, Secure, SameSite=Strict cookie that page scripts can't read. It lasts 90 days from last use. **Settings → the account card** has Change password (which signs out your other devices, including ones handed to children, and clears the parent PIN), Sign out, Sign out on every device, and Delete account (removes the account and everything synced to it).

**iPhone "Open in Safari".** Safari and the Home Screen app don't share storage or cookies, so the app gives the Safari page a short-lived token when you hand off. The token only lets that page read and save progress for that one video, for 12 hours, and it's removed from the address bar as soon as the page opens. Your password and session never leave the app. Tokens are signed with a random key the Worker makes for itself and keeps in D1 (table `app_secrets`), so nobody can forge one; deleting the account cancels its tokens. To cancel every outstanding token, delete that row: `npx wrangler d1 execute goodtube --remote --command "DELETE FROM app_secrets"`.

**Managing accounts (admin).** There's no admin screen; use Wrangler from your copy of the repo:

```
npx wrangler d1 execute goodtube --remote --command "SELECT username, invited_by, datetime(created/1000,'unixepoch') FROM users"
npx wrangler d1 execute goodtube --remote --command "DELETE FROM users WHERE username = 'someone'"
```

Deleting a user signs them out everywhere (their sessions stop working). To also remove their data: `DELETE FROM progress WHERE user = '<id>'` and the same for `kv` and `sessions`. `invited_by` is the first 8 characters of the SHA-256 of the passcode they signed up with, so you can see which passcode created which account. Revoking a passcode stops new sign-ups with it but doesn't close existing accounts.

## Sharing it with friends

Give each friend their own passcode (add it to `PASSCODES`, comma-separated). They can use the app with it straight away, and create an account with it if they want sync. To remove someone, delete their passcode and redeploy, and delete their account if they made one (see [Accounts and sync](#accounts-and-sync)). Failed passcode and password attempts show up in the Worker's logs (**Observability**) as `auth_failed` and `login_failed`.

## Children's profiles

Needs an account and a YouTube Data API key (below). In the **Children** tab:

1. **Set a parent PIN** (4 to 8 digits; setting it needs your account password). It's the same on every device.
2. **Add a child**: a name and colour, daily watch time for school days and weekends, the session lengths they can pick, optional watching hours (for example 7am to 7:30pm on school days), the longest single video, whether they can skip ahead, and which of your channels they can watch. Add as many children as you like.
3. **Hand this device to…** turns the device into that child's until you take it back with your PIN (or your account password).

On a child's device, GoodTube asks how long they want to watch, then shows up to 12 videos from their channels that fit in that time, part-watched ones first. YouTube's own controls are hidden (they include links out to YouTube) and replaced with Play/Pause, back 10 seconds, captions and full screen. If you allow skipping ahead, a progress bar they can drag appears too, marked with the video's creator chapters and showing the current chapter's name (only the chapter times and names reach the child's device, never the description or its links); otherwise skipping ahead is undone. YouTube's title bar and "More videos" suggestions, which it shows over a paused video, are kept out of sight. Speed is fixed at normal. Sideways on a phone, the video fills the screen and a tap shows the controls. Only time actually spent playing counts. If a rewind means a video won't finish in time, a notice says so straight away, and playback stops at the limit. When the session or the day's time runs out, a "That's it" screen lists what they watched. Outside the watching hours the device says when videos start, or that they're finished for today, and a video playing at the end of the hours stops then.

**From your own phone**, in the Children tab (the ⋯ menu on a child's card, or tap the child for their page):

- **+15 min today** adds time for today only; unused time doesn't carry over.
- **End now** stops watching for today on any device the child has (a playing video stops within half a minute). +15 min today undoes it.
- **History** shows the last 7 days: each video, how long it is, how much was watched, whether it was finished and any time skipped ahead (if you allow skipping). **Hide** keeps a video off that child's list from then on; hidden videos are listed at the bottom with **Show** to bring them back.
- **Requests.** When a child's time for the day runs out, they can tap **Ask for 15 more minutes** (up to 3 times a day). The request appears at the top of GoodTube on any device where you're signed in (it checks every minute while the app is open) and as a card in the Children tab, with **Yes** and **Not today**; the Children tab shows how many are waiting. The child's device updates by itself with the answer. GoodTube doesn't send push notifications, so you'll only see a request while GoodTube is open.

**How it's enforced.** Handing over swaps the device's account session for a child session that can only use the child routes: the Worker builds the video list, counts the time, and refuses everything else (adding channels, playing links, sync, settings). Clearing the app's data on the device signs it out completely, and getting back in needs your password. Ten wrong PINs lock the PIN until the account password is used, however quickly the guesses arrive. Changing your password, or **Sign out on every device**, also signs out every device handed to a child (they show the sign-in screen); changing the password also clears the parent PIN, so set a new one. The time limit relies on the child's GoodTube page reporting what it plays: a determined child with a computer could stop it reporting, which is one more reason to use Screen Time or Family Link alongside it. History marks anything played that wasn't from the child's channels. Changes to a child's settings apply on their device straight away.

**Limits.** Children's profiles limit what GoodTube shows, not the whole device: a child can still open YouTube in a browser or the YouTube app, so use Screen Time (iPhone, iPad) or Family Link (Android) alongside it. Video lengths, age restrictions and the Shorts filter come from YouTube; anything YouTube can't describe isn't offered. "Today" uses the household's time zone (`TIMEZONE`, default `Europe/London`).

**The YouTube Data API key.** Video lengths come from Google's YouTube Data API, which is free (a project gets 10,000 quota units a day; GoodTube uses about 1 unit per 50 new videos, and stores lengths so it never looks a video up twice). The key is also the backup for channel feeds: when YouTube refuses the free feed, a channel is read through the API for 1 unit (2 if it has no long-form playlist), at most once every 15 minutes per channel, so even 30 channels refused all day stay well under the daily limit. Signed in to your own Google account:

1. Go to [console.cloud.google.com](https://console.cloud.google.com), create a project (e.g. "goodtube").
2. **APIs & Services → Library**: enable **YouTube Data API v3**.
3. **APIs & Services → Credentials → Create credentials → API key**. Edit it: under **API restrictions**, restrict it to YouTube Data API v3. Leave application restrictions at None (the Worker calls it from Cloudflare's servers).
4. Add it to the Worker as a **Secret** named `YT_API_KEY`.

Before v2.5, kids mode was a PIN lock kept on each device. A device still in that mode is signed out when it updates (its data is kept), so a parent signs in and sets up children's profiles.

## Testing changes safely (optional)

In the Worker's Git settings, turn on **Builds for preview branches** and set the preview command to `npx wrangler versions upload`. In **Domains & Routes**, enable **Preview URLs**. Every non-production branch then gets its own preview address (typically `branchname-goodtube.your-subdomain.workers.dev`) serving its own copy of the site **and** the API, using the same passcodes. Browser storage is per address, so a preview starts empty and cannot affect your real data. Merge a pull request to go live, and use GitHub's **Revert** button to undo.

### Running it locally

```
npm install
echo "PASSCODES=test" > .dev.vars     # git-ignored, never served
npm run dev
```

Then open the address it prints and use `test` as the passcode. A local database is created automatically.

### Tests and linting

```
npm test        # Node's built-in test runner: the Worker's routes (with a real SQLite database) and the shared helpers
npm run lint    # ESLint
```

GitHub Actions runs both, plus `npm audit`, on every push to `main` or `beta` and on pull requests.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| A child's device says "Not ready yet" | The Worker has no `YT_API_KEY` secret. Add it (see [Children's profiles](#childrens-profiles)) |
| A child sees "Nothing else fits" straight away | Their channels' recent videos are all longer than the time left or their longest-video setting, or they've watched them all. New channels' feeds are read a few at a time, so try again in a minute |
| Forgot the parent PIN | On the child's device tap Parent, then "Use the account password instead". Then set a new PIN under Settings → Parent PIN |
| "Passcode not accepted" | Wrong passcode, or the `PASSCODES` secret has stray characters |
| No "Sign in" or "Create account" tabs | Accounts need the D1 database. Check the Worker's **Settings > Bindings** shows `DB` |
| "You've been signed out" | The session expired (90 days unused), the password was changed on another device, or someone used "Sign out on every device" |
| Forgot password | There's no email reset. An admin can delete the account (see [Accounts and sync](#accounts-and-sync)) so it can be created again; its synced data is lost |
| "Couldn't reach the server" | The `/api` routes aren't reaching the Worker (check `wrangler.jsonc` was deployed), or the phone is offline |
| Site loads but you see a "Not found" page | The static files weren't published. Check the build log and `.assetsignore` |
| Feed says "Couldn't check … for new videos just now" | YouTube refused the Worker's requests and there was no `YT_API_KEY` backup (or it failed), so you're seeing the last saved videos. GoodTube tries again after 5 minutes. Add `YT_API_KEY` so refused channels are read through the API instead; the browser console lists the details |
| A handle won't resolve | Paste the channel's `UC...` ID instead |
| Update not showing | Check the version at the bottom of Settings: every update raises at least the last number (3.1.6, then 3.1.7). If it's still the old one, tap it to clear caches and reload |
| No "Open in Safari" in the player's More menu | It only shows in the iPhone/iPad Home Screen app |
| "Open in Safari" opens a blank page | `watch.html` isn't on the branch Cloudflare publishes. You should now see a "Page not found" message instead of a white page |
| Safari progress doesn't show in the app | Only works when signed in to an account (not with a passcode). Progress is picked up when you switch back to the app; it's only sent after 15 seconds of watching |
| "too many requests" / "Too many tries" | The rate limit was hit, usually from repeated wrong passcodes or passwords. Wait a minute |
| A video or avatar won't load after an update | The Content-Security-Policy in `_headers` may need a new YouTube address. Check the browser console for "Refused to load" |
| No Picture in Picture on iPhone | iOS only allows it in Safari. Use **Open in Safari**, or open the site in Safari directly |

## Privacy

There are no analytics, and search engines and AI crawlers are asked not to index the app (`robots.txt` plus a `noindex` tag and header). With a passcode, channels, tags, settings and progress stay in your browser. With an account, your own Cloudflare D1 database stores your username, a salted PBKDF2 hash of your password (never the password), the hashes of your session cookies, and what you sync: channel IDs, names and tags, played links, video IDs with positions and watched marks, and your speed and Ad Skip settings. For children's profiles it also stores each child's name, settings and channels, a hash of your parent PIN, how many seconds of which videos each child watched each day (with how far into each video they got and any time skipped ahead), videos you've hidden, and their requests for more time. History older than 7 days isn't shown, but stays stored until you delete the child. Deleting a child's profile removes its history; deleting your account removes all of it. Video titles, lengths and age ratings looked up from YouTube are public data, shared across all accounts on your GoodTube. Your Worker sees the channel IDs and video IDs the app asks for, and its logs record failed passcode and password attempts (not what was tried). SponsorBlock lookups send only a short hash prefix of the video ID. Videos are played by YouTube's embedded player, which is subject to YouTube's own terms and privacy policy.

## Fragility, honestly

GoodTube depends on public but unofficial YouTube endpoints (channel feeds, channel pages for logos and handles, oEmbed). YouTube can change or restrict these at any time, and requests from cloud providers are sometimes throttled. If they change, parts of the app may stop working until the Worker is updated.

## Credits and terms

- Video playback uses the [YouTube IFrame Player API](https://developers.google.com/youtube/iframe_api_reference). Use of YouTube is subject to the [YouTube Terms of Service](https://www.youtube.com/t/terms).
- Sponsor segment data comes from [SponsorBlock](https://sponsor.ajay.app) and is licensed separately from this code. See below.
- GoodTube's own code is released under the [PolyForm Noncommercial License 1.0.0](LICENSE).

## SponsorBlock licence

Uses SponsorBlock data licensed under CC BY-NC-SA 4.0 from https://sponsor.ajay.app/.

SponsorBlock's official [database page](https://api.sponsor.ajay.app/database) states that "the API and database follow [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) unless you have explicit permission", and that anyone needing to use them in a way that breaks that licence should contact the author. In practice this means:

- **Attribution is required.** GoodTube shows "(Using SponsorBlock)" beside the Ad Skip feature in its Help page and on the Safari player page, plus the statement above, following SponsorBlock's [attribution template](https://gist.github.com/ajayyy/4b27dfc66e33941a45aeaadccb51de71). Keep these if you fork the project.
- **Non-commercial use only.** GoodTube's own licence (PolyForm Noncommercial) already limits it to non-commercial use, which matches SponsorBlock's terms. The licence on this repo covers GoodTube's code only; it does not extend to SponsorBlock's data. Anything commercial would need the repo owner's permission for the code and, for Ad Skip, SponsorBlock's author's permission too (or the feature removed).
- **ShareAlike.** Adaptations of the *data* must be shared under the same licence. GoodTube fetches segments on the fly, uses them unmodified, and does not store, mirror or redistribute them.

This is a plain-English summary, not legal advice. Check SponsorBlock's own page for the current terms.
