import type { CallSignalData } from '../types';

export type CallAction =
  | { action: 'ignored'; reason: string }
  | { action: 'stale'; messageId?: string }
  | { action: 'busy'; callId?: string; peer: string }
  | { action: 'incoming'; callId: string; peer: string }
  | { action: 'group-peer'; callId: string; peer: string }
  | { action: 'answer'; callId: string; peer: string }
  | { action: 'ice'; callId: string; peer: string; candidate: unknown }
  | { action: 'early-ice'; callId: string; peer: string }
  | { action: 'peer-ended'; callId: string; peer: string; reason?: string }
  | { action: 'ended'; callId: string; reason?: string };

export interface CallPeerEntry {
  number: string;
  status: 'incoming' | 'offering' | 'connecting' | 'active' | 'ended';
  sdp?: unknown;
  offers: Array<{ sdp: unknown; messageId?: string }>;
}

export interface ActiveCall {
  callId: string;
  callType: 'audio' | 'video';
  peer: string;
  isGroup: boolean;
  groupId?: string;
  groupName?: string;
  members: string[];
  isInitiator: boolean;
  phase: 'incoming' | 'connecting' | 'active';
  createdAt: number;
  peers: Map<string, CallPeerEntry>;
  earlyIce: Map<string, unknown[]>;
}

export interface OfferInput {
  messageId?: string;
  sender: string;
  createdAt: number;
  data: CallSignalData;
}

export interface StateMachineOptions {
  selfNumber: string;
  ringTimeoutMs?: number;
  pendingWindowMs?: number;
  iceBufferLimit?: number;
  maxAgeMs?: number;
}

export function normalizeNumber(n: string): string {
  return String(n || '').trim();
}

export function compareNumbers(a: string, b: string): number {
  return normalizeNumber(a).localeCompare(normalizeNumber(b));
}

/**
 * Mesh-Regeln für Gruppenanrufe:
 * - Initiator bietet allen anderen Mitgliedern an.
 * - Jeder andere Peer bietet nur Mitgliedern an, deren Nummer größer als die eigene ist
 *   und die nicht der Initiator sind.
 */
export function meshOfferTargets(
  selfNumber: string,
  initiatorNumber: string | null,
  members: string[]
): string[] {
  const self = normalizeNumber(selfNumber);
  const all = [...new Set(members.map(normalizeNumber).filter((n) => n && n !== self))];
  if (!initiatorNumber) return all;
  if (self === normalizeNumber(initiatorNumber)) return all.filter((n) => n !== normalizeNumber(initiatorNumber));
  return all.filter((n) => n !== normalizeNumber(initiatorNumber) && compareNumbers(n, self) > 0);
}

/**
 * Glare-Tie-Break: Existiert bereits ein eigenes Offer an diesen Peer,
 * bleibt die kleinere Nummer Offerer und ignoriert das eingehende Offer;
 * die größere Nummer verwirft ihre Verbindung und antwortet auf das eingehende Offer.
 */
export function glareDecision(
  selfNumber: string,
  peerNumber: string
): 'answer' | 'ignore-incoming' | 'drop-own-and-answer' {
  if (compareNumbers(selfNumber, peerNumber) < 0) return 'ignore-incoming';
  if (compareNumbers(selfNumber, peerNumber) > 0) return 'drop-own-and-answer';
  return 'ignore-incoming';
}

export function isOfferFresh(createdAtMs: number, nowMs: number, maxAgeMs = 45000): boolean {
  if (!Number.isFinite(createdAtMs)) return false;
  const age = nowMs - createdAtMs;
  return age >= -5000 && age <= maxAgeMs;
}

export function filterPendingSignals<T extends { id: string; createdAt: number; payload: { type?: string; event?: string } }>(
  messages: T[],
  nowMs: number,
  maxAgeMs = 45000
): { fresh: T[]; stale: T[] } {
  const slice = messages.slice(0, 50);
  const fresh: T[] = [];
  const stale: T[] = [];
  const seen = new Set<string>();
  for (const m of slice) {
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    if (m.payload?.type !== 'call-signal') continue;
    if (m.payload.event === 'call-offer') {
      if (isOfferFresh(m.createdAt, nowMs, maxAgeMs)) fresh.push(m);
      else stale.push(m);
    } else {
      fresh.push(m);
    }
  }
  return { fresh, stale };
}

export class CallStateMachine {
  readonly selfNumber: string;
  readonly ringTimeoutMs: number;
  readonly pendingWindowMs: number;
  readonly iceBufferLimit: number;
  readonly maxAgeMs: number;
  active: ActiveCall | null = null;
  processedMessageIds = new Set<string>();
  processedOrder: string[] = [];
  earlyIce = new Map<string, Map<string, unknown[]>>();

  constructor(options: StateMachineOptions) {
    this.selfNumber = normalizeNumber(options.selfNumber);
    this.ringTimeoutMs = options.ringTimeoutMs ?? 45000;
    this.pendingWindowMs = options.pendingWindowMs ?? 60000;
    this.iceBufferLimit = options.iceBufferLimit ?? 100;
    this.maxAgeMs = options.maxAgeMs ?? 45000;
  }

