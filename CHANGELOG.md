# Changelog

All notable changes to GoodTube. Format: [Keep a Changelog](https://keepachangelog.com/).

## [3.4.0] - 2027-01-01

### Added
- Double-tap the left or right side of the video to skip back or forward 10 seconds, as in YouTube's app; each further quick tap adds another 10, and "« 20 s" / "10 s »" shows how far. The small 10-second buttons still work with one tap. A single tap on the sides now waits a moment to see whether a second follows before showing or hiding the controls; a tap in the middle is still instant.

### Fixed
- After the app had been in the background, pressing play could start the video but Pause then did nothing: iPhone can leave YouTube's player no longer taking orders from GoodTube. The player is now rebuilt at the same point (3 seconds back) when the app comes back after more than 5 seconds with the video not having played while away, and if a Pause is ignored (the video still moving 2 seconds later), with a "Reconnected to YouTube" message.

## [3.3.1] - 2027-01-01

### Fixed
- Double-tapping (for example switching quickly between the tabs at the bottom) could zoom the whole app in on iPhone. Double-tap zoom is now switched off on every page; pinch to zoom still works.

## [3.3.0] - 2027-01-01

### Added
- **Chapters on children's devices**: when skipping ahead is allowed (so the progress bar shows), the bar is marked where the video's creator chapters start and the current chapter's name shows above it, including while dragging. New `GET /api/kid/chapters?id=` route: it sends only the chapter times and names, never the description or its links, only for videos from the child's own channels, and only when skipping is allowed (otherwise it asks YouTube nothing). Uses the same description store as your player (1 quota unit per video a day).

### Changed
- Children's devices keep YouTube's paused title bar and "More videos" suggestions out of sight, as your player does: once a video has started, YouTube's frame is twice the box's height and centred, so the picture is the same but those fall outside it. Before it starts, the frame fits the box, so YouTube's picture of the video fits.

### Fixed
- Children's devices: after pausing, movement from just before the pause could be taken as the video still playing, flipping the button back to Pause for about 3 seconds and counting a fraction of a second too much. The position is now measured from the moment it stops.

## [3.2.5] - 2026-12-31

### Changed
- The pause and play icons now match YouTube's (measured from screenshots): pause is 27px tall with 7.3px rounded bars 6.3px apart, and play is a 21×27px triangle in the same spot, as YouTube draws it. The two no longer show as a slightly larger grey icon behind ours.

## [3.2.4] - 2026-12-31

### Fixed
- Before a video first played, YouTube's picture of it didn't fit (it was zoomed and cropped), because YouTube's frame was already twice the height of the box. The frame now only grows once the video is playing; until then it fits the box, so the picture fits, and YouTube's own red play button takes the first tap (iPhones only start a video from a tap on YouTube's player). GoodTube's controls appear once it's playing. Until then, its title link and logo are covered so they can't be tapped by accident.

## [3.2.3] - 2026-12-31

### Changed
- The play/pause button is now the same size as YouTube's own paused button underneath it (56px, with a matching triangle), so the two sit as one instead of showing as two circles. The 10-second buttons are a little smaller (48px) to match.

## [3.2.2] - 2026-12-31

### Changed
- YouTube's own title bar, "More videos" strip and logo, which it shows over a paused video whatever the settings, are kept out of sight in your player: YouTube's frame is now twice the height of the video box and centred, so the picture is exactly the same but those bars fall above and below the box. With the PiP option on (YouTube's own controls), the frame fits normally.

## [3.2.1] - 2026-12-31

### Fixed
- The second video opened in a session came up blank. Closing the player emptied the whole video box, which since 3.2.0 also held the new controls and the place the next video loads into. Closing now removes only the video.

## [3.2.0] - 2026-12-31

### Added
- **Your player has GoodTube's own controls**, replacing YouTube's, so there's one set of controls instead of two overlapping. Tap the video to show or hide them; they fade while it plays and stay while it's paused. Play/pause, back and forward 10 seconds, a progress bar you can drag (the time and chapter show as you drag, and the video jumps when you let go), the time, and a CC button for captions. Sideways, the progress bar sits just above the button bar and everything fades together. On a computer, Space plays or pauses and the arrow keys skip 10 seconds.
- **Chapters**: when a video's description has creator chapters (timestamps starting at 0:00, at least three, each 10 seconds or longer, as YouTube requires), the progress bar is split into them and the current chapter's name shows next to the time. YouTube's automatic chapters aren't available to apps, so those videos show a plain bar.

### Changed
- With the PiP option on (Safari only), videos keep YouTube's own controls, because PiP needs YouTube's full-screen button.
- The description is now fetched whenever a video opens (it was only fetched upright), so chapters work sideways too. Still 1 quota unit per video, kept for a day.

### Fixed
- Pausing could briefly flip back to "playing" for a few seconds, because movement from just before the pause was taken as the video still playing.

## [3.1.17] - 2026-12-31

### Fixed
- After the phone had been sideways (especially turned upright while locked or in the background), the player could come back squashed: the video box kept its sideways size, so the video looked about 4:3, and text, most noticeably the description, came back much larger. The video box is now sized by CSS alone, so there's no leftover sideways size, and the app re-checks its layout when it comes back on screen.
- iOS no longer enlarges long passages of text after a rotation ("text autosizing" is switched off on all pages, keeping text at the sizes set).

## [3.1.16] - 2026-12-31

### Changed
- Upright, the description now shows by itself under the player's buttons, and everything below the video (title, channel, buttons, description) scrolls together as one page, like YouTube's own app, instead of in a small box. The Description button only appears sideways, where it opens the panel as before.

## [3.1.15] - 2026-12-31

### Changed
- Player controls redesigned. The main buttons are Close, Mark watched, Speed, Description and More; **More** opens a small menu with Ad Skip, Open in Safari, Open in YouTube and PiP (whichever apply). The menu closes on a choice, a tap elsewhere or Escape, and the controls don't fade while it's open.
- Sideways, the buttons sit in one slim bar along the bottom over a soft shadow (Close and Mark watched on the left, the rest on the right), and fade together while the video plays. They fit on one line even on an iPhone SE.
- The description is now a proper sheet: upright, it takes over all the space below the video; sideways, it's a panel above the bar. Its heading stays put and only the text scrolls, so nothing slides behind the heading or the buttons.

## [3.1.14] - 2026-12-31

### Added
- **Description** button in your player: shows the video's description from YouTube, with links you can tap (they open outside GoodTube) and timestamps that jump the video to that point. Below the video when upright; a panel beside it when sideways, which stays up while the buttons fade. Descriptions come from the YouTube Data API (1 quota unit each) and are kept for a day, so reopening one is free. New `GET /api/desc?id=` route and `video_desc` table (created automatically).
- **Open in YouTube** button in your player: saves your place and opens the video at that point in the YouTube app (or youtube.com if the app isn't installed), so it can be cast to a Chromecast. Not on children's devices.

### Changed
- On phones held sideways the player's buttons sit two to a row, so all seven fit beside the video, even on an iPhone SE.

## [3.1.13] - 2026-12-28

### Fixed
- Your player on iPhone: YouTube's "playing" and "paused" reports can go missing (the same problem fixed for children's devices in 3.1.7), and when they did, the buttons in landscape never faded, captions stayed on, and your place, Ad Skip and mindful-mode time weren't kept while you watched. The player now also watches the video's position once a second: moving means playing, still for 3 seconds means paused.
- Captions are switched off more firmly when a video starts (the captions module is unloaded, as on children's devices). You can still turn them on with the player's CC button.

## [3.1.12] - 2026-12-27

### Fixed
- "Couldn't load 19 of 31 channels (error 502; YouTube replied 429)" much less often. YouTube limits how often cloud servers can read its free channel feeds, so the Worker now:
  - serves a channel read in the last 15 minutes from the database, so your devices and your children's devices share one read instead of each asking YouTube;
  - when YouTube refuses, reads the channel with the YouTube Data API instead (needs `YT_API_KEY`; 1 quota unit per channel);
  - if that fails too, sends the last saved videos rather than an error.
- Feed problems are explained in plain English, without error codes: "Couldn't check Mark Rober and Tom Scott for new videos just now, so you're seeing the last saved ones." The note is shown in a calm grey box, stays put until the next refresh (it used to vanish when video lengths arrived), and GoodTube tries again by itself after 5 minutes. With no connection at all it says "You're offline. Showing your saved videos."
- "Couldn't reach the server." now reads "Couldn't connect. Check your internet connection and try again."

## [3.1.11] - 2026-12-26

### Added
- Your feed shows only videos you haven't watched; part-watched ones stay. A note at the bottom says how many watched videos are hidden, and "You're all caught up" shows when there's nothing new. **Show watched videos** in Settings brings them back, and syncs between your devices. A channel's own page always shows everything.

### Fixed
- Signing in on a new device could leave the feed empty until you pulled to refresh: the first refresh could run before your channels arrived from sync. Channels that arrive from sync now load straight away (including ones added on another device).

## [3.1.10] - 2026-12-26

### Changed
- When a parent allows skipping ahead, a child's device shows a progress bar they can drag to any point (with the time watched and the video's length), instead of the "forward 10" button. YouTube's own progress bar can't be switched on by itself: its controls come as a set that includes links out to YouTube, so this is GoodTube's own. Skips still show in the parent's history and don't count as watching time.

## [3.1.9] - 2026-12-26

### Added
- Children's devices, sideways on a phone: the video fills the screen and the controls float over it. A tap on the video shows them (or hides them), they fade after a few seconds of playing, and they stay up while paused.
- A "forward 10" button on children's devices when a parent allows skipping ahead. Before, the setting allowed it but there was no way to do it. Skips show in the parent's history and don't count as watching time.

### Fixed
- Children's devices, sideways: the top and bottom of the video were cut off. The video is now as big as fits, by width or by height.
- A child's watching hours: the second time box ran past the edge of the form on iPhone.

## [3.1.8] - 2026-12-26

### Fixed
- A child's channel list was a small scrolling box inside the scrolling screen, which is hard to swipe on a phone. The whole list now shows and scrolls with the screen, and Save, Cancel and Delete sit in a bar across the bottom of the screen, so you can save at any point however long the list is.

## [3.1.7] - 2026-12-26

### Fixed
- Children's watching could go unrecorded: if YouTube's "playing" report went missing (it can on iPhone), the device counted no time, so the video didn't appear in the parent's history and didn't count against the daily limit. Time now counts whenever the video is actually moving, and stops (giving the seconds back) if it sits still for 3 seconds. The Pause button sets the state itself too.
- "Keep watching" (and resuming in your own feed) now starts 5 seconds into a video instead of 15, so a short look isn't lost. Real playback is often a few seconds behind the clock because of buffering.

### Changed
- Each child's watch report is noted in the Worker's logs (seconds played and position only), so a report that goes missing is easy to spot.

## [3.1.6] - 2026-12-23

Versions now have three parts (major.minor.patch) and every update raises at least the last number, so the Settings footer shows whether a push has come through. This entry covers beta builds 3.1.0 (the security fixes) to 3.1.6: 3.1.1 always-light children's devices, input labels, HTTPS and no-index; 3.1.2 tab bar pinned on iPhone; 3.1.3 skip pill tappable in landscape; 3.1.4 screens scroll inside a fixed frame; 3.1.5 children's name bar.

Security fixes from a review of the whole codebase (checked by a second, independent review).

### Security
- Changing your password now signs out every device handed to a child and clears the parent PIN, and **Sign out on every device** includes children's devices. Before, someone who had your old password could keep a way back in through a handed-over device and its PIN.
- The PIN lockout can't be beaten by sending many guesses at once: each try is counted before the PIN is checked.
- A name listed in `ADMINS` can't be used to sign up, so nobody can claim admin rights by registering it first. Create the account, then add the name.
- A wrong passcode on any route now counts against the strict 10-a-minute limit, not just on the sign-in routes.
- Video lengths are only looked up for videos GoodTube has seen in a channel feed, and a channel's feed is written to the database at most every 15 minutes, so made-up requests can't use up the YouTube quota or the free database allowance.
- Tokens for the iPhone "Open in Safari" player are signed with a random key the Worker keeps in D1, instead of a key made from the passcodes. Tokens issued before this update stop working (they last 12 hours anyway).
- API responses carry a content security policy that lets nothing run or be framed.
- Sync has a per-account ceiling far above normal use (2,000 settings, 50,000 progress entries).

### Fixed
- The "Skipped 30s · tap to go back" pill couldn't be tapped in landscape on iPhone, where it sat over the video. It's now a button inside the player, built like the player's other controls, and stays tappable when they fade (bottom right in landscape).
- Children's devices: the name and time-left bar was drawn over the "Hi …!" and "Pick a video" headings after the layout change below. The page is now a column, with the bar above the area that scrolls.
- Screens could drift on iPhone: the floating tab bar got stuck mid-screen, and after rotating, a swipe could scroll the video player off the top to show the feed underneath. The app no longer scrolls the whole page with fixed layers on top. The page is now a fixed frame: the feed, Children and Settings scroll inside it, and the player, sub-screens and help are separate full-screen layers beside it, so nothing can scroll underneath them. The same applies on children's devices. The tab bar hides while a full-screen layer covers it, and its blur sits on its own layer.

### Changed
- Children's devices always use the bright, light look, even when the device is in dark mode.
- Every text box and menu has a name screen readers can announce (most only had placeholder text).
- Search engines and AI crawlers are asked not to index the app (`robots.txt`, a `noindex` tag and header): it's a private family app.
- Browsers are told to only ever use HTTPS for the app (an HSTS header on pages and API responses).
- A child's history marks anything played that wasn't from their channels.
- An oversized request now gets "bad request" instead of a server error, and signing in tidies away that account's expired sessions.

## [3.0] - 2026-12-21

### Fixed
- Children's devices: captions no longer come on by themselves when the CC button is off. YouTube can turn them on from a remembered setting, so the CC button's state is now applied when each video loads and starts. A child's CC choice carries over to their next video.

### Changed
- Redesign. A tab bar (Feed, Children, Settings) replaces the Channels panel, which held everything. The header keeps just the logo and a link button.
- Feed: pull down or tap the logo to refresh (the ↻ button is gone). Mindful mode's time left is a bar under the header with progress, and the filter row says how many videos fit.
- Children tab: a card per child with a time-left ring, status, a big Hand over button and a ⋯ menu (+15 minutes, End now, History, Edit). Tapping a child opens their page with history. Requests for more time show as cards here, with a count on the tab.
- The tab bar floats: a frosted, rounded bar above the bottom edge with the current tab highlighted, so the page scrolls underneath it.
- Settings tab: grouped rows with switches for Mindful watching, Skip sponsor segments and Picture in Picture; Speed, Channels, Recent links, Parent PIN and (for admins) People with accounts open as their own screens.
- Removing a channel now sits in its Edit area and asks first.
- Children's devices have a bright, playful look: rounded Fredoka and Nunito type (self-hosted), a time-left ring, coloured session buttons with pie icons, sticker-style video cards with length badges, chunky player controls and a celebratory finished screen. Animation respects Reduce motion.

## [2.7] - 2026-12-21

### Added
- Mindful mode (Channels → Mindful watching, synced): when you open GoodTube after an hour away it asks how long you want to watch (15, 30, 45 or 60 minutes, or no limit). The feed then shows only videos that fit in the time left, at your playback speed and from where you left off, with each video's length on its thumbnail. A chip shows the time left; only time spent playing counts. When the time's up the video pauses and you can finish it or stop, then take 5 more minutes or start a new session.
- `GET /api/lengths`: video lengths for mindful mode, looked up once from the YouTube Data API and stored.

## [2.6] - 2026-12-21

### Added
- Watching hours per child (school days and weekends): outside them a child's device says when videos start, and a video playing at the end of them stops.
- End now: stop watching for today on every device a child has. +15 min today undoes it.
- History per child for the last 7 days: each video's length, time watched, whether it was finished, and any time skipped ahead.
- Hide a single video from a child, from their history; Show brings it back.
- Children's channels: mark a channel you follow only for your children and it stays out of your feed. A Children's filter shows those channels' videos, with a count of new ones since you last looked. The mark syncs between devices.
- Account admin: usernames in the new optional `ADMINS` setting see a People with accounts list (joined, last active, devices, children, which passcode they joined with) and can remove an account, confirmed with their own password. Hidden from everyone else.
- Ask for 15 more minutes: a child can ask when their time runs out (3 times a day). The request appears at the top of the parent's app and on the child's card, and the child's device updates with the answer.

### Changed
- Saving a child's profile gets their channels' newest videos and lengths ready straight away, so their first list isn't short.
- Before a child's first tap on Play, YouTube's title bar and logo are covered, leaving only the play button.



### Added
- Children's profiles, replacing kids mode: each child has their own channels, a daily watch time (school days and weekends), the session lengths they can choose, a longest-video limit and an optional skip-ahead allowance.
- "Hand this device to…" turns a device into a child's until a parent enters the PIN (or the account password). The Worker enforces it: a child's device can only use the child routes.
- On a child's device: pick a session length, choose from up to 12 videos that fit the time left, simple controls with no skip-ahead, a notice when a rewind means a video won't finish in time, and a "That's it" screen when time runs out. Only playing time counts.
- Parent PIN stored hashed on the server, the same on every device; 10 wrong tries lock it until the account password is used.
- "+15 min today" for a child.
- Video lengths, age restrictions and live status from the YouTube Data API (`YT_API_KEY`), stored once in D1.

### Changed
- The Safari player page only plays with a hand-off token from the app. Passcode users get tokens too (they play but don't save progress).
- The Worker is split into `worker.js` and modules under `src/`.
- Channel lookups return 502 instead of 500 when YouTube can't be reached.

### Removed
- The old device-only kids mode. A device still in it is signed out on update, keeping its data, until a parent signs in.

### Fixed
- Hidden forms (Change password) showed anyway because a style overrode the `hidden` attribute.
- Child profile form: checkboxes showed as black squares on iPhone, and colour dots, session lengths and buttons had no spacing.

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
