import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as audit from '../core/audit';
import { appendAuditRecord, getAuditStorageKey, type AuditAnchor } from '../core/audit';
import { decryptJson, encryptJson } from '../core/crypto';
import * as evidence from '../core/evidence';
import { builtinConnectorCatalog } from '../connectors/catalog';
import { createEmptyVault, getVaultStorageKey, saveVault, type VaultStateV1 } from '../core/vault';
import { useUnlinkdApp } from './useUnlinkdApp';

const STRONG = 'correct-horse-staple-9';
const TAMPER = /audit log appears to have been truncated, reset or replaced/i;
const PICKED_UP = 'Picked up changes made in another tab.';

async function unlockedApp() {
  await saveVault(createEmptyVault(), STRONG);
  const hook = renderHook(() => useUnlinkdApp());
  act(() => hook.result.current.setPassphrase(STRONG));
  await act(() => hook.result.current.handleUnlock());
  await waitFor(() => expect(hook.result.current.isUnlocked).toBe(true));
  return hook;
}

async function storedVault(): Promise<VaultStateV1> {
  const raw = localStorage.getItem(getVaultStorageKey())!;
  return (await decryptJson(JSON.parse(raw), STRONG)) as VaultStateV1;
}

/**
 * What another tab's save looks like from here: new ciphertext in storage that
 * this tab has not read yet. Written without touching this module's CAS token,
 * which in a real second tab would be a separate variable.
 */
async function otherTabSaves(change: (vault: VaultStateV1) => VaultStateV1): Promise<void> {
  const next = change(await storedVault());
  localStorage.setItem(getVaultStorageKey(), JSON.stringify(await encryptJson(next, STRONG)));
}

function otherTabBroadcasts(): void {
  const channel = new BroadcastChannel('unlinkd.vault.sync');
  channel.postMessage({ kind: 'vault-changed', origin: 'other-tab' });
  channel.close();
}

async function otherTabAppendsAudit(): Promise<AuditAnchor> {
  const appended = await appendAuditRecord('settings_updated', 'other-tab', STRONG);
  return appended!.anchor;
}

