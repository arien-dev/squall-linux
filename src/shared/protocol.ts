import { z } from 'zod';
import type {
  AppSettings,
  AppSnapshot,
  BootstrapState,
  BurnerRecord,
  CallInfo,
  ChatSummary,
  ContactRecord,
  GroupRecord,
  MessageView,
  ProfileInfo,
  PublicSettings,
  SupportTicket,
  IceConfig,
  UpdateState
} from './types';

export type {
  AppSettings,
  AppSnapshot,
  BootstrapState,
  BurnerRecord,
  CallInfo,
  ChatSummary,
  ContactRecord,
  GroupRecord,
  MessageView,
  ProfileInfo,
  PublicSettings,
  SupportTicket,
  IceConfig,
  UpdateInfo,
  UpdateState
} from './types';

const idString = z.string().min(1).max(200);
const numberString = z.string().min(1).max(64);

const bytesSchema = z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'Bytes erwartet');

export const IPC_SCHEMAS = {
  'app:bootstrap': z.undefined().optional(),
  'app:publicSettings': z.undefined().optional(),
  'app:getSnapshot': z.undefined().optional(),
  'app:onboardingComplete': z.undefined().optional(),
  'auth:verifyInvite': z.object({ code: z.string().min(1).max(120) }),
  'auth:login': z.object({ identifier: z.string().min(1).max(120), password: z.string().min(1).max(1024) }),
  'auth:register': z.object({
    username: z.string().min(3).max(30).regex(/^[A-Za-z0-9_.-]+$/),
    password: z.string().min(1).max(1024),
    inviteCode: z.string().max(120).optional()
  }),
  'auth:deactivate': z.undefined().optional(),
  'auth:deleteAccount': z.object({ username: z.string().min(1).max(120) }),
  'vault:setupPasscode': z.object({ passcode: z.string().min(8).max(512), enableKeyring: z.boolean() }),
  'vault:unlockPasscode': z.object({ passcode: z.string().min(1).max(512) }),
  'vault:unlockPassword': z.object({ password: z.string().min(1).max(1024) }),
  'vault:unlockKeyring': z.undefined().optional(),
  'vault:lock': z.undefined().optional(),
  'vault:logout': z.undefined().optional(),
  'vault:emergencyLock': z.undefined().optional(),
  'vault:switchAccount': z.undefined().optional(),
  'vault:changePasscode': z.object({ currentPasscode: z.string().min(1).max(512), newPasscode: z.string().min(8).max(512) }),
  'vault:updateAccountWrap': z.object({ identifier: z.string().min(1).max(120), password: z.string().min(1).max(1024) }),
  'vault:setKeyring': z.object({ enabled: z.boolean() }),
  'vault:setAutoLock': z.object({ minutes: z.union([z.literal(0), z.literal(5), z.literal(15), z.literal(30), z.literal(60)]) }),
  'vault:setPanic': z.object({ accountPassword: z.string().min(1).max(1024), panicPassword: z.string().min(6).max(512) }),
  'vault:removePanic': z.object({ passcode: z.string().min(1).max(512) }),
  'vault:setDeadman': z.object({ mode: z.enum(['off', '24h', '48h', '7d']) }),
  'settings:update': z.object({ patch: z.record(z.string(), z.unknown()) }),
  'profile:update': z.object({ patch: z.record(z.string(), z.unknown()) }),
  'profile:uploadAvatar': z.object({
    bytes: bytesSchema,
    mime: z.string().regex(/^image\/(png|jpeg|jpg|webp|gif)$/i)
  }),
  'keys:backup': z.undefined().optional(),
  'contacts:resolve': z.object({ query: z.string().min(1).max(120) }),
  'contacts:add': z.object({ query: z.string().min(1).max(120), nickname: z.string().max(80).optional() }),
  'contacts:update': z.object({ number: numberString, nickname: z.string().max(80) }),
  'contacts:remove': z.object({ number: numberString }),
  'contacts:refresh': z.object({ number: numberString }),
  'contacts:securityNumber': z.object({ number: numberString }),
  'contacts:setVerified': z.object({ number: numberString, verified: z.boolean() }),
  'chat:list': z.undefined().optional(),
  'chat:setActive': z.object({ key: z.string().max(200).nullable() }),
  'media:startRecording': z.undefined().optional(),
  'media:stopRecording': z.undefined().optional(),
  'chat:history': z.object({ peer: numberString, before: z.string().max(200).optional() }),
  'chat:groupHistory': z.object({ groupId: idString }),
  'chat:sendText': z.object({
    peer: numberString,
    text: z.string().min(1).max(100000),
    senderNumber: numberString.optional(),
    viewOnce: z.boolean().optional()
  }),
  'chat:sendFile': z.object({
    peer: numberString,
    path: z.string().max(4096).optional(),
    bytes: bytesSchema.optional(),
    fileName: z.string().min(1).max(255),
    mime: z.string().max(120).optional(),
    caption: z.string().max(10000).optional(),
    viewOnce: z.boolean().optional(),
    senderNumber: numberString.optional()
  }),
  'chat:sendPayload': z.object({
    peer: numberString,
    payload: z.record(z.string(), z.unknown()),
    senderNumber: numberString.optional()
  }),
  'chat:sendVoice': z.object({
    peer: numberString,
    bytes: bytesSchema,
    duration: z.number().min(0).max(3600),
    mime: z.string().max(120),
    viewOnce: z.boolean().optional(),
    senderNumber: numberString.optional()
  }),
  'chat:deleteMessage': z.object({ peer: numberString, messageId: idString }),
  'chat:viewMessage': z.object({ messageId: idString, peer: numberString }),
  'chat:retention': z.object({
    roomId: idString,
    peer: numberString.optional(),
    mode: z.enum(['forever', 'view_once', 'duration']),
    seconds: z.union([z.literal(3600), z.literal(86400), z.literal(604800), z.literal(2592000)]).optional()
  }),
  'chat:delete': z.object({ roomId: idString, peer: numberString.optional() }),
  'chat:deleteAll': z.undefined().optional(),
  'chat:downloadMedia': z.object({
    peer: numberString,
    fileId: idString,
    fileUrl: z.string().max(2048),
    mime: z.string().max(120).optional()
  }),
  'chat:consumeViewOnce': z.object({ peer: numberString, messageId: idString, fileId: idString.optional() }),
  'chat:typing': z.object({ peer: numberString }),
  'chat:saveMedia': z.object({ bytes: bytesSchema, defaultName: z.string().min(1).max(255) }),
  'chat:linkPreview': z.object({ url: z.string().max(2048) }),
  'media:fetchAvatar': z.object({ userId: idString, version: z.string().max(100).optional() }),
  'chat:copyText': z.object({ text: z.string().max(100000) }),
  'chat:readClipboardImage': z.undefined().optional(),
  'stego:embedPixels': z.object({ peer: numberString, rgba: bytesSchema, text: z.string().min(1).max(10000) }),
  'stego:decodePixels': z.object({ peer: numberString, rgba: bytesSchema }),
  'files:pick': z.object({ imagesOnly: z.boolean().optional() }).optional(),
  'files:inspectPath': z.object({ path: z.string().min(1).max(4096) }),
  'groups:create': z.object({ name: z.string().min(1).max(40), members: z.array(numberString).min(1).max(100) }),
  'groups:update': z.object({
    id: idString,
    name: z.string().min(1).max(40).optional(),
    members: z.array(numberString).min(1).max(100).optional()
  }),
  'groups:delete': z.object({ id: idString }),
  'burners:create': z.object({ ttl: z.enum(['none', '1h', '24h', '7d']) }),
  'burners:disable': z.object({ id: idString }),
  'burners:list': z.undefined().optional(),
  'qr:generate': z.object({ text: z.string().min(1).max(500) }),
  'qr:start': z.undefined().optional(),
  'qr:stop': z.undefined().optional(),
  'geo:search': z.object({ q: z.string().min(1).max(200) }),
  'geo:reverse': z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }),
  'support:createTicket': z.object({
    subject: z.string().min(1).max(120),
    category: z.string().min(1).max(40),
    message: z.string().min(1).max(5000)
  }),
  'support:tickets': z.undefined().optional(),
  'admin:stats': z.undefined().optional(),
  'admin:getSettings': z.undefined().optional(),
  'admin:saveSetting': z.object({ key: z.string().min(1).max(100), value: z.unknown() }),
  'admin:users': z.undefined().optional(),
  'admin:toggleFreeze': z.object({ userId: idString, isDisabled: z.boolean() }),
  'admin:invites': z.undefined().optional(),
  'admin:createInvite': z.object({ maxUses: z.number().int().min(1).max(10000), code: z.string().max(64).optional() }),
  'admin:deleteInvite': z.object({ code: z.string().min(1).max(64) }),
  'admin:supportTickets': z.undefined().optional(),
  'admin:updateTicket': z.object({
    ticketId: idString.optional(),
    ticketRef: z.string().min(1).max(120).optional(),
    status: z.enum(['open', 'in_progress', 'resolved']).optional(),
    replyMessage: z.string().max(5000).optional()
  }),
  'system:openExternal': z.object({ url: z.string().min(1).max(2048) }),
  'system:setAutoStart': z.object({ enabled: z.boolean() }),
  'system:setAutoUnlock': z.object({ enabled: z.boolean() }),
  'system:desktopIntegration': z.object({ action: z.enum(['install', 'remove', 'status']) }),
  'call:start': z.object({
    callType: z.enum(['audio', 'video']),
    peer: numberString.optional(),
    groupId: idString.optional()
  }),
  'notifications:test': z.undefined().optional(),
  'updater:getState': z.undefined().optional(),
  'updater:check': z.undefined().optional(),
  'updater:download': z.undefined().optional(),
  'updater:skip': z.object({ version: z.string().min(1).max(64) })
} as const;

