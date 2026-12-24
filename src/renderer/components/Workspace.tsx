import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import jsQR from 'jsqr';
import type { AttachmentInfo, GeoResult, HistoryResult, LinkPreviewResult, NavRequest } from '../../shared/protocol';
import type { AppSnapshot, BootstrapState, BurnerRecord, ChatSummary, ContactRecord, MessageView } from '../../shared/types';
import {
  buildEventSummaryText,
  buildLocationSummaryText,
  buildOsmLink,
  detectAddressQuery,
  extractFirstUrl,
  extractUrls,
  formatEventDate,
  parseMapCoordsFromUrl
} from '../../shared/links';
import { MAX_UPLOAD_BYTES, MEDIA_OVERHEAD_BYTES, sqf1PaddedLength } from '../../shared/cryptoUtils';
import { AdminPanel, SettingsPanel, SupportPanel } from './Settings';
import { Avatar, Icon, Modal, Toggle, clearAvatarCache, formatBytes, formatDateTime, formatDay, formatTime, type IconName } from './ui';
import type { SecurityNumberInfo } from '../../shared/protocol';
import { t } from '../i18n';

export interface WorkspaceProps {
  snapshot: AppSnapshot;
  chats: ChatSummary[];
  boot: BootstrapState;
  refreshAll: () => Promise<void>;
  refreshChats: () => Promise<void>;
  refreshSnapshot: () => Promise<void>;
  showToast: (message: string, error?: boolean) => void;
  typing: Record<string, number>;
  reloadTick: number;
  navRequest: NavRequest | null;
  clearNavRequest: () => void;
  onRestartOnboarding: () => void;
}

type ModalKind =
  | { type: 'settings'; section?: string }
  | { type: 'admin' }
  | { type: 'newChat'; preset?: string }
  | { type: 'burners' }
  | { type: 'qr' }
  | { type: 'groups' }
  | { type: 'scanner' }
  | { type: 'emergency' }
  | null;


export function displayNameFor(contact: ContactRecord | undefined | null, fallback?: string): string {
  if (!contact) return fallback || 'Unbekannt';
  return contact.nickname || contact.displayName || contact.username || contact.number || fallback || 'Unbekannt';
}

export function dedupeContacts(list: ContactRecord[]): ContactRecord[] {
  const map = new Map<string, ContactRecord>();
  for (const c of list || []) {
    if (!c || !c.number) continue;
    const number = String(c.number).trim();
    if (!number) continue;
    const prev = map.get(number);
    if (!prev) { map.set(number, { ...c, number }); continue; }
    map.set(number, {
      ...prev,
      ...c,
      number,
      nickname: c.nickname || prev.nickname,
      userId: c.userId || prev.userId,
      avatarUpdatedAt: c.avatarUpdatedAt || prev.avatarUpdatedAt,
      displayName: c.displayName || prev.displayName,
      username: c.username || prev.username,
      bio: c.bio || prev.bio,
      pubKeyB64: c.pubKeyB64 || prev.pubKeyB64
    });
  }
  return [...map.values()];
}

export function senderIdentity(snapshot: AppSnapshot): { number: string; name: string } {
  return { number: snapshot.user.main_number, name: snapshot.profile.display_name || snapshot.profile.username || snapshot.user.username };
}

export function activeBurners(burners: BurnerRecord[]): BurnerRecord[] {
  const now = Date.now();
  return burners.filter((b) => b.active && (!b.expires_at || Date.parse(b.expires_at) > now));
}

async function imageDataFromBytes(bytes: Uint8Array, mime: string): Promise<ImageData> {
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime || 'image/png' });
  const bmp = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas nicht verfügbar.');
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, bmp.width, bmp.height);
  } finally {
    try { bmp.close(); } catch { /* ignore */ }
  }
}

async function bytesFromImageData(data: ImageData, mime: string): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = data.width;
  canvas.height = data.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas nicht verfügbar.');
  ctx.putImageData(data, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime));
  if (!blob) throw new Error('Bild konnte nicht erzeugt werden.');
  return new Uint8Array(await blob.arrayBuffer());
}

async function embedStego(bytes: Uint8Array, mime: string, peer: string, secret: string): Promise<Uint8Array> {
  const img = await imageDataFromBytes(bytes, mime);
  const rgba = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  const res = await window.squall.stegoEmbedPixels(peer, rgba, secret);
  if (!res.ok || !res.rgba) throw new Error(res.error || 'Geheimbotschaft konnte nicht eingebettet werden.');
  const pixels = new Uint8ClampedArray(res.rgba.byteLength);
  pixels.set(res.rgba);
  const out = new ImageData(pixels, img.width, img.height);
  return bytesFromImageData(out, 'image/png');
}

async function decodeStego(bytes: Uint8Array, mime: string, peer: string): Promise<string | null> {
  try {
    const img = await imageDataFromBytes(bytes, mime);
    const rgba = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    const res = await window.squall.stegoDecodePixels(peer, rgba);
    return res.ok && res.text ? res.text : null;
  } catch {
    return null;
  }
}

function bytesToBlobUrl(bytes: Uint8Array, mime: string): string {
  return URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: mime || 'application/octet-stream' }));
}

