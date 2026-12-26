import type { SyncBase, SyncTarget } from './syncFile';

/**
 * The sync folder: one directory the user picked, usually one that iCloud
 * Drive, Dropbox, Nextcloud or Syncthing already copies between their devices.
 * unlinkd reads and writes a single file in it and never talks to the storage
 * service, so there is no account, token or network access to protect.
 *
 * What is remembered here is not encrypted: the browser's reference to the
 * folder, when it last synced, and random or hashed markers of what was synced.
 */

export const SYNC_FILE_NAME = 'unlinkd-sync.json';

const DB_NAME = 'unlinkd-sync';
const STORE = 'settings';
const KEY = 'folder';

/** The parts of the File System Access API missing from TypeScript's DOM types. */
interface PickableWindow {
  showDirectoryPicker?: (options: { id: string; mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
}
interface PermissionedHandle {
  requestPermission?: (options: { mode: 'readwrite' }) => Promise<PermissionState>;
}

export interface SyncSettings {
  folder: FileSystemDirectoryHandle;
  /** Null until the first sync with this folder. */
  base: SyncBase | null;
  syncedAt: string | null;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE);
    };
    request.onerror = () => reject(request.error ?? new Error('Unable to open IndexedDB.'));
    request.onsuccess = () => resolve(request.result);
  });
}

async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    });
  } finally {
    db.close();
  }
}

export async function loadSyncSettings(): Promise<SyncSettings | null> {
  return (await withStore<SyncSettings | undefined>('readonly', (store) => store.get(KEY))) ?? null;
}

export async function saveSyncSettings(settings: SyncSettings): Promise<void> {
  await withStore('readwrite', (store) => store.put(settings, KEY));
}

/** Turns sync off on this device. The file in the folder is left alone. */
export async function clearSyncSettings(): Promise<void> {
  await withStore('readwrite', (store) => store.delete(KEY));
}

/** Only Chromium-based browsers let a page keep access to a folder. */
export function syncFolderSupported(): boolean {
  return typeof (window as PickableWindow).showDirectoryPicker === 'function';
}

function isDomError(error: unknown, name: string): boolean {
  return error instanceof DOMException && error.name === name;
}

/** Null when the user closes the picker. Must be called from a click. */
export async function pickSyncFolder(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return (await (window as PickableWindow).showDirectoryPicker?.({ id: 'unlinkd-sync', mode: 'readwrite' })) ?? null;
  } catch (error) {
    if (isDomError(error, 'AbortError')) {
      return null;
    }
    throw error;
  }
}

/** Asks for access again where the browser requires it, so call it from a click. */
export async function openSyncTarget(folder: FileSystemDirectoryHandle): Promise<SyncTarget> {
  const permission = await (folder as PermissionedHandle).requestPermission?.({ mode: 'readwrite' });
  if (permission !== 'granted') {
    throw new Error('The browser was not given access to the sync folder. Nothing was synced.');
  }

  return {
    async read() {
      try {
        const file = await folder.getFileHandle(SYNC_FILE_NAME);
        return await (await file.getFile()).text();
      } catch (error) {
        if (isDomError(error, 'NotFoundError')) {
          return null;
        }
        throw error;
      }
    },
    async write(text) {
      try {
        const file = await folder.getFileHandle(SYNC_FILE_NAME, { create: true });
        // The browser writes to a temporary file and swaps it in on close, so a
        // failure part-way leaves the previous copy in place.
        const stream = await file.createWritable();
        await stream.write(text);
        await stream.close();
      } catch (error) {
        if (isDomError(error, 'NotFoundError')) {
          throw new Error('The sync folder is no longer there. Turn sync off, then choose the folder again.');
        }
        throw error;
      }
    }
  };
}
