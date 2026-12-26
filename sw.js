// Network-first service worker: always tries the network, falls back to the cached app shell offline.
// Only the app's own files are cached, keyed by path with the query string removed, so share links
// like /?v=... and /watch.html?v=...&n=<title> don't pile up in the cache (or record what you watched).
const C = "goodtube-3.1.11";   // the app version (app.js VERSION): a new name makes phones fetch the new files
const FILES = ["/", "/index.html", "/app.js", "/shared.js", "/watch.html", "/watch.js", "/kid.html", "/kid.js", "/manifest.webmanifest", "/icon.png", "/icon-192.png", "/404.html"];

self.addEventListener("install", e => { e.waitUntil(caches.open(C).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener("activate", e => e.waitUntil(
  caches.keys().then(k => Promise.all(k.filter(x => x !== C).map(x => caches.delete(x)))).then(() => self.clients.claim()),
));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  // Never touch the API (feeds, passcode checks, sync) or other sites
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return;
  if (!FILES.includes(u.pathname)) return;
  const key = u.origin + u.pathname;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(C).then(c => c.put(key, copy)); }
    return r;
  }).catch(async () => (await caches.match(key)) || (await caches.match("/")) || Response.error()));
});
