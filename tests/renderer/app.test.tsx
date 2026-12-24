import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthView, LockScreen } from '../../src/renderer/components/Auth';
import { AdminPanel, SupportPanel } from '../../src/renderer/components/Settings';
import { CallApp } from '../../src/renderer/call/CallApp';
import type { AppSnapshot, BootstrapState } from '../../src/shared/types';

function makeBoot(overrides: Partial<BootstrapState> = {}): BootstrapState {
  return {
    publicSettings: {
      require_invite_code: false,
      banner_config: { enabled: false, text: '', type: 'info', location: 'home' },
      maintenance_mode: { enabled: false, message: '' }
    },
    vaultExists: true,
    savedIdentifier: 'alex',
    locked: true,
    loggedIn: false,
    sandboxDisabled: false,
    keyringAvailable: false,
    keyringEnabled: false,
    packaging: true,
    version: '3.1.0',
    platform: 'linux',
    deadman: 'off',
    panicSet: false,
    hasAccountPasswordWrap: true,
    hasPasscode: true,
    desktopIntegration: false,
    autoStartSupported: true,
    notificationsSupported: true,
    ...overrides
  };
}

function makeSnapshot(): AppSnapshot {
  return {
    user: { id: 'u1', username: 'alex', main_number: '12345678' },
    profile: { id: 'u1', username: 'alex', main_number: '12345678', public_key: 'pk', is_admin: true },
    settings: {
      theme: 'system', language: 'de', fontSize: 14.5, bubbleSize: 65, chatTheme: 'default', bubbleColor: '',
      watermark: false, notificationsEnabled: true, muteMessages: false,
      closeToTray: true, autoStart: false, autoUnlock: false, callFullscreen: false, autoLockMinutes: 0, deadman: 'off'
    },
    contacts: [], groups: [], chats: [], burners: [], connection: 'connected',
    sandboxDisabled: false, platform: 'linux', version: '3.1.0', packaged: true,
    keyringAvailable: false, keyringEnabled: false, desktopIntegration: false,
    deadman: 'off', panicSet: false
  };
}

function baseBridge(overrides: Record<string, unknown> = {}) {
  const bridge: Record<string, unknown> = {
    openExternal: vi.fn().mockResolvedValue({ ok: true }),
    verifyInvite: vi.fn().mockResolvedValue({ valid: false, error: 'Ungültig' }),
    login: vi.fn().mockResolvedValue({ ok: true }),
    register: vi.fn().mockResolvedValue({ ok: true }),
    switchAccount: vi.fn().mockResolvedValue({ ok: true }),
    unlockPasscode: vi.fn().mockResolvedValue({ ok: false, error: 'Falscher Passcode' }),
    unlockPassword: vi.fn().mockResolvedValue({ ok: false, error: 'Anmeldung fehlgeschlagen. Bitte Zugangsdaten prüfen.' }),
    unlockKeyring: vi.fn().mockResolvedValue({ ok: false, error: 'Fehlgeschlagen' }),
    getSupportTickets: vi.fn().mockResolvedValue({ ok: true, tickets: [{ id: 't1', subject: 'Bestehendes Ticket', status: 'open', category: 'Allgemein', created_at: new Date().toISOString() }] }),
    createSupportTicket: vi.fn().mockResolvedValue({ ok: true, ticket: { id: 't2', subject: 'Hilfe', status: 'open' } }),
    fetchAvatar: vi.fn().mockResolvedValue({ ok: false }),
    uploadAvatar: vi.fn().mockResolvedValue({ ok: true }),
    adminStats: vi.fn().mockResolvedValue({ ok: true, data: {} }),
    adminSupportTickets: vi.fn().mockResolvedValue({ ok: true, data: [] }),
    adminUpdateTicket: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides
  };
  (window as unknown as { squall: unknown }).squall = bridge;
  return bridge;
}

