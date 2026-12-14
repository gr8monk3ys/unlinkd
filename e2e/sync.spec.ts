import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Browser, type Page } from '@playwright/test';

const PASSPHRASE = 'correct-horse-staple-9';

/** One-file WebDAV stand-in with CORS, ETag and If-Match / If-None-Match. Records every uploaded body. */
function startDav(): Promise<{ server: Server; url: string; uploads: string[] }> {
  const uploads: string[] = [];
  let body = '';
  let version = 0;
  const server = createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization, content-type, if-match, if-none-match',
      'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
      'Access-Control-Expose-Headers': 'ETag'
    };
    const etag = version === 0 ? null : `"v${String(version)}"`;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors).end();
      } else if (req.method === 'GET') {
        if (etag) {
          res.writeHead(200, { ...cors, ETag: etag }).end(body);
        } else {
          res.writeHead(404, cors).end();
        }
      } else if (req.method === 'PUT') {
        const ifMatch = req.headers['if-match'];
        if ((ifMatch !== undefined && ifMatch !== etag) || (req.headers['if-none-match'] === '*' && etag !== null)) {
          res.writeHead(412, cors).end();
          return;
        }
        body = Buffer.concat(chunks).toString('utf8');
        uploads.push(body);
        version += 1;
        res.writeHead(204, { ...cors, ETag: `"v${String(version)}"` }).end();
      } else {
        res.writeHead(405, cors).end();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/unlinkd/vault.json`, uploads });
    });
  });
}

async function newDevice(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await page.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE);
  await page.getByLabel('Confirm passphrase').fill(PASSPHRASE);
  await page.getByRole('button', { name: 'Create Vault' }).click();
  await page.getByRole('button', { name: 'Skip setup' }).click();
  return page;
}

async function fillSync(page: Page, url: string): Promise<void> {
  await page.getByRole('tab', { name: 'Backup' }).click();
  await page.getByLabel('File URL').fill(url);
  await page.getByLabel('Username').fill('me');
  await page.getByLabel('Password').fill('dav-secret-pw');
}

test('two devices sync through a WebDAV file that only ever holds ciphertext', async ({ browser }, testInfo) => {
  const dav = await startDav();
  try {
    const a = await newDevice(browser);
    await a.getByRole('tab', { name: 'Connectors' }).click();
    await a.getByRole('listitem').filter({ hasText: 'Whitepages' }).first().getByRole('button', { name: 'Add To Persona' }).click();

    await fillSync(a, dav.url);
    await a.getByRole('button', { name: 'Upload encrypted backup' }).click();
    await expect(a.getByText('Encrypted backup uploaded.')).toBeVisible();
    await a.screenshot({ path: testInfo.outputPath('device-a-uploaded.png'), fullPage: true });

    expect(dav.uploads).toHaveLength(1);
    for (const secret of ['Whitepages', PASSPHRASE, 'dav-secret-pw']) {
      expect(dav.uploads[0]).not.toContain(secret);
    }

    const b = await newDevice(browser);
    await b.getByRole('tab', { name: 'Connectors' }).click();
    await expect(b.getByRole('button', { name: /Whitepages/ })).toHaveCount(0);
    await fillSync(b, dav.url);
    await b.getByRole('button', { name: 'Restore from remote' }).click();
    await expect(b.getByText('Restored from the remote copy.')).toBeVisible();
    await b.getByRole('tab', { name: 'Connectors' }).click();
    await expect(b.getByRole('button', { name: /Whitepages/ }).first()).toBeVisible();

    // B pushes on top of what it pulled, then A (now stale) is told the remote is newer.
    await b.getByRole('tab', { name: 'Connectors' }).click();
    await b.getByRole('button', { name: /Whitepages/ }).first().click();
    await b.getByRole('button', { name: 'Move → verified' }).click();
    await fillSync(b, dav.url);
    await b.getByRole('button', { name: 'Upload encrypted backup' }).click();
    await expect(b.getByText('Encrypted backup uploaded.')).toBeVisible();

    await a.getByRole('button', { name: 'Upload encrypted backup' }).click();
    await expect(a.getByRole('alert').filter({ hasText: 'remote copy is newer' })).toBeVisible();
    await a.screenshot({ path: testInfo.outputPath('device-a-conflict.png'), fullPage: true });
    expect(dav.uploads).toHaveLength(2);

    await a.getByRole('button', { name: 'Overwrite the newer remote copy' }).click();
    await expect(a.getByText('Encrypted backup uploaded.')).toBeVisible();
    expect(dav.uploads).toHaveLength(3);

    await a.setViewportSize({ width: 390, height: 844 });
    await a.screenshot({ path: testInfo.outputPath('device-a-phone.png'), fullPage: true });
  } finally {
    dav.server.close();
  }
});
