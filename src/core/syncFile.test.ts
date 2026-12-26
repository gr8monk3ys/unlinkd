import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appendAuditRecord, setRawAuditCiphertext, verifyAuditChain } from './audit';
import { exportBackup, wipeAllData, type BackupFileV1 } from './backup';
import { encryptBytes } from './crypto';
import { listEvidencePayloads, putEvidencePayload } from './evidence';
import { syncWithFile, type SyncBase, type SyncResult, type SyncTarget } from './syncFile';
import { createEmptyVault, getRawVaultCiphertext, loadVault, saveVault, setRawVaultCiphertext } from './vault';

const PASS = 'correct-horse-staple-9';

function memoryFile(): SyncTarget & { text: string | null; writes: number } {
  return {
    text: null,
    writes: 0,
    read() {
      return Promise.resolve(this.text);
    },
    write(text) {
      this.text = text;
      this.writes += 1;
      return Promise.resolve();
    }
  };
}

let file: ReturnType<typeof memoryFile>;

/** One browser's storage. Only one device is loaded into the real stores at a time. */
interface Device {
  stored: BackupFileV1 | null;
  base: SyncBase | null;
}

async function on<T>(device: Device, act: () => Promise<T>): Promise<T> {
  await wipeAllData();
  if (device.stored?.vaultCiphertext) {
    setRawVaultCiphertext(device.stored.vaultCiphertext);
  }
  if (device.stored?.auditCiphertext) {
    setRawAuditCiphertext(device.stored.auditCiphertext);
  }
  for (const row of device.stored?.evidence ?? []) {
    await putEvidencePayload(row.id, row.payload as never);
  }
  try {
    return await act();
  } finally {
    device.stored = await exportBackup();
  }
}

async function setPersona(name: string): Promise<void> {
  const vault = (await loadVault(PASS)) ?? createEmptyVault();
  await saveVault({ ...vault, personas: [{ ...vault.personas[0]!, name }] }, PASS);
}

async function personaName(pass = PASS): Promise<string | undefined> {
  return (await loadVault(pass))?.personas[0]?.name;
}

async function newDevice(name: string): Promise<Device> {
  const device: Device = { stored: null, base: null };
  await on(device, () => setPersona(name));
  return device;
}

function rename(device: Device, name: string): Promise<void> {
  return on(device, () => setPersona(name));
}

function nameOn(device: Device): Promise<string | undefined> {
  return on(device, () => personaName());
}

function sync(device: Device, keep?: 'device' | 'file', passphrase = PASS): Promise<SyncResult> {
  return on(device, async () => {
    let result = await syncWithFile({ target: file, base: device.base, passphrase });
    if (keep && result.kind === 'choice') {
      result = await syncWithFile({
        target: file,
        base: device.base,
        passphrase,
        answer: { keep, to: result.choice }
      });
    }
    if (result.kind !== 'choice') {
      device.base = result.base;
    }
    return result;
  });
}

/** Two devices that hold the same synced data. */
async function pair(): Promise<[Device, Device]> {
  const a = await newDevice('Shared');
  await sync(a);
  const b = await newDevice('Fresh');
  await sync(b, 'file');
  return [a, b];
}

beforeEach(async () => {
  await wipeAllData();
  file = memoryFile();
});

