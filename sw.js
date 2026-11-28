const CACHE = 'zyrra-ashram-shell-v3';
const SHELL = [
  './',
  './index.html',
  './styles/ashram.css',
  './src/main.js',
  './src/ai/openrouter.js',
  './src/audio/soundscape.js',
  './src/desk/thoughts.js',
  './src/reader/docReader.js',
  './src/scene/forest3d.js',
  './src/storage/opfs.js',
  './library/demo_manifest.json',
  './assets/icon.svg',
  './assets/ashram-forest.jpg',
  './manifest.webmanifest',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network-first for local app shell so updates apply immediately, with offline cache fallback
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
