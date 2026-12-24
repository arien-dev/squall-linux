import { randomUUID } from 'node:crypto';
import { CallStateMachine } from '../../shared/calls/stateMachine';
import type { CallInfo, CallSignalData, CallSignalPayload, IceConfig, ServerMessage } from '../../shared/types';
import type { CallEventMessage, CallInit, MainEvent } from '../../shared/protocol';
import { RING_TIMEOUT_MS } from '../../shared/cryptoUtils';

export interface CallDeps {
  selfNumber(): string;
  contactName(peer: string): string;
  ensureContactForSignal(sender: string): Promise<boolean>;
  sendSignal: (
    peer: string,
    event: CallSignalPayload['event'],
    data: CallSignalData,
    messageType: 'call-offer' | 'call-signal'
  ) => Promise<boolean>;
  deleteServerMessage: (messageId: string) => Promise<void>;
  recordCallEvent: (peer: string, isOwn: boolean, callType: 'audio' | 'video', event: 'ended' | 'missed', durationSec: number) => void;
  getIceConfig: () => IceConfig;
  openCallWindow: (init: CallInit) => Promise<void>;
  closeCallWindow: () => void;
  sendCallWindowEvent: (event: CallEventMessage) => void;
  showCallNotification: (name: string) => void;
  cancelCallNotification: () => void;
  setPowerSave: (active: boolean) => void;
  emitMain: (event: MainEvent) => void;
  hasCallWindow: () => boolean;
}

export class CallManager {
  readonly deps: CallDeps;
  machine: CallStateMachine;
  callInfo: CallInfo | null = null;
  callInit: CallInit | null = null;
  queuedOffers: Array<{ peer: string; sdp: unknown }> = [];
  startedAt: number | null = null;
  private ringTimer: NodeJS.Timeout | null = null;
  private processedSignalIds = new Set<string>();
  private processedSignalOrder: string[] = [];
  private incomingActive = false;

  constructor(selfNumber: string, deps: CallDeps) {
    this.deps = deps;
    this.machine = new CallStateMachine({ selfNumber, ringTimeoutMs: RING_TIMEOUT_MS });
  }

  setSelfNumber(selfNumber: string): void {
    (this.machine as { selfNumber: string }).selfNumber = selfNumber;
  }

  private alreadyProcessedSignal(id: string): boolean {
    if (!id) return false;
    if (this.processedSignalIds.has(id)) return true;
    this.processedSignalIds.add(id);
    this.processedSignalOrder.push(id);
    while (this.processedSignalOrder.length > 1000) {
      const old = this.processedSignalOrder.shift();
      if (old) this.processedSignalIds.delete(old);
    }
    return false;
  }

  hasActiveCall(): boolean {
    return !!this.callInfo;
  }

  private clearRingTimer(): void {
    if (this.ringTimer) {
      clearTimeout(this.ringTimer);
      this.ringTimer = null;
    }
  }

  private startRingTimer(mode: 'incoming' | 'outgoing'): void {
    this.clearRingTimer();
    this.ringTimer = setTimeout(() => {
      this.ringTimer = null;
      void this.handleRingTimeout(mode);
    }, RING_TIMEOUT_MS);
  }

  private async handleRingTimeout(mode: 'incoming' | 'outgoing'): Promise<void> {
    const active = this.machine.active;
    const info = this.callInfo;
    if (!active || !info) return;
    if (this.startedAt) {
      // bei Gruppen können einzelne Peers noch klingeln
      if (info.isGroup) {
        const targets = [...active.peers.values()].filter((p) => p.status === 'offering' || p.status === 'incoming').map((p) => p.number);
        for (const t of targets) {
          await this.deps.sendSignal(t, 'call-end', { callId: info.callId, reason: 'cancelled' }, 'call-signal');
          active.peers.delete(t);
        }
      }
      return;
    }
    if (mode === 'incoming') {
      const targets = new Set<string>([active.peer, ...active.members.filter((m) => m !== active.peer)]);
      if (!info.isGroup) {
        targets.clear();
        targets.add(active.peer);
      }
      for (const t of targets) {
        if (!t || t === this.deps.selfNumber()) continue;
        await this.deps.sendSignal(t, 'call-end', { callId: info.callId, reason: 'cancelled' }, 'call-signal');
      }
      this.cancelIncoming();
      this.finish('timeout');
      return;
    }
    // ausgehend
    if (info.isGroup) {
      const remaining = [...active.peers.values()].filter((p) => p.status === 'active').map((p) => p.number);
      for (const p of [...active.peers.values()]) {
        if (p.status !== 'active') {
          await this.deps.sendSignal(p.number, 'call-end', { callId: info.callId, reason: 'cancelled' }, 'call-signal');
          active.peers.delete(p.number);
        }
      }
      if (remaining.length === 0) this.finish('cancelled');
      return;
    }
    await this.deps.sendSignal(active.peer, 'call-end', { callId: info.callId, reason: 'cancelled' }, 'call-signal');
    this.finish('cancelled');
  }

