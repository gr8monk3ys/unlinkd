import type { AuditAction } from '../core/audit';
import type { BackupFileV1 } from '../core/backup';
import { syncWithFile, type SyncOptions, type SyncResult } from '../core/syncFile';
import { loadSyncSettings, openSyncTarget, pickSyncFolder, saveSyncSettings } from '../core/syncFolder';
import { nowIso } from '../core/utils';

/** Vault plumbing borrowed from useUnlinkdApp, as in useRemovalRequests. */
export interface SyncDeps {
  passphrase: string;
  audit: (action: AuditAction, details: string) => Promise<void>;
  withBusy: <T>(fn: () => Promise<T>) => Promise<T | null>;
  setError: (message: string | null) => void;
  /** Shows whatever vault is now in storage, after it was replaced underneath the app. */
  adoptStoredVault: () => Promise<void>;
  downloadReplaced: (backup: BackupFileV1) => void;
}

export interface SyncHandlers {
  /** Resolves false when the user closed the folder picker or it failed. */
  handleChooseSyncFolder: () => Promise<boolean>;
  /** Null when it failed; the error is then already on screen. */
  handleSync: (answer?: SyncOptions['answer']) => Promise<SyncResult | null>;
}

export function useSync(deps: SyncDeps): SyncHandlers {
  const { passphrase, audit, withBusy, setError, adoptStoredVault, downloadReplaced } = deps;

  async function guarded<T>(fn: () => Promise<T>): Promise<T | null> {
    return withBusy(async () => {
      setError(null);
      try {
        return await fn();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : 'Sync failed.');
        return null;
      }
    });
  }

  async function handleChooseSyncFolder(): Promise<boolean> {
    const chosen = await guarded(async () => {
      const folder = await pickSyncFolder();
      if (folder) {
        await saveSyncSettings({ folder, base: null, syncedAt: null });
      }
      return folder !== null;
    });
    return chosen ?? false;
  }

  async function handleSync(answer?: SyncOptions['answer']): Promise<SyncResult | null> {
    return guarded(async () => {
      const settings = await loadSyncSettings();
      if (!settings) {
        throw new Error('Choose a sync folder first.');
      }
      const { folder } = settings;
      const target = await openSyncTarget(folder);

      const result = await syncWithFile({ target, base: settings.base, passphrase, answer });
      if (result.kind === 'choice') {
        return result;
      }
      await saveSyncSettings({ folder, base: result.base, syncedAt: nowIso() });

      if (result.kind === 'pulled') {
        await adoptStoredVault();
      }
      if (result.kind !== 'up-to-date' && result.replaced) {
        // Work was set aside, so keep a copy and put it on record. Ordinary
        // syncs are not logged: each entry would be a change for the next
        // device to sync, without end.
        downloadReplaced(result.replaced);
        await audit(
          result.kind === 'pulled' ? 'vault_imported' : 'vault_exported',
          `sync:kept-${result.kind === 'pulled' ? 'file' : 'device'}`
        );
        const recorded = await syncWithFile({ target, base: result.base, passphrase });
        if (recorded.kind !== 'choice') {
          await saveSyncSettings({ folder, base: recorded.base, syncedAt: nowIso() });
        }
      }
      return result;
    });
  }

  return { handleChooseSyncFolder, handleSync };
}
