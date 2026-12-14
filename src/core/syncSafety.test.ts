import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, type AuditAnchor } from './audit';
import { exportBackup, importBackup, wipeAllData, type BackupFileV1 } from './backup';
import { encryptBytes, sha256HexBytes } from './crypto';
import { listEvidencePayloads, putEvidencePayload } from './evidence';
import { pushBackup, verifyPulledBackup, type SyncTarget } from './remoteSync';
import { createEmptyVault, saveVault } from './vault';

const PASSPHRASE = 'correct-horse-staple-9';
const EVIDENCE_BYTES = new TextEncoder().encode('screenshot bytes');

/** Rebuilds this device: a vault with one evidence item and `records` audit entries tagged `tag`. */
async function buildDevice(records: number, tag = 'a'): Promise<void> {
  await wipeAllData();
  const vault = createEmptyVault();
  await putEvidencePayload('ev-1', await encryptBytes(EVIDENCE_BYTES, PASSPHRASE));
  vault.connectorInstances = [
    {
      id: 'ci-1',
      connectorId: 'whitepages',
      personaId: vault.activePersonaId,
      state: 'discovered',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      evidence: [
        {
          id: 'ev-1',
          connectorInstanceId: 'ci-1',
          kind: 'screenshot',
          filename: 'a.png',
          mimeType: 'image/png',
          size: EVIDENCE_BYTES.length,
          sha256: await sha256HexBytes(EVIDENCE_BYTES),
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    }
  ];
  await extendAudit(vault, records, tag, null);
}

async function extendAudit(vault: ReturnType<typeof createEmptyVault>, count: number, tag: string, from: AuditAnchor | null): Promise<void> {
  let anchor = from;
  for (let i = 0; i < count; i += 1) {
    const result = await appendAuditRecord('settings_updated', `${tag}${String(i)}`, PASSPHRASE, anchor);
    anchor = result?.anchor ?? anchor;
  }
  vault.auditAnchor = anchor;
  await saveVault(vault, PASSPHRASE);
}

/** Two states of one device: `earlier` (2 audit entries) and `later` (3, extending it). */
async function earlierAndLater(): Promise<{ earlier: BackupFileV1; later: BackupFileV1 }> {
  await buildDevice(2);
  const earlier = await exportBackup();
  const { loadVault } = await import('./vault');
  const vault = (await loadVault(PASSPHRASE)) as ReturnType<typeof createEmptyVault>;
  await extendAudit(vault, 1, 'more', vault.auditAnchor);
  return { earlier, later: await exportBackup() };
}

describe('verifyPulledBackup', () => {
  it('accepts a backup that extends the local audit chain', async () => {
    const { earlier, later } = await earlierAndLater();
    await importBackup(earlier);
    expect((await verifyPulledBackup(later, PASSPHRASE)).status).toBe('ok');
  });

  it('asks for confirmation before importing an older backup', async () => {
    const { earlier } = await earlierAndLater();
    const verdict = await verifyPulledBackup(earlier, PASSPHRASE);
    expect(verdict.status).toBe('confirm');
    expect(verdict.status === 'confirm' && verdict.message).toMatch(/1 audit entr/u);
  });

  it('asks for confirmation before importing a divergent backup', async () => {
    await buildDevice(2, 'x');
    const theirs = await exportBackup();
    await buildDevice(2, 'y');
    expect((await verifyPulledBackup(theirs, PASSPHRASE)).status).toBe('confirm');
  });

  it('refuses a backup with an evidence item missing, before anything is cleared', async () => {
    await buildDevice(2);
    const backup = await exportBackup();
    const verdict = await verifyPulledBackup({ ...backup, evidence: [] }, PASSPHRASE);
    expect(verdict.status).toBe('refuse');
    expect(await listEvidencePayloads()).toHaveLength(1);
  });

  it('refuses a backup whose evidence no longer matches its recorded hash', async () => {
    await buildDevice(2);
    const backup = await exportBackup();
    const forged = await encryptBytes(new TextEncoder().encode('something else'), PASSPHRASE);
    const verdict = await verifyPulledBackup({ ...backup, evidence: [{ id: 'ev-1', payload: forged }] }, PASSPHRASE);
    expect(verdict.status).toBe('refuse');
  });

  it('refuses a backup whose audit log does not match its vault anchor', async () => {
    await buildDevice(2);
    const backup = await exportBackup();
    await buildDevice(1, 'z');
    const other = await exportBackup();
    const verdict = await verifyPulledBackup({ ...backup, auditCiphertext: other.auditCiphertext }, PASSPHRASE);
    expect(verdict.status).toBe('refuse');
  });
});

describe('push refuses weak-KDF ciphertext', () => {
  let server: Server;
  let received = 0;
  let target: SyncTarget;
  beforeEach(async () => {
    received = 0;
    server = createServer((req, res) => {
      received += 1;
      req.resume();
      res.writeHead(204, { ETag: '"v1"' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    target = { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v.json`, username: 'u', password: 'p' };
  });
  afterEach(() => {
    server.close();
  });

  it('refuses when an evidence payload is still PBKDF2 and sends nothing', async () => {
    await buildDevice(1);
    const backup = await exportBackup();
    const legacy = { version: 1, kdf: 'pbkdf2-sha256', iterations: 1000, salt: 'c2FsdA==', iv: 'aXY=', ciphertext: 'Y3Q=' };
    await expect(
      pushBackup(target, { ...backup, evidence: [...backup.evidence, { id: 'ev-old', payload: legacy }] }, null)
    ).rejects.toThrow(/older.*key derivation/u);
    expect(received).toBe(0);
  });
});
