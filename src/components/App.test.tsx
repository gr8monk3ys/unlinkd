import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendAuditRecord, clearAuditCiphertext, getAuditStorageKey } from '../core/audit';
import { createEmptyVault, getVaultStorageKey, saveVault } from '../core/vault';
import { App } from './App';

const STRONG = 'correct-horse-staple-9';
const originalFetch = globalThis.fetch;

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
});

async function createVault(passphrase = STRONG): Promise<void> {
  fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: passphrase } });
  fireEvent.change(screen.getByLabelText('Confirm passphrase'), { target: { value: passphrase } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Vault' }));
  // A fresh vault opens the onboarding wizard; skip it to reach the app.
  fireEvent.click(await screen.findByRole('button', { name: 'Skip setup' }));
  expect(await screen.findByText('Persona: Default')).toBeInTheDocument();
}

async function unlock(passphrase = STRONG): Promise<void> {
  fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: passphrase } });
  fireEvent.click(screen.getByRole('button', { name: 'Unlock Storage' }));
  expect(await screen.findByText('Persona: Default')).toBeInTheDocument();
}

async function switchToTab(name: string): Promise<void> {
  fireEvent.click(screen.getByRole('tab', { name }));
  // Wait for lazy-loaded tab content to render
  await screen.findByRole('tabpanel');
}

async function addIdentifier(type: string, value: string): Promise<void> {
  await switchToTab('Identifiers');
  fireEvent.change(screen.getByLabelText('Type'), { target: { value: type } });
  fireEvent.change(screen.getByLabelText('Value'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Add Identifier' }));
  expect(await screen.findByText(`${type}: ${value}`)).toBeInTheDocument();
}

describe('App unlock + create', () => {
  it('shows the create-vault screen when no vault exists', async () => {
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Create Vault' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Unlock Storage' })).toBeNull();
  });

  it('disables vault creation until the passphrase is strong and confirmed', async () => {
    render(<App />);
    const create = await screen.findByRole('button', { name: 'Create Vault' });
    expect(create).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'weak' } });
    expect(create).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: STRONG } });
    fireEvent.change(screen.getByLabelText('Confirm passphrase'), { target: { value: 'different' } });
    expect(create).toBeDisabled();
    expect(screen.getByText('Passphrases do not match.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Confirm passphrase'), { target: { value: STRONG } });
    expect(create).toBeEnabled();
  });

  it('shows the unlock screen and rejects an incorrect passphrase', async () => {
    await saveVault(createEmptyVault(), STRONG);

    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Unlock' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'wrong-passphrase' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock Storage' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Incorrect passphrase/);
    expect(screen.queryByText('Persona: Default')).toBeNull();
  });

  it('unlocks an existing vault with the correct passphrase', async () => {
    const vault = createEmptyVault();
    vault.identifiers.push({
      id: 'abc',
      personaId: vault.activePersonaId,
      type: 'username',
      value: 'alias',
      sensitivity: 2,
      consent: true,
      createdAt: new Date().toISOString()
    });
    await saveVault(vault, STRONG);

    render(<App />);
    await unlock();

    await switchToTab('Identifiers');
    expect(await screen.findByText('username: alias')).toBeInTheDocument();
  });

  it('flags a wholesale-deleted audit log as tampered, even though the vault itself is untouched', async () => {
    // Build the state an attacker leaves behind after deleting the entire
    // audit blob (a separate localStorage key from the vault) without
    // touching the vault: the vault still remembers a chain tip that no
    // longer appears anywhere in the (now-empty) audit log.
    const record = await appendAuditRecord('identifier_added', 'email:hash', STRONG);
    const vault = createEmptyVault();
    vault.auditChainTip = { id: record!.record.id, hash: record!.record.hash };
    await saveVault(vault, STRONG);
    clearAuditCiphertext();

    render(<App />);
    await unlock();

    expect(
      await screen.findByText(/audit log appears to have been truncated, reset or replaced/i)
    ).toBeInTheDocument();
  });

  it('locks the vault from the header and returns to the unlock screen', async () => {
    await saveVault(createEmptyVault(), STRONG);

    render(<App />);
    await unlock();

    fireEvent.click(screen.getByRole('button', { name: 'Lock' }));

    expect(await screen.findByRole('heading', { name: 'Unlock' })).toBeInTheDocument();
    expect(screen.getByText(/Vault locked/)).toBeInTheDocument();
    expect(screen.queryByText('Persona: Default')).toBeNull();
    expect((screen.getByLabelText('Passphrase') as HTMLInputElement).value).toBe('');
  });

  it('runs the onboarding wizard after creating a fresh vault', async () => {
    render(<App />);
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: STRONG } });
    fireEvent.change(screen.getByLabelText('Confirm passphrase'), { target: { value: STRONG } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Vault' }));

    expect(await screen.findByRole('heading', { name: 'Welcome to unlinkd' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Get Started' }));

    fireEvent.change(screen.getByLabelText('Primary email'), { target: { value: 'user@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add These' }));

    // Step 3 (accounts) → skip; step 4 (connectors) → skip; step 5 summary.
    expect(await screen.findByText('Step 3 of 5')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(await screen.findByText('Step 4 of 5')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(await screen.findByText('1 identifier added.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Go to Dashboard' }));

    expect(await screen.findByText('Persona: Default')).toBeInTheDocument();
    await switchToTab('Identifiers');
    expect(await screen.findByText('email: user@example.com')).toBeInTheDocument();
  });
});

describe('App identifiers', () => {
  it('adds an identifier and updates graph node count', async () => {
    render(<App />);
    await createVault();

    await addIdentifier('email', 'user@example.com');

    await switchToTab('Dashboard');
    await waitFor(() => expect(screen.getByTestId('stat-identifiers')).toHaveTextContent('1'));
    expect(await screen.findByText('Entries: 1')).toBeInTheDocument();
  });

  it('prevents duplicate identifiers', async () => {
    render(<App />);
    await createVault();

    await addIdentifier('username', 'alias');

    // Wait for the async audit write to complete (busy guard blocks re-entrancy).
    await switchToTab('Dashboard');
    expect(await screen.findByText('Entries: 1')).toBeInTheDocument();
    await switchToTab('Identifiers');
    await waitFor(() => expect((screen.getByLabelText('Value') as HTMLInputElement).value).toBe(''));
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'username' } });
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'alias' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Identifier' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('This identifier already exists in this persona.');

    // The rejection is audited after the alert shows; let that write finish so
    // it cannot land in the next test's storage.
    await switchToTab('Dashboard');
    expect(await screen.findByText('Entries: 2')).toBeInTheDocument();
  });
});

