import React, { useCallback, useEffect, useState } from 'react';
import type { AppSnapshot, BootstrapState, SupportTicket } from '../../shared/types';
import { Avatar, Icon, Modal, Toggle, formatBytes, formatDateTime } from './ui';
import { setLanguage, t } from '../i18n';

const CHAT_THEMES = [
  { value: 'default', label: 'Standard' },
  { value: 'ocean', label: 'Ocean' },
  { value: 'violet', label: 'Violet' },
  { value: 'rose', label: 'Rose' },
  { value: 'sunset', label: 'Sunset' },
  { value: 'midnight', label: 'Midnight' }
] as const;

// ---------------------------------------------------------------------------
// Settings panel
// ---------------------------------------------------------------------------

export function SettingsPanel({
  snapshot,
  boot,
  showToast,
  refreshAll,
  refreshSnapshot,
  onRestartOnboarding,
  onClose,
  onOpenAdmin,
  onSwitchAccount,
  initialSection
}: {
  snapshot: AppSnapshot;
  boot: BootstrapState;
  showToast: (m: string, e?: boolean) => void;
  refreshAll: () => Promise<void>;
  refreshSnapshot: () => Promise<void>;
  onRestartOnboarding: () => void;
  onClose: () => void;
  onOpenAdmin: () => void;
  onSwitchAccount: () => Promise<void>;
  initialSection?: string;
}) {
  const [section, setSection] = useState<string>(initialSection || 'lock');
  const s = snapshot.settings;
  const [passCurrent, setPassCurrent] = useState('');
  const [passNew, setPassNew] = useState('');
  const [passNew2, setPassNew2] = useState('');
  const [wrapIdentifier, setWrapIdentifier] = useState(snapshot.user.username || snapshot.user.main_number);
  const [wrapPassword, setWrapPassword] = useState('');
  const [displayName, setDisplayName] = useState(snapshot.profile.display_name || '');
  const [bio, setBio] = useState(snapshot.profile.bio || '');
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [panicAccountPassword, setPanicAccountPassword] = useState('');
  const [panicNew, setPanicNew] = useState('');
  const [panicRemovePasscode, setPanicRemovePasscode] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [notifStatus, setNotifStatus] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDisplayName(snapshot.profile.display_name || '');
    setBio(snapshot.profile.bio || '');
  }, [snapshot.profile.display_name, snapshot.profile.bio]);

  const updateSetting = async (patch: Record<string, unknown>, okMessage?: string) => {
    const res = await window.squall.updateSettings(patch);
    if (!res.ok) { showToast(res.error || 'Einstellung konnte nicht gespeichert werden.', true); return false; }
    await refreshAll();
    if (okMessage) showToast(okMessage);
    return true;
  };

  const changePasscode = async () => {
    if (passNew.length < 8) { showToast('Neuer Passcode muss mindestens 8 Zeichen lang sein.', true); return; }
    if (passNew !== passNew2) { showToast('Die neuen Passcodes stimmen nicht überein.', true); return; }
    setBusy(true);
    try {
      const res = await window.squall.changePasscode(passCurrent, passNew);
      if (res.ok) {
        showToast('App-Passcode geändert.');
        setPassCurrent(''); setPassNew(''); setPassNew2('');
      } else showToast(res.error || 'Passcode konnte nicht geändert werden.', true);
    } finally { setBusy(false); }
  };

  const updateAccountWrap = async () => {
    if (!wrapIdentifier.trim() || !wrapPassword) { showToast('Bitte Kennung und aktuelles Kontopasswort eingeben.', true); return; }
    setBusy(true);
    try {
      const res = await window.squall.updateAccountWrap(wrapIdentifier.trim(), wrapPassword);
      if (res.ok) {
        showToast('Kontopasswort-Wrap aktualisiert. Kontopasswort wird nicht gespeichert.');
        setWrapPassword('');
      } else showToast(res.error || 'Aktualisierung fehlgeschlagen.', true);
    } finally { setBusy(false); }
  };

  const saveProfile = async () => {
    setBusy(true);
    try {
      const res = await window.squall.updateProfile({
        display_name: displayName.trim(),
        bio: bio.trim(),
        share_profile: !!snapshot.profile.share_profile,
        read_receipts_enabled: !!snapshot.profile.read_receipts_enabled
      });
      if (res.ok) { showToast('Profil gespeichert.'); await refreshAll(); }
      else showToast(res.error || 'Profil konnte nicht gespeichert werden.', true);
    } finally { setBusy(false); }
  };

  const uploadAvatarFile = async (file: File | null | undefined) => {
    if (!file) return;
    if (file.size > 512 * 1024) { showToast('Nur PNG, JPEG, WebP oder GIF, max. 512 KB.', true); return; }
    const mime = (file.type || '').toLowerCase();
    if (!/^image\/(png|jpeg|jpg|webp|gif)$/.test(mime)) { showToast('Nur PNG, JPEG, WebP oder GIF, max. 512 KB.', true); return; }
    setUploadingAvatar(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await window.squall.uploadAvatar({ bytes, mime });
      if (res.ok) { showToast('Profilbild gespeichert.'); await refreshAll(); }
      else showToast(res.error || 'Profilbild konnte nicht hochgeladen werden.', true);
    } catch {
      showToast('Profilbild konnte nicht hochgeladen werden.', true);
    } finally { setUploadingAvatar(false); }
  };

  const updateProfileField = async (patch: Record<string, unknown>) => {
    const res = await window.squall.updateProfile(patch);
    if (res.ok) { showToast('Profil gespeichert.'); await refreshAll(); }
    else showToast(res.error || 'Profil konnte nicht gespeichert werden.', true);
  };

  const testNotification = async () => {
    try {
      const res = await window.squall.testNotification();
      if (!res.supported) setNotifStatus('Benachrichtigungen werden vom System nicht unterstützt.');
      else if (res.ok) setNotifStatus('Test-Benachrichtigung gesendet (oder vom System unterdrückt, z. B. Do Not Disturb).');
      else setNotifStatus('Test-Benachrichtigung konnte nicht angezeigt werden.');
    } catch { setNotifStatus('Test-Benachrichtigung fehlgeschlagen.'); }
  };

  const setDeadman = async (mode: 'off' | '24h' | '48h' | '7d') => {
    if (mode !== 'off') {
      const ok = window.confirm('Dead-Man\'s-Switch aktivieren? Die Frist läuft auch weiter, wenn die App beendet ist. Beim nächsten Start nach Ablauf werden lokale Daten gelöscht.');
      if (!ok) return;
    }
    const res = await window.squall.setDeadman(mode);
    if (res.ok) { showToast('Dead-Man\'s-Switch gespeichert.'); await refreshAll(); }
    else showToast(res.error || 'Speichern fehlgeschlagen.', true);
  };

  const savePanic = async () => {
    if (!panicAccountPassword || !panicNew) { showToast('Bitte Kontopasswort und neues Panik-Passwort eingeben.', true); return; }
    setBusy(true);
    try {
      const res = await window.squall.setPanicPassword(panicAccountPassword, panicNew);
      if (res.ok) { showToast('Panik-Passwort gesetzt. Es gilt nur in der Linux-App.'); setPanicAccountPassword(''); setPanicNew(''); await refreshSnapshot(); }
      else showToast(res.error || 'Panik-Passwort konnte nicht gesetzt werden.', true);
    } finally { setBusy(false); }
  };

  const removePanic = async () => {
    if (!panicRemovePasscode) { showToast('Bitte App-Passcode eingeben.', true); return; }
    setBusy(true);
    try {
      const res = await window.squall.removePanicPassword(panicRemovePasscode);
      if (res.ok) { showToast('Panik-Passwort entfernt.'); setPanicRemovePasscode(''); await refreshSnapshot(); }
      else showToast(res.error || 'Entfernen fehlgeschlagen.', true);
    } finally { setBusy(false); }
  };

  const backup = async () => {
    const res = await window.squall.backupKeys();
    if (res.ok) showToast('Schlüssel-Backup gespeichert. Mit Kontopasswort geschützt; Web-App hat keinen Import.');
    else if (res.error !== 'Abgebrochen.') showToast(res.error || 'Backup fehlgeschlagen.', true);
  };

  const toggleKeyring = async (enabled: boolean) => {
    setBusy(true);
    try {
      const res = await window.squall.setKeyring(enabled);
      if (res.ok) { showToast(enabled ? 'Schnellentsperrung aktiviert.' : 'Schnellentsperrung deaktiviert.'); await refreshAll(); }
      else showToast(res.error || 'Aktion fehlgeschlagen.', true);
    } finally { setBusy(false); }
  };

  const toggleAutoStart = async (enabled: boolean) => {
    const res = await window.squall.setAutoStart(enabled);
    if (res.ok) { showToast(enabled ? 'Autostart aktiviert.' : 'Autostart deaktiviert.'); await refreshAll(); }
    else showToast(res.error || 'Autostart konnte nicht geändert werden.', true);
  };

  const toggleAutoUnlock = async (enabled: boolean) => {
    const res = await window.squall.setAutoUnlock(enabled);
    if (res.ok) { showToast(enabled ? 'Automatisches Entsperren aktiviert.' : 'Automatisches Entsperren deaktiviert.'); await refreshAll(); }
    else showToast(res.error || 'Aktion fehlgeschlagen.', true);
  };

  const desktopIntegration = async (action: 'install' | 'remove') => {
    const res = await window.squall.desktopIntegration(action);
    if (res.ok) { showToast(action === 'install' ? 'Desktop-Integration eingerichtet (squall:// registriert).' : 'Desktop-Integration entfernt.'); await refreshSnapshot(); }
    else showToast(res.error || 'Desktop-Integration fehlgeschlagen.', true);
  };

  const deactivate = async () => {
    if (!window.confirm('Konto wirklich deaktivieren? Danach wirst du lokal abgemeldet.')) return;
    const res = await window.squall.deactivateAccount();
    if (!res.ok) showToast(res.error || 'Konto konnte nicht deaktiviert werden.', true);
  };

  const deleteAccount = async () => {
    if (deleteConfirm !== snapshot.user.username) { showToast('Zur Bestätigung muss der eigene Nutzername exakt eingegeben werden.', true); return; }
    if (!window.confirm('Konto unwiderruflich löschen? D1-Daten werden entfernt; R2-Dateien bleiben serverseitig bestehen. Danach lokal abmelden.')) return;
    const res = await window.squall.deleteAccount(deleteConfirm);
    if (!res.ok) showToast(res.error || 'Konto konnte nicht gelöscht werden.', true);
  };

  const sections: Array<{ key: string; label: string }> = [
    { key: 'lock', label: 'App-Sperre' },
    { key: 'background', label: 'Hintergrund' },
    { key: 'profile', label: 'Profil' },
    { key: 'appearance', label: 'Darstellung' },
    { key: 'notifications', label: 'Benachrichtigungen' },
    { key: 'calls', label: 'Anrufe' },
    { key: 'security', label: 'Sicherheit' },
    ...(snapshot.profile.is_admin ? [{ key: 'admin', label: 'Admin-Dashboard' }] : []),
    { key: 'linux', label: 'Linux-Integration' },
    { key: 'account', label: 'Konto' }
  ];

  return (
    <Modal title={initialSection === 'profile' ? t('Profil-Einstellungen') : t('App-Einstellungen')} onClose={onClose} width={820}>
      <div className="settings-layout">
        <nav className="settings-nav">
          {sections.map((sec) => (
            <button key={sec.key} className={`settings-nav-btn ${section === sec.key ? 'active' : ''}`} onClick={() => setSection(sec.key)}>{t(sec.label)}</button>
          ))}
        </nav>
        <div className="settings-content">
          {section === 'lock' && (
            <>
              <h3>{t('App-Sperre')}</h3>
              <div className="settings-card">
                <strong>{t('App-Passcode ändern')}</strong>
                <p className="muted small">{t('Der Vault-DEK bleibt erhalten; nur der Passcode-Wrap wird neu erzeugt.')}</p>
                <input type="password" value={passCurrent} onChange={(e) => setPassCurrent(e.target.value)} placeholder="Aktueller App-Passcode" autoComplete="current-password" />
                <input type="password" value={passNew} onChange={(e) => setPassNew(e.target.value)} placeholder="Neuer App-Passcode (min. 8 Zeichen)" autoComplete="new-password" />
                <input type="password" value={passNew2} onChange={(e) => setPassNew2(e.target.value)} placeholder="Neuer App-Passcode wiederholen" autoComplete="new-password" />
                <button className="btn small primary" disabled={busy} onClick={() => void changePasscode()}>{t('Passcode ändern')}</button>
              </div>
              <div className="settings-card">
                <strong>{t('Kontopasswort-Wrap aktualisieren')}</strong>
                <p className="muted small">{t('Falls das Kontopasswort außerhalb der App geändert wurde oder der Wrap veraltet ist. Das Passwort wird nicht gespeichert; bei Fehler bleibt der alte Wrap erhalten.')}</p>
                <input value={wrapIdentifier} onChange={(e) => setWrapIdentifier(e.target.value)} placeholder="Nutzername oder Haupt-ID" autoComplete="username" />
                <input type="password" value={wrapPassword} onChange={(e) => setWrapPassword(e.target.value)} placeholder="Aktuelles Kontopasswort" autoComplete="current-password" />
                <button className="btn small primary" disabled={busy} onClick={() => void updateAccountWrap()}>{t('Kontopasswort-Wrap aktualisieren')}</button>
              </div>
              <div className="settings-card">
                <strong>{t('Schnellentsperrung über Systemschlüsselbund')}</strong>
                {snapshot.keyringAvailable ? (
                  <Toggle checked={snapshot.keyringEnabled} disabled={busy} onChange={(v) => void toggleKeyring(v)} label={t('Systemschlüsselbund verwenden (Secret Service)')} />
                ) : (
                  <p className="muted small">{t('Nicht verfügbar: Auf diesem System gibt es keinen sicheren Secret Service (oder nur den unsicheren basic_text-Speicher). Der App-Passcode ist erforderlich.')}</p>
                )}
                <p className="muted small">{t('Wenn der Schlüsselbund zurückgesetzt wird, bleibt der Passcode-Fallback bestehen; die Schnellentsperrung kann danach neu aktiviert werden.')}</p>
              </div>
              <div className="settings-card">
                <strong>{t('Automatisch sperren nach Inaktivität')}</strong>
                <select value={s.autoLockMinutes} onChange={(e) => void updateSetting({ autoLockMinutes: Number(e.target.value) }, 'Automatische Sperre gespeichert.')}>
                  <option value={0}>{t('Aus (Standard)')}</option>
                  <option value={5}>{t('5 Minuten')}</option>
                  <option value={15}>{t('15 Minuten')}</option>
                  <option value={30}>{t('30 Minuten')}</option>
                  <option value={60}>{t('60 Minuten')}</option>
                </select>
                {s.autoLockMinutes > 0 && <div className="warning-box">{t('Hinweis: Nach dem Autolock sind keine Hintergrundanrufe und keine Benachrichtigungen mehr möglich, bis du wieder entsperrst. Die System-Bildschirmsperre ist davon unabhängig.')}</div>}
              </div>
            </>
          )}

          {section === 'background' && (
            <>
              <h3>{t('Hintergrund')}</h3>
              <div className="settings-card">
                <Toggle
                  checked={s.closeToTray}
                  onChange={(v) => void updateSetting({ closeToTray: v }, v ? 'Schließen in den Tray aktiviert.' : 'Schließen beendet die App.')}
                  label={t('Beim Schließen in den Tray (Fenster bleibt im Hintergrund aktiv)')}
                />
                <p className="muted small">{t('Voraussetzung für Anrufe und Benachrichtigungen bei geschlossenem Fenster: Der Prozess läuft weiter und der Vault ist entsperrt. Ohne Tray-Unterstützung (z. B. GNOME ohne AppIndicator) beendet Schließen die App. „Beenden“ im Tray beendet alles.')}</p>
              </div>
              <div className="settings-card">
                <Toggle
                  checked={s.autoStart}
                  disabled={!snapshot.packaged}
                  onChange={(v) => void toggleAutoStart(v)}
                  label={t('Beim Anmelden automatisch starten')}
                />
                {!snapshot.packaged && <p className="muted small">Nur in der paketierten AppImage verfügbar.</p>}
                <Toggle
                  checked={s.autoUnlock}
                  disabled={!snapshot.keyringEnabled || !snapshot.keyringAvailable}
                  onChange={(v) => void toggleAutoUnlock(v)}
                  label={t('Beim Anmelden automatisch entsperren (nur mit aktiver Schnellentsperrung)')}
                />
                <p className="muted small">{t('Autostart startet die App mit --hidden. Ohne aktive Schnellentsperrung bleibt sie gesperrt, zeigt den Lock-Screen und empfängt nichts. Wird die AppImage verschoben/umbenannt, aktualisiert ein manueller Start den Autostart-Pfad.')}</p>
              </div>
              <div className="settings-card">
                <strong>{t('Grenzen')}</strong>
                <p className="muted small">{t('Ist die App beendet, abgestürzt oder der Vault gesperrt, gibt es keine Benachrichtigungen und keine Anrufe. Es gibt keinen Linux-Push-Kanal, der einen beendeten Prozess weckt. Unter Wayland können Compositor-Regeln Fokus/Always-on-top einschränken; Do Not Disturb und fehlende Benachrichtigungsdienste werden respektiert.')}</p>
              </div>
            </>
          )}

          {section === 'profile' && (
            <>
              <h3>{t('Profil')}</h3>
              <div className="settings-card">
                <div className="row-gap">
                  <Avatar name={snapshot.profile.display_name || snapshot.profile.username || snapshot.user.username} userId={snapshot.user.id} version={snapshot.profile.avatar_updated_at} size={48} />
                  <div><strong>{snapshot.user.username}</strong><div className="muted small">Haupt-ID: {snapshot.user.main_number}</div></div>
                </div>
                <label className="field"><span>{t('Anzeigename')}</span><input value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={60} /></label>
                <label className="field"><span>{t('Bio')}</span><input value={bio} onChange={(e) => setBio(e.target.value)} maxLength={160} /></label>
                <label className="field"><span>{t('Profilbild hochladen')}</span><input type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={uploadingAvatar || busy} onChange={(e) => { void uploadAvatarFile(e.target.files?.[0]); e.currentTarget.value = ''; }} /></label>
                <p className="muted small">{t('Nur PNG, JPEG, WebP oder GIF, max. 512 KB.')} {t('Profilbild wird ausschließlich über den Server geladen.')}</p>
                {uploadingAvatar && <div className="status-line">{t('Profilbild wird hochgeladen…')}</div>}
                <button className="btn small primary" disabled={busy || uploadingAvatar} onClick={() => void saveProfile()}>{t('Profil speichern')}</button>
              </div>
              <div className="settings-card">
                <Toggle checked={!!snapshot.profile.share_profile} onChange={(v) => void updateProfileField({ share_profile: v })} label={t('Profilname & Bild teilen')} />
                <Toggle checked={!!snapshot.profile.read_receipts_enabled} onChange={(v) => void updateProfileField({ read_receipts_enabled: v })} label={t('Lesebestätigungen senden und anzeigen')} />
                <p className="muted small">{t('Ist „Lesebestätigungen“ aus, sendest du keine Lesebestätigungen und siehst keine von anderen.')}</p>
              </div>
            </>
          )}

          {section === 'appearance' && (
            <>
              <h3>{t('Darstellung')}</h3>
              <div className="settings-card">
                <label className="field"><span>{t('Design')}</span>
                  <select value={s.theme} onChange={(e) => void updateSetting({ theme: e.target.value })}>
                    <option value="system">{t('System')}</option>
                    <option value="light">{t('Hell')}</option>
                    <option value="dark">{t('Dunkel')}</option>
                  </select>
                </label>
                <label className="field"><span>{t('Sprache')}</span>
                  <select value={s.language} onChange={(e) => { setLanguage(e.target.value); void updateSetting({ language: e.target.value }, 'Sprache gespeichert.'); }}>
                    <option value="de">Deutsch</option>
                    <option value="en">English</option>
                  </select>
                </label>
                <label className="field"><span>{t('Chat-Schriftgröße')}: {s.fontSize} px</span>
                  <input type="range" min={12} max={22} step={0.5} value={s.fontSize} onChange={(e) => void updateSetting({ fontSize: Number(e.target.value) })} />
                </label>
                <label className="field"><span>{t('Blasengröße')}: {s.bubbleSize} %</span>
                  <input type="range" min={50} max={88} step={1} value={s.bubbleSize} onChange={(e) => void updateSetting({ bubbleSize: Number(e.target.value) })} />
                </label>
                <label className="field"><span>{t('Chat-Theme')}</span>
                  <select value={s.chatTheme} onChange={(e) => void updateSetting({ chatTheme: e.target.value })}>
                    {CHAT_THEMES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                  </select>
                </label>
                <div className="field">
                  <span>{t('Eigene Blasenfarbe')}</span>
                  <div className="row-gap">
                    <input type="color" value={/^#[0-9a-fA-F]{6}$/.test(s.bubbleColor) ? s.bubbleColor : '#007aff'} onChange={(e) => void updateSetting({ bubbleColor: e.target.value })} aria-label="Eigene Blasenfarbe" />
                    <code>{s.bubbleColor || 'Standard'}</code>
                    <button className="btn small secondary" onClick={() => void updateSetting({ bubbleColor: '' }, 'Blasenfarbe zurückgesetzt.')}>{t('Zurücksetzen')}</button>
                  </div>
                </div>
                <div className="chat-preview">
                  <div className="bubble">{t('So sehen Nachrichten aus.')}</div>
                  <div className="bubble own">{t('Das ist deine eigene Blase.')}</div>
                </div>
              </div>
            </>
          )}

          {section === 'notifications' && (
            <>
              <h3>{t('Benachrichtigungen')}</h3>
              <div className="settings-card">
                <Toggle checked={s.notificationsEnabled} onChange={(v) => void updateSetting({ notificationsEnabled: v })} label={t('Benachrichtigungen für neue Nachrichten')} />
                <Toggle checked={s.muteMessages} onChange={(v) => void updateSetting({ muteMessages: v })} label={t('Nachrichten stumm (Tray-Schalter)')} />
                <p className="muted small">{t('Eingehende Anrufe bleiben von diesen Schaltern unabhängig: Sie öffnen weiterhin das Anruffenster und läuten maximal 45 Sekunden. Benachrichtigungen zeigen keine Absendernamen, Nummern oder Nachrichteninhalte. Inhalte werden erst nach dem Öffnen entschlüsselt. Bei gesperrtem Vault: keine Benachrichtigungen.')}</p>
                <div className="row-gap">
                  <button className="btn small secondary" onClick={() => void testNotification()}>{t('Test-Benachrichtigung')}</button>
                  <span className="muted small">Status: {boot.notificationsSupported ? 'aktiv (Systemdienst)' : 'vom System nicht unterstützt'}</span>
                </div>
                {notifStatus && <div className="status-line">{notifStatus}</div>}
              </div>
            </>
          )}

          {section === 'calls' && (
            <>
              <h3>{t('Anrufe')}</h3>
              <div className="settings-card">
                <Toggle
                  checked={s.callFullscreen}
                  onChange={(v) => void updateSetting({ callFullscreen: v }, v ? 'Anrufe werden im Vollbild geöffnet.' : 'Anrufe werden im normalen Fenster geöffnet.')}
                  label={t('Anrufe im Vollbild öffnen')}
                />
                <p className="muted small">{t('Standardmäßig öffnen Anrufe in einem normalen Fenster. Eingehende Anrufe erscheinen zuerst als kompakter Hinweis oben rechts; nach dem Annehmen öffnet sich das Anruffenster. Mit dieser Option starten Anrufe direkt im Vollbild.')}</p>
              </div>
            </>
          )}

          {section === 'security' && (
            <>
              <h3>{t('Sicherheit')}</h3>
              <div className="settings-card">
                <Toggle checked={s.watermark} onChange={(v) => void updateSetting({ watermark: v }, 'Wasserzeichen aktualisiert.')} label={t('Wasserzeichen im Chat und in der Bildansicht')} />
                <p className="muted small">{t('Wasserzeichen wird nicht in gesendete Medien eingebrannt. Nachrichten werden immer auf 512-Byte-Buckets gepolstert; Dateien und Sprachnachrichten auf 4-KiB-Buckets (SQF1). Padding ist fest aktiv.')}</p>
              </div>
              <div className="settings-card">
                <strong>{t('Dead-Man\'s-Switch')}</strong>
                <p className="muted small">{t('Prüft die Frist beim Start (vor dem Entsperren) und während der Laufzeit etwa jede Minute. Bei Ablauf werden lokale Daten (Vault, Cache, prefs) gelöscht. Die Frist läuft auch bei beendeter App weiter und greift beim nächsten Start. Kein Server-Wipe. Uhrmanipulation oder manuelles Löschen der Dateien sind nicht abgesichert.')}</p>
                <select value={snapshot.deadman} onChange={(e) => void setDeadman(e.target.value as 'off' | '24h' | '48h' | '7d')}>
                  <option value="off">{t('Aus (Standard)')}</option>
                  <option value="24h">24 Stunden</option>
                  <option value="48h">48 Stunden</option>
                  <option value="7d">7 Tage</option>
                </select>
              </div>
              <div className="settings-card">
                <strong>{t('Panik-Passwort')}</strong>
                <p className="muted small">Wird am Lock-Screen unter „Mit Passwort entsperren“ vor dem Kontopasswort-Wrap geprüft. Ein Treffer löscht lokal still alle Daten und zeigt eine generische Fehlermeldung – ohne Server-Aufruf. Ein in der Web-App gesetztes Panik-Passwort gilt hier nicht. Status: {snapshot.panicSet ? 'gesetzt' : 'nicht gesetzt'}.</p>
                {snapshot.panicSet ? (
                  <>
                    <p className="muted small">Zum Entfernen App-Passcode eingeben — oder ein neues Panik-Passwort setzen (ersetzt das alte):</p>
                    <div className="inline-form">
                      <input type="password" value={panicRemovePasscode} onChange={(e) => setPanicRemovePasscode(e.target.value)} placeholder="App-Passcode" autoComplete="current-password" />
                      <button className="btn small secondary" disabled={busy} onClick={() => void removePanic()}>Panik-Passwort entfernen</button>
                    </div>
                  </>
                ) : null}
                <label className="field"><span>Aktuelles Kontopasswort (zur Bestätigung)</span><input type="password" value={panicAccountPassword} onChange={(e) => setPanicAccountPassword(e.target.value)} autoComplete="current-password" /></label>
                <label className="field"><span>{snapshot.panicSet ? 'Neues Panik-Passwort' : 'Panik-Passwort'} (min. 6 Zeichen, != App-Passcode/Kontopasswort)</span><input type="password" value={panicNew} onChange={(e) => setPanicNew(e.target.value)} autoComplete="new-password" /></label>
                <button className="btn small primary" disabled={busy} onClick={() => void savePanic()}>Panik-Passwort speichern</button>
              </div>
              <div className="settings-card">
                <strong>{t('Schlüssel-Backup')}</strong>
                <p className="muted small">{t('Exportiert nur das bereits mit dem Kontopasswort verschlüsselte encrypted_private_key plus Metadaten (Datei squall-keys-backup-&lt;ID&gt;.json). Kein privates JWK im Klartext, kein Cloud-Upload.')}</p>
                <button className="btn small secondary" onClick={() => void backup()}><Icon name="download" size={14} /> {t('Schlüssel-Backup herunterladen')}</button>
                <p className="muted small">Mit Kontopasswort geschützt; Web-App hat keinen Import.</p>
              </div>
              <div className="settings-card">
                <strong>{t('Einführungstour')}</strong>
                <button className="btn small secondary" onClick={onRestartOnboarding}>{t('Einführungstour erneut starten')}</button>
              </div>
            </>
          )}

          {section === 'admin' && snapshot.profile.is_admin && (
            <>
              <h3>{t('Admin-Dashboard')}</h3>
              <div className="settings-card">
                <p className="muted small">{t('Nur mit Admin-Konto sichtbar. Enthält Statistiken, Einladungscodes, Banner &amp; System, Nutzer und Support-Tickets.')}</p>
                <button className="btn primary" onClick={onOpenAdmin}>{t('Admin-Dashboard öffnen')}</button>
              </div>
            </>
          )}

          {section === 'linux' && (
            <>
              <h3>{t('Linux-Integration')}</h3>
              {snapshot.sandboxDisabled && (
                <div className="sandbox-warning compact" role="alert">
                  <Icon name="alert" size={16} />
                  <span><strong>Chromium-Sandbox ist auf diesem System deaktiviert.</strong> Richte ein AppArmor-Profil <code>squall-appimage</code> für die AppImage ein (siehe README). Kein systemweites Abschalten von AppArmor empfohlen.</span>
                </div>
              )}
              <div className="settings-card">
                <strong>{t('Desktop-Integration & squall://')}</strong>
                <p className="muted small">{t('Installiert eine .desktop-Datei samt Icons in ~/.local/share/applications bzw. ~/.local/share/icons und registriert das Schema squall:// (ohne Root). Wird die AppImage verschoben oder umbenannt, Integration erneut ausführen. Entfernen löscht nur die von dieser App geschriebenen Dateien.')}</p>
                <div className="row-gap">
                  <button className="btn small primary" disabled={!snapshot.packaged} onClick={() => void desktopIntegration('install')}>{snapshot.desktopIntegration ? t('Desktop-Integration aktualisieren') : t('Desktop-Integration einrichten')}</button>
                  {snapshot.desktopIntegration && <button className="btn small secondary" onClick={() => void desktopIntegration('remove')}>{t('Entfernen')}</button>}
                </div>
                {!snapshot.packaged && <p className="muted small">Nur in der paketierten AppImage verfügbar.</p>}
                <p className="muted small">Unterstützte Links: squall://chat/&lt;Nummer|Nutzername&gt;, squall://action/new-chat, squall://action/settings, squall://action/support, squall://admin/dashboard.</p>
              </div>
              <div className="settings-card">
                <strong>{t('App-Informationen')}</strong>
                <div className="kv-row"><span>{t('Version')}</span><code>{snapshot.version}</code></div>
                <div className="kv-row"><span>{t('Plattform')}</span><code>{snapshot.platform}</code></div>
                <div className="kv-row"><span>{t('Paketiert (AppImage)')}</span><code>{snapshot.packaged ? 'ja' : 'nein (Dev)'}</code></div>
                <div className="kv-row"><span>{t('Sandbox')}</span><code>{snapshot.sandboxDisabled ? 'deaktiviert' : 'aktiv'}</code></div>
                <div className="kv-row"><span>Benachrichtigungen</span><code>{boot.notificationsSupported ? 'unterstützt' : 'nicht unterstützt'}</code></div>
                <p className="muted small">{t('Kein automatisches Update: Neue Version = neue AppImage. Keine Telemetrie, kein Crash-Reporting, keine Cloud-Syncs. Systemabhängigkeiten (Grafik, Audio, Kamera, Benachrichtigungen, Tray/StatusNotifier, Secret Service) kommen vom System.')}</p>
              </div>
            </>
          )}

          {section === 'account' && (
            <>
              <h3>{t('Konto')}</h3>
              <div className="settings-card">
                <strong>{snapshot.user.username}</strong>
                <div className="muted small">Haupt-ID: {snapshot.user.main_number}</div>
                <div className="row-gap wrap">
                  <button className="btn small secondary" onClick={() => void window.squall.lock()}><Icon name="lock" size={14} /> {t('Jetzt sperren')}</button>
                  <button className="btn small secondary" onClick={() => { if (window.confirm('Abmelden? Lokaler Vault, Cache und Einstellungen werden gelöscht.')) void window.squall.logout(); }}><Icon name="logout" size={14} /> {t('Abmelden')}</button>
                  <button className="btn small danger" onClick={() => { if (window.confirm('Notfall-Sperre: Anruf beenden, Schlüssel/Token löschen und alle lokalen Daten löschen?')) void window.squall.emergencyLock(); }}>{t('Notfall-Sperre')}</button>
                  <button className="btn small secondary" onClick={() => void onSwitchAccount()}>{t('Konto wechseln')}</button>
                </div>
                <p className="muted small">{t('Abmelden/Notfall-Sperre löscht lokale Daten; das JWT bleibt serverseitig bis zum Ablauf gültig (kein Server-Logout-Endpunkt). Die gespeicherte Kennung bleibt zur Anzeige erhalten; „Konto wechseln“ löscht sie.')}</p>
              </div>
              <div className="settings-card">
                <strong>{t('Konto deaktivieren')}</strong>
                <p className="muted small">{t('Deaktiviert das Konto auf dem Server und meldet lokal ab. Kein sofortiges Löschen.')}</p>
                <button className="btn small secondary" onClick={() => void deactivate()}>{t('Konto deaktivieren')}</button>
              </div>
              <div className="settings-card">
                <strong>{t('Konto unwiderruflich löschen')}</strong>
                <p className="muted small">{t('Entfernt D1-Daten des Kontos. R2-Dateien bleiben serverseitig bestehen. Zur Bestätigung eigenen Nutzernamen eingeben:')} <code>{snapshot.user.username}</code></p>
                <div className="inline-form">
                  <input value={deleteConfirm} onChange={(e) => setDeleteConfirm(e.target.value)} placeholder={snapshot.user.username} />
                  <button className="btn small danger" disabled={deleteConfirm !== snapshot.user.username} onClick={() => void deleteAccount()}>{t('Konto löschen')}</button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Support panel
// ---------------------------------------------------------------------------

const CATEGORIES: Array<{ value: string; label: string }> = [
  { value: 'Allgemein', label: 'Allgemein' },
  { value: 'Konto', label: 'Konto & Login' },
  { value: 'Sicherheit', label: 'Sicherheit & Datenschutz' },
  { value: 'Technisches Problem', label: 'Technisches Problem' },
  { value: 'Sonstiges', label: 'Sonstiges' }
];

function ticketStatusLabel(status?: string): string {
  if (status === 'in_progress') return 'In Bearbeitung';
  if (status === 'resolved') return 'Gelöst';
  return 'Offen';
}

function ticketKey(ticket: SupportTicket): string {
  return String(ticket.id || ticket.ticket_ref || ticket.created_at || 'ticket');
}

export function SupportPanel({ snapshot, showToast, refreshSnapshot, onBack }: {
  snapshot: AppSnapshot;
  showToast: (m: string, e?: boolean) => void;
  refreshSnapshot: () => Promise<void>;
  onBack: () => void;
}) {
  const [tickets, setTickets] = useState<SupportTicket[]>(snapshot.supportTickets || []);
  const [subject, setSubject] = useState('');
  const [category, setCategory] = useState('Allgemein');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);

  const loadTickets = useCallback(async () => {
    try {
      const res = await window.squall.getSupportTickets();
      if (res.ok && res.tickets) setTickets(res.tickets);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => { void loadTickets(); }, [loadTickets]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subject.trim()) { setError('Bitte einen Betreff eingeben.'); return; }
    if (subject.length > 120) { setError('Betreff darf maximal 120 Zeichen lang sein.'); return; }
    if (!message.trim()) { setError('Bitte eine Nachricht eingeben.'); return; }
    if (message.length > 5000) { setError('Nachricht darf maximal 5000 Zeichen lang sein.'); return; }
    setBusy(true); setError('');
    try {
      const res = await window.squall.createSupportTicket({ subject: subject.trim(), category, message: message.trim() });
      if (!res.ok) { setError(res.error || 'Ticket konnte nicht gesendet werden.'); return; }
      setSubject(''); setCategory('Allgemein'); setMessage('');
      setSent(true);
      showToast('Ticket gesendet.');
      await loadTickets();
      await refreshSnapshot();
    } finally { setBusy(false); }
  };

  return (
    <div className="chat-view support-panel">
      <header className="chat-header">
        <button className="icon-btn back-btn" onClick={onBack} aria-label={t('Zurück')}><Icon name="back" /></button>
        <div className="avatar support-avatar"><Icon name="info" size={20} /></div>
        <div className="chat-title">
          <strong>{t('Offizieller Support')}</strong>
          <span className="muted small">{t('Ticket-Inhalte werden an den Support-Public-Key (Profil 11111111) Ende-zu-Ende verschlüsselt, sofern verfügbar.')}</span>
        </div>
      </header>
      <div className="chat-messages support-content">
        <div className="support-grid">
          <form className="settings-card" onSubmit={submit}>
            <h3>{t('Ticket erstellen')}</h3>
            <p className="muted small">{t('Das Systemkonto 11111111 ist kein Chatpartner. Antworten eines Admins erscheinen als normale Ende-zu-Ende-verschlüsselte Direktnachricht von seinem Konto.')} {t('Ticket-Inhalte werden an den Support-Public-Key (Profil 11111111) Ende-zu-Ende verschlüsselt, sofern verfügbar.')}</p>
            <label className="field"><span>{t('Betreff (max. 120)')}</span><input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={120} disabled={busy} /></label>
            <label className="field"><span>{t('Kategorie')}</span>
              <select value={category} onChange={(e) => setCategory(e.target.value)} disabled={busy}>
                {CATEGORIES.map((c) => <option key={c.value} value={c.value}>{t(c.label)}</option>)}
              </select>
            </label>
            <label className="field"><span>{t('Nachricht (max. 5000)')}</span><textarea rows={5} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={5000} disabled={busy} /></label>
            {error && <div className="status-line error">{error}</div>}
            {sent && <div className="ok-line"><Icon name="check" size={16} /> {t('Ticket gesendet')}</div>}
            <button className="btn primary" type="submit" disabled={busy}>{busy ? t('Wird gesendet…') : t('Ticket senden')}</button>
          </form>
          <div className="settings-card">
            <div className="row-between">
              <h3>{t('Meine Tickets')}</h3>
              <button className="btn small secondary" onClick={() => void loadTickets()}>{t('Aktualisieren')}</button>
            </div>
            {tickets.length === 0 && <div className="muted small">{t('Noch keine Tickets.')}</div>}
            <div className="ticket-list">
              {tickets.map((ticket) => (
                <div key={ticketKey(ticket)} className="ticket-row">
                  <div className="row-between">
                    <strong>{ticket.subject || 'Ticket'}</strong>
                    <span className="row-gap">
                      {ticket.encrypted && <span className="badge">{t('Verschlüsselt (E2EE)')}</span>}
                      <span className={`badge ${(ticket.status || ticket.ticket_status) === 'resolved' ? 'badge-ok' : (ticket.status || ticket.ticket_status) === 'in_progress' ? 'badge-warn' : ''}`}>{ticketStatusLabel(ticket.status || ticket.ticket_status)}</span>
                    </span>
                  </div>
                  {ticket.encrypted && !ticket.message ? (
                    <div className="muted small">{t('Verschlüsseltes Ticket – Inhalt nur mit Support-Schlüssel lesbar.')}</div>
                  ) : (
                    ticket.message && <div className="muted small">{ticket.message}</div>
                  )}
                  <div className="muted small">{ticket.ticket_ref || ticket.id ? `Referenz: ${ticket.ticket_ref || ticket.id} • ` : ''}{ticket.category ? `${ticket.category} • ` : ''}{ticket.created_at ? formatDateTime(Date.parse(ticket.created_at)) : ''}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Admin dashboard
// ---------------------------------------------------------------------------

export function AdminPanel({ snapshot, showToast, reloadTick, onClose }: {
  snapshot: AppSnapshot;
  showToast: (m: string, e?: boolean) => void;
  reloadTick: number;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'stats' | 'invites' | 'settings' | 'users' | 'tickets'>('stats');
  const [stats, setStats] = useState<Record<string, number> | null>(null);
  const [invites, setInvites] = useState<Array<Record<string, unknown>>>([]);
  const [users, setUsers] = useState<Array<Record<string, unknown>>>([]);
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [userSearch, setUserSearch] = useState('');
  const [newInviteMax, setNewInviteMax] = useState(1);
  const [newInviteCode, setNewInviteCode] = useState('');
  const [requireInvite, setRequireInvite] = useState(false);
  const [maintenanceEnabled, setMaintenanceEnabled] = useState(false);
  const [maintenanceMessage, setMaintenanceMessage] = useState('Plattform befindet sich derzeit im Wartungsmodus.');
  const [bannerEnabled, setBannerEnabled] = useState(false);
  const [bannerText, setBannerText] = useState('');
  const [bannerType, setBannerType] = useState<'info' | 'warning' | 'beta'>('info');
  const [bannerLocation, setBannerLocation] = useState<'home' | 'global'>('home');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});

  const loadSettings = useCallback(async () => {
    const res = await window.squall.adminGetSettings();
    if (!res.ok || !res.data) return;
    for (const item of res.data) {
      const v = item.value as Record<string, unknown> | undefined;
      if (item.key === 'require_invite_code') setRequireInvite(!!(v && v.enabled));
      if (item.key === 'maintenance_mode' && v) {
        setMaintenanceEnabled(!!v.enabled);
        setMaintenanceMessage(String(v.message || 'Plattform befindet sich derzeit im Wartungsmodus.'));
      }
      if (item.key === 'banner_config' && v) {
        setBannerEnabled(!!v.enabled);
        setBannerText(String(v.text || ''));
        setBannerType((v.type as 'info' | 'warning' | 'beta') || 'info');
        setBannerLocation((v.location as 'home' | 'global') || 'home');
      }
    }
  }, []);

  const loadTab = useCallback(async () => {
    setLoading(true); setError('');
    try {
      if (tab === 'stats') {
        const res = await window.squall.adminStats();
        if (res.ok && res.data) setStats(res.data); else setError(res.error || 'Statistiken konnten nicht geladen werden.');
      } else if (tab === 'invites') {
        const res = await window.squall.adminInvites();
        if (res.ok && res.data) setInvites(res.data); else setError(res.error || 'Einladungscodes konnten nicht geladen werden.');
      } else if (tab === 'users') {
        const res = await window.squall.adminUsers();
        if (res.ok && res.data) setUsers(res.data); else setError(res.error || 'Nutzer konnten nicht geladen werden.');
      } else if (tab === 'tickets') {
        const res = await window.squall.adminSupportTickets();
        if (res.ok && res.data) setTickets(res.data); else setError(res.error || 'Tickets konnten nicht geladen werden.');
      } else if (tab === 'settings') {
        await loadSettings();
      }
    } catch {
      setError('Daten konnten nicht geladen werden.');
    } finally { setLoading(false); }
  }, [tab, loadSettings]);

  useEffect(() => { void loadTab(); }, [loadTab, reloadTick]);

  const saveSetting = async (key: string, value: unknown, okMsg: string) => {
    setBusy(true); setError('');
    try {
      const res = await window.squall.adminSaveSetting(key, value);
      if (res.ok) showToast(okMsg); else setError(res.error || 'Einstellung konnte nicht gespeichert werden.');
    } finally { setBusy(false); }
  };

  const toggleRequireInvite = async (checked: boolean) => {
    if (!window.confirm(`Einladungspflicht wirklich ${checked ? 'aktivieren' : 'deaktivieren'}?`)) return;
    await saveSetting('require_invite_code', { enabled: checked }, checked ? 'Einladungspflicht aktiviert.' : 'Einladungspflicht deaktiviert.');
    setRequireInvite(checked);
  };

  const toggleMaintenance = async (checked: boolean) => {
    if (!window.confirm(`Wartungsmodus wirklich ${checked ? 'aktivieren' : 'deaktivieren'}? Im Wartungsmodus können sich nur Admins anmelden.`)) return;
    await saveSetting('maintenance_mode', { enabled: checked, message: maintenanceMessage.trim() || 'Plattform befindet sich derzeit im Wartungsmodus.' }, checked ? 'Wartungsmodus aktiviert.' : 'Wartungsmodus deaktiviert.');
    setMaintenanceEnabled(checked);
  };

  const saveBanner = async () => {
    if (bannerText.length > 500) { showToast('Bannertext ist zu lang.', true); return; }
    await saveSetting('banner_config', { enabled: bannerEnabled, text: bannerText, type: bannerType, location: bannerLocation }, 'Banner gespeichert.');
  };

  const createInvite = async () => {
    if (newInviteMax < 1 || newInviteMax > 10000) { showToast('max_uses muss zwischen 1 und 10000 liegen.', true); return; }
    setBusy(true);
    try {
      const res = await window.squall.adminCreateInvite(newInviteMax, newInviteCode.trim() || undefined);
      if (res.ok) { showToast('Einladungscode erstellt.'); setNewInviteCode(''); setNewInviteMax(1); await loadTab(); }
      else showToast(res.error || 'Code konnte nicht erstellt werden.', true);
    } finally { setBusy(false); }
  };

  const deleteInvite = async (code: string) => {
    if (!window.confirm(`Einladungscode ${code} löschen?`)) return;
    const res = await window.squall.adminDeleteInvite(code);
    if (res.ok) { showToast('Einladungscode gelöscht.'); await loadTab(); }
    else showToast(res.error || 'Code konnte nicht gelöscht werden.', true);
  };

  const toggleFreeze = async (userId: string, current: boolean, username: string) => {
    if (current && !window.confirm(`Nutzer ${username} einfrieren?`)) return;
    const res = await window.squall.adminToggleFreeze(userId, !current);
    if (res.ok) { showToast(current ? 'Nutzer freigegeben.' : 'Nutzer eingefroren.'); await loadTab(); }
    else showToast(res.error || 'Aktion fehlgeschlagen.', true);
  };

  const updateTicket = async (ticket: SupportTicket, status: 'open' | 'in_progress' | 'resolved', withReply: boolean) => {
    const key = ticketKey(ticket);
    const reply = withReply ? (replyDrafts[key] || '').trim() : undefined;
    if (withReply) {
      if (!reply) { showToast('Bitte eine Antwort eingeben.', true); return; }
      if (!window.confirm('Hinweis: reply_message erzeugt nur einen Push (für Linux-Nutzer wirkungslos). Die eigentliche Antwort schreibst du danach als normale E2EE-Direktnachricht aus deinem Admin-Konto. Fortfahren?')) return;
    }
    if (!ticket.id && !ticket.ticket_ref) { showToast('Ticket-Referenz fehlt.', true); return; }
    const target = ticket.id ? { ticketId: ticket.id } : { ticketRef: ticket.ticket_ref };
    const res = await window.squall.adminUpdateTicket({ ...target, status, ...(reply ? { replyMessage: reply } : {}) });
    if (!res.ok) { showToast(res.error || 'Ticket konnte nicht aktualisiert werden.', true); return; }
    showToast('Ticket aktualisiert.');
    await loadTab();
  };

  const filteredUsers = users.filter((u) => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return true;
    return String(u.username || '').toLowerCase().includes(q) || String(u.main_number || '').includes(q);
  });

  const formatStat = (value: number | undefined): string => {
    if (value === undefined) return '–';
    return value.toLocaleString('de-DE');
  };

  return (
    <Modal title="Admin-Dashboard" onClose={onClose} width={900}>
      {!snapshot.profile.is_admin ? (
        <div className="status-line error">Zugriff verweigert. Admin-Rechte erforderlich.</div>
      ) : (
        <>
          <div className="tabs-row" role="tablist">
            {([['stats', 'Statistiken'], ['invites', 'Einladungscodes'], ['settings', 'Banner & System'], ['users', 'Nutzer'], ['tickets', 'Support-Tickets']] as const).map(([key, label]) => (
              <button key={key} role="tab" aria-selected={tab === key} className={`tab-btn ${tab === key ? 'active' : ''}`} onClick={() => { setTab(key); setError(''); }}>{label}</button>
            ))}
          </div>
          {loading && <div className="status-line">Wird geladen…</div>}
          {error && <div className="status-line error">{error}</div>}

          {tab === 'stats' && (
            <div className="admin-stats">
              {stats ? (
                <>
                  <div className="stat-card"><span className="muted small">Aktive Nutzer</span><strong>{formatStat(stats.activeUsers)}</strong></div>
                  <div className="stat-card"><span className="muted small">Burner-Nummern</span><strong>{formatStat(stats.burnerNumbers)}</strong></div>
                  <div className="stat-card"><span className="muted small">Nachrichten</span><strong>{formatStat(stats.messageCount)}</strong></div>
                  <div className="stat-card"><span className="muted small">Speicherobjekte</span><strong>{formatStat(stats.storageCount)}</strong></div>
                  <div className="stat-card"><span className="muted small">Speichergröße</span><strong>{formatBytes(stats.storageSizeBytes || 0)}</strong></div>
                </>
              ) : <div className="muted small">Keine Statistikdaten.</div>}
            </div>
          )}

          {tab === 'invites' && (
            <div className="settings-card">
              <div className="inline-form">
                <label className="field small-field"><span>max_uses</span><input type="number" min={1} max={10000} value={newInviteMax} onChange={(e) => setNewInviteMax(Number(e.target.value))} /></label>
                <label className="field small-field"><span>Eigener Code (optional)</span><input value={newInviteCode} onChange={(e) => setNewInviteCode(e.target.value)} maxLength={64} placeholder="wird sonst generiert" /></label>
                <button className="btn primary" disabled={busy} onClick={() => void createInvite()}>Code erstellen</button>
              </div>
              <div className="card-scroll">
                {invites.length === 0 && <div className="muted small">Keine Einladungscodes.</div>}
                {invites.map((inv) => {
                  const code = String(inv.code || '');
                  return (
                    <div key={code} className="admin-row">
                      <div>
                        <code>{code}</code>
                        <div className="muted small">Verbrauch: {String(inv.used_count ?? inv.uses ?? 0)} / {String(inv.max_uses ?? '∞')} {inv.is_active === 0 ? '• inaktiv' : ''}</div>
                      </div>
                      <div className="row-gap">
                        <button className="btn small secondary" onClick={() => { void window.squall.copyText(code); showToast('Code kopiert.'); }}>Kopieren</button>
                        <button className="btn small danger" onClick={() => void deleteInvite(code)}>Löschen</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'settings' && (
            <>
              <div className="settings-card">
                <strong>Einladungspflicht</strong>
                <Toggle checked={requireInvite} onChange={(v) => void toggleRequireInvite(v)} label="Registrierung nur mit Einladungscode" />
              </div>
              <div className="settings-card">
                <strong>Wartungsmodus</strong>
                <Toggle checked={maintenanceEnabled} onChange={(v) => void toggleMaintenance(v)} label="Wartungsmodus aktiv" />
                <label className="field"><span>Wartungsmeldung</span><input value={maintenanceMessage} onChange={(e) => setMaintenanceMessage(e.target.value)} maxLength={300} /></label>
                <button className="btn small secondary" disabled={busy} onClick={() => void saveSetting('maintenance_mode', { enabled: maintenanceEnabled, message: maintenanceMessage.trim() || 'Plattform befindet sich derzeit im Wartungsmodus.' }, 'Wartungsmodus gespeichert.')}>Meldung speichern</button>
              </div>
              <div className="settings-card">
                <strong>Banner</strong>
                <Toggle checked={bannerEnabled} onChange={setBannerEnabled} label="Banner anzeigen" />
                <label className="field"><span>Text</span><textarea rows={2} value={bannerText} onChange={(e) => setBannerText(e.target.value)} maxLength={500} /></label>
                <div className="row-gap wrap">
                  <label className="field half"><span>Typ</span>
                    <select value={bannerType} onChange={(e) => setBannerType(e.target.value as 'info' | 'warning' | 'beta')}>
                      <option value="info">Info</option>
                      <option value="warning">Warnung</option>
                      <option value="beta">Beta</option>
                    </select>
                  </label>
                  <label className="field half"><span>Ort</span>
                    <select value={bannerLocation} onChange={(e) => setBannerLocation(e.target.value as 'home' | 'global')}>
                      <option value="home">Startseite</option>
                      <option value="global">Überall</option>
                    </select>
                  </label>
                </div>
                {bannerEnabled && bannerText.trim() && <div className={`banner banner-${bannerType}`}>{bannerText}</div>}
                <button className="btn small primary" disabled={busy} onClick={() => void saveBanner()}>Banner speichern</button>
              </div>
            </>
          )}

          {tab === 'users' && (
            <div className="settings-card">
              <div className="inline-form">
                <input value={userSearch} onChange={(e) => setUserSearch(e.target.value)} placeholder="Nutzer nach Name oder ID suchen…" />
              </div>
              <div className="card-scroll">
                {filteredUsers.length === 0 && <div className="muted small">Keine Nutzer gefunden.</div>}
                {filteredUsers.map((u) => {
                  const id = String(u.id || '');
                  const username = String(u.username || '');
                  const mainNumber = String(u.main_number || '');
                  const disabled = !!u.is_disabled;
                  const self = id === snapshot.user.id;
                  return (
                    <div key={id || username} className="admin-row">
                      <div>
                        <strong>{username}</strong> {!!u.is_admin && <span className="badge">Admin</span>} {disabled && <span className="badge badge-danger">Eingefroren</span>} {self && <span className="badge badge-ok">Du</span>}
                        <div className="muted small">ID: {mainNumber} • {u.created_at ? formatDateTime(Date.parse(String(u.created_at))) : ''}</div>
                      </div>
                      <button className="btn small secondary" disabled={self} onClick={() => void toggleFreeze(id, disabled, username)}>{disabled ? 'Freigeben' : 'Einfrieren'}</button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'tickets' && (
            <div className="card-scroll">
              {tickets.length === 0 && <div className="muted small">Keine Support-Tickets.</div>}
              {tickets.map((ticket) => {
                const status = (ticket.status || ticket.ticket_status || 'open') as 'open' | 'in_progress' | 'resolved';
                const key = ticketKey(ticket);
                return (
                  <div key={key} className="ticket-row">
                    <div className="row-between">
                      <strong>{ticket.encrypted ? 'Ticket' : ticket.subject || 'Ticket'}</strong>
                      <span className="row-gap">
                        {ticket.encrypted && <span className="badge">{t('Verschlüsselt (E2EE)')}</span>}
                        <span className={`badge ${status === 'resolved' ? 'badge-ok' : status === 'in_progress' ? 'badge-warn' : ''}`}>{ticketStatusLabel(status)}</span>
                      </span>
                    </div>
                    <div className="muted small">Ticket-Referenz: {ticket.ticket_ref || ticket.id || '–'} • {ticket.category || ''} • {ticket.created_at ? formatDateTime(Date.parse(ticket.created_at)) : ''}</div>
                    {ticket.encrypted ? (
                      <div className="muted small">{t('Verschlüsseltes Ticket – Inhalt nur mit Support-Schlüssel lesbar.')}</div>
                    ) : (
                      ticket.message && <div className="ticket-message">{ticket.message}</div>
                    )}
                    <div className="row-gap wrap">
                      <select value={status} onChange={(e) => void updateTicket(ticket, e.target.value as 'open' | 'in_progress' | 'resolved', false)}>
                        <option value="open">Offen</option>
                        <option value="in_progress">In Bearbeitung</option>
                        <option value="resolved">Gelöst</option>
                      </select>
                      <input value={replyDrafts[key] || ''} onChange={(e) => setReplyDrafts((d) => ({ ...d, [key]: e.target.value }))} placeholder="reply_message (nur Push, keine Nachricht)" />
                      <button className="btn small secondary" onClick={() => void updateTicket(ticket, status, true)}>Antwort-Push senden</button>
                    </div>
                    <p className="muted small">Antworten erfolgen als normale E2EE-Direktnachricht aus deinem Admin-Konto. Ticket-Referenzen ersetzen die Nutzernummer; verschlüsselte Ticket-Inhalte sind hier nicht sichtbar.</p>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
