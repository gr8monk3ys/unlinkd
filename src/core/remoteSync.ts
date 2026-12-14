/**
 * Optional sync of the ciphertext backup to a WebDAV file the user owns.
 * Only the backup envelopes (see exportBackup) are sent; the passphrase and keys
 * never leave the device. Conflicts are detected with the server's ETag: a push
 * is conditional on the version this device last saw.
 */

const SYNC_STATE_KEY = 'unlinkd.sync.v1';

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

function request(target: SyncTarget, init: RequestInit & { headers: Record<string, string> }): Promise<Response> {
  const problem = syncUrlProblem(target.url);
  if (problem) {
    throw new Error(problem);
  }
  return fetch(target.url, {
    ...init,
    headers: { ...init.headers, Authorization: `Basic ${btoa(`${target.username}:${target.password}`)}` },
    cache: 'no-store',
    credentials: 'omit',
    // Never let a redirect carry the credentials to another host.
    redirect: 'error'
  });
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
  force = false
): Promise<string> {
  const condition: Record<string, string> = force
    ? {}
    : knownEtag
      ? { 'If-Match': knownEtag }
      : { 'If-None-Match': '*' };
  const response = await request(target, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...condition },
    body: JSON.stringify(backup)
  });
  if (response.status === 412) {
    throw new RemoteConflictError();
  }
  if (!response.ok) {
    throw new Error(`The server refused the upload (${String(response.status)}).`);
  }
  return etagOf(response);
}

/** Download the remote backup (unvalidated JSON) and the ETag it came with. */
export async function pullBackup(target: SyncTarget): Promise<{ backup: unknown; etag: string }> {
  const response = await request(target, { method: 'GET', headers: {} });
  if (response.status === 404) {
    throw new Error('Nothing has been pushed to that location yet.');
  }
  if (!response.ok) {
    throw new Error(`The server refused the download (${String(response.status)}).`);
  }
  const etag = etagOf(response);
  let backup: unknown;
  try {
    backup = await response.json();
  } catch {
    throw new Error('The remote file is not a unlinkd backup (not valid JSON).');
  }
  return { backup, etag };
}

export interface SyncState {
  url: string;
  etag: string;
}

/** Last synced version for this URL. Not secret: the host and an opaque version tag. */
export function loadSyncState(): SyncState | null {
  const raw = localStorage.getItem(SYNC_STATE_KEY);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SyncState>;
    return typeof parsed.url === 'string' && typeof parsed.etag === 'string'
      ? { url: parsed.url, etag: parsed.etag }
      : null;
  } catch {
    return null;
  }
}

export function saveSyncState(state: SyncState): void {
  localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(state));
}

export function clearSyncState(): void {
  localStorage.removeItem(SYNC_STATE_KEY);
}
