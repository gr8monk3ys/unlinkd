import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

const PASSPHRASE = 'correct-horse-staple-9';
const FILE = 'unlinkd-sync.json';

/**
 * A browser with its own storage, i.e. another device. The native folder picker
 * cannot be driven from a test, so it hands back the origin's private folder: a
 * real FileSystemDirectoryHandle, stored and written the same way.
 */
async function openDevice(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.addInitScript(() => {
    Object.assign(window, { showDirectoryPicker: () => navigator.storage.getDirectory() });
  });
  await page.goto('/');
  await page.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE);
  await page.getByLabel('Confirm passphrase').fill(PASSPHRASE);
  await page.getByRole('button', { name: 'Create Vault' }).click();
  await page.getByRole('button', { name: 'Skip setup' }).click();
  await expect(page.getByText('Persona: Default')).toBeVisible();
  return page;
}

const readFile = (page: Page) =>
  page.evaluate(async (name) => {
    const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
    return (await handle.getFile()).text();
  }, FILE);

const putFile = (page: Page, text: string) =>
  page.evaluate(
    async ([name, content]) => {
      const root = await navigator.storage.getDirectory();
      const stream = await (await root.getFileHandle(name!, { create: true })).createWritable();
      await stream.write(content!);
      await stream.close();
    },
    [FILE, text]
  );

test('syncs a vault to a second device through a folder', async ({ browser }) => {
  const first = await openDevice(browser);
  await first.getByRole('tab', { name: 'Identifiers' }).click();
  await first.getByLabel('Type').selectOption('email');
  await first.getByLabel('Value').fill('one@example.com');
  await first.getByRole('button', { name: 'Add Identifier' }).click();
  await expect(first.getByText('email: one@example.com')).toBeVisible();

  await first.getByRole('tab', { name: 'Backup' }).click();
  await first.getByRole('button', { name: 'Choose Sync Folder' }).click();
  await first.getByRole('button', { name: 'Sync Now' }).click();
  await expect(first.getByText(/the file now holds this device/)).toBeVisible();

  const second = await openDevice(browser);
  // Stands in for the storage app copying the file across.
  await putFile(second, await readFile(first));
  await second.getByRole('tab', { name: 'Backup' }).click();
  await second.getByRole('button', { name: 'Choose Sync Folder' }).click();
  await second.getByRole('button', { name: 'Sync Now' }).click();
  await expect(second.getByText(/already holds a synced vault/)).toBeVisible();
  await second.getByRole('button', { name: 'Use the File’s Version' }).click();
  await expect(second.getByText(/this device now holds the file/)).toBeVisible();

  await second.getByRole('tab', { name: 'Identifiers' }).click();
  await expect(second.getByText('email: one@example.com')).toBeVisible();
});
