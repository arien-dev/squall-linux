import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve as resolvePath } from 'node:path';
import { app, clipboard, dialog, Notification, powerMonitor, powerSaveBlocker, safeStorage, shell } from 'electron';
import { homedir } from 'node:os';
import QRCode from 'qrcode';
import { ApiClient, ApiError, resolveBaseUrl, resolveTokenExpiry, TOKEN_TTL_MS, tokenExpiryFromJwt } from './api/client';
import { RealtimeSocket } from './ws/socket';
import { EncryptedCache } from './cache/cache';
import { PrefsAndSafetyStore, stripLegacyPasskeyFields } from './vault/safety';
import { VaultStore, type SafeStorageLike } from './vault/vault';
import { CallManager } from './calls/manager';
import { sanitizeIceConfig } from './calls/ice';
import { buildMessageNotification, NotificationDeduper, type NotificationContent } from './notifications/content';
import { resolveAppImagePath, installAutoStart, removeAutoStart, isAutoStartEnabled, installDesktopIntegration, removeDesktopIntegration } from './system/autostart';
import { APP_ID } from './system/autostart';
import type { DeepLinkTarget } from './system/deepLinks';
import {
  DEFAULT_SCRYPT,
  computeSenderKeyId,
  decryptMediaBytes,
  decryptPayloadCompat,
  deriveSharedAesKey,
  encryptMediaBytes,
  encryptPayloadV2,
  encryptPrivateKey,
  exportPrivateJwk,
  exportPublicKeyB64,
  generate8DigitNumber,
  generateEcdhKeyPair,
  importPrivateJwk,
  importPublicKeyB64,
  unlockAndMigratePrivateKey
} from './crypto/crypto';
import { computeSecurityNumber, getKeyFingerprint, MAX_UPLOAD_BYTES, sqf1PaddedLength, stegoDecodePixels, stegoEncodePixels } from '../shared/cryptoUtils';
import type {
  AppPhase,
  AttachmentInfo,
  AuthResult,
  CallEventMessage,
  CallInit,
  GeoResult,
  HistoryResult,
  LinkPreviewResult,
  MainEvent,
  SecurityNumberInfo
} from '../shared/protocol';
import type {
  AppSettings,
  AppSnapshot,
  BootstrapState,
  BurnerRecord,
  CallSignalPayload,
  ChatSummary,
  ContactRecord,
  FilePayload,
  GroupRecord,
  IceConfig,
  MessageKind,
  MessageView,
  ParsedPayload,
  ProfileInfo,
  PublicSettings,
  ServerMessage,
  StoredRawMessage,
  SupportTicket,
  UserInfo,
  VaultData
} from '../shared/types';
import { validateHttpUrl as validateHttp } from './media/imageProxy';
import { isEncryptedSupportTicket } from './supportTickets';

export interface SessionHost {
  emitMain: (event: MainEvent) => void;
  openCallWindow: (init: CallInit) => Promise<void>;
  closeCallWindow: () => void;
  sendCallWindowEvent: (event: CallEventMessage) => void;
  showMessageNotification: (content: NotificationContent, target: { peer?: string; support?: boolean }) => void;
  showCallNotification: (name: string) => void;
  cancelCallNotification: () => void;
  isMainWindowFocused: () => boolean;
  clearRendererSession: () => Promise<void>;
  getMainWindow: () => Electron.BrowserWindow | null;
  updateTray: () => void;
}

export function defaultSettings(): AppSettings {
  return {
    theme: 'system',
    language: 'de',
    fontSize: 14.5,
    bubbleSize: 65,
    chatTheme: 'default',
    bubbleColor: '',
    watermark: false,
    notificationsEnabled: true,
    muteMessages: false,
    closeToTray: true,
    autoStart: false,
    autoUnlock: false,
    callFullscreen: false,
    autoLockMinutes: 0,
    deadman: 'off'
  };
}

export function dedupeContacts(list: ContactRecord[]): ContactRecord[] {
  const map = new Map<string, ContactRecord>();
  for (const c of list || []) {
    if (!c || !c.number) continue;
    const number = String(c.number).trim();
    if (!number) continue;
    const incoming: ContactRecord = { ...c, number };
    const prev = map.get(number);
    if (!prev) { map.set(number, incoming); continue; }
    map.set(number, {
      ...prev,
      ...incoming,
      number,
      nickname: incoming.nickname || prev.nickname,
      userId: incoming.userId || prev.userId,
      avatarUpdatedAt: incoming.avatarUpdatedAt || prev.avatarUpdatedAt,
      displayName: incoming.displayName || prev.displayName,
      username: incoming.username || prev.username,
      bio: incoming.bio || prev.bio,
      pubKeyB64: incoming.pubKeyB64 || prev.pubKeyB64
    });
  }
  return [...map.values()];
}

function normalizeVaultData(raw: any): VaultData {
  const cleaned = stripLegacyPasskeyFields(raw && typeof raw === 'object' ? raw : {}).value as any;
  const base = defaultSettings();
  const settings = { ...base, ...(cleaned?.settings && typeof cleaned.settings === 'object' ? cleaned.settings : {}) };
  // Padding ist fest aktiv (512-Byte-Buckets) und Benachrichtigungen sind immer generisch.
  delete (settings as unknown as Record<string, unknown>).padding;
  delete (settings as unknown as Record<string, unknown>).messagePreview;
  if (settings.language !== 'de' && settings.language !== 'en') settings.language = 'de';
  const rawProfile = cleaned?.profile && typeof cleaned.profile === 'object' ? { ...(cleaned.profile as Record<string, unknown>) } : {};
  delete rawProfile.avatar_url;
  const rawContacts = Array.isArray(cleaned?.contacts)
    ? (cleaned.contacts as Array<Record<string, unknown>>).map((c) => {
        const copy = { ...c };
        delete copy.avatarUrl;
        delete copy.avatar_url;
        return copy as unknown as ContactRecord;
      })
    : [];
  const tokenExpiresAt = Number(cleaned?.tokenExpiresAt);
  return {
    schema: 1,
    accessToken: String(cleaned?.accessToken || ''),
    tokenExpiresAt: Number.isFinite(tokenExpiresAt) && tokenExpiresAt > 0 ? tokenExpiresAt : 0,
    user: cleaned?.user as UserInfo,
    profile: rawProfile as unknown as ProfileInfo,
    privateJwk: cleaned?.privateJwk as JsonWebKey,
    publicKeyB64: String(cleaned?.publicKeyB64 || ''),
    contacts: dedupeContacts(rawContacts),
    hiddenContacts: Array.isArray(cleaned?.hiddenContacts) ? (cleaned.hiddenContacts as string[]) : [],
    groups: Array.isArray(cleaned?.groups) ? (cleaned.groups as GroupRecord[]) : [],
    verifications: cleaned?.verifications && typeof cleaned.verifications === 'object' ? cleaned.verifications : {},
    settings,
    unread: cleaned?.unread && typeof cleaned.unread === 'object' ? cleaned.unread : {},
    onboardedV1: !!cleaned?.onboardedV1,
    localSupportTickets: cleaned?.localSupportTickets && typeof cleaned.localSupportTickets === 'object' ? cleaned.localSupportTickets : {}
  };
}

const SUPPORT_NUMBER = '11111111';
const SUPPORT_NUMBERS = new Set([SUPPORT_NUMBER]);
const TURN_REFRESH_MS = 5 * 60 * 1000;
const MAX_AVATAR_BYTES = 512 * 1024;
const GENERIC_LOGIN_ERROR = 'Anmeldung fehlgeschlagen. Bitte Zugangsdaten prüfen.';
const GENERIC_REGISTER_ERROR = 'Registrierung fehlgeschlagen. Bitte erneut versuchen.';

export function isSupportNumber(value: string): boolean {
  return SUPPORT_NUMBERS.has(String(value || '').trim());
}

export function displayNameForContact(contact: ContactRecord | undefined | null, fallback?: string): string {
  if (contact) {
    return contact.nickname || contact.displayName || contact.username || contact.number || fallback || 'Unbekannt';
  }
  return fallback || 'Unbekannt';
}

function mimeFromName(name: string): string {
  const ext = extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.wav': 'audio/wav',
    '.webm': 'audio/webm',
    '.m4a': 'audio/mp4',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.zip': 'application/zip',
    '.mp4': 'video/mp4'
  };
  return map[ext] || 'application/octet-stream';
}

function parsePayload(plaintext: string): ParsedPayload | null {
  if (!plaintext || !plaintext.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(plaintext) as ParsedPayload;
    if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') return parsed;
  } catch {
    // reiner Text
  }
  return null;
}

function toViewOnly<T>(value: T): T {
  return value;
}

export class SquallSession {
  dir: string;
  host!: SessionHost;
  prefs: PrefsAndSafetyStore;
  vault!: VaultStore;
  cache: EncryptedCache;
  api: ApiClient;
  ws: RealtimeSocket;
  callManager!: CallManager;
  phase: AppPhase = 'auth';

  private safetyKdf = { ...DEFAULT_SCRYPT, N: 1 << 15 };
  private lastPublicSettings: PublicSettings | null = null;
  private publicSettingsError: string | undefined;
  private pendingSession: {
    user: UserInfo;
    profile: ProfileInfo;
    accessToken: string;
    privateKey: CryptoKey;
    privateJwk: JsonWebKey;
    publicKeyB64: string;
    accountPassword: string | null;
    tokenExpiresAt: number;
  } | null = null;
  private vaultData: VaultData | null = null;
  private privateKey: CryptoKey | null = null;
  private sharedKeyCache = new Map<string, CryptoKey>();
  private burners: BurnerRecord[] = [];
  private currentChatsCache: ChatSummary[] = [];
  private serverChats: Array<{ room_id: string; peer?: any; last_message_at?: string; message_count?: number; retention_mode?: string; retention_seconds?: number }> = [];
  private chatMeta = new Map<string, { roomId: string; retentionMode?: string; retentionSeconds?: number }>();
  private roomPeerMap = new Map<string, string>();
  private activeConversationKey: string | null = null;
  private notificationDeduper = new NotificationDeduper(15000);
  private pendingDelivered: string[] = [];
  private deliveredTimer: NodeJS.Timeout | null = null;
  private deliveredRetryTimer: NodeJS.Timeout | null = null;
  private deliveredRetryIds: string[] = [];
  private cacheSaveTimer: NodeJS.Timeout | null = null;
  private keyringAvailable = false;
  private qrScanActive = false;
  private qrScanTimer: NodeJS.Timeout | null = null;
  private voiceSessionActive = false;
  private linkPreviewCache = new Map<string, { at: number; data: LinkPreviewResult | null }>();
  private avatarCache = new Map<string, { at: number; dataUrl: string }>();
  private fallbackPollTimer: NodeJS.Timeout | null = null;
  private handlingUnauthorized = false;
  private lastAutoLockCheck = 0;
  private destroyed = false;
  private safeStorageAdapter: SafeStorageLike | null = null;
  private iceConfig: IceConfig = { iceServers: [], iceTransportPolicy: 'all', relayRecommended: false };
  private iceFetchedAt = 0;
  private iceTimer: NodeJS.Timeout | null = null;
  private iceFetchPromise: Promise<void> | null = null;

  constructor() {
    this.dir = join(app.getPath('appData'), 'SQUALL');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.prefs = new PrefsAndSafetyStore(this.dir, { panicKdf: this.safetyKdf });
    const safeStorageAdapter: SafeStorageLike = {
      isAvailable: async () => safeStorage.isEncryptionAvailable(),
      backend: async () => safeStorage.getSelectedStorageBackend(),
      encryptString: async (plaintext) => safeStorage.encryptString(plaintext).toString('base64'),
      decryptString: async (encryptedBase64) => safeStorage.decryptString(Buffer.from(encryptedBase64, 'base64'))
    };
    this.safeStorageAdapter = safeStorageAdapter;
    this.vault = new VaultStore(this.dir, { kdf: DEFAULT_SCRYPT, safeStorage: safeStorageAdapter, safetyStore: this.prefs });
    this.cache = new EncryptedCache(join(this.dir, 'cache.enc'));
    const baseUrl = resolveBaseUrl(app.isPackaged, process.env);
    this.api = new ApiClient(baseUrl);
    this.ws = new RealtimeSocket(baseUrl);
    this.api.onUnauthorized = () => {
      void this.handleUnauthorized();
    };
    this.api.onSessionRevoked = () => {
      void this.handleSessionRevoked();
    };
  }

  setHost(host: SessionHost): void {
    this.host = host;
    this.callManager = new CallManager('', {
      selfNumber: () => this.vaultData?.user?.main_number || '',
      contactName: (peer) => displayNameForContact(this.findContact(peer), peer),
      ensureContactForSignal: async (sender) => !!(await this.ensureContactForNumber(sender, true)),
      sendSignal: (peer, event, data, messageType) => this.sendCallSignal(peer, event, data, messageType),
      deleteServerMessage: (id) => this.deleteServerMessage(id),
      recordCallEvent: (peer, isOwn, callType, event, duration) => {
        void this.recordCallEvent(peer, isOwn, callType, event, duration);
      },
      getIceConfig: () => this.getIceConfig(),
      openCallWindow: (init) => this.host.openCallWindow(init),
      closeCallWindow: () => this.host.closeCallWindow(),
      sendCallWindowEvent: (event) => this.host.sendCallWindowEvent(event),
      showCallNotification: (name) => this.host.showCallNotification(name),
      cancelCallNotification: () => this.host.cancelCallNotification(),
      setPowerSave: (active) => {
        try {
          if (active) {
            if (!this.powerBlockerId) this.powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
          } else if (this.powerBlockerId) {
            powerSaveBlocker.stop(this.powerBlockerId);
            this.powerBlockerId = null;
          }
        } catch {
          // ignore
        }
      },
      emitMain: (event) => this.host.emitMain(event),
      hasCallWindow: () => false
    });
  }

  private powerBlockerId: number | null = null;

  async init(): Promise<void> {
    this.keyringAvailable = await this.vault.canUseKeyring();
    try {
      this.prefs.purgeLegacyPasskeyData();
    } catch {
      // Bereinigung darf den Start nicht blockieren
    }
    this.prefs.writePrefs({});
    await this.loadPublicSettings();
    // Dead-Man's-Switch beim Start VOR dem Entsperren prüfen
    if (this.prefs.checkDeadman(Date.now())) {
      this.wipeLocalFilesOnly();
      this.phase = 'auth';
      this.pendingWipeNotice = "Dead-Man's-Switch: Inaktivitäts-Timer abgelaufen. Lokale Daten wurden gelöscht.";
      return;
    }
    if (this.vault.exists()) {
      this.phase = 'locked';
    } else {
      this.phase = 'auth';
    }
    this.refreshAutoStartPath();
    this.startIntervals();
  }

  private pendingWipeNotice: string | null = null;

  getPendingWipeNotice(): string | null {
    const n = this.pendingWipeNotice;
    this.pendingWipeNotice = null;
    return n;
  }

  private refreshAutoStartPath(): void {
    try {
      if (!app.isPackaged) return;
      const appImagePath = resolveAppImagePath(app.isPackaged, process.env, process.execPath);
      if (appImagePath && isAutoStartEnabled() && existsSync(appImagePath)) {
        installAutoStart(appImagePath);
      }
    } catch {
      // ignore
    }
  }

  private startIntervals(): void {
    if (this.fallbackPollTimer) clearInterval(this.fallbackPollTimer);
    this.fallbackPollTimer = setInterval(() => {
      if (this.destroyed) return;
      if (this.phase === 'unlocked' && !this.ws.isConnected()) {
        void this.refreshChats().catch(() => {});
      }
    }, 15000);
  }

  recordActivity(): void {
    try {
      this.prefs.touchActivity(Date.now());
    } catch {
      // ignore
    }
  }

  onDeadmanTick(): void {
    if (this.destroyed) return;
    if (!this.prefs.checkDeadman(Date.now())) return;
    const wasUnlocked = this.phase === 'unlocked';
    void this.wipeLocalKeepIdentifier(wasUnlocked);
    this.host?.emitMain({
      type: 'toast',
      message: "Dead-Man's-Switch: Inaktivitäts-Timer abgelaufen. Alle lokalen Daten wurden gelöscht.",
      error: true
    });
  }

  onAutoLockTick(): void {
    if (this.destroyed || this.phase !== 'unlocked' || !this.vaultData) return;
    const minutes = this.vaultData.settings.autoLockMinutes;
    if (!minutes || minutes <= 0) return;
    const now = Date.now();
    if (now - this.lastAutoLockCheck < 10000) return;
    this.lastAutoLockCheck = now;
    try {
      const idle = powerMonitor.getSystemIdleTime();
      if (idle >= minutes * 60) void this.lock();
    } catch {
      // ignore
    }
  }

  onResume(): void {
    if (this.phase === 'unlocked') {
      this.ws.reconnectNow();
      void this.refreshChats().catch(() => {});
      void this.fetchPendingSignals().catch(() => {});
    }
  }

  async shutdown(): Promise<void> {
    this.destroyed = true;
    if (this.fallbackPollTimer) clearInterval(this.fallbackPollTimer);
    if (this.qrScanTimer) clearTimeout(this.qrScanTimer);
    try {
      if (this.callManager?.hasActiveCall()) await this.callManager.abortAll('hangup');
    } catch {
      // ignore
    }
    this.ws.disconnect();
    this.stopTurnRefresh();
    this.resetIceConfig();
    this.avatarCache.clear();
    try {
      await this.saveCacheNow();
    } catch {
      // ignore
    }
    this.cache.lock();
    this.vault.lock();
    this.clearTimers();
    if (this.powerBlockerId) {
      try {
        powerSaveBlocker.stop(this.powerBlockerId);
      } catch {
        // ignore
      }
      this.powerBlockerId = null;
    }
  }

  private clearTimers(): void {
    if (this.deliveredTimer) clearTimeout(this.deliveredTimer);
    if (this.deliveredRetryTimer) clearTimeout(this.deliveredRetryTimer);
    if (this.cacheSaveTimer) clearTimeout(this.cacheSaveTimer);
    this.deliveredTimer = null;
    this.deliveredRetryTimer = null;
    this.cacheSaveTimer = null;
  }

  // ---------------------------------------------------------------------------
  // Bootstrap / public settings
  // ---------------------------------------------------------------------------

