import { useEffect, useState } from 'react';
import type { SyncChoice, SyncChoiceReason } from '../core/syncFile';
import { clearSyncSettings, loadSyncSettings, SYNC_FILE_NAME, syncFolderSupported } from '../core/syncFolder';
import type { SyncHandlers } from './useSync';

type SyncPanelProps = SyncHandlers;

interface SyncStatus {
  folderName: string;
  syncedAt: string | null;
}

const reasonText: Record<SyncChoiceReason, string> = {
  'file-newer':
    'The sync file is newer: another device has synced, and nothing has changed here since this device last did.',
  'both-changed':
    'Both sides changed: another device has synced, and this device has changes of its own. They cannot be merged.',
  'not-a-successor':
    'The sync file does not follow on from what this device last synced. It may be an older copy that was put back, or one saved by a device that missed your last sync.',
  'first-sync': 'This folder already holds a synced vault that this device has not seen before.'
};

const resultText = {
  'up-to-date': 'Already up to date.',
  pushed: 'Synced: the file now holds this device’s version.',
  pulled: 'Synced: this device now holds the file’s version.'
} as const;

async function readStatus(): Promise<SyncStatus | null> {
  const settings = await loadSyncSettings().catch(() => null);
  return settings ? { folderName: settings.folder.name, syncedAt: settings.syncedAt } : null;
}

export function SyncPanel({ handleChooseSyncFolder, handleSync }: SyncPanelProps): React.JSX.Element {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [choice, setChoice] = useState<SyncChoice | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void readStatus().then((next) => {
      if (!cancelled) {
        setStatus(next);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function sync(keep?: 'device' | 'file'): Promise<void> {
    setMessage(null);
    const result = await handleSync(keep && choice ? { keep, to: choice } : undefined);
    if (!result) {
      return;
    }
    setChoice(result.kind === 'choice' ? result.choice : null);
    if (result.kind !== 'choice') {
      const copy =
        result.kind !== 'up-to-date' && result.replaced
          ? ' The version you did not keep was downloaded as an encrypted backup.'
          : '';
      setMessage(`${resultText[result.kind]}${copy}`);
      setStatus(await readStatus());
    }
  }

  async function choose(): Promise<void> {
    setMessage(null);
    if (await handleChooseSyncFolder()) {
      setStatus(await readStatus());
    }
  }

  async function stop(): Promise<void> {
    await clearSyncSettings();
    setStatus(null);
    setChoice(null);
    setMessage(`Sync is off on this device. ${SYNC_FILE_NAME} was left in the folder.`);
  }

  return (
    <>
      <h3>Sync between devices</h3>
      <p>
        {`Optional, and off until you choose a folder. unlinkd keeps one file, ${SYNC_FILE_NAME}, in a folder that your own storage app (iCloud Drive, Dropbox, Nextcloud, Syncthing) already copies between your devices. The file is encrypted with your passphrase before it is written. Whoever runs that storage can still see that the file exists, its size and when it changes.`}
      </p>

      {!syncFolderSupported() ? (
        <p>
          This browser cannot keep access to a folder. Use Chrome, Edge or another Chromium browser on a
          computer to sync, or move an encrypted backup between devices by hand.
        </p>
      ) : status === null ? (
        <>
          <p>Create the vault on your other device with the same passphrase, then choose the same folder there.</p>
          <button type="button" onClick={() => void choose()}>
            Choose Sync Folder
          </button>
        </>
      ) : (
        <>
          <p>
            {`Folder: ${status.folderName}. ${
              status.syncedAt ? `Last synced ${new Date(status.syncedAt).toLocaleString()}.` : 'Not synced yet.'
            } Sync before you start on one device and again when you finish.`}
          </p>
          {choice ? (
            <div role="region" aria-label="Choose which version to keep">
              <p role="alert">
                {`${reasonText[choice.reason]} The file was saved ${new Date(choice.fileSavedAt).toLocaleString()}. Nothing has been replaced yet. A version you give up is downloaded as an encrypted backup.`}
              </p>
              <button type="button" className="btn-primary" onClick={() => void sync('file')}>
                Use the File’s Version
              </button>
              <button type="button" onClick={() => void sync('device')}>
                Keep This Device’s Version
              </button>
              <button type="button" onClick={() => setChoice(null)}>
                Decide Later
              </button>
            </div>
          ) : (
            <>
              <button type="button" className="btn-primary" onClick={() => void sync()}>
                Sync Now
              </button>
              <button type="button" onClick={() => void stop()}>
                Turn Sync Off
              </button>
            </>
          )}
        </>
      )}
      {message ? <p role="status">{message}</p> : null}
    </>
  );
}
