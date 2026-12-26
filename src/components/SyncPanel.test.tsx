import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wipeAllData } from '../core/backup';
import * as syncFolder from '../core/syncFolder';
import { loadSyncSettings, SYNC_FILE_NAME } from '../core/syncFolder';
import { getVaultStorageKey, resetVaultSyncState } from '../core/vault';
import { App } from './App';

const PASS = 'correct-horse-staple-9';

/** Behaves like a Chromium directory handle: a write only lands on close. */
class FakeFolder {
  readonly name = 'Dropbox';
  files = new Map<string, string>();
  permission: PermissionState = 'granted';
  gone = false;
  failWrites = false;

  requestPermission(): Promise<PermissionState> {
    return Promise.resolve(this.permission);
  }

  getFileHandle(name: string, options?: { create?: boolean }): Promise<unknown> {
    if (this.gone || (!this.files.has(name) && !options?.create)) {
      return Promise.reject(new DOMException('missing', 'NotFoundError'));
    }
    if (!this.files.has(name)) {
      this.files.set(name, '');
    }
    return Promise.resolve({
      getFile: () => Promise.resolve({ text: () => Promise.resolve(this.files.get(name)!) }),
      createWritable: () => {
        let pending = '';
        return Promise.resolve({
          write: (text: string) => {
            pending += text;
            return this.failWrites ? Promise.reject(new Error('Disk full.')) : Promise.resolve();
          },
          close: () => {
            this.files.set(name, pending);
            return Promise.resolve();
          }
        });
      }
    });
  }
}

let folder: FakeFolder;
const picker = vi.fn();
const downloads: Blob[] = [];

