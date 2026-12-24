import React, { useEffect, useMemo, useState } from 'react';
import type { AppSnapshot, BootstrapState, PublicSettings } from '../../shared/types';
import { Icon } from './ui';

const DOCS_URL = 'https://docs.arien-dev.de';
const IMPRESSUM_URL = 'https://squall.arien-dev.de/public/impressum';
const DATENSCHUTZ_URL = 'https://squall.arien-dev.de/public/datenschutz';
const AGB_URL = 'https://squall.arien-dev.de/public/agb';

function Brand() {
  return (
    <div className="brand">
      <img src="/logo-light.svg" alt="" width={38} height={38} />
      <span className="brand-title">SQUALL</span>
    </div>
  );
}

function LegalLinks() {
  const open = (url: string) => { void window.squall.openExternal(url); };
  return (
    <div className="auth-legal">
      <button className="link-btn" onClick={() => open(DOCS_URL)}>Dokumentation & Hilfe</button>
      <button className="link-btn" onClick={() => open(IMPRESSUM_URL)}>Impressum</button>
      <button className="link-btn" onClick={() => open(DATENSCHUTZ_URL)}>Datenschutz</button>
      <button className="link-btn" onClick={() => open(AGB_URL)}>AGB</button>
    </div>
  );
}

export function Banner({ settings }: { settings: PublicSettings | null }) {
  if (!settings) return null;
  const b = settings.banner_config;
  if (!b.enabled || !b.text.trim()) return null;
  return <div className={`banner banner-${b.type}`} role="status">{b.text}</div>;
}

export function SandboxWarning({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div className="sandbox-warning" role="alert">
      <Icon name="alert" size={18} />
      <div>
        <strong>Chromium-Sandbox ist auf diesem System deaktiviert</strong>
        <span>
          Das System erlaubt keine unprivilegierten User-Namespaces (z. B. Ubuntu 24.04+ mit AppArmor). Richte ein AppArmor-Profil
          <code> squall-appimage </code> für die AppImage ein (siehe README). Die App funktioniert, ist aber weniger isoliert.
        </span>
      </div>
    </div>
  );
}

