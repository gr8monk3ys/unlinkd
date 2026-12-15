// Fires the "rechecks due" reminder while no unlinkd tab is open, from the
// browser's periodic background sync. It reads only the due timestamps the page
// left in the cache (no connector names, no vault data) and never touches the
// encrypted vault. Keep CACHE, KEY and TAG in step with src/components/reminders.ts.
const CACHE = 'unlinkd-reminders';
const KEY = '/reminders/due.json';
const TAG = 'unlinkd-recheck';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('periodicsync', (event) => {
  if (event.tag === TAG) {
    event.waitUntil(notifyIfDue());
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openApp());
});

async function notifyIfDue() {
  const stored = await (await caches.open(CACHE)).match(KEY);
  const dueAt = stored ? await stored.json() : [];
  const count = dueAt.filter((at) => at <= Date.now()).length;
  if (count === 0) {
    return;
  }
  const noun = count === 1 ? 'recheck is' : 'rechecks are';
  await self.registration.showNotification('unlinkd — rechecks due', {
    body: `${count} connector ${noun} due. Open unlinkd to review and re-verify.`,
    tag: 'unlinkd-rechecks'
  });
}

async function openApp() {
  const windows = await self.clients.matchAll({ type: 'window' });
  if (windows[0]) {
    await windows[0].focus();
  } else {
    await self.clients.openWindow('/');
  }
}
