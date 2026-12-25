/* Opsvorn service worker (on-call): shows Web Push pages with Acknowledge / Open actions and keeps the
 * app shell available offline for the installed app. API requests are never cached. */
const SHELL_CACHE = 'opsvorn-shell-v1';
const ASSET_CACHE = 'opsvorn-assets-v1';
const MAX_ASSETS = 150;
const BRAND = ['/opsvorn-mark.svg', '/opsvorn-light.svg', '/opsvorn-dark.svg', '/icons/icon-192.png', '/icons/badge-96.png'];

// Only the single-page app shell is kept for offline use; other server-rendered pages are not.
const isShell = (html) => html.includes('<div id="root"></div>');

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    (async () => {
      const res = await fetch('/', { cache: 'no-store' });
      const html = res.ok ? await res.clone().text() : '';
      if (isShell(html)) {
        const shell = await caches.open(SHELL_CACHE);
        await shell.put('/', res);
        await shell.addAll(BRAND);
      }
    })().catch(() => undefined),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
      for (const key of await caches.keys()) if (/^opsvorn-(shell|assets)-v\d+$/.test(key) && !keep.has(key)) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

async function trim(cache) {
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(key);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/v2/')) return;

  if (BRAND.includes(url.pathname)) {
    event.respondWith(fetch(req).catch(async (error) => {
      const cached = await caches.match(req, { cacheName: SHELL_CACHE });
      if (cached) return cached;
      throw error;
    }));
    return;
  }

  // Pages: network first, falling back to the last app shell seen when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
            const copy = res.clone();
            event.waitUntil(
              copy.text().then(async (html) => {
                if (!isShell(html)) return;
                const cache = await caches.open(SHELL_CACHE);
                await cache.put('/', new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
              }),
            );
          }
          return res;
        } catch (err) {
          const cached = await caches.match('/', { cacheName: SHELL_CACHE });
          if (cached) return cached;
          throw err;
        }
      })(),
    );
    return;
  }

  // Built assets have content hashes in their names, so a cached copy is always right.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSET_CACHE);
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) event.waitUntil(cache.put(req, res.clone()).then(() => trim(cache)));
        return res;
      })(),
    );
  }
});

// ------------------------------------------------------------------ push

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Opsvorn', body: event.data ? event.data.text() : '' };
  }
  const urgent = data.state === 'triggered' || data.state === 'reminder';
  const actions = [];
  if (data.ackUrl) actions.push({ action: 'ack', title: 'Acknowledge' });
  actions.push({ action: 'open', title: 'Open' });
  event.waitUntil(
    self.registration.showNotification(data.title || 'Opsvorn', {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: Boolean(data.tag && urgent),
      requireInteraction: urgent,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      timestamp: data.ts || Date.now(),
      data: { url: data.url || '/on-call', ackUrl: data.ackUrl || null },
      actions,
    }),
  );
});

async function openUrl(url) {
  const target = new URL(url || '/on-call', self.location.origin);
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    if (new URL(client.url).origin !== target.origin) continue;
    await client.focus();
    if ('navigate' in client) await client.navigate(target.href).catch(() => undefined);
    return;
  }
  await self.clients.openWindow(target.href);
}

async function acknowledge(notification) {
  const { url, ackUrl } = notification.data || {};
  try {
    const sameOrigin = new URL(ackUrl, self.location.origin).origin === self.location.origin;
    // The ack link is signed for the paged person, so no session is needed.
    const res = await fetch(ackUrl, { method: 'POST', credentials: 'omit', mode: sameOrigin ? 'same-origin' : 'no-cors' });
    const ok = res.type === 'opaque' || res.ok;
    await self.registration.showNotification(ok ? 'Acknowledged' : 'Could not acknowledge', {
      body: ok ? notification.title : `${notification.title}\nOpen Opsvorn to acknowledge it.`,
      tag: notification.tag ? `${notification.tag}-ack` : undefined,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      data: { url, ackUrl: null },
    });
  } catch {
    await openUrl(url);
  }
}

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification;
  notification.close();
  if (event.action === 'ack' && notification.data && notification.data.ackUrl) {
    event.waitUntil(acknowledge(notification));
    return;
  }
  event.waitUntil(openUrl(notification.data && notification.data.url));
});

// The browser rotated the subscription: subscribe again with the same key and tell the server.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      const key = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey;
      if (!key) return;
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const json = sub.toJSON();
      await fetch('/api/v1/oncall/push/subscriptions', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint, keys: json.keys }),
      });
    })().catch(() => undefined),
  );
});