  async loadPublicSettings(): Promise<PublicSettings | null> {
    try {
      const data = await this.api.request<PublicSettings>('/api/settings/public', { auth: false });
      this.lastPublicSettings = {
        require_invite_code: !!data?.require_invite_code,
        banner_config: {
          enabled: !!data?.banner_config?.enabled,
          text: typeof data?.banner_config?.text === 'string' ? data.banner_config.text : '',
          type: ['info', 'warning', 'beta'].includes(String(data?.banner_config?.type)) ? data.banner_config.type : 'info',
          location: data?.banner_config?.location === 'home' ? 'home' : 'global'
        },
        maintenance_mode: {
          enabled: !!data?.maintenance_mode?.enabled,
          message: typeof data?.maintenance_mode?.message === 'string' ? data.maintenance_mode.message : ''
        }
      };
      this.publicSettingsError = undefined;
      return this.lastPublicSettings;
    } catch (e) {
      this.publicSettingsError = e instanceof Error ? e.message : 'Einstellungen konnten nicht geladen werden.';
      return null;
    }
  }

  async bootstrap(): Promise<BootstrapState> {
    const prefs = this.prefs.readPrefs();
    const safety = this.prefs.readSafety();
    const keyringEnabled = await this.vault.hasKeyringWrap();
    return {
      publicSettings: this.lastPublicSettings,
      publicSettingsError: this.publicSettingsError,
      vaultExists: this.vault.exists(),
      savedIdentifier: prefs.savedIdentifier || '',
      locked: this.phase === 'locked',
      loggedIn: this.phase === 'unlocked',
      sandboxDisabled: app.commandLine.hasSwitch('no-sandbox'),
      keyringAvailable: this.keyringAvailable,
      keyringEnabled,
      packaging: app.isPackaged,
      version: app.getVersion(),
      platform: process.platform,
      deadman: safety.deadman.mode,
      panicSet: !!safety.panicVerifier,
      hasAccountPasswordWrap: this.vault.hasAccountPasswordWrap(),
      hasPasscode: this.vault.exists(),
      desktopIntegration: !!prefs.desktopIntegrationInstalled,
      autoStartSupported: !!(app.isPackaged && resolveAppImagePath(app.isPackaged, process.env, process.execPath)),
      notificationsSupported: Notification.isSupported()
    };
  }

  async verifyInvite(code: string): Promise<{ valid: boolean; message?: string; error?: string }> {
    try {
      const res = await this.api.request<{ valid?: boolean; message?: string }>('/api/invite/verify', {
        method: 'POST',
        body: { code },
        auth: false
      });
      return { valid: !!res?.valid, message: res?.message };
    } catch (e) {
      return { valid: false, error: e instanceof Error ? e.message : 'Ungültiger Einladungscode.' };
    }
  }

  // ---------------------------------------------------------------------------
  // Auth / vault flow
  // ---------------------------------------------------------------------------

  private async ensureProfileKeys(profile: ProfileInfo, password: string, token: string): Promise<{ privateKey: CryptoKey; privateJwk: JsonWebKey; publicKeyB64: string; profile: ProfileInfo }> {
    this.api.setToken(token);
    if (profile.public_key && profile.encrypted_private_key) {
      const unlocked = await unlockAndMigratePrivateKey(profile.encrypted_private_key, password);
      const privateKey = unlocked.key;
      let nextProfile: ProfileInfo = { ...profile };
      if (unlocked.encryptedPrivateKey) {
        // Bestehende PBKDF2-Vaults werden beim Login transparent auf Argon2id migriert.
        const reencrypted = unlocked.encryptedPrivateKey;
        const updated = await this.api.request<ProfileInfo[]>('/api/profiles/update', {
          method: 'PATCH',
          body: { encrypted_private_key: reencrypted }
        });
        const first = Array.isArray(updated) && updated[0] ? updated[0] : null;
        nextProfile = { ...profile, encrypted_private_key: reencrypted, ...(first || {}) };
        if (!nextProfile.encrypted_private_key) nextProfile.encrypted_private_key = reencrypted;
        nextProfile.public_key = profile.public_key;
      }
      const privateJwk = await exportPrivateJwk(privateKey);
      return { privateKey, privateJwk, publicKeyB64: profile.public_key, profile: nextProfile };
    }
    const pair = await generateEcdhKeyPair();
    const publicKeyB64 = await exportPublicKeyB64(pair.publicKey);
    const encryptedPrivateKeyStr = await encryptPrivateKey(pair.privateKey, password);
    const updated = await this.api.request<ProfileInfo[]>('/api/profiles/update', {
      method: 'PATCH',
      body: { public_key: publicKeyB64, encrypted_private_key: encryptedPrivateKeyStr }
    });
    const first = Array.isArray(updated) && updated[0] ? updated[0] : null;
    const nextProfile: ProfileInfo = { ...profile, public_key: publicKeyB64, encrypted_private_key: encryptedPrivateKeyStr, ...(first || {}) };
    if (!nextProfile.public_key) nextProfile.public_key = publicKeyB64;
    if (!nextProfile.encrypted_private_key) nextProfile.encrypted_private_key = encryptedPrivateKeyStr;
    const privateJwk = await exportPrivateJwk(pair.privateKey);
    return { privateKey: pair.privateKey, privateJwk, publicKeyB64, profile: nextProfile };
  }

  async login(identifier: string, password: string): Promise<AuthResult> {
    if (this.phase === 'unlocked') return { ok: false, error: 'Bereits angemeldet.' };
    if (this.vault.exists()) return { ok: false, error: 'Ein lokales Konto ist bereits eingerichtet. Bitte entsperren oder Konto wechseln.' };
    if (!identifier.trim() || !password) return { ok: false, error: 'Bitte Nutzername/ID und Passwort eingeben.' };
    try {
      const data = await this.api.request<{ user: UserInfo; profile: ProfileInfo; access_token: string }>('/api/auth/login', {
        method: 'POST',
        body: { identifier: identifier.trim(), password },
        auth: false
      });
      if (!data?.access_token || !data.user || !data.profile) return { ok: false, error: GENERIC_LOGIN_ERROR };
      const tokenExpiresAt = resolveTokenExpiry(data as unknown as Record<string, unknown>);
      this.api.setToken(data.access_token, tokenExpiresAt);
      let keys;
      try {
        keys = await this.ensureProfileKeys(data.profile, password, data.access_token);
      } catch {
        this.api.setToken(null);
        return { ok: false, error: GENERIC_LOGIN_ERROR };
      }
      this.api.setToken(data.access_token, tokenExpiresAt);
      this.pendingSession = {
        user: data.user,
        profile: keys.profile,
        accessToken: data.access_token,
        privateKey: keys.privateKey,
        privateJwk: keys.privateJwk,
        publicKeyB64: keys.publicKeyB64,
        accountPassword: password,
        tokenExpiresAt
      };
      this.prefs.writePrefs({ savedIdentifier: data.user.username });
      this.phase = 'passcode-setup';
      this.host?.emitMain({ type: 'phase', phase: this.phase });
      return { ok: true, needsPasscodeSetup: true };
    } catch {
      this.api.setToken(null);
      return { ok: false, error: GENERIC_LOGIN_ERROR };
    }
  }

  async register(username: string, password: string, inviteCode?: string): Promise<AuthResult> {
    if (this.phase === 'unlocked') return { ok: false, error: 'Bereits angemeldet.' };
    if (this.vault.exists()) return { ok: false, error: 'Ein lokales Konto ist bereits eingerichtet. Bitte entsperren oder Konto wechseln.' };
    const cleanUser = String(username || '').trim();
    if (cleanUser.length < 3 || cleanUser.length > 30 || !/^[A-Za-z0-9_.-]+$/.test(cleanUser)) {
      return { ok: false, error: 'Nutzername muss 3 bis 30 Zeichen lang sein (erlaubt: Buchstaben, Zahlen, _ . -).' };
    }
    if (!password) return { ok: false, error: 'Passwort erforderlich.' };
    try {
      const pair = await generateEcdhKeyPair();
      const publicKeyB64 = await exportPublicKeyB64(pair.publicKey);
      const encryptedPrivateKeyStr = await encryptPrivateKey(pair.privateKey, password);
      for (let attempt = 0; attempt < 10; attempt++) {
        const mainNumber = generate8DigitNumber();
        try {
          const data = await this.api.request<{ user: UserInfo; profile: ProfileInfo; access_token: string }>('/api/auth/register', {
            method: 'POST',
            auth: false,
            body: {
              username: cleanUser,
              password,
              main_number: mainNumber,
              encrypted_private_key: encryptedPrivateKeyStr,
              public_key: publicKeyB64,
              invite_code: inviteCode?.trim() || undefined
            }
          });
          if (!data?.access_token || !data.user || !data.profile) return { ok: false, error: GENERIC_REGISTER_ERROR };
          const tokenExpiresAt = resolveTokenExpiry(data as unknown as Record<string, unknown>);
          this.api.setToken(data.access_token, tokenExpiresAt);
          const privateJwk = await exportPrivateJwk(pair.privateKey);
          this.pendingSession = {
            user: data.user,
            profile: data.profile,
            accessToken: data.access_token,
            privateKey: pair.privateKey,
            privateJwk,
            publicKeyB64,
            accountPassword: password,
            tokenExpiresAt
          };
          this.prefs.writePrefs({ savedIdentifier: data.user.username });
          this.phase = 'passcode-setup';
          this.host?.emitMain({ type: 'phase', phase: this.phase });
          return { ok: true, needsPasscodeSetup: true };
        } catch (e) {
          const err = e as ApiError;
          const message = err?.message || '';
          if (err?.status === 409 && /Haupt-ID/i.test(message) && attempt < 9) continue;
          this.api.setToken(null);
          return { ok: false, error: GENERIC_REGISTER_ERROR };
        }
      }
      this.api.setToken(null);
      return { ok: false, error: GENERIC_REGISTER_ERROR };
    } catch {
      return { ok: false, error: GENERIC_REGISTER_ERROR };
    }
  }

  async setupPasscode(passcode: string, enableKeyring: boolean): Promise<AuthResult & { snapshot?: AppSnapshot }> {
    if (this.phase !== 'passcode-setup' || !this.pendingSession) {
      return { ok: false, error: 'Keine ausstehende Anmeldung.' };
    }
    if (!passcode || passcode.length < 8) return { ok: false, error: 'Der App-Passcode muss mindestens 8 Zeichen lang sein.' };
    const pending = this.pendingSession;
    const vaultData: VaultData = {
      schema: 1,
      accessToken: pending.accessToken,
      tokenExpiresAt: pending.tokenExpiresAt,
      user: pending.user,
      profile: pending.profile,
      privateJwk: pending.privateJwk,
      publicKeyB64: pending.publicKeyB64,
      contacts: [],
      hiddenContacts: [],
      groups: [],
      verifications: {},
      settings: { ...defaultSettings(), autoStart: isAutoStartEnabled() },
      unread: {},
      onboardedV1: false,
      localSupportTickets: {}
    };
    const useKeyring = enableKeyring && this.keyringAvailable;
    try {
      await this.vault.createVault(vaultData, passcode, pending.accountPassword, useKeyring);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Vault konnte nicht erstellt werden.' };
    }
    const privateKey = pending.privateKey;
    pending.accountPassword = null;
    this.pendingSession = null;
    await this.activateSession(vaultData, privateKey, true);
    return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
  }

  private async keyringTokenUsable(): Promise<boolean> {
    if (!this.safeStorageAdapter) return false;
    try {
      if (!(await this.safeStorageAdapter.isAvailable())) return false;
      const backend = await this.safeStorageAdapter.backend();
      return !!backend && backend !== 'basic_text' && backend !== 'unknown';
    } catch {
      return false;
    }
  }

  /** Speichert das Sitzungstoken im OS-Schlüsselbund (safeStorage) oder verschlüsselt im Vault. */
  private async storeSessionToken(token: string, expiresAt: number): Promise<void> {
    if (!this.vaultData) return;
    this.vaultData.tokenExpiresAt = expiresAt;
    if (this.safeStorageAdapter && (await this.keyringTokenUsable())) {
      try {
        const encrypted = await this.safeStorageAdapter.encryptString(JSON.stringify({ token, expiresAt }));
        this.prefs.writeSafety({ sessionTokenEncrypted: encrypted });
        this.vaultData.accessToken = '';
        return;
      } catch {
        // Fallback auf verschlüsselten Vault
      }
    }
    this.prefs.writeSafety({ sessionTokenEncrypted: null });
    this.vaultData.accessToken = token;
  }

  private async readSessionToken(): Promise<{ token: string; expiresAt: number } | null> {
    const safety = this.prefs.readSafety();
    if (safety.sessionTokenEncrypted && this.safeStorageAdapter) {
      try {
        if (await this.safeStorageAdapter.isAvailable()) {
          const decrypted = await this.safeStorageAdapter.decryptString(safety.sessionTokenEncrypted);
          const parsed = JSON.parse(decrypted) as { token?: string; expiresAt?: number };
          if (parsed && typeof parsed.token === 'string' && parsed.token) {
            const exp = Number(parsed.expiresAt);
            return { token: parsed.token, expiresAt: Number.isFinite(exp) && exp > 0 ? exp : Date.now() + TOKEN_TTL_MS };
          }
        }
      } catch {
        // Fallback auf Vault
      }
    }
    const token = this.vaultData?.accessToken || '';
    if (!token) return null;
    let exp = Number(this.vaultData?.tokenExpiresAt) || 0;
    if (!exp) {
      // Alt-Vault ohne gespeicherte Ablaufzeit: JWT-exp verwenden (max. 24 h ab jetzt).
      exp = tokenExpiryFromJwt(token, Date.now()) ?? 0;
    }
    return { token, expiresAt: exp };
  }

  private async abortSessionExpired(message: string): Promise<void> {
    this.vaultData = null;
    this.privateKey = null;
    await this.wipeLocalKeepIdentifier(true);
    this.host?.emitMain({ type: 'toast', message, error: true });
  }

  private async activateSession(data: VaultData, privateKey: CryptoKey, initial: boolean): Promise<void> {
    this.vaultData = normalizeVaultData(data);
    this.privateKey = privateKey;
    this.sharedKeyCache.clear();
    const now = Date.now();
    const sessionToken = await this.readSessionToken();
    if (!sessionToken || !sessionToken.token) {
      await this.abortSessionExpired('Sitzung abgelaufen. Bitte erneut anmelden.');
      return;
    }
    const effectiveExpiry = sessionToken.expiresAt > 0 ? sessionToken.expiresAt : now + TOKEN_TTL_MS;
    if (effectiveExpiry <= now) {
      await this.abortSessionExpired('Sitzung abgelaufen. Bitte erneut anmelden.');
      return;
    }
    this.vaultData.accessToken = sessionToken.token;
    this.vaultData.tokenExpiresAt = effectiveExpiry;
    this.phase = 'unlocked';
    this.api.setToken(sessionToken.token, effectiveExpiry);
    const dek = this.vault.getDek();
    if (dek) await this.cache.load(dek);
    await this.storeSessionToken(sessionToken.token, effectiveExpiry);
    this.callManager.setSelfNumber(this.vaultData.user.main_number);
    this.notificationDeduper.clear();
    this.prefs.resetFailedAttempts();
    this.prefs.forceTouchActivity(Date.now());
    await this.saveVault();
    this.startWs();
    this.startTurnRefresh();
    void this.refreshTurnCredentials(true).catch(() => {});
    await Promise.allSettled([this.refreshBurners(), this.refreshChats()]);
    void this.mergeServerContacts().catch(() => {});
    void this.fetchPendingSignals().catch(() => {});
    void initial;
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    this.host?.updateTray();
  }

  private remainingLockMs(): number {
    return this.prefs.remainingLockMs(Date.now());
  }

  private lockoutResult(): AuthResult {
    const ms = this.remainingLockMs();
    const seconds = Math.ceil(ms / 1000);
    return { ok: false, error: `Zu viele Fehlversuche. Bitte warte ${seconds} Sekunden.`, lockedUntilMs: Date.now() + ms };
  }

  async unlockPasscode(passcode: string): Promise<AuthResult & { snapshot?: AppSnapshot }> {
    if (!this.vault.exists()) return { ok: false, error: 'Kein Vault vorhanden. Bitte anmelden.' };
    if (this.phase === 'unlocked') return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
    if (this.remainingLockMs() > 0) return this.lockoutResult();
    try {
      const { data } = await this.vault.unlockWithPasscode(passcode);
      const privateJwk = data.privateJwk as JsonWebKey;
      const privateKey = await importPrivateJwk(privateJwk);
      await this.activateSession(data as VaultData, privateKey, false);
      return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
    } catch {
      const ms = this.prefs.recordFailedAttempt(Date.now());
      if (ms > 0) return { ok: false, error: `Falscher Passcode. Zu viele Fehlversuche – bitte warte ${Math.ceil(ms / 1000)} Sekunden.`, lockedUntilMs: Date.now() + ms };
      return { ok: false, error: 'Falscher Passcode' };
    }
  }

  async unlockPassword(password: string): Promise<AuthResult & { snapshot?: AppSnapshot }> {
    if (!this.vault.exists()) return { ok: false, error: 'Kein Vault vorhanden. Bitte anmelden.' };
    // Panik-Passwort immer zuerst prüfen – auch bei aktiver Sperrzeit
    let panic = false;
    try {
      panic = await this.prefs.verifyPanicPassword(password);
    } catch {
      panic = false;
    }
    if (panic) {
      await this.silentPanicWipe();
      return { ok: false, error: 'Anmeldung fehlgeschlagen. Bitte Zugangsdaten prüfen.' };
    }
    if (this.remainingLockMs() > 0) return this.lockoutResult();
    if (!this.vault.hasAccountPasswordWrap()) {
      return { ok: false, error: 'Mit Passwort entsperren ist nicht eingerichtet. Bitte Passcode verwenden.' };
    }
    try {
      const { data } = await this.vault.unlockWithAccountPassword(password);
      const privateKey = await importPrivateJwk(data.privateJwk as JsonWebKey);
      await this.activateSession(data as VaultData, privateKey, false);
      return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
    } catch {
      const ms = this.prefs.recordFailedAttempt(Date.now());
      if (ms > 0) return { ok: false, error: `Falsches Passwort. Zu viele Fehlversuche – bitte warte ${Math.ceil(ms / 1000)} Sekunden.`, lockedUntilMs: Date.now() + ms };
      return { ok: false, error: 'Falsches Passwort' };
    }
  }

