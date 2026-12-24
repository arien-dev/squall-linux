import { ipcMain } from 'electron';
import { CALL_IPC_SCHEMAS, IPC_SCHEMAS, type CallIpcChannel, type IpcChannel } from '../../shared/protocol';
import type { SquallSession } from '../session';
import type { UpdateManager } from '../updater';

export interface IpcDeps {
  isTrustedSender: (event: Electron.IpcMainInvokeEvent) => boolean;
  isTrustedCallSender: (event: Electron.IpcMainInvokeEvent) => boolean;
  testNotification: () => Promise<{ ok: boolean; supported: boolean }>;
  expandCallWindow: () => void;
  updater: UpdateManager;
}

function validate<T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: unknown } }, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new Error('Ungültige Anfrage.');
  return parsed.data as T;
}

export function registerIpc(session: SquallSession, deps: IpcDeps): void {
  const handle = (channel: IpcChannel, fn: (input: any) => Promise<unknown> | unknown) => {
    ipcMain.handle(channel, async (event, payload) => {
      if (!deps.isTrustedSender(event)) throw new Error('Nicht autorisierte Anfrage.');
      const input = validate((IPC_SCHEMAS as any)[channel], payload);
      session.recordActivity();
      return await fn(input);
    });
  };

  handle('app:bootstrap', () => session.bootstrap());
  handle('app:publicSettings', async () => {
    const settings = await session.loadPublicSettings();
    return settings ? { ok: true, settings } : { ok: false, error: 'Einstellungen konnten nicht geladen werden.' };
  });
  handle('app:getSnapshot', () => session.getSnapshot());
  handle('app:onboardingComplete', () => session.onboardingComplete());
  handle('auth:verifyInvite', ({ code }) => session.verifyInvite(code));
  handle('auth:login', ({ identifier, password }) => session.login(identifier, password));
  handle('auth:register', ({ username, password, inviteCode }) => session.register(username, password, inviteCode));
  handle('auth:deactivate', () => session.deactivateAccount());
  handle('auth:deleteAccount', ({ username }) => session.deleteAccount(username));

  handle('vault:setupPasscode', ({ passcode, enableKeyring }) => session.setupPasscode(passcode, enableKeyring));
  handle('vault:unlockPasscode', ({ passcode }) => session.unlockPasscode(passcode));
  handle('vault:unlockPassword', ({ password }) => session.unlockPassword(password));
  handle('vault:unlockKeyring', () => session.unlockKeyring());
  handle('vault:lock', () => session.lock());
  handle('vault:logout', () => session.logout());
  handle('vault:emergencyLock', () => session.emergencyLock());
  handle('vault:switchAccount', () => session.switchAccount());
  handle('vault:changePasscode', ({ currentPasscode, newPasscode }) => session.changePasscode(currentPasscode, newPasscode));
  handle('vault:updateAccountWrap', ({ identifier, password }) => session.updateAccountWrap(identifier, password));
  handle('vault:setKeyring', ({ enabled }) => session.setKeyring(enabled));
  handle('vault:setAutoLock', ({ minutes }) => session.setAutoLock(minutes));
  handle('vault:setPanic', ({ accountPassword, panicPassword }) => session.setPanicPassword(accountPassword, panicPassword));
  handle('vault:removePanic', ({ passcode }) => session.removePanicPassword(passcode));
  handle('vault:setDeadman', ({ mode }) => session.setDeadman(mode));
  handle('settings:update', ({ patch }) => session.updateSettings(patch));
  handle('profile:update', ({ patch }) => session.updateProfile(patch));
  handle('profile:uploadAvatar', ({ bytes, mime }) => session.uploadAvatar({ bytes, mime }));
  handle('keys:backup', () => session.backupKeys());

  handle('contacts:resolve', ({ query }) => session.resolveProfile(query));
  handle('contacts:add', ({ query, nickname }) => session.addContact(query, nickname));
  handle('contacts:update', ({ number, nickname }) => session.updateContactNickname(number, nickname));
  handle('contacts:remove', ({ number }) => session.removeContact(number));
  handle('contacts:refresh', ({ number }) => session.refreshContact(number));
  handle('contacts:securityNumber', ({ number }) => session.getSecurityNumber(number));
  handle('contacts:setVerified', ({ number, verified }) => session.setContactVerified(number, verified));

  handle('chat:list', () => session.getChats());
  handle('chat:setActive', ({ key }) => session.setActiveChat(key));
  handle('media:startRecording', () => session.startVoiceSession());
  handle('media:stopRecording', () => session.stopVoiceSession());
  handle('chat:history', ({ peer, before }) => session.getHistory(peer, before));
  handle('chat:groupHistory', ({ groupId }) => session.getGroupHistory(groupId));
  handle('chat:sendText', ({ peer, text, senderNumber, viewOnce }) => session.sendText(peer, text, senderNumber, viewOnce));
  handle('chat:sendFile', (input) => session.sendFile(input));
  handle('chat:sendVoice', (input) => session.sendVoice(input));
  handle('chat:sendPayload', ({ peer, payload, senderNumber }) => session.sendPayload(peer, payload, senderNumber));
  handle('chat:deleteMessage', ({ peer, messageId }) => session.deleteMessage(peer, messageId));
  handle('chat:viewMessage', ({ messageId, peer }) => session.viewMessage(messageId, peer));
  handle('chat:retention', ({ roomId, peer, mode, seconds }) => session.setRetention(roomId, mode, seconds, peer));
  handle('chat:delete', ({ roomId, peer }) => session.deleteChat(roomId, peer));
  handle('chat:deleteAll', () => session.deleteAllChats());
  handle('chat:downloadMedia', ({ peer, fileId, fileUrl, mime }) => session.downloadMedia(peer, fileId, fileUrl, mime));
  handle('chat:consumeViewOnce', ({ peer, messageId, fileId }) => session.consumeViewOnce(peer, messageId, fileId));
  handle('chat:typing', ({ peer }) => session.sendTyping(peer));
  handle('chat:saveMedia', ({ bytes, defaultName }) => session.saveMedia(bytes, defaultName));
  handle('chat:linkPreview', ({ url }) => session.getLinkPreview(url));
  handle('media:fetchAvatar', ({ userId, version }) => session.fetchAvatar(userId, version));
  handle('chat:copyText', ({ text }) => session.copyText(text));
  handle('chat:readClipboardImage', () => session.readClipboardImage());
  handle('stego:embedPixels', ({ peer, rgba, text }) => session.stegoEmbedPixels(peer, rgba, text));
  handle('stego:decodePixels', ({ peer, rgba }) => session.stegoDecodePixels(peer, rgba));
  handle('files:pick', (input) => session.pickFile(input?.imagesOnly));
  handle('files:inspectPath', ({ path }) => session.inspectPath(path));

  handle('groups:create', ({ name, members }) => session.createGroup(name, members));
  handle('groups:update', ({ id, name, members }) => session.updateGroup({ id, name, members }));
  handle('groups:delete', ({ id }) => session.deleteGroup(id));

  handle('burners:list', () => session.listBurners());
  handle('burners:create', ({ ttl }) => session.createBurner(ttl));
  handle('burners:disable', ({ id }) => session.disableBurner(id));

  handle('qr:generate', ({ text }) => session.generateQr(text));
  handle('qr:start', () => session.startQrSession());
  handle('qr:stop', () => session.stopQrSession());
  handle('geo:search', ({ q }) => session.geoSearch(q));
  handle('geo:reverse', ({ lat, lon }) => session.geoReverse(lat, lon));

  handle('support:createTicket', (input) => session.createSupportTicket(input));
  handle('support:tickets', () => session.getSupportTickets());

  handle('admin:stats', () => session.adminStats());
  handle('admin:getSettings', () => session.adminGetSettings());
  handle('admin:saveSetting', ({ key, value }) => session.adminSaveSetting(key, value));
  handle('admin:users', () => session.adminUsers());
  handle('admin:toggleFreeze', ({ userId, isDisabled }) => session.adminToggleFreeze(userId, isDisabled));
  handle('admin:invites', () => session.adminInvites());
  handle('admin:createInvite', ({ maxUses, code }) => session.adminCreateInvite(maxUses, code));
  handle('admin:deleteInvite', ({ code }) => session.adminDeleteInvite(code));
  handle('admin:supportTickets', () => session.adminSupportTickets());
  handle('admin:updateTicket', (input) => session.adminUpdateTicket(input));

  handle('system:openExternal', ({ url }) => session.openExternal(url));
  handle('system:setAutoStart', ({ enabled }) => session.setAutoStart(enabled));
  handle('system:setAutoUnlock', ({ enabled }) => session.setAutoUnlock(enabled));
  handle('system:desktopIntegration', ({ action }) => session.desktopIntegration(action));
  handle('call:start', (input) => session.startCall(input));
  handle('notifications:test', () => deps.testNotification());
  handle('updater:getState', () => deps.updater.getState());
  handle('updater:check', () => deps.updater.check());
  handle('updater:download', () => deps.updater.download());
  handle('updater:skip', ({ version }) => deps.updater.skip(version));

  // ---- Call window ----
  const handleCall = (channel: CallIpcChannel, fn: (input: any) => Promise<unknown> | unknown) => {
    ipcMain.handle(channel, async (event, payload) => {
      if (!deps.isTrustedCallSender(event)) throw new Error('Nicht autorisierte Anfrage.');
      const input = validate((CALL_IPC_SCHEMAS as any)[channel], payload);
      return await fn(input);
    });
  };
  handleCall('call:getInit', () => session.getCallInit());
  handleCall('call:getIceConfig', () => session.getIceConfig());
  handleCall('call:sendOffer', ({ peer, sdp }) => session.callSendOffer(peer, sdp));
  handleCall('call:sendAnswer', ({ peer, sdp }) => session.callSendAnswer(peer, sdp));
  handleCall('call:sendIce', ({ peer, candidate }) => session.callSendIce(peer, candidate));
  handleCall('call:sendEnd', ({ peer, reason, toAllMembers }) => session.callSendEnd(peer ?? null, reason, toAllMembers));
  handleCall('call:finish', ({ reason }) => session.callFinish(reason));
  handleCall('call:close', () => ({ ok: true }));
  handleCall('call:expand', () => { deps.expandCallWindow(); return { ok: true }; });
}
