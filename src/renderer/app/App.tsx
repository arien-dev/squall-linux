import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppPhase, BootstrapState, ChatSummary, MainEvent, NavRequest } from '../../shared/protocol';
import type { AppSnapshot, UpdateState } from '../../shared/types';
import { AuthView, LockScreen, Onboarding, PasscodeSetupView } from '../components/Auth';
import { Workspace } from '../components/Workspace';
import { UpdatePrompt } from '../components/UpdatePrompt';
import { setLanguage, t } from '../i18n';
import './../styles/app.css';

interface ToastItem { id: number; message: string; error?: boolean }

export function App() {
  const [boot, setBoot] = useState<BootstrapState | null>(null);
  const [phase, setPhase] = useState<AppPhase | 'loading'>('loading');
  const [pendingSource, setPendingSource] = useState<'login' | 'register'>('login');
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateState>({ status: 'idle' });
  const [navRequest, setNavRequest] = useState<NavRequest | null>(null);
  const [typing, setTyping] = useState<Record<string, number>>({});
  const [transfer, setTransfer] = useState<{ direction: string; percent: number; name?: string } | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [darkSystem, setDarkSystem] = useState(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false);
  const toastId = useRef(1);
  if (snapshot) setLanguage(snapshot.settings.language || 'de');

  const showToast = useCallback((message: string, error = false) => {
    const id = toastId.current++;
    setToasts((list) => [...list, { id, message, error }]);
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 4500);
  }, []);

  const refreshBoot = useCallback(async () => {
    try {
      const b = await window.squall.getBootstrap();
      setBoot(b);
      if (b.loggedIn) {
        const snap = await window.squall.getSnapshot();
        if (snap) {
          setSnapshot(snap);
          setPhase('unlocked');
          const list = await window.squall.getChats();
          setChats(Array.isArray(list) ? list : []);
          if (!snap.onboarded) setShowOnboarding(true);
          return;
        }
      }
      if (b.locked) setPhase('locked');
      else setPhase('auth');
    } catch {
      setPhase('auth');
    }
  }, []);

  const refreshSnapshot = useCallback(async () => {
    try {
      const snap = await window.squall.getSnapshot();
      if (snap) setSnapshot(snap);
    } catch {
      // ignore
    }
  }, []);

  const refreshChats = useCallback(async () => {
    try {
      const list = await window.squall.getChats();
      if (Array.isArray(list)) setChats(list);
    } catch {
      // ignore
    }
  }, []);

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshSnapshot(), refreshChats()]);
  }, [refreshSnapshot, refreshChats]);

  const enterUnlocked = useCallback(async (snap: AppSnapshot, onboarding: boolean) => {
    setSnapshot(snap);
    setPhase('unlocked');
    setShowOnboarding(onboarding || !snap.onboarded);
    try {
      const list = await window.squall.getChats();
      setChats(Array.isArray(list) ? list : []);
    } catch {
      setChats([]);
    }
  }, []);

  useEffect(() => {
    void refreshBoot();
  }, [refreshBoot]);

  useEffect(() => {
    let active = true;
    const apply = (state: UpdateState | null | undefined) => {
      if (active && state) setUpdateState(state);
    };
    const bridge = window.squall as unknown as { getUpdateState?: () => Promise<UpdateState> };
    if (typeof bridge.getUpdateState === 'function') {
      void bridge.getUpdateState().then(apply).catch(() => {});
    }
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const off = window.squall.onEvent((ev: MainEvent) => {
      switch (ev.type) {
        case 'phase': {
          setPhase(ev.phase);
          if (ev.phase !== 'unlocked') {
            setSnapshot(null);
            setChats([]);
            setShowOnboarding(false);
            setNavRequest(null);
          } else {
            void refreshAll();
          }
          break;
        }
        case 'refresh': {
          if (ev.scope === 'chats' || ev.scope === 'all') void refreshChats();
          if (ev.scope === 'all') void refreshSnapshot();
          if (ev.scope === 'history') setReloadTick((t) => t + 1);
          if (ev.scope === 'admin') setReloadTick((t) => t + 1);
          break;
        }
        case 'typing': {
          if (ev.peer) setTyping((m) => ({ ...m, [ev.peer]: Date.now() }));
          break;
        }
        case 'navigate': {
          setNavRequest({ id: Date.now(), target: ev.target, peer: ev.peer });
          break;
        }
        case 'transfer': {
          if (ev.percent >= 100) {
            setTransfer({ direction: ev.direction, percent: 100, name: ev.name });
            setTimeout(() => setTransfer(null), 700);
          } else {
            setTransfer({ direction: ev.direction, percent: ev.percent, name: ev.name });
          }
          break;
        }
        case 'toast': {
          showToast(ev.message, ev.error);
          break;
        }
        case 'connection': {
          setSnapshot((s) => (s ? { ...s, connection: ev.status } : s));
          break;
        }
        case 'tray:mute': {
          setSnapshot((s) => (s ? { ...s, settings: { ...s.settings, muteMessages: ev.muted } } : s));
          break;
        }
        case 'call:incoming':
          break;
        case 'update': {
          setUpdateState(ev.state);
          break;
        }
      }
    });
    return off;
  }, [refreshAll, refreshChats, refreshSnapshot, showToast]);

  // Onboarding completion when in unlocked state after register (fallback fetch)
  useEffect(() => {
    if (phase !== 'unlocked' || snapshot) return;
    void refreshSnapshot();
  }, [phase, snapshot, refreshSnapshot]);

  // System dark mode
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const handler = (e: MediaQueryListEvent) => setDarkSystem(e.matches);
    mq.addEventListener?.('change', handler);
    return () => mq.removeEventListener?.('change', handler);
  }, []);

  // Apply theme / chat display prefs
  useEffect(() => {
    setLanguage(snapshot?.settings.language || 'de');
    const root = document.documentElement;
    const themeMode = snapshot?.settings.theme || 'system';
    const dark = themeMode === 'dark' || (themeMode === 'system' && darkSystem);
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.chatTheme = snapshot?.settings.chatTheme || 'default';
    if (snapshot) {
      root.style.setProperty('--chat-font-size', `${snapshot.settings.fontSize || 14.5}px`);
      root.style.setProperty('--chat-bubble-size', `${snapshot.settings.bubbleSize || 65}%`);
      const c = snapshot.settings.bubbleColor;
      if (c && /^#[0-9a-fA-F]{6}$/.test(c)) {
        root.style.setProperty('--custom-own-bubble', c);
        root.style.setProperty('--own-bubble-text', (() => {
          const r = parseInt(c.slice(1, 3), 16), g = parseInt(c.slice(3, 5), 16), b = parseInt(c.slice(5, 7), 16);
          const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          return lum > 0.6 ? '#111b21' : '#ffffff';
        })());
        root.dataset.customBubble = 'true';
      } else {
        root.style.removeProperty('--custom-own-bubble');
        root.style.removeProperty('--own-bubble-color');
        root.style.removeProperty('--own-bubble-text');
        root.dataset.customBubble = 'false';
      }
    } else {
      root.style.removeProperty('--own-bubble-color');
      root.style.removeProperty('--own-bubble-text');
      root.dataset.customBubble = 'false';
    }
  }, [snapshot, darkSystem]);

  // Auto-lock warning countdown not needed in renderer (main enforces); unlock listener lock phase handles
  const handleNeedsPasscode = (source: 'login' | 'register') => {
    setPendingSource(source);
    setPhase('passcode-setup');
  };

  const onboardingDone = async () => {
    setShowOnboarding(false);
    try {
      await window.squall.onboardingComplete();
      await refreshSnapshot();
    } catch { /* ignore */ }
  };

  const setOnboardingLanguage = async (language: 'de' | 'en') => {
    setLanguage(language);
    try {
      const res = await window.squall.updateSettings({ language });
      if (!res.ok) showToast(res.error || t('Einstellung konnte nicht gespeichert werden.'), true);
      await refreshSnapshot();
    } catch { /* ignore */ }
  };

  const setOnboardingTheme = async (theme: 'system' | 'light' | 'dark') => {
    try {
      const res = await window.squall.updateSettings({ theme });
      if (!res.ok) showToast(res.error || t('Einstellung konnte nicht gespeichert werden.'), true);
      await refreshSnapshot();
    } catch { /* ignore */ }
  };

  const content = useMemo(() => {
    if (phase === 'loading' || !boot) {
      return <div className="center-screen"><div className="spinner" aria-label={t('Lade…')} /></div>;
    }
    if (phase === 'auth') {
      return <AuthView boot={boot} onNeedsPasscode={handleNeedsPasscode} refreshBoot={refreshBoot} />;
    }
    if (phase === 'passcode-setup') {
      return (
        <PasscodeSetupView
          boot={boot}
          showOnboardingAfter={pendingSource === 'register'}
          showToast={showToast}
          onDone={(snap, onboarding) => { void enterUnlocked(snap, onboarding); }}
        />
      );
    }
    if (phase === 'locked') {
      return <LockScreen boot={boot} refreshBoot={refreshBoot} onUnlocked={(snap) => { void enterUnlocked(snap, false); }} />;
    }
    if (!snapshot) {
      return <div className="center-screen"><div className="spinner" aria-label={t('Lade…')} /></div>;
    }
    return (
      <Workspace
        snapshot={snapshot}
        chats={chats}
        refreshAll={refreshAll}
        refreshChats={refreshChats}
        refreshSnapshot={refreshSnapshot}
        showToast={showToast}
        typing={typing}
        reloadTick={reloadTick}
        navRequest={navRequest}
        clearNavRequest={() => setNavRequest(null)}
        onRestartOnboarding={() => setShowOnboarding(true)}
        boot={boot}
      />
    );
  }, [phase, boot, pendingSource, snapshot, chats, typing, reloadTick, navRequest, darkSystem, refreshAll, refreshChats, refreshSnapshot, showToast]);

  return (
    <>
      {content}
      {showOnboarding && phase === 'unlocked' && (
        <Onboarding
          language={snapshot?.settings.language || 'de'}
          theme={snapshot?.settings.theme || 'system'}
          onLanguage={(lang) => void setOnboardingLanguage(lang)}
          onTheme={(theme) => void setOnboardingTheme(theme)}
          onComplete={() => void onboardingDone()}
          onSkip={() => void onboardingDone()}
        />
      )}
      <UpdatePrompt
        state={updateState}
        onSkip={(version) => {
          void window.squall.skipUpdate(version).then((s) => { if (s) setUpdateState(s); }).catch(() => {});
        }}
        onDownload={() => {
          void window.squall.downloadUpdate().then((s) => { if (s) setUpdateState(s); }).catch(() => {});
        }}
      />
      {transfer && (
        <div className="transfer-bar">
          <span>{transfer.direction === 'upload' ? t('Hochladen') : t('Herunterladen')}: {transfer.name || ''}</span>
          <div className="progress"><div className="progress-fill" style={{ width: `${Math.max(0, Math.min(100, transfer.percent))}%` }} /></div>
          <span>{Math.round(transfer.percent)}%</span>
        </div>
      )}
      <div className="toast-stack" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.error ? 'error' : ''}`}>{t.message}</div>
        ))}
      </div>
    </>
  );
}