  async unlockKeyring(): Promise<AuthResult & { snapshot?: AppSnapshot }> {
    if (!this.vault.exists()) return { ok: false, error: 'Kein Vault vorhanden.' };
    if (this.remainingLockMs() > 0) return this.lockoutResult();
    try {
      const { data } = await this.vault.unlockWithKeyring();
      const privateKey = await importPrivateJwk(data.privateJwk as JsonWebKey);
      await this.activateSession(data as VaultData, privateKey, false);
      return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
    } catch {
      const ms = this.prefs.recordFailedAttempt(Date.now());
      return { ok: false, error: ms > 0 ? `Entsperren fehlgeschlagen. Bitte warte ${Math.ceil(ms / 1000)} Sekunden.` : 'Schnellentsperrung fehlgeschlagen. Bitte Passcode verwenden.' };
    }
  }

  private async silentPanicWipe(): Promise<void> {
    await this.wipeLocalKeepIdentifier(false);
  }

  async lock(): Promise<{ ok: boolean }> {
    if (this.phase === 'locked' || this.phase === 'auth') {
      this.vault.lock();
      return { ok: true };
    }
    try {
      if (this.callManager?.hasActiveCall()) await this.callManager.abortAll('hangup');
    } catch {
      // ignore
    }
    await this.saveCacheNow();
    this.ws.disconnect();
    this.clearTimers();
    this.stopTurnRefresh();
    this.resetIceConfig();
    this.avatarCache.clear();
    this.host?.cancelCallNotification();
    this.cache.lock();
    this.vault.lock();
    this.privateKey = null;
    this.vaultData = null;
    this.sharedKeyCache.clear();
    this.api.setToken(null);
    this.burners = [];
    this.currentChatsCache = [];
    this.serverChats = [];
    this.chatMeta.clear();
    this.roomPeerMap.clear();
    this.activeConversationKey = null;
    this.notificationDeduper.clear();
    await this.host?.clearRendererSession();
    this.phase = this.vault.exists() ? 'locked' : 'auth';
    this.host?.emitMain({ type: 'phase', phase: this.phase });
    this.host?.updateTray();
    return { ok: true };
  }

  private wipeLocalFilesOnly(): void {
    this.cache.wipeFile();
    this.vault.wipeVaultFiles();
    this.prefs.clearSecrets();
  }

  private async wipeLocalKeepIdentifier(keepIdentifier: boolean): Promise<void> {
    try {
      if (this.callManager?.hasActiveCall()) await this.callManager.abortAll('hangup');
    } catch {
      // ignore
    }
    this.ws.disconnect();
    this.clearTimers();
    this.stopTurnRefresh();
    this.resetIceConfig();
    this.avatarCache.clear();
    this.host?.cancelCallNotification();
    this.cache.wipeFile();
    this.vault.wipeVaultFiles();
    this.prefs.clearSecrets();
    if (!keepIdentifier) this.prefs.writePrefs({ savedIdentifier: '' });
    this.privateKey = null;
    this.vaultData = null;
    this.pendingSession = null;
    this.sharedKeyCache.clear();
    this.api.setToken(null);
    this.burners = [];
    this.currentChatsCache = [];
    this.serverChats = [];
    this.chatMeta.clear();
    this.roomPeerMap.clear();
    this.activeConversationKey = null;
    this.notificationDeduper.clear();
    this.qrScanActive = false;
    this.voiceSessionActive = false;
    await this.host?.clearRendererSession();
    this.phase = 'auth';
    this.host?.emitMain({ type: 'phase', phase: this.phase });
    this.host?.updateTray();
  }

  async logout(): Promise<{ ok: boolean }> {
    await this.wipeLocalKeepIdentifier(true);
    return { ok: true };
  }

  async emergencyLock(): Promise<{ ok: boolean }> {
    await this.wipeLocalKeepIdentifier(true);
    return { ok: true };
  }

  async switchAccount(): Promise<{ ok: boolean }> {
    await this.wipeLocalKeepIdentifier(false);
    return { ok: true };
  }

  private async handleUnauthorized(): Promise<void> {
    if (this.handlingUnauthorized) return;
    this.handlingUnauthorized = true;
    try {
      await this.wipeLocalKeepIdentifier(true);
      this.host?.emitMain({ type: 'toast', message: 'Sitzung abgelaufen. Bitte erneut anmelden.', error: true });
    } finally {
      this.handlingUnauthorized = false;
    }
  }

  /** 401/403 mit session_revoked: Sitzung löschen, sauber abmelden, Neu-Login erforderlich. */
  private async handleSessionRevoked(): Promise<void> {
    if (this.handlingUnauthorized) return;
    this.handlingUnauthorized = true;
    try {
      await this.wipeLocalKeepIdentifier(true);
      this.host?.emitMain({ type: 'toast', message: 'Sitzung widerrufen. Bitte erneut anmelden.', error: true });
    } finally {
      this.handlingUnauthorized = false;
    }
  }