describe('App findings lifecycle', () => {
  it('runs a local scan and lets a finding be marked mitigated', async () => {
    render(<App />);
    await createVault();

    await addIdentifier('email', 'user@example.com');

    await switchToTab('Dashboard');
    // Wait for the identifier_added audit write to release the busy guard
    // before triggering the scan (otherwise the scan is a no-op).
    expect(await screen.findByText('Entries: 1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run Local Scan' }));
    // Wait for the scan_ran audit write so the busy guard is released before
    // the next action (otherwise marking the finding is a no-op).
    expect(await screen.findByText('Entries: 2')).toBeInTheDocument();

    await switchToTab('Findings');
    expect(await screen.findByText(/consider using an alias/)).toBeInTheDocument();
    expect(screen.getByText(/status: Open/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mitigated' }));
    expect(await screen.findByText(/status: Mitigated/)).toBeInTheDocument();

    // Dashboard open-findings count should drop to zero.
    await switchToTab('Dashboard');
    await waitFor(() => expect(screen.getByTestId('stat-findings')).toHaveTextContent('0'));
  });
});

describe('App settings (HIBP)', () => {
  it('saves the HIBP API key encrypted in the vault', async () => {
    render(<App />);
    await createVault();

    await switchToTab('Settings');
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'my-secret-hibp-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save API Key' }));

    expect(await screen.findByText('API key saved to vault.')).toBeInTheDocument();
    // The persisted vault ciphertext must not contain the plaintext key.
    await waitFor(() => {
      expect(localStorage.getItem('unlinkd.vault.v1')).not.toContain('my-secret-hibp-key');
    });
  });

  it('checks a password against the (mocked) Pwned Passwords service', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA:1\n')
    }) as unknown as typeof fetch;

    render(<App />);
    await createVault();

    await switchToTab('Settings');
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'an-unlikely-password-xyz' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check Password' }));

    expect(await screen.findByText(/not found in known breaches/)).toBeInTheDocument();
  });
});

