import { notificationPermission } from './notifications';

/** Shared with public/sw.js, which reads the same cache entry. */
const REMINDER_CACHE = 'unlinkd-reminders';
const REMINDER_KEY = '/reminders/due.json';
const REMINDER_TAG = 'unlinkd-recheck';
const MIN_INTERVAL_MS = 12 * 60 * 60 * 1000;

interface PeriodicSyncManager {
  register(tag: string, options: { minInterval: number }): Promise<void>;
}

/** True when the browser can run a service worker and keep a cache for it. */
export function backgroundRemindersSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof caches !== 'undefined';
}

/**
 * Hand the service worker the due timestamps of the scheduled rechecks so it
 * can fire a reminder while no tab is open. Only the timestamps leave the
 * encrypted vault, not which connector they belong to. No-op without
 * notification permission or service worker support; where the browser has no
 * Periodic Background Sync (Firefox, Safari) the worker is registered but never
 * woken, and the on-unlock reminder remains the only one.
 */
export async function syncBackgroundReminders(dueAtIso: string[]): Promise<void> {
  if (!backgroundRemindersSupported() || notificationPermission() !== 'granted') {
    return;
  }

  const dueAt = dueAtIso.map((iso) => Date.parse(iso)).filter(Number.isFinite);
  await (await caches.open(REMINDER_CACHE)).put(REMINDER_KEY, Response.json(dueAt));

  await navigator.serviceWorker.register('/sw.js');
  const registration = await navigator.serviceWorker.ready;
  if ('periodicSync' in registration) {
    // Chromium refuses this unless the site is installed and has engagement;
    // that refusal is the expected "not available here" answer.
    await (registration.periodicSync as PeriodicSyncManager)
      .register(REMINDER_TAG, { minInterval: MIN_INTERVAL_MS })
      .catch(() => undefined);
  }
}

/** Remove the worker and the timestamps it holds (used when all local data is wiped). */
export async function clearBackgroundReminders(): Promise<void> {
  if (!backgroundRemindersSupported()) {
    return;
  }
  await caches.delete(REMINDER_CACHE);
  await (await navigator.serviceWorker.getRegistration('/sw.js'))?.unregister();
}
