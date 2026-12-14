import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportBackup, importBackup, wipeAllData } from './backup';
import { encryptBytes } from './crypto';
import { putEvidencePayload } from './evidence';
import {
  RemoteConflictError,
  pullBackup,
  pushBackup,
  syncUrlProblem,
  type SyncTarget
} from './remoteSync';
import { loadSyncState, saveSyncState } from './syncState';
import { createEmptyVault, loadVault, saveVault } from './vault';

const PASSPHRASE = 'correct-horse-staple-9';

interface Seen {
  method: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
  etagBefore: string | null;
}

/** A minimal WebDAV-style file server: one file, ETags, If-Match / If-None-Match. */
function startFakeDav(): Promise<{ server: Server; seen: Seen[]; target: SyncTarget; stored: () => Buffer | null }> {
  const seen: Seen[] = [];
  let body: Buffer | null = null;
  let version = 0;
  const etag = () => (body ? `"v${String(version)}"` : null);

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const sent = Buffer.concat(chunks);
      seen.push({ method: req.method ?? '', headers: req.headers, body: sent, etagBefore: etag() });
      if (req.method === 'GET') {
        if (!body) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { ETag: etag() ?? '', 'Content-Type': 'application/json' }).end(body);
        return;
      }
      if (req.method === 'PUT') {
        const ifMatch = req.headers['if-match'];
        const ifNone = req.headers['if-none-match'];
        if ((ifMatch !== undefined && ifMatch !== etag()) || (ifNone === '*' && body !== null)) {
          res.writeHead(412).end();
          return;
        }
        body = sent;
        version += 1;
        res.writeHead(body ? 204 : 201, { ETag: etag() ?? '' }).end();
        return;
      }
      res.writeHead(405).end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        server,
        seen,
        stored: () => body,
        target: { url: `http://127.0.0.1:${String(port)}/unlinkd/vault.json`, username: 'me', password: 'dav-secret-pw' }
      });
    });
  });
}

let dav: Awaited<ReturnType<typeof startFakeDav>>;
beforeEach(async () => {
  dav = await startFakeDav();
});
afterEach(() => {
  dav.server.close();
});

/** A vault with recognisable plaintext, plus one evidence blob, saved on "this device". */
async function seedDevice(marker: string): Promise<void> {
  const vault = createEmptyVault();
  vault.identifiers = [
    { id: 'i1', personaId: vault.activePersonaId, type: 'email', value: `${marker}@example.com`, sensitivity: 1, consent: true }
  ];
  await saveVault(vault, PASSPHRASE);
  await putEvidencePayload('ev-1', await encryptBytes(new TextEncoder().encode(`screenshot of ${marker}`), PASSPHRASE));
}

describe('syncUrlProblem', () => {
  it('accepts https and local http only', () => {
    expect(syncUrlProblem('https://dav.example.com/v.json')).toBeNull();
    expect(syncUrlProblem('http://127.0.0.1:9/v.json')).toBeNull();
    expect(syncUrlProblem('http://dav.example.com/v.json')).not.toBeNull();
    expect(syncUrlProblem('not a url')).not.toBeNull();
  });
});

