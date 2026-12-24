export interface MessageNotificationInput {
  chatType: 'direct' | 'group' | 'support';
  chatKey: string;
  titleName: string;
  groupName?: string;
  senderKnown: boolean;
  messageId: string;
  previewText?: string;
  previewEnabled: boolean;
  unlocked: boolean;
  muted: boolean;
  chatVisibleFocused: boolean;
  dedupe?: NotificationDeduper;
  nowMs?: number;
}

export interface NotificationContent {
  suppress: boolean;
  title: string;
  body: string;
  silent: boolean;
  urgency: 'low' | 'normal' | 'critical';
}

export class NotificationDeduper {
  private seen = new Map<string, number>();
  private ttlMs: number;
  constructor(ttlMs = 15000) {
    this.ttlMs = ttlMs;
  }
  shouldSuppress(id: string, nowMs = Date.now()): boolean {
    const prev = this.seen.get(id);
    if (prev !== undefined && nowMs - prev < this.ttlMs) return true;
    this.seen.set(id, nowMs);
    for (const [key, ts] of this.seen) {
      if (nowMs - ts >= this.ttlMs) this.seen.delete(key);
    }
    return false;
  }
  clear(): void {
    this.seen.clear();
  }
}

export function normalizePreviewText(text: string, maxLength = 140): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return clean.slice(0, maxLength - 1) + '…';
}

export function buildMessageNotification(input: MessageNotificationInput): NotificationContent {
  const noNotify: NotificationContent = { suppress: true, title: 'SQUALL', body: '', silent: true, urgency: 'normal' };
  if (!input.unlocked) return noNotify;
  if (input.muted) return noNotify;
  if (input.chatVisibleFocused) return noNotify;
  if (input.dedupe && input.dedupe.shouldSuppress(input.messageId, input.nowMs)) return noNotify;
  if (input.chatType === 'support') {
    return { suppress: false, title: 'SQUALL Support', body: 'Support-Aktualisierung', silent: false, urgency: 'normal' };
  }
  if (input.chatType === 'group') {
    const groupName = input.groupName || 'Gruppe';
    let body = `Neue Nachricht in ${groupName}`;
    if (input.previewEnabled && input.unlocked && input.senderKnown && input.previewText) {
      const preview = normalizePreviewText(input.previewText);
      if (preview) body = preview;
    }
    return { suppress: false, title: groupName, body, silent: false, urgency: 'normal' };
  }
  let body = 'Neue Nachricht';
  if (input.previewEnabled && input.unlocked && input.previewText) {
    const preview = normalizePreviewText(input.previewText);
    if (preview) body = preview;
  }
  return { suppress: false, title: input.titleName || 'SQUALL', body, silent: false, urgency: 'normal' };
}

export function buildCallNotification(name?: string): {
  title: string;
  body: string;
  silent: boolean;
  urgency: 'critical';
  timeoutType: 'default';
} {
  const cleanName = String(name || '').trim().slice(0, 80);
  return {
    title: 'SQUALL Anruf',
    body: cleanName ? `Eingehender Anruf von ${cleanName}` : 'Eingehender Anruf',
    silent: true,
    urgency: 'critical',
    timeoutType: 'default'
  };
}