describe('syncWithFile', () => {
  it('writes only ciphertext, with a fresh salt and nonce every time', async () => {
    const a = await newDevice('Very Private Name');
    expect((await sync(a)).kind).toBe('pushed');
    const first = JSON.parse(file.text!) as { payload: { salt: string; iv: string; kdf: string } };

    expect(Object.keys(first).sort()).toEqual(['format', 'payload', 'version']);
    expect(file.text).not.toContain('Very Private Name');
    expect(file.text).not.toContain('evidence');
    expect(first.payload.kdf).toBe('scrypt');

    await rename(a, 'Another');
    await sync(a);
    const second = JSON.parse(file.text!) as typeof first;
    expect(second.payload.salt).not.toBe(first.payload.salt);
    expect(second.payload.iv).not.toBe(first.payload.iv);
  });

  it('carries the vault, audit log and evidence to a second device', async () => {
    const a = await newDevice('Shared');
    await on(a, async () => {
      await appendAuditRecord('persona_created', 'x', PASS);
      await putEvidencePayload('ev-1', await encryptBytes(new Uint8Array([1, 2, 3]), PASS));
    });
    await sync(a);

    const b = await newDevice('Fresh');
    const asked = await sync(b);
    expect(asked).toMatchObject({ kind: 'choice', choice: { reason: 'first-sync' } });
    expect(await nameOn(b)).toBe('Fresh');

    const pulled = await sync(b, 'file');
    expect(pulled.kind).toBe('pulled');
    await on(b, async () => {
      expect(await personaName()).toBe('Shared');
      expect(await verifyAuditChain(PASS)).toBe(true);
      expect((await listEvidencePayloads()).map((row) => row.id)).toEqual(['ev-1']);
    });
    expect((await sync(b)).kind).toBe('up-to-date');
    expect((await sync(a)).kind).toBe('up-to-date');
  });

  it('does not write when nothing changed', async () => {
    const [a, b] = await pair();
    const { writes } = file;
    expect((await sync(a)).kind).toBe('up-to-date');
    expect((await sync(b)).kind).toBe('up-to-date');
    expect(file.writes).toBe(writes);
  });

  it('says when the file is newer and replaces nothing until told to', async () => {
    const [a, b] = await pair();
    await rename(a, 'Edited on A');
    expect((await sync(a)).kind).toBe('pushed');

    expect(await sync(b)).toMatchObject({ kind: 'choice', choice: { reason: 'file-newer' } });
    expect(await nameOn(b)).toBe('Shared');

    expect(await sync(b, 'file')).toMatchObject({ kind: 'pulled', replaced: null });
    expect(await nameOn(b)).toBe('Edited on A');
  });

  it('asks when both devices changed, and hands back the copy that lost', async () => {
    const [a, b] = await pair();
    await rename(a, 'Edited on A');
    await rename(b, 'Edited on B');
    await sync(a);

    const before = file.text;
    expect(await sync(b)).toMatchObject({ kind: 'choice', choice: { reason: 'both-changed' } });
    expect(file.text).toBe(before);
    expect(await nameOn(b)).toBe('Edited on B');

    const kept = await sync(b, 'device');
    expect(kept.kind).toBe('pushed');
    const lost: Device = { stored: (kept as { replaced: BackupFileV1 }).replaced, base: null };
    expect(await nameOn(lost)).toBe('Edited on A');

    // A sees B's version as newer than its own, not as a second conflict.
    expect(await sync(a)).toMatchObject({ kind: 'choice', choice: { reason: 'file-newer' } });
    await sync(a, 'file');
    expect(await nameOn(a)).toBe('Edited on B');
  });

  it('hands back this device’s copy when the file wins a conflict', async () => {
    const [a, b] = await pair();
    await rename(a, 'Edited on A');
    await rename(b, 'Edited on B');
    await sync(a);

    const taken = await sync(b, 'file');
    expect(await nameOn(b)).toBe('Edited on A');
    const lost: Device = { stored: (taken as { replaced: BackupFileV1 }).replaced, base: null };
    expect(await nameOn(lost)).toBe('Edited on B');
  });

  it('asks again when either side moved after the question', async () => {
    const [a, b] = await pair();
    await rename(a, 'Edited on A');
    await sync(a);
    const asked = await sync(b);
    if (asked.kind !== 'choice') {
      throw new Error('expected a choice');
    }

    await rename(b, 'Edited on B since');
    const answered = await on(b, () =>
      syncWithFile({ target: file, base: b.base, passphrase: PASS, answer: { keep: 'file', to: asked.choice } })
    );
    expect(answered).toMatchObject({ kind: 'choice', choice: { reason: 'both-changed' } });
    expect(await nameOn(b)).toBe('Edited on B since');
  });

  it('notices an older copy of the file put back in its place', async () => {
    const [a, b] = await pair();
    const old = file.text;
    await rename(a, 'Edited on A');
    await sync(a);
    file.text = old;

    expect(await sync(a)).toMatchObject({ kind: 'choice', choice: { reason: 'not-a-successor' } });
    expect(await nameOn(a)).toBe('Edited on A');
    expect((await sync(b)).kind).toBe('up-to-date');
  });

  it('changes neither side when the passphrase is wrong', async () => {
    const a = await newDevice('Shared');
    await sync(a);
    const before = file.text;

    const other: Device = { stored: null, base: null };
    const otherPass = 'another-long-secret-4';
    await on(other, () => saveVault(createEmptyVault(), otherPass));
    const vaultBefore = other.stored!.vaultCiphertext;

    await expect(sync(other, 'file', otherPass)).rejects.toThrow(/different passphrase, or it was damaged/);
    expect(file.text).toBe(before);
    expect(other.stored!.vaultCiphertext).toBe(vaultBefore);
  });

  it.each(['ciphertext', 'iv', 'salt'])('changes neither side when the %s was altered', async (field) => {
    const [a] = await pair();
    await rename(a, 'Edited on A');
    const envelope = JSON.parse(file.text!) as { payload: Record<string, string> };
    const value = envelope.payload[field]!;
    envelope.payload[field] = `${value.startsWith('A') ? 'B' : 'A'}${value.slice(1)}`;
    file.text = JSON.stringify(envelope);
    const { text, writes } = file;

    await expect(sync(a, 'file')).rejects.toThrow(/damaged or altered/);
    expect(file).toMatchObject({ text, writes });
    expect(await nameOn(a)).toBe('Edited on A');
  });

  it.each([
    ['not JSON', 'half a fi'],
    ['another JSON file', '{"hello":1}'],
    ['a plain backup', JSON.stringify({ version: 1, vaultCiphertext: null, auditCiphertext: null, evidence: [] })]
  ])('refuses %s without overwriting it', async (_label, text) => {
    const a = await newDevice('A');
    file.text = text;
    await expect(sync(a, 'device')).rejects.toThrow(/not an unlinkd sync file/);
    expect(file.text).toBe(text);
  });

  it('refuses a file from a newer format', async () => {
    const a = await newDevice('A');
    file.text = JSON.stringify({ format: 'unlinkd-sync', version: 2, payload: {} });
    await expect(sync(a, 'device')).rejects.toThrow(/newer version/);
  });

  it('does not write over a copy that arrives while it is encrypting', async () => {
    const [a] = await pair();
    await rename(a, 'Edited on A');
    const stale = file.text!;
    let reads = 0;
    const racing: SyncTarget = {
      read: () => Promise.resolve((reads += 1) === 1 ? stale : `${stale} `),
      write: file.write.bind(file)
    };
    const { writes } = file;
    await expect(
      on(a, () => syncWithFile({ target: racing, base: a.base, passphrase: PASS }))
    ).rejects.toThrow(/changed while syncing/);
    expect(file.writes).toBe(writes);
  });

  it('does not replace work another tab saves while the file is being read', async () => {
    const [a, b] = await pair();
    await rename(a, 'Edited on A');
    await sync(a);
    const other = await newDevice('Saved in another tab');
    const asked = await sync(b);
    if (asked.kind !== 'choice') {
      throw new Error('expected a choice');
    }

    await expect(
      on(b, () => {
        const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
        vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce((...args) => {
          setRawVaultCiphertext(other.stored!.vaultCiphertext!);
          return decrypt(...args);
        });
        return syncWithFile({
          target: file,
          base: b.base,
          passphrase: PASS,
          answer: { keep: 'file', to: asked.choice }
        });
      })
    ).rejects.toThrow(/This device changed while syncing/);
    vi.restoreAllMocks();
    expect(await nameOn(b)).toBe('Saved in another tab');
  });

  it('never empties the file from a device whose vault is gone', async () => {
    const [a] = await pair();
    const before = file.text;
    await wipeAllData();
    expect(getRawVaultCiphertext()).toBeNull();
    await expect(syncWithFile({ target: file, base: a.base, passphrase: PASS })).rejects.toThrow(/no vault/);
    expect(file.text).toBe(before);
  });

  it('starts the file again when it was deleted or never finished', async () => {
    const [a, b] = await pair();
    for (const gone of [null, '']) {
      file.text = gone;
      expect((await sync(a)).kind).toBe('pushed');
    }
    expect((await sync(b)).kind).toBe('up-to-date');
  });
});