  private markMessage(id?: string): void {
    if (!id) return;
    if (this.processedMessageIds.has(id)) return;
    this.processedMessageIds.add(id);
    this.processedOrder.push(id);
    while (this.processedOrder.length > 1000) {
      const old = this.processedOrder.shift();
      if (old) this.processedMessageIds.delete(old);
    }
  }

  private pushEarlyIce(callId: string, peer: string, candidate: unknown): void {
    let perPeer = this.earlyIce.get(callId);
    if (!perPeer) {
      perPeer = new Map();
      this.earlyIce.set(callId, perPeer);
    }
    const arr = perPeer.get(peer) ?? [];
    if (arr.length < this.iceBufferLimit) arr.push(candidate);
    perPeer.set(peer, arr);
  }

  handleIce(sender: string, data: CallSignalData): CallAction {
    const callId = data.callId;
    const peer = normalizeNumber(sender);
    if (!callId) return { action: 'ignored', reason: 'missing-call-id' };
    if (!data.candidate) return { action: 'ignored', reason: 'missing-candidate' };
    if (this.active && this.active.callId === callId) {
      const entry = this.active.peers.get(peer);
      if (!entry) {
        this.pushEarlyIce(callId, peer, data.candidate);
        return { action: 'early-ice', callId, peer };
      }
      if (entry.status === 'offering' || entry.status === 'connecting' || entry.status === 'incoming') {
        const arr = this.active.earlyIce.get(peer) ?? [];
        if (arr.length < this.iceBufferLimit) arr.push(data.candidate);
        this.active.earlyIce.set(peer, arr);
        return { action: 'early-ice', callId, peer };
      }
      return { action: 'ice', callId, peer, candidate: data.candidate };
    }
    this.pushEarlyIce(callId, peer, data.candidate);
    return { action: 'early-ice', callId, peer };
  }

  drainEarlyIce(callId: string, peer: string): unknown[] {
    const callIce = this.active && this.active.callId === callId ? this.active.earlyIce : undefined;
    const fromActive = callIce?.get(peer) ?? [];
    callIce?.delete(peer);
    const grouped = this.earlyIce.get(callId);
    const fromGlobal = grouped?.get(peer) ?? [];
    grouped?.delete(peer);
    if (grouped && grouped.size === 0) this.earlyIce.delete(callId);
    return [...fromGlobal, ...fromActive];
  }

  startOutgoing(opts: {
    callId: string;
    callType: 'audio' | 'video';
    targets: string[];
    peerNumber?: string;
    groupId?: string;
    groupName?: string;
    members?: string[];
  }): ActiveCall | null {
    if (this.active) return null;
    const members = opts.members ?? opts.targets;
    const peers = new Map<string, CallPeerEntry>();
    for (const t of opts.targets) {
      peers.set(normalizeNumber(t), { number: normalizeNumber(t), status: 'offering', offers: [] });
    }
    const active: ActiveCall = {
      callId: opts.callId,
      callType: opts.callType,
      peer: normalizeNumber(opts.peerNumber ?? opts.targets[0] ?? ''),
      isGroup: !!opts.groupId || opts.targets.length > 1,
      groupId: opts.groupId,
      groupName: opts.groupName,
      members: members.map(normalizeNumber),
      isInitiator: true,
      phase: 'connecting',
      createdAt: Date.now(),
      peers,
      earlyIce: new Map()
    };
    this.active = active;
    return active;
  }

