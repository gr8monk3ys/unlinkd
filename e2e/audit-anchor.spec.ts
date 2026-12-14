import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const PASSPHRASE = 'correct-horse-staple-9';
const AUDIT_KEY = 'unlinkd.audit.v1';
const TAMPER = /audit log appears to have been truncated, reset or replaced/i;

async function createVault(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE);
  await page.getByLabel('Confirm passphrase').fill(PASSPHRASE);
  await page.getByRole('button', { name: 'Create Vault' }).click();
  await page.getByRole('button', { name: 'Skip setup' }).click();
  await expect(page.getByText('Persona: Default')).toBeVisible();
}

async function unlock(page: Page): Promise<void> {
  await page.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE);
  await page.getByRole('button', { name: 'Unlock Storage' }).click();
  await expect(page.getByText('Persona: Default')).toBeVisible();
}

async function lock(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Lock' }).click();
  await expect(page.getByRole('heading', { name: 'Unlock' })).toBeVisible();
}

async function addIdentifier(page: Page, value: string): Promise<void> {
  await page.getByRole('tab', { name: 'Identifiers' }).click();
  await page.getByLabel('Type').selectOption('email');
  await page.getByLabel('Value').fill(value);
  await page.getByRole('button', { name: 'Add Identifier' }).click();
  await expect(page.getByText(`email: ${value}`)).toBeVisible();
}

async function expectAuditEntries(page: Page, count: number): Promise<void> {
  await page.getByRole('tab', { name: 'Dashboard' }).click();
  await expect(page.getByText(`Entries: ${count}`)).toBeVisible();
}

const auditBlob = (page: Page) => page.evaluate((key) => localStorage.getItem(key), AUDIT_KEY);

const setAuditBlob = (page: Page, value: string) =>
  page.evaluate(([key, blob]) => localStorage.setItem(key!, blob!), [AUDIT_KEY, value]);

test('Verify Audit Chain keeps the warning on a truncated audit log', async ({ page }) => {
  await createVault(page);
  await addIdentifier(page, 'one@example.com');
  await addIdentifier(page, 'two@example.com');
  await expectAuditEntries(page, 2);
  const afterTwo = (await auditBlob(page))!;
  await addIdentifier(page, 'three@example.com');
  await expectAuditEntries(page, 3);

  await lock(page);
  await setAuditBlob(page, afterTwo);
  await unlock(page);
  await page.getByRole('tab', { name: 'Dashboard' }).click();
  await expect(page.getByText(TAMPER)).toBeVisible();

  await page.getByRole('button', { name: 'Verify Audit Chain' }).click();
  await expect(page.getByText('Working…')).toBeHidden();

  await expect(page.getByText(TAMPER)).toBeVisible();
});

test('a backup restored in one tab clears the warning in the other, and stays restored', async ({ page, context }) => {
  await createVault(page);
  await addIdentifier(page, 'one@example.com');
  await expectAuditEntries(page, 1);
  const afterOne = (await auditBlob(page))!;
  await addIdentifier(page, 'two@example.com');
  await expectAuditEntries(page, 2);

  await page.getByRole('tab', { name: 'Backup' }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export Backup (Encrypted)' }).click()
  ]);
  const backupPath = await download.path();
  await expectAuditEntries(page, 3);

  // The audit log is rolled back behind the vault; both tabs unlock and warn.
  await lock(page);
  await setAuditBlob(page, afterOne);
  await unlock(page);
  await page.getByRole('tab', { name: 'Dashboard' }).click();
  await expect(page.getByText(TAMPER)).toBeVisible();

  const other = await context.newPage();
  await other.goto('/');
  await unlock(other);
  await other.getByRole('tab', { name: 'Dashboard' }).click();
  await expect(other.getByText(TAMPER)).toBeVisible();

  await other.getByRole('tab', { name: 'Backup' }).click();
  await other.getByLabel('Import Backup').setInputFiles(backupPath);
  await other.getByRole('tab', { name: 'Dashboard' }).click();
  await expect(other.getByText('Entries: 3')).toBeVisible();
  await expect(other.getByText(TAMPER)).toBeHidden();

  // The first tab never locked. It picks the restored vault up and stops warning.
  await expect(page.getByText(TAMPER)).toBeHidden();
  await addIdentifier(page, 'three@example.com');
  await expectAuditEntries(page, 4);

  await lock(page);
  await unlock(page);
  await page.getByRole('tab', { name: 'Dashboard' }).click();
  await expect(page.getByText('Entries: 4')).toBeVisible();
  await expect(page.getByText(TAMPER)).toBeHidden();
});