export function AuthView({ boot, onNeedsPasscode, refreshBoot }: { boot: BootstrapState; onNeedsPasscode: (source: 'login' | 'register') => void; refreshBoot: () => Promise<void> }) {
  const [tab, setTab] = useState<'login' | 'register'>('login');
  const [identifier, setIdentifier] = useState(boot.savedIdentifier || '');
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [inviteVerified, setInviteVerified] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const settings = boot.publicSettings;
  const maintenance = !!settings?.maintenance_mode?.enabled;
  const requireInvite = !!settings?.require_invite_code;

  useEffect(() => { setIdentifier(boot.savedIdentifier || ''); }, [boot.savedIdentifier]);

  const handleVerifyInvite = async () => {
    if (!inviteCode.trim()) { setStatus('Bitte Einladungscode eingeben.'); return; }
    const res = await window.squall.verifyInvite(inviteCode.trim());
    if (res.valid) { setInviteVerified(true); setStatus(''); }
    else setStatus(res.error || 'Ungültiger Einladungscode.');
  };

  const handleLogin = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!identifier.trim() || !password) { setStatus('Bitte Nutzername/ID und Passwort eingeben.'); return; }
    setBusy(true);
    setStatus('Anmeldung läuft…');
    try {
      const res = await window.squall.login(identifier.trim(), password);
      if (!res.ok) { setStatus(res.error || 'Anmeldung fehlgeschlagen.'); return; }
      setStatus('');
      onNeedsPasscode('login');
    } catch {
      setStatus('Anmeldung fehlgeschlagen. Bitte erneut versuchen.');
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (requireInvite && !inviteVerified) { setStatus('Bitte zuerst den Einladungscode prüfen.'); return; }
    if (username.trim().length < 3 || username.trim().length > 30 || !/^[A-Za-z0-9_.-]+$/.test(username.trim())) {
      setStatus('Nutzername muss 3 bis 30 Zeichen lang sein (erlaubt: Buchstaben, Zahlen, _ . -).');
      return;
    }
    if (!regPassword) { setStatus('Bitte ein Passwort eingeben.'); return; }
    setBusy(true);
    setStatus('Konto wird erstellt…');
    try {
      const res = await window.squall.register(username.trim(), regPassword, inviteCode.trim() || undefined);
      if (!res.ok) { setStatus(res.error || 'Registrierung fehlgeschlagen.'); return; }
      setStatus('');
      onNeedsPasscode('register');
    } catch {
      setStatus('Registrierung fehlgeschlagen. Bitte erneut versuchen.');
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchAccount = async () => {
    const res = await window.squall.switchAccount();
    if (res.ok) {
      setIdentifier('');
      setPassword('');
      setStatus('');
      await refreshBoot();
    }
  };

  const banner = useMemo(() => <Banner settings={settings} />, [settings]);

  return (
    <div className="auth-layout">
      <div className="auth-intro">
        <Brand />
        <h1 className="auth-title">Sicher chatten.<br />Ohne Spuren.</h1>
        <p className="auth-lead">Ende-zu-Ende verschlüsselt – ohne E-Mail, Telefonnummer oder Werbe-Tracking.</p>
        <ul className="auth-points">
          <li><span className="auth-point-icon"><Icon name="lock" /></span><div><strong>Ende-zu-Ende verschlüsselt</strong><small>Nachrichten und Dateien bleiben nur bei dir und deinem Gegenüber.</small></div></li>
          <li><span className="auth-point-icon"><Icon name="eye-off" /></span><div><strong>Anonyme 8-stellige ID</strong><small>Keine E-Mail, keine Telefonnummer, keine Spur.</small></div></li>
          <li><span className="auth-point-icon"><Icon name="clock" /></span><div><strong>Deine Chats bleiben</strong><small>Standardmäßig dauerhaft gespeichert – Aufbewahrung pro Chat einstellbar, jederzeit löschbar.</small></div></li>
        </ul>
        <LegalLinks />
      </div>
      <div className="auth-card card">
        <SandboxWarning visible={boot.sandboxDisabled} />
        {banner}
        {maintenance && (
          <div className="maintenance-box" role="alert">
            <strong>Wartungsmodus</strong>
            <span>{settings?.maintenance_mode?.message || 'Die Plattform befindet sich derzeit im Wartungsmodus.'}</span>
            <small>Nur Administratoren können sich anmelden.</small>
          </div>
        )}
        <div className="auth-tabs" role="tablist">
          <button className={`auth-tab ${tab === 'login' ? 'active' : ''}`} onClick={() => { setTab('login'); setStatus(''); }} role="tab" aria-selected={tab === 'login'}>Anmelden</button>
          <button className={`auth-tab ${tab === 'register' ? 'active' : ''}`} onClick={() => { setTab('register'); setStatus(''); }} role="tab" aria-selected={tab === 'register'}>Registrieren</button>
        </div>
        {tab === 'login' ? (
          <form className="auth-form" onSubmit={handleLogin}>
            {boot.savedIdentifier && (
              <div className="saved-login-banner">
                <div><span>Gespeicherte Kennung</span><strong>{boot.savedIdentifier}</strong></div>
                <button type="button" className="link-btn" onClick={() => void handleSwitchAccount()}>Konto wechseln</button>
              </div>
            )}
            <label className="field">
              <span>Nutzername oder 8-stellige ID</span>
              <input value={identifier} onChange={(e) => setIdentifier(e.target.value)} placeholder="z. B. cyber_alex oder 83920194" autoComplete="username" />
            </label>
            <label className="field">
              <span>Passwort</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Dein Passwort…" autoComplete="current-password" />
            </label>
            <button type="submit" className="btn primary" disabled={busy}>{busy ? 'Anmeldung läuft…' : 'Anmelden'}</button>
            <p className="hint-text">Die Anmeldung bleibt auf diesem Gerät verschlüsselt gespeichert. Beim Start entsperrst du sie mit deinem App-Passcode. Passkeys sind nur in der Web-App unter squall.arien-dev.de verfügbar.</p>
            {status && <div className="status-line" role="status">{status}</div>}
          </form>
        ) : (
          <form className="auth-form" onSubmit={handleRegister}>
            {maintenance ? (
              <div className="status-line">Registrierungen sind im Wartungsmodus deaktiviert.</div>
            ) : (
              <>
                <label className="field">
                  <span>Nutzername</span>
                  <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="z. B. cyber_alex" autoComplete="username" />
                </label>
                <label className="field">
                  <span>Passwort</span>
                  <input type="password" value={regPassword} onChange={(e) => setRegPassword(e.target.value)} placeholder="Passwort wählen" autoComplete="new-password" />
                </label>
                {requireInvite ? (
                  inviteVerified ? (
                    <div className="ok-line"><Icon name="check" size={16} /> Einladungscode akzeptiert</div>
                  ) : (
                    <div className="invite-row">
                      <label className="field">
                        <span>Einladungscode</span>
                        <input value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} placeholder="z. B. SQUALL-X7K2M9" autoComplete="off" />
                      </label>
                      <button type="button" className="btn secondary" onClick={() => void handleVerifyInvite()}>Code prüfen</button>
                    </div>
                  )
                ) : (
                  <label className="field">
                    <span>Einladungscode (optional)</span>
                    <input value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} placeholder="Falls vorhanden" autoComplete="off" />
                  </label>
                )}
                <p className="hint-text">Deine 8-stellige Haupt-ID wird zufällig erzeugt. Ein E2EE-Schlüsselpaar wird lokal generiert; der private Schlüssel wird mit deinem Kontopasswort verschlüsselt hochgeladen.</p>
                <button type="submit" className="btn primary" disabled={busy || (requireInvite && !inviteVerified)}>{busy ? 'Konto wird erstellt…' : 'Konto erstellen'}</button>
              </>
            )}
            {status && <div className="status-line" role="status">{status}</div>}
          </form>
        )}
      </div>
    </div>
  );
}

