import { expect, test } from '@playwright/test';

const STRONG = 'correct-horse-staple-9';
const CACHE = 'unlinkd-reminders';
const KEY = '/reminders/due.json';

// Playwright's default headless shell reports Notification.permission as 'denied' whatever is granted.
test.use({ permissions: ['notifications'], channel: 'chromium' });

test('a scheduled recheck reaches the service worker, which notifies when it is due and no tab drives it', async ({
  page,
  context
}) => {
  await page.goto('/');
  await page.getByLabel('Passphrase', { exact: true }).fill(STRONG);
  await page.getByLabel('Confirm passphrase').fill(STRONG);
  await page.getByRole('button', { name: 'Create Vault' }).click();
  await page.getByRole('button', { name: 'Skip setup' }).click();

  await page.getByRole('tab', { name: 'Connectors' }).click();
  await page.getByRole('listitem').filter({ hasText: 'Whitepages' }).first().getByRole('button', { name: 'Add To Persona' }).click();
  await page.getByRole('tab', { name: 'Connectors' }).click();
  for (const state of ['verified', 'user_approved', 'executed', 'proof_captured', 'recheck_scheduled']) {
    // The instance panel collapses after every state change.
    await page.getByRole('button', { name: /Whitepages/ }).first().click();
    await page.getByRole('button', { name: `Move → ${state}` }).click();
  }

  // The app handed the worker the recheck date (45 days out), and nothing else.
  const readDue = () =>
    page.evaluate(
      async ([cache, key]) => (await (await caches.open(cache as string)).match(key as string))?.json() ?? null,
      [CACHE, KEY]
    );
  await expect.poll(readDue).toEqual([expect.any(Number)]);
  const [dueAt] = (await readDue()) as number[];
  expect(dueAt).toBeGreaterThan(Date.now());

  // Wake the worker the way the browser does for Periodic Background Sync.
  const cdp = await context.newCDPSession(page);
  const registrations = new Map<string, string>();
  cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations: updated }) => {
    updated.forEach((r) => registrations.set(r.registrationId, r.scopeURL));
  });
  await cdp.send('ServiceWorker.enable');
  await expect.poll(() => registrations.size).toBeGreaterThan(0);
  const [registrationId] = [...registrations.keys()];

  const dispatch = () =>
    cdp.send('ServiceWorker.dispatchPeriodicSyncEvent', {
      origin: new URL(page.url()).origin,
      registrationId: registrationId as string,
      tag: 'unlinkd-recheck'
    });
  const shown = () =>
    page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => n.body));

  // Due: the worker notifies without any page involvement.
  await page.evaluate(
    async ([cache, key]) => {
      await (await caches.open(cache as string)).put(key as string, Response.json([Date.now() - 1000]));
    },
    [CACHE, KEY]
  );
  await dispatch();
  await expect
    .poll(shown)
    .toEqual(['1 connector recheck is due. Open unlinkd to review and re-verify.']);
});
