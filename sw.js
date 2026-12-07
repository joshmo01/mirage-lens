/* App-shell cache so Mirage Lens opens offline. The model itself is cached by worker.js. */
const SHELL = 'mirage-shell-v1';
const FILES = ['./', 'index.html', 'styles.css', 'app.js', 'docparse.js', 'worker.js', 'manifest.webmanifest', 'engine/cactus.js', 'engine/cactus.wasm', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('mirage-shell') && k !== SHELL).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // model download goes straight to Hugging Face
  // network-first for freshness, fall back to cache when offline
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(SHELL).then(c => c.put(e.request, copy)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
});
