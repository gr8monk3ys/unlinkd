import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearBackgroundReminders, syncBackgroundReminders } from './reminders';

function installBrowser(options: { periodicSync?: boolean; permission?: NotificationPermission }) {
  const stored = new Map<string, unknown>();
  const caches = {
    open: async () => ({ put: async (key: string, response: Response) => void stored.set(key, await response.json()) }),
    delete: vi.fn(async () => true)
  };
  const register = vi.fn(async () => undefined);
  const unregister = vi.fn(async () => true);
  const registration = options.periodicSync ? { periodicSync: { register } } : {};
  const serviceWorker = {
    register: vi.fn(async () => registration),
    ready: Promise.resolve(registration),
    getRegistration: async () => ({ unregister })
  };
  vi.stubGlobal('caches', caches);
  vi.stubGlobal('Notification', { permission: options.permission ?? 'granted' });
  Object.defineProperty(navigator, 'serviceWorker', { value: serviceWorker, configurable: true });
  return { stored, caches, register, unregister, serviceWorker };
}

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

describe('background recheck reminders', () => {
  it('hands the worker only due timestamps and asks for periodic sync', async () => {
    const { stored, register, serviceWorker } = installBrowser({ periodicSync: true });
    await syncBackgroundReminders(['2026-01-02T00:00:00.000Z', 'not a date']);
    expect(stored.get('/reminders/due.json')).toEqual([Date.parse('2026-01-02T00:00:00.000Z')]);
    expect(serviceWorker.register).toHaveBeenCalledWith('/sw.js');
    expect(register).toHaveBeenCalledWith('unlinkd-recheck', { minInterval: 12 * 60 * 60 * 1000 });
  });

  it('degrades quietly where periodic sync is missing or refused', async () => {
    installBrowser({ periodicSync: false });
    await expect(syncBackgroundReminders(['2026-01-02T00:00:00.000Z'])).resolves.toBeUndefined();

    const refused = installBrowser({ periodicSync: true });
    refused.register.mockRejectedValueOnce(new Error('NotAllowedError'));
    await expect(syncBackgroundReminders(['2026-01-02T00:00:00.000Z'])).resolves.toBeUndefined();
  });

  it('does nothing without notification permission or service worker support', async () => {
    const denied = installBrowser({ permission: 'default' });
    await syncBackgroundReminders(['2026-01-02T00:00:00.000Z']);
    expect(denied.stored.size).toBe(0);
    expect(denied.serviceWorker.register).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'serviceWorker');
    await expect(syncBackgroundReminders(['2026-01-02T00:00:00.000Z'])).resolves.toBeUndefined();
    await expect(clearBackgroundReminders()).resolves.toBeUndefined();
  });

  it('removes the worker and its timestamps on wipe', async () => {
    const { caches, unregister } = installBrowser({});
    await clearBackgroundReminders();
    expect(caches.delete).toHaveBeenCalledWith('unlinkd-reminders');
    expect(unregister).toHaveBeenCalled();
  });
});
