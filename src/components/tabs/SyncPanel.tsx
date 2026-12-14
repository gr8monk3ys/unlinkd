import { useState } from 'react';
import { syncUrlProblem, type SyncTarget } from '../../core/remoteSync';
import { loadSyncState } from '../../core/syncState';

interface SyncPanelProps {
  onPush: (target: SyncTarget, overwrite: boolean) => void;
  onPull: (target: SyncTarget, confirmed: boolean) => void;
  status: { conflict: boolean; confirmRestore: boolean; message: string } | null;
}

export function SyncPanel({ onPush, onPull, status }: SyncPanelProps): React.JSX.Element {
  const [syncUrl, setSyncUrl] = useState(() => loadSyncState()?.url ?? '');
  const [syncUser, setSyncUser] = useState('');
  const [syncPassword, setSyncPassword] = useState('');
  const urlProblem = syncUrl === '' ? null : syncUrlProblem(syncUrl);
  const syncReady = syncUrl !== '' && urlProblem === null && syncUser !== '' && syncPassword !== '';
  const syncTarget: SyncTarget = { url: syncUrl, username: syncUser, password: syncPassword };

  return (
    <>
      <h3>Sync to your own storage</h3>
      <p>
        Optional. Uploads the same encrypted backup to a WebDAV file you control (for example
        Nextcloud). The server sees only ciphertext, plus when and how often you sync. Your
        passphrase never leaves this device, and the other device needs the same passphrase.
        Credentials are kept in memory only: you enter them again after a reload.
      </p>
      <label>
        File URL
        <input
          type="url"
          value={syncUrl}
          placeholder="https://dav.example.com/unlinkd/vault.json"
          onChange={(event) => setSyncUrl(event.target.value)}
        />
      </label>
      {urlProblem ? <p role="alert">{urlProblem}</p> : null}
      <label>
        Username
        <input type="text" autoComplete="off" value={syncUser} onChange={(event) => setSyncUser(event.target.value)} />
      </label>
      <label>
        Password
        <input
          type="password"
          autoComplete="off"
          value={syncPassword}
          onChange={(event) => setSyncPassword(event.target.value)}
        />
      </label>
      <button type="button" disabled={!syncReady} onClick={() => onPush(syncTarget, false)}>
        Upload encrypted backup
      </button>
      <button type="button" disabled={!syncReady} onClick={() => onPull(syncTarget, false)}>
        Restore from remote
      </button>
      {status ? <p role={status.conflict || status.confirmRestore ? 'alert' : 'status'}>{status.message}</p> : null}
      {status?.confirmRestore ? (
        <button type="button" className="btn-danger" disabled={!syncReady} onClick={() => onPull(syncTarget, true)}>
          Restore anyway and replace this device's data
        </button>
      ) : null}
      {status?.conflict ? (
        <button type="button" className="btn-danger" disabled={!syncReady} onClick={() => onPush(syncTarget, true)}>
          Overwrite the newer remote copy
        </button>
      ) : null}
    </>
  );
}
