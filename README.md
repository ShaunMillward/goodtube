# GoodTube

**Watch on purpose.** GoodTube is a small installable web app (a PWA) that gives you a calm, algorithm-free feed of the YouTube channels you actually care about. No recommendations, no Shorts, no endless scroll.

It is deliberately tiny: static files plus a few lines of Cloudflare Worker code, **all served by one Worker**. There is no database, no account system and no build step.

> GoodTube is an independent hobby project. It is not affiliated with, endorsed by or sponsored by YouTube, Google or SponsorBlock.

## What it does

- **Channel feed.** Newest long-form videos from your channels, newest first. Shorts are left out.
- **Tags and filtering.** Label channels (Science, Cooking...) and filter the feed with one tap.
- **Channel pages.** Tap a channel's logo or name to see just its videos.
- **Resume and watched state.** Remembers where you stopped. A video only counts as watched when you've actually finished it.
- **Playback tools.** Default speed (1.25x), skipping of sponsor reads and subscribe reminders using [SponsorBlock](https://sponsor.ajay.app) data (see [SponsorBlock licence](#sponsorblock-licence)) with a 3 second safety margin and a tap-to-undo pill, captions off by default.
- **Play a link.** Paste any YouTube link to watch it with the same tools. On Android you can also share links to the installed app.
- **Kids mode.** A parent-PIN lock that limits the app to channels a parent has approved.
- **Passcode gate.** Everything useful sits behind a passcode checked by the Worker, so you can share the app with friends and revoke people individually.
- **Phone-friendly.** Landscape full-screen mode with fading controls, Android back-button handling, light and dark themes, install prompts.
- **Picture in Picture on iPhone.** iOS only allows PiP in Safari, not in Home Screen apps. GoodTube includes an "Open in Safari" hand-off page for that.

### What it does not do

- It plays videos through **YouTube's own embedded player**, so YouTube's ads and sponsorship banners still appear. GoodTube cannot remove them.
- No offline viewing, and audio stops when the screen locks. (Both would need self-hosted video files, which is outside this project.)
- Your channels, tags, progress and settings live **in the browser on each device**. They do not sync between devices.
- Kids mode is a guardrail, not a security system. See [Kids mode](#kids-mode).

## Licence

GoodTube is released under the [PolyForm Noncommercial License 1.0.0](LICENSE). In plain English: you're free to use, copy and change it for personal use, hobby projects, study, and by charities, schools, public bodies and similar organisations. Running it for yourself, friends and family as a hobby is fine. You may not use it for commercial purposes. That makes it *source-available* rather than open source in the strict sense. For anything commercial, please ask first by opening an issue on this repo. The full legal terms are in `LICENSE`, which is the only version that counts.

## How it works

```
Phone (PWA)  <-->  One Cloudflare Worker  -->  YouTube feeds, channel pages, oEmbed
                    |- serves the static site (index.html, watch.html, ...)
                    |- serves the API under /api/* (checks your passcode)

Phone  --> YouTube embedded player (video)
Phone  --> SponsorBlock API (segment lookup, sends only a short hash prefix)
```

The Worker exists because browsers are not allowed to read YouTube's feeds directly (CORS). It fetches public feed data for the app and refuses anyone without a valid passcode. Because the site and the API share one address, there is no CORS setup and no second Worker.

| File | Purpose |
| --- | --- |
| `index.html` | The whole app: UI, logic and styles in one file |
| `watch.html` | Minimal player page used by the iOS "Open in Safari" hand-off |
| `worker.js` | The Worker: serves the API (passcode check, feed and lookup proxy) |
| `wrangler.jsonc` | Tells Cloudflare to serve this repo's files and run `worker.js` for `/api/*` |
| `.assetsignore` | Keeps source and config files (like `worker.js`) from being published as web files |
| `manifest.webmanifest`, `sw.js`, `icon*.png` | PWA install files and icons |

API routes (all under `/api`, all need the `X-Passcode` header except `config`):

| Route | Returns |
| --- | --- |
| `/api/config` | `{liveHost, watchUrl}` (public, not sensitive) |
| `/api/check` | `ok` if the passcode is valid |
| `/api/feed?id=UC...` | A channel's feed (XML) |
| `/api/resolve?handle=@name` | `{id, name, avatar}` for a channel handle |
| `/api/channel?id=UC...` | `{id, name, avatar}` for a channel ID |
| `/api/video?id=VIDEOID` | `{id, title, author}` for a video |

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

- `PASSCODES` as a **Secret**: one or more passcodes separated by commas, e.g. `three-random-words,another-long-phrase`. Give each person their own so you can revoke them individually. Use long passphrases, because there is no limit on wrong guesses.

Deploy again so it applies. Never commit passcodes to the repo.

Optional plain variables (they survive redeploys because `wrangler.jsonc` sets `keep_vars`):

- `LIVE_HOST`: the hostname of your real site, e.g. `goodtube.example.com`. Any other address (preview builds, `workers.dev`) then shows a **BETA** tag and amber icon, so test copies can't be mistaken for the real one.
- `WATCH_URL`: the full address of `watch.html` on a **different address from the app**, e.g. `https://goodtube.your-subdomain.workers.dev/watch.html`. This powers the iPhone "Open in Safari" button. It must differ from the address the app runs on, otherwise iOS keeps the link inside the Home Screen app. Leave it unset to hide the button.

### 4. Open it and add channels

1. Open your site and enter one of your passcodes.
2. Tap **Channels**, type a handle like `@somechannel` and tap **Add**. If a handle isn't found, paste the channel's ID (it starts with `UC`).
3. Tap **Done**.

### 5. Optional: use your own domain

If your domain's DNS is on Cloudflare: Worker **Settings > Domains & Routes > Add > Custom domain**, e.g. `goodtube.example.com`. Then set `LIVE_HOST` to it, and set `WATCH_URL` to the `workers.dev` address of `watch.html` (a different address from your custom domain).

### 6. Install it on a phone

- **iPhone or iPad:** open the site in **Safari**, tap Share, then **Add to Home Screen**.
- **Android (Chrome):** menu, then **Install app** (or **Add to Home screen**). Chrome may show an Install button in the app.

The in-app Help page (the **?** button) repeats these instructions for your users.

## Sharing it with friends

Give each friend their own passcode (add it to `PASSCODES`, comma-separated). Their channels and settings stay on their own device. To remove someone, delete their passcode and redeploy.

## Kids mode

In **Channels**, scroll to **Kids mode**, set a PIN, tap **Tags** on each channel you've agreed and choose **Approve for kids**, then turn kids mode on. The app then shows only approved channels and asks for the PIN before anything can be changed.

It is a device-level guardrail for young children, **not** a full child-safety system:

- Videos play through YouTube's own player, whose title and logo can still link out to YouTube.
- The lock is stored in the browser, so deleting the app's data removes it. A forgotten PIN is fixed the same way.
- A child can still reach YouTube through Safari or the YouTube app. iOS Screen Time restrictions complement GoodTube; they don't replace it.

## Testing changes safely (optional)

In the Worker's Git settings, turn on **Builds for preview branches** and set the preview command to `npx wrangler versions upload`. In **Domains & Routes**, enable **Preview URLs**. Every non-production branch then gets its own preview address (typically `branchname-goodtube.your-subdomain.workers.dev`) serving its own copy of the site **and** the API, using the same passcodes. Browser storage is per address, so a preview starts empty and cannot affect your real data. Merge a pull request to go live, and use GitHub's **Revert** button to undo.

### Running it locally

```
npm install -g wrangler
echo "PASSCODES=test" > .dev.vars     # git-ignored, never served
npx wrangler dev
```

Then open the address it prints and use `test` as the passcode.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| "Passcode not accepted" | Wrong passcode, or the `PASSCODES` secret has stray characters |
| "Couldn't reach the server" | The `/api` routes aren't reaching the Worker (check `wrangler.jsonc` was deployed), or the phone is offline |
| Site loads but you see a "Not found" page | The static files weren't published. Check the build log and `.assetsignore` |
| Feed shows error 502/503 | YouTube is rate-limiting or refusing the Worker's requests. Wait 10-15 minutes. The app already limits how often it asks |
| A handle won't resolve | Paste the channel's `UC...` ID instead |
| Update not showing | Tap the version line in the footer to clear caches and reload |
| No "Open in Safari" button | It only shows in the iPhone/iPad Home Screen app, and only if `WATCH_URL` is set |
| No Picture in Picture on iPhone | iOS only allows it in Safari. Use **Open in Safari**, or open the site in Safari directly |

## Privacy

There are no analytics and no accounts. Channels, tags, progress and settings stay in your browser. Your Worker sees the channel IDs and video IDs the app asks for. SponsorBlock lookups send only a short hash prefix of the video ID. Videos are played by YouTube's embedded player, which is subject to YouTube's own terms and privacy policy.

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