  async startOutgoing(input: { callType: 'audio' | 'video'; peer?: string; groupId?: string; groupName?: string; members?: string[] }): Promise<{ ok: boolean; error?: string }> {
    if (this.callInfo || this.machine.active) return { ok: false, error: 'Es läuft bereits ein Anruf.' };
    const self = this.deps.selfNumber();
    if (!self) return { ok: false, error: 'Keine aktive Rufnummer.' };
    const callId = randomUUID();
    let targets: string[];
    let members: string[];
    if (input.groupId) {
      const groupMembers = [...new Set((input.members || []).map((m) => String(m).trim()).filter((m) => m && m !== self))];
      if (groupMembers.length === 0) return { ok: false, error: 'Diese Gruppe hat keine erreichbaren Mitglieder.' };
      targets = groupMembers;
      members = [self, ...groupMembers];
    } else {
      if (!input.peer) return { ok: false, error: 'Kein Gesprächspartner ausgewählt.' };
      targets = [input.peer];
      members = [self, input.peer];
    }
    const active = this.machine.startOutgoing({
      callId,
      callType: input.callType,
      targets,
      peerNumber: input.peer,
      groupId: input.groupId,
      groupName: input.groupName,
      members
    });
    if (!active) return { ok: false, error: 'Es läuft bereits ein Anruf.' };
    const firstPeer = input.peer || targets[0]!;
    this.callInfo = {
      callId,
      callType: input.callType,
      peerNumber: firstPeer,
      peerName: input.groupId ? input.groupName || 'Gruppe' : this.deps.contactName(firstPeer),
      isGroup: !!input.groupId,
      groupId: input.groupId,
      groupName: input.groupName,
      members,
      isInitiator: true,
      phase: 'outgoing',
      selfNumber: self
    };
    this.queuedOffers = [];
    const names: Record<string, string> = {};
    for (const t of targets) names[t] = this.deps.contactName(t);
    this.callInit = { call: this.callInfo, queuedOffers: [], names, ice: this.deps.getIceConfig() };
    this.startedAt = null;
    this.incomingActive = false;
    this.deps.setPowerSave(true);
    this.startRingTimer('outgoing');
    await this.deps.openCallWindow(this.callInit);
    this.deps.emitMain({ type: 'refresh', scope: 'chats' });
    return { ok: true };
  }

  private cancelIncoming(): void {
    this.incomingActive = false;
    this.clearRingTimer();
    this.deps.cancelCallNotification();
  }