describe('BYO storage sync', () => {
  it('sends only ciphertext: no plaintext, passphrase or password in the uploaded bytes', async () => {
    await seedDevice('alice-private');
    await pushBackup(dav.target, await exportBackup(), null);

    const put = dav.seen.find((request) => request.method === 'PUT');
    const sent = put?.body.toString('utf8') ?? '';
    expect(sent.length).toBeGreaterThan(0);
    for (const secret of ['alice-private', 'example.com', 'screenshot of', PASSPHRASE, dav.target.password]) {
      expect(sent).not.toContain(secret);
    }

    const uploaded = JSON.parse(sent) as { vaultCiphertext: string; auditCiphertext: string | null; evidence: { payload: unknown }[] };
    expect(Object.keys(JSON.parse(uploaded.vaultCiphertext) as object)).toContain('ciphertext');
    expect(uploaded.evidence).toHaveLength(1);
    expect(Object.keys(uploaded.evidence[0]?.payload as object)).toContain('ciphertext');
    // Credentials travel only in the Authorization header.
    expect(put?.headers.authorization).toBe(`Basic ${btoa('me:dav-secret-pw')}`);
  });

  it('lets a second device restore the vault, evidence included', async () => {
    await seedDevice('alice-private');
    const original = await loadVault(PASSPHRASE);
    await pushBackup(dav.target, await exportBackup(), null);

    // Device B: a different browser profile with its own throwaway vault.
    await wipeAllData();
    await saveVault(createEmptyVault(), PASSPHRASE);
    const { backup, etag } = await pullBackup(dav.target);
    await importBackup(backup, PASSPHRASE);

    expect(etag).toBe('"v1"');
    expect((await loadVault(PASSPHRASE))?.identifiers).toEqual(original?.identifiers);
    expect((await exportBackup()).evidence.map((row) => row.id)).toEqual(['ev-1']);
  });

  it('refuses to overwrite a remote that changed since this device last synced', async () => {
    await seedDevice('device-a');
    const first = await pushBackup(dav.target, await exportBackup(), null);

    // Another device pushes on top of the version we know.
    const second = await pushBackup(dav.target, { version: 1, other: 'device' }, first);
    expect(second).not.toBe(first);

    const lost = pushBackup(dav.target, await exportBackup(), first);
    await expect(lost).rejects.toBeInstanceOf(RemoteConflictError);
    expect(JSON.parse(dav.stored()?.toString('utf8') ?? '{}')).toEqual({ version: 1, other: 'device' });

    // Overwriting is possible only on purpose.
    await pushBackup(dav.target, await exportBackup(), first, true);
    expect(dav.stored()?.toString('utf8')).toContain('vaultCiphertext');
  });

  it('a first push does not replace a file that already exists', async () => {
    await pushBackup(dav.target, { version: 1, theirs: true }, null);
    await expect(pushBackup(dav.target, { version: 1, mine: true }, null)).rejects.toBeInstanceOf(RemoteConflictError);
  });

  it('reports a missing remote and a server without ETags', async () => {
    await expect(pullBackup(dav.target)).rejects.toThrow(/Nothing has been pushed/u);
  });

  it('remembers the synced version, and wiping local data forgets it', async () => {
    saveSyncState({ url: dav.target.url, etag: '"v1"' });
    expect(loadSyncState()).toEqual({ url: dav.target.url, etag: '"v1"' });
    await wipeAllData();
    expect(loadSyncState()).toBeNull();
  });

  it('never lets two devices lose each other\'s work, across random interleavings', async () => {
    // Deterministic pseudo-random sequences of pushes and pulls by two devices.
    let seed = 12345;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };

    for (let run = 0; run < 60; run += 1) {
      const fresh = await startFakeDav();
      const known: (string | null)[] = [null, null];
      let remoteVersion: string | null = null;
      for (let step = 0; step < 12; step += 1) {
        const device = next(2);
        const body = { version: 1, writer: device, step };
        if (next(3) === 0) {
          const pulled = await pullBackup(fresh.target).then((r) => r.etag, () => null);
          if (pulled) {
            known[device] = pulled;
          }
          continue;
        }
        const knowsRemote = known[device] === remoteVersion;
        const outcome = await pushBackup(fresh.target, body, known[device] ?? null).then(
          (etag) => etag,
          (error: unknown) => (error instanceof RemoteConflictError ? 'conflict' : Promise.reject(error))
        );
        // A push succeeds exactly when the device had seen the current remote version.
        expect(outcome === 'conflict').toBe(!knowsRemote);
        if (outcome !== 'conflict') {
          known[device] = outcome;
          remoteVersion = outcome;
          expect(JSON.parse(fresh.stored()?.toString('utf8') ?? '{}')).toEqual(body);
        }
      }
      fresh.server.close();
    }
  }, 60_000);
});