const otherTabIdentifier = (vault: VaultStateV1) => ({
  id: 'from-other-tab',
  personaId: vault.activePersonaId,
  type: 'email' as const,
  value: 'other@example.com',
  sensitivity: 2 as const,
  consent: true,
  createdAt: new Date().toISOString()
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useUnlinkdApp audit anchor across tabs', () => {
  it('does not write a stale vault snapshot over another tab\'s save when auditing', async () => {
    const { result } = await unlockedApp();
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));

    await otherTabSaves((vault) => ({ ...vault, identifiers: [...vault.identifiers, otherTabIdentifier(vault)] }));
    otherTabBroadcasts();
    await waitFor(() => expect(result.current.notice).toBe(PICKED_UP));

    // Audit-only action: saves nothing of its own except the new anchor.
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));

    expect((await storedVault()).identifiers.map((item) => item.id)).toContain('from-other-tab');
  });

  it.each(['vault-changed event', 'save conflict'])(
    'does not lower the stored anchor after another tab raised it (%s)',
    async (via) => {
      const { result } = await unlockedApp();
      await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));

      const raised = await otherTabAppendsAudit();
      await otherTabSaves((vault) => ({ ...vault, auditAnchor: raised }));

      if (via === 'vault-changed event') {
        otherTabBroadcasts();
        await waitFor(() => expect(result.current.notice).toBe(PICKED_UP));
      } else {
        // First save loses the compare-and-swap and reloads; the retry is the user's next action.
        await act(() => result.current.handleSetActivePersona(result.current.vault!.activePersonaId));
        expect(result.current.error).toMatch(/Another tab changed this vault/);
      }
      await act(() => result.current.handleSetActivePersona(result.current.vault!.activePersonaId));

      expect((await storedVault()).auditAnchor).toEqual(raised);
    }
  );

  it('accepts a chain another tab already extended, without a warning, and anchors past it', async () => {
    const { result } = await unlockedApp();
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));
    await otherTabAppendsAudit();

    await act(() => result.current.handleAddIdentifier('email', 'b@example.com', false));

    expect(result.current.auditError).toBeNull();
    expect((await storedVault()).auditAnchor?.count).toBe(3);
  });

  it('flags an audit blob rolled back while unlocked instead of re-anchoring on it', async () => {
    const { result } = await unlockedApp();
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));
    const afterOne = localStorage.getItem(getAuditStorageKey())!;
    await act(() => result.current.handleAddIdentifier('email', 'b@example.com', false));
    const anchored = (await storedVault()).auditAnchor;
    expect(anchored?.count).toBe(2);

    localStorage.setItem(getAuditStorageKey(), afterOne);
    await act(() => result.current.handleAddIdentifier('email', 'c@example.com', false));

    expect(result.current.auditError).toMatch(TAMPER);
    expect((await storedVault()).auditAnchor).toEqual(anchored);
  });

  it('Verify Audit Chain flags an audit blob rolled back since unlock', async () => {
    const { result } = await unlockedApp();
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));
    const afterOne = localStorage.getItem(getAuditStorageKey())!;
    await act(() => result.current.handleAddIdentifier('email', 'b@example.com', false));

    localStorage.setItem(getAuditStorageKey(), afterOne);
    await act(() => result.current.handleVerifyAudit());

    expect(result.current.auditError).toMatch(TAMPER);
  });

  it('Verify Audit Chain reports nothing on an untouched log', async () => {
    const { result } = await unlockedApp();
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));

    await act(() => result.current.handleVerifyAudit());

    expect(result.current.auditError).toBeNull();
  });

  it('keeps the warning a save conflict raised while an audit record was being written', async () => {
    const { result } = await unlockedApp();
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));

    // Another tab's vault remembers more audit records than the log now holds.
    await otherTabSaves((vault) => ({ ...vault, auditAnchor: { count: 5, headHash: 'gone' } }));
    // Audit-only action: the record is appended, then saving the new anchor loses to the other tab.
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));

    expect(result.current.auditError).toMatch(TAMPER);
  });

  it('a check that began before the log was rolled back does not clear the warning raised after', async () => {
    const { result } = await unlockedApp();
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));
    const afterOne = localStorage.getItem(getAuditStorageKey())!;
    await act(() => result.current.handleAddIdentifier('email', 'b@example.com', false));

    // The re-read started by another tab's save loads the sound log, then waits.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const loadAuditRecords = audit.loadAuditRecords;
    const spy = vi.spyOn(audit, 'loadAuditRecords').mockImplementationOnce(async (passphrase) => {
      const records = await loadAuditRecords(passphrase);
      await held;
      return records;
    });
    await otherTabSaves((vault) => vault);
    otherTabBroadcasts();
    await waitFor(() => expect(spy).toHaveBeenCalled());

    localStorage.setItem(getAuditStorageKey(), afterOne);
    await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));
    expect(result.current.auditError).toMatch(TAMPER);

    release();
    await waitFor(() => expect(result.current.notice).toBe(PICKED_UP));
    expect(result.current.auditError).toMatch(TAMPER);
  });

  it.each(['vault-changed event', 'save conflict'])(
    'a tab that warned stops warning, and does not undo the repair, once another tab restores a matching vault (%s)',
    async (via) => {
      const { result } = await unlockedApp();
      await act(() => result.current.handleAddIdentifier('email', 'a@example.com', false));
      const backup = { audit: localStorage.getItem(getAuditStorageKey())!, vault: await storedVault() };
      await act(() => result.current.handleAddIdentifier('email', 'b@example.com', false));

      // The audit log is rolled back behind the vault's anchor; this tab unlocks and warns.
      act(() => result.current.handleLock());
      localStorage.setItem(getAuditStorageKey(), backup.audit);
      act(() => result.current.setPassphrase(STRONG));
      await act(() => result.current.handleUnlock());
      expect(result.current.auditError).toMatch(TAMPER);

      // Another tab restores the backup: a vault whose anchor matches the audit log again.
      await otherTabSaves(() => backup.vault);
      if (via === 'vault-changed event') {
        otherTabBroadcasts();
        await waitFor(() => expect(result.current.notice).toBe(PICKED_UP));
      } else {
        await act(() => result.current.handleSetActivePersona(result.current.vault!.activePersonaId));
        expect(result.current.error).toMatch(/Another tab changed this vault/);
      }
      expect(result.current.auditError).toBeNull();

      await act(() => result.current.handleAddIdentifier('email', 'c@example.com', false));
      act(() => result.current.handleLock());
      act(() => result.current.setPassphrase(STRONG));
      await act(() => result.current.handleUnlock());

      expect(result.current.auditError).toBeNull();
      expect((await storedVault()).auditAnchor?.count).toBe(2);
    }
  );
});

describe('useUnlinkdApp storage failures', () => {
  it('says so when evidence cannot be stored, and lists nothing it does not hold', async () => {
    const { result } = await unlockedApp();
    await act(() => result.current.handleAddConnector(builtinConnectorCatalog[0]!));
    const { id } = result.current.connectorInstances[0]!;
    vi.spyOn(evidence, 'putEvidencePayload').mockRejectedValue(new Error('Storage is full.'));

    let saved: boolean | undefined;
    await act(async () => {
      saved = await result.current.handleAddNoteEvidence(id, 'what I sent', '');
    });

    expect(saved).toBe(false);
    expect(result.current.error).toBe('Storage is full.');
    expect(result.current.busy).toBe(false);
    expect(result.current.connectorInstances[0]!.evidence).toEqual([]);
  });
});
