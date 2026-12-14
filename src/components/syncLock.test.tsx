import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAuditRecord } from '../core/audit';
import { exportBackup, importBackup } from '../core/backup';
import { getRawVaultCiphertext, loadVault, saveVault, createEmptyVault } from '../core/vault';
import { App } from './App';

const STRONG = 'correct-horse-staple-9';
const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  localStorage.clear();
});

describe('sync pull and the vault lock', () => {
  it('a pull that completes after the user locked does not import or unlock', async () => {
    localStorage.clear();
    const vault = createEmptyVault();
    const first = await appendAuditRecord('settings_updated', 'one', STRONG, null);
    vault.auditAnchor = first?.anchor ?? null;
    await saveVault(vault, STRONG);
    const local = await exportBackup();

    const loaded = (await loadVault(STRONG)) as typeof vault;
    const second = await appendAuditRecord('settings_updated', 'two', STRONG, loaded.auditAnchor);
    loaded.auditAnchor = second?.anchor ?? null;
    await saveVault(loaded, STRONG);
    const remote = await exportBackup();
    await importBackup(local);
    const before = getRawVaultCiphertext();

    let deliver: (response: Response) => void = () => undefined;
    globalThis.fetch = vi.fn(() => new Promise<Response>((resolve) => (deliver = resolve)));

    render(<App />);
    fireEvent.change(await screen.findByLabelText('Passphrase'), { target: { value: STRONG } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock Storage' }));
    expect(await screen.findByText('Persona: Default')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Backup' }));
    fireEvent.change(await screen.findByLabelText('File URL'), { target: { value: 'http://127.0.0.1:9/v.json' } });
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'u' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'p' } });
    fireEvent.click(screen.getByRole('button', { name: 'Restore from remote' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lock' }));

    deliver(new Response(JSON.stringify(remote), { status: 200, headers: { ETag: '"v1"' } }));
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(await screen.findByRole('heading', { name: 'Unlock' })).toBeInTheDocument();
    expect(screen.queryByText('Persona: Default')).toBeNull();
    await waitFor(() => expect(getRawVaultCiphertext()).toBe(before));
  });
});
