self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open('handrawina-shell-v2')
      .then((cache) => cache.add('/'))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith('handrawina-shell-') && key !== 'handrawina-shell-v2')
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open('handrawina-shell-v2')
              .then((cache) => cache.put('/', copy))
              .catch(() => undefined);
          }
          return response;
        })
        .catch(async () => (await caches.match('/')) || Response.error())
    );
    return;
  }

  const isAppAsset =
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/src/assets/') ||
    url.pathname === '/manifest.webmanifest';
  if (!isAppAsset) return;

  event.respondWith(
    caches.match(request).then((cached) => {
      const update = fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open('handrawina-shell-v2')
              .then((cache) => cache.put(request, copy))
              .catch(() => undefined);
          }
          return response;
        })
        .catch(() => null);
      return cached || update.then((response) => response || Response.error());
    })
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      const payload = event.data.json();
      if (payload && typeof payload === 'object') data = payload;
    } catch {
      data = { body: event.data.text() };
    }
  }

  const title = typeof data.title === 'string' ? data.title : 'Handrawina';
  const body =
    typeof data.body === 'string' ? data.body : 'Kamu menerima pesan baru.';
  const conversationId =
    typeof data.conversationId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(data.conversationId)
      ? data.conversationId
      : null;
  const isIncomingCall = data.type === 'incoming-call';
  const callRoomCode =
    isIncomingCall && typeof data.callRoomCode === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(data.callRoomCode)
      ? data.callRoomCode
      : null;
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: isIncomingCall
        ? 'handrawina-incoming-call'
        : conversationId
          ? `handrawina-message-${conversationId}`
          : 'handrawina-message',
      data: isIncomingCall
        ? { type: 'incoming-call', ...(callRoomCode ? { callRoomCode } : {}) }
        : conversationId
          ? { conversationId }
          : {},
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const conversationId = event.notification.data?.conversationId;
  const targetUrl = new URL('/', self.location.origin);
  const callRoomCode = event.notification.data?.callRoomCode;
  if (typeof callRoomCode === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(callRoomCode)) {
    targetUrl.searchParams.set('incomingCallRoom', callRoomCode);
  }
  if (typeof conversationId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) {
    targetUrl.searchParams.set('conversationId', conversationId);
  }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          if (
            (targetUrl.searchParams.has('conversationId') || targetUrl.searchParams.has('incomingCallRoom')) &&
            'navigate' in client
          ) {
            return client.navigate(targetUrl.href).then((navigatedClient) =>
              (navigatedClient ?? client).focus()
            );
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl.href);
    })
  );
});
