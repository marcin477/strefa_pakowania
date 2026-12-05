/* Strefa Pakowania: pamięć podręczna aplikacji, żeby działała bez internetu. */
const CACHE = 'sp-1.5.1';
const PLIKI = ['./', 'index.html', 'app.css', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PLIKI)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== CACHE).map(x => caches.delete(x)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // Apps Script idzie prosto do sieci
  // Najpierw sieć (żeby nowa wersja aplikacji wchodziła od razu), a bez internetu albo po 3 s kopia z pamięci.
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(hit => {
      const siec = fetch(e.request).then(r => {
        if (r.ok) { const kopia = r.clone(); caches.open(CACHE).then(c => c.put(e.request, kopia)); }
        return r;
      });
      if (!hit) return siec;
      const limit = new Promise(res => setTimeout(() => res(hit), 3000));
      return Promise.race([siec.catch(() => hit), limit]);
    })
  );
});