export type IpcChannel = keyof typeof IPC_SCHEMAS;

export const IPC_CHANNEL_LIST = Object.keys(IPC_SCHEMAS) as IpcChannel[];

export const CALL_CHANNELS = {
  getInit: 'call:getInit',
  sendOffer: 'call:sendOffer',
  sendAnswer: 'call:sendAnswer',
  sendIce: 'call:sendIce',
  sendEnd: 'call:sendEnd',
  finish: 'call:finish',
  close: 'call:close',
  expand: 'call:expand',
  event: 'call:event'
} as const;

export const CALL_IPC_SCHEMAS = {
  'call:getInit': z.undefined().optional(),
  'call:sendOffer': z.object({ peer: numberString, sdp: z.unknown() }),
  'call:sendAnswer': z.object({ peer: numberString, sdp: z.unknown() }),
  'call:sendIce': z.object({ peer: numberString, candidate: z.unknown() }),
  'call:sendEnd': z.object({
    peer: numberString.nullable().optional(),
    reason: z.string().max(60),
    toAllMembers: z.boolean().optional()
  }),
  'call:finish': z.object({ reason: z.string().max(60).optional() }),
  'call:getIceConfig': z.undefined().optional(),
  'call:close': z.undefined().optional(),
  'call:expand': z.undefined().optional()
} as const;