describe('Auth- und Lock-Screen', () => {
  it('Login sendet Kennung und Passwort genau einmal und wechselt zur Passcode-Einrichtung', async () => {
    const bridge = baseBridge({ login: vi.fn().mockResolvedValue({ ok: true }) });
    const onNeedsPasscode = vi.fn();
    const refreshBoot = vi.fn().mockResolvedValue(undefined);
    render(<AuthView boot={makeBoot({ savedIdentifier: '' })} onNeedsPasscode={onNeedsPasscode} refreshBoot={refreshBoot} />);
    fireEvent.change(screen.getByPlaceholderText(/cyber_alex/), { target: { value: 'alex' } });
    fireEvent.change(screen.getByPlaceholderText('Dein Passwort…'), { target: { value: 'geheim' } });
    fireEvent.click(screen.getByRole('button', { name: 'Anmelden' }));
    await waitFor(() => expect(onNeedsPasscode).toHaveBeenCalledWith('login'));
    expect(bridge.login).toHaveBeenCalledTimes(1);
    expect(bridge.login).toHaveBeenCalledWith('alex', 'geheim');
    // kein Passkey-UI und kein Passkey-Hinweis mehr vorhanden
    expect(screen.queryByText(/Passkey/i)).toBeNull();
    expect(screen.queryByText(/WebAuthn/i)).toBeNull();
  });

  it('falscher Passcode zeigt Fehlermeldung, richtiger passcode entsperrt', async () => {
    const snap = makeSnapshot();
    const unlockPasscode = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'Falscher Passcode', lockedUntilMs: 0 })
      .mockResolvedValueOnce({ ok: true, snapshot: snap });
    baseBridge({ unlockPasscode });
    const onUnlocked = vi.fn();
    render(<LockScreen boot={makeBoot()} refreshBoot={vi.fn().mockResolvedValue(undefined)} onUnlocked={onUnlocked} />);
    const input = screen.getByLabelText ? screen.getByLabelText('App-Passcode') : screen.getByPlaceholderText('');
    fireEvent.change(input, { target: { value: 'falsch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Entsperren' }));
    expect(await screen.findByText('Falscher Passcode')).toBeTruthy();
    fireEvent.change(input, { target: { value: 'richtig123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Entsperren' }));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledWith(snap));
    expect(unlockPasscode).toHaveBeenCalledTimes(2);
  });

  it('Panik-Passwort über Mit Passwort entsperren zeigt generische Meldung', async () => {
    const unlockPassword = vi.fn().mockResolvedValue({ ok: false, error: 'Anmeldung fehlgeschlagen. Bitte Zugangsdaten prüfen.' });
    baseBridge({ unlockPassword });
    const onUnlocked = vi.fn();
    render(<LockScreen boot={makeBoot()} refreshBoot={vi.fn().mockResolvedValue(undefined)} onUnlocked={onUnlocked} />);
    fireEvent.click(screen.getByRole('button', { name: 'Mit Passwort entsperren' }));
    fireEvent.change(document.querySelector('input')!, { target: { value: 'panic123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mit Passwort entsperren' }));
    expect(await screen.findByText('Anmeldung fehlgeschlagen. Bitte Zugangsdaten prüfen.')).toBeTruthy();
    expect(onUnlocked).not.toHaveBeenCalled();
  });

  it('Sperr-Hinweis und Sandbox-Warnung werden angezeigt', () => {
    baseBridge();
    render(<LockScreen boot={makeBoot({ sandboxDisabled: true })} refreshBoot={vi.fn().mockResolvedValue(undefined)} onUnlocked={vi.fn()} />);
    expect(screen.getByText(/Chromium-Sandbox ist auf diesem System deaktiviert/)).toBeTruthy();
    expect(screen.getByText(/keine Nachrichten und keine Anrufe/)).toBeTruthy();
  });
});

