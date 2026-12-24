export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  tag: string;
  releaseName: string;
  releaseUrl: string;
  downloadUrl: string;
  fileName: string;
  checksumUrl?: string;
  appInfo: string | null;
}

export type UpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'available'; info: UpdateInfo }
  | { status: 'downloading'; info: UpdateInfo; percent: number }
  | { status: 'ready'; info: UpdateInfo }
  | { status: 'error'; info?: UpdateInfo; error: string };

export type ThemeMode = 'system' | 'light' | 'dark';
export type LanguageMode = 'de' | 'en';
export type ChatTheme = 'default' | 'ocean' | 'violet' | 'rose' | 'sunset' | 'midnight';

export interface PublicSettings {
  require_invite_code: boolean;
  banner_config: { enabled: boolean; text: string; type: 'info' | 'warning' | 'beta'; location: 'home' | 'global' };
  maintenance_mode: { enabled: boolean; message: string };
}

export interface UserInfo {
  id: string;
  username: string;
  main_number: string;
}

export interface ProfileInfo {
  id: string;
  username: string;
  main_number: string;
  display_name?: string | null;
  bio?: string | null;
  avatar_updated_at?: string | null;
  key_epoch?: number | null;
  share_profile?: boolean;
  read_receipts_enabled?: boolean;
  public_key?: string | null;
  encrypted_private_key?: string | null;
  is_admin?: boolean;
  is_disabled?: boolean;
  role?: string;
}

export interface ContactRecord {
  number: string;
  username?: string;
  displayName?: string | null;
  nickname?: string | null;
  bio?: string | null;
  userId?: string;
  avatarUpdatedAt?: string | null;
  pubKeyB64: string;
  shareProfile?: boolean;
  isSupport?: boolean;
  isBurner?: boolean;
  keyChanged?: boolean;
}

export interface VerificationRecord {
  pubKey: string;
  verifiedAt: string;
}

export interface GroupRecord {
  id: string;
  name: string;
  members: string[];
}

export interface BurnerRecord {
  id: string;
  burner_number: string;
  active: boolean;
  expires_at?: string | null;
  created_at?: string;
}

export interface ChatDisplaySettings {
  theme: ThemeMode;
  language: LanguageMode;
  fontSize: number;
  bubbleSize: number;
  chatTheme: ChatTheme;
  bubbleColor: string;
}

export interface AppSettings extends ChatDisplaySettings {
  watermark: boolean;
  notificationsEnabled: boolean;
  muteMessages: boolean;
  closeToTray: boolean;
  autoStart: boolean;
  autoUnlock: boolean;
  callFullscreen: boolean;
  autoLockMinutes: 0 | 5 | 15 | 30 | 60;
  deadman: 'off' | '24h' | '48h' | '7d';
}

export interface VaultData {
  schema: number;
  accessToken: string;
  tokenExpiresAt?: number;
  user: UserInfo;
  profile: ProfileInfo;
  privateJwk: JsonWebKey;
  publicKeyB64: string;
  contacts: ContactRecord[];
  hiddenContacts: string[];
  groups: GroupRecord[];
  verifications: Record<string, VerificationRecord>;
  settings: AppSettings;
  unread: Record<string, number>;
  onboardedV1: boolean;
  localSupportTickets?: Record<string, { subject: string; category: string; message: string }>;
}

export interface ServerMessage {
  id: string;
  room_id: string;
  sender_id: string;
  recipient_id: string;
  sender_number: string;
  recipient_number: string;
  encrypted_payload: string;
  ciphertext?: string | null;
  iv?: string | null;
  created_at: string;
  expires_at?: string | null;
  view_once?: boolean;
  viewed_at?: string | null;
  delivered_at?: string | null;
  read_at?: string | null;
}

export interface ParsedPayload {
  type?: string;
  [key: string]: unknown;
}

export interface FilePayload {
  type: 'file';
  file_url: string;
  file_id: string;
  file_name: string;
  file_size: number;
  mime_type: string;
  caption: string;
  view_once?: boolean;
  stego?: boolean;
}

export interface VoicePayload {
  type: 'voice';
  file_url: string;
  file_id: string;
  duration: number;
  mime_type: string;
  view_once?: boolean;
}

export interface LocationPayload {
  type: 'location';
  lat: number;
  lon: number;
  label: string;
  address: string;
}

export interface EventPayload {
  type: 'event';
  title: string;
  date: string;
  time: string;
  location: string;
  description: string;
}