export type CallIpcChannel = keyof typeof CALL_IPC_SCHEMAS;

export interface AuthResult {
  ok: boolean;
  error?: string;
  needsPasscodeSetup?: boolean;
  lockedUntilMs?: number;
  wiped?: boolean;
}

export interface AttachmentInfo {
  path?: string;
  name: string;
  size: number;
  mime: string;
  bytes: Uint8Array;
}

export interface SecurityNumberInfo {
  groups: string[];
  myFingerprint: string;
  peerFingerprint: string;
  status: 'verified' | 'changed' | 'unverified' | 'unavailable';
}

export interface MediaDownloadResult {
  bytes: Uint8Array;
  mime: string;
}

export interface LinkPreviewResult {
  url: string;
  final_url?: string;
  site_name?: string;
  title?: string;
  description?: string;
  image?: string | null;
  favicon?: string | null;
  type?: string;
  imageBytes?: Uint8Array | null;
}

export interface GeoResult {
  lat: number;
  lon: number;
  display_name?: string;
  name?: string;
}

export interface HistoryResult {
  messages: MessageView[];
  hasMore: boolean;
  nextBefore?: string | null;
  roomId?: string;
  retentionMode?: string;
  retentionSeconds?: number | null;
  readReceiptsEnabled?: boolean;
  peerProfile?: Partial<ProfileInfo> | null;
}

