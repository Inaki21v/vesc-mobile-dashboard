// Service worker: precache the app shell, cache-first with network fallback (offline use).
// Bump CACHE when any asset changes so installed copies refresh.
const CACHE = 'vesc-pwa-v2';
const ASSETS = [
  './', './index.html', './styles.css', './app.js', './vesc_protocol.js',
  './vesc_transport.js', './profiles.js', './manifest.json',
  './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
});
