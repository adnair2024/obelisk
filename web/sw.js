// Service worker: makes the shell load instantly and survive offline.
// Network-first with a short timeout for static files, cache as fallback.
// /api/* and /events are authenticated and live: never intercepted, never cached.
const VERSION = 'obelisk-shell-v18';
const SHELL = ['/', '/index.html', '/tokens.css', '/styles.css', '/dash.css', '/app.js', '/api.js', '/dash.js', '/orb.js', '/voice.js', '/ptt.js', '/live.js', '/chart.js', '/markdown.js', '/manifest.webmanifest', '/icon.svg'];
const NETWORK_TIMEOUT_MS = 2500;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function networkFirst(req) {
  return new Promise((resolve) => {
    let settled = false;
    const fromCache = async () => (await caches.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? caches.match('/index.html') : undefined);
    const timer = setTimeout(async () => {
      const hit = await fromCache();
      if (hit && !settled) { settled = true; resolve(hit); }
    }, NETWORK_TIMEOUT_MS);
    fetch(req).then(async (res) => {
      clearTimeout(timer);
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copy));
      }
      if (!settled) { settled = true; resolve(res); }
    }).catch(async () => {
      clearTimeout(timer);
      const hit = await fromCache();
      if (!settled) { settled = true; resolve(hit || Response.error()); }
    });
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/events' || url.pathname.startsWith('/api/')) return;
  e.respondWith(networkFirst(req));
});