  /**
   * Verarbeitet ein entschlüsseltes eingehendes/ausgehendes Call-Signal.
   * Die D1-Nachricht wird anschließend vom Aufrufer gelöscht.
   */
  async handleSignal(
    message: Pick<ServerMessage, 'id' | 'sender_number' | 'created_at'>,
    payload: CallSignalPayload,
    nowMs = Date.now()
  ): Promise<'handled' | 'ignored'> {
    if (!payload || payload.type !== 'call-signal' || !payload.event) return 'ignored';
    const data: CallSignalData = payload.data || ({} as CallSignalData);
    const sender = String(payload.sender || message.sender_number || '').trim();
    if (!sender || !data.callId) return 'ignored';
    if (message.id && this.alreadyProcessedSignal(message.id)) return 'ignored';
    const createdAt = Date.parse(message.created_at || '');

    const okContact = await this.deps.ensureContactForSignal(sender);
    if (!okContact) {
      // Ohne Schlüssel können wir Signale nicht sinnvoll beantworten; Nachricht wird trotzdem entfernt
      return 'ignored';
    }

    switch (payload.event) {
      case 'call-offer': {
        const action = this.machine.handleOffer(
          { messageId: message.id, sender, createdAt: Number.isFinite(createdAt) ? createdAt : nowMs, data },
          nowMs
        );
        if (action.action === 'ignored') return 'ignored';
        if (action.action === 'stale') {
          if (!this.callInfo) {
            const name = this.deps.contactName(sender);
            this.deps.recordCallEvent(sender, false, data.callType === 'video' ? 'video' : 'audio', 'missed', 0);
            void name;
          }
          return 'handled';
        }
        if (action.action === 'busy') {
          await this.deps.sendSignal(sender, 'call-end', { callId: data.callId, reason: 'busy' }, 'call-signal');
          return 'handled';
        }
        if (action.action === 'group-peer') {
          this.deps.sendCallWindowEvent({
            type: 'signal',
            event: 'call-offer',
            from: sender,
            data: data as unknown as Record<string, unknown>
          });
          this.deliverEarlyIce(data.callId, sender);
          return 'handled';
        }
        if (action.action === 'incoming') {
          const active = this.machine.active!;
          const name = this.deps.contactName(sender);
          const self = this.deps.selfNumber();
          this.callInfo = {
            callId: active.callId,
            callType: active.callType,
            peerNumber: sender,
            peerName: active.isGroup ? active.groupName || 'Gruppe' : name,
            isGroup: active.isGroup,
            groupId: active.groupId,
            groupName: active.groupName,
            members: active.members,
            isInitiator: false,
            phase: 'incoming',
            selfNumber: self
          };
          const names: Record<string, string> = {};
          for (const m of active.members) names[m] = this.deps.contactName(m);
          names[sender] = name;
          this.queuedOffers = [];
          for (const [, entry] of active.peers) {
            if (entry.sdp) this.queuedOffers.push({ peer: entry.number, sdp: entry.sdp });
          }
          this.callInit = { call: this.callInfo, queuedOffers: this.queuedOffers, names, ice: this.deps.getIceConfig() };
          this.startedAt = null;
          this.incomingActive = true;
          this.deps.setPowerSave(true);
          this.startRingTimer('incoming');
          await this.deps.openCallWindow(this.callInit);
          this.deps.showCallNotification(name);
          this.deps.emitMain({ type: 'call:incoming' });
          this.deliverEarlyIce(active.callId, sender);
          return 'handled';
        }
        return 'handled';
      }
      case 'call-answer': {
        const action = this.machine.handleAnswer(sender, data);
        if (action.action === 'ignored') return 'ignored';
        if (action.action === 'answer') {
          this.onPeerConnected();
          if (this.callInfo) this.callInfo.phase = 'active';
          this.deps.sendCallWindowEvent({
            type: 'signal',
            event: 'call-answer',
            from: sender,
            data: data as unknown as Record<string, unknown>
          });
          this.deliverEarlyIce(data.callId, sender);
        }
        return 'handled';
      }
      case 'call-ice-candidate': {
        const action = this.machine.handleIce(sender, data);
        if (action.action === 'early-ice') return 'handled';
        if (action.action === 'ice') {
          this.deps.sendCallWindowEvent({
            type: 'signal',
            event: 'call-ice-candidate',
            from: sender,
            data: data as unknown as Record<string, unknown>
          });
        }
        return 'handled';
      }
      case 'call-end': {
        const action = this.machine.handleEnd(sender, data);
        if (action.action === 'ignored') return 'ignored';
        if (action.action === 'peer-ended') {
          this.deps.sendCallWindowEvent({ type: 'signal', event: 'call-end', from: sender, data: data as unknown as Record<string, unknown> });
          return 'handled';
        }
        if (action.action === 'ended') {
          this.deps.sendCallWindowEvent({ type: 'signal', event: 'call-end', from: sender, data: data as unknown as Record<string, unknown> });
          this.cancelIncoming();
          const wasActive = !!this.startedAt;
          const info = this.callInfo;
          if (info && !info.isGroup) {
            this.deps.recordCallEvent(
              info.peerNumber,
              info.isInitiator,
              info.callType,
              wasActive ? 'ended' : 'missed',
              wasActive ? Math.max(1, Math.round((nowMs - (this.startedAt || nowMs)) / 1000)) : 0
            );
          }
          this.finish(String(data.reason || 'hangup'), { recordEvent: false });
        }
        return 'handled';
      }
      default:
        return 'ignored';
    }
  }

  private deliverEarlyIce(callId: string, peer: string): void {
    const candidates = this.machine.drainEarlyIce(callId, peer);
    for (const candidate of candidates) {
      this.deps.sendCallWindowEvent({
        type: 'signal',
        event: 'call-ice-candidate',
        from: peer,
        data: { callId, candidate }
      });
    }
  }

  private onPeerConnected(): void {
    if (!this.startedAt) this.startedAt = Date.now();
    this.clearRingTimer();
    this.cancelIncoming();
    this.deps.cancelCallNotification();
  }

  async handleOfferFromWindow(peer: string, sdp: unknown): Promise<void> {
    const info = this.callInfo;
    if (!info) return;
    const data: CallSignalData = { callId: info.callId, callType: info.callType, sdp };
    if (info.isGroup) {
      data.groupId = info.groupId;
      data.groupName = info.groupName;
      data.members = [...info.members];
    }
    await this.deps.sendSignal(peer, 'call-offer', data, 'call-offer');
  }

