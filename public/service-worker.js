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
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: conversationId ? `handrawina-message-${conversationId}` : 'handrawina-message',
      data: conversationId ? { conversationId } : {},
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const conversationId = event.notification.data?.conversationId;
  const targetUrl = new URL('/', self.location.origin);
  if (typeof conversationId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) {
    targetUrl.searchParams.set('conversationId', conversationId);
  }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          if (targetUrl.searchParams.has('conversationId') && 'navigate' in client) {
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