function isImageMime(mime: string, name?: string): boolean {
  if (/^image\//i.test(mime || '')) return true;
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(name || '');
}

function WatermarkOverlay({ user }: { user: { username: string; main_number: string } }) {
  const [stamp, setStamp] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setStamp(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);
  const date = new Date(stamp);
  const dateStr = date.toLocaleDateString('de-DE');
  const timeStr = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const line = `SQUALL • ${user.username} (ID: ${user.main_number}) • ${dateStr} ${timeStr} • VERTRAULICH`;
  return (
    <div className="watermark-overlay" aria-hidden="true">
      {Array.from({ length: 12 }).map((_, i) => <span key={i}>{line}</span>)}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Link & Map previews
// ---------------------------------------------------------------------------

function MapCard({ lat, lon, label, address }: { lat: number; lon: number; label?: string; address?: string }) {
  return (
    <div className="place-card">
      <div className="place-head"><Icon name="pin" size={16} /><strong>{label || 'Standort'}</strong></div>
      {address && <div className="muted small">{address}</div>}
      <div className="muted small">Koordinaten: {lat.toFixed(5)}, {lon.toFixed(5)}</div>
      <button className="btn tiny secondary" onClick={() => void window.squall.openExternal(buildOsmLink(lat, lon))}>In Karten öffnen (OpenStreetMap)</button>
    </div>
  );
}

function LinkPreviewCard({ url, showToast }: { url: string; showToast: (m: string, e?: boolean) => void }) {
  void showToast;
  const [preview, setPreview] = useState<LinkPreviewResult | null>(null);
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let active = true;
    let created: string | null = null;
    setPreview(null); setMissing(false); setImgUrl(null);
    void window.squall.getLinkPreview(url).then((res) => {
      if (!active) return;
      if (!res) { setMissing(true); return; }
      setPreview(res);
      if (res.imageBytes && res.imageBytes.length > 0) {
        created = bytesToBlobUrl(res.imageBytes, 'image/*');
        setImgUrl(created);
      }
    }).catch(() => { if (active) setMissing(true); });
    return () => {
      active = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [url]);

  if (missing) {
    return (
      <button className="link-card minimal" onClick={() => void window.squall.openExternal(url)}>
        <Icon name="link" size={14} /> <span>{url}</span>
      </button>
    );
  }
  if (!preview) return null;
  const target = preview.final_url || preview.url || url;
  return (
    <button className="link-card" onClick={() => {
      const res = void window.squall.openExternal(target);
      void res;
    }}>
      {imgUrl && <img className="link-preview-img" src={imgUrl} alt="" />}
      <div className="link-body">
        <span className="link-site">{preview.site_name || new URL(target).hostname}</span>
        <strong>{preview.title || target}</strong>
        {preview.description && <span className="muted small clamp-2">{preview.description}</span>}
      </div>
    </button>
  );
}

function AddressCard({ query, coords }: { query: string; coords?: { lat: number; lon: number } }) {
  const [result, setResult] = useState<GeoResult | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    let active = true;
    if (coords) {
      void window.squall.geoReverse(coords.lat, coords.lon).then((res) => {
        if (!active) return;
        setResult(res.ok && res.result ? res.result : { lat: coords.lat, lon: coords.lon });
        setDone(true);
      }).catch(() => { if (active) setDone(true); });
      return () => { active = false; };
    }
    void window.squall.geoSearch(query).then((res) => {
      if (!active) return;
      if (res.ok && res.results && res.results.length > 0) setResult(res.results[0]!);
      setDone(true);
    }).catch(() => { if (active) setDone(true); });
    return () => { active = false; };
  }, [query, coords]);
  if (!result) return done ? null : <div className="muted small">Adresse wird erkannt…</div>;
  return <MapCard lat={result.lat} lon={result.lon} label={result.name || result.display_name || query} address={result.display_name} />;
}

// ---------------------------------------------------------------------------
// Media bubble
// ---------------------------------------------------------------------------

function MediaBubble({
  msg,
  peerKey,
  isGroup,
  groupName,
  showToast,
  onConsumed
}: {
  msg: MessageView;
  peerKey: string;
  isGroup: boolean;
  groupName?: string;
  showToast: (m: string, e?: boolean) => void;
  onConsumed: () => void;
}) {
  void groupName;
  void isGroup;
  const p = msg.payload || {};
  const kind = msg.kind;
  const fileId = String(p.file_id || '');
  const fileUrl = String(p.file_url || '');
  const fileName = String(p.file_name || (kind === 'voice' ? 'Sprachnachricht.webm' : 'Datei'));
  const fileSize = Number(p.file_size || 0);
  const mime = String(p.mime_type || (kind === 'voice' ? 'audio/webm' : 'application/octet-stream'));
  const viewOnce = !!msg.viewOnce || !!p.view_once;
  const isImg = kind === 'file' && isImageMime(mime, fileName);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [opened, setOpened] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [consumed, setConsumed] = useState(false);
  const [hiddenText, setHiddenText] = useState<string | null>(null);
  const [revealedStego, setRevealedStego] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  const burnedRef = useRef(false);

  const revoke = () => {
    setBlobUrl((u) => {
      if (u) URL.revokeObjectURL(u);
      return null;
    });
  };

  useEffect(() => () => { if (blobUrl) URL.revokeObjectURL(blobUrl); }, [blobUrl]);

  const burn = useCallback(async () => {
    if (burnedRef.current) return;
    burnedRef.current = true;
    try {
      await window.squall.consumeViewOnce(peerKey, msg.id, fileId || undefined);
    } catch { /* ignore */ }
    revoke();
    setBytes(null);
    setConsumed(true);
    setViewerOpen(false);
    onConsumed();
  }, [fileId, msg.id, onConsumed, peerKey]);

  const load = useCallback(async (openViewer: boolean): Promise<Uint8Array | null> => {
    if (bytes) {
      if (openViewer) setViewerOpen(true);
      return bytes;
    }
    setLoading(true);
    try {
      const res = await window.squall.downloadMedia(peerKey, fileId, fileUrl, mime);
      if (!res.ok || !res.bytes) {
        showToast(res.error || 'Medium konnte nicht geladen werden.', true);
        return null;
      }
      const b = res.bytes;
      setBytes(b);
      const m = res.mime || mime;
      const u = bytesToBlobUrl(b, m);
      setBlobUrl(u);
      setOpened(true);
      if (openViewer) setViewerOpen(true);
      if (kind === 'file' && isImg && /\.(png|bmp)$/i.test(fileName) || m === 'image/png' || m === 'image/bmp') {
        const secret = await decodeStego(b, m, peerKey);
        if (secret) setHiddenText(secret);
      }
      return b;
    } catch {
      showToast('Medium konnte nicht geladen werden.', true);
      return null;
    } finally {
      setLoading(false);
    }
  }, [bytes, fileId, fileUrl, kind, fileName, mime, msg.id, peerKey, showToast]);

  useEffect(() => {
    if (viewOnce) return;
    if (kind === 'file' && isImg) void load(false);
  }, [msg.id]);

  useEffect(() => {
    if (!viewOnce || !opened) return;
    return () => { /* cleanup on unmount handled below */ };
  }, [viewOnce, opened]);

  // cleanup for view-once when leaving chat before burn: burn on unmount if opened
  useEffect(() => {
    return () => {
      if (viewOnce && opened && !burnedRef.current) {
        void window.squall.consumeViewOnce(peerKey, msg.id, fileId || undefined).catch(() => {});
      }
    };
  }, [viewOnce, opened]);

  const save = async () => {
    if (!bytes || viewOnce) return;
    const res = await window.squall.saveMedia(bytes, fileName || 'datei');
    if (res.ok) showToast(`Gespeichert: ${res.path || fileName}`);
    else showToast(res.error || 'Speichern fehlgeschlagen.', true);
  };

  if (consumed) {
    return <div className="bubble-deleted">Nachricht wurde gelöscht.</div>;
  }

  if (kind === 'voice') {
    const duration = Number(p.duration || 0);
    return (
      <div className="voice-bubble">
        {!opened ? (
          viewOnce ? (
            <button className="btn tiny secondary" disabled={loading} onClick={() => void load(true).then((b) => { if (b) setTimeout(() => audioRef.current?.play().catch(() => {}), 100); })}>
              <Icon name="mic" size={14} /> Einmal-Sprachnachricht ({Math.max(1, Math.round(duration))} s) öffnen
            </button>
          ) : (
            <button className="btn tiny secondary" disabled={loading} onClick={() => void load(true)}>
              <Icon name="mic" size={14} /> {loading ? 'Wird geladen…' : `Sprachnachricht abspielen (${Math.max(1, Math.round(duration))} s)`}
            </button>
          )
        ) : blobUrl ? (
          <>
            <audio
              ref={audioRef}
              controls
              src={blobUrl}
              onEnded={() => { if (viewOnce) void burn(); }}
              className="voice-audio"
            />
            {viewOnce && (
              <div className="row-between">
                <span className="muted small">Einmal-Nachricht – wird nach dem Abspielen gelöscht</span>
                <button className="btn tiny secondary" onClick={() => void burn()}>{t('Schließen')}</button>
              </div>
            )}
          </>
        ) : (
          <span className="muted small">Sprachnachricht geladen</span>
        )}
      </div>
    );
  }

  if (isImg) {
    if (viewOnce && !opened) {
      return (
        <div className="media-spoiler">
          <button className="btn secondary" disabled={loading} onClick={() => void load(true)}>
            <Icon name="eye-off" size={16} /> {loading ? 'Wird entschlüsselt…' : 'Einmal-Bild – zum Anzeigen klicken'}
          </button>
          <span className="muted small">Bild wird nach dem Schließen gelöscht.</span>
        </div>
      );
    }
    return (
      <div className="image-bubble">
        {blobUrl ? (
          <button className="image-open-btn" onClick={() => void load(true)} title="Groß anzeigen">
            <img src={blobUrl} alt={fileName} />
          </button>
        ) : (
          <div className="muted small">{loading ? 'Bild wird entschlüsselt…' : 'Bild nicht geladen'}</div>
        )}
        {hiddenText && (
          <div className="stego-banner">
            <Icon name="eye-off" size={14} />
            <button className="link-btn" onClick={() => setRevealedStego((v) => !v)}>Versteckte Nachricht gefunden</button>
            {revealedStego && <div className="stego-text">{hiddenText}</div>}
          </div>
        )}
        {viewerOpen && (
          <div className="image-viewer" onClick={(e) => { if (e.target === e.currentTarget) { if (viewOnce) void burn(); else setViewerOpen(false); } }}>
            {blobUrl && <img src={blobUrl} alt={fileName} />}
            {msg.peer && <WatermarkOverlay user={{ username: '', main_number: '' }} />}
            <div className="image-viewer-actions">
              {!viewOnce && <button className="btn secondary" onClick={() => void save()}><Icon name="download" size={16} /> Speichern unter…</button>}
              <button className="btn primary" onClick={() => { if (viewOnce) void burn(); else setViewerOpen(false); }}>Schließen{viewOnce ? ' & löschen' : ''}</button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // generic file / view-once file
  if (viewOnce) {
    return (
      <div className="file-bubble">
        <div className="file-row">
          <Icon name="clip" size={18} />
          <div className="file-meta"><strong>{fileName}</strong><span className="muted small">{formatBytes(fileSize)} • Einmal-Datei</span></div>
        </div>
        {!opened ? (
          <button className="btn tiny secondary" disabled={loading} onClick={() => void load(false)}>{loading ? 'Wird geladen…' : 'Einmal-Datei anzeigen'}</button>
        ) : (
          <div className="row-between">
            <span className="muted small">Datei wurde entschlüsselt und wird nach dem Schließen gelöscht.</span>
            <button className="btn tiny secondary" onClick={() => void burn()}>Schließen & löschen</button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="file-bubble">
      <div className="file-row">
        <Icon name="clip" size={18} />
        <div className="file-meta"><strong>{fileName}</strong><span className="muted small">{formatBytes(fileSize)} • {mime}</span></div>
        <button className="btn tiny secondary" onClick={() => { void load(false).then((b) => { if (b && !viewOnce) { /* loaded */ } }); }}>
          <Icon name="download" size={14} /> Herunterladen
        </button>
      </div>
      {bytes && (
        <button className="btn tiny primary" onClick={() => void save()}><Icon name="download" size={14} /> Speichern unter…</button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Message bubble
// ---------------------------------------------------------------------------

function Ticks({ status, own, direct }: { status: MessageView['status']; own: boolean; direct: boolean }) {
  if (!own || !direct) return null;
  if (status === 'sending') return <span className="tick muted" title="Wird gesendet">…</span>;
  if (status === 'failed') return <span className="tick danger-text" title="Nicht gesendet">!</span>;
  if (status === 'read') return <span className="tick read" title="Gelesen">✓✓</span>;
  if (status === 'delivered') return <span className="tick delivered" title="Zugestellt">✓✓</span>;
  if (status === 'sent') return <span className="tick" title="Gesendet">✓</span>;
  return null;
}

function TextWithCards({ msg, peerKey, isDirect, isGroup, showToast }: { msg: MessageView; peerKey: string; isDirect: boolean; isGroup: boolean; showToast: (m: string, e?: boolean) => void }) {
  const text = msg.text || '';
  const url = useMemo(() => extractFirstUrl(text), [text]);
  const mapCoords = useMemo(() => (url ? parseMapCoordsFromUrl(url) : null), [url]);
  const addressInfo = useMemo(() => {
    if (url || msg.viewOnce || msg.error || msg.own) return null;
    return detectAddressQuery(text);
  }, [text, url, msg.viewOnce, msg.error, msg.own]);
  void peerKey; void isDirect; void isGroup;
  return (
    <>
      <div className="bubble-text">{text}</div>
      {mapCoords && <MapCard lat={mapCoords.lat} lon={mapCoords.lon} label="Kartenlink" />}
      {url && !mapCoords && <LinkPreviewCard url={url} showToast={showToast} />}
      {!url && mapCoords && <MapCard lat={mapCoords.lat} lon={mapCoords.lon} label="Standort" />}
      {addressInfo && <AddressCard query={addressInfo.query} coords={addressInfo.coords} />}
    </>
  );
}

function MessageBubble({
  msg,
  peerKey,
  contact,
  isGroup,
  groupName,
  showToast,
  onDelete,
  onRetry,
  onConsumed
}: {
  msg: MessageView;
  peerKey: string;
  contact?: ContactRecord;
  isGroup: boolean;
  groupName?: string;
  showToast: (m: string, e?: boolean) => void;
  onDelete: (msg: MessageView) => void;
  onRetry: (msg: MessageView) => void;
  onConsumed: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [consumed, setConsumed] = useState(!!msg.viewOnceConsumed);
  const isDirect = !isGroup;

  useEffect(() => {
    if (!revealed || consumed || !msg.viewOnce || msg.own || msg.kind !== 'text') return;
    const t = setTimeout(async () => {
      try { await window.squall.viewMessage(msg.id, peerKey); } catch { /* ignore */ }
      setConsumed(true);
      onConsumed();
    }, 2500);
    return () => clearTimeout(t);
  }, [revealed, consumed, msg.id, msg.viewOnce, msg.own, msg.kind, peerKey, onConsumed]);

  if (msg.kind === 'system' || msg.kind === 'call_event') {
    return (
      <div className="call-event-line">
        <Icon name="phone" size={13} /> {msg.text}
      </div>
    );
  }

  if (msg.kind === 'error') {
    return (
      <div className={`message-row ${msg.own ? 'own' : ''}`}>
        <div className="bubble error-bubble">
          <Icon name="alert" size={14} /> Nachricht konnte nicht entschlüsselt werden.
        </div>
      </div>
    );
  }

  if (msg.kind === 'deleted' || consumed) {
    return <div className="bubble-deleted">Nachricht wurde gelöscht.</div>;
  }

  const viewOnceText = msg.kind === 'text' && msg.viewOnce && !msg.own;
  const payload = msg.payload || {};
  const senderLabel = isGroup && msg.own ? 'Du' : isGroup ? msg.senderNumber : undefined;

  return (
    <div className={`message-row ${msg.own ? 'own' : ''} ${msg.status === 'failed' ? 'failed' : ''}`}>
      {!msg.own && isGroup && <Avatar name={contact ? displayNameFor(contact, msg.senderNumber) : msg.senderNumber} userId={contact?.userId} version={contact?.avatarUpdatedAt} size={26} />}
      <div className={`bubble ${msg.own ? 'own' : ''} ${msg.kind === 'file' || msg.kind === 'voice' ? 'media' : ''}`}>
        {senderLabel && <div className="bubble-sender">{senderLabel}</div>}
        <button className="copy-btn" title="Text kopieren" aria-label="Text kopieren" onClick={() => { if (msg.text) void window.squall.copyText(msg.text); }}><Icon name="copy" size={12} /></button>
        {msg.kind === 'text' && (
          viewOnceText ? (
            <div className="view-once-text">
              {!revealed ? (
                <button className="btn tiny secondary" onClick={() => setRevealed(true)}><Icon name="eye-off" size={14} /> Einmal-Nachricht öffnen (2,5 s)</button>
              ) : (
                <>
                  <div className="bubble-text">{msg.text}</div>
                  <span className="muted small">Wird nach 2,5 Sekunden gelöscht…</span>
                </>
              )}
            </div>
          ) : (
            <TextWithCards msg={msg} peerKey={peerKey} isDirect={isDirect} isGroup={isGroup} showToast={showToast} />
          )
        )}
        {msg.kind === 'file' && (
          <>
            <MediaBubble msg={msg} peerKey={peerKey} isGroup={isGroup} groupName={groupName} showToast={showToast} onConsumed={onConsumed} />
            {String(payload.caption || '') && <div className="bubble-caption">{String(payload.caption)}</div>}
          </>
        )}
        {msg.kind === 'voice' && (
          <MediaBubble msg={msg} peerKey={peerKey} isGroup={isGroup} groupName={groupName} showToast={showToast} onConsumed={onConsumed} />
        )}
        {msg.kind === 'location' && (
          <MapCard lat={Number(payload.lat || 0)} lon={Number(payload.lon || 0)} label={String(payload.label || 'Standort')} address={String(payload.address || '')} />
        )}
        {msg.kind === 'event' && (
          <div className="event-card">
            <div className="event-head"><Icon name="calendar" size={16} /><strong>{String(payload.title || 'Event')}</strong></div>
            {!!(payload.date || payload.time) && <div className="muted small">{[formatEventDate(String(payload.date || '')), payload.time ? `${String(payload.time)} Uhr` : ''].filter(Boolean).join(' ')}</div>}
            {String(payload.location || '') && <div className="muted small"><Icon name="pin" size={12} /> {String(payload.location)}</div>}
            {String(payload.description || '') && <div className="event-desc">{String(payload.description)}</div>}
          </div>
        )}
        <div className="bubble-meta">
          <span>{formatTime(msg.timestamp)}</span>
          <Ticks status={msg.status} own={msg.own} direct={isDirect} />
          {msg.status === 'failed' && (
            <button className="link-btn danger-text" onClick={() => onRetry(msg)}>Wiederholen</button>
          )}
          {(msg.own || (isGroup && msg.id.startsWith('local-'))) && (
            <button className="msg-delete-btn" title="Nachricht löschen" aria-label="Nachricht löschen" onClick={() => onDelete(msg)}><Icon name="trash" size={12} /></button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Security number modal
// ---------------------------------------------------------------------------

function SecurityModal({ number, contact, onClose, showToast, refreshAll }: {
  number: string;
  contact?: ContactRecord;
  onClose: () => void;
  showToast: (m: string, e?: boolean) => void;
  refreshAll: () => Promise<void>;
}) {
  const [info, setInfo] = useState<SecurityNumberInfo | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void window.squall.getSecurityNumber(number).then((res) => {
      if (res.ok && res.info) setInfo(res.info);
    });
  }, [number]);
  const setVerified = async (verified: boolean) => {
    setBusy(true);
    try {
      const res = await window.squall.setContactVerified(number, verified);
      if (res.ok) {
        showToast(verified ? 'Kontakt als verifiziert markiert.' : 'Verifizierung aufgehoben.');
        const fresh = await window.squall.getSecurityNumber(number);
        if (fresh.ok && fresh.info) setInfo(fresh.info);
        await refreshAll();
      } else showToast('Aktion fehlgeschlagen.', true);
    } finally { setBusy(false); }
  };
  const status = info?.status || 'unavailable';
  return (
    <Modal title="{t('Sicherheitsnummer')}" onClose={onClose}>
      <p className="muted small">Vergleiche die 12 Zahlengruppen mit {contact ? displayNameFor(contact, number) : number} über einen anderen Kanal.</p>
      {status === 'changed' && <div className="warning-box">{t('Sicherheitsnummer')} hat sich geändert! Der öffentliche Schlüssel des Kontakts ist nicht mehr derselbe wie beim letzten Mal.</div>}
      {info && info.groups.length > 0 ? (
        <div className="security-grid">{info.groups.map((g, i) => <span key={i}>{g}</span>)}</div>
      ) : (
        <div className="status-line">Für diesen Kontakt ist keine {t('Sicherheitsnummer')} verfügbar (z. B. Support).</div>
      )}
      {info && (
        <div className="fingerprints">
          <div><span className="muted small">Dein Fingerprint</span><code>{info.myFingerprint || '–'}</code></div>
          <div><span className="muted small">Fingerprint des Kontakts</span><code>{info.peerFingerprint || '–'}</code></div>
        </div>
      )}
      <div className="modal-foot inline">
        {status === 'verified' ? (
          <button className="btn secondary" disabled={busy} onClick={() => void setVerified(false)}>Verifizierung aufheben</button>
        ) : (
          <button className="btn primary" disabled={busy || status === 'unavailable'} onClick={() => void setVerified(true)}>Als verifiziert markieren</button>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Contact card modal
// ---------------------------------------------------------------------------

function ContactCardModal({ number, contact, snapshot, onClose, showToast, refreshAll, onStartCall, onOpenChat }: {
  number: string;
  contact?: ContactRecord;
  snapshot: AppSnapshot;
  onClose: () => void;
  showToast: (m: string, e?: boolean) => void;
  refreshAll: () => Promise<void>;
  onStartCall: (type: 'audio' | 'video') => void;
  onOpenChat: () => void;
}) {
  const [tab, setTab] = useState<'all' | 'media' | 'files' | 'links' | 'places'>('all');
  const [nickname, setNickname] = useState(contact?.nickname || '');
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedCount, setLoadedCount] = useState(0);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [viewer, setViewer] = useState<{ msg: MessageView; url: string } | null>(null);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [status, setStatus] = useState('');

  const loadAll = async () => {
    setLoading(true);
    setStatus('Verlauf wird geladen…');
    try {
      const collected: MessageView[] = [];
      let before: string | undefined;
      let pages = 0;
      let hasMore = true;
      while (hasMore && pages < 12) {
        const res: HistoryResult = await window.squall.getHistory(number, before);
        collected.push(...(res.messages || []).filter((m) => !m.viewOnce));
        hasMore = !!res.hasMore;
        before = res.nextBefore || undefined;
        pages++;
        setLoadedCount(pages * 100);
        if (!before) break;
      }
      const seen = new Set<string>();
      const unique = collected.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
      unique.sort((a, b) => b.timestamp - a.timestamp);
      setMessages(unique);
      setStatus('');
    } catch {
      setStatus('Verlauf konnte nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadAll(); }, [number]);

  const media = messages.filter((m) => m.kind === 'file' && isImageMime(String(m.payload?.mime_type || ''), String(m.payload?.file_name || '')));
  const files = messages.filter((m) => m.kind === 'file' || m.kind === 'voice');
  const links = messages.filter((m) => m.kind === 'text' && extractUrls(m.text || '').length > 0);
  const places = messages.filter((m) => m.kind === 'location' || m.kind === 'event');

  const openMedia = async (msg: MessageView) => {
    const p = msg.payload || {};
    const res = await window.squall.downloadMedia(number, String(p.file_id || ''), String(p.file_url || ''), String(p.mime_type || ''));
    if (!res.ok || !res.bytes) { showToast(res.error || 'Bild konnte nicht geladen werden.', true); return; }
    setViewer({ msg, url: bytesToBlobUrl(res.bytes, res.mime || String(p.mime_type || 'image/*')) });
  };

  useEffect(() => () => { if (viewer) URL.revokeObjectURL(viewer.url); }, [viewer]);

  const checkConnection = async () => {
    const res = await window.squall.refreshContact(number);
    if (res.ok) {
      if (res.status === 'changed') showToast(t('Sicherheitsnummer hat sich geändert!'), true);
      else showToast('Verbindung und Schlüssel sind aktuell.');
      await refreshAll();
    } else showToast(res.error || 'Prüfung fehlgeschlagen.', true);
  };

  const saveNickname = async () => {
    await window.squall.updateContactNickname(number, nickname.trim());
    setEditing(false);
    showToast('Nickname gespeichert.');
    await refreshAll();
  };

  const remove = async () => {
    if (!window.confirm(`${displayNameFor(contact, number)} wirklich entfernen?`)) return;
    await window.squall.removeContact(number);
    showToast('Kontakt entfernt.');
    await refreshAll();
    onClose();
  };

  return (
    <Modal title="Kontaktkarte" onClose={onClose} width={640}>
      <div className="contact-head">
        <Avatar name={contact ? displayNameFor(contact, number) : number} userId={contact?.userId} version={contact?.avatarUpdatedAt} size={64} />
        <div className="contact-info">
          <h3>{contact ? displayNameFor(contact, number) : number}</h3>
          <div className="muted small">ID: {contact?.number || number}{contact?.username ? ` • @${contact.username}` : ''}</div>
          <div className="muted small">{contact?.bio || 'Keine Bio'}</div>
          <div className="row-gap wrap">
            <span className={`badge ${contact?.keyChanged || (snapshot.contacts.find((c) => c.number === number)?.keyChanged) ? 'badge-danger' : 'badge-ok'}`}>
              {contact?.keyChanged || snapshot.contacts.find((c) => c.number === number)?.keyChanged ? 'Schlüssel geändert' : 'Verbindung prüfen'}
            </span>
          </div>
        </div>
      </div>
      <div className="row-gap wrap card-actions">
        <button className="btn small secondary" onClick={() => setEditing((v) => !v)}>Bearbeiten</button>
        <button className="btn small secondary" onClick={() => void checkConnection()}>Verbindung prüfen</button>
        <button className="btn small secondary" onClick={() => setSecurityOpen(true)}>{t('Sicherheitsnummer')}</button>
        <button className="btn small secondary" onClick={() => onStartCall('audio')}><Icon name="phone" size={14} /> Anruf</button>
        <button className="btn small secondary" onClick={() => onStartCall('video')}><Icon name="video" size={14} /> Videoanruf</button>
        <button className="btn small secondary" onClick={onOpenChat}>Chat öffnen</button>
        <button className="btn small danger" onClick={() => void remove()}>Entfernen</button>
      </div>
      {editing && (
        <div className="inline-form">
          <input value={nickname} onChange={(e) => setNickname(e.target.value)} placeholder="Nickname" maxLength={80} />
          <button className="btn small primary" onClick={() => void saveNickname()}>{t('Speichern')}</button>
        </div>
      )}
      <div className="tabs-row" role="tablist">
        {([['all', 'Alle'], ['media', 'Medien'], ['files', 'Dateien'], ['links', 'Links'], ['places', 'Orte']] as const).map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={`tab-btn ${tab === key ? 'active' : ''}`} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      {loading && <div className="status-line">Lade Verlauf… ({loadedCount} Nachrichten)</div>}
      {status && <div className="status-line">{status}</div>}
      {tab === 'all' && (
        <div className="card-scroll">
          {messages.length === 0 && !loading && <div className="muted small">Keine Nachrichten gefunden.</div>}
          {messages.slice(0, 80).map((m) => (
            <div key={m.id} className="card-list-item">
              <span className="muted small">{formatDateTime(m.timestamp)}</span>
              <span className="card-msg">{m.kind === 'text' ? m.text : m.kind === 'file' ? `Datei: ${String(m.payload?.file_name || '')}` : m.kind === 'voice' ? 'Sprachnachricht' : m.kind === 'location' ? `Standort: ${String(m.payload?.label || '')}` : m.kind === 'event' ? `Event: ${String(m.payload?.title || '')}` : m.text}</span>
            </div>
          ))}
        </div>
      )}
      {tab === 'media' && (
        <div className="gallery-grid">
          {media.length === 0 && <div className="muted small">Keine Medien gefunden.</div>}
          {media.slice(0, 36).map((m) => (
            <button key={m.id} className="gallery-tile" onClick={() => void openMedia(m)}>
              <Icon name="camera" size={20} />
              <span>{String(m.payload?.file_name || 'Bild')}</span>
            </button>
          ))}
        </div>
      )}
      {tab === 'files' && (
        <div className="card-scroll">
          {files.length === 0 && <div className="muted small">Keine Dateien gefunden.</div>}
          {files.map((m) => (
            <div key={m.id} className="card-list-item">
              <strong>{String(m.payload?.file_name || (m.kind === 'voice' ? 'Sprachnachricht' : 'Datei'))}</strong>
              <span className="muted small">{formatDateTime(m.timestamp)} • {formatBytes(Number(m.payload?.file_size || 0))}</span>
            </div>
          ))}
        </div>
      )}
      {tab === 'links' && (
        <div className="card-scroll">
          {links.length === 0 && <div className="muted small">Keine Links gefunden.</div>}
          {links.map((m) => (
            <div key={m.id} className="card-list-item">
              {extractUrls(m.text || '').map((u) => (
                <button key={u} className="link-btn" onClick={() => void window.squall.openExternal(u)}>{u}</button>
              ))}
              <span className="muted small">{formatDateTime(m.timestamp)}</span>
            </div>
          ))}
        </div>
      )}
      {tab === 'places' && (
        <div className="card-scroll">
          {places.length === 0 && <div className="muted small">Keine Orte oder Events gefunden.</div>}
          {places.map((m) => (
            <div key={m.id} className="card-list-item">
              {m.kind === 'location' ? (
                <><strong>{String(m.payload?.label || 'Standort')}</strong><span className="muted small">{String(m.payload?.address || '')}</span></>
              ) : (
                <><strong>{String(m.payload?.title || 'Event')}</strong><span className="muted small">{[formatEventDate(String(m.payload?.date || '')), String(m.payload?.time || '')].filter(Boolean).join(' ')}</span></>
              )}
              <span className="muted small">{formatDateTime(m.timestamp)}</span>
            </div>
          ))}
        </div>
      )}
      {viewer && (
        <div className="image-viewer" onClick={(e) => { if (e.target === e.currentTarget) { URL.revokeObjectURL(viewer.url); setViewer(null); } }}>
          <img src={viewer.url} alt="" />
          <div className="image-viewer-actions">
            <button className="btn primary" onClick={() => { URL.revokeObjectURL(viewer.url); setViewer(null); }}>{t('Schließen')}</button>
          </div>
        </div>
      )}
      {securityOpen && <SecurityModal number={number} contact={contact} onClose={() => setSecurityOpen(false)} showToast={showToast} refreshAll={refreshAll} />}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Attachment preview dialog
// ---------------------------------------------------------------------------

function AttachmentDialog({ attachment, peer, isGroup, groupName, defaultViewOnce, showToast, onClose, onSent }: {
  attachment: AttachmentInfo;
  peer: string;
  isGroup: boolean;
  groupName?: string;
  defaultViewOnce: boolean;
  showToast: (m: string, e?: boolean) => void;
  onClose: () => void;
  onSent: () => void;
}) {
  const [caption, setCaption] = useState('');
  const [viewOnce, setViewOnce] = useState(defaultViewOnce);
  const [stegoEnabled, setStegoEnabled] = useState(false);
  const [stegoText, setStegoText] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const isImage = isImageMime(attachment.mime, attachment.name);

  useEffect(() => {
    if (!isImage || attachment.bytes.length === 0) return;
    const url = bytesToBlobUrl(attachment.bytes, attachment.mime);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [attachment, isImage]);

  const send = async () => {
    if (stegoEnabled && isImage && !stegoText.trim()) { showToast('Bitte eine Geheimbotschaft eingeben.', true); return; }
    setBusy(true);
    try {
      let payload: Parameters<typeof window.squall.sendFile>[0];
      if (stegoEnabled && isImage && !isGroup) {
        const png = await embedStego(attachment.bytes, attachment.mime, peer, stegoText.trim());
        const base = attachment.name.replace(/\.[^.]+$/, '');
        payload = { peer, bytes: png, fileName: `${base}.png`, mime: 'image/png', caption, viewOnce, senderNumber: undefined };
      } else if (attachment.path && !stegoEnabled) {
        payload = { peer, path: attachment.path, fileName: attachment.name, mime: attachment.mime, caption, viewOnce };
      } else {
        payload = { peer, bytes: attachment.bytes, fileName: attachment.name, mime: attachment.mime, caption, viewOnce };
      }
      const res = await window.squall.sendFile(payload);
      if (!res.ok) { showToast(res.error || 'Datei konnte nicht gesendet werden.', true); return; }
      showToast('Datei gesendet.');
      onSent();
      onClose();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Datei konnte nicht gesendet werden.', true);
    } finally { setBusy(false); }
  };

  return (
    <Modal title="Anhang senden" onClose={onClose} width={520}>
      <div className="attach-preview">
        {isImage && previewUrl ? <img src={previewUrl} alt="" className="attach-image" /> : <div className="attach-file-icon"><Icon name="clip" size={36} /></div>}
        <div>
          <strong>{attachment.name}</strong>
          <div className="muted small">{formatBytes(attachment.size)} • {attachment.mime || 'application/octet-stream'}</div>
        </div>
      </div>
      <label className="field"><span>Begleittext (optional)</span><input value={caption} onChange={(e) => setCaption(e.target.value)} maxLength={2000} disabled={busy} /></label>
      <Toggle checked={viewOnce} onChange={setViewOnce} label="Als Einmal-Medium senden" />
      {isImage && !isGroup && (
        <>
          <Toggle checked={stegoEnabled} onChange={setStegoEnabled} label="Versteckte Nachricht im Bild (Steganografie)" />
          {stegoEnabled && (
            <label className="field"><span>Geheimbotschaft</span><textarea value={stegoText} onChange={(e) => setStegoText(e.target.value)} rows={3} maxLength={10000} placeholder="Wird verschlüsselt in den Bild-LSBs versteckt…" /></label>
          )}
        </>
      )}
      {isGroup && <p className="hint-text">Dateien werden in Gruppen ({groupName || 'Gruppe'}) nicht unterstützt.</p>}
      <div className="modal-foot inline">
        <button className="btn secondary" onClick={onClose} disabled={busy}>{t('Abbrechen')}</button>
        <button className="btn primary" onClick={() => void send()} disabled={busy || isGroup}>{busy ? 'Wird gesendet…' : 'Senden'}</button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Location and event dialogs
// ---------------------------------------------------------------------------

function LocationDialog({ peer, isGroup, showToast, onClose, onSent }: {
  peer: string;
  isGroup: boolean;
  showToast: (m: string, e?: boolean) => void;
  onClose: () => void;
  onSent: () => void;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GeoResult[]>([]);
  const [selected, setSelected] = useState<GeoResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const search = async () => {
    if (!query.trim()) return;
    setBusy(true); setError('');
    try {
      const res = await window.squall.geoSearch(query.trim());
      if (!res.ok) { setError(res.error || 'Ortssuche fehlgeschlagen.'); setResults([]); return; }
      setResults(res.results || []);
      if (!res.results || res.results.length === 0) setError('Keine Orte gefunden.');
    } catch { setError('Ortssuche fehlgeschlagen.'); }
    finally { setBusy(false); }
  };

  const send = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      if (isGroup) {
        const text = buildLocationSummaryText({ label: selected.name || selected.display_name, address: selected.display_name, lat: selected.lat, lon: selected.lon });
        const res = await window.squall.sendText(peer, text);
        if (!res.ok) { setError(res.error || 'Standort konnte nicht gesendet werden.'); return; }
      } else {
        const res = await window.squall.sendPayload(peer, {
          type: 'location',
          lat: selected.lat,
          lon: selected.lon,
          label: selected.name || selected.display_name || 'Standort',
          address: selected.display_name || ''
        });
        if (!res.ok) { setError(res.error || 'Standort konnte nicht gesendet werden.'); return; }
      }
      showToast('Standort gesendet.');
      onSent();
      onClose();
    } finally { setBusy(false); }
  };

  return (
    <Modal title="Standort teilen" onClose={onClose} width={520}>
      <p className="muted small">Standort nur über Adresssuche (kein GPS auf dem Desktop).</p>
      <div className="inline-form">
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Adresse oder Ort suchen…" onKeyDown={(e) => { if (e.key === 'Enter') void search(); }} />
        <button className="btn primary" disabled={busy || !query.trim()} onClick={() => void search()}>{busy ? 'Suche…' : 'Suchen'}</button>
      </div>
      {error && <div className="status-line error">{error}</div>}
      <div className="result-list">
        {results.map((r, i) => (
          <button key={i} className={`result-item ${selected === r ? 'active' : ''}`} onClick={() => setSelected(r)}>
            <strong>{r.name || r.display_name || `${r.lat}, ${r.lon}`}</strong>
            <span className="muted small">{r.display_name}</span>
          </button>
        ))}
      </div>
      {selected && <MapCard lat={selected.lat} lon={selected.lon} label={selected.name} address={selected.display_name} />}
      <div className="modal-foot inline">
        <button className="btn secondary" onClick={onClose}>{t('Abbrechen')}</button>
        <button className="btn primary" disabled={!selected || busy} onClick={() => void send()}>{t('Standort senden')}</button>
      </div>
    </Modal>
  );
}

function EventDialog({ peer, isGroup, showToast, onClose, onSent }: {
  peer: string;
  isGroup: boolean;
  showToast: (m: string, e?: boolean) => void;
  onClose: () => void;
  onSent: () => void;
}) {
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [location, setLocation] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const send = async () => {
    if (!title.trim()) { setError('Bitte einen Titel eingeben.'); return; }
    if (title.trim().length > 80) { setError('Titel darf maximal 80 Zeichen lang sein.'); return; }
    if (!date && !time) { setError('Bitte Datum und/oder Uhrzeit angeben.'); return; }
    if (location.length > 120) { setError('Ort darf maximal 120 Zeichen lang sein.'); return; }
    if (description.length > 500) { setError('Beschreibung darf maximal 500 Zeichen lang sein.'); return; }
    setBusy(true); setError('');
    try {
      const payload = { type: 'event', title: title.trim(), date, time, location: location.trim(), description: description.trim() };
      const res = isGroup
        ? await window.squall.sendText(peer, buildEventSummaryText(payload))
        : await window.squall.sendPayload(peer, payload);
      if (!res.ok) { setError(res.error || 'Event konnte nicht gesendet werden.'); return; }
      showToast('Event gesendet.');
      onSent();
      onClose();
    } finally { setBusy(false); }
  };

  return (
    <Modal title="Event teilen" onClose={onClose} width={500}>
      <label className="field"><span>Titel *</span><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} /></label>
      <div className="row-gap">
        <label className="field half"><span>Datum</span><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label className="field half"><span>Uhrzeit</span><input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
      </div>
      <label className="field"><span>Ort</span><input value={location} onChange={(e) => setLocation(e.target.value)} maxLength={120} /></label>
      <label className="field"><span>Beschreibung</span><textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} /></label>
      {error && <div className="status-line error">{error}</div>}
      <div className="modal-foot inline">
        <button className="btn secondary" onClick={onClose}>{t('Abbrechen')}</button>
        <button className="btn primary" disabled={busy} onClick={() => void send()}>{busy ? t('Wird gesendet…') : t('Event senden')}</button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Chat view
// ---------------------------------------------------------------------------

function ChatView({
  snapshot,
  activeKey,
  chats,
  showToast,
  typing,
  reloadTick,
  refreshAll,
  refreshChats,
  refreshSnapshot,
  onBack,
  onOpenSettings,
  onOpenGroups,
  onOpenContactCard,
  onOpenSecurity,
  onStartCall
}: {
  snapshot: AppSnapshot;
  activeKey: string;
  chats: ChatSummary[];
  showToast: (m: string, e?: boolean) => void;
  typing: Record<string, number>;
  reloadTick: number;
  refreshAll: () => Promise<void>;
  refreshChats: () => Promise<void>;
  refreshSnapshot: () => Promise<void>;
  onBack: () => void;
  onOpenSettings: () => void;
  onOpenGroups: () => void;
  onOpenContactCard: (number: string) => void;
  onOpenSecurity: (number: string) => void;
  onStartCall: (type: 'audio' | 'video', peer: string) => void;
}) {
  const isGroup = activeKey.startsWith('grp:');
  const groupId = isGroup ? activeKey.slice(4) : '';
  const group = isGroup ? snapshot.groups.find((g) => g.id === groupId) : undefined;
  const contact = !isGroup ? snapshot.contacts.find((c) => c.number === activeKey) : undefined;
  const chatSummary = chats.find((c) => c.key === activeKey);
  const peerName = isGroup ? (group?.name || chatSummary?.name || 'Gruppe') : (contact ? displayNameFor(contact, activeKey) : chatSummary?.name || activeKey);
  const isDirect = !isGroup;

  const [messages, setMessages] = useState<MessageView[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [roomId, setRoomId] = useState('');
  const [retentionMode, setRetentionMode] = useState('forever');
  const [retentionSeconds, setRetentionSeconds] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [senderNumber, setSenderNumber] = useState(snapshot.user.main_number);
  const [viewOnceFlag, setViewOnceFlag] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [attachment, setAttachment] = useState<AttachmentInfo | null>(null);
  const [attachmentError, setAttachmentError] = useState('');
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [sending, setSending] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const recordCancelRef = useRef(false);
  const lastTypingRef = useRef(0);
  const messagesRef = useRef<MessageView[]>([]);
  messagesRef.current = messages;
  const [modal, setModal] = useState<'contactCard' | 'security' | 'retention' | 'location' | 'event' | 'chatInfo' | null>(null);
  const [retMode, setRetMode] = useState<'forever' | 'view_once' | 'duration'>('forever');
  const [retSeconds, setRetSeconds] = useState<3600 | 86400 | 604800 | 2592000>(86400);
  const [keyWarning, setKeyWarning] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const firstLoadRef = useRef(true);

  const mergeMessages = useCallback((incoming: MessageView[], replace: boolean) => {
    setMessages((prev) => {
      const base = replace ? [] : prev;
      const map = new Map<string, MessageView>();
      for (const m of base) map.set(m.id, m);
      for (const m of incoming) {
        if (!m) continue;
        if (m.id && map.has(m.id)) {
          map.set(m.id, { ...map.get(m.id)!, ...m });
        } else if (!m.id) {
          map.set(`anon-${m.timestamp}-${m.text.slice(0, 12)}`, m);
        } else {
          map.set(m.id, m);
        }
      }
      const list = [...map.values()].sort((a, b) => a.timestamp - b.timestamp);
      return list;
    });
  }, []);

  const loadHistory = useCallback(async (before?: string) => {
    if (!isGroup && (activeKey === 'support' || !activeKey)) return;
    setLoading(true);
    setLoadError('');
    try {
      const res: HistoryResult = isGroup
        ? await window.squall.getGroupHistory(groupId)
        : await window.squall.getHistory(activeKey, before);
      const now = Date.now();
      const fresh = (res.messages || []).filter((m) => !m.expiresAt || m.expiresAt > now);
      if (before) mergeMessages(fresh, false);
      else mergeMessages(fresh, true);
      setHasMore(!!res.hasMore);
      setNextBefore(res.nextBefore || null);
      if (res.roomId) setRoomId(res.roomId);
      setRetentionMode(res.retentionMode || 'forever');
      setRetentionSeconds(res.retentionSeconds ?? null);
      if (res.retentionMode) setRetMode(res.retentionMode as 'forever' | 'view_once' | 'duration');
      if (res.retentionSeconds) setRetSeconds(res.retentionSeconds as 3600 | 86400 | 604800 | 2592000);
      if (!before) {
        setTimeout(() => {
          if (firstLoadRef.current) {
            firstLoadRef.current = false;
            bottomRef.current?.scrollIntoView({ block: 'end' });
          }
        }, 50);
      }
    } catch {
      setLoadError('Verlauf konnte nicht geladen werden. Bitte Verbindung prüfen.');
    } finally {
      setLoading(false);
    }
  }, [activeKey, groupId, isGroup, mergeMessages]);

  // chat switch + history loading
  useEffect(() => {
    firstLoadRef.current = true;
    setMessages([]);
    setText('');
    setAttachment(null);
    setAttachmentError('');
    setKeyWarning(false);
    setRoomId('');
    setHasMore(false);
    setNextBefore(null);
    setSearchQuery('');
    void window.squall.setActiveChat(activeKey).catch(() => {});
    void loadHistory();
    if (!isGroup && contact) {
      setModal(null);
      void window.squall.refreshContact(activeKey).then(async (res) => {
        if (res.ok) {
          if (res.status === 'changed') {
            setKeyWarning(true);
            showToast(t('Sicherheitsnummer hat sich geändert!'), true);
          }
          await refreshAll();
        }
      }).catch(() => {});
    }
    return () => {
      void window.squall.setActiveChat(null).catch(() => {});
    };
  }, [activeKey]);

  // refresh trigger
  useEffect(() => {
    if (reloadTick === 0) return;
    void loadHistory();
  }, [reloadTick]);

  // stop recorder on unmount / window blur (Anruf, Hintergrund)
  const cancelRecording = useCallback(() => {
    recordCancelRef.current = true;
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch { /* ignore */ }
    }
    if (recordTimerRef.current) { window.clearInterval(recordTimerRef.current); recordTimerRef.current = null; }
    recordStreamRef.current?.getTracks().forEach((t) => t.stop());
    recordStreamRef.current = null;
    recorderRef.current = null;
    setRecording(false);
    setRecordSeconds(0);
    void window.squall.stopVoiceSession().catch(() => {});
  }, []);

  useEffect(() => {
    const onBlur = () => { if (recorderRef.current) cancelRecording(); };
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      if (recorderRef.current) cancelRecording();
    };
  }, [cancelRecording]);

  // expiry sweep
  useEffect(() => {
    const t = setInterval(() => {
      const now = Date.now();
      setMessages((prev) => prev.filter((m) => !m.expiresAt || m.expiresAt > now));
    }, 15000);
    return () => clearInterval(t);
  }, []);

  const sendText = async () => {
    const body = text.trim();
    if (!body || sending) return;
    const tempId = `temp-${Date.now()}`;
    const temp: MessageView = {
      id: tempId,
      roomId,
      peer: activeKey,
      conversationKey: activeKey,
      own: true,
      senderNumber,
      recipientNumber: activeKey,
      timestamp: Date.now(),
      kind: 'text',
      text: body,
      status: 'sending',
      viewOnce: false
    };
    setMessages((prev) => [...prev, temp]);
    setText('');
    setSending(true);
    setTimeout(() => bottomRef.current?.scrollIntoView({ block: 'end' }), 30);
    try {
      const res = await window.squall.sendText(activeKey, body, senderNumber || undefined);
      setMessages((prev) => {
        const without = prev.filter((m) => m.id !== tempId);
        if (res.ok && res.message) {
          if (without.some((m) => m.id === res.message!.id)) return without;
          return [...without, res.message].sort((a, b) => a.timestamp - b.timestamp);
        }
        return [...without, { ...temp, status: 'failed' }];
      });
      if (!res.ok) showToast(res.error || 'Nachricht konnte nicht gesendet werden.', true);
      else void refreshChats();
    } catch {
      setMessages((prev) => prev.map((m) => (m.id === tempId ? { ...m, status: 'failed' } : m)));
      showToast('Nachricht konnte nicht gesendet werden.', true);
    } finally {
      setSending(false);
    }
  };

  const retryMessage = async (msg: MessageView) => {
    setMessages((prev) => prev.filter((m) => m.id !== msg.id));
    if (msg.kind === 'text') {
      setText(msg.text);
      await Promise.resolve();
    }
  };

  const deleteMessage = async (msg: MessageView) => {
    if (!window.confirm('Nachricht wirklich löschen?')) return;
    const res = await window.squall.deleteMessage(activeKey, msg.id);
    if (res.ok) {
      setMessages((prev) => prev.filter((m) => m.id !== msg.id));
      showToast('Nachricht gelöscht.');
      void refreshChats();
    } else showToast(res.error || 'Löschen fehlgeschlagen.', true);
  };

  const onComposerChange = (value: string) => {
    setText(value);
    if (!isDirect || isGroup) return;
    const now = Date.now();
    if (now - lastTypingRef.current > 2000) {
      lastTypingRef.current = now;
      void window.squall.sendTyping(activeKey).catch(() => {});
    }
  };

  const acceptAttachment = async (info: AttachmentInfo | null) => {
    setAttachmentError('');
    if (!info) return;
    if (sqf1PaddedLength(info.size) + MEDIA_OVERHEAD_BYTES > MAX_UPLOAD_BYTES) {
      setAttachmentError('Datei ist zu groß (max. 25 MB).');
      showToast('Datei ist zu groß (max. 25 MB).', true);
      return;
    }
    if (info.size === 0) {
      setAttachmentError('Datei ist leer.');
      return;
    }
    setAttachment(info);
  };

  const pickFile = async () => {
    if (isGroup) { showToast('Dateien werden in Gruppen nicht unterstützt.', true); return; }
    try {
      const info = await window.squall.pickFile();
      await acceptAttachment(info);
    } catch { showToast('Datei konnte nicht ausgewählt werden.', true); }
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (isGroup) { showToast('Dateien werden in Gruppen nicht unterstützt.', true); return; }
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      const file = files[0]!;
      const p = window.squall.getPathForFile(file);
      if (p) {
        const res = await window.squall.inspectPath(p);
        if (res.ok && res.info) await acceptAttachment(res.info);
        else showToast(res.error || 'Datei kann nicht verwendet werden.', true);
      } else {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          await acceptAttachment({ name: file.name, size: bytes.length, mime: file.type || 'application/octet-stream', bytes });
        } catch { showToast('Datei kann nicht gelesen werden.', true); }
      }
      return;
    }
    const droppedText = e.dataTransfer.getData('text/plain');
    if (droppedText) onComposerChange((text ? `${text} ` : '') + droppedText);
  };

  const onPaste = async (e: React.ClipboardEvent) => {
    if (isGroup) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            await acceptAttachment({ name: file.name || `einfuegen-${Date.now()}.png`, size: bytes.length, mime: file.type || 'image/png', bytes });
          } catch { showToast('Bild aus Zwischenablage konnte nicht gelesen werden.', true); }
        }
        return;
      }
    }
  };

  const pasteClipboardImage = async () => {
    const info = await window.squall.readClipboardImage();
    if (!info) { showToast('Kein Bild in der Zwischenablage.', true); return; }
    await acceptAttachment(info);
  };

  const startRecording = async () => {
    if (isGroup) return;
    try {
      const sessionRes = await window.squall.startVoiceSession();
      if (!sessionRes.ok) { showToast('Aufnahme konnte nicht gestartet werden.', true); return; }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      recordStreamRef.current = stream;
      const candidates = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'];
      const mime = candidates.find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) || '';
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recorderRef.current = rec;
      recordChunksRef.current = [];
      recordCancelRef.current = false;
      setRecordSeconds(0);
      rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) recordChunksRef.current.push(e.data); };
      rec.onerror = () => { showToast('Aufnahmefehler.', true); cancelRecording(); };
      rec.onstop = async () => {
        if (recordTimerRef.current) { window.clearInterval(recordTimerRef.current); recordTimerRef.current = null; }
        stream.getTracks().forEach((t) => t.stop());
        recordStreamRef.current = null;
        recorderRef.current = null;
        const seconds = Math.max(0, (Date.now() - recordStartedAt) / 1000);
        setRecording(false);
        setRecordSeconds(0);
        try { await window.squall.stopVoiceSession(); } catch { /* ignore */ }
        if (recordCancelRef.current) return;
        const blob = new Blob(recordChunksRef.current, { type: rec.mimeType || mime || 'audio/webm' });
        if (blob.size === 0) return;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        setSending(true);
        try {
          const res = await window.squall.sendVoice({ peer: activeKey, bytes, duration: seconds, mime: blob.type || 'audio/webm', viewOnce: viewOnceFlag, senderNumber });
          if (res.ok) { showToast('Sprachnachricht gesendet.'); setViewOnceFlag(false); void loadHistory(); void refreshChats(); }
          else showToast(res.error || 'Sprachnachricht konnte nicht gesendet werden.', true);
        } finally { setSending(false); }
      };
      const recordStartedAt = Date.now();
      rec.start(250);
      setRecording(true);
      recordTimerRef.current = window.setInterval(() => setRecordSeconds(Math.floor((Date.now() - recordStartedAt) / 1000)), 250);
    } catch {
      showToast('Mikrofon nicht verfügbar oder Berechtigung verweigert.', true);
      await window.squall.stopVoiceSession().catch(() => {});
    }
  };

  const stopRecording = (cancel: boolean) => {
    recordCancelRef.current = cancel;
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
    else cancelRecording();
  };

  const saveRetention = async () => {
    if (!roomId) { showToast('Raum-ID nicht verfügbar.', true); return; }
    const res = await window.squall.setRetention(roomId, retMode, retMode === 'duration' ? retSeconds : undefined, activeKey);
    if (res.ok) {
      showToast('Aufbewahrung aktualisiert.');
      setRetentionMode(res.retentionMode || retMode);
      setModal(null);
      void loadHistory();
    } else showToast(res.error || 'Aufbewahrung konnte nicht geändert werden.', true);
  };

  const deleteChat = async () => {
    if (!window.confirm('Diesen Chat wirklich löschen? Der Verlauf wird auch lokal entfernt.')) return;
    const res = await window.squall.deleteChat(roomId || activeKey, activeKey);
    if (res.ok) {
      showToast('Chat gelöscht.');
      setModal(null);
      await refreshAll();
      onBack();
    } else showToast(res.error || 'Chat konnte nicht gelöscht werden.', true);
  };

  const startCallHere = (type: 'audio' | 'video') => {
    if (isGroup) onStartCall(type, groupId);
    else onStartCall(type, activeKey);
  };

  const typingActive = typing[activeKey] && Date.now() - (typing[activeKey] || 0) < 5000;
  const filtered = searchQuery.trim()
    ? messages.filter((m) => (m.text || '').toLowerCase().includes(searchQuery.trim().toLowerCase()))
    : messages;

  // Build date-separated message list
  const rendered: React.ReactNode[] = [];
  let lastDay = '';
  for (const m of filtered) {
    const day = formatDay(m.timestamp);
    if (day !== lastDay) {
      lastDay = day;
      rendered.push(<div key={`day-${m.id}`} className="date-separator"><span>{day}</span></div>);
    }
    const senderContact = m.own ? undefined : snapshot.contacts.find((c) => c.number === m.senderNumber);
    rendered.push(
      <MessageBubble
        key={m.id}
        msg={m}
        peerKey={activeKey}
        contact={senderContact}
        isGroup={isGroup}
        groupName={group?.name}
        showToast={showToast}
        onDelete={(x) => void deleteMessage(x)}
        onRetry={(x) => void retryMessage(x)}
        onConsumed={() => void loadHistory()}
      />
    );
  }

  const burners = activeBurners(snapshot.burners);
  const supportSelected = activeKey === 'support';
  const verifyStatus = contact?.keyChanged ? 'changed' : (snapshot.contacts.find((c) => c.number === activeKey)?.keyChanged ? 'changed' : chatSummary?.verified);

  if (supportSelected) {
    return <SupportPanel snapshot={snapshot} showToast={showToast} refreshSnapshot={refreshSnapshot} onBack={onBack} />;
  }

  return (
    <div className="chat-view" onDragOver={(e) => { e.preventDefault(); if (!isGroup) setDragOver(true); }} onDragLeave={() => setDragOver(false)} onDrop={(e) => void onDrop(e)}>
      <header className="chat-header">
        <button className="icon-btn back-btn" onClick={onBack} aria-label={t('Zurück')}><Icon name="back" /></button>
        <Avatar name={peerName} userId={contact?.userId} version={contact?.avatarUpdatedAt} size={40} />
        <div className="chat-title">
          <strong>{peerName}</strong>
          <span className="muted small">
            {isGroup ? `${group?.members.length || 0} ${t('Mitglied(er)')}` : `ID: ${activeKey}`}
            {verifyStatus === 'verified' && <span className="badge badge-ok">{t('Verifiziert')}</span>}
            {verifyStatus === 'changed' && <span className="badge badge-danger">{t('Schlüssel geändert')}</span>}
          </span>
        </div>
        <div className="chat-header-actions">
          {!isGroup && <button className="icon-btn" title={t('Kontaktkarte')} aria-label={t('Kontaktkarte')} onClick={() => onOpenContactCard(activeKey)}><Icon name="info" /></button>}
          <button className="icon-btn" title={t('Sprachanruf')} aria-label={t('Sprachanruf')} onClick={() => startCallHere('audio')}><Icon name="phone" /></button>
          <button className="icon-btn" title={t('Videoanruf')} aria-label={t('Videoanruf')} onClick={() => startCallHere('video')}><Icon name="video" /></button>
          {isGroup && <button className="icon-btn" title={t('Gruppe verwalten')} aria-label={t('Gruppe verwalten')} onClick={onOpenGroups}><Icon name="users" /></button>}
          <button className="icon-btn" title={t('Chat-Optionen')} aria-label={t('Chat-Optionen')} onClick={() => setModal('chatInfo')}><Icon name="menu" /></button>
        </div>
      </header>
      {(keyWarning || verifyStatus === 'changed') && (
        <div className="warning-box chat-warning">
          <Icon name="alert" size={16} />
          <span>{t('Sicherheitsnummer hat sich geändert. Bitte prüfe die Sicherheitsnummer, bevor du sensible Daten sendest.')}</span>
          {!isGroup && <button className="btn tiny secondary" onClick={() => onOpenSecurity(activeKey)}>{t('Sicherheitsnummer prüfen')}</button>}
        </div>
      )}
      <div className="chat-search-row">
        <div className="search-box">
          <Icon name="search" size={15} />
          <input value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder={t('In diesem Chat suchen…')} />
          {searchQuery && <button className="icon-btn tiny" onClick={() => setSearchQuery('')} aria-label={t('Suche leeren')}><Icon name="x" size={13} /></button>}
        </div>
      </div>
      <div className="chat-messages" ref={scrollRef}>
        {snapshot.settings.watermark && <WatermarkOverlay user={snapshot.user} />}
        {hasMore && (
          <div className="load-older">
            <button className="btn small secondary" disabled={loading} onClick={() => void loadHistory(nextBefore || undefined)}>{loading ? t('Lade…') : t('Ältere Nachrichten laden')}</button>
          </div>
        )}
        {loading && messages.length === 0 && <div className="center-inline"><div className="spinner" /></div>}
        {loadError && <div className="status-line error center-inline">{loadError}</div>}
        {!loading && !loadError && messages.length === 0 && (
          <div className="empty-chat">
            <Icon name="lock" size={28} />
            <strong>{t('Noch keine Nachrichten')}</strong>
            <span className="muted small">{isGroup ? t('Schreibe die erste Nachricht in die Gruppe.') : t('Nachrichten sind Ende-zu-Ende verschlüsselt.')}</span>
          </div>
        )}
        {rendered}
        {typingActive && !isGroup && <div className="typing-indicator">{peerName} {t('tippt gerade…')}</div>}
        <div ref={bottomRef} />
      </div>
      {dragOver && <div className="drop-overlay">{t('Datei hier ablegen, um sie als Anhang zu senden')}</div>}
      <div className="composer">
        {recording ? (
          <div className="recording-bar">
            <span className="rec-dot" /> <strong>Aufnahme läuft: {String(Math.floor(recordSeconds / 60)).padStart(2, '0')}:{String(recordSeconds % 60).padStart(2, '0')}</strong>
            <div className="row-gap">
              <button className="btn small secondary" onClick={() => stopRecording(true)}>{t('Abbrechen')}</button>
              <button className="btn small primary" onClick={() => stopRecording(false)}>{t('Senden')}</button>
            </div>
          </div>
        ) : (
          <>
            <div className="composer-side">
              {!isGroup && <button className="icon-btn" title={t('Datei anhängen')} aria-label={t('Datei anhängen')} onClick={() => void pickFile()}><Icon name="clip" /></button>}
              {!isGroup && <button className="icon-btn" title={t('Bild aus Zwischenablage')} aria-label={t('Bild aus Zwischenablage')} onClick={() => void pasteClipboardImage()}><Icon name="camera" /></button>}
            </div>
            <div className="composer-main">
              <textarea
                value={text}
                onChange={(e) => onComposerChange(e.target.value)}
                onPaste={(e) => void onPaste(e)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendText();
                  }
                }}
                placeholder={isGroup ? t('Nachricht an die Gruppe…') : t('Nachricht schreiben…')}
                rows={1}
                maxLength={100000}
              />
              <div className="composer-options">
                <button className={`chip-btn ${viewOnceFlag ? 'active' : ''}`} title="Nächste Datei/Sprachnachricht als Einmal-Medium senden" onClick={() => setViewOnceFlag((v) => !v)}>{t('1 · Einmal')}</button>
                <select className="sender-select" value={senderNumber} onChange={(e) => setSenderNumber(e.target.value)} title={t('Senden als')}>
                  <option value={snapshot.user.main_number}>{t('Haupt-ID')} ({snapshot.user.main_number})</option>
                  {burners.map((b) => (
                    <option key={b.id} value={b.burner_number}>Burner {b.burner_number}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="composer-side">
              {!isGroup && <button className="icon-btn" title={t('Sprachnachricht aufnehmen')} aria-label={t('Sprachnachricht aufnehmen')} disabled={sending} onClick={() => void startRecording()}><Icon name="mic" /></button>}
              <button className="btn primary send-btn" title={t('Senden (Enter)')} aria-label={t('Senden')} disabled={!text.trim() || sending} onClick={() => void sendText()}><Icon name="send" size={18} /></button>
            </div>
          </>
        )}
        {attachmentError && <div className="composer-error">{attachmentError}</div>}
      </div>
      {attachment && (
        <AttachmentDialog
          attachment={attachment}
          peer={activeKey}
          isGroup={isGroup}
          groupName={group?.name}
          defaultViewOnce={viewOnceFlag}
          showToast={showToast}
          onClose={() => setAttachment(null)}
          onSent={() => { setViewOnceFlag(false); void loadHistory(); void refreshChats(); }}
        />
      )}
      {modal === 'contactCard' && !isGroup && (
        <ContactCardModal
          number={activeKey}
          contact={contact}
          snapshot={snapshot}
          onClose={() => setModal(null)}
          showToast={showToast}
          refreshAll={refreshAll}
          onStartCall={(t) => { setModal(null); startCallHere(t); }}
          onOpenChat={() => setModal(null)}
        />
      )}
      {modal === 'security' && !isGroup && (
        <SecurityModal number={activeKey} contact={contact} onClose={() => setModal(null)} showToast={showToast} refreshAll={refreshAll} />
      )}
      {modal === 'retention' && (
        <Modal title={t('Aufbewahrung')} onClose={() => setModal(null)} width={460}>
          <p className="muted small">Danach werden Nachrichten serverseitig gelöscht. Abgelaufene Nachrichten verschwinden bei beiden Teilnehmern.</p>
          <label className="field">
            <span>{t('Modus')}</span>
            <select value={retMode} onChange={(e) => setRetMode(e.target.value as 'forever' | 'view_once' | 'duration')}>
              <option value="forever">{t('Dauerhaft')}</option>
              <option value="view_once">{t('Nach Ansehen löschen')}</option>
              <option value="duration">{t('Nach Zeit löschen')}</option>
            </select>
          </label>
          {retMode === 'duration' && (
            <label className="field">
              <span>{t('Dauer')}</span>
              <select value={retSeconds} onChange={(e) => setRetSeconds(Number(e.target.value) as 3600 | 86400 | 604800 | 2592000)}>
                <option value={3600}>{t('1 Stunde')}</option>
                <option value={86400}>{t('24 Stunden')}</option>
                <option value={604800}>{t('7 Tage')}</option>
                <option value={2592000}>{t('30 Tage')}</option>
              </select>
            </label>
          )}
          <div className="modal-foot inline">
            <button className="btn secondary" onClick={() => setModal(null)}>{t('Abbrechen')}</button>
            <button className="btn primary" onClick={() => void saveRetention()}>{t('Speichern')}</button>
          </div>
        </Modal>
      )}
      {modal === 'chatInfo' && (
        <Modal title={isGroup ? t('Gruppen-Optionen') : t('Chat-Optionen')} onClose={() => setModal(null)} width={420}>
          {!isGroup ? (
            <>
              <button className="menu-item" onClick={() => { setModal('contactCard'); }}>{t('Kontaktkarte öffnen')}</button>
              <button className="menu-item" onClick={() => { setModal('security'); }}>{t('Sicherheitsnummer anzeigen')}</button>
              <button className="menu-item" onClick={() => { setModal('retention'); }}>{t('Aufbewahrung ändern')}</button>
              <button className="menu-item" onClick={() => { setModal('location'); }}>{t('Standort senden')}</button>
              <button className="menu-item" onClick={() => { setModal('event'); }}>{t('Event senden')}</button>
              <button className="menu-item danger-text" onClick={() => void deleteChat()}>{t('Chat löschen')}</button>
              <div className="muted small">{t('Aktuelle Aufbewahrung')}: {retentionMode === 'forever' ? t('Dauerhaft') : retentionMode === 'view_once' ? t('Nach Ansehen löschen') : `${Math.round((retentionSeconds || 0) / 3600)} h`}</div>
            </>
          ) : (
            <>
              <button className="menu-item" onClick={() => { setModal('location'); }}>{t('Standort als Text senden')}</button>
              <button className="menu-item" onClick={() => { setModal('event'); }}>{t('Event als Text senden')}</button>
              <button className="menu-item" onClick={() => { setModal(null); onOpenGroups(); }}>{t('Gruppe verwalten')}</button>
            </>
          )}
        </Modal>
      )}
      {modal === 'location' && (
        <LocationDialog peer={activeKey} isGroup={isGroup} showToast={showToast} onClose={() => setModal(null)} onSent={() => { void loadHistory(); void refreshChats(); }} />
      )}
      {modal === 'event' && (
        <EventDialog peer={activeKey} isGroup={isGroup} showToast={showToast} onClose={() => setModal(null)} onSent={() => { void loadHistory(); void refreshChats(); }} />
      )}
      {contact && !isGroup && modal === null && (
        <input type="hidden" value={contact.number} />
      )}
      <button className="hidden-open-settings" onClick={onOpenSettings} aria-hidden="true" tabIndex={-1} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// QR Scanner
// ---------------------------------------------------------------------------

function QrScannerModal({ onClose, onResult }: { onClose: () => void; onResult: (text: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const stoppedRef = useRef(false);
  const [status, setStatus] = useState('Kamera wird gestartet…');
  const [manual, setManual] = useState('');

  const stop = useCallback(async () => {
    if (stoppedRef.current) return;
    stoppedRef.current = true;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    try { await window.squall.stopQrSession(); } catch { /* ignore */ }
  }, []);

  const closeAll = useCallback(async () => {
    await stop();
    onClose();
  }, [onClose, stop]);

  useEffect(() => {
    let cancelled = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const tick = () => {
      if (cancelled || stoppedRef.current) return;
      const video = videoRef.current;
      if (video && video.readyState >= 2 && ctx) {
        const w = Math.min(480, video.videoWidth || 480);
        const h = Math.round(w * ((video.videoHeight || 360) / (video.videoWidth || 480)));
        canvas.width = w; canvas.height = h;
        ctx.drawImage(video, 0, 0, w, h);
        const img = ctx.getImageData(0, 0, w, h);
        const code = jsQR(img.data, w, h);
        if (code && code.data) {
          const text = code.data.trim();
          void stop().then(() => onResult(text));
          return;
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    const startCamera = async () => {
      try {
        const session = await window.squall.startQrSession();
        if (!session.ok) { setStatus('QR-Scan-Sitzung konnte nicht gestartet werden.'); return; }
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
        });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); await window.squall.stopQrSession(); return; }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setStatus('Kamera aktiv – QR-Code in den Rahmen halten.');
        rafRef.current = requestAnimationFrame(tick);
      } catch {
        setStatus('Kamera nicht verfügbar oder Berechtigung verweigert. Du kannst den Code manuell eingeben.');
        await window.squall.stopQrSession().catch(() => {});
      }
    };
    void startCamera();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') void closeAll(); };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKey);
      void stop();
    };
  }, [closeAll, onResult, stop]);

  const useManual = async () => {
    if (!manual.trim()) return;
    await stop();
    onResult(manual.trim());
  };

  return (
    <Modal title={t('QR-Code scannen')} onClose={() => void closeAll()} width={460}>
      <div className="qr-scanner">
        <video ref={videoRef} muted playsInline className="qr-video" />
        <div className="qr-frame" />
      </div>
      <div className="status-line">{status}</div>
      <div className="inline-form">
        <input value={manual} onChange={(e) => setManual(e.target.value)} placeholder={t('Oder Nummer / Nutzername / squall://chat/… eingeben')} />
        <button className="btn secondary" disabled={!manual.trim()} onClick={() => void useManual()}>{t('Übernehmen')}</button>
      </div>
      <div className="modal-foot inline">
        <button className="btn secondary" onClick={() => void closeAll()}>{t('Abbrechen (Esc)')}</button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// QR display, burners, groups, new chat modals
// ---------------------------------------------------------------------------

function QrModal({ snapshot, showToast, onClose }: { snapshot: AppSnapshot; showToast: (m: string, e?: boolean) => void; onClose: () => void }) {
  const burners = activeBurners(snapshot.burners);
  const [selected, setSelected] = useState(snapshot.user.main_number);
  const [dataUrl, setDataUrl] = useState('');
  const [error, setError] = useState('');
  const allNumbers = useMemo(() => {
    const list = [{ label: `Haupt-ID ${snapshot.user.main_number}`, value: snapshot.user.main_number }];
    for (const b of burners) list.push({ label: `Burner ${b.burner_number}`, value: b.burner_number });
    return list;
  }, [snapshot.user.main_number, burners]);

  useEffect(() => {
    let active = true;
    setDataUrl(''); setError('');
    void window.squall.generateQr(selected).then((res) => {
      if (!active) return;
      if (res.ok && res.dataUrl) setDataUrl(res.dataUrl);
      else setError(res.error || 'QR-Code konnte nicht erzeugt werden.');
    }).catch(() => { if (active) setError('QR-Code konnte nicht erzeugt werden.'); });
    return () => { active = false; };
  }, [selected]);

  return (
    <Modal title={t('Mein QR-Code')} onClose={onClose} width={420}>
      <div className="field">
        <span>{t('Nummer wählen')}</span>
        <select value={selected} onChange={(e) => setSelected(e.target.value)}>
          {allNumbers.map((n) => <option key={n.value} value={n.value}>{n.label}</option>)}
        </select>
      </div>
      {error && <div className="status-line error">{error}</div>}
      {dataUrl && <div className="qr-display"><img src={dataUrl} alt="QR-Code" width={220} height={220} /></div>}
      <div className="qr-number-row">
        <code>{selected}</code>
        <button className="btn small secondary" onClick={() => { void window.squall.copyText(selected); showToast(t('Nummer kopiert.')); }}><Icon name="copy" size={14} /> Kopieren</button>
      </div>
      <p className="muted small">{t('Andere scannen diesen Code im Bereich „Neuer Chat“ und können dir direkt schreiben.')}</p>
    </Modal>
  );
}

function BurnerModal({ snapshot, showToast, refreshSnapshot, onClose }: {
  snapshot: AppSnapshot;
  showToast: (m: string, e?: boolean) => void;
  refreshSnapshot: () => Promise<void>;
  onClose: () => void;
}) {
  const [burners, setBurners] = useState<BurnerRecord[]>(snapshot.burners);
  const [ttl, setTtl] = useState<'none' | '1h' | '24h' | '7d'>('24h');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    const res = await window.squall.listBurners();
    if (res.ok && res.burners) setBurners(res.burners);
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => { setBurners(snapshot.burners); }, [snapshot.burners]);

  const create = async () => {
    setBusy(true); setError('');
    try {
      const res = await window.squall.createBurner(ttl);
      if (!res.ok) { setError(res.error || 'Burner-ID konnte nicht erstellt werden.'); return; }
      if (res.burners) setBurners(res.burners);
      showToast('Burner-ID erstellt.');
      await refreshSnapshot();
    } finally { setBusy(false); }
  };

  const disable = async (id: string) => {
    setBusy(true); setError('');
    try {
      const res = await window.squall.disableBurner(id);
      if (!res.ok) { setError(res.error || 'Burner-ID konnte nicht deaktiviert werden.'); return; }
      if (res.burners) setBurners(res.burners);
      showToast('Burner-ID deaktiviert.');
      await refreshSnapshot();
    } finally { setBusy(false); }
  };

  const now = Date.now();
  return (
    <Modal title={t('Burner-IDs')} onClose={onClose} width={520}>
      <p className="muted small">{t('Temporäre 8-stellige Einweg-Nummern. Beim Senden kannst du unter „Senden als“ eine aktive Burner-ID wählen.')}</p>
      <div className="inline-form">
        <select value={ttl} onChange={(e) => setTtl(e.target.value as 'none' | '1h' | '24h' | '7d')}>
          <option value="none">{t('Unbegrenzt')}</option>
          <option value="1h">{t('1 Stunde')}</option>
          <option value="24h">{t('24 Stunden')}</option>
          <option value="7d">{t('7 Tage')}</option>
        </select>
        <button className="btn primary" disabled={busy} onClick={() => void create()}>{t('Neue Burner-ID erzeugen')}</button>
      </div>
      {error && <div className="status-line error">{error}</div>}
      <div className="card-scroll">
        {burners.length === 0 && <div className="muted small">{t('Noch keine Burner-IDs erstellt.')}</div>}
        {burners.map((b) => {
          const expired = !!b.expires_at && Date.parse(b.expires_at) <= now;
          const active = b.active && !expired;
          return (
            <div key={b.id} className="burner-row">
              <div>
                <code>{b.burner_number}</code>
                <div className="muted small">
                  {active ? (b.expires_at ? `Aktiv bis ${formatDateTime(Date.parse(b.expires_at))}` : 'Aktiv (unbegrenzt)') : expired ? 'Abgelaufen' : 'Deaktiviert'}
                </div>
                {!active && <span className="badge badge-danger">{t('Inaktiv')}</span>}
              </div>
              <div className="row-gap">
                <button className="btn small secondary" onClick={() => { void window.squall.copyText(b.burner_number); showToast(t('Nummer kopiert.')); }}>{t('Kopieren')}</button>
                {b.active && !expired && <button className="btn small danger" disabled={busy} onClick={() => void disable(b.id)}>{t('Deaktivieren')}</button>}
              </div>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

function GroupsModal({ snapshot, showToast, refreshAll, onOpenGroup, onClose }: {
  snapshot: AppSnapshot;
  showToast: (m: string, e?: boolean) => void;
  refreshAll: () => Promise<void>;
  onOpenGroup: (groupId: string) => void;
  onClose: () => void;
}) {
  const contacts = dedupeContacts(snapshot.contacts).filter((c) => !c.isSupport && c.number !== snapshot.user.main_number);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editMembers, setEditMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const toggle = (num: string, list: string[], setList: (v: string[]) => void) => {
    setList(list.includes(num) ? list.filter((n) => n !== num) : [...list, num]);
  };

  const create = async () => {
    const n = name.trim();
    if (!n) { setError('Bitte einen Gruppennamen eingeben.'); return; }
    if (n.length > 40) { setError('Name darf maximal 40 Zeichen lang sein.'); return; }
    if (selected.length === 0) { setError('Bitte mindestens einen Kontakt auswählen.'); return; }
    setBusy(true); setError('');
    try {
      const res = await window.squall.createGroup(n, selected);
      if (!res.ok) { setError(res.error || 'Gruppe konnte nicht erstellt werden.'); return; }
      showToast('Gruppe erstellt.');
      setName(''); setSelected([]);
      await refreshAll();
    } finally { setBusy(false); }
  };

  const startEdit = (id: string, gname: string, members: string[]) => {
    setEditingId(id); setEditName(gname); setEditMembers([...members]);
  };

  const saveEdit = async () => {
    if (!editingId) return;
    if (!editName.trim()) { showToast('Name darf nicht leer sein.', true); return; }
    if (editMembers.length === 0) { showToast('Mindestens ein Mitglied erforderlich.', true); return; }
    setBusy(true);
    try {
      const res = await window.squall.updateGroup({ id: editingId, name: editName.trim(), members: editMembers });
      if (!res.ok) { showToast(res.error || 'Gruppe konnte nicht aktualisiert werden.', true); return; }
      showToast('Gruppe aktualisiert.');
      setEditingId(null);
      await refreshAll();
    } finally { setBusy(false); }
  };

  const del = async (id: string, gname: string) => {
    if (!window.confirm(`Gruppe „${gname}“ wirklich löschen? Der lokale Gruppenverlauf wird entfernt.`)) return;
    const res = await window.squall.deleteGroup(id);
    if (res.ok) { showToast('Gruppe gelöscht.'); await refreshAll(); }
    else showToast('Gruppe konnte nicht gelöscht werden.', true);
  };

  return (
    <Modal title={t('Gruppen')} onClose={onClose} width={560}>
      <p className="muted small">Gruppen sind lokal und nicht geräteübergreifend synchron. Mitglieder müssen Kontakte sein; Support ist ausgeschlossen.</p>
      <div className="group-create">
        <strong>{t('Neue Gruppe')}</strong>
        <label className="field"><span>Name (max. 40)</span><input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="z. B. Team Abend" /></label>
        <div className="member-picker">
          {contacts.length === 0 && <span className="muted small">Zuerst Kontakte hinzufügen.</span>}
          {contacts.map((c) => (
            <label key={c.number} className="checkbox-row small">
              <input type="checkbox" checked={selected.includes(c.number)} onChange={() => toggle(c.number, selected, setSelected)} />
              <span>{displayNameFor(c, c.number)} <small className="muted">({c.number})</small></span>
            </label>
          ))}
        </div>
        {error && <div className="status-line error">{error}</div>}
        <button className="btn primary" disabled={busy} onClick={() => void create()}>{t('Gruppe erstellen')}</button>
      </div>
      <div className="card-scroll group-list">
        {snapshot.groups.length === 0 && <div className="muted small">{t('Noch keine Gruppen vorhanden.')}</div>}
        {snapshot.groups.map((g) => (
          <div key={g.id} className="group-row">
            {editingId === g.id ? (
              <>
                <label className="field"><span>Name</span><input value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={40} /></label>
                <div className="member-picker">
                  {contacts.map((c) => (
                    <label key={c.number} className="checkbox-row small">
                      <input type="checkbox" checked={editMembers.includes(c.number)} onChange={() => toggle(c.number, editMembers, setEditMembers)} />
                      <span>{displayNameFor(c, c.number)}</span>
                    </label>
                  ))}
                </div>
                <div className="row-gap">
                  <button className="btn small primary" disabled={busy} onClick={() => void saveEdit()}>{t('Speichern')}</button>
                  <button className="btn small secondary" onClick={() => setEditingId(null)}>{t('Abbrechen')}</button>
                </div>
              </>
            ) : (
              <>
                <div>
                  <strong>{g.name}</strong>
                  <div className="muted small">{g.members.length} {t('Mitglied(er)')}: {g.members.map((m) => displayNameFor(snapshot.contacts.find((c) => c.number === m), m)).join(', ')}</div>
                </div>
                <div className="row-gap wrap">
                  <button className="btn small secondary" onClick={() => { onClose(); onOpenGroup(g.id); }}>{t('Öffnen')}</button>
                  <button className="btn small secondary" onClick={() => startEdit(g.id, g.name, g.members)}>{t('Umbenennen / Mitglieder')}</button>
                  <button className="btn small danger" onClick={() => void del(g.id, g.name)}>{t('Löschen')}</button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}

function NewChatModal({ initialQuery, showToast, refreshAll, onOpenContact, onOpenSupport, onDeepLinkText, onClose }: {
  initialQuery?: string;
  showToast: (m: string, e?: boolean) => void;
  refreshAll: () => Promise<void>;
  onOpenContact: (number: string) => void;
  onOpenSupport: () => void;
  onDeepLinkText: (text: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(initialQuery || '');
  const [nickname, setNickname] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [profile, setProfile] = useState<Record<string, unknown> | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);

  const normalizeQuery = (raw: string): string => {
    let q = raw.trim();
    const link = q.match(/^squall:\/\/chat\/(.+)$/i);
    if (link && link[1]) q = decodeURIComponent(link[1]).replace(/\/+$/, '').trim();
    return q;
  };

  const resolve = async () => {
    const q = normalizeQuery(query);
    if (!q) { setError('Bitte Nummer, Nutzername oder squall://-Link eingeben.'); return; }
    setBusy(true); setError(''); setProfile(null);
    try {
      const res = await window.squall.resolveProfile(q);
      if (!res.ok || !res.profile) { setError(res.error || 'Profil nicht gefunden.'); return; }
      const prof = res.profile;
      if (prof.isSupport) {
        onClose();
        onOpenSupport();
        return;
      }
      setProfile(prof);
    } catch { setError('Profil konnte nicht aufgelöst werden.'); }
    finally { setBusy(false); }
  };

  const add = async () => {
    if (!profile) return;
    setBusy(true); setError('');
    try {
      const res = await window.squall.addContact(String(profile.number || normalizeQuery(query)), nickname.trim() || undefined);
      if (!res.ok || !res.contact) { setError(res.error || 'Kontakt konnte nicht hinzugefügt werden.'); return; }
      showToast(t('Kontakt hinzugefügt.'));
      await refreshAll();
      onOpenContact(res.contact.number);
      onClose();
    } finally { setBusy(false); }
  };

  const onScanResult = (text: string) => {
    setScannerOpen(false);
    setQuery(text);
    onDeepLinkText(text);
    if (/^squall:\/\//i.test(text)) setError('Link erkannt. Bitte „Auflösen“ drücken, um den Chat zu öffnen.');
  };

  if (scannerOpen) {
    return <QrScannerModal onClose={() => setScannerOpen(false)} onResult={onScanResult} />;
  }

  return (
    <Modal title={t('Neuer Chat')} onClose={onClose} width={480}>
      <p className="muted small">Kontakt über 8-stellige Haupt-/Burner-Nummer oder Nutzername hinzufügen. User-IDs werden nicht aufgelöst. Der Support (11111111) ist kein Chatpartner und öffnet die Ticket-Ansicht.</p>
      <div className="inline-form">
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Nummer, Nutzername oder squall://chat/…" onKeyDown={(e) => { if (e.key === 'Enter') void resolve(); }} />
        <button className="btn secondary" onClick={() => setScannerOpen(true)}><Icon name="qr" size={16} /> Scannen</button>
        <button className="btn primary" disabled={busy || !query.trim()} onClick={() => void resolve()}>{busy ? 'Suche…' : 'Auflösen'}</button>
      </div>
      {error && <div className="status-line error">{error}</div>}
      {profile && (
        <div className="profile-preview card">
          <Avatar name={String(profile.display_name || profile.username || profile.number || '?')} userId={profile.id ? String(profile.id) : null} version={profile.avatar_updated_at ? String(profile.avatar_updated_at) : null} size={52} />
          <div>
            <strong>{String(profile.display_name || profile.username || profile.number || '')}</strong>
            <div className="muted small">ID: {String(profile.number || '')}{profile.username ? ` • @${String(profile.username)}` : ''}</div>
            {String(profile.bio || '') && <div className="muted small">{String(profile.bio)}</div>}
            {!!profile.isBurner && <span className="badge">Burner-Nummer</span>}
          </div>
        </div>
      )}
      {profile && (
        <>
          <label className="field"><span>{t('Nickname (optional)')}</span><input value={nickname} onChange={(e) => setNickname(e.target.value)} maxLength={80} /></label>
          <div className="modal-foot inline">
            <button className="btn secondary" onClick={onClose}>{t('Abbrechen')}</button>
            <button className="btn primary" disabled={busy} onClick={() => void add()}>{t('Chat starten')}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Workspace (sidebar + chat)
// ---------------------------------------------------------------------------

export function Workspace({
  snapshot,
  chats,
  boot,
  refreshAll,
  refreshChats,
  refreshSnapshot,
  showToast,
  typing,
  reloadTick,
  navRequest,
  clearNavRequest,
  onRestartOnboarding
}: WorkspaceProps) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [tab, setTab] = useState<'chats' | 'contacts' | 'groups'>('chats');
  const [search, setSearch] = useState('');
  const [modal, setModal] = useState<ModalKind>(null);
  const [scannerTarget, setScannerTarget] = useState<string | undefined>(undefined);
  const [newChatSeed, setNewChatSeed] = useState<string | undefined>(undefined);
  const [securityNumberOpen, setSecurityNumberOpen] = useState<string | null>(null);
  const [contactCardOpen, setContactCardOpen] = useState<string | null>(null);

  // Renderer-Avatar-Cache bei Kontowechsel leeren.
  useEffect(() => {
    clearAvatarCache();
  }, [snapshot.user.id]);

  const directChats = useMemo(() => chats.filter((c) => c.type === 'direct'), [chats]);
  const groupChats = useMemo(() => chats.filter((c) => c.type === 'group'), [chats]);
  const contacts = useMemo(() => dedupeContacts(snapshot.contacts), [snapshot.contacts]);

  const contactsWithoutChat = useMemo(() => {
    return contacts
      .filter((c) => !c.isSupport && !directChats.some((ch) => ch.key === c.number))
      .sort((a, b) => displayNameFor(a).localeCompare(displayNameFor(b), 'de'));
  }, [contacts, directChats]);

  const openChat = useCallback((key: string) => {
    setActiveKey(key);
    setModal(null);
  }, []);

  const startCall = useCallback(async (type: 'audio' | 'video', peer: string) => {
    const isGroup = peer.startsWith('grp-');
    const res = await window.squall.startCall(isGroup ? { callType: type, groupId: peer } : { callType: type, peer });
    if (!res.ok) showToast(res.error || 'Anruf konnte nicht gestartet werden.', true);
  }, [showToast]);

  // Deep link navigation
  useEffect(() => {
    if (!navRequest) return;
    const { target, peer } = navRequest;
    if (target === 'settings') setModal({ type: 'settings', section: 'appearance' });
    else if (target === 'admin') setModal({ type: 'admin' });
    else if (target === 'support') openChat('support');
    else if (target === 'new-chat') setModal({ type: 'newChat', preset: peer });
    else if (target === 'burners') setModal({ type: 'burners' });
    else if (target === 'qr') setModal({ type: 'qr' });
    else if (target === 'chat' && peer) {
      const p = peer.trim();
      if (p.startsWith('grp-')) { openChat(`grp:${p}`); }
      else if (p === 'support' || p === '11111111') { openChat('support'); }
      else {
        const known = contacts.find((c) => c.number === p || c.username?.toLowerCase() === p.toLowerCase());
        if (known) openChat(known.number);
        else {
          void window.squall.resolveProfile(p).then(async (res) => {
            if (res.ok && res.profile) {
              if (res.profile.isSupport) { openChat('support'); return; }
              const r = await window.squall.addContact(p);
              if (r.ok && r.contact) { await refreshAll(); openChat(r.contact.number); }
              else showToast(r.error || 'Chat konnte nicht geöffnet werden.', true);
            } else {
              showToast(res.error || 'Chatziel nicht gefunden.', true);
            }
          }).catch(() => showToast('Chatziel nicht gefunden.', true));
        }
      }
    }
    clearNavRequest();
  }, [navRequest]);

  // keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        document.getElementById('sidebar-search')?.focus();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setModal({ type: 'newChat' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // active chat summary
  const activeChat = activeKey ? chats.find((c) => c.key === activeKey) : undefined;
  void activeChat;

  const filteredDirect = directChats.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    const contact = contacts.find((x) => x.number === c.key);
    return (c.name || '').toLowerCase().includes(q) || c.key.toLowerCase().includes(q) || displayNameFor(contact, '').toLowerCase().includes(q) || (contact?.username || '').toLowerCase().includes(q);
  });
  const filteredContacts = contacts.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return displayNameFor(c, c.number).toLowerCase().includes(q) || c.number.toLowerCase().includes(q) || (c.username || '').toLowerCase().includes(q);
  });
  const groupsList = snapshot.groups.filter((g) => {
    const q = search.trim().toLowerCase();
    return !q || g.name.toLowerCase().includes(q);
  });

  const navItems: Array<{ key: string; label: string; icon: IconName }> = [
    { key: 'newChat', label: t('Neuer Chat'), icon: 'plus' },
    { key: 'groups', label: t('Neue Gruppe'), icon: 'users' },
    { key: 'burners', label: t('Burner'), icon: 'mask' },
    { key: 'qr', label: t('QR-Code'), icon: 'qr' }
  ];

  const handleNav = (key: string) => {
    if (key === 'newChat') setModal({ type: 'newChat' });
    else if (key === 'groups') setModal({ type: 'groups' });
    else if (key === 'burners') setModal({ type: 'burners' });
    else if (key === 'qr') setModal({ type: 'qr' });
    else if (key === 'support') openChat('support');
  };

  return (
    <div className={`app-shell ${activeKey ? 'chat-open' : ''}`}>
      <aside className={`sidebar ${activeKey ? 'mobile-hidden' : ''}`}>
        <div className="sidebar-head">
          <div className="brand-line">
            <img src="/logo-light.svg" alt="" width={26} height={26} />
            <strong>SQUALL</strong>
          </div>
          <div className="row-gap">
            <button
              className="icon-btn"
              title={snapshot.settings.theme === 'dark' ? t('Hellmodus aktivieren') : t('Dunkelmodus aktivieren')}
              aria-label={snapshot.settings.theme === 'dark' ? t('Hellmodus aktivieren') : t('Dunkelmodus aktivieren')}
              onClick={() => {
                void (async () => {
                  const res = await window.squall.updateSettings({ theme: snapshot.settings.theme === 'dark' ? 'light' : 'dark' });
                  if (!res.ok) showToast(res.error || t('Einstellung konnte nicht gespeichert werden.'), true);
                  await refreshAll();
                })();
              }}
            ><Icon name={snapshot.settings.theme === 'dark' ? 'sun' : 'moon'} /></button>
            <button className="icon-btn" title={t('App-Einstellungen')} aria-label={t('App-Einstellungen')} onClick={() => setModal({ type: 'settings', section: 'appearance' })}><Icon name="settings" /></button>
            <button className="icon-btn" title={t('Jetzt sperren')} aria-label={t('Jetzt sperren')} onClick={() => { void window.squall.lock(); }}><Icon name="lock" /></button>
          </div>
        </div>
        <div className="sidebar-search">
          <div className="search-box">
            <Icon name="search" size={16} />
            <input id="sidebar-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('Chats, Kontakte, Gruppen suchen… (Strg+K)')} />
          </div>
        </div>
        <div className="quick-actions">
          {navItems.map((n) => (
            <button key={n.key} className="quick-btn" onClick={() => handleNav(n.key)} title={n.label}>
              <Icon name={n.icon} size={18} />
              <span>{n.label}</span>
            </button>
          ))}
        </div>
        <div className="sidebar-tabs" role="tablist">
          {(['chats', 'contacts', 'groups'] as const).map((tabKey) => (
            <button key={tabKey} role="tab" aria-selected={tab === tabKey} className={`tab-btn ${tab === tabKey ? 'active' : ''}`} onClick={() => setTab(tabKey)}>
              {tabKey === 'chats' ? t('Chats') : tabKey === 'contacts' ? t('Kontakte') : t('Gruppen')}
            </button>
          ))}
        </div>
        <div className="sidebar-list">
          {tab === 'chats' && (
            <>
              {filteredDirect.map((c) => {
                const contact = contacts.find((x) => x.number === c.key);
                const name = c.name || displayNameFor(contact, c.key);
                return (
                  <button key={c.key} className={`list-row ${activeKey === c.key ? 'active' : ''}`} onClick={() => openChat(c.key)}>
                    <Avatar name={name} userId={contact?.userId || c.userId} version={contact?.avatarUpdatedAt || c.avatarUpdatedAt} size={42} />
                    <div className="list-main">
                      <div className="list-top">
                        <strong>{name}</strong>
                        <span className="muted small">{c.lastMessageAt ? formatTime(c.lastMessageAt) : ''}</span>
                      </div>
                      <div className="list-bottom">
                        <span className="muted small ellipsis">{c.lastMessage?.text || t('Neue Nachricht')}</span>
                        {c.unread > 0 && <span className="unread-badge">{c.unread > 99 ? '99+' : c.unread}</span>}
                      </div>
                    </div>
                  </button>
                );
              })}
              {groupChats.map((c) => {
                const g = snapshot.groups.find((x) => x.id === c.key.replace(/^grp:/, ''));
                return (
                  <button key={c.key} className={`list-row ${activeKey === c.key ? 'active' : ''}`} onClick={() => openChat(c.key)}>
                    <div className="avatar group-avatar"><Icon name="users" size={18} /></div>
                    <div className="list-main">
                      <div className="list-top"><strong>{g?.name || c.name}</strong><span className="muted small">{c.lastMessageAt ? formatTime(c.lastMessageAt) : ''}</span></div>
                      <div className="list-bottom"><span className="muted small ellipsis">{c.lastMessage?.text || t('Gruppe')}</span>{c.unread > 0 && <span className="unread-badge">{c.unread}</span>}</div>
                    </div>
                  </button>
                );
              })}
              {contactsWithoutChat.map((c) => (
                <button key={c.number} className={`list-row ${activeKey === c.number ? 'active' : ''}`} onClick={() => openChat(c.number)}>
                  <Avatar name={displayNameFor(c, c.number)} userId={c.userId} version={c.avatarUpdatedAt} size={42} />
                  <div className="list-main">
                    <div className="list-top"><strong>{displayNameFor(c, c.number)}</strong></div>
                    <div className="list-bottom"><span className="muted small ellipsis">{t('Kontakt – noch keine Nachricht')}</span></div>
                  </div>
                </button>
              ))}
              <button className={`list-row support-row ${activeKey === 'support' ? 'active' : ''}`} onClick={() => openChat('support')}>
                <div className="avatar support-avatar"><Icon name="info" size={20} /></div>
                <div className="list-main">
                  <div className="list-top"><strong>{t('Support')}</strong></div>
                  <div className="list-bottom"><span className="muted small ellipsis">{t('Ticket erstellen & eigene Tickets')}</span></div>
                </div>
              </button>
              {filteredDirect.length === 0 && groupChats.length === 0 && contactsWithoutChat.length === 0 && (
                <div className="sidebar-empty muted small">{t('Keine Chats gefunden. Starte einen neuen Chat.')}</div>
              )}
            </>
          )}
          {tab === 'contacts' && (
            <>
              {filteredContacts.length === 0 && <div className="sidebar-empty muted small">{t('Keine Kontakte. Füge über „Neuer Chat“ einen Kontakt hinzu.')}</div>}
              {filteredContacts.map((c) => (
                <button key={c.number} className="list-row" onClick={() => openChat(c.number)} onDoubleClick={() => setContactCardOpen(c.number)}>
                  <Avatar name={displayNameFor(c, c.number)} userId={c.userId} version={c.avatarUpdatedAt} size={42} />
                  <div className="list-main">
                    <div className="list-top"><strong>{displayNameFor(c, c.number)}</strong>{c.keyChanged && <span className="badge badge-danger">{t('Geändert')}</span>}</div>
                    <div className="list-bottom"><span className="muted small ellipsis">ID: {c.number}{c.username ? ` • @${c.username}` : ''}</span></div>
                  </div>
                </button>
              ))}
            </>
          )}
          {tab === 'groups' && (
            <>
              <button className="btn small secondary full-width" onClick={() => setModal({ type: 'groups' })}>{t('+ Gruppe verwalten / erstellen')}</button>
              {groupsList.length === 0 && <div className="sidebar-empty muted small">{t('Noch keine lokalen Gruppen.')}</div>}
              {groupsList.map((g) => (
                <button key={g.id} className={`list-row ${activeKey === `grp:${g.id}` ? 'active' : ''}`} onClick={() => openChat(`grp:${g.id}`)}>
                  <div className="avatar group-avatar"><Icon name="users" size={18} /></div>
                  <div className="list-main">
                    <div className="list-top"><strong>{g.name}</strong></div>
                    <div className="list-bottom"><span className="muted small">{g.members.length} {t('Mitglied(er)')}</span></div>
                  </div>
                </button>
              ))}
            </>
          )}
        </div>
        <div className="sidebar-foot">
          <button className="profile-btn" onClick={() => setModal({ type: 'settings', section: 'profile' })} title={t('Profil-Einstellungen')}>
            <Avatar name={snapshot.profile.display_name || snapshot.profile.username || snapshot.user.username} userId={snapshot.user.id} version={snapshot.profile.avatar_updated_at} size={38} />
            <div className="profile-meta">
              <strong>{snapshot.profile.display_name || snapshot.profile.username || snapshot.user.username}</strong>
              <span className="muted small">ID: {snapshot.user.main_number}{snapshot.profile.is_admin ? ' • Admin' : ''}</span>
            </div>
            <Icon name="chevron" size={18} />
          </button>
        </div>
      </aside>

      <main className="chat-pane">
        {activeKey ? (
          <ChatView
            snapshot={snapshot}
            activeKey={activeKey}
            chats={chats}
            showToast={showToast}
            typing={typing}
            reloadTick={reloadTick}
            refreshAll={refreshAll}
            refreshChats={refreshChats}
            refreshSnapshot={refreshSnapshot}
            onBack={() => setActiveKey(null)}
            onOpenSettings={() => setModal({ type: 'settings', section: 'appearance' })}
            onOpenGroups={() => setModal({ type: 'groups' })}
            onOpenContactCard={(n) => setContactCardOpen(n)}
            onOpenSecurity={(n) => setSecurityNumberOpen(n)}
            onStartCall={(t, p) => void startCall(t, p)}
          />
        ) : (
          <div className="welcome-pane">
            <img src="/logo-light.svg" alt="" width={54} height={54} />
            <h2>SQUALL</h2>
            <p className="muted">{t('Wähle links einen Chat aus oder starte einen neuen Chat. Nachrichten sind Ende-zu-Ende verschlüsselt.')}</p>
            <div className="row-gap">
              <button className="btn primary" onClick={() => setModal({ type: 'newChat' })}><Icon name="plus" size={16} /> {t('Neuer Chat')}</button>
              <button className="btn secondary" onClick={() => setModal({ type: 'qr' })}><Icon name="qr" size={16} /> {t('Mein QR-Code')}</button>
            </div>
            {snapshot.sandboxDisabled && (
              <div className="sandbox-warning compact">{t('Chromium-Sandbox ist auf diesem System deaktiviert – siehe Einstellungen/README (AppArmor-Profil).')}</div>
            )}
          </div>
        )}
      </main>

      {modal?.type === 'settings' && (
        <SettingsPanel
          initialSection={modal.section}
          snapshot={snapshot}
          boot={boot}
          showToast={showToast}
          refreshAll={refreshAll}
          refreshSnapshot={refreshSnapshot}
          onRestartOnboarding={() => { setModal(null); onRestartOnboarding(); }}
          onClose={() => setModal(null)}
          onOpenAdmin={() => setModal({ type: 'admin' })}
          onSwitchAccount={async () => { await window.squall.switchAccount(); setModal(null); }}
        />
      )}
      {modal?.type === 'admin' && (
        <AdminPanel
          snapshot={snapshot}
          showToast={showToast}
          reloadTick={reloadTick}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.type === 'newChat' && (
        <NewChatModal
          initialQuery={modal.preset}
          showToast={showToast}
          refreshAll={refreshAll}
          onOpenContact={(number) => openChat(number)}
          onOpenSupport={() => openChat('support')}
          onDeepLinkText={(text) => setNewChatSeed(text)}
          onClose={() => { setScannerTarget(undefined); setModal(null); }}
        />
      )}
      {modal?.type === 'burners' && (
        <BurnerModal snapshot={snapshot} showToast={showToast} refreshSnapshot={refreshSnapshot} onClose={() => setModal(null)} />
      )}
      {modal?.type === 'groups' && (
        <GroupsModal
          snapshot={snapshot}
          showToast={showToast}
          refreshAll={refreshAll}
          onOpenGroup={(id) => openChat(`grp:${id}`)}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.type === 'qr' && <QrModal snapshot={snapshot} showToast={showToast} onClose={() => setModal(null)} />}
      {contactCardOpen && (
        <ContactCardModal
          number={contactCardOpen}
          contact={contacts.find((c) => c.number === contactCardOpen)}
          snapshot={snapshot}
          onClose={() => setContactCardOpen(null)}
          showToast={showToast}
          refreshAll={refreshAll}
          onStartCall={(t) => { setContactCardOpen(null); void startCall(t, contactCardOpen); }}
          onOpenChat={() => { const n = contactCardOpen; setContactCardOpen(null); openChat(n); }}
        />
      )}
      {securityNumberOpen && (
        <SecurityModal
          number={securityNumberOpen}
          contact={contacts.find((c) => c.number === securityNumberOpen)}
          onClose={() => setSecurityNumberOpen(null)}
          showToast={showToast}
          refreshAll={refreshAll}
        />
      )}
      {modal?.type === 'emergency' && null}
      <input type="hidden" value={scannerTarget || ''} />
      <input type="hidden" value={newChatSeed || ''} />
      <input type="hidden" value={String(!!setSecurityNumberOpen)} />
    </div>
  );
}