export type MainEvent =
  | { type: 'phase'; phase: AppPhase; bootstrap?: BootstrapState }
  | { type: 'refresh'; scope: 'chats' | 'history' | 'all' | 'admin'; peer?: string }
  | { type: 'typing'; peer: string }
  | { type: 'navigate'; target: 'chat' | 'support' | 'settings' | 'new-chat' | 'admin' | 'burners' | 'qr'; peer?: string }
  | { type: 'transfer'; direction: 'upload' | 'download'; percent: number; name?: string }
  | { type: 'toast'; message: string; error?: boolean }
  | { type: 'call:incoming' }
  | { type: 'tray:mute'; muted: boolean }
  | { type: 'connection'; status: 'connected' | 'connecting' | 'disconnected' }
  | { type: 'update'; state: UpdateState };

export type AppPhase = 'auth' | 'passcode-setup' | 'locked' | 'unlocked';

export interface NavRequest {
  id: number;
  target: string;
  peer?: string;
}

export interface CallInit {
  call: CallInfo;
  queuedOffers: Array<{ peer: string; sdp: unknown }>;
  names: Record<string, string>;
  muted?: boolean;
  compactIncoming?: boolean;
  ice?: IceConfig;
}

export interface CallEventMessage {
  type: 'signal' | 'closed' | 'peer-state';
  event?: 'call-answer' | 'call-ice-candidate' | 'call-end' | 'call-offer';
  from?: string;
  data?: Record<string, unknown>;
  calls?: CallInfo[];
}

