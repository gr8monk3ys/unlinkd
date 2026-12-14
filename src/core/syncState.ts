const SYNC_STATE_KEY = 'unlinkd.sync.v1';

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
