/**
 * Optional sync of the ciphertext backup to a WebDAV file the user owns.
 * Only the backup envelopes (see exportBackup) are sent; the passphrase and keys
 * never leave the device. Conflicts are detected with the server's ETag: a push
 * is conditional on the version this device last saw.
 */

import { auditAnchorMatches, decodeAuditRecords, loadAuditRecords } from './audit';
import { validateBackupStructure } from './backup';
import { decryptBytes, decryptJson, needsKdfUpgrade, sha256HexBytes } from './crypto';
import { isVaultPlaintext, type VaultStateV1 } from './vault';

const REQUEST_TIMEOUT_MS = 30_000;

export interface SyncTarget {
  /** Full URL of the file to keep the backup in, e.g. https://dav.example.com/unlinkd/vault.json */
  url: string;
  username: string;
  password: string;
}

export class RemoteConflictError extends Error {
  constructor() {
    super('The remote copy is newer than the last one this device synced. Pull it, or overwrite it on purpose.');
    this.name = 'RemoteConflictError';
  }
}

/** Why the URL cannot be used, or null. Plain http is only allowed to this machine. */
export function syncUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'Enter the full URL of the file to sync to.';
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    return 'Use an https:// URL. Credentials are sent to this server.';
  }
  return null;
}

/** Runs one request with a deadline; aborting `outer` (for example when the vault locks) cancels it. */
async function withRequest<T>(
  target: SyncTarget,
  init: RequestInit & { headers: Record<string, string> },
  outer: AbortSignal | undefined,
  read: (response: Response) => Promise<T>
): Promise<T> {
  const problem = syncUrlProblem(target.url);
  if (problem) {
    throw new Error(problem);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  outer?.addEventListener('abort', () => controller.abort(), { once: true });
  if (outer?.aborted) {
    controller.abort();
  }
  try {
    const response = await fetch(target.url, {
      ...init,
      headers: { ...init.headers, Authorization: `Basic ${btoa(`${target.username}:${target.password}`)}` },
      cache: 'no-store',
      credentials: 'omit',
      // Never let a redirect carry the credentials to another host.
      redirect: 'error',
      signal: controller.signal
    });
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

function etagOf(response: Response): string {
  const etag = response.headers.get('ETag');
  if (!etag) {
    throw new Error(
      'The server did not return an ETag (for WebDAV from a browser it must also be exposed via Access-Control-Expose-Headers), so conflicts cannot be detected.'
    );
  }
  return etag;
}

/**
 * Upload the backup. `knownEtag` is the version this device last synced, or null
 * for a first push, which refuses to replace a file that already exists.
 * `force` skips the check and replaces whatever is there. Returns the new ETag.
 */
export async function pushBackup(
  target: SyncTarget,
  backup: unknown,
  knownEtag: string | null,
  force = false,
  signal?: AbortSignal
): Promise<string> {
  const problem = legacyKdfProblem(backup);
  if (problem) {
    throw new Error(problem);
  }
  const condition: Record<string, string> = force
    ? {}
    : knownEtag
      ? { 'If-Match': knownEtag }
      : { 'If-None-Match': '*' };
  return withRequest(
    target,
    { method: 'PUT', headers: { 'Content-Type': 'application/json', ...condition }, body: JSON.stringify(backup) },
    signal,
    async (response) => {
      if (response.status === 412) {
        throw new RemoteConflictError();
      }
      if (!response.ok) {
        throw new Error(`The server refused the upload (${String(response.status)}).`);
      }
      return etagOf(response);
    }
  );
}

/** Message when any envelope in the backup still uses a pre-scrypt key derivation, else null. */
export function legacyKdfProblem(backup: unknown): string | null {
  const file = backup as { vaultCiphertext?: string | null; auditCiphertext?: string | null; evidence?: { payload: unknown }[] };
  const envelopes: unknown[] = [];
  for (const raw of [file.vaultCiphertext, file.auditCiphertext]) {
    if (raw) {
      envelopes.push(JSON.parse(raw) as unknown);
    }
  }
  envelopes.push(...(file.evidence ?? []).map((row) => row.payload));
  const weak = envelopes.filter((envelope) => needsKdfUpgrade(envelope)).length;
  return weak === 0
    ? null
    : `${String(weak)} item(s) are still encrypted with an older, weaker key derivation and would leave this device. Use "Re-encrypt Legacy Evidence" on this tab (or lock and unlock to upgrade the vault), then upload again.`;
}

/** Download the remote backup (unvalidated JSON) and the ETag it came with. */
export async function pullBackup(target: SyncTarget, signal?: AbortSignal): Promise<{ backup: unknown; etag: string }> {
  return withRequest(target, { method: 'GET', headers: {} }, signal, async (response) => {
    if (response.status === 404) {
      throw new Error('Nothing has been pushed to that location yet.');
    }
    if (!response.ok) {
      throw new Error(`The server refused the download (${String(response.status)}).`);
    }
    const etag = etagOf(response);
    try {
      return { backup: (await response.json()) as unknown, etag };
    } catch {
      throw new Error('The remote file is not a unlinkd backup (not valid JSON).');
    }
  });
}

export type PullVerdict =
  | { status: 'ok' }
  | { status: 'confirm'; message: string }
  | { status: 'refuse'; message: string };

const refuse = (message: string): PullVerdict => ({ status: 'refuse', message });

async function findEvidenceProblem(
  vault: VaultStateV1,
  evidence: { id: string; payload: unknown }[],
  passphrase: string
): Promise<string | null> {
  const files = new Map(evidence.map((row) => [row.id, row.payload]));
  for (const meta of vault.connectorInstances.flatMap((instance) => instance.evidence)) {
    const payload = files.get(meta.id);
    const bytes = payload === undefined ? null : await decryptBytes(payload, passphrase);
    if (bytes === null || (await sha256HexBytes(bytes)) !== meta.sha256) {
      return `The remote backup is missing or has altered the evidence file "${meta.filename}". Nothing was changed.`;
    }
  }
  return null;
}

/**
 * Checks a pulled backup before anything on this device is replaced. It must decrypt with this
 * passphrase, its audit log must match the anchor inside its own vault, and every evidence file
 * its vault references must be present and match the recorded hash. Whether it extends this
 * device's audit chain decides between importing and asking the user first.
 */
export async function verifyPulledBackup(backup: unknown, passphrase: string): Promise<PullVerdict> {
  try {
    validateBackupStructure(backup);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : 'The remote file is not a unlinkd backup.');
  }
  if (!backup.vaultCiphertext) {
    return refuse('The remote backup contains no vault.');
  }
  const vault = await decryptJson(JSON.parse(backup.vaultCiphertext) as unknown, passphrase);
  if (vault === null || !isVaultPlaintext(vault)) {
    return refuse('The remote backup cannot be unlocked with this passphrase. Nothing was changed.');
  }
  const remoteVault = vault as VaultStateV1;

  const remoteRecords = await decodeAuditRecords(backup.auditCiphertext, passphrase);
  if (remoteRecords === null) {
    return refuse('The remote backup\'s audit log could not be read. Nothing was changed.');
  }
  if (remoteVault.auditAnchor && !auditAnchorMatches(remoteVault.auditAnchor, remoteRecords)) {
    return refuse('The remote backup\'s audit log does not match its vault, so it was altered or truncated. Nothing was changed.');
  }

  const evidenceProblem = await findEvidenceProblem(remoteVault, backup.evidence, passphrase);
  if (evidenceProblem) {
    return refuse(evidenceProblem);
  }

  const local = (await loadAuditRecords(passphrase)) ?? [];
  let shared = 0;
  while (shared < local.length && shared < remoteRecords.length && local[shared]?.hash === remoteRecords[shared]?.hash) {
    shared += 1;
  }
  if (shared === local.length) {
    return { status: 'ok' };
  }
  const lost = local.length - shared;
  return {
    status: 'confirm',
    message: `The remote copy is older than, or has diverged from, this device: ${String(lost)} audit entr${lost === 1 ? 'y' : 'ies'} here ${lost === 1 ? 'is' : 'are'} not in it. Restoring replaces this device's vault, audit log and evidence with the remote copy, and anything added here since is lost.`
  };
}
