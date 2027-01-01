// WearWise service worker — keeps the app working offline.
const VERSION = '4.8.0';
const SHELL = `wearwise-shell-${VERSION}`;
const RUNTIME = 'wearwise-runtime-v1'; // libraries (versioned URLs, kept across updates). The background tool has its own store: see background.js

const SHELL_FILES = [
  './', './index.html', './styles.css', './app.js', './db.js', './image.js', './suggest.js', './buy.js', './plan.js', './clothes.js', './region.js', './backup.js', './background.js', './bg/worker.js', './bg/ort.js', './bg/ort-loader.js', './cloud.js', './firebase-config.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png', './icons/apple-touch-icon.png'
];
const CDN_HOSTS = ['www.gstatic.com'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('wearwise-shell-') && k !== SHELL).map(k => caches.delete(k)));
    // Clear out the background tool used up to 4.5.0, which could take 40 MB.
    const old = await caches.open(RUNTIME);
    for (const r of await old.keys()) if (/staticimgly|jsdelivr/.test(r.url)) await old.delete(r);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (req.mode === 'navigate') {
      // Information pages (get.html, privacy.html, delete-account.html) are normal web pages, not the app.
      if (/\/(?!index\.html$)[^/]+\.html$/.test(url.pathname)) {
        event.respondWith(fetch(req).catch(() => caches.match('./index.html', { ignoreSearch: true })));
        return;
      }
      event.respondWith(caches.match('./index.html', { ignoreSearch: true }).then(r => r || fetch(req)));
      return;
    }
    if (url.pathname.endsWith('/firebase-config.js')) {
      // Start with the saved settings so opening never waits for the network. New settings are fetched for the next start.
      const latest = fetch(req, { cache: 'no-store' }).then(async res => {
        if (res.ok) await (await caches.open(SHELL)).put('./firebase-config.js', res.clone());
        return res;
      });
      event.waitUntil(latest.catch(() => {}));
      event.respondWith(caches.match('./firebase-config.js').then(r => r || latest));
      return;
    }
    event.respondWith(caches.match(req, { ignoreSearch: true }).then(r => r || fetch(req)));
    return;
  }

  if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith((async () => {
      const cache = await caches.open(RUNTIME);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') cache.put(req, res.clone()).catch(() => {});
      return res;
    })());
  }
});