describe('Support-Tickets', () => {
  it('lädt bestehende Tickets und sendet ein neues Ticket', async () => {
    const bridge = baseBridge();
    render(<SupportPanel snapshot={makeSnapshot()} showToast={vi.fn()} refreshSnapshot={vi.fn().mockResolvedValue(undefined)} onBack={vi.fn()} />);
    expect(await screen.findByText('Bestehendes Ticket')).toBeTruthy();
    fireEvent.change(document.querySelector('input')!, { target: { value: 'Hilfe nötig' } });
    fireEvent.change(document.querySelector('textarea')!, { target: { value: 'Ich brauche Unterstützung' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ticket senden' }));
    await waitFor(() => expect(bridge.createSupportTicket).toHaveBeenCalledTimes(1));
    expect(bridge.createSupportTicket).toHaveBeenCalledWith({ subject: 'Hilfe nötig', category: 'Allgemein', message: 'Ich brauche Unterstützung' });
    expect(await screen.findByText('Ticket gesendet')).toBeTruthy();
  });

  it('Admin-Ansicht zeigt verschlüsselte Tickets mit ticket_ref statt user_number', async () => {
    const bridge = baseBridge({
      adminSupportTickets: vi.fn().mockResolvedValue({
        ok: true,
        data: [{ ticket_ref: 'REF-4242', encrypted: true, status: 'open', category: 'Sicherheit', created_at: new Date().toISOString() }]
      })
    });
    render(<AdminPanel snapshot={makeSnapshot()} showToast={vi.fn()} reloadTick={0} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Support-Tickets' }));
    expect(await screen.findByText('REF-4242', { exact: false })).toBeTruthy();
    expect(screen.getByText('Verschlüsselt (E2EE)')).toBeTruthy();
    expect(screen.getByText(/Verschlüsseltes Ticket/)).toBeTruthy();
    expect(screen.queryByText(/Nutzer:/)).toBeNull();
    expect(bridge.adminSupportTickets).toHaveBeenCalled();
  });
});

describe('Anruffenster', () => {
  it('zeigt eingehenden Anruf und lehnt mit declined ab', async () => {
    const sendEnd = vi.fn().mockResolvedValue({ ok: true });
    const finish = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { squallCall: unknown }).squallCall = {
      getIceConfig: vi.fn().mockResolvedValue({
        iceServers: [{ urls: 'turn:turn.example.org:3478', username: 'nutzer', credential: 'geheim' }],
        iceTransportPolicy: 'relay',
        relayRecommended: true
      }),
      getInit: vi.fn().mockResolvedValue({
        call: {
          callId: 'c1', callType: 'audio', peerNumber: '22222222', peerName: 'Alex', isGroup: false,
          members: ['12345678', '22222222'], isInitiator: false, phase: 'incoming', selfNumber: '12345678'
        },
        queuedOffers: [{ peer: '22222222', sdp: { type: 'offer', sdp: 'v=0' } }],
        names: { '22222222': 'Alex' },
        ice: {
          iceServers: [{ urls: 'turn:turn.example.org:3478', username: 'nutzer', credential: 'geheim' }],
          iceTransportPolicy: 'relay',
          relayRecommended: true
        }
      }),
      sendOffer: vi.fn().mockResolvedValue({ ok: true }),
      sendAnswer: vi.fn().mockResolvedValue({ ok: true }),
      sendIce: vi.fn().mockResolvedValue({ ok: true }),
      sendEnd,
      finish,
      close: vi.fn().mockResolvedValue({ ok: true }),
      onEvent: vi.fn().mockReturnValue(() => {})
    };
    render(<CallApp />);
    expect(await screen.findByText('Alex')).toBeTruthy();
    expect(screen.getByText(/Eingehender Anruf/)).toBeTruthy();
    expect(screen.getByText(/Ende-zu-Ende verschlüsselt/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Ablehnen' }));
    await waitFor(() => expect(finish).toHaveBeenCalledWith('declined'));
    expect(sendEnd).toHaveBeenCalledWith(null, 'declined', true);
  });
});