  async changePasscode(currentPasscode: string, newPasscode: string): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked') return { ok: false, error: 'Vault ist gesperrt.' };
    if (!newPasscode || newPasscode.length < 8) return { ok: false, error: 'Der neue Passcode muss mindestens 8 Zeichen lang sein.' };
    try {
      await this.vault.changePasscode(currentPasscode, newPasscode);
      return { ok: true };
    } catch {
      return { ok: false, error: 'Aktueller Passcode ist falsch.' };
    }
  }

  async updateAccountWrap(identifier: string, password: string): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const oldToken = this.api.token;
    const oldExpiresAt = this.api.getTokenExpiresAt();
    try {
      const data = await this.api.request<{ user: UserInfo; profile: ProfileInfo; access_token: string }>('/api/auth/login', {
        method: 'POST',
        body: { identifier: identifier.trim(), password },
        auth: false
      });
      if (!data?.user || !data?.profile || !data?.access_token) return { ok: false, error: GENERIC_LOGIN_ERROR };
      if (data.user.id !== this.vaultData.user.id) return { ok: false, error: GENERIC_LOGIN_ERROR };
      if ((data.profile.public_key || '') !== this.vaultData.publicKeyB64) {
        return { ok: false, error: 'Der öffentliche Schlüssel des Kontos weicht ab. Aktualisierung abgebrochen.' };
      }
      // alten Wrap beibehalten bis alles geprüft ist
      await this.vault.replaceAccountPasswordWrap(password);
      const tokenExpiresAt = resolveTokenExpiry(data as unknown as Record<string, unknown>);
      this.vaultData.profile = { ...this.vaultData.profile, ...data.profile };
      delete (this.vaultData.profile as unknown as Record<string, unknown>).avatar_url;
      await this.storeSessionToken(data.access_token, tokenExpiresAt);
      this.api.setToken(data.access_token, tokenExpiresAt);
      await this.saveVault();
      return { ok: true };
    } catch (e) {
      // bei Fehler bleibt der alte Wrap unverändert; Token zurücksetzen
      this.api.setToken(oldToken, oldExpiresAt);
      return { ok: false, error: e instanceof Error ? e.message : 'Kontopasswort konnte nicht geprüft werden.' };
    }
  }

  async setKeyring(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked') return { ok: false, error: 'Vault ist gesperrt.' };
    if (enabled) {
      if (!(await this.vault.canUseKeyring())) return { ok: false, error: 'Systemschlüsselbund ist nicht verfügbar.' };
      try {
        await this.vault.enableKeyring();
      } catch {
        return { ok: false, error: 'Schnellentsperrung konnte nicht eingerichtet werden.' };
      }
    } else {
      await this.vault.disableKeyring();
      if (this.vaultData) {
        this.vaultData.settings.autoUnlock = false;
        await this.saveVault();
      }
    }
    this.host?.emitMain({ type: 'phase', phase: this.phase, bootstrap: await this.bootstrap() });
    return { ok: true };
  }

  async setAutoLock(minutes: 0 | 5 | 15 | 30 | 60): Promise<{ ok: boolean }> {
    if (!this.vaultData) return { ok: false };
    this.vaultData.settings.autoLockMinutes = minutes;
    await this.saveVault();
    return { ok: true };
  }

  async setPanicPassword(accountPassword: string, panicPassword: string): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked') return { ok: false, error: 'Vault ist gesperrt.' };
    if (!panicPassword || panicPassword.length < 6) return { ok: false, error: 'Das Panik-Passwort muss mindestens 6 Zeichen lang sein.' };
    if (!this.vault.hasAccountPasswordWrap()) return { ok: false, error: 'Kontopasswort-Wrap ist nicht eingerichtet.' };
    if (await this.prefs.verifyPanicPassword(panicPassword)) return { ok: false, error: 'Das neue Panik-Passwort ist bereits gesetzt.' };
    try {
      const ok = await this.vault.verifyAccountPasswordWrap(accountPassword);
      if (!ok) return { ok: false, error: 'Aktuelles Kontopasswort ist falsch.' };
      if (panicPassword === accountPassword) return { ok: false, error: 'Das Panik-Passwort muss sich vom Kontopasswort unterscheiden.' };
      if (await this.vault.verifyPasscodeWrap(panicPassword)) {
        return { ok: false, error: 'Das Panik-Passwort muss sich vom App-Passcode unterscheiden.' };
      }
      await this.prefs.setPanicPassword(panicPassword);
      return { ok: true };
    } catch {
      return { ok: false, error: 'Panik-Passwort konnte nicht gesetzt werden.' };
    }
  }

  async removePanicPassword(passcode: string): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked') return { ok: false, error: 'Vault ist gesperrt.' };
    const ok = await this.vault.verifyPasscodeWrap(passcode);
    if (!ok) return { ok: false, error: 'App-Passcode ist falsch.' };
    this.prefs.removePanicPassword();
    return { ok: true };
  }

  async setDeadman(mode: 'off' | '24h' | '48h' | '7d'): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    this.vaultData.settings.deadman = mode;
    this.prefs.setDeadman(mode, Date.now());
    this.prefs.forceTouchActivity(Date.now());
    await this.saveVault();
    return { ok: true };
  }

  async deactivateAccount(): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Nicht angemeldet.' };
    try {
      await this.api.request('/api/auth/deactivate', { method: 'POST', body: { user_id: this.vaultData.user.id } });
      await this.wipeLocalKeepIdentifier(true);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Konto konnte nicht deaktiviert werden.' };
    }
  }

  async deleteAccount(usernameConfirm: string): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Nicht angemeldet.' };
    if (usernameConfirm !== this.vaultData.user.username) return { ok: false, error: 'Der eingegebene Nutzername stimmt nicht überein.' };
    try {
      await this.api.request('/api/auth/delete-account', { method: 'POST', body: { user_id: this.vaultData.user.id } });
      await this.wipeLocalKeepIdentifier(true);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Konto konnte nicht gelöscht werden.' };
    }
  }

  // ---------------------------------------------------------------------------
  // Snapshot & settings/profile
  // ---------------------------------------------------------------------------

  async getSnapshot(): Promise<AppSnapshot | null> {
    if (this.phase !== 'unlocked' || !this.vaultData) return null;
    const prefs = this.prefs.readPrefs();
    const safety = this.prefs.readSafety();
    this.vaultData.settings.deadman = safety.deadman.mode;
    return {
      user: toViewOnly(this.vaultData.user),
      profile: toViewOnly(this.vaultData.profile),
      settings: toViewOnly(this.vaultData.settings),
      contacts: toViewOnly(dedupeContacts(this.vaultData.contacts)),
      groups: toViewOnly(this.vaultData.groups),
      chats: toViewOnly(this.currentChatsCache),
      burners: toViewOnly(this.burners),
      connection: this.ws.status,
      sandboxDisabled: app.commandLine.hasSwitch('no-sandbox'),
      platform: process.platform,
      version: app.getVersion(),
      packaged: app.isPackaged,
      keyringAvailable: this.keyringAvailable,
      keyringEnabled: await this.vault.hasKeyringWrap(),
      desktopIntegration: !!prefs.desktopIntegrationInstalled,
      deadman: safety.deadman.mode,
      panicSet: !!safety.panicVerifier,
      onboarded: !!this.vaultData.onboardedV1
    };
  }

  async updateSettings(patch: Record<string, unknown>): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const s = this.vaultData.settings;
    if (typeof patch.theme === 'string' && ['system', 'light', 'dark'].includes(patch.theme)) s.theme = patch.theme as AppSettings['theme'];
    if (typeof patch.language === 'string' && ['de', 'en'].includes(patch.language)) s.language = patch.language as AppSettings['language'];
    if (typeof patch.fontSize === 'number' && Number.isFinite(patch.fontSize)) s.fontSize = Math.min(22, Math.max(12, patch.fontSize));
    if (typeof patch.bubbleSize === 'number' && Number.isFinite(patch.bubbleSize)) s.bubbleSize = Math.min(88, Math.max(50, patch.bubbleSize));
    if (typeof patch.chatTheme === 'string' && ['default', 'ocean', 'violet', 'rose', 'sunset', 'midnight'].includes(patch.chatTheme)) {
      if (patch.chatTheme !== s.chatTheme) s.bubbleColor = '';
      s.chatTheme = patch.chatTheme as AppSettings['chatTheme'];
    }
    if (typeof patch.bubbleColor === 'string') {
      const v = patch.bubbleColor.trim();
      s.bubbleColor = /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : '';
    }
    for (const key of ['watermark', 'notificationsEnabled', 'muteMessages', 'closeToTray', 'autoStart', 'autoUnlock', 'callFullscreen'] as const) {
      if (typeof patch[key] === 'boolean') {
        if (key === 'autoStart') continue;
        if (key === 'autoUnlock' && patch[key] === true) {
          if (!(await this.vault.hasKeyringWrap())) {
            s.autoUnlock = false;
          } else s.autoUnlock = true;
        } else s[key] = patch[key] as never;
      }
    }
    if (typeof patch.autoLockMinutes === 'number' && [0, 5, 15, 30, 60].includes(patch.autoLockMinutes)) {
      s.autoLockMinutes = patch.autoLockMinutes as AppSettings['autoLockMinutes'];
    }
    await this.saveVault();
    this.host?.updateTray();
    return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
  }

  async updateProfile(patch: Record<string, unknown>): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const allowed: Record<string, unknown> = {};
    if ('avatar_url' in patch || 'avatarUrl' in patch) {
      return { ok: false, error: 'Externe Avatar-URLs werden nicht unterstützt. Bitte lade ein Profilbild hoch.' };
    }
    if (typeof patch.display_name === 'string') allowed.display_name = patch.display_name.slice(0, 60);
    if (typeof patch.bio === 'string') allowed.bio = patch.bio.slice(0, 160);
    if (typeof patch.share_profile === 'boolean') allowed.share_profile = patch.share_profile;
    if (typeof patch.read_receipts_enabled === 'boolean') allowed.read_receipts_enabled = patch.read_receipts_enabled;
    if (Object.keys(allowed).length === 0) return { ok: false, error: 'Keine gültigen Felder.' };
    try {
      const updated = await this.api.request<ProfileInfo[]>('/api/profiles/update', { method: 'PATCH', body: allowed });
      const first = Array.isArray(updated) ? updated[0] : null;
      if (first) this.vaultData.profile = { ...this.vaultData.profile, ...first };
      delete (this.vaultData.profile as unknown as Record<string, unknown>).avatar_url;
      await this.saveVault();
      return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Profil konnte nicht aktualisiert werden.' };
    }
  }

  async uploadAvatar(input: { bytes: Uint8Array; mime: string }): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const bytes = input?.bytes;
    const mime = String(input?.mime || '').toLowerCase();
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return { ok: false, error: 'Kein Bild ausgewählt.' };
    if (bytes.length > MAX_AVATAR_BYTES) return { ok: false, error: 'Profilbild ist zu groß (max. 512 KB).' };
    const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
    if (!/^image\/(png|jpeg|webp|gif)$/.test(normalizedMime)) {
      return { ok: false, error: 'Nur PNG, JPEG, WebP oder GIF erlaubt.' };
    }
    try {
      const res = await this.api.request<Record<string, unknown>>('/api/avatar', {
        method: 'POST',
        rawBody: bytes,
        headers: { 'Content-Type': normalizedMime, Accept: 'application/json' },
        timeoutMs: 60000
      });
      const updatedAt = res && typeof res.avatar_updated_at === 'string' ? res.avatar_updated_at : new Date().toISOString();
      this.vaultData.profile = { ...this.vaultData.profile, avatar_updated_at: updatedAt };
      delete (this.vaultData.profile as unknown as Record<string, unknown>).avatar_url;
      this.avatarCache.clear();
      await this.saveVault();
      this.host?.emitMain({ type: 'refresh', scope: 'all' });
      return { ok: true, snapshot: (await this.getSnapshot()) ?? undefined };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Profilbild konnte nicht hochgeladen werden.' };
    }
  }

  async fetchAvatar(userId: string, version?: string | number | null): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const id = String(userId || '').trim();
    if (!id || id.length > 200 || !/^[A-Za-z0-9_.:-]+$/.test(id)) return { ok: false, error: 'Ungültige Nutzer-ID.' };
    const cacheKey = `${id}|${version == null ? '' : String(version).slice(0, 100)}`;
    const cached = this.avatarCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) return { ok: true, dataUrl: cached.dataUrl };
    try {
      const img = await this.api.getAvatarBytes(id);
      const dataUrl = `data:${img.contentType};base64,${Buffer.from(img.bytes).toString('base64')}`;
      if (this.avatarCache.size >= 200) {
        const oldest = this.avatarCache.keys().next().value;
        if (oldest) this.avatarCache.delete(oldest);
      }
      this.avatarCache.set(cacheKey, { at: Date.now(), dataUrl });
      return { ok: true, dataUrl };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Profilbild konnte nicht geladen werden.' };
    }
  }

  async backupKeys(): Promise<{ ok: boolean; path?: string; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const profile = this.vaultData.profile;
    if (!profile.encrypted_private_key || !this.vaultData.publicKeyB64) return { ok: false, error: 'Keine Schlüsseldaten vorhanden.' };
    const backup = {
      app: 'SQUALL',
      version: 3,
      timestamp: new Date().toISOString(),
      user: { id: this.vaultData.user.id, username: this.vaultData.user.username, main_number: this.vaultData.user.main_number },
      publicKey: this.vaultData.publicKeyB64,
      encrypted_private_key: profile.encrypted_private_key
    };
    const json = JSON.stringify(backup, null, 2);
    // Sicherstellen, dass kein privates JWK im Klartext exportiert wird
    if (/"d"\s*:/.test(json) || /"privateJwk"/.test(json)) return { ok: false, error: 'Backup-Erstellung abgebrochen.' };
    const win = this.host?.getMainWindow() ?? undefined;
    const result = await dialog.showSaveDialog(win as any, {
      title: 'Schlüssel-Backup speichern',
      defaultPath: `squall-keys-backup-${this.vaultData.user.main_number}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false, error: 'Abgebrochen.' };
    try {
      writeFileSync(result.filePath, json, { mode: 0o600 });
      return { ok: true, path: result.filePath };
    } catch {
      return { ok: false, error: 'Backup konnte nicht gespeichert werden.' };
    }
  }

  async onboardingComplete(): Promise<{ ok: boolean }> {
    if (!this.vaultData) return { ok: false };
    this.vaultData.onboardedV1 = true;
    await this.saveVault();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Vault save + cache save helpers
  // ---------------------------------------------------------------------------

  private async saveVault(): Promise<void> {
    if (!this.vaultData || this.phase !== 'unlocked') return;
    try {
      await this.vault.saveData(this.vaultData);
    } catch {
      // Schreibfehler nicht mit Secrets loggen
    }
  }

  private async saveCacheNow(): Promise<void> {
    if (this.cacheSaveTimer) {
      clearTimeout(this.cacheSaveTimer);
      this.cacheSaveTimer = null;
    }
    try {
      await this.cache.save();
    } catch {
      // ignore
    }
  }

  private saveCacheSoon(): void {
    if (this.cacheSaveTimer) return;
    this.cacheSaveTimer = setTimeout(() => {
      this.cacheSaveTimer = null;
      void this.saveCacheNow();
    }, 400);
  }

  // ---------------------------------------------------------------------------
  // Keys & contact helpers
  // ---------------------------------------------------------------------------

  private findContact(number: string): ContactRecord | undefined {
    return this.vaultData?.contacts.find((c) => c.number === number || (c.isBurner && c.number === number));
  }

  private async getSharedKey(peerPubKeyB64: string): Promise<CryptoKey> {
    if (!this.privateKey) throw new Error('Vault ist gesperrt.');
    const cached = this.sharedKeyCache.get(peerPubKeyB64);
    if (cached) return cached;
    const pub = await importPublicKeyB64(peerPubKeyB64);
    const key = await deriveSharedAesKey(this.privateKey, pub);
    this.sharedKeyCache.set(peerPubKeyB64, key);
    return key;
  }

  private async sharedKeyForContact(contact: ContactRecord): Promise<CryptoKey> {
    if (!contact.pubKeyB64) throw new Error('Kein Schlüssel für diesen Kontakt vorhanden.');
    return this.getSharedKey(contact.pubKeyB64);
  }

  private currentKeyEpoch(): number {
    const raw = Number(this.vaultData?.profile?.key_epoch);
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 1;
  }

  private async encryptForContact(text: string, contact: ContactRecord): Promise<string> {
    if (!this.privateKey || !this.vaultData) throw new Error('Vault ist gesperrt.');
    if (!contact.pubKeyB64) throw new Error('Kein Schlüssel für diesen Kontakt vorhanden.');
    const senderKeyId = await computeSenderKeyId(this.vaultData.publicKeyB64);
    return encryptPayloadV2(text, {
      senderPrivateKey: this.privateKey,
      recipientPublicKeyB64: contact.pubKeyB64,
      senderKeyId,
      epoch: this.currentKeyEpoch()
    });
  }

  private cachedLocalText(key: string, messageId: string): string | undefined {
    if (!key || !messageId) return undefined;
    const hit = this.cache.getMessages(key).find((m) => m.id === messageId);
    return typeof hit?.localText === 'string' ? hit.localText : undefined;
  }

  /**
   * Entschlüsselt v2-Envelopes (ephemeres ECDH + HKDF + AES-GCM) und weiterhin
   * v1-Envelopes. Eigene v2-Nachrichten werden aus dem lokalen Klartext-Cache gelesen.
   */
  private async decryptFromContact(
    payload: string | Record<string, unknown>,
    contact: ContactRecord,
    own: boolean,
    localText?: string
  ): Promise<string> {
    if (!this.privateKey) throw new Error('Vault ist gesperrt.');
    let obj: unknown = payload;
    if (typeof payload === 'string') {
      try {
        obj = JSON.parse(payload);
      } catch {
        obj = null;
      }
    }
    const isV2 = !!obj && typeof obj === 'object' && Number((obj as { v?: unknown }).v) === 2;
    if (isV2) {
      if (own) {
        if (typeof localText === 'string' && localText.length > 0) return localText;
        throw new Error('Eigene v2-Nachricht nicht lokal entschlüsselbar.');
      }
      const expectedSenderKeyId = await computeSenderKeyId(contact.pubKeyB64);
      return decryptPayloadCompat(payload, {
        recipientPrivateKey: this.privateKey,
        senderPublicKeyB64: contact.pubKeyB64,
        expectedSenderKeyId
      });
    }
    const shared = await this.sharedKeyForContact(contact);
    return decryptPayloadCompat(payload, { legacySharedKey: shared });
  }

  private verificationStatus(contact: ContactRecord | undefined): 'verified' | 'changed' | 'unverified' | 'unavailable' {
    if (!contact || contact.isSupport || !contact.pubKeyB64) return 'unavailable';
    const v = this.vaultData?.verifications[contact.number];
    if (contact.keyChanged) return 'changed';
    if (v && v.pubKey === contact.pubKeyB64) return 'verified';
    if (v && v.pubKey !== contact.pubKeyB64) return 'changed';
    return 'unverified';
  }

  async resolveProfile(query: string): Promise<{ ok: boolean; profile?: Record<string, unknown>; error?: string }> {
    const q = String(query || '').trim().replace(/^squall:\/\/chat\//i, '');
    if (!q) return { ok: false, error: 'Nummer oder Nutzername erforderlich.' };
    const param = /^\d{8}$/.test(q) ? `number=${encodeURIComponent(q)}` : `username=${encodeURIComponent(q)}`;
    try {
      const profile = await this.api.request<Record<string, unknown>>(`/api/profiles/resolve?${param}`);
      return { ok: true, profile };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Profil konnte nicht aufgelöst werden.' };
    }
  }

  private async ensureContactForNumber(number: string, allowResolve: boolean): Promise<ContactRecord | null> {
    if (!this.vaultData || isSupportNumber(number)) return null;
    const existing = this.findContact(number);
    if (existing) return existing;
    if (!allowResolve) return null;
    try {
      const res = await this.resolveProfile(number);
      if (!res.ok || !res.profile) return null;
      const p = res.profile;
      if (p.isSupport) return null;
      const pub = String(p.public_key || '');
      if (!pub || pub.length < 10) return null;
      const contact: ContactRecord = {
        number: String(p.number || number),
        username: p.username ? String(p.username) : undefined,
        displayName: p.display_name ? String(p.display_name) : null,
        bio: p.bio ? String(p.bio) : '',
        userId: p.id ? String(p.id) : undefined,
        avatarUpdatedAt: p.avatar_updated_at ? String(p.avatar_updated_at) : null,
        pubKeyB64: pub,
        shareProfile: !!p.share_profile,
        isBurner: !!p.isBurner
      };
      // Falls isBurner: Kontaktnummer ist Burner-Nummer (p.number entspricht der Suchnummer)
      this.vaultData.contacts.push(contact);
      this.vaultData.hiddenContacts = this.vaultData.hiddenContacts.filter((n) => n !== contact.number);
      await this.saveVault();
      this.host?.emitMain({ type: 'refresh', scope: 'all' });
      return contact;
    } catch {
      return null;
    }
  }

  async addContact(query: string, nickname?: string): Promise<{ ok: boolean; contact?: ContactRecord; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const res = await this.resolveProfile(query);
    if (!res.ok || !res.profile) return { ok: false, error: res.error || 'Profil nicht gefunden.' };
    const p = res.profile;
    if (p.isSupport) return { ok: false, error: 'Der Support ist kein Chatpartner. Bitte erstelle ein Support-Ticket.' };
    const pub = String(p.public_key || '');
    if (!pub || pub.length < 10) return { ok: false, error: 'Öffentlicher Schlüssel nicht verfügbar.' };
    const number = String(p.number || '');
    if (!number) return { ok: false, error: 'Ungültige Kontaktnummer.' };
    const contact: ContactRecord = {
      number,
      username: p.username ? String(p.username) : undefined,
      displayName: p.display_name ? String(p.display_name) : null,
      nickname: nickname ? nickname.slice(0, 80) : this.findContact(number)?.nickname ?? null,
      bio: p.bio ? String(p.bio) : '',
      userId: p.id ? String(p.id) : undefined,
      avatarUpdatedAt: p.avatar_updated_at ? String(p.avatar_updated_at) : null,
      pubKeyB64: pub,
      shareProfile: !!p.share_profile,
      isBurner: !!p.isBurner,
      keyChanged: false
    };
    const idx = this.vaultData.contacts.findIndex((c) => c.number === number);
    if (idx >= 0) this.vaultData.contacts[idx] = { ...this.vaultData.contacts[idx], ...contact };
    else this.vaultData.contacts.push(contact);
    this.vaultData.hiddenContacts = this.vaultData.hiddenContacts.filter((n) => n !== number);
    await this.saveVault();
    try {
      await this.api.request('/api/contacts', { method: 'POST', body: { contact_number: number, nickname: contact.nickname ?? null } });
    } catch {
      // Kontakt ist lokal gespeichert; Server-Sync kann später erfolgen
    }
    await this.refreshChats();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true, contact };
  }

  async updateContactNickname(number: string, nickname: string): Promise<{ ok: boolean; snapshot?: AppSnapshot }> {
    if (!this.vaultData) return { ok: false };
    const contact = this.findContact(number);
    if (!contact) return { ok: false };
    contact.nickname = nickname.trim() ? nickname.trim().slice(0, 80) : null;
    await this.saveVault();
    try {
      await this.api.request('/api/contacts', { method: 'POST', body: { contact_number: number, nickname: contact.nickname } });
    } catch {
      // ignore
    }
    await this.refreshChats();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
  }

  async removeContact(number: string): Promise<{ ok: boolean; snapshot?: AppSnapshot }> {
    if (!this.vaultData) return { ok: false };
    try {
      await this.api.request(`/api/contacts?contact_number=${encodeURIComponent(number)}`, { method: 'DELETE' });
    } catch {
      // lokal trotzdem entfernen
    }
    this.vaultData.contacts = this.vaultData.contacts.filter((c) => c.number !== number);
    if (!this.vaultData.hiddenContacts.includes(number)) this.vaultData.hiddenContacts.push(number);
    delete this.vaultData.verifications[number];
    await this.saveVault();
    await this.refreshChats();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
  }

  async refreshContact(number: string): Promise<{ ok: boolean; status?: string; error?: string }> {
    if (!this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const contact = this.findContact(number);
    if (!contact) return { ok: false, error: 'Kontakt nicht gefunden.' };
    if (contact.isSupport || isSupportNumber(number)) return { ok: true, status: 'unavailable' };
    const res = await this.resolveProfile(number);
    if (!res.ok || !res.profile) return { ok: false, error: res.error || 'Profil konnte nicht aktualisiert werden.' };
    const p = res.profile;
    if (p.isSupport) return { ok: true, status: 'unavailable' };
    const newPub = String(p.public_key || '');
    if (newPub && newPub !== contact.pubKeyB64) {
      contact.pubKeyB64 = newPub;
      contact.keyChanged = true;
      await this.saveVault();
    }
    contact.displayName = p.display_name ? String(p.display_name) : contact.displayName;
    contact.username = p.username ? String(p.username) : contact.username;
    if (p.id) contact.userId = String(p.id);
    if (p.avatar_updated_at !== undefined) {
      contact.avatarUpdatedAt = p.avatar_updated_at ? String(p.avatar_updated_at) : contact.avatarUpdatedAt;
    }
    contact.bio = p.bio ? String(p.bio) : contact.bio;
    contact.shareProfile = !!p.share_profile;
    await this.saveVault();
    const status = this.verificationStatus(contact);
    await this.refreshChats();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true, status };
  }

  async getSecurityNumber(number: string): Promise<{ ok: boolean; info?: SecurityNumberInfo; error?: string }> {
    if (!this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const contact = this.findContact(number);
    if (!contact || contact.isSupport || !contact.pubKeyB64) {
      return {
        ok: true,
        info: {
          groups: [],
          myFingerprint: await getKeyFingerprint(this.vaultData.publicKeyB64),
          peerFingerprint: '',
          status: 'unavailable'
        }
      };
    }
    const groups = await computeSecurityNumber(this.vaultData.publicKeyB64, contact.pubKeyB64);
    const info: SecurityNumberInfo = {
      groups,
      myFingerprint: await getKeyFingerprint(this.vaultData.publicKeyB64),
      peerFingerprint: await getKeyFingerprint(contact.pubKeyB64),
      status: this.verificationStatus(contact)
    };
    return { ok: true, info };
  }

  async setContactVerified(number: string, verified: boolean): Promise<{ ok: boolean }> {
    if (!this.vaultData) return { ok: false };
    const contact = this.findContact(number);
    if (!contact || contact.isSupport) return { ok: false };
    if (verified) {
      this.vaultData.verifications[number] = { pubKey: contact.pubKeyB64, verifiedAt: new Date().toISOString() };
      contact.keyChanged = false;
    } else {
      delete this.vaultData.verifications[number];
      contact.keyChanged = false;
    }
    await this.saveVault();
    await this.refreshChats();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true };
  }

  private async mergeServerContacts(): Promise<void> {
    if (this.phase !== 'unlocked' || !this.vaultData) return;
    try {
      const list = await this.api.request<Array<{ contact_number?: string; nickname?: string | null }>>('/api/contacts');
      if (!Array.isArray(list)) return;
      let changed = false;
      for (const row of list) {
        const num = String(row?.contact_number || '').trim();
        if (!num || isSupportNumber(num)) continue;
        if (this.vaultData.hiddenContacts.includes(num)) continue;
        const existing = this.findContact(num);
        // Bestehende Altkontakte ohne userId/avatarUpdatedAt werden nachgefüllt (Avatar-Anzeige).
        if (existing && existing.userId && existing.avatarUpdatedAt !== undefined) continue;
        try {
          const res = await this.resolveProfile(num);
          if (!res.ok || !res.profile || res.profile.isSupport) continue;
          const pub = String(res.profile.public_key || '');
          if (!pub || pub.length < 10) {
            if (existing && existing.avatarUpdatedAt === undefined) {
              existing.avatarUpdatedAt = null;
              changed = true;
            }
            continue;
          }
          if (existing) {
            if (res.profile.id) existing.userId = String(res.profile.id);
            existing.avatarUpdatedAt = res.profile.avatar_updated_at ? String(res.profile.avatar_updated_at) : existing.avatarUpdatedAt ?? null;
            if (res.profile.username) existing.username = String(res.profile.username);
            if (res.profile.display_name) existing.displayName = String(res.profile.display_name);
            if (res.profile.bio) existing.bio = String(res.profile.bio);
            changed = true;
            continue;
          }
          this.vaultData.contacts.push({
            number: String(res.profile.number || num),
            username: res.profile.username ? String(res.profile.username) : undefined,
            displayName: res.profile.display_name ? String(res.profile.display_name) : null,
            nickname: row.nickname || null,
            bio: res.profile.bio ? String(res.profile.bio) : '',
            userId: res.profile.id ? String(res.profile.id) : undefined,
            avatarUpdatedAt: res.profile.avatar_updated_at ? String(res.profile.avatar_updated_at) : null,
            pubKeyB64: pub,
            shareProfile: !!res.profile.share_profile,
            isBurner: !!res.profile.isBurner
          });
          changed = true;
        } catch {
          // Kontakt nicht auflösbar
        }
      }
      if (changed) {
        await this.saveVault();
        await this.refreshChats();
        this.host?.emitMain({ type: 'refresh', scope: 'all' });
      }
    } catch {
      // Serverkontakte optional
    }
  }

  // ---------------------------------------------------------------------------
  // Groups
  // ---------------------------------------------------------------------------

  async createGroup(name: string, members: string[]): Promise<{ ok: boolean; group?: GroupRecord; snapshot?: AppSnapshot; error?: string }> {
    if (!this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const cleanName = String(name || '').trim().slice(0, 40);
    if (!cleanName) return { ok: false, error: 'Gruppenname erforderlich.' };
    const own = this.vaultData.user.main_number;
    const cleanMembers = [...new Set((members || []).filter((m) => m && m !== own && !isSupportNumber(m) && this.findContact(m)))];
    if (cleanMembers.length === 0) return { ok: false, error: 'Bitte mindestens einen Kontakt auswählen.' };
    let id = `grp-${generate8DigitNumber()}`;
    while (this.vaultData.groups.some((g) => g.id === id)) id = `grp-${generate8DigitNumber()}`;
    const group: GroupRecord = { id, name: cleanName, members: cleanMembers };
    this.vaultData.groups.push(group);
    await this.saveVault();
    await this.refreshChats();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true, group, snapshot: await this.getSnapshot() ?? undefined };
  }

  async updateGroup(input: { id: string; name?: string; members?: string[] }): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }> {
    if (!this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const group = this.vaultData.groups.find((g) => g.id === input.id);
    if (!group) return { ok: false, error: 'Gruppe nicht gefunden.' };
    if (input.name !== undefined) {
      const n = input.name.trim().slice(0, 40);
      if (!n) return { ok: false, error: 'Gruppenname erforderlich.' };
      group.name = n;
    }
    if (input.members !== undefined) {
      const own = this.vaultData.user.main_number;
      const clean = [...new Set(input.members.filter((m) => m && m !== own && !isSupportNumber(m)))];
      if (clean.length === 0) return { ok: false, error: 'Eine Gruppe braucht mindestens einen Kontakt.' };
      group.members = clean;
    }
    await this.saveVault();
    await this.refreshChats();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
  }

  async deleteGroup(id: string): Promise<{ ok: boolean; snapshot?: AppSnapshot }> {
    if (!this.vaultData) return { ok: false };
    this.vaultData.groups = this.vaultData.groups.filter((g) => g.id !== id);
    this.cache.clearMessages(`grp:${id}`);
    delete this.vaultData.unread[`grp:${id}`];
    await this.saveVault();
    await this.saveCacheNow();
    await this.refreshChats();
    this.host?.emitMain({ type: 'refresh', scope: 'all' });
    return { ok: true, snapshot: await this.getSnapshot() ?? undefined };
  }

  private async handleIncomingGroupChat(message: ServerMessage, payload: ParsedPayload, _contact: ContactRecord | null): Promise<void> {
    if (!this.vaultData) return;
    const rawId = typeof payload.groupId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(payload.groupId) ? payload.groupId : `grp-${generate8DigitNumber()}`;
    const key = `grp:${rawId}`;
    const own = this.vaultData.user.main_number;
    const payloadMembers = Array.isArray(payload.members)
      ? (payload.members as unknown[]).map((m) => String(m)).filter((m) => /^\d{8}$/.test(m) && m !== own && !isSupportNumber(m))
      : [];
    let group = this.vaultData.groups.find((g) => g.id === rawId);
    let changed = false;
    if (!group) {
      const senderNumber = String(payload.sender || message.sender_number || '').trim();
      const memberList = payloadMembers.length > 0 ? payloadMembers : senderNumber && !isSupportNumber(senderNumber) ? [senderNumber] : [];
      group = {
        id: rawId,
        name: String(payload.groupName || 'Gruppe').trim().slice(0, 40) || 'Gruppe',
        members: [...new Set(memberList)]
      };
      this.vaultData.groups.push(group);
      changed = true;
    } else {
      for (const m of payloadMembers) {
        if (!group.members.includes(m)) {
          group.members.push(m);
          changed = true;
        }
      }
    }
    const text = typeof payload.text === 'string' ? payload.text : '';
    const senderNumber = String(payload.sender || message.sender_number || '').trim();
    const stored: StoredRawMessage = {
      ...message,
      sender_number: senderNumber || message.sender_number,
      localText: text
    };
    this.cache.upsertMessage(key, stored);
    this.saveCacheSoon();
    const visibleFocused = this.activeConversationKey === key && !!this.host?.isMainWindowFocused();
    if (!visibleFocused) {
      this.vaultData.unread[key] = (this.vaultData.unread[key] || 0) + 1;
    }
    if (changed) await this.saveVault();
    const settings = this.vaultData.settings;
    const content = buildMessageNotification({
      chatType: 'group',
      chatKey: key,
      messageId: message.id,
      unlocked: this.phase === 'unlocked',
      muted: settings.muteMessages,
      chatVisibleFocused: visibleFocused,
      dedupe: this.notificationDeduper
    });
    if (!content.suppress && settings.notificationsEnabled) {
      this.host?.showMessageNotification(content, { peer: key });
    }
    this.host?.emitMain({ type: 'refresh', scope: 'chats' });
    this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
    if (changed) this.host?.emitMain({ type: 'refresh', scope: 'all' });
  }

  // ---------------------------------------------------------------------------
  // WS + message processing
  // ---------------------------------------------------------------------------

  private startWs(): void {
    if (!this.api.token) return;
    this.ws.connect(
      async () => {
        try {
          return await this.api.requestWsTicket();
        } catch {
          return null;
        }
      },
      {
        onEvent: (event) => {
          void this.handleWsEvent(event);
        },
        onStatus: (status) => {
          this.host?.emitMain({ type: 'connection', status });
          this.host?.updateTray();
          if (status === 'connected') {
            void this.fetchPendingSignals().catch(() => {});
            void this.refreshChats().catch(() => {});
          }
        },
        onUnauthorized: () => {
          void this.handleUnauthorized();
        }
      }
    );
  }

  private async handleWsEvent(event: Record<string, unknown>): Promise<void> {
    if (this.phase !== 'unlocked' || !this.vaultData) return;
    const type = String(event.type || '');
    if (type === 'message' && event.message && typeof event.message === 'object') {
      await this.processServerMessage(event.message as ServerMessage, 'ws');
      return;
    }
    if (type === 'message_deleted') {
      const id = String(event.id || '');
      const roomId = String(event.room_id || '');
      let key = this.roomPeerMap.get(roomId);
      if (!key) key = this.findKeyContainingMessage(id);
      if (key) {
        this.cache.removeMessage(key, id);
        this.saveCacheSoon();
        this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
      }
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
      return;
    }
    if (type === 'messages_deleted') {
      const ids = Array.isArray(event.ids) ? (event.ids as unknown[]).map((x) => String(x)) : [];
      const roomId = String(event.room_id || '');
      let key = this.roomPeerMap.get(roomId);
      if (!key && ids[0]) key = this.findKeyContainingMessage(ids[0]);
      if (key) {
        this.cache.removeMessages(key, ids);
        this.saveCacheSoon();
        this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
      }
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
      return;
    }
    if (type === 'message_receipt') {
      const roomId = String(event.room_id || '');
      const ids = Array.isArray(event.message_ids) ? (event.message_ids as unknown[]).map((x) => String(x)) : [];
      const status = event.status === 'read' ? 'read' : 'delivered';
      let key = this.roomPeerMap.get(roomId);
      if (!key && ids[0]) key = this.findKeyContainingMessage(ids[0]);
      if (key) {
        this.cache.patchReceipts(key, ids, status, String((status === 'read' ? event.read_at : event.delivered_at) || new Date().toISOString()));
        this.saveCacheSoon();
        this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
      }
      return;
    }
    if (type === 'chat_updated') {
      const roomId = String(event.room_id || '');
      const key = this.roomPeerMap.get(roomId);
      if (key) {
        const meta = this.chatMeta.get(key) || { roomId };
        meta.retentionMode = typeof event.retention_mode === 'string' ? event.retention_mode : meta.retentionMode;
        meta.retentionSeconds = typeof event.retention_seconds === 'number' ? event.retention_seconds : meta.retentionSeconds;
        this.chatMeta.set(key, meta);
      }
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
      if (key) this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
      return;
    }
    if (type === 'chat_deleted') {
      const roomId = String(event.room_id || '');
      const key = this.roomPeerMap.get(roomId);
      const deletedBySelf = String(event.deleted_by || '') === this.vaultData.user.id;
      if (key && deletedBySelf) {
        this.cache.clearMessages(key);
        this.saveCacheSoon();
        if (this.vaultData) {
          delete this.vaultData.unread[key];
          await this.saveVault();
        }
      }
      await this.refreshChats().catch(() => {});
      if (key) this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
      return;
    }
    if (type === 'typing') {
      const fromNumber = String(event.from_number || '');
      if (fromNumber && fromNumber !== this.vaultData.user.main_number) {
        this.host?.emitMain({ type: 'typing', peer: fromNumber });
      }
      return;
    }
  }

  private findKeyContainingMessage(messageId: string): string | undefined {
    if (!messageId) return undefined;
    for (const key of Object.keys((this.cache as any).data?.messages || {})) {
      const list = this.cache.getMessages(key);
      if (list.some((m) => m.id === messageId)) return key;
    }
    return undefined;
  }

  private previewForView(view: MessageView): string {
    if (view.viewOnce) return 'Neue Nachricht';
    switch (view.kind) {
      case 'text':
        return view.text;
      case 'file': {
        const caption = typeof view.payload?.caption === 'string' ? view.payload.caption : '';
        return caption || 'Datei';
      }
      case 'voice':
        return 'Sprachnachricht';
      case 'location':
        return 'Standort';
      case 'event':
        return view.text ? `Event: ${view.text}` : 'Event';
      case 'call_event':
        return 'Anruf';
      default:
        return 'Neue Nachricht';
    }
  }

  async processServerMessage(message: ServerMessage, source: 'ws' | 'pending' | 'history'): Promise<void> {
    if (this.phase !== 'unlocked' || !this.vaultData || !this.privateKey) return;
    if (!message || typeof message !== 'object' || !message.id || !message.recipient_number || !message.sender_number) return;
    const own = message.sender_id === this.vaultData.user.id;
    const peer = own ? String(message.recipient_number) : String(message.sender_number);
    if (!peer || isSupportNumber(peer)) {
      // Systemkonto ist kein Chatpartner; solche Nachrichten nicht anzeigen
      if (!own) void this.deleteServerMessage(message.id);
      return;
    }
    let contact = this.findContact(peer);
    if (!own && !contact) contact = (await this.ensureContactForNumber(peer, true)) ?? undefined;
    let plaintext: string | null = null;
    let parsed: ParsedPayload | null = null;
    if (contact) {
      try {
        const localText = own ? this.cachedLocalText(peer, message.id) : undefined;
        plaintext = await this.decryptFromContact(message.encrypted_payload, contact, own, localText);
        parsed = parsePayload(plaintext);
      } catch {
        plaintext = null;
        parsed = null;
      }
    }

    if (parsed?.type === 'call-signal' && !own) {
      const payload = parsed as unknown as CallSignalPayload;
      await this.callManager.handleSignal(message, payload, Date.now());
      await this.deleteServerMessage(message.id);
      return;
    }
    if (parsed?.type === 'call-signal' && own) return;
    if (parsed?.type === 'dummy_traffic') return;
    if (parsed?.type === 'group_chat') {
      if (own) return;
      await this.handleIncomingGroupChat(message, parsed, contact ?? null);
      return;
    }

    const key = peer;
    this.cache.upsertMessage(key, message);
    this.saveCacheSoon();

    if (own) {
      this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
      return;
    }

    // Zustellbestätigung unabhängig von Lesebestätigungen
    this.queueDelivered(message.id);
    const visibleFocused = this.activeConversationKey === key && !!this.host?.isMainWindowFocused();
    if (!visibleFocused) {
      this.vaultData.unread[key] = (this.vaultData.unread[key] || 0) + 1;
      await this.saveVault();
    } else if (message.room_id) {
      void this.markRoomRead(message.room_id, key);
    }

    const settings = this.vaultData.settings;
    const content = buildMessageNotification({
      chatType: 'direct',
      chatKey: key,
      messageId: message.id,
      unlocked: this.phase === 'unlocked',
      muted: settings.muteMessages,
      chatVisibleFocused: visibleFocused,
      dedupe: this.notificationDeduper
    });
    if (!content.suppress && settings.notificationsEnabled) {
      this.host?.showMessageNotification(content, { peer: key });
    }
    this.host?.emitMain({ type: 'refresh', scope: 'chats' });
    this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
    void source;
  }

  private async buildMessageView(
    message: ServerMessage,
    key: string,
    own: boolean,
    contact: ContactRecord | undefined,
    parsed: ParsedPayload | null,
    plaintext: string | null,
    decryptError: boolean
  ): Promise<MessageView> {
    const timestamp = Date.parse(message.created_at || '') || Date.now();
    const expiresAt = message.expires_at ? Date.parse(message.expires_at) : null;
    const status: MessageView['status'] = own
      ? message.read_at
        ? 'read'
        : message.delivered_at
          ? 'delivered'
          : 'sent'
      : 'none';
    const base: MessageView = {
      id: message.id,
      roomId: message.room_id || '',
      peer: key,
      conversationKey: key,
      own,
      senderNumber: message.sender_number || '',
      recipientNumber: message.recipient_number || '',
      timestamp,
      kind: 'text',
      text: '',
      status,
      viewOnce: !!message.view_once,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null
    };
    if (decryptError || plaintext === null) {
      return { ...base, kind: 'error', text: 'Nachricht konnte nicht entschlüsselt werden', error: true };
    }
    if (parsed) {
      const p = parsed;
      if (p.type === 'call_event') {
        return { ...base, kind: 'call_event', text: '', payload: p };
      }
      if (p.type === 'file') {
        return { ...base, kind: 'file', text: typeof p.caption === 'string' ? p.caption : '', payload: p, viewOnce: base.viewOnce || p.view_once === true };
      }
      if (p.type === 'voice') {
        return { ...base, kind: 'voice', text: '', payload: p, viewOnce: base.viewOnce || p.view_once === true };
      }
      if (p.type === 'location') {
        return { ...base, kind: 'location', text: typeof p.label === 'string' ? p.label : 'Standort', payload: p };
      }
      if (p.type === 'event') {
        return { ...base, kind: 'event', text: typeof p.title === 'string' ? p.title : 'Event', payload: p };
      }
      return { ...base, kind: 'text', text: plaintext };
    }
    return { ...base, kind: 'text', text: plaintext };
  }

  private async buildLocalCallEventView(raw: StoredRawMessage, key: string, ownNumber: string): Promise<MessageView> {
    let payload: Record<string, unknown> = {};
    try {
      payload = raw.localText ? (JSON.parse(raw.localText) as Record<string, unknown>) : {};
    } catch {
      payload = {};
    }
    const own = raw.sender_number === ownNumber;
    return {
      id: raw.id,
      roomId: '',
      peer: key,
      conversationKey: key,
      own,
      senderNumber: raw.sender_number,
      recipientNumber: raw.recipient_number,
      timestamp: Date.parse(raw.created_at) || Date.now(),
      kind: 'call_event',
      text: '',
      payload,
      status: 'none',
      viewOnce: false
    };
  }

  private queueDelivered(messageId: string): void {
    this.pendingDelivered.push(messageId);
    if (this.pendingDelivered.length >= 100) {
      void this.flushDelivered();
      return;
    }
    if (this.deliveredTimer) return;
    this.deliveredTimer = setTimeout(() => {
      this.deliveredTimer = null;
      void this.flushDelivered();
    }, 300);
  }

  private async flushDelivered(): Promise<void> {
    if (this.deliveredTimer) {
      clearTimeout(this.deliveredTimer);
      this.deliveredTimer = null;
    }
    const ids = this.pendingDelivered.splice(0, 100);
    if (ids.length === 0) return;
    try {
      await this.api.request('/api/messages/delivered', { method: 'POST', body: { message_ids: ids } });
    } catch {
      // nach ca. 5 s erneut versuchen
      this.deliveredRetryIds.push(...ids);
      if (!this.deliveredRetryTimer) {
        this.deliveredRetryTimer = setTimeout(() => {
          this.deliveredRetryTimer = null;
          const retry = this.deliveredRetryIds.splice(0, 100);
          if (retry.length) this.pendingDelivered.unshift(...retry);
          void this.flushDelivered();
        }, 5000);
      }
    }
  }

  private async markRoomRead(roomId: string, key: string): Promise<void> {
    if (this.phase !== 'unlocked' || !this.vaultData) return;
    try {
      await this.api.request('/api/messages/read', { method: 'POST', body: { room_id: roomId } });
    } catch {
      // ignore
    }
    if (this.vaultData.unread[key]) {
      this.vaultData.unread[key] = 0;
      await this.saveVault();
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
    }
  }

  private async fetchPendingSignals(): Promise<void> {
    if (this.phase !== 'unlocked' || !this.vaultData) return;
    try {
      const since = new Date(Date.now() - 60000).toISOString();
      const list = await this.api.request<ServerMessage[]>(`/api/messages/pending?since=${encodeURIComponent(since)}`);
      if (!Array.isArray(list)) return;
      for (const message of list.slice(0, 50)) {
        if (!message || !message.id || !message.encrypted_payload) continue;
        const sender = String(message.sender_number || '');
        if (!sender || sender === this.vaultData.user.main_number) continue;
        const contact = await this.ensureContactForNumber(sender, true);
        if (!contact) continue;
        let plaintext: string;
        try {
          plaintext = await this.decryptFromContact(message.encrypted_payload, contact, false);
        } catch {
          continue;
        }
        const parsed = parsePayload(plaintext);
        if (!parsed || parsed.type !== 'call-signal') continue;
        const payload = parsed as unknown as CallSignalPayload;
        await this.callManager.handlePendingSignalMessage(message, payload, Date.now());
        await this.deleteServerMessage(message.id);
      }
    } catch {
      // pending optional
    }
  }

  async deleteServerMessage(messageId: string): Promise<void> {
    if (!messageId) return;
    try {
      await this.applyApiDeleteMessage(messageId);
    } catch {
      // ignore
    }
  }

  private async applyApiDeleteMessage(messageId: string): Promise<void> {
    try {
      await this.api.request(`/api/messages?id=${encodeURIComponent(messageId)}`, { method: 'DELETE' });
    } catch {
      // ignore
    }
  }

  async recordCallEvent(peer: string, isOwn: boolean, callType: 'audio' | 'video', event: 'ended' | 'missed', durationSec: number): Promise<void> {
    if (!this.vaultData) return;
    const own = this.vaultData.user.main_number;
    const raw: StoredRawMessage = {
      id: `call-${randomUUID()}`,
      room_id: '',
      sender_id: isOwn ? this.vaultData.user.id : '',
      recipient_id: '',
      sender_number: isOwn ? own : peer,
      recipient_number: isOwn ? peer : own,
      encrypted_payload: '',
      created_at: new Date().toISOString(),
      local: true,
      localText: JSON.stringify({ type: 'call_event', call_type: callType, event, duration: event === 'ended' ? durationSec : 0 })
    };
    this.cache.addLocalEvent(peer, raw);
    this.saveCacheSoon();
    this.host?.emitMain({ type: 'refresh', scope: 'history', peer });
    this.host?.emitMain({ type: 'refresh', scope: 'chats' });
  }

  // ---------------------------------------------------------------------------
  // Chats
  // ---------------------------------------------------------------------------

  async refreshChats(): Promise<ChatSummary[]> {
    if (this.phase !== 'unlocked' || !this.vaultData) return [];
    try {
      const res = await this.api.request<{ chats?: any[] }>('/api/chats');
      this.serverChats = Array.isArray(res?.chats) ? res.chats : [];
    } catch {
      // alte Liste behalten
    }
    return this.rebuildChatCache();
  }

  private async rebuildChatCache(): Promise<ChatSummary[]> {
    if (!this.vaultData) return [];
    const contacts = this.vaultData.contacts;
    const hidden = new Set(this.vaultData.hiddenContacts);
    const seenKeys = new Set<string>();
    const list: ChatSummary[] = [];

    for (const chat of this.serverChats) {
      const roomId = String(chat.room_id || '');
      const peer = chat.peer || {};
      const peerNumber = String(peer.main_number || '').trim();
      const key = peerNumber || String(peer.id || roomId);
      if (!key) continue;
      if (hidden.has(key) && !this.findContact(key)) continue;
      if (key === this.vaultData.user.main_number) continue;
      seenKeys.add(key);
      if (roomId) this.roomPeerMap.set(roomId, key);
      const meta = this.chatMeta.get(key) || { roomId };
      meta.roomId = roomId || meta.roomId;
      meta.retentionMode = String(chat.retention_mode || meta.retentionMode || 'forever');
      meta.retentionSeconds = chat.retention_seconds ?? meta.retentionSeconds;
      this.chatMeta.set(key, meta);
      const contact = this.findContact(key);
      const last = await this.lastPreviewForKey(key);
      list.push({
        key,
        type: 'direct',
        name: contact?.nickname || contact?.displayName || contact?.username || (typeof peer.display_name === 'string' && peer.display_name) || (typeof peer.username === 'string' && peer.username) || String(peer.main_number || key),
        number: key,
        userId: contact?.userId || (peer.id ? String(peer.id) : undefined),
        avatarUpdatedAt: contact?.avatarUpdatedAt || (typeof peer.avatar_updated_at === 'string' ? peer.avatar_updated_at : null),
        verified: this.verificationStatus(contact),
        lastMessage: last?.message,
        lastMessageAt: Math.max(last?.timestamp || 0, chat.last_message_at ? Date.parse(chat.last_message_at) : 0) || undefined,
        unread: this.vaultData.unread[key] || 0,
        roomId,
        retentionMode: meta.retentionMode as any,
        retentionSeconds: meta.retentionSeconds ?? undefined
      });
    }

    for (const contact of contacts) {
      if (seenKeys.has(contact.number) || hidden.has(contact.number)) continue;
      if (contact.isSupport || isSupportNumber(contact.number)) continue;
      seenKeys.add(contact.number);
      const last = await this.lastPreviewForKey(contact.number);
      list.push({
        key: contact.number,
        type: 'direct',
        name: displayNameForContact(contact, contact.number),
        number: contact.number,
        userId: contact.userId,
        avatarUpdatedAt: contact.avatarUpdatedAt || null,
        verified: this.verificationStatus(contact),
        lastMessage: last?.message,
        lastMessageAt: last?.timestamp,
        unread: this.vaultData.unread[contact.number] || 0
      });
    }

    for (const group of this.vaultData.groups) {
      const key = `grp:${group.id}`;
      const last = await this.lastPreviewForKey(key);
      list.push({
        key,
        type: 'group',
        name: group.name,
        verified: undefined,
        lastMessage: last?.message,
        lastMessageAt: last?.timestamp,
        unread: this.vaultData.unread[key] || 0,
        memberCount: group.members.length
      });
    }

    list.push({
      key: 'support',
      type: 'support',
      name: 'Offizieller Support',
      number: '11111111',
      verified: undefined,
      unread: 0
    });

    list.sort((a, b) => {
      const aHas = !!a.lastMessageAt && a.lastMessageAt > 0;
      const bHas = !!b.lastMessageAt && b.lastMessageAt > 0;
      if (aHas && bHas) return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (a.type === 'support' && b.type !== 'support') return 1;
      if (b.type === 'support' && a.type !== 'support') return -1;
      return a.name.localeCompare(b.name, 'de');
    });

    this.currentChatsCache = list;
    const totalUnread = list.reduce((sum, c) => sum + (c.unread || 0), 0);
    try {
      app.setBadgeCount(totalUnread);
    } catch {
      // Badge nicht überall verfügbar
    }
    this.host?.updateTray();
    return list;
  }

  private async lastPreviewForKey(key: string): Promise<{ timestamp: number; message: { text: string; timestamp: number; kind: MessageKind } } | null> {
    const msgs = this.cache.getMessages(key);
    const events = this.cache.getLocalEvents(key);
    const candidates: Array<StoredRawMessage> = [...msgs.slice(-1), ...events.slice(-1)];
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const last = candidates[candidates.length - 1]!;
    const timestamp = Date.parse(last.created_at) || Date.now();
    if (key.startsWith('grp:')) {
      const text = this.extractGroupText(last.localText || '');
      return { timestamp, message: { text: text || 'Neue Nachricht', timestamp, kind: 'text' } };
    }
    if (last.local) {
      return { timestamp, message: { text: 'Anruf', timestamp, kind: 'call_event' } };
    }
    const contact = this.findContact(key);
    if (!contact) return { timestamp, message: { text: 'Neue Nachricht', timestamp, kind: 'text' } };
    try {
      const own = last.sender_id === this.vaultData?.user.id;
      const localText = own && typeof last.localText === 'string' ? last.localText : undefined;
      const plaintext = await this.decryptFromContact(last.encrypted_payload, contact, own, localText);
      const parsed = parsePayload(plaintext);
      const view = await this.buildMessageView(last, key, own, contact, parsed, plaintext, false);
      return { timestamp, message: { text: this.previewForView(view), timestamp, kind: view.kind } };
    } catch {
      return { timestamp, message: { text: 'Neue Nachricht', timestamp, kind: 'text' } };
    }
  }

  private extractGroupText(localText: string): string {
    if (localText.startsWith('{')) {
      try {
        const obj = JSON.parse(localText) as { type?: string; text?: string };
        if (obj && obj.type === 'group_chat' && typeof obj.text === 'string') return obj.text;
      } catch {
        // plain
      }
    }
    return localText;
  }

  async getChats(): Promise<ChatSummary[]> {
    return this.refreshChats();
  }

  async setActiveChat(key: string | null): Promise<{ ok: boolean }> {
    this.activeConversationKey = key;
    if (key && this.phase === 'unlocked' && this.vaultData) {
      const meta = this.chatMeta.get(key);
      if (meta?.roomId && (this.vaultData.unread[key] || 0) > 0) {
        void this.markRoomRead(meta.roomId, key);
      }
    }
    return { ok: true };
  }

  async getHistory(peer: string, before?: string): Promise<HistoryResult> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { messages: [], hasMore: false };
    if (peer.startsWith('grp:')) return this.getGroupHistory(peer.slice(4));
    if (peer === 'support' || isSupportNumber(peer)) return { messages: [], hasMore: false };
    this.activeConversationKey = peer;
    let contact = this.findContact(peer);
    if (!contact) contact = await this.ensureContactForNumber(peer, true) || undefined;
    let res: any;
    try {
      const qs = `limit=30${before ? `&before=${encodeURIComponent(before)}` : ''}`;
      res = await this.api.request(`/api/conversations/${encodeURIComponent(peer)}/messages?${qs}`);
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : 'Verlauf konnte nicht geladen werden.');
    }
    const roomId = String(res?.room_id || '');
    if (roomId) {
      this.roomPeerMap.set(roomId, peer);
      const meta = this.chatMeta.get(peer) || { roomId };
      meta.roomId = roomId;
      if (res.retention_mode) meta.retentionMode = res.retention_mode;
      if (res.retention_seconds !== undefined) meta.retentionSeconds = res.retention_seconds;
      this.chatMeta.set(peer, meta);
    }
    const rawMessages: ServerMessage[] = Array.isArray(res?.messages) ? res.messages : [];
    rawMessages.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    for (const msg of rawMessages) this.cache.upsertMessage(peer, msg);
    this.saveCacheSoon();

    const views: MessageView[] = [];
    let hasIncoming = false;
    for (const msg of rawMessages) {
      const own = msg.sender_id === this.vaultData.user.id;
      let plaintext: string | null = null;
      let parsed: ParsedPayload | null = null;
      let error = false;
      if (contact) {
        try {
          const localText = own ? this.cachedLocalText(peer, msg.id) : undefined;
          plaintext = await this.decryptFromContact(msg.encrypted_payload, contact, own, localText);
          parsed = parsePayload(plaintext);
        } catch {
          error = true;
        }
      } else error = true;
      if (parsed?.type === 'call-signal' || parsed?.type === 'group_chat' || parsed?.type === 'dummy_traffic') continue;
      if (!own) hasIncoming = true;
      views.push(await this.buildMessageView(msg, peer, own, contact, parsed, plaintext, error));
    }

    const ownNumber = this.vaultData.user.main_number;
    for (const raw of this.cache.getLocalEvents(peer)) {
      views.push(await this.buildLocalCallEventView(raw, peer, ownNumber));
    }
    // Deduplizieren über Message-ID (bei erneutem Laden)
    const seenIds = new Set<string>();
    const deduped = views.filter((v) => {
      if (seenIds.has(v.id)) return false;
      seenIds.add(v.id);
      return true;
    });
    deduped.sort((a, b) => a.timestamp - b.timestamp);
    const now = Date.now();
    const active = deduped.filter((v) => !v.expiresAt || v.expiresAt > now);

    if (!before && roomId && hasIncoming) {
      void this.markRoomRead(roomId, peer);
    }
    if (!before) this.host?.emitMain({ type: 'refresh', scope: 'chats' });

    return {
      messages: active,
      hasMore: !!res?.has_more,
      nextBefore: res?.next_before || null,
      roomId,
      retentionMode: res?.retention_mode,
      retentionSeconds: res?.retention_seconds,
      readReceiptsEnabled: res?.read_receipts_enabled !== false,
      peerProfile: res?.peer || null
    };
  }

  async getGroupHistory(groupId: string): Promise<HistoryResult> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { messages: [], hasMore: false };
    const key = `grp:${groupId}`;
    this.activeConversationKey = key;
    const group = this.vaultData.groups.find((g) => g.id === groupId);
    const raw = [...this.cache.getMessages(key)];
    const views: MessageView[] = [];
    const ownId = this.vaultData.user.id;
    const now = Date.now();
    for (const msg of raw) {
      if (msg.expires_at && Date.parse(msg.expires_at) <= now) continue;
      const text = this.extractGroupText(msg.localText || '');
      const own = msg.sender_id === ownId;
      views.push({
        id: msg.id,
        roomId: '',
        peer: key,
        conversationKey: key,
        own,
        senderNumber: msg.sender_number || '',
        recipientNumber: '',
        timestamp: Date.parse(msg.created_at) || Date.now(),
        kind: 'text',
        text,
        status: 'none',
        viewOnce: false
      });
    }
    views.sort((a, b) => a.timestamp - b.timestamp);
    const unread = this.vaultData.unread[key] || 0;
    if (unread > 0) {
      this.vaultData.unread[key] = 0;
      await this.saveVault();
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
    }
    void group;
    return { messages: views, hasMore: false, nextBefore: null };
  }

  private ownNumbers(): string[] {
    if (!this.vaultData) return [];
    const now = Date.now();
    const list = [this.vaultData.user.main_number];
    for (const b of this.burners) {
      if (!b.active) continue;
      if (b.expires_at && Date.parse(b.expires_at) <= now) continue;
      list.push(b.burner_number);
    }
    return list;
  }

  private resolveSenderNumber(senderNumber?: string): string {
    const own = this.ownNumbers();
    if (senderNumber && own.includes(senderNumber)) return senderNumber;
    return this.vaultData?.user.main_number || own[0] || '';
  }

  async sendText(peer: string, text: string, senderNumber?: string, viewOnce?: boolean): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    if (!text || !text.trim()) return { ok: false, error: 'Nachricht ist leer.' };
    if (peer.startsWith('grp:')) return this.sendGroupText(peer.slice(4), text, senderNumber);
    if (peer === 'support' || isSupportNumber(peer)) return { ok: false, error: 'Der Support ist kein Chatpartner. Bitte erstelle ein Support-Ticket.' };
    const contact = this.findContact(peer) || (await this.ensureContactForNumber(peer, true));
    if (!contact) return { ok: false, error: 'Kontakt nicht gefunden. Bitte zuerst hinzufügen.' };
    if (contact.isSupport) return { ok: false, error: 'Der Support ist kein Chatpartner.' };
    const sender = this.resolveSenderNumber(senderNumber);
    try {
      const encrypted = await this.encryptForContact(text, contact);
      const stored = await this.api.request<ServerMessage>('/api/messages', {
        method: 'POST',
        body: { sender_number: sender, recipient_number: contact.number, encrypted_payload: encrypted }
      });
      if (stored?.id) {
        this.cache.upsertMessage(contact.number, { ...stored, localText: text });
        this.saveCacheSoon();
        const view = await this.buildMessageView(stored, contact.number, true, contact, null, text, false);
        if (viewOnce) view.viewOnce = true;
        this.host?.emitMain({ type: 'refresh', scope: 'chats' });
        this.host?.emitMain({ type: 'refresh', scope: 'history', peer: contact.number });
        return { ok: true, message: view, conversationKey: contact.number };
      }
      return { ok: false, error: 'Ungültige Serverantwort.' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Nachricht konnte nicht gesendet werden.' };
    }
  }

  private async sendGroupText(groupId: string, text: string, senderNumber?: string): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }> {
    if (!this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const group = this.vaultData.groups.find((g) => g.id === groupId);
    if (!group) return { ok: false, error: 'Gruppe nicht gefunden.' };
    const sender = this.resolveSenderNumber(senderNumber);
    const payload = JSON.stringify({
      type: 'group_chat',
      groupId: group.id,
      groupName: group.name,
      text,
      sender,
      members: [...group.members]
    });
    let sent = 0;
    for (const memberNumber of group.members) {
      const contact = this.findContact(memberNumber) || (await this.ensureContactForNumber(memberNumber, true));
      if (!contact || contact.isSupport) continue;
      try {
        const encrypted = await this.encryptForContact(payload, contact);
        await this.api.request('/api/messages', {
          method: 'POST',
          body: { sender_number: sender, recipient_number: memberNumber, encrypted_payload: encrypted }
        });
        sent++;
      } catch {
        // weiter an übrige Mitglieder
      }
    }
    if (sent === 0) return { ok: false, error: 'Nachricht konnte an kein Gruppenmitglied gesendet werden.' };
    const key = `grp:${group.id}`;
    const nowIso = new Date().toISOString();
    const localRaw: StoredRawMessage = {
      id: `local-${randomUUID()}`,
      room_id: '',
      sender_id: this.vaultData.user.id,
      recipient_id: '',
      sender_number: sender,
      recipient_number: '',
      encrypted_payload: '',
      created_at: nowIso,
      local: true,
      localText: text
    };
    this.cache.upsertMessage(key, localRaw);
    this.saveCacheSoon();
    const view: MessageView = {
      id: localRaw.id,
      roomId: '',
      peer: key,
      conversationKey: key,
      own: true,
      senderNumber: sender,
      recipientNumber: '',
      timestamp: Date.parse(nowIso),
      kind: 'text',
      text,
      status: 'none',
      viewOnce: false
    };
    this.host?.emitMain({ type: 'refresh', scope: 'chats' });
    this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
    return { ok: true, message: view, conversationKey: key };
  }

  private async uploadAndSendPayload(
    peer: string,
    type: 'file' | 'voice',
    bytes: Uint8Array,
    buildPayload: (upload: { file_url: string; file_id: string }) => Record<string, unknown>,
    fileName: string,
    senderNumber?: string
  ): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    if (isSupportNumber(peer) || peer === 'support') return { ok: false, error: 'Der Support ist kein Chatpartner.' };
    if (peer.startsWith('grp:')) return { ok: false, error: 'Dateien und Sprachnachrichten werden in Gruppen nicht unterstützt.' };
    if (bytes.length === 0) return { ok: false, error: 'Datei ist leer.' };
    if (sqf1PaddedLength(bytes.length) + 28 > MAX_UPLOAD_BYTES) return { ok: false, error: 'Datei ist zu groß (max. 25 MB).' };
    const contact = this.findContact(peer) || (await this.ensureContactForNumber(peer, true));
    if (!contact) return { ok: false, error: 'Kontakt nicht gefunden.' };
    const sender = this.resolveSenderNumber(senderNumber);
    try {
      const shared = await this.sharedKeyForContact(contact);
      const encryptedBytes = await encryptMediaBytes(bytes, shared);
      const folder = type === 'voice' ? 'audios' : 'files';
      const upload = await this.api.uploadBytes(`/api/upload?folder=${folder}`, encryptedBytes, (percent) => {
        this.host?.emitMain({ type: 'transfer', direction: 'upload', percent, name: fileName });
      });
      const payload = buildPayload(upload);
      const payloadText = JSON.stringify(payload);
      const encryptedPayload = await this.encryptForContact(payloadText, contact);
      const stored = await this.api.request<ServerMessage>('/api/messages', {
        method: 'POST',
        body: { sender_number: sender, recipient_number: contact.number, encrypted_payload: encryptedPayload }
      });
      this.cache.upsertMessage(contact.number, { ...stored, localText: payloadText });
      this.saveCacheSoon();
      const view = await this.buildMessageView(stored, contact.number, true, contact, payload as ParsedPayload, payloadText, false);
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
      this.host?.emitMain({ type: 'refresh', scope: 'history', peer: contact.number });
      return { ok: true, message: view, conversationKey: contact.number };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Senden fehlgeschlagen.' };
    }
  }

  async sendFile(input: {
    peer: string;
    path?: string;
    bytes?: Uint8Array;
    fileName: string;
    mime?: string;
    caption?: string;
    viewOnce?: boolean;
    senderNumber?: string;
  }): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }> {
    if (this.phase !== 'unlocked') return { ok: false, error: 'Vault ist gesperrt.' };
    let bytes: Uint8Array;
    let mime = input.mime || mimeFromName(input.fileName);
    if (input.bytes) {
      bytes = input.bytes;
    } else if (input.path) {
      try {
        const info = this.inspectFile(input.path);
        bytes = info.bytes;
        mime = input.mime || info.mime;
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : 'Datei konnte nicht gelesen werden.' };
      }
    } else {
      return { ok: false, error: 'Keine Datei ausgewählt.' };
    }
    return this.uploadAndSendPayload(
      input.peer,
      'file',
      bytes,
      (upload) => {
        const payload: FilePayload = {
          type: 'file',
          file_url: upload.file_url,
          file_id: upload.file_id,
          file_name: input.fileName,
          file_size: bytes.length,
          mime_type: mime,
          caption: input.caption || '',
          view_once: !!input.viewOnce
        };
        return payload as unknown as Record<string, unknown>;
      },
      input.fileName,
      input.senderNumber
    );
  }

  async sendVoice(input: { peer: string; bytes: Uint8Array; duration: number; mime: string; viewOnce?: boolean; senderNumber?: string }): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }> {
    const mime = input.mime || 'audio/webm';
    return this.uploadAndSendPayload(
      input.peer,
      'voice',
      input.bytes,
      (upload) => ({
        type: 'voice',
        file_url: upload.file_url,
        file_id: upload.file_id,
        duration: Math.max(0, Math.round(input.duration)),
        mime_type: mime,
        view_once: !!input.viewOnce
      }),
      'voice.webm',
      input.senderNumber
    );
  }

  async sendPayload(peer: string, payload: Record<string, unknown>, senderNumber?: string): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    if (peer.startsWith('grp:')) return this.sendGroupText(peer.slice(4), JSON.stringify(payload), senderNumber);
    if (peer === 'support' || isSupportNumber(peer)) return { ok: false, error: 'Der Support ist kein Chatpartner.' };
    const type = String(payload?.type || '');
    if (type !== 'location' && type !== 'event') return { ok: false, error: 'Nicht unterstützter Nachrichtentyp.' };
    const contact = this.findContact(peer) || (await this.ensureContactForNumber(peer, true));
    if (!contact) return { ok: false, error: 'Kontakt nicht gefunden.' };
    const sender = this.resolveSenderNumber(senderNumber);
    try {
      const payloadText = JSON.stringify(payload);
      const encrypted = await this.encryptForContact(payloadText, contact);
      const stored = await this.api.request<ServerMessage>('/api/messages', {
        method: 'POST',
        body: { sender_number: sender, recipient_number: contact.number, encrypted_payload: encrypted }
      });
      this.cache.upsertMessage(contact.number, { ...stored, localText: payloadText });
      this.saveCacheSoon();
      const view = await this.buildMessageView(stored, contact.number, true, contact, payload as ParsedPayload, payloadText, false);
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
      this.host?.emitMain({ type: 'refresh', scope: 'history', peer: contact.number });
      return { ok: true, message: view, conversationKey: contact.number };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Nachricht konnte nicht gesendet werden.' };
    }
  }

  async deleteMessage(peer: string, messageId: string): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      if (!messageId.startsWith('local-') && !messageId.startsWith('call-')) {
        await this.api.request(`/api/messages?id=${encodeURIComponent(messageId)}`, { method: 'DELETE' });
      }
      this.cache.removeMessage(peer, messageId);
      this.saveCacheSoon();
      this.host?.emitMain({ type: 'refresh', scope: 'history', peer });
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Nachricht konnte nicht gelöscht werden.' };
    }
  }

  async viewMessage(messageId: string, peer: string): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      await this.api.request(`/api/messages/${encodeURIComponent(messageId)}/viewed`, { method: 'POST' });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Nachricht konnte nicht als angesehen markiert werden.' };
    }
    this.cache.removeMessage(peer, messageId);
    this.saveCacheSoon();
    this.host?.emitMain({ type: 'refresh', scope: 'history', peer });
    this.host?.emitMain({ type: 'refresh', scope: 'chats' });
    return { ok: true };
  }

  async consumeViewOnce(peer: string, messageId: string, fileId?: string): Promise<{ ok: boolean }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false };
    if (fileId) {
      try {
        await this.api.request('/api/files/burn', { method: 'POST', body: { file_id: fileId } });
      } catch {
        // ignore
      }
    }
    if (messageId) {
      try {
        if (!messageId.startsWith('local-')) await this.api.request(`/api/messages?id=${encodeURIComponent(messageId)}`, { method: 'DELETE' });
      } catch {
        // ignore
      }
      this.cache.removeMessage(peer, messageId);
      this.saveCacheSoon();
    }
    this.host?.emitMain({ type: 'refresh', scope: 'history', peer });
    this.host?.emitMain({ type: 'refresh', scope: 'chats' });
    return { ok: true };
  }

  async setRetention(roomId: string, mode: 'forever' | 'view_once' | 'duration', seconds?: 3600 | 86400 | 604800 | 2592000, peer?: string): Promise<{ ok: boolean; error?: string; roomId?: string; retentionMode?: string; retentionSeconds?: number }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      const body: Record<string, unknown> = { retention_mode: mode };
      if (mode === 'duration') {
        if (!seconds || ![3600, 86400, 604800, 2592000].includes(seconds)) return { ok: false, error: 'Ungültige Aufbewahrungsdauer.' };
        body.retention_seconds = seconds;
      } else {
        body.retention_seconds = null;
      }
      const res = await this.api.request<any>(`/api/chats/${encodeURIComponent(roomId)}/retention`, { method: 'PUT', body });
      const key = peer || this.roomPeerMap.get(roomId);
      if (key) {
        const meta = this.chatMeta.get(key) || { roomId };
        meta.roomId = roomId;
        meta.retentionMode = res?.retention_mode || mode;
        meta.retentionSeconds = res?.retention_seconds ?? res?.retention_seconds === 0 ? 0 : (mode === 'duration' ? seconds : undefined);
        this.chatMeta.set(key, meta);
            if (Array.isArray(res?.purged_ids) && res.purged_ids.length) {
          this.cache.removeMessages(key, res.purged_ids.map((x: unknown) => String(x)));
          this.saveCacheSoon();
        }
        this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
      }
      this.host?.emitMain({ type: 'refresh', scope: 'chats' });
      return { ok: true, roomId: res?.room_id || roomId, retentionMode: res?.retention_mode || mode, retentionSeconds: res?.retention_seconds ?? seconds };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Aufbewahrung konnte nicht geändert werden.' };
    }
  }

  async deleteChat(roomId: string, peer?: string): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      await this.api.request(`/api/chats/${encodeURIComponent(roomId)}`, { method: 'DELETE' });
      const key = peer || this.roomPeerMap.get(roomId);
      if (key) {
        this.cache.clearMessages(key);
        delete this.vaultData.unread[key];
        await this.saveVault();
        this.saveCacheSoon();
      }
      await this.refreshChats();
      if (key) this.host?.emitMain({ type: 'refresh', scope: 'history', peer: key });
      this.host?.emitMain({ type: 'refresh', scope: 'all' });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Chat konnte nicht gelöscht werden.' };
    }
  }

  async deleteAllChats(): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      await this.api.request('/api/chats', { method: 'DELETE' });
      for (const key of Object.keys((this.cache as any).data?.messages || {})) {
        if (!key.startsWith('grp:')) this.cache.clearMessages(key);
      }
      for (const key of Object.keys(this.vaultData.unread)) {
        if (!key.startsWith('grp:')) delete this.vaultData.unread[key];
      }
      await this.saveVault();
      await this.saveCacheNow();
      await this.refreshChats();
      this.host?.emitMain({ type: 'refresh', scope: 'all' });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Chats konnten nicht gelöscht werden.' };
    }
  }

  async sendTyping(peer: string): Promise<{ ok: boolean }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false };
    if (peer.startsWith('grp:') || isSupportNumber(peer)) return { ok: false };
    this.ws.sendJson({ type: 'typing', recipient_number: peer });
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Media
  // ---------------------------------------------------------------------------

  async downloadMedia(peer: string, fileId: string, fileUrl: string, mime?: string): Promise<{ ok: boolean; bytes?: Uint8Array; mime?: string; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const contact = this.findContact(peer);
    if (!contact) return { ok: false, error: 'Kontakt nicht gefunden.' };
    try {
      let path = fileUrl;
      if (!/^https?:\/\//i.test(path)) {
        if (path.startsWith('/api/files/')) path = path;
        else path = `/api/files/${fileId}`;
      }
      const bytes = await this.api.downloadFileBytes(path, 30 * 1024 * 1024, (percent) => {
        this.host?.emitMain({ type: 'transfer', direction: 'download', percent });
      });
      const shared = await this.sharedKeyForContact(contact);
      const plain = await decryptMediaBytes(bytes, shared);
      return { ok: true, bytes: plain, mime: mime || 'application/octet-stream' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Datei konnte nicht geladen werden.' };
    }
  }

  async saveMedia(bytes: Uint8Array, defaultName: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    const win = this.host?.getMainWindow() ?? undefined;
    const result = await dialog.showSaveDialog(win as any, {
      title: 'Datei speichern',
      defaultPath: defaultName.replace(/[\\/:*?"<>|]/g, '_')
    });
    if (result.canceled || !result.filePath) return { ok: false, error: 'Abgebrochen.' };
    try {
      writeFileSync(result.filePath, bytes);
      return { ok: true, path: result.filePath };
    } catch {
      return { ok: false, error: 'Datei konnte nicht gespeichert werden.' };
    }
  }

  async pickFile(imagesOnly?: boolean): Promise<AttachmentInfo | null> {
    const win = this.host?.getMainWindow();
    const result = await dialog.showOpenDialog(win as any, {
      title: 'Datei auswählen',
      properties: ['openFile'],
      filters: imagesOnly ? [{ name: 'Bilder', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }] : undefined
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return this.inspectFile(result.filePaths[0]);
  }

  inspectFile(filePath: string): AttachmentInfo {
    const resolved = resolvePath(filePath);
    let st;
    try {
      st = statSync(resolved);
    } catch {
      throw new Error('Datei konnte nicht gelesen werden.');
    }
    if (!st.isFile()) throw new Error('Nur reguläre Dateien werden unterstützt.');
    if (st.size <= 0) throw new Error('Die Datei ist leer.');
    if (sqf1PaddedLength(st.size) + 28 > MAX_UPLOAD_BYTES) throw new Error('Datei ist zu groß (max. 25 MB).');
    const bytes = new Uint8Array(readFileSync(resolved));
    return {
      path: resolved,
      name: basename(resolved),
      size: bytes.length,
      mime: mimeFromName(resolved),
      bytes
    };
  }

  async inspectPath(filePath: string): Promise<{ ok: boolean; info?: AttachmentInfo; error?: string }> {
    try {
      return { ok: true, info: this.inspectFile(filePath) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Datei konnte nicht gelesen werden.' };
    }
  }

  async stegoEmbedPixels(peer: string, rgba: Uint8Array, text: string): Promise<{ ok: boolean; rgba?: Uint8Array; error?: string }> {
    if (!this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    const contact = this.findContact(peer);
    if (!contact) return { ok: false, error: 'Kontakt nicht gefunden.' };
    try {
      const envelope = await this.encryptForContact(text, contact);
      const out = stegoEncodePixels(rgba, envelope);
      return { ok: true, rgba: out };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Geheimbotschaft konnte nicht eingebettet werden.' };
    }
  }

  async stegoDecodePixels(peer: string, rgba: Uint8Array): Promise<{ ok: boolean; text?: string | null }> {
    if (!this.vaultData) return { ok: false };
    const contact = this.findContact(peer);
    if (!contact) return { ok: true, text: null };
    try {
      const envelope = stegoDecodePixels(rgba);
      if (!envelope) return { ok: true, text: null };
      const text = await this.decryptFromContact(envelope, contact, false);
      return { ok: true, text };
    } catch {
      return { ok: true, text: null };
    }
  }

  async getLinkPreview(rawUrl: string): Promise<LinkPreviewResult | null> {
    if (this.phase !== 'unlocked') return null;
    const url = validateHttp(rawUrl);
    if (!url) return null;
    const cacheKey = url.toString();
    const cached = this.linkPreviewCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.data;
    try {
      const data = await this.api.request<any>(`/api/link-preview?url=${encodeURIComponent(cacheKey)}`);
      if (!data || typeof data !== 'object') return null;
      const result: LinkPreviewResult = {
        url: String(data.url || cacheKey),
        final_url: data.final_url ? String(data.final_url) : undefined,
        site_name: data.site_name ? String(data.site_name) : undefined,
        title: data.title ? String(data.title) : undefined,
        description: data.description ? String(data.description) : undefined,
        image: null,
        favicon: null,
        type: data.type ? String(data.type) : undefined,
        // Keine externen Bildabrufe: Vorschaubilder werden nicht clientseitig geladen.
        imageBytes: null
      };
      if (this.linkPreviewCache.size > 60) {
        const oldest = this.linkPreviewCache.keys().next().value;
        if (oldest) this.linkPreviewCache.delete(oldest);
      }
      this.linkPreviewCache.set(cacheKey, { at: Date.now(), data: result });
      return result;
    } catch {
      this.linkPreviewCache.set(cacheKey, { at: Date.now(), data: null });
      return null;
    }
  }

  async copyText(text: string): Promise<{ ok: boolean }> {
    try {
      await clipboard.writeText(String(text || ''));
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  async readClipboardImage(): Promise<AttachmentInfo | null> {
    try {
      const items = await clipboard.read();
      for (const item of items || []) {
        for (const type of item.types || []) {
          if (!/^image\//i.test(type)) continue;
          const blob = await item.getType(type);
          if (!(blob instanceof Blob)) continue;
          if (blob.size === 0 || blob.size > 25 * 1024 * 1024) continue;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const ext = type.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
          return { name: `zwischenablage.${ext}`, size: bytes.length, mime: type, bytes };
        }
      }
    } catch {
      // Zwischenablage nicht verfügbar
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Burners / QR / geo
  // ---------------------------------------------------------------------------

  async refreshBurners(): Promise<BurnerRecord[]> {
    if (this.phase !== 'unlocked' || !this.vaultData) return [];
    try {
      const rows = await this.api.request<any[]>('/api/burners');
      const now = Date.now();
      this.burners = (Array.isArray(rows) ? rows : []).map((row) => ({
        id: String(row.id || ''),
        burner_number: String(row.burner_number || ''),
        active: !!row.active && (!row.expires_at || Date.parse(row.expires_at) > now),
        expires_at: row.expires_at || null,
        created_at: row.created_at
      })).filter((b) => b.id && b.burner_number);
    } catch {
      // keep old
    }
    this.host?.updateTray();
    return this.burners;
  }

  async listBurners(): Promise<{ ok: boolean; burners?: BurnerRecord[]; error?: string }> {
    await this.refreshBurners();
    return { ok: true, burners: this.burners };
  }

  async createBurner(ttl: 'none' | '1h' | '24h' | '7d'): Promise<{ ok: boolean; burner?: BurnerRecord; burners?: BurnerRecord[]; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    if (this.burners.filter((b) => b.active).length >= 10) return { ok: false, error: 'Maximal 10 aktive Burner-IDs.' };
    const expiresAt = ttl === 'none' ? null : new Date(Date.now() + (ttl === '1h' ? 3600000 : ttl === '24h' ? 86400000 : 7 * 86400000)).toISOString();
    const own = new Set(this.ownNumbers());
    let lastError = 'Burner-ID konnte nicht erstellt werden.';
    for (let attempt = 0; attempt < 10; attempt++) {
      let candidate = generate8DigitNumber();
      while (own.has(candidate) || isSupportNumber(candidate)) candidate = generate8DigitNumber();
      try {
        const row = await this.api.request<any[]>('/api/burners', {
          method: 'POST',
          body: { burner_number: candidate, active: true, expires_at: expiresAt }
        });
        const created = Array.isArray(row) ? row[0] : null;
        await this.refreshBurners();
        const burner: BurnerRecord | undefined = created
          ? { id: String(created.id), burner_number: String(created.burner_number || candidate), active: true, expires_at: created.expires_at ?? expiresAt, created_at: created.created_at }
          : this.burners.find((b) => b.burner_number === candidate);
        return { ok: true, burner, burners: this.burners };
      } catch (e) {
        lastError = e instanceof Error ? e.message : lastError;
        if ((e as ApiError)?.status === 409) continue;
        return { ok: false, error: lastError };
      }
    }
    return { ok: false, error: lastError };
  }

  async disableBurner(id: string): Promise<{ ok: boolean; burners?: BurnerRecord[]; error?: string }> {
    if (this.phase !== 'unlocked') return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      await this.api.request(`/api/burners?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      await this.refreshBurners();
      return { ok: true, burners: this.burners };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Burner-ID konnte nicht deaktiviert werden.' };
    }
  }

  async generateQr(text: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
    try {
      const dataUrl = await QRCode.toDataURL(text, { errorCorrectionLevel: 'L', width: 220, margin: 1 });
      return { ok: true, dataUrl };
    } catch {
      return { ok: false, error: 'QR-Code konnte nicht erzeugt werden.' };
    }
  }

  startQrSession(): { ok: boolean } {
    this.qrScanActive = true;
    if (this.qrScanTimer) clearTimeout(this.qrScanTimer);
    this.qrScanTimer = setTimeout(() => {
      this.qrScanActive = false;
      this.qrScanTimer = null;
    }, 60000);
    return { ok: true };
  }

  stopQrSession(): { ok: boolean } {
    this.qrScanActive = false;
    if (this.qrScanTimer) {
      clearTimeout(this.qrScanTimer);
      this.qrScanTimer = null;
    }
    return { ok: true };
  }

  isQrScanActive(): boolean {
    return this.qrScanActive;
  }

  startVoiceSession(): { ok: boolean } {
    this.voiceSessionActive = true;
    return { ok: true };
  }

  stopVoiceSession(): { ok: boolean } {
    this.voiceSessionActive = false;
    return { ok: true };
  }

  isVoiceSessionActive(): boolean {
    return this.voiceSessionActive;
  }

  isCallWindowActive(): boolean {
    return !!this.callManager?.hasActiveCall();
  }

  async geoSearch(q: string): Promise<{ ok: boolean; results?: GeoResult[]; error?: string }> {
    if (this.phase !== 'unlocked') return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      const res = await this.api.request<{ results?: GeoResult[] }>(`/api/geo/search?q=${encodeURIComponent(q)}`);
      return { ok: true, results: Array.isArray(res?.results) ? res.results : [] };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Adresssuche fehlgeschlagen.' };
    }
  }

  async geoReverse(lat: number, lon: number): Promise<{ ok: boolean; result?: GeoResult; error?: string }> {
    if (this.phase !== 'unlocked') return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      const res = await this.api.request<GeoResult>(`/api/geo/reverse?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`);
      return { ok: true, result: res };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Standortsuche fehlgeschlagen.' };
    }
  }

  // ---------------------------------------------------------------------------
  // Support / Admin
  // ---------------------------------------------------------------------------

  private async resolveSupportPublicKey(): Promise<{ status: 'ok'; publicKey: string } | { status: 'missing' } | { status: 'error' }> {
    try {
      const profile = await this.api.request<Record<string, unknown>>(`/api/profiles/resolve?number=${SUPPORT_NUMBER}`);
      const publicKey = typeof profile?.public_key === 'string' ? profile.public_key : '';
      if (!publicKey || publicKey.length < 10) return { status: 'missing' };
      return { status: 'ok', publicKey };
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 400)) return { status: 'missing' };
      return { status: 'error' };
    }
  }

  async createSupportTicket(input: { subject: string; category: string; message: string }): Promise<{ ok: boolean; ticket?: SupportTicket; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData || !this.privateKey) return { ok: false, error: 'Vault ist gesperrt.' };
    if (!input.subject.trim() || !input.message.trim()) return { ok: false, error: 'Betreff und Nachricht sind erforderlich.' };
    if (input.subject.length > 120) return { ok: false, error: 'Betreff darf maximal 120 Zeichen lang sein.' };
    if (input.message.length > 5000) return { ok: false, error: 'Die Nachricht darf maximal 5000 Zeichen lang sein.' };
    if (input.category.length > 40) return { ok: false, error: 'Ungültige Kategorie.' };
    const subject = input.subject.trim();
    const message = input.message.trim();
    const category = input.category || 'Allgemein';
    try {
      let body: Record<string, unknown>;
      let encryptedPayload: string | null = null;
      const support = await this.resolveSupportPublicKey();
      if (support.status === 'error') {
        return { ok: false, error: 'Support-Schlüssel konnte nicht geladen werden. Bitte erneut versuchen.' };
      }
      if (support.status === 'ok') {
        // Ticket-Inhalt Ende-zu-Ende an den Support-Public-Key (Profil 11111111) verschlüsseln.
        const payload = JSON.stringify({
          type: 'support_ticket',
          subject,
          category,
          message,
          created_at: new Date().toISOString()
        });
        const senderKeyId = await computeSenderKeyId(this.vaultData.publicKeyB64);
        encryptedPayload = await encryptPayloadV2(payload, {
          senderPrivateKey: this.privateKey,
          recipientPublicKeyB64: support.publicKey,
          senderKeyId,
          epoch: this.currentKeyEpoch()
        });
        body = { category, encrypted_payload: encryptedPayload };
      } else {
        // Nur wenn kein Support-Public-Key existiert, greift der Server-Fallback auf Klartext-Tickets.
        body = { subject, category, message };
      }
      const res = await this.api.request<{ success?: boolean; ticket?: SupportTicket }>('/api/support/tickets', {
        method: 'POST',
        body
      });
      const ticket = res?.ticket ? { ...res.ticket } : undefined;
      if (ticket && encryptedPayload) {
        ticket.encrypted = true;
        ticket.encrypted_payload = encryptedPayload;
      }
      const key = ticket ? String(ticket.id || ticket.ticket_ref || '') : '';
      if (key && encryptedPayload) {
        this.vaultData.localSupportTickets = {
          ...(this.vaultData.localSupportTickets || {}),
          [key]: { subject, category, message }
        };
        await this.saveVault();
      }
      return { ok: true, ticket };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Ticket konnte nicht gesendet werden.' };
    }
  }

  async getSupportTickets(): Promise<{ ok: boolean; tickets?: SupportTicket[]; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    try {
      const rows = await this.api.request<SupportTicket[]>('/api/support/tickets');
      const local = this.vaultData.localSupportTickets || {};
      const tickets = (Array.isArray(rows) ? rows : []).map((row) => {
        const copy: SupportTicket = { ...row };
        const encrypted = isEncryptedSupportTicket(copy);
        const cached = local[String(copy.id || copy.ticket_ref || '')] || (copy.ticket_ref ? local[String(copy.ticket_ref)] : undefined);
        copy.encrypted = encrypted || !!cached;
        copy.ticket_ref = copy.ticket_ref || copy.id;
        if (encrypted && cached) {
          copy.subject = cached.subject;
          copy.category = cached.category;
          copy.message = cached.message;
        }
        delete (copy as unknown as Record<string, unknown>).user_number;
        delete (copy as unknown as Record<string, unknown>).user_id;
        delete copy.ciphertext;
        delete copy.iv;
        return copy;
      });
      return { ok: true, tickets };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Tickets konnten nicht geladen werden.' };
    }
  }

  private isAdmin(): boolean {
    return !!this.vaultData?.profile?.is_admin;
  }

  private async adminRequest<T>(path: string, options?: { method?: string; body?: unknown }): Promise<{ ok: boolean; data?: T; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    if (!this.isAdmin()) return { ok: false, error: 'Zugriff verweigert. Admin-Rechte erforderlich.' };
    try {
      const data = await this.api.request<T>(path, { method: options?.method || 'GET', body: options?.body });
      return { ok: true, data };
    } catch (e) {
      if ((e as ApiError)?.status === 403) return { ok: false, error: 'Zugriff verweigert. Admin-Rechte erforderlich.' };
      return { ok: false, error: e instanceof Error ? e.message : 'Admin-Anfrage fehlgeschlagen.' };
    }
  }

  async adminStats(): Promise<{ ok: boolean; data?: Record<string, number>; error?: string }> {
    const res = await this.adminRequest<Record<string, number>>('/api/admin/stats');
    return { ok: res.ok, data: res.data, error: res.error };
  }

  async adminGetSettings(): Promise<{ ok: boolean; data?: Array<{ key: string; value: unknown }>; error?: string }> {
    const res = await this.adminRequest<Array<{ key: string; value: unknown }>>('/api/admin/settings');
    return { ok: res.ok, data: Array.isArray(res.data) ? res.data : [], error: res.error };
  }

  async adminSaveSetting(key: string, value: unknown): Promise<{ ok: boolean; error?: string }> {
    if (!['require_invite_code', 'banner_config', 'maintenance_mode'].includes(key)) return { ok: false, error: 'Unbekannte Einstellung.' };
    if (!value || typeof value !== 'object') return { ok: false, error: 'Ungültiger Wert.' };
    const res = await this.adminRequest('/api/admin/settings', { method: 'POST', body: { key, value } });
    if (res.ok) await this.loadPublicSettings();
    return { ok: res.ok, error: res.error };
  }

  async adminUsers(): Promise<{ ok: boolean; data?: Array<Record<string, unknown>>; error?: string }> {
    const res = await this.adminRequest<Array<Record<string, unknown>>>('/api/admin/users');
    return { ok: res.ok, data: Array.isArray(res.data) ? res.data : [], error: res.error };
  }

  async adminToggleFreeze(userId: string, isDisabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (this.vaultData && userId === this.vaultData.user.id && isDisabled) return { ok: false, error: 'Das eigene Konto kann nicht gesperrt werden.' };
    const res = await this.adminRequest('/api/admin/users/toggle-freeze', { method: 'POST', body: { user_id: userId, is_disabled: isDisabled } });
    return { ok: res.ok, error: res.error };
  }

  async adminInvites(): Promise<{ ok: boolean; data?: Array<Record<string, unknown>>; error?: string }> {
    const res = await this.adminRequest<Array<Record<string, unknown>>>('/api/admin/invites');
    return { ok: res.ok, data: Array.isArray(res.data) ? res.data : [], error: res.error };
  }

  async adminCreateInvite(maxUses: number, code?: string): Promise<{ ok: boolean; error?: string }> {
    const body: Record<string, unknown> = { max_uses: maxUses };
    if (code && code.trim()) body.code = code.trim();
    const res = await this.adminRequest('/api/admin/invites', { method: 'POST', body });
    return { ok: res.ok, error: res.error };
  }

  async adminDeleteInvite(code: string): Promise<{ ok: boolean; error?: string }> {
    const res = await this.adminRequest(`/api/admin/invites?code=${encodeURIComponent(code)}`, { method: 'DELETE' });
    return { ok: res.ok, error: res.error };
  }

  async adminSupportTickets(): Promise<{ ok: boolean; data?: SupportTicket[]; error?: string }> {
    const res = await this.adminRequest<SupportTicket[]>('/api/admin/support/tickets');
    const data = (Array.isArray(res.data) ? res.data : []).map((row) => {
      const copy: SupportTicket = { ...row };
      const encrypted = isEncryptedSupportTicket(copy);
      copy.encrypted = encrypted;
      copy.ticket_ref = copy.ticket_ref || copy.id;
      if (encrypted) {
        delete copy.subject;
        delete copy.message;
      }
      delete (copy as unknown as Record<string, unknown>).user_number;
      delete (copy as unknown as Record<string, unknown>).user_id;
      delete copy.ciphertext;
      delete copy.iv;
      return copy;
    });
    return { ok: res.ok, data, error: res.error };
  }

  async adminUpdateTicket(input: { ticketId?: string; ticketRef?: string; status?: 'open' | 'in_progress' | 'resolved'; replyMessage?: string }): Promise<{ ok: boolean; error?: string }> {
    if (!input.ticketId && !input.ticketRef) return { ok: false, error: 'ticket_id oder ticket_ref erforderlich.' };
    const res = await this.adminRequest('/api/admin/support/tickets', {
      method: 'PATCH',
      body: {
        ...(input.ticketId ? { ticket_id: input.ticketId } : {}),
        ...(input.ticketRef ? { ticket_ref: input.ticketRef } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.replyMessage ? { reply_message: input.replyMessage } : {})
      }
    });
    return { ok: res.ok, error: res.error };
  }

  // ---------------------------------------------------------------------------
  // System integration
  // ---------------------------------------------------------------------------

  async openExternal(url: string): Promise<{ ok: boolean; error?: string }> {
    const raw = String(url || '').trim();
    if (!raw || raw.length > 2048) return { ok: false, error: 'Ungültige URL.' };
    if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: 'Ungültige URL.' };
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return { ok: false, error: 'Ungültige URL.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, error: 'Nur http- und https-Links sind erlaubt.' };
    try {
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch {
      return { ok: false, error: 'Link konnte nicht geöffnet werden.' };
    }
  }

  async setAutoStart(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (!app.isPackaged) return { ok: false, error: 'Autostart ist nur mit der paketierten AppImage verfügbar.' };
    const appImagePath = resolveAppImagePath(app.isPackaged, process.env, process.execPath);
    if (!appImagePath || !existsSync(appImagePath)) return { ok: false, error: 'AppImage-Pfad nicht gefunden.' };
    try {
      if (enabled) installAutoStart(appImagePath);
      else removeAutoStart();
      if (this.vaultData) {
        this.vaultData.settings.autoStart = enabled;
        await this.saveVault();
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'Autostart konnte nicht geändert werden.' };
    }
  }

  async setAutoUnlock(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (!this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    if (enabled) {
      if (!(await this.vault.hasKeyringWrap())) return { ok: false, error: 'Zuerst die Schnellentsperrung über den Systemschlüsselbund aktivieren.' };
      if (!this.keyringAvailable) return { ok: false, error: 'Systemschlüsselbund nicht verfügbar.' };
    }
    this.vaultData.settings.autoUnlock = enabled;
    await this.saveVault();
    return { ok: true };
  }

  async desktopIntegration(action: 'install' | 'remove' | 'status'): Promise<{ ok: boolean; installed?: boolean; error?: string }> {
    if (action === 'status') {
      const prefs = this.prefs.readPrefs();
      return { ok: true, installed: !!prefs.desktopIntegrationInstalled, ...(existsSync(join(homedir(), '.local', 'share', 'applications', `${APP_ID}.desktop`)) ? {} : {}) };
    }
    if (!app.isPackaged) return { ok: false, error: 'Desktop-Integration ist nur mit der paketierten AppImage verfügbar.' };
    const appImagePath = resolveAppImagePath(app.isPackaged, process.env, process.execPath);
    if (!appImagePath || !existsSync(appImagePath)) return { ok: false, error: 'AppImage-Pfad nicht gefunden.' };
    try {
      if (action === 'install') {
        const iconDir = join(process.resourcesPath, 'icons');
        await installDesktopIntegration({
          appImagePath,
          iconSource: (size) => {
            const p = join(iconDir, `${size}x${size}.png`);
            return existsSync(p) ? p : null;
          }
        });
        this.prefs.writePrefs({ desktopIntegrationInstalled: true });
        return { ok: true, installed: true };
      }
      if (action === 'remove') {
        removeDesktopIntegration();
        this.prefs.writePrefs({ desktopIntegrationInstalled: false });
        return { ok: true, installed: false };
      }
      return { ok: false, error: 'Unbekannte Aktion.' };
    } catch {
      return { ok: false, error: 'Desktop-Integration fehlgeschlagen.' };
    }
  }

  // ---------------------------------------------------------------------------
  // Calls
  // ---------------------------------------------------------------------------

  private startTurnRefresh(): void {
    this.stopTurnRefresh();
    this.iceTimer = setInterval(() => {
      if (this.phase === 'unlocked') void this.refreshTurnCredentials(true).catch(() => {});
    }, TURN_REFRESH_MS);
  }

  private stopTurnRefresh(): void {
    if (this.iceTimer) {
      clearInterval(this.iceTimer);
      this.iceTimer = null;
    }
  }

  private resetIceConfig(): void {
    this.iceConfig = { iceServers: [], iceTransportPolicy: 'all', relayRecommended: false };
    this.iceFetchedAt = 0;
    this.iceFetchPromise = null;
  }

  async refreshTurnCredentials(force = false, nowMs = Date.now()): Promise<void> {
    if (this.phase !== 'unlocked') return;
    if (!force && this.iceFetchedAt > 0 && nowMs - this.iceFetchedAt < TURN_REFRESH_MS) return;
    if (this.iceFetchPromise) return this.iceFetchPromise;
    this.iceFetchPromise = (async () => {
      try {
        const raw = await this.api.request<Record<string, unknown>>('/api/turn-credentials');
        this.iceConfig = sanitizeIceConfig(raw);
        this.iceFetchedAt = Date.now();
      } finally {
        this.iceFetchPromise = null;
      }
    })();
    return this.iceFetchPromise;
  }

  getIceConfig(): IceConfig {
    if (this.phase === 'unlocked' && (this.iceFetchedAt === 0 || Date.now() - this.iceFetchedAt >= TURN_REFRESH_MS)) {
      if (!this.iceFetchPromise) void this.refreshTurnCredentials(true).catch(() => {});
    }
    return {
      iceServers: this.iceConfig.iceServers.map((server) => ({ ...server })),
      iceTransportPolicy: this.iceConfig.iceTransportPolicy,
      relayRecommended: this.iceConfig.relayRecommended
    };
  }

  private async ensureContactForSignal(sender: string): Promise<ContactRecord | null> {
    return this.ensureContactForNumber(sender, true);
  }

  async sendCallSignal(peer: string, event: CallSignalPayload['event'], data: CallSignalPayload['data'], messageType: 'call-offer' | 'call-signal'): Promise<boolean> {
    if (this.phase !== 'unlocked' || !this.vaultData) return false;
    const contact = this.findContact(peer) || (await this.ensureContactForNumber(peer, true));
    if (!contact) return false;
    const sender = this.vaultData.user.main_number;
    const payload = JSON.stringify({
      type: 'call-signal',
      event,
      sender,
      recipient: peer,
      data
    });
    try {
      const encrypted = await this.encryptForContact(payload, contact);
      await this.api.request('/api/messages', {
        method: 'POST',
        body: {
          sender_number: sender,
          recipient_number: peer,
          encrypted_payload: encrypted,
          message_type: messageType
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  async startCall(input: { callType: 'audio' | 'video'; peer?: string; groupId?: string }): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'unlocked' || !this.vaultData) return { ok: false, error: 'Vault ist gesperrt.' };
    // ICE-Zugangsdaten vor jedem Anrufstart erneuern (best effort).
    await this.refreshTurnCredentials(true).catch(() => {});
    if (input.groupId) {
      const group = this.vaultData.groups.find((g) => g.id === input.groupId);
      if (!group) return { ok: false, error: 'Gruppe nicht gefunden.' };
      const members = group.members.filter((m) => this.findContact(m) && !isSupportNumber(m));
      return this.callManager.startOutgoing({ callType: input.callType, groupId: group.id, groupName: group.name, members });
    }
    if (!input.peer) return { ok: false, error: 'Kein Gesprächspartner ausgewählt.' };
    if (isSupportNumber(input.peer)) return { ok: false, error: 'Der Support ist nicht anrufbar.' };
    const contact = this.findContact(input.peer);
    if (!contact) return { ok: false, error: 'Kontakt nicht gefunden.' };
    return this.callManager.startOutgoing({ callType: input.callType, peer: contact.number });
  }

  getCallInit(): CallInit | null {
    return this.callManager?.getCallWindowInit() ?? null;
  }

  getCallFullscreen(): boolean {
    return !!this.vaultData?.settings.callFullscreen;
  }

  async callSendOffer(peer: string, sdp: unknown): Promise<{ ok: boolean }> {
    await this.callManager.handleOfferFromWindow(peer, sdp);
    return { ok: true };
  }

  async callSendAnswer(peer: string, sdp: unknown): Promise<{ ok: boolean }> {
    await this.callManager.handleAnswerFromWindow(peer, sdp);
    return { ok: true };
  }

  async callSendIce(peer: string, candidate: unknown): Promise<{ ok: boolean }> {
    await this.callManager.handleIceFromWindow(peer, candidate);
    return { ok: true };
  }

  async callSendEnd(peer: string | null, reason: string, toAllMembers?: boolean): Promise<{ ok: boolean }> {
    await this.callManager.handleEndFromWindow(peer, reason, toAllMembers);
    return { ok: true };
  }

  async callFinish(reason?: string): Promise<{ ok: boolean }> {
    this.callManager.finish(reason || 'hangup');
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Deep links / tray actions
  // ---------------------------------------------------------------------------

  handleDeepLink(target: DeepLinkTarget): void {
    if (this.phase !== 'unlocked') return;
    if (target.kind === 'chat') {
      this.host.emitMain({ type: 'navigate', target: 'chat', peer: target.peer });
    } else if (target.kind === 'action') {
      const map = { 'new-chat': 'new-chat', settings: 'settings', support: 'support' } as const;
      this.host.emitMain({ type: 'navigate', target: map[target.action] });
    } else if (target.kind === 'admin') {
      if (this.vaultData?.profile?.is_admin) this.host.emitMain({ type: 'navigate', target: 'admin' });
      else this.host.emitMain({ type: 'toast', message: 'Zugriff verweigert. Admin-Rechte erforderlich.', error: true });
    }
  }

  traySetMuted(muted: boolean): void {
    if (this.vaultData) {
      this.vaultData.settings.muteMessages = muted;
      void this.saveVault();
    }
    this.host?.updateTray();
    this.host?.emitMain({ type: 'tray:mute', muted });
  }

  isUnlocked(): boolean {
    return this.phase === 'unlocked' && !!this.vaultData;
  }

  isCallStarted(): boolean {
    return !!this.callManager?.startedAt;
  }

  isCallIncomingRinging(): boolean {
    return this.callManager?.callInfo?.phase === 'incoming' && !this.callManager.startedAt;
  }

  isAutoUnlockEnabled(): boolean {
    return !!this.vaultData?.settings.autoUnlock;
  }

  isCloseToTrayEnabled(): boolean {
    return this.vaultData?.settings.closeToTray ?? true;
  }

  getTrayState(): { unlocked: boolean; muted: boolean; unread: number } {
    return {
      unlocked: this.phase === 'unlocked',
      muted: !!this.vaultData?.settings.muteMessages,
      unread: this.currentChatsCache.reduce((sum, c) => sum + (c.unread || 0), 0)
    };
  }

  getPendingSessionSummary(): { user: UserInfo; profile: ProfileInfo } | null {
    if (!this.pendingSession) return null;
    return { user: this.pendingSession.user, profile: this.pendingSession.profile };
  }

  async sendTestNotification(): Promise<void> {
    this.host?.emitMain({ type: 'toast', message: 'Test-Benachrichtigung wird angezeigt.' });
  }
}
