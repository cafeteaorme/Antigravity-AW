const CACHE = 'agy-lan-v2.16.1';
const SHELL = [
  './',
  './css/app.css',
  './css/aw-unified-shell.css',
  './css/spire-update-guard.css',
  './js/icons.js',
  './js/qr-svg.js',
  './js/sfx.js',
  './js/pokespire-ui.js',
  './js/spire-update-guard.js',
  './js/markdown.js',
  './js/local-link-runtime.js',
  './js/app.js',
  './icon.svg',
  './manifest.webmanifest',
  './fonts/inter-400.woff2',
  './fonts/inter-500.woff2',
  './fonts/inter-600.woff2',
  './fonts/inter-700.woff2',
  './fonts/jbmono-400.woff2',
  './fonts/jbmono-500.woff2',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.pathname.includes('/api/') || e.request.method !== 'GET') return;
  const hasCacheBuster = url.searchParams.has('_ugv');
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && !hasCacheBuster && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const matched = await caches.match(e.request, { ignoreSearch: e.request.mode === 'navigate' });
        if (matched) return matched;
        if (e.request.mode === 'navigate') {
          const fallback = await caches.match('./');
          if (fallback) return fallback;
        }
        return new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }),
  );
});
