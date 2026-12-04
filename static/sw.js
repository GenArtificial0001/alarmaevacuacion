/* Service worker: funciona sin conexión y muestra notificaciones de alarma. */
const CACHE = 'evac-v2', RUNTIME = 'evac-rt-v2';
const SHELL = ['./', 'style.css', 'config.js', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== RUNTIME).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request, u = new URL(req.url);
  if (req.method !== 'GET' || u.pathname.includes('/api/')) return;
  if (u.origin === location.origin) {            // la app: red primero, caché si no hay señal
    e.respondWith(fetch(req).then(r => { const cp = r.clone(); caches.open(CACHE).then(c => c.put(req, cp)); return r; })
      .catch(() => caches.match(req).then(r => r || caches.match('./'))));
    return;
  }
  if (['unpkg.com', 'openstreetmap.org', 'jsdelivr.net'].some(h => u.hostname.endsWith(h))) {   // Leaflet, Lucide, Inter y mapa: caché + actualización
    e.respondWith(caches.open(RUNTIME).then(async c => {
      const hit = await c.match(req);
      const net = fetch(req).then(r => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }));
  }
});

self.addEventListener('push', e => {                // para notificaciones push del servidor (opcional)
  let d = {}; try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.title || 'ALARMA DE EVACUACIÓN', {
    body: d.body || 'Abrí la app', tag: 'alarm', renotify: true, requireInteraction: true,
    vibrate: [500, 200, 500, 200, 500], icon: 'icons/icon-192.png', badge: 'icons/icon-192.png',
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(cs => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return self.clients.openWindow(self.registration.scope);
  }));
});
