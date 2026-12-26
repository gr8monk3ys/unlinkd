import { z } from 'zod';
import { exportBackup, importBackup, type BackupFileV1 } from './backup';
import { decryptJson, encryptJson, sha256Hex } from './crypto';
import { isRecord, nowIso } from './utils';

/**
 * Device-to-device sync through one file in storage the user already has.
 *
 * The file holds a whole backup, encrypted once more as a single envelope. The
 * backup's parts are already ciphertext, but only the outer envelope ties them
 * together: without it, whoever can write the storage could pair an old vault
 * with a new audit log, or drop evidence, and every part would still decrypt.
 *
 * Nothing is merged. Each write records the revisions it descends from, so a
 * device can tell "the file moved on" from "both sides changed" and ask, rather
 * than let the last writer win unseen.
 */

/** Where the sync file lives. `read` returns null when there is no file yet. */
export interface SyncTarget {
  read: () => Promise<string | null>;
  write: (text: string) => Promise<void>;
}

/** What this device and the file agreed on when they last matched. */
export interface SyncBase {
  revision: string;
  /** Hash of this device's stored ciphertext at that moment. */
  fingerprint: string;
}

/**
 * - `file-newer`: another device synced; nothing here has changed since.
 * - `both-changed`: another device synced and this device has changes too.
 * - `not-a-successor`: the file does not descend from what this device last
 *   synced, so it is an older copy put back, or one written past this device.
 * - `first-sync`: this device never synced with this file, which has data.
 */
export type SyncChoiceReason = 'file-newer' | 'both-changed' | 'not-a-successor' | 'first-sync';

export interface SyncChoice {
  reason: SyncChoiceReason;
  fileSavedAt: string;
  fileRevision: string;
  deviceFingerprint: string;
}

export type SyncResult =
  | { kind: 'up-to-date'; base: SyncBase }
  /** The file now holds this device's data. `replaced` is what it held before, if that was not already here. */
  | { kind: 'pushed'; base: SyncBase; replaced: BackupFileV1 | null }
  /** This device now holds the file's data. `replaced` is what it held before, if that was not already in the file. */
  | { kind: 'pulled'; base: SyncBase; replaced: BackupFileV1 | null }
  /** Nothing was written: the user has to pick a side. */
  | { kind: 'choice'; choice: SyncChoice };

export interface SyncOptions {
  target: SyncTarget;
  /** Null when this device has never synced with this file. */
  base: SyncBase | null;
  passphrase: string;
  /** The user's answer to an earlier `choice`. Ignored if either side has moved since it was asked. */
  answer?: { keep: 'device' | 'file'; to: SyncChoice };
}

const SYNC_FORMAT = 'unlinkd-sync';

/** Older ancestors are forgotten; a device that far behind is asked instead of recognised. */
const MAX_HISTORY = 500;

const contentSchema = z.object({
  revision: z.string().min(1),
  history: z.array(z.string()),
  savedAt: z.string(),
  // `importBackup` validates the backup itself before it writes anything.
  backup: z.looseObject({ vaultCiphertext: z.string() })
});

interface SyncContent {
  revision: string;
  /** Every revision this one replaces, oldest first. */
  history: string[];
  savedAt: string;
  backup: BackupFileV1;
}

const notASyncFile = 'The sync file is not an unlinkd sync file. Nothing was changed on this device or in the file.';

async function readContent(raw: string, passphrase: string): Promise<SyncContent> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(notASyncFile);
  }
  if (!isRecord(parsed) || parsed.format !== SYNC_FORMAT) {
    throw new Error(notASyncFile);
  }
  if (parsed.version !== 1) {
    throw new Error('The sync file was written by a newer version of unlinkd. Update this device first.');
  }

  const content = contentSchema.safeParse(await decryptJson(parsed.payload, passphrase));
  if (!content.success) {
    // AES-GCM cannot tell these apart, so neither do we.
    throw new Error(
      'The sync file could not be opened: it was written with a different passphrase, or it was damaged or altered. Nothing was changed on this device or in the file.'
    );
  }
  return { ...content.data, backup: content.data.backup as unknown as BackupFileV1 };
}

/** Every save re-encrypts with a fresh salt, so stored ciphertext changes exactly when the data is saved. */
function fingerprintOf(backup: BackupFileV1): Promise<string> {
  return sha256Hex(JSON.stringify([backup.vaultCiphertext, backup.auditCiphertext, backup.evidence]));
}

function choiceReason(base: SyncBase | null, content: SyncContent, deviceChanged: boolean): SyncChoiceReason {
  if (!base) {
    return 'first-sync';
  }
  if (!content.history.includes(base.revision)) {
    return 'not-a-successor';
  }
  return deviceChanged ? 'both-changed' : 'file-newer';
}

function sameChoice(a: SyncChoice, b: SyncChoice): boolean {
  return a.reason === b.reason && a.fileRevision === b.fileRevision && a.deviceFingerprint === b.deviceFingerprint;
}

export async function syncWithFile({ target, base, passphrase, answer }: SyncOptions): Promise<SyncResult> {
  // An empty file is one whose first write never finished.
  const readFile = async (): Promise<string | null> => (await target.read()) || null;
  const raw = await readFile();
  const device = await exportBackup();
  if (device.vaultCiphertext === null) {
    // Another tab wiped the vault. Never let that empty the file as well.
    throw new Error('There is no vault on this device to sync.');
  }
  const fingerprint = await fingerprintOf(device);

  async function push(content: SyncContent | null): Promise<SyncBase> {
    const revision = crypto.randomUUID();
    const history = new Set([
      ...(content?.history ?? []),
      ...(base ? [base.revision] : []),
      ...(content ? [content.revision] : [])
    ]);
    const next: SyncContent = {
      revision,
      history: [...history].slice(-MAX_HISTORY),
      savedAt: nowIso(),
      backup: device
    };
    const payload = await encryptJson(next, passphrase);
    // Encryption takes a moment; do not write over a copy that arrived meanwhile.
    if ((await readFile()) !== raw) {
      throw new Error('The sync file changed while syncing. Nothing was written; sync again.');
    }
    await target.write(JSON.stringify({ format: SYNC_FORMAT, version: 1, payload }));
    return { revision, fingerprint };
  }

  if (raw === null) {
    return { kind: 'pushed', base: await push(null), replaced: null };
  }

  const content = await readContent(raw, passphrase);
  const fileFingerprint = await fingerprintOf(content.backup);
  if (fileFingerprint === fingerprint) {
    return { kind: 'up-to-date', base: { revision: content.revision, fingerprint } };
  }
  if (base && content.revision === base.revision) {
    return { kind: 'pushed', base: await push(content), replaced: null };
  }

  const choice: SyncChoice = {
    reason: choiceReason(base, content, base?.fingerprint !== fingerprint),
    fileSavedAt: content.savedAt,
    fileRevision: content.revision,
    deviceFingerprint: fingerprint
  };
  if (!answer || !sameChoice(answer.to, choice)) {
    return { kind: 'choice', choice };
  }

  if (answer.keep === 'device') {
    return { kind: 'pushed', base: await push(content), replaced: content.backup };
  }
  if ((await fingerprintOf(await exportBackup())) !== fingerprint) {
    throw new Error('This device changed while syncing. Nothing was replaced; sync again.');
  }
  await importBackup(content.backup, passphrase);
  return {
    kind: 'pulled',
    base: { revision: content.revision, fingerprint: fileFingerprint },
    replaced: choice.reason === 'file-newer' ? null : device
  };
}
