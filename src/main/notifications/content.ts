export interface MessageNotificationInput {
  chatType: 'direct' | 'group' | 'support';
  chatKey: string;
  messageId: string;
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

/**
 * Datensparsame Benachrichtigung: niemals Absendername, Nummer, Gruppenname
 * oder Nachrichtentext auf Sperrbildschirm/Desktop. Inhalte erscheinen erst
 * nach dem Öffnen in der App (dort entschlüsselt).
 */
export function buildMessageNotification(input: MessageNotificationInput): NotificationContent {
  const noNotify: NotificationContent = { suppress: true, title: 'SQUALL', body: '', silent: true, urgency: 'normal' };
  if (!input.unlocked) return noNotify;
  if (input.muted) return noNotify;
  if (input.chatVisibleFocused) return noNotify;
  if (input.dedupe && input.dedupe.shouldSuppress(input.messageId, input.nowMs)) return noNotify;
  if (input.chatType === 'support') {
    return { suppress: false, title: 'SQUALL', body: 'Neue Support-Aktualisierung', silent: false, urgency: 'normal' };
  }
  return { suppress: false, title: 'SQUALL', body: 'Neue Nachricht', silent: false, urgency: 'normal' };
}

export function buildCallNotification(_name?: string): {
  title: string;
  body: string;
  silent: boolean;
  urgency: 'critical';
  timeoutType: 'default';
} {
  return {
    title: 'SQUALL Anruf',
    body: 'Eingehender Anruf',
    silent: true,
    urgency: 'critical',
    timeoutType: 'default'
  };
}