export interface GroupChatPayload {
  type: 'group_chat';
  groupId: string;
  groupName: string;
  text: string;
  sender: string;
  members?: string[];
}

export type MessageKind = 'text' | 'file' | 'voice' | 'location' | 'event' | 'call_event' | 'error' | 'system' | 'deleted';

export interface MessageView {
  id: string;
  roomId: string;
  peer: string;
  conversationKey: string;
  own: boolean;
  senderNumber: string;
  recipientNumber: string;
  timestamp: number;
  kind: MessageKind;
  text: string;
  payload?: Record<string, unknown>;
  status: 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'none';
  viewOnce: boolean;
  expiresAt?: number | null;
  error?: boolean;
  viewOnceConsumed?: boolean;
}

export interface ChatSummary {
  key: string;
  type: 'direct' | 'group' | 'support';
  name: string;
  number?: string;
  userId?: string;
  avatarUpdatedAt?: string | null;
  verified?: 'verified' | 'changed' | 'unverified' | 'unavailable';
  lastMessage?: { text: string; timestamp: number; kind: MessageKind };
  lastMessageAt?: number;
  unread: number;
  roomId?: string;
  retentionMode?: RetentionMode;
  retentionSeconds?: number;
  memberCount?: number;
  isAdminChat?: boolean;
}

export type RetentionMode = 'forever' | 'view_once' | 'duration';
export type RetentionSeconds = 3600 | 86400 | 604800 | 2592000;

export interface AppSnapshot {
  user: UserInfo;
  profile: ProfileInfo;
  settings: AppSettings;
  contacts: ContactRecord[];
  groups: GroupRecord[];
  chats: ChatSummary[];
  burners: BurnerRecord[];
  connection: 'connected' | 'connecting' | 'disconnected';
  sandboxDisabled: boolean;
  platform: string;
  version: string;
  packaged: boolean;
  keyringAvailable: boolean;
  keyringEnabled: boolean;
  desktopIntegration: boolean;
  supportTickets?: SupportTicket[];
  deadman: 'off' | '24h' | '48h' | '7d';
  panicSet: boolean;
  onboarded?: boolean;
}

export interface SupportTicket {
  id?: string;
  ticket_ref?: string;
  subject?: string;
  category?: string;
  message?: string;
  status?: string;
  ticket_status?: string;
  encrypted?: boolean;
  encrypted_payload?: string | null;
  ciphertext?: string | null;
  iv?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface BootstrapState {
  publicSettings: PublicSettings | null;
  publicSettingsError?: string;
  vaultExists: boolean;
  savedIdentifier: string;
  locked: boolean;
  loggedIn: boolean;
  sandboxDisabled: boolean;
  keyringAvailable: boolean;
  keyringEnabled: boolean;
  packaging: boolean;
  version: string;
  platform: string;
  deadman: 'off' | '24h' | '48h' | '7d';
  panicSet: boolean;
  hasAccountPasswordWrap: boolean;
  hasPasscode: boolean;
  desktopIntegration: boolean;
  autoStartSupported: boolean;
  notificationsSupported: boolean;
}

export interface StoredRawMessage extends ServerMessage {
  local?: boolean;
  localError?: string;
  localText?: string;
}

export interface CacheData {
  schema: number;
  messages: Record<string, StoredRawMessage[]>;
  localEvents: Record<string, StoredRawMessage[]>;
}

export interface CallSignalData {
  callId: string;
  callType?: 'audio' | 'video';
  sdp?: unknown;
  candidate?: unknown;
  reason?: string;
  groupId?: string;
  groupName?: string;
  members?: string[];
}

export interface CallSignalPayload {
  type: 'call-signal';
  event: 'call-offer' | 'call-answer' | 'call-ice-candidate' | 'call-end';
  sender: string;
  recipient: string;
  data: CallSignalData;
}

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceConfig {
  iceServers: IceServerEntry[];
  iceTransportPolicy: 'all' | 'relay';
  relayRecommended: boolean;
}

export interface CallInfo {
  callId: string;
  callType: 'audio' | 'video';
  peerNumber: string;
  peerName: string;
  isGroup: boolean;
  groupId?: string;
  groupName?: string;
  members: string[];
  isInitiator: boolean;
  phase: 'incoming' | 'outgoing' | 'active' | 'connecting';
  selfNumber: string;
}
