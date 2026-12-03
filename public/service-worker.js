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
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: 'handrawina-message',
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      return self.clients.openWindow('/');
    })
  );
});
