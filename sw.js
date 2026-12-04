// Montse's Flow · funciona sin internet y se actualiza sola.
// 1) Al instalarse guarda una copia de la app (si algún archivo falla, guarda los demás).
// 2) Al abrir: intenta la versión nueva, pero si la red no responde en 3 s usa la copia guardada.
const CACHE = 'mf-v16';
const SHELL = ['./', './index.html', './manifest.json', './icons/icon-192-v3.png', './icons/icon-512-v3.png', './icons/apple-touch-icon-v3.png', './icons/star.svg'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(new Request(u, {cache: 'reload'})).catch(() => null)))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
function savedPage() {
  return caches.open(CACHE).then(c => c.match('./index.html').then(r => r || c.match('./', {ignoreSearch: true})));
}
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return; // nube, IA, etc. van directo
  const isPage = req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('.html');
  if (isPage) {
    const fresh = fetch(req, {cache: 'no-store'}).then(r => {
      if (r && r.ok) { const cp = r.clone(); caches.open(CACHE).then(c => c.put('./index.html', cp)); }
      return r;
    });
    e.waitUntil(fresh.catch(() => null));
    const timeout = new Promise(res => setTimeout(res, 3000)).then(savedPage);
    e.respondWith(Promise.race([fresh.catch(() => savedPage()), timeout]).then(r => r || fresh));
    return;
  }
  e.respondWith(caches.match(req, {ignoreSearch: true}).then(r => r || fetch(req).then(res => {
    if (res && res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); }
    return res;
  })));
});

// Avisos (Web Push): cada push muestra una notificación; al tocarla se abre la app.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Montse\u2019s Flow', {
    body: d.body || '', tag: d.tag || undefined, icon: 'icons/icon-192-v3.png', badge: 'icons/icon-192-v3.png', data: { url: d.url || './' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return self.clients.openWindow((e.notification.data && e.notification.data.url) || './');
  }));
});