export interface SquallBridge {
  getBootstrap(): Promise<BootstrapState>;
  refreshPublicSettings(): Promise<{ ok: boolean; settings?: PublicSettings; error?: string }>;
  verifyInvite(code: string): Promise<{ valid: boolean; message?: string; error?: string }>;
  login(identifier: string, password: string): Promise<AuthResult>;
  register(username: string, password: string, inviteCode?: string): Promise<AuthResult>;
  setupPasscode(passcode: string, enableKeyring: boolean): Promise<AuthResult & { snapshot?: AppSnapshot }>;
  unlockPasscode(passcode: string): Promise<AuthResult & { snapshot?: AppSnapshot }>;
  unlockPassword(password: string): Promise<AuthResult & { snapshot?: AppSnapshot }>;
  unlockKeyring(): Promise<AuthResult & { snapshot?: AppSnapshot }>;
  lock(): Promise<{ ok: boolean }>;
  logout(): Promise<{ ok: boolean }>;
  emergencyLock(): Promise<{ ok: boolean }>;
  switchAccount(): Promise<{ ok: boolean }>;
  changePasscode(currentPasscode: string, newPasscode: string): Promise<{ ok: boolean; error?: string }>;
  updateAccountWrap(identifier: string, password: string): Promise<{ ok: boolean; error?: string }>;
  setKeyring(enabled: boolean): Promise<{ ok: boolean; error?: string }>;
  setAutoLock(minutes: 0 | 5 | 15 | 30 | 60): Promise<{ ok: boolean }>;
  setPanicPassword(accountPassword: string, panicPassword: string): Promise<{ ok: boolean; error?: string }>;
  removePanicPassword(passcode: string): Promise<{ ok: boolean; error?: string }>;
  setDeadman(mode: 'off' | '24h' | '48h' | '7d'): Promise<{ ok: boolean; error?: string }>;
  deactivateAccount(): Promise<{ ok: boolean; error?: string }>;
  deleteAccount(username: string): Promise<{ ok: boolean; error?: string }>;
  getSnapshot(): Promise<AppSnapshot | null>;
  updateSettings(patch: Partial<AppSettings>): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }>;
  updateProfile(patch: Record<string, unknown>): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }>;
  uploadAvatar(input: { bytes: Uint8Array; mime: string }): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }>;
  fetchAvatar(userId: string, version?: string | number | null): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  backupKeys(): Promise<{ ok: boolean; path?: string; error?: string }>;
  onboardingComplete(): Promise<{ ok: boolean }>;
  resolveProfile(query: string): Promise<{ ok: boolean; profile?: Record<string, unknown>; error?: string }>;
  addContact(query: string, nickname?: string): Promise<{ ok: boolean; contact?: ContactRecord; error?: string }>;
  updateContactNickname(number: string, nickname: string): Promise<{ ok: boolean; snapshot?: AppSnapshot }>;
  removeContact(number: string): Promise<{ ok: boolean; snapshot?: AppSnapshot }>;
  refreshContact(number: string): Promise<{ ok: boolean; status?: string; error?: string }>;
  getSecurityNumber(number: string): Promise<{ ok: boolean; info?: SecurityNumberInfo; error?: string }>;
  setContactVerified(number: string, verified: boolean): Promise<{ ok: boolean }>;
  getChats(): Promise<ChatSummary[]>;
  setActiveChat(key: string | null): Promise<{ ok: boolean }>;
  startVoiceSession(): Promise<{ ok: boolean }>;
  stopVoiceSession(): Promise<{ ok: boolean }>;
  getHistory(peer: string, before?: string): Promise<HistoryResult>;
  getGroupHistory(groupId: string): Promise<HistoryResult>;
  sendText(peer: string, text: string, senderNumber?: string, viewOnce?: boolean): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }>;
  sendFile(input: {
    peer: string;
    path?: string;
    bytes?: Uint8Array;
    fileName: string;
    mime?: string;
    caption?: string;
    viewOnce?: boolean;
    senderNumber?: string;
  }): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }>;
  sendVoice(input: { peer: string; bytes: Uint8Array; duration: number; mime: string; viewOnce?: boolean; senderNumber?: string }): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }>;
  sendPayload(peer: string, payload: Record<string, unknown>, senderNumber?: string): Promise<{ ok: boolean; message?: MessageView; conversationKey?: string; error?: string }>;
  deleteMessage(peer: string, messageId: string): Promise<{ ok: boolean; error?: string }>;
  viewMessage(messageId: string, peer: string): Promise<{ ok: boolean; error?: string }>;
  setRetention(roomId: string, mode: 'forever' | 'view_once' | 'duration', seconds?: 3600 | 86400 | 604800 | 2592000, peer?: string): Promise<{ ok: boolean; error?: string; roomId?: string; retentionMode?: string; retentionSeconds?: number }>;
  deleteChat(roomId: string, peer?: string): Promise<{ ok: boolean; error?: string }>;
  deleteAllChats(): Promise<{ ok: boolean; error?: string }>;
  downloadMedia(peer: string, fileId: string, fileUrl: string, mime?: string): Promise<{ ok: boolean; bytes?: Uint8Array; mime?: string; error?: string }>;
  consumeViewOnce(peer: string, messageId: string, fileId?: string): Promise<{ ok: boolean }>;
  sendTyping(peer: string): Promise<{ ok: boolean }>;
  saveMedia(bytes: Uint8Array, defaultName: string): Promise<{ ok: boolean; path?: string; error?: string }>;
  getLinkPreview(url: string): Promise<LinkPreviewResult | null>;
  copyText(text: string): Promise<{ ok: boolean }>;
  readClipboardImage(): Promise<AttachmentInfo | null>;
  stegoEmbedPixels(peer: string, rgba: Uint8Array, text: string): Promise<{ ok: boolean; rgba?: Uint8Array; error?: string }>;
  stegoDecodePixels(peer: string, rgba: Uint8Array): Promise<{ ok: boolean; text?: string | null }>;
  pickFile(imagesOnly?: boolean): Promise<AttachmentInfo | null>;
  inspectPath(path: string): Promise<{ ok: boolean; info?: AttachmentInfo; error?: string }>;
  createGroup(name: string, members: string[]): Promise<{ ok: boolean; group?: GroupRecord; snapshot?: AppSnapshot; error?: string }>;
  updateGroup(input: { id: string; name?: string; members?: string[] }): Promise<{ ok: boolean; snapshot?: AppSnapshot; error?: string }>;
  deleteGroup(id: string): Promise<{ ok: boolean; snapshot?: AppSnapshot }>;
  listBurners(): Promise<{ ok: boolean; burners?: BurnerRecord[]; error?: string }>;
  createBurner(ttl: 'none' | '1h' | '24h' | '7d'): Promise<{ ok: boolean; burner?: BurnerRecord; burners?: BurnerRecord[]; error?: string }>;
  disableBurner(id: string): Promise<{ ok: boolean; burners?: BurnerRecord[]; error?: string }>;
  generateQr(text: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  startQrSession(): Promise<{ ok: boolean }>;
  stopQrSession(): Promise<{ ok: boolean }>;
  geoSearch(q: string): Promise<{ ok: boolean; results?: GeoResult[]; error?: string }>;
  geoReverse(lat: number, lon: number): Promise<{ ok: boolean; result?: GeoResult; error?: string }>;
  createSupportTicket(input: { subject: string; category: string; message: string }): Promise<{ ok: boolean; ticket?: SupportTicket; error?: string }>;
  getSupportTickets(): Promise<{ ok: boolean; tickets?: SupportTicket[]; error?: string }>;
  adminStats(): Promise<{ ok: boolean; data?: Record<string, number>; error?: string }>;
  adminGetSettings(): Promise<{ ok: boolean; data?: Array<{ key: string; value: unknown }>; error?: string }>;
  adminSaveSetting(key: string, value: unknown): Promise<{ ok: boolean; error?: string }>;
  adminUsers(): Promise<{ ok: boolean; data?: Array<Record<string, unknown>>; error?: string }>;
  adminToggleFreeze(userId: string, isDisabled: boolean): Promise<{ ok: boolean; error?: string }>;
  adminInvites(): Promise<{ ok: boolean; data?: Array<Record<string, unknown>>; error?: string }>;
  adminCreateInvite(maxUses: number, code?: string): Promise<{ ok: boolean; error?: string }>;
  adminDeleteInvite(code: string): Promise<{ ok: boolean; error?: string }>;
  adminSupportTickets(): Promise<{ ok: boolean; data?: SupportTicket[]; error?: string }>;
  adminUpdateTicket(input: { ticketId?: string; ticketRef?: string; status?: 'open' | 'in_progress' | 'resolved'; replyMessage?: string }): Promise<{ ok: boolean; error?: string }>;
  openExternal(url: string): Promise<{ ok: boolean; error?: string }>;
  setAutoStart(enabled: boolean): Promise<{ ok: boolean; error?: string }>;
  setAutoUnlock(enabled: boolean): Promise<{ ok: boolean; error?: string }>;
  desktopIntegration(action: 'install' | 'remove' | 'status'): Promise<{ ok: boolean; installed?: boolean; error?: string }>;
  startCall(input: { callType: 'audio' | 'video'; peer?: string; groupId?: string }): Promise<{ ok: boolean; error?: string }>;
  testNotification(): Promise<{ ok: boolean; supported: boolean }>;
  getUpdateState(): Promise<UpdateState>;
  checkUpdates(): Promise<UpdateState>;
  downloadUpdate(): Promise<UpdateState>;
  skipUpdate(version: string): Promise<UpdateState>;
  onEvent(listener: (event: MainEvent) => void): () => void;
}

export interface SquallCallBridge {
  getInit(): Promise<CallInit | null>;
  sendOffer(peer: string, sdp: unknown): Promise<{ ok: boolean }>;
  sendAnswer(peer: string, sdp: unknown): Promise<{ ok: boolean }>;
  sendIce(peer: string, candidate: unknown): Promise<{ ok: boolean }>;
  sendEnd(peer: string | null, reason: string, toAllMembers?: boolean): Promise<{ ok: boolean }>;
  finish(reason?: string): Promise<{ ok: boolean }>;
  getIceConfig(): Promise<IceConfig>;
  close(): Promise<{ ok: boolean }>;
  expand(): Promise<{ ok: boolean }>;
  onEvent(listener: (event: CallEventMessage) => void): () => void;
}