  async handleAnswerFromWindow(peer: string, sdp: unknown): Promise<void> {
    const info = this.callInfo;
    if (!info) return;
    this.machine.acceptIncoming();
    this.machine.markPeerActive(peer);
    this.onPeerConnected();
    info.phase = 'active';
    await this.deps.sendSignal(peer, 'call-answer', { callId: info.callId, sdp }, 'call-signal');
    this.deps.emitMain({ type: 'refresh', scope: 'chats' });
  }

  async handleIceFromWindow(peer: string, candidate: unknown): Promise<void> {
    const info = this.callInfo;
    if (!info) return;
    await this.deps.sendSignal(peer, 'call-ice-candidate', { callId: info.callId, candidate }, 'call-signal');
  }

  async handleEndFromWindow(peer: string | null, reason: string, toAllMembers?: boolean): Promise<void> {
    const info = this.callInfo;
    if (!info) return;
    const self = this.deps.selfNumber();
    const targets = new Set<string>();
    if (peer) targets.add(peer);
    else if (toAllMembers || info.isGroup) {
      for (const p of this.machine.getPeerNumbers()) targets.add(p);
      for (const m of info.members) if (m && m !== self) targets.add(m);
      if (info.peerNumber && !info.isGroup) targets.add(info.peerNumber);
    } else {
      targets.add(info.peerNumber);
    }
    for (const t of targets) {
      if (!t || t === self) continue;
      await this.deps.sendSignal(t, 'call-end', { callId: info.callId, reason: reason || 'hangup' }, 'call-signal');
    }
  }

  finish(reason = 'hangup', opts?: { recordEvent?: boolean }): void {
    const recordEvent = opts?.recordEvent !== false;
    const info = this.callInfo;
    const startedAt = this.startedAt;
    this.clearRingTimer();
    this.deps.setPowerSave(false);
    this.deps.cancelCallNotification();
    if (info && recordEvent && !info.isGroup) {
      const wasActive = !!startedAt;
      this.deps.recordCallEvent(
        info.peerNumber,
        info.isInitiator,
        info.callType,
        wasActive ? 'ended' : 'missed',
        wasActive ? Math.max(1, Math.round((Date.now() - startedAt!) / 1000)) : 0
      );
    }
    this.deps.closeCallWindow();
    this.machine.endActive();
    this.callInfo = null;
    this.callInit = null;
    this.queuedOffers = [];
    this.startedAt = null;
    this.incomingActive = false;
    void reason;
    this.deps.emitMain({ type: 'refresh', scope: 'chats' });
    this.deps.emitMain({ type: 'refresh', scope: 'history' });
  }

  /** Wird gerufen, wenn der Nutzer das Anruffenster schließt (Fenster-X). */
  async handleWindowClosed(): Promise<void> {
    const info = this.callInfo;
    if (!info) return;
    if (info.phase === 'incoming' || !this.startedAt) {
      const reason = info.isInitiator ? 'cancelled' : 'declined';
      await this.handleEndFromWindow(null, reason, info.isGroup);
      this.finish(reason);
    } else {
      await this.handleEndFromWindow(null, 'hangup', true);
      this.finish('hangup');
    }
  }

  /** Nur zum Aufräumen beim Sperren/Logout/Beenden (Signale best effort). */
  async abortAll(reason = 'hangup'): Promise<void> {
    if (!this.callInfo) return;
    try {
      await this.handleEndFromWindow(null, reason, true);
    } catch {
      // ignore
    }
    this.finish(reason, { recordEvent: false });
  }

  getCallWindowInit(): CallInit | null {
    return this.callInit;
  }

  /** Verarbeitet Call-Signale aus GET /api/messages/pending (nur frische Offers öffnen). */
  async handlePendingSignalMessage(
    message: Pick<ServerMessage, 'id' | 'sender_number' | 'created_at'>,
    payload: CallSignalPayload,
    nowMs = Date.now()
  ): Promise<void> {
    if (!payload || payload.type !== 'call-signal') return;
    if (payload.event === 'call-offer') {
      const createdAt = Date.parse(message.created_at || '');
      const age = nowMs - createdAt;
      if (!Number.isFinite(createdAt) || age > RING_TIMEOUT_MS) {
        // Zu alt: als verpasst behandeln, nicht öffnen
        if (!this.callInfo) {
          const sender = String(payload.sender || message.sender_number || '').trim();
          if (sender && payload.data?.callId) {
            await this.deps.ensureContactForSignal(sender);
            this.deps.recordCallEvent(sender, false, payload.data.callType === 'video' ? 'video' : 'audio', 'missed', 0);
            if (!this.alreadyProcessedSignal(message.id)) {
              await this.deps.sendSignal(sender, 'call-end', { callId: payload.data.callId, reason: 'cancelled' }, 'call-signal');
            }
          }
        }
        return;
      }
    }
    await this.handleSignal(message, payload, nowMs);
  }
}
