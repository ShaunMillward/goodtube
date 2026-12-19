// GoodTube: one Cloudflare Worker that serves the static site AND the API.
//
// Settings > Variables and Secrets (in the Cloudflare dashboard):
//   PASSCODES   (Secret)  comma-separated passcodes, e.g.  alice-long-phrase,bob-long-phrase
//   LIVE_HOST   (optional) hostname of your real site, e.g.  goodtube.example.com
//               Any other address (previews, workers.dev) shows a BETA tag.
//   WATCH_URL   (optional) full address of watch.html on a DIFFERENT address from the app, e.g.
//               https://goodtube.your-subdomain.workers.dev/watch.html
//               Powers the iPhone "Open in Safari" button. Leave unset to hide the button.
//
// Routes (all under /api, all need the X-Passcode header except /api/config):
//   /api/config            -> {"liveHost","watchUrl"}   (public, not sensitive)
//   /api/check             -> "ok" if the passcode is valid
//   /api/feed?id=UC...     -> channel's long-form videos feed (XML), falling back to the normal feed
//   /api/resolve?handle=@n -> {"id","name","avatar"}
//   /api/channel?id=UC...  -> {"id","name","avatar"}
//   /api/video?id=VIDEOID  -> {"id","title","author"}
// Everything else is served from the static files (wrangler.jsonc: assets).

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);   // safety net

    if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });

    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    const route = url.pathname.slice(4);   // "/api/feed" -> "/feed"

    if (route === "/config") return json({ liveHost: env.LIVE_HOST || "", watchUrl: env.WATCH_URL || "" });

    // Fail closed: no passcodes configured means nobody gets in.
    const allowed = (env.PASSCODES || "").split(",").map(s => s.trim()).filter(Boolean);
    const given = request.headers.get("X-Passcode") || "";
    if (!allowed.length || !allowed.includes(given)) {
      return new Response("unauthorised", { status: 401, headers: { "Cache-Control": "no-store" } });
    }

    const pick = (html, re) => (html.match(re) || [])[1];
    const decode = s => (s || "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
    async function scrape(path) {
      const res = await fetch(`https://www.youtube.com/${path}`, {
        headers: { "Accept-Language": "en", "User-Agent": "Mozilla/5.0" },
      });
      const html = await res.text();
      return {
        id: pick(html, /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/) ||
          pick(html, /"channelId":"(UC[\w-]{22})"/),
        name: decode(pick(html, /<meta property="og:title" content="([^"]*)"/)),
        avatar: (pick(html, /<meta property="og:image" content="([^"]*)"/) || "")
          .replace(/=s\d+.*$/, "=s96-c-k-c0x00ffffff-no-rj"),
      };
    }

    if (route === "/check") return new Response("ok", { headers: { "Cache-Control": "no-store" } });

    if (route === "/feed") {
      const id = url.searchParams.get("id") || "";
      if (!/^UC[\w-]{22}$/.test(id)) return new Response("bad id", { status: 400 });
      const sources = [
        `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${id.slice(2)}`,
        `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`,
      ];
      const headers = {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        "Accept": "application/atom+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-GB,en;q=0.9",
      };
      const codes = [];
      for (const src of sources) {
        try {
          const res = await fetch(src, {
            headers,
            // cache successful feeds for 15 minutes at Cloudflare's edge; never cache errors
            cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 900, "300-599": 0 } },
          });
          if (res.ok) {
            return new Response(res.body, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" } });
          }
          codes.push(res.status);
          if (res.status === 429 || res.status >= 500) break; // YouTube is struggling: don't ask again
        } catch { codes.push("net"); }
      }
      return new Response(`upstream failed: ${[...new Set(codes)].join(",")}`, { status: 502 });
    }

    if (route === "/resolve") {
      let handle = (url.searchParams.get("handle") || "").trim();
      if (!/^@?[\w.-]{3,40}$/.test(handle)) return json({ error: "bad handle" }, 400);
      if (!handle.startsWith("@")) handle = "@" + handle;
      const d = await scrape(handle);
      if (!d.id) return json({ error: "not found" }, 404);
      return json({ id: d.id, name: d.name || handle, avatar: d.avatar });
    }

    if (route === "/channel") {
      const id = url.searchParams.get("id") || "";
      if (!/^UC[\w-]{22}$/.test(id)) return json({ error: "bad id" }, 400);
      const d = await scrape(`channel/${id}`);
      return json({ id, name: d.name, avatar: d.avatar });
    }

    if (route === "/video") {
      const id = url.searchParams.get("id") || "";
      if (!/^[\w-]{11}$/.test(id)) return json({ error: "bad id" }, 400);
      const target = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
      const r = await fetch(`https://www.youtube.com/oembed?url=${target}&format=json`, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!r.ok) return json({ error: "not playable" }, 404);
      const d = await r.json();
      return json({ id, title: d.title, author: d.author_name });
    }

    return json({ error: "not found" }, 404);
  },
};