  handleOffer(offer: OfferInput, nowMs = Date.now()): CallAction {
    const { sender, data, messageId } = offer;
    const peer = normalizeNumber(sender);
    const callId = data.callId;
    if (!peer || !callId || !data.sdp) return { action: 'ignored', reason: 'invalid-offer' };
    if (messageId && this.processedMessageIds.has(messageId)) return { action: 'ignored', reason: 'duplicate-message' };
    if (!isOfferFresh(offer.createdAt, nowMs, this.maxAgeMs)) {
      this.markMessage(messageId);
      return { action: 'stale', messageId };
    }
    const isGroupOffer = !!data.groupId;
    if (this.active) {
      if (this.active.callId === callId) {
        if (this.active.isGroup || isGroupOffer) {
          const existing = this.active.peers.get(peer);
          if (existing) {
            if (JSON.stringify(existing.sdp) === JSON.stringify(data.sdp)) {
              this.markMessage(messageId);
              return { action: 'ignored', reason: 'duplicate-offer' };
            }
            if (existing.status === 'active' || existing.status === 'connecting') {
              this.markMessage(messageId);
              return { action: 'ignored', reason: 'already-connected' };
            }
            existing.offers.push({ sdp: data.sdp, messageId });
            existing.sdp = existing.sdp ?? data.sdp;
            existing.status = 'incoming';
            this.markMessage(messageId);
            return { action: 'group-peer', callId, peer };
          }
          this.active.peers.set(peer, {
            number: peer,
            status: 'incoming',
            sdp: data.sdp,
            offers: [{ sdp: data.sdp, messageId }]
          });
          if (!this.active.members.includes(peer)) this.active.members.push(peer);
          if (data.members) {
            for (const m of data.members) {
              if (!this.active.members.includes(normalizeNumber(m))) this.active.members.push(normalizeNumber(m));
            }
          }
          this.markMessage(messageId);
          return { action: 'group-peer', callId, peer };
        }
        this.markMessage(messageId);
        return { action: 'ignored', reason: 'duplicate-offer' };
      }
      this.markMessage(messageId);
      return { action: 'busy', callId, peer };
    }

    const members = isGroupOffer
      ? [...new Set([...(data.members ?? []).map(normalizeNumber), this.selfNumber, peer])]
      : [this.selfNumber, peer];
    const peers = new Map<string, CallPeerEntry>();
    peers.set(peer, { number: peer, status: 'incoming', sdp: data.sdp, offers: [{ sdp: data.sdp, messageId }] });
    const active: ActiveCall = {
      callId,
      callType: data.callType === 'video' ? 'video' : 'audio',
      peer,
      isGroup: isGroupOffer,
      groupId: data.groupId,
      groupName: data.groupName,
      members: data.members ? members : [this.selfNumber, peer],
      isInitiator: false,
      phase: 'incoming',
      createdAt: nowMs,
      peers,
      earlyIce: new Map()
    };
    // Früh eingetroffene ICE-Kandidaten übernehmen
    const early = this.earlyIce.get(callId);
    if (early) {
      for (const [p, cands] of early.entries()) {
        active.earlyIce.set(p, [...cands]);
      }
      this.earlyIce.delete(callId);
    }
    this.active = active;
    this.markMessage(messageId);
    return { action: 'incoming', callId, peer };
  }

  handleAnswer(sender: string, data: CallSignalData): CallAction {
    const peer = normalizeNumber(sender);
    if (!this.active || !data.callId || this.active.callId !== data.callId) {
      return { action: 'ignored', reason: 'unknown-call' };
    }
    if (data.callId !== this.active.callId) return { action: 'ignored', reason: 'unknown-call' };
    const entry = this.active.peers.get(peer);
    if (!entry) return { action: 'ignored', reason: 'unknown-peer' };
    if (!data.sdp) return { action: 'ignored', reason: 'missing-sdp' };
    if (entry.status === 'active') return { action: 'ignored', reason: 'duplicate-answer' };
    entry.sdp = data.sdp;
    entry.status = 'active';
    this.active.phase = 'active';
    return { action: 'answer', callId: this.active.callId, peer };
  }

  markPeerActive(peer: string): void {
    if (!this.active) return;
    const entry = this.active.peers.get(normalizeNumber(peer));
    if (entry) entry.status = 'active';
  }

  acceptIncoming(): ActiveCall | null {
    if (!this.active) return null;
    this.active.phase = 'active';
    for (const entry of this.active.peers.values()) {
      if (entry.status === 'incoming') entry.status = 'connecting';
    }
    return this.active;
  }

  handleEnd(sender: string, data: CallSignalData): CallAction {
    const peer = normalizeNumber(sender);
    if (!this.active || !data.callId || this.active.callId !== data.callId) {
      return { action: 'ignored', reason: 'unknown-call' };
    }
    const entry = this.active.peers.get(peer);
    if (this.active.isGroup && entry) {
      entry.status = 'ended';
      this.active.peers.delete(peer);
      if (this.active.peers.size > 0) {
        return { action: 'peer-ended', callId: this.active.callId, peer, reason: data.reason };
      }
    }
    const callId = this.active.callId;
    this.active = null;
    return { action: 'ended', callId, reason: data.reason };
  }

  ringTimedOut(nowMs = Date.now()): boolean {
    return !!this.active && this.active.phase === 'incoming' && nowMs - this.active.createdAt >= this.ringTimeoutMs;
  }

  getPeerNumbers(): string[] {
    return this.active ? [...this.active.peers.keys()] : [];
  }

  /** Peers, an die ein Gruppen-Offer/Ring gehen soll (alle anderen Mitglieder) */
  getOtherMembers(): string[] {
    if (!this.active) return [];
    return this.active.members.filter((m) => m && m !== this.selfNumber && m !== this.active!.peer);
  }

  endActive(): ActiveCall | null {
    const old = this.active;
    this.active = null;
    return old;
  }
}

export function buildCallSignalPayload(params: {
  event: 'call-offer' | 'call-answer' | 'call-ice-candidate' | 'call-end';
  sender: string;
  recipient: string;
  data: CallSignalData;
}): { type: 'call-signal'; event: string; sender: string; recipient: string; data: CallSignalData } {
  return {
    type: 'call-signal',
    event: params.event,
    sender: params.sender,
    recipient: params.recipient,
    data: params.data
  };
}
