import React, { useEffect, useRef, useState } from 'react';
import { locale, t } from '../i18n';

export type IconName =
  | 'lock'
  | 'eye-off'
  | 'clock'
  | 'settings'
  | 'mask'
  | 'camera'
  | 'shield'
  | 'alert'
  | 'logout'
  | 'search'
  | 'plus'
  | 'menu'
  | 'send'
  | 'clip'
  | 'mic'
  | 'phone'
  | 'video'
  | 'x'
  | 'check'
  | 'chevron'
  | 'trash'
  | 'qr'
  | 'users'
  | 'copy'
  | 'download'
  | 'pin'
  | 'calendar'
  | 'link'
  | 'back'
  | 'sun'
  | 'moon'
  | 'info';

const PATHS: Record<IconName, React.ReactNode> = {
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>,
  'eye-off': <><path d="M3 3l18 18" /><path d="M10.6 5.2A9.8 9.8 0 0 1 12 5c5 0 9 4.5 10 7-.4 1-1.4 2.4-2.8 3.7M6.2 6.7C4 8.1 2.5 10.3 2 12c1 2.5 5 7 10 7 1.5 0 2.9-.4 4.2-1" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>,
  mask: <><path d="M4 7c2-2 5-3 8-3s6 1 8 3v5c0 4-3.6 7-8 8-4.4-1-8-4-8-8V7z" /><path d="M8 11h2M14 11h2" /></>,
  camera: <><path d="M4 8h3l1.5-2h7L17 8h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></>,
  shield: <><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" /><path d="M9 12l2 2 4-4" /></>,
  alert: <><path d="M12 3l10 18H2z" /><path d="M12 9v5M12 17v.5" /></>,
  logout: <><path d="M10 4H5v16h5" /><path d="M15 8l4 4-4 4M9 12h10" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  menu: <><circle cx="12" cy="5" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="12" cy="19" r="1.5" /></>,
  send: <><path d="M4 12l16-8-6 16-3-6z" /></>,
  clip: <><path d="M20 11l-8 8a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-9 9a2 2 0 0 1-3-3l8-8" /></>,
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></>,
  phone: <><path d="M5 4h4l2 5-3 2a12 12 0 0 0 5 5l2-3 5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" /></>,
  video: <><rect x="3" y="6" width="12" height="12" rx="2" /><path d="M15 10l6-3v10l-6-3z" /></>,
  x: <><path d="M6 6l12 12M18 6L6 18" /></>,
  check: <><path d="M5 12l4 4 10-10" /></>,
  chevron: <><path d="M9 6l6 6-6 6" /></>,
  trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /></>,
  qr: <><rect x="4" y="4" width="6" height="6" /><rect x="14" y="4" width="6" height="6" /><rect x="4" y="14" width="6" height="6" /><path d="M14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z" /></>,
  users: <><circle cx="9" cy="8" r="3" /><path d="M3 20a6 6 0 0 1 12 0M16 5a3 3 0 0 1 0 6M18 20a6 6 0 0 0-2-4.5" /></>,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>,
  download: <><path d="M12 4v11M8 11l4 4 4-4M4 20h16" /></>,
  pin: <><path d="M12 21s7-6.3 7-12a7 7 0 1 0-14 0c0 5.7 7 12 7 12z" /><circle cx="12" cy="9" r="2.5" /></>,
  calendar: <><rect x="4" y="5" width="16" height="16" rx="2" /><path d="M4 10h16M8 3v4M16 3v4" /></>,
  link: <><path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1" /><path d="M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1" /></>,
  back: <><path d="M15 6l-6 6 6 6" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <><path d="M20 14.5A8 8 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7v.5" /></>
};

export function Icon({ name, size = 20, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg className={`ui-icon ${className || ''}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

export function Modal({ title, onClose, children, width, footer }: { title: string; onClose: () => void; children: React.ReactNode; width?: number; footer?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    ref.current?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card" style={{ width: width || 480 }} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Schließen"><Icon name="x" size={18} /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

const avatarCache = new Map<string, string>();
const avatarFailed = new Set<string>();

export function clearAvatarCache(): void {
  avatarCache.clear();
  avatarFailed.clear();
}

/**
 * Profilbild wird ausschließlich über den Main-Prozess (GET /api/avatars/<userId> mit Bearer-Token)
 * als Blob geladen. Es werden keine externen URLs verwendet.
 */
export function Avatar({ name, userId, version, size = 40 }: { name: string; userId?: string | null; version?: string | number | null; size?: number }) {
  const initials = String(name || '?').trim().slice(0, 2).toUpperCase() || '?';
  const id = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  const versionKey = version == null ? '' : String(version).slice(0, 100);
  const cacheKey = id ? `${id}|${versionKey}` : null;
  const [src, setSrc] = useState<string | null>(cacheKey ? avatarCache.get(cacheKey) || null : null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!cacheKey) { setSrc(null); return; }
    const cached = avatarCache.get(cacheKey);
    if (cached) { setSrc(cached); return; }
    if (avatarFailed.has(cacheKey)) { setSrc(null); setFailed(true); return; }
    setSrc(null);
    const fetchAvatar = (window as unknown as { squall?: { fetchAvatar?: (userId: string, version?: string | number | null) => Promise<{ ok: boolean; dataUrl?: string }> } }).squall?.fetchAvatar;
    if (typeof fetchAvatar !== 'function' || !id) { setFailed(true); return; }
    let active = true;
    void Promise.resolve(fetchAvatar(id, versionKey || null)).then((res) => {
      if (!active) return;
      if (res?.ok && res.dataUrl) {
        if (avatarCache.size > 200) {
          const oldest = avatarCache.keys().next().value;
          if (oldest) avatarCache.delete(oldest);
        }
        avatarCache.set(cacheKey, res.dataUrl);
        setSrc(res.dataUrl);
      } else {
        avatarFailed.add(cacheKey);
        setFailed(true);
      }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [cacheKey, id, versionKey]);

  return (
    <div className="avatar" style={{ width: size, height: size, fontSize: Math.max(11, size * 0.34) }}>
      {src && !failed ? (
        <img src={src} alt="" onError={() => { setFailed(true); if (cacheKey) avatarFailed.add(cacheKey); }} />
      ) : initials}
    </div>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <label className={`toggle-row ${disabled ? 'disabled' : ''}`}>
      <span>{label}</span>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" aria-hidden="true"><span className="toggle-thumb" /></span>
    </label>
  );
}

export function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function formatDateTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString(locale(), { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function formatDay(ts: number): string {
  try {
    const d = new Date(ts);
    const today = new Date();
    const yesterday = new Date(today.getTime() - 86400000);
    if (d.toDateString() === today.toDateString()) return t('Heute');
    if (d.toDateString() === yesterday.toDateString()) return t('Gestern');
    return d.toLocaleDateString(locale(), { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch {
    return '';
  }
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
