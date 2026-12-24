import { describe, expect, it } from 'vitest';
import {
  buildCallSignalPayload,
  CallStateMachine,
  filterPendingSignals,
  glareDecision,
  isOfferFresh,
  meshOfferTargets
} from '../../src/shared/calls/stateMachine';
import type { CallSignalData } from '../../src/shared/types';

function offerData(callId: string, extra: Partial<CallSignalData> = {}): CallSignalData {
  return { callId, callType: 'video', sdp: { type: 'offer', sdp: 'v=0' }, ...extra };
}

describe('Call-Zustandsmaschine', () => {
  it('Envelope mit call-signal und data baut Web-kompatibel', () => {
    const env = buildCallSignalPayload({
      event: 'call-offer',
      sender: '11111111',
      recipient: '22222222',
      data: { callId: 'c1', callType: 'audio', sdp: { type: 'offer' } }
    });
    expect(env.type).toBe('call-signal');
    expect(env.event).toBe('call-offer');
    expect(JSON.parse(JSON.stringify(env)).data.callId).toBe('c1');
  });

  it('erkennt frische Offers, lehnt alte und doppelte ab', () => {
    const now = 1_000_000;
    expect(isOfferFresh(now - 44000, now)).toBe(true);
    expect(isOfferFresh(now - 45001, now)).toBe(false);
    const m = new CallStateMachine({ selfNumber: '22222222' });
    const action = m.handleOffer({ messageId: 'm1', sender: '11111111', createdAt: now - 1000, data: offerData('c1') }, now);
    expect(action.action).toBe('incoming');
    // Duplikat gleicher messageId
    const dup = m.handleOffer({ messageId: 'm1', sender: '11111111', createdAt: now - 1000, data: offerData('c1') }, now);
    expect(dup.action).toBe('ignored');
    // zweiter Anruf anderer callId → busy
    const busy = m.handleOffer({ messageId: 'm2', sender: '33333333', createdAt: now - 1000, data: offerData('c2') }, now);
    expect(busy.action).toBe('busy');
    expect(m.active?.callId).toBe('c1');
  });

  it('verwirft veraltete Offers (älter als 45 s)', () => {
    const now = 2_000_000;
    const m = new CallStateMachine({ selfNumber: '22222222' });
    const res = m.handleOffer({ messageId: 'old', sender: '11111111', createdAt: now - 50000, data: offerData('c-old') }, now);
    expect(res.action).toBe('stale');
    expect(m.active).toBeNull();
  });

  it('Puffert ICE-Kandidaten vor Offer/Remote-Description und gibt sie beim Drain zurück', () => {
    const m = new CallStateMachine({ selfNumber: '22222222' });
    const ice = m.handleIce('11111111', { callId: 'c1', candidate: { candidate: 'cand-1' } });
    expect(ice.action).toBe('early-ice');
    m.handleIce('11111111', { callId: 'c1', candidate: { candidate: 'cand-2' } });
    // Offer kommt an
    m.handleOffer({ messageId: 'm1', sender: '11111111', createdAt: Date.now(), data: offerData('c1') });
    const drained = m.drainEarlyIce('c1', '11111111');
    expect(drained).toHaveLength(2);
    expect((drained[0] as { candidate: string }).candidate).toBe('cand-1');
    expect(m.drainEarlyIce('c1', '11111111')).toHaveLength(0);
  });

  it('begrenzt ICE-Puffer auf 100 Kandidaten', () => {
    const m = new CallStateMachine({ selfNumber: '22222222', iceBufferLimit: 100 });
    for (let i = 0; i < 150; i++) m.handleIce('11111111', { callId: 'c', candidate: { i } });
    m.startOutgoing({ callId: 'c', callType: 'audio', targets: ['11111111'] });
    const drained = m.drainEarlyIce('c', '11111111');
    expect(drained).toHaveLength(100);
  });

  it('Answer setzt Peer aktiv, End in Gruppe entfernt nur den Peer', () => {
    const m = new CallStateMachine({ selfNumber: '22222222' });
    m.handleOffer({ messageId: 'm1', sender: '11111111', createdAt: Date.now(), data: offerData('g1', { groupId: 'grp-1', members: ['11111111', '22222222', '33333333'] }) });
    const accept = m.acceptIncoming();
    expect(accept?.isGroup).toBe(true);
    // weiteres Peer-Offer derselben Gruppe
    const peerAction = m.handleOffer({ messageId: 'm2', sender: '33333333', createdAt: Date.now(), data: offerData('g1', { groupId: 'grp-1' }) });
    expect(peerAction.action).toBe('group-peer');
    const answer = m.handleAnswer('33333333', { callId: 'g1', sdp: { type: 'answer' } });
    expect(answer.action).toBe('answer');
    expect(m.getPeerNumbers().sort()).toEqual(['11111111', '33333333']);
    const endOne = m.handleEnd('11111111', { callId: 'g1', reason: 'hangup' });
    expect(endOne.action).toBe('peer-ended');
    expect(m.getPeerNumbers()).toEqual(['33333333']);
    const endLast = m.handleEnd('33333333', { callId: 'g1', reason: 'hangup' });
    expect(endLast.action).toBe('ended');
    expect(m.active).toBeNull();
  });

  it('Mesh-Regeln: Initiator bietet allen an, andere nur höheren Nummern außer Initiator', () => {
    expect(meshOfferTargets('10000000', null, ['10000000', '20000000', '30000000']).sort()).toEqual(['20000000', '30000000']);
    expect(meshOfferTargets('20000000', '10000000', ['10000000', '20000000', '30000000', '40000000']).sort()).toEqual(['30000000', '40000000']);
    expect(meshOfferTargets('40000000', '10000000', ['10000000', '20000000', '30000000', '40000000'])).toEqual([]);
    expect(meshOfferTargets('10000000', '10000000', ['10000000', '20000000', '30000000']).sort()).toEqual(['20000000', '30000000']);
  });

  it('Glare-Tie-Break: kleinere Nummer bleibt Offerer', () => {
    expect(glareDecision('20000000', '10000000')).toBe('drop-own-and-answer');
    expect(glareDecision('10000000', '90000000')).toBe('ignore-incoming');
    expect(glareDecision('10000000', '10000000')).toBe('ignore-incoming');
    expect(glareDecision('90000000', '10000000')).toBe('drop-own-and-answer');
  });

  it('Ring-Timeout nach 45 s nur im incoming-Zustand', () => {
    const m = new CallStateMachine({ selfNumber: '22222222', ringTimeoutMs: 45000 });
    const now = 10_000_000;
    m.handleOffer({ messageId: 'm1', sender: '11111111', createdAt: now, data: offerData('c1') }, now);
    expect(m.ringTimedOut(now + 44999)).toBe(false);
    expect(m.ringTimedOut(now + 45000)).toBe(true);
    m.acceptIncoming();
    expect(m.ringTimedOut(now + 99999)).toBe(false);
  });

  it('Pending-Filter: max. 50, nur call-signal, alte Offers als stale', () => {
    const now = 5_000_000;
    const msgs = Array.from({ length: 60 }, (_, i) => ({
      id: `id-${i}`,
      createdAt: now - (i === 0 ? 60000 : 1000),
      payload: { type: i % 2 === 0 ? 'call-signal' : 'text', event: 'call-offer' }
    }));
    const { fresh, stale } = filterPendingSignals(msgs, now);
    expect(stale.map((m) => m.id)).toEqual(['id-0']);
    expect(fresh.every((m) => m.payload.type === 'call-signal')).toBe(true);
    expect(fresh.length + stale.length).toBeLessThanOrEqual(50);
  });
});