describe('App audit anchor (truncation / rollback detection)', () => {
  const TAMPER = /audit log appears to have been truncated, reset or replaced/i;

  interface Snapshots {
    /** Index k is the stored blob right after the k-th audit record was committed; index 0 is the fresh vault. */
    audit: (string | null)[];
    vault: (string | null)[];
  }

  function snapshot(into: Snapshots): void {
    into.audit.push(localStorage.getItem(getAuditStorageKey()));
    into.vault.push(localStorage.getItem(getVaultStorageKey()));
  }

  async function createVaultWithRecords(records: number): Promise<Snapshots> {
    render(<App />);
    await createVault();
    const snapshots: Snapshots = { audit: [], vault: [] };
    snapshot(snapshots);
    for (let index = 1; index <= records; index += 1) {
      await addIdentifier('email', `user${index}@example.com`);
      await switchToTab('Dashboard');
      // The count only advances after the record and its anchor are committed.
      expect(await screen.findByText(`Entries: ${index}`)).toBeInTheDocument();
      snapshot(snapshots);
    }
    return snapshots;
  }

  async function lock(): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: 'Lock' }));
    expect(await screen.findByRole('heading', { name: 'Unlock' })).toBeInTheDocument();
  }

  function setBlob(key: string, value: string | null): void {
    if (value === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  }

  it('shows no warning after an ordinary lock and unlock', async () => {
    await createVaultWithRecords(3);
    await lock();
    await unlock();
    await switchToTab('Dashboard');

    expect(await screen.findByText('Entries: 3')).toBeInTheDocument();
    expect(screen.queryByText(TAMPER)).toBeNull();
  });

  it.each([2, 1, 0])('flags a rollback of the audit blob to %i of 3 records', async (kept) => {
    const snapshots = await createVaultWithRecords(3);
    await lock();
    setBlob(getAuditStorageKey(), snapshots.audit[kept]!);
    if (kept === 0) {
      clearAuditCiphertext();
    }

    await unlock();
    await switchToTab('Dashboard');

    expect(await screen.findByText(TAMPER)).toBeInTheDocument();
  });

  it('flags a different valid chain of the same length', async () => {
    await createVaultWithRecords(2);
    await lock();
    clearAuditCiphertext();
    await appendAuditRecord('identifier_added', 'other:1', STRONG);
    await appendAuditRecord('identifier_added', 'other:2', STRONG);

    await unlock();
    await switchToTab('Dashboard');

    expect(await screen.findByText(TAMPER)).toBeInTheDocument();
  });

  it('accepts a chain one record ahead of the vault anchor (crash between append and anchor commit) and heals it', async () => {
    const snapshots = await createVaultWithRecords(2);
    await lock();
    setBlob(getVaultStorageKey(), snapshots.vault[1]!);

    await unlock();
    await switchToTab('Dashboard');
    expect(await screen.findByText('Entries: 2')).toBeInTheDocument();
    expect(screen.queryByText(TAMPER)).toBeNull();

    // The unlock re-anchored at 2 records, so dropping the newest one is now caught.
    await lock();
    setBlob(getAuditStorageKey(), snapshots.audit[1]!);
    await unlock();
    await switchToTab('Dashboard');
    expect(await screen.findByText(TAMPER)).toBeInTheDocument();
  });

  it('adopts the loaded chain on first unlock of a vault with no anchor, then protects it', async () => {
    await saveVault(createEmptyVault(), STRONG);
    await appendAuditRecord('identifier_added', 'legacy:1', STRONG);
    const afterFirst = localStorage.getItem(getAuditStorageKey());
    await appendAuditRecord('identifier_added', 'legacy:2', STRONG);

    render(<App />);
    await unlock();
    await switchToTab('Dashboard');
    expect(await screen.findByText('Entries: 2')).toBeInTheDocument();
    expect(screen.queryByText(TAMPER)).toBeNull();

    await lock();
    setBlob(getAuditStorageKey(), afterFirst);
    await unlock();
    await switchToTab('Dashboard');
    expect(await screen.findByText(TAMPER)).toBeInTheDocument();
  });

  it('keeps warning when Verify Audit Chain is clicked on a truncated log', async () => {
    const snapshots = await createVaultWithRecords(3);
    await lock();
    setBlob(getAuditStorageKey(), snapshots.audit[2]!);
    await unlock();
    await switchToTab('Dashboard');
    expect(await screen.findByText(TAMPER)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Verify Audit Chain' }));
    expect(screen.getByText('Working…')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Working…')).toBeNull());

    expect(screen.getByText(TAMPER)).toBeInTheDocument();
  });

  it('keeps warning after the user keeps working, instead of re-anchoring on the tampered chain', async () => {
    const snapshots = await createVaultWithRecords(2);
    await lock();
    setBlob(getAuditStorageKey(), snapshots.audit[1]!);
    await unlock();
    await switchToTab('Dashboard');
    expect(await screen.findByText(TAMPER)).toBeInTheDocument();

    await addIdentifier('email', 'later@example.com');
    await switchToTab('Dashboard');
    expect(await screen.findByText('Entries: 2')).toBeInTheDocument();
    expect(screen.getByText(TAMPER)).toBeInTheDocument();

    await lock();
    await unlock();
    await switchToTab('Dashboard');
    expect(await screen.findByText(TAMPER)).toBeInTheDocument();
  });
});

describe('App desktop reminders', () => {
  it('offers them as soon as a recheck is scheduled, not only once one is overdue', async () => {
    vi.stubGlobal('Notification', { permission: 'default', requestPermission: () => Promise.resolve('granted') });
    const vault = createEmptyVault();
    const instance = {
      id: 'ci1',
      connectorId: 'broker-whitepages',
      personaId: vault.activePersonaId,
      state: 'recheck_scheduled' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextCheckAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      evidence: []
    };
    await saveVault({ ...vault, connectorInstances: [instance] }, STRONG);
    render(<App />);
    await unlock();

    fireEvent.click(await screen.findByRole('button', { name: 'Enable desktop reminders' }));
    expect(await screen.findByText('Desktop reminders enabled.')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});