export function PasscodeSetupView({ boot, onDone, showOnboardingAfter, showToast }: {
  boot: BootstrapState;
  onDone: (snapshot: AppSnapshot, showOnboarding: boolean) => void;
  showOnboardingAfter: boolean;
  showToast: (msg: string, error?: boolean) => void;
}) {
  const [passcode, setPasscode] = useState('');
  const [repeat, setRepeat] = useState('');
  const [keyring, setKeyring] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (passcode.length < 8) { setError('Der App-Passcode muss mindestens 8 Zeichen lang sein (Passphrase empfohlen).'); return; }
    if (passcode !== repeat) { setError('Die Eingaben stimmen nicht überein.'); return; }
    setBusy(true);
    setError('');
    try {
      const res = await window.squall.setupPasscode(passcode, keyring && boot.keyringAvailable);
      if (!res.ok || !res.snapshot) { setError(res.error || 'Passcode konnte nicht eingerichtet werden.'); return; }
      showToast('App-Passcode eingerichtet. Vault ist verschlüsselt.');
      onDone(res.snapshot, showOnboardingAfter);
    } catch {
      setError('Passcode konnte nicht eingerichtet werden.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center-screen">
      <div className="card narrow-card">
        <Brand />
        <h2>App-Passcode einrichten</h2>
        <p className="muted">Dein Vault wird mit einem 256-Bit-Schlüssel verschlüsselt. Der Passcode schützt diesen Schlüssel und ist Pflicht.</p>
        <form className="auth-form" onSubmit={submit}>
          <label className="field"><span>App-Passcode (mindestens 8 Zeichen)</span><input type="password" value={passcode} onChange={(e) => setPasscode(e.target.value)} autoFocus autoComplete="new-password" /></label>
          <label className="field"><span>Passcode wiederholen</span><input type="password" value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" /></label>
          {boot.keyringAvailable ? (
            <label className="checkbox-row">
              <input type="checkbox" checked={keyring} onChange={(e) => setKeyring(e.target.checked)} />
              <span>Schnellentsperrung über den Systemschlüsselbund aktivieren (optional)</span>
            </label>
          ) : (
            <p className="hint-text">Der Systemschlüsselbund ist nicht verfügbar (oder nutzt nur unsicheren Klartext-Speicher). Die Schnellentsperrung wird daher nicht angeboten.</p>
          )}
          {error && <div className="status-line error" role="alert">{error}</div>}
          <button className="btn primary" disabled={busy} type="submit">{busy ? 'Wird eingerichtet…' : 'Vault erstellen & entsperren'}</button>
        </form>
      </div>
    </div>
  );
}

export function Onboarding({ onComplete, onSkip }: { onComplete: () => void; onSkip: () => void }) {
  const [step, setStep] = useState(0);
  const steps = [
    { title: 'Anonyme 8-stellige Haupt-ID', text: 'Dein Konto besteht nur aus einer zufälligen 8-stelligen ID und einem E2EE-Schlüsselpaar. Keine E-Mail, keine Telefonnummer. Der private Schlüssel bleibt verschlüsselt in deinem lokalen Vault und wird mit deinem Kontopasswort geschützt hochgeladen.' },
    { title: 'Temporäre Burner-IDs', text: 'Erzeuge 8-stellige Einweg-Nummern mit Ablaufdatum (1 Stunde, 24 Stunden, 7 Tage oder unbegrenzt) und wähle beim Senden „Senden als“. Alle Nummern landen im selben nutzerpaarbasierten Chat.' },
    { title: 'Ende-zu-Ende & anonym', text: 'Nachrichten, Dateien und Anrufsignale werden mit ECDH P-256 + AES-256-GCM Ende-zu-Ende verschlüsselt. Der Server speichert nur Ciphertext. Dein App-Passcode, das Panik-Passwort und der Dead-Man\'s-Switch schützen lokale Daten.' }
  ];
  const s = steps[step]!;
  return (
    <div className="modal-backdrop">
      <div className="modal-card onboarding-card" role="dialog" aria-modal="true" aria-label="Einführung">
        <div className="onboarding-dots">{steps.map((_, i) => <span key={i} className={i === step ? 'active' : ''} />)}</div>
        <h2>{s.title}</h2>
        <p className="muted">{s.text}</p>
        <div className="modal-foot">
          <button className="btn ghost" onClick={onSkip}>Überspringen</button>
          <div className="row-gap">
            {step > 0 && <button className="btn secondary" onClick={() => setStep(step - 1)}>Zurück</button>}
            {step < steps.length - 1 ? (
              <button className="btn primary" onClick={() => setStep(step + 1)}>Weiter</button>
            ) : (
              <button className="btn primary" onClick={onComplete}>Los geht's</button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function LockScreen({ boot, onUnlocked, refreshBoot }: {
  boot: BootstrapState;
  onUnlocked: (snapshot: AppSnapshot) => void;
  refreshBoot: () => Promise<void>;
}) {
  const [mode, setMode] = useState<'passcode' | 'password'>('passcode');
  const [value, setValue] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [lockedUntil, setLockedUntil] = useState(0);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!lockedUntil) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [lockedUntil]);

  const remaining = Math.max(0, Math.ceil((lockedUntil - now) / 1000));
  const isLockedOut = remaining > 0;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!value) return;
    setBusy(true);
    setStatus('');
    try {
      const res = mode === 'passcode' ? await window.squall.unlockPasscode(value) : await window.squall.unlockPassword(value);
      if (res.ok && res.snapshot) {
        setValue('');
        onUnlocked(res.snapshot);
        return;
      }
      if (res.lockedUntilMs) setLockedUntil(res.lockedUntilMs);
      setStatus(res.error || 'Entsperren fehlgeschlagen.');
    } catch {
      setStatus('Entsperren fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  };

  const unlockKeyring = async () => {
    setBusy(true);
    setStatus('');
    try {
      const res = await window.squall.unlockKeyring();
      if (res.ok && res.snapshot) { onUnlocked(res.snapshot); return; }
      if (res.lockedUntilMs) setLockedUntil(res.lockedUntilMs);
      setStatus(res.error || 'Schnellentsperrung fehlgeschlagen.');
    } finally { setBusy(false); }
  };

  const switchAccount = async () => {
    const ok = window.confirm('Konto wechseln? Der lokale Vault und alle lokalen Daten (Gruppen, Cache, Einstellungen) werden gelöscht.');
    if (!ok) return;
    await window.squall.switchAccount();
    setValue('');
    setStatus('');
    await refreshBoot();
  };

  return (
    <div className="center-screen">
      <div className="card narrow-card lock-card">
        <Brand />
        <SandboxWarning visible={boot.sandboxDisabled} />
        <h2>App entsperren</h2>
        <p className="muted">Der Vault ist gesperrt. Im gesperrten Zustand kommen keine Nachrichten und keine Anrufe an.</p>
        <form className="auth-form" onSubmit={submit}>
          <label className="field">
            <span>{mode === 'passcode' ? 'App-Passcode' : 'Kontopasswort'}</span>
            <input type="password" value={value} onChange={(e) => setValue(e.target.value)} autoFocus autoComplete={mode === 'passcode' ? 'current-password' : 'current-password'} disabled={isLockedOut || busy} />
          </label>
          {isLockedOut && <div className="status-line error">Zu viele Fehlversuche. Bitte warte {remaining} Sekunden.</div>}
          {status && !isLockedOut && <div className="status-line error" role="alert">{status}</div>}
          <button type="submit" className="btn primary" disabled={busy || isLockedOut || !value}>{mode === 'passcode' ? 'Entsperren' : 'Mit Passwort entsperren'}</button>
        </form>
        {boot.keyringEnabled && boot.keyringAvailable && mode === 'passcode' && (
          <button className="btn secondary" disabled={busy || isLockedOut} onClick={() => void unlockKeyring()}>Mit Systemschlüsselbund entsperren</button>
        )}
        <div className="lock-links">
          {mode === 'passcode' ? (
            <button className="link-btn" onClick={() => { setMode('password'); setStatus(''); setValue(''); }}>Mit Passwort entsperren</button>
          ) : (
            <button className="link-btn" onClick={() => { setMode('passcode'); setStatus(''); setValue(''); }}>Mit App-Passcode entsperren</button>
          )}
          <button className="link-btn danger-text" onClick={() => void switchAccount()}>Konto wechseln</button>
        </div>
      </div>
    </div>
  );
}