beforeEach(async () => {
  await wipeAllData();
  folder = new FakeFolder();
  picker.mockReset().mockImplementation(() => Promise.resolve(folder));
  downloads.length = 0;
  vi.stubGlobal('showDirectoryPicker', picker);
  // Browsers can store a real folder handle in IndexedDB; the test's copy step cannot copy a fake one.
  const clone = globalThis.structuredClone;
  vi.stubGlobal('structuredClone', (value: unknown) =>
    (value as { folder?: unknown } | undefined)?.folder instanceof FakeFolder ? { ...(value as object) } : clone(value)
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  URL.createObjectURL = (blob) => {
    downloads.push(blob as Blob);
    return 'blob:test';
  };
  URL.revokeObjectURL = () => undefined;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function createVault(): Promise<void> {
  render(<App />);
  fireEvent.change(await screen.findByLabelText('Passphrase'), { target: { value: PASS } });
  fireEvent.change(screen.getByLabelText('Confirm passphrase'), { target: { value: PASS } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Vault' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Skip setup' }));
  await screen.findByText('Persona: Default');
}

/** Closes the app and starts on a browser that has never seen it. */
async function moveToNewDevice(): Promise<void> {
  cleanup();
  await wipeAllData();
  await createVault();
}

async function openTab(name: string): Promise<void> {
  fireEvent.click(screen.getByRole('tab', { name }));
  await screen.findByRole('heading', { name, exact: true, level: 2 });
}

async function addEmail(value: string): Promise<void> {
  await openTab('Identifiers');
  fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'email' } });
  fireEvent.change(screen.getByLabelText('Value'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Add Identifier' }));
  await screen.findByText(`email: ${value}`);
}

/** A click while an earlier action is still saving is refused, so let it finish. */
async function idle(): Promise<void> {
  await waitFor(() => expect(screen.queryByText('Working…')).toBeNull());
}

async function press(name: string): Promise<void> {
  await idle();
  fireEvent.click(await screen.findByRole('button', { name }));
}

async function chooseFolder(): Promise<void> {
  await openTab('Backup');
  await press('Choose Sync Folder');
  await screen.findByText(/Folder: Dropbox\. Not synced yet\./);
}

describe('sync between devices', () => {
  it('is off until a folder is chosen', async () => {
    await createVault();
    await addEmail('one@example.com');
    await openTab('Backup');

    expect(await screen.findByRole('button', { name: 'Choose Sync Folder' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync Now' })).toBeNull();
    expect(picker).not.toHaveBeenCalled();
    expect(await loadSyncSettings()).toBeNull();
  });

  it('brings a vault to a second device and logs the replaced one', async () => {
    await createVault();
    await addEmail('one@example.com');
    await chooseFolder();
    await press('Sync Now');
    expect(await screen.findByText(/the file now holds this device’s version/)).toBeInTheDocument();
    expect(folder.files.get(SYNC_FILE_NAME)).not.toContain('one@example.com');

    await moveToNewDevice();
    await chooseFolder();
    await press('Sync Now');
    expect(await screen.findByText(/already holds a synced vault/)).toBeInTheDocument();
    await press('Use the File’s Version');
    expect(await screen.findByText(/was downloaded as an encrypted backup/)).toBeInTheDocument();
    expect(downloads).toHaveLength(1);

    await openTab('Identifiers');
    expect(screen.getByText('email: one@example.com')).toBeInTheDocument();
    await openTab('Dashboard');
    expect(screen.getByText('Entries: 2')).toBeInTheDocument();
    expect(screen.queryByText(/truncated, reset or replaced/)).toBeNull();

    // The log entry is in the file too, so nothing is left to sync.
    await openTab('Backup');
    await press('Sync Now');
    expect(await screen.findByText('Already up to date.')).toBeInTheDocument();
  });

  it('leaves both sides alone when the file cannot be opened', async () => {
    await createVault();
    await chooseFolder();
    folder.files.set(SYNC_FILE_NAME, JSON.stringify({ format: 'unlinkd-sync', version: 1, payload: { salt: 'AAAA', iv: 'AAAA', ciphertext: 'AAAA' } }));
    const before = [folder.files.get(SYNC_FILE_NAME), localStorage.getItem(getVaultStorageKey())];
    await press('Sync Now');
    expect(await screen.findByText(/different passphrase, or it was damaged or altered/)).toBeInTheDocument();
    expect([folder.files.get(SYNC_FILE_NAME), localStorage.getItem(getVaultStorageKey())]).toEqual(before);
  });

  it('reports a refused permission, a missing folder and a failed write', async () => {
    await createVault();
    await chooseFolder();

    folder.permission = 'denied';
    await press('Sync Now');
    expect(await screen.findByText(/not given access to the sync folder/)).toBeInTheDocument();

    folder.permission = 'granted';
    folder.gone = true;
    await press('Sync Now');
    expect(await screen.findByText(/sync folder is no longer there/)).toBeInTheDocument();

    folder.gone = false;
    folder.failWrites = true;
    await press('Sync Now');
    expect(await screen.findByText('Disk full.')).toBeInTheDocument();

    // The failed write left an empty file behind; the next sync still works.
    folder.failWrites = false;
    await press('Sync Now');
    expect(await screen.findByText(/the file now holds this device’s version/)).toBeInTheDocument();
  });

  it('asks before syncing a new vault over the file after the browser lost the old one', async () => {
    await createVault();
    await addEmail('one@example.com');
    await chooseFolder();
    await press('Sync Now');
    await screen.findByText(/the file now holds this device’s version/);
    const before = folder.files.get(SYNC_FILE_NAME);

    // Only the vault's storage is cleared: the remembered folder survives it.
    cleanup();
    localStorage.clear();
    resetVaultSyncState();
    await createVault();
    await chooseFolder();
    await press('Sync Now');
    expect(await screen.findByText(/already holds a synced vault/)).toBeInTheDocument();
    expect(folder.files.get(SYNC_FILE_NAME)).toBe(before);
  });

  it('hands over the replaced version even when remembering the sync fails', async () => {
    await createVault();
    await addEmail('one@example.com');
    await chooseFolder();
    await press('Sync Now');
    await screen.findByText(/the file now holds this device’s version/);

    await moveToNewDevice();
    await addEmail('only-here@example.com');
    await chooseFolder();
    await press('Sync Now');
    await screen.findByText(/already holds a synced vault/);
    // The pulled evidence can use up the room that was left.
    const save = vi.spyOn(syncFolder, 'saveSyncSettings').mockRejectedValue(new Error('Storage is full.'));
    await press('Use the File’s Version');
    expect(await screen.findByText('Storage is full.')).toBeInTheDocument();
    expect(downloads).toHaveLength(1);
    save.mockRestore();

    await openTab('Identifiers');
    expect(screen.getByText('email: one@example.com')).toBeInTheDocument();
  });

  it('turns off without touching the file, and wiping forgets the folder', async () => {
    await createVault();
    await chooseFolder();
    await press('Sync Now');
    await screen.findByText(/the file now holds this device’s version/);
    const before = folder.files.get(SYNC_FILE_NAME);

    await press('Turn Sync Off');
    expect(await screen.findByText(/Sync is off on this device/)).toBeInTheDocument();
    expect(folder.files.get(SYNC_FILE_NAME)).toBe(before);
    expect(await loadSyncSettings()).toBeNull();

    await chooseFolder();
    await press('Wipe All Local Data');
    await press('Yes, permanently wipe everything');
    await screen.findByRole('heading', { name: 'Create Vault' });
    expect(await loadSyncSettings()).toBeNull();
  });

  it('stays off when the picker is closed', async () => {
    picker.mockRejectedValue(new DOMException('closed', 'AbortError'));
    await createVault();
    await openTab('Backup');
    await press('Choose Sync Folder');
    await idle();
    expect(picker).toHaveBeenCalled();
    expect(screen.queryByText('closed')).toBeNull();
    expect(await loadSyncSettings()).toBeNull();
  });

  it('explains itself in a browser without folder access', async () => {
    vi.stubGlobal('showDirectoryPicker', undefined);
    await createVault();
    await openTab('Backup');
    expect(screen.getByText(/cannot keep access to a folder/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose Sync Folder' })).toBeNull();
  });
});
