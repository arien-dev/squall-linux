import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CallEventMessage, CallInit } from '../../shared/protocol';
import type { IceConfig } from '../../shared/types';
import { glareDecision, meshOfferTargets } from '../../shared/calls/stateMachine';
import { Icon } from '../components/ui';

const DEFAULT_ICE_CONFIG: IceConfig = { iceServers: [], iceTransportPolicy: 'all', relayRecommended: false };
const ICE_REFRESH_MS = 5 * 60 * 1000;

interface VoiceMaskGraph {
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  low: BiquadFilterNode;
  high: BiquadFilterNode;
  peak: BiquadFilterNode;
  dest: MediaStreamAudioDestinationNode;
  bypass: GainNode;
  masked: boolean;
}

function createVoiceMask(stream: MediaStream): VoiceMaskGraph | null {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const audioOnly = new MediaStream(stream.getAudioTracks());
    const source = ctx.createMediaStreamSource(audioOnly);
    const low = ctx.createBiquadFilter();
    low.type = 'lowshelf';
    low.frequency.value = 350;
    low.gain.value = 14;
    const high = ctx.createBiquadFilter();
    high.type = 'highpass';
    high.frequency.value = 120;
    high.Q.value = 0.707;
    const peak = ctx.createBiquadFilter();
    peak.type = 'peaking';
    peak.frequency.value = 800;
    peak.Q.value = 3;
    peak.gain.value = 10;
    source.connect(low);
    low.connect(high);
    high.connect(peak);
    const bypass = ctx.createGain();
    bypass.gain.value = 1;
    const dest = ctx.createMediaStreamDestination();
    peak.connect(dest);
    bypass.connect(dest);
    source.connect(bypass);
    return { ctx, source, low, high, peak, dest, bypass, masked: false };
  } catch {
    return null;
  }
}

function setVoiceMaskEnabled(graph: VoiceMaskGraph, enabled: boolean): void {
  try {
    graph.source.disconnect();
    if (enabled) {
      graph.source.connect(graph.low);
    } else {
      graph.source.connect(graph.bypass);
    }
    graph.masked = enabled;
    void graph.ctx.resume().catch(() => {});
  } catch {
    // ignore
  }
}

function destroyVoiceMask(graph: VoiceMaskGraph | null): void {
  if (!graph) return;
  try {
    graph.source.disconnect();
    graph.ctx.close().catch(() => {});
  } catch {
    // ignore
  }
}

function RemoteMedia({ stream, video, name, muted }: { stream: MediaStream | null; video: boolean; name: string; muted?: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (video && videoRef.current) {
      videoRef.current.srcObject = stream;
      void videoRef.current.play().catch(() => {});
    }
    if (!video && audioRef.current) {
      audioRef.current.srcObject = stream;
      void audioRef.current.play().catch(() => {});
    }
  }, [stream, video]);
  if (!stream) {
    return (
      <div className="call-tile empty">
        <div className="call-avatar-pulse"><span className="call-avatar">{name.slice(0, 2).toUpperCase()}</span></div>
        <span className="call-peer-name">{name}</span>
      </div>
    );
  }
  if (video) {
    return (
      <div className="call-tile">
        <video ref={videoRef} autoPlay playsInline muted={muted} className="call-video" />
        <span className="call-tile-label">{name}</span>
      </div>
    );
  }
  return (
    <div className="call-tile audio-tile">
      <audio ref={audioRef} autoPlay muted={muted} />
      <div className="call-avatar-pulse"><span className="call-avatar">{name.slice(0, 2).toUpperCase()}</span></div>
      <span className="call-peer-name">{name}</span>
    </div>
  );
}

export function CallApp() {
  const [init, setInit] = useState<CallInit | null>(null);
  const [phase, setPhase] = useState<'loading' | 'incoming' | 'outgoing' | 'connecting' | 'active' | 'ended'>('loading');
  const [elapsed, setElapsed] = useState(0);
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  const [voiceMask, setVoiceMask] = useState(false);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [peerNames, setPeerNames] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [statusText, setStatusText] = useState('');
  const [ringLeft, setRingLeft] = useState(45);

  const initRef = useRef<CallInit | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const localStreamRef = useRef<MediaStream | null>(null);
  const maskRef = useRef<VoiceMaskGraph | null>(null);
  const pcsRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const pendingCandidatesRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const queuedOffersRef = useRef<Map<string, unknown>>(new Map());
  const makingOfferRef = useRef<Set<string>>(new Set());
  const iceConfigRef = useRef<IceConfig>(DEFAULT_ICE_CONFIG);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const ringTimerRef = useRef<number | null>(null);
  const startedAtRef = useRef<number | null>(null);
  const endedRef = useRef(false);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [hasLocalVideo, setHasLocalVideo] = useState(false);

  const selfNumber = init?.call.selfNumber || '';
  const callType = init?.call.callType || 'audio';
  const isVideo = callType === 'video';
  const isGroup = !!init?.call.isGroup;
  const call = init?.call;

  const stopRingtone = useCallback(() => {
    if (ringTimerRef.current) { window.clearInterval(ringTimerRef.current); ringTimerRef.current = null; }
    try { void audioCtxRef.current?.close(); } catch { /* ignore */ }
    audioCtxRef.current = null;
  }, []);

  const startRingtone = useCallback(() => {
    if (ringTimerRef.current) return;
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      void ctx.resume().catch(() => {});
      const playTone = () => {
        try {
          const now = ctx.currentTime;
          for (const [freq, start, dur] of [[740, 0, 0.28], [880, 0.34, 0.28], [740, 1.1, 0.22]] as const) {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.value = freq;
            gain.gain.setValueAtTime(0, now + start);
            gain.gain.linearRampToValueAtTime(0.12, now + start + 0.03);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + start);
            osc.stop(now + start + dur + 0.02);
          }
        } catch { /* ignore */ }
      };
      playTone();
      ringTimerRef.current = window.setInterval(playTone, 2200);
    } catch { /* ignore */ }
  }, []);

  const getOutgoingTracks = useCallback((): MediaStreamTrack[] => {
    const stream = localStreamRef.current;
    if (!stream) return [];
    const mask = maskRef.current;
    const audioTrack = mask ? mask.dest.stream.getAudioTracks()[0] : stream.getAudioTracks()[0];
    const tracks: MediaStreamTrack[] = [];
    if (audioTrack) tracks.push(audioTrack);
    if (isVideo) {
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) tracks.push(videoTrack);
    }
    return tracks;
  }, [isVideo]);

  const flushCandidates = useCallback(async (peer: string, pc: RTCPeerConnection) => {
    const list = pendingCandidatesRef.current.get(peer);
    if (!list || list.length === 0) return;
    pendingCandidatesRef.current.delete(peer);
    for (const c of list) {
      try { await pc.addIceCandidate(c); } catch { /* ignore */ }
    }
  }, []);

  const closePeer = useCallback((peer: string) => {
    const pc = pcsRef.current.get(peer);
    if (pc) {
      try { pc.onicecandidate = null; pc.ontrack = null; pc.onconnectionstatechange = null; pc.close(); } catch { /* ignore */ }
      pcsRef.current.delete(peer);
    }
    pendingCandidatesRef.current.delete(peer);
    makingOfferRef.current.delete(peer);
    setRemoteStreams((prev) => {
      if (!(peer in prev)) return prev;
      const next = { ...prev };
      delete next[peer];
      return next;
    });
  }, []);

  const refreshIce = useCallback(async (): Promise<IceConfig> => {
    try {
      const bridge = (window as unknown as { squallCall?: { getIceConfig?: () => Promise<IceConfig> } }).squallCall;
      if (typeof bridge?.getIceConfig !== 'function') return iceConfigRef.current;
      const cfg = await bridge.getIceConfig();
      if (cfg && Array.isArray(cfg.iceServers)) {
        iceConfigRef.current = {
          iceServers: cfg.iceServers,
          iceTransportPolicy: cfg.relayRecommended ? 'relay' : cfg.iceTransportPolicy === 'relay' ? 'relay' : 'all',
          relayRecommended: !!cfg.relayRecommended
        };
      }
    } catch {
      // letzte bekannte ICE-Konfiguration weiterverwenden
    }
    return iceConfigRef.current;
  }, []);

  const createPeer = useCallback((peer: string): RTCPeerConnection => {
    const existing = pcsRef.current.get(peer);
    if (existing) return existing;
    const ice = iceConfigRef.current;
    const pc = new RTCPeerConnection({
      iceServers: ice.iceServers as RTCIceServer[],
      iceTransportPolicy: ice.relayRecommended ? 'relay' : ice.iceTransportPolicy
    });
    pcsRef.current.set(peer, pc);
    for (const track of getOutgoingTracks()) {
      try { pc.addTrack(track, localStreamRef.current || new MediaStream([track])); } catch { /* ignore */ }
    }
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        void window.squallCall.sendIce(peer, e.candidate.toJSON()).catch(() => {});
      }
    };
    pc.ontrack = (e) => {
      const remote = e.streams[0] || new MediaStream([e.track]);
      setRemoteStreams((prev) => ({ ...prev, [peer]: remote }));
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === 'connected') {
        setStatusText('');
      } else if (state === 'failed') {
        setError(`Verbindung zu ${peerNames[peer] || peer} fehlgeschlagen.`);
      }
    };
    return pc;
  }, [getOutgoingTracks, peerNames]);

  const finishCall = useCallback(async (reason: string, sendEnd = true) => {
    if (endedRef.current) return;
    endedRef.current = true;
    stopRingtone();
    if (sendEnd) {
      try { await window.squallCall.sendEnd(null, reason, true); } catch { /* ignore */ }
    }
    for (const [peer] of pcsRef.current) closePeer(peer);
    try { localStreamRef.current?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    destroyVoiceMask(maskRef.current);
    maskRef.current = null;
    try { await window.squallCall.finish(reason); } catch { /* ignore */ }
    setPhase('ended');
  }, [closePeer, stopRingtone]);

  const startLocalMedia = useCallback(async (): Promise<boolean> => {
    if (localStreamRef.current) return true;
    try {
      const constraints: MediaStreamConstraints = {
        audio: true,
        video: isVideo ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' } : false
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      localStreamRef.current = stream;
      setLocalStream(stream);
      setHasLocalVideo(stream.getVideoTracks().length > 0);
      const graph = createVoiceMask(stream);
      if (graph) {
        maskRef.current = graph;
        setVoiceMaskEnabled(graph, voiceMask);
      }
      return true;
    } catch (e) {
      const name = (e as { name?: string })?.name;
      let msg = 'Mikrofon/Kamera konnte nicht gestartet werden.';
      if (name === 'NotAllowedError') msg = 'Berechtigung für Mikrofon/Kamera verweigert.';
      else if (name === 'NotFoundError') msg = 'Kein Mikrofon/Kamera-Gerät gefunden.';
      else if (name === 'NotReadableError') msg = 'Mikrofon/Kamera ist belegt.';
      setError(msg);
      return false;
    }
  }, [isVideo, voiceMask]);

  const offerToPeer = useCallback(async (peer: string) => {
    await window.squallCall; // no-op guard
    const pc = createPeer(peer);
    try {
      makingOfferRef.current.add(peer);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await window.squallCall.sendOffer(peer, pc.localDescription?.toJSON() ?? offer);
    } catch {
      setError('Anruf-Angebot konnte nicht erstellt werden.');
    } finally {
      makingOfferRef.current.delete(peer);
    }
  }, [createPeer]);

  const answerPeer = useCallback(async (peer: string, sdp: unknown) => {
    const pc = createPeer(peer);
    try {
      await pc.setRemoteDescription(sdp as RTCSessionDescriptionInit);
      await flushCandidates(peer, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await window.squallCall.sendAnswer(peer, pc.localDescription?.toJSON() ?? answer);
    } catch {
      setError('Antwort konnte nicht erstellt werden.');
    }
  }, [createPeer, flushCandidates]);

  const handleOffer = useCallback(async (peer: string, sdp: unknown) => {
    const existing = pcsRef.current.get(peer);
    if (existing && (makingOfferRef.current.has(peer) || existing.signalingState === 'have-local-offer')) {
      const decision = glareDecision(selfNumber, peer);
      if (decision === 'ignore-incoming') return;
      closePeer(peer);
    } else if (existing && existing.signalingState === 'stable' && existing.remoteDescription) {
      // bereits verbunden → doppelte Offers ignorieren
      return;
    }
    await answerPeer(peer, sdp);
    const firstAnswer = !startedAtRef.current;
    if (firstAnswer) {
      startedAtRef.current = Date.now();
      setPhase('active');
      stopRingtone();
    }
    void window.squallCall.finish; // keep reference
  }, [answerPeer, closePeer, selfNumber, stopRingtone]);

  const acceptCall = useCallback(async () => {
    const current = initRef.current;
    if (!current) return;
    setError('');
    stopRingtone();
    if (current.compactIncoming) {
      try { await window.squallCall.expand(); } catch { /* ignore */ }
    }
    await refreshIce();
    const ok = await startLocalMedia();
    if (!ok) {
      await finishCall('answer_failed');
      return;
    }
    startedAtRef.current = Date.now();
    setPhase('active');
    const offers = new Map(queuedOffersRef.current);
    queuedOffersRef.current.clear();
    for (const [peer, sdp] of offers) {
      await answerPeer(peer, sdp);
    }
    if (current.call.isGroup) {
      const initiator = current.call.peerNumber;
      const targets = meshOfferTargets(selfNumber, initiator, current.call.members).filter((p) => !offers.has(p));
      for (const peer of targets) {
        await offerToPeer(peer);
        setPeerNames((prev) => ({ ...prev, [peer]: current.names[peer] || peer }));
      }
    }
  }, [answerPeer, finishCall, offerToPeer, refreshIce, selfNumber, startLocalMedia, stopRingtone]);

  const declineCall = useCallback(async () => {
    if (phaseRef.current === 'incoming') await finishCall('declined');
    else await finishCall('hangup');
  }, [finishCall]);

  const startOutgoing = useCallback(async (current: CallInit) => {
    setPhase('outgoing');
    await refreshIce();
    const ok = await startLocalMedia();
    if (!ok) {
      await finishCall('connection_failed');
      return;
    }
    const targets = current.call.isGroup
      ? current.call.members.filter((m) => m && m !== selfNumber)
      : [current.call.peerNumber];
    for (const peer of targets) {
      setPeerNames((prev) => ({ ...prev, [peer]: current.names[peer] || peer }));
      await offerToPeer(peer);
    }
  }, [finishCall, offerToPeer, refreshIce, selfNumber, startLocalMedia]);

  // init
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const loaded = await window.squallCall.getInit();
        if (!active || !loaded) { setError('Kein aktiver Anruf.'); setPhase('ended'); return; }
        setInit(loaded);
        initRef.current = loaded;
        setPeerNames(loaded.names || {});
        if (loaded.ice && Array.isArray(loaded.ice.iceServers)) {
          iceConfigRef.current = {
            iceServers: loaded.ice.iceServers,
            iceTransportPolicy: loaded.ice.relayRecommended ? 'relay' : loaded.ice.iceTransportPolicy,
            relayRecommended: !!loaded.ice.relayRecommended
          };
        }
        void refreshIce();
        if (loaded.call.phase === 'incoming') {
          setPhase('incoming');
          for (const q of loaded.queuedOffers || []) queuedOffersRef.current.set(q.peer, q.sdp);
          startRingtone();
        } else if (loaded.call.phase === 'outgoing') {
          setPhase('outgoing');
          startRingtone();
          void startOutgoing(loaded);
        } else {
          setPhase('active');
        }
      } catch {
        setError('Anruf konnte nicht geladen werden.');
        setPhase('ended');
      }
    })();
    return () => { active = false; };
  }, []);

  // ICE-Zugangsdaten regelmäßig erneuern (alle 5 Minuten)
  useEffect(() => {
    const id = window.setInterval(() => { void refreshIce(); }, ICE_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [refreshIce]);

  // signals from main
  useEffect(() => {
    const off = window.squallCall.onEvent((event: CallEventMessage) => {
      if (!event) return;
      if (event.type === 'signal' && event.from) {
        const peer = event.from;
        const data = event.data || {};
        if (event.event === 'call-offer') {
          const sdp = data.sdp;
          if (!sdp) return;
          if (phaseRef.current === 'incoming') {
            queuedOffersRef.current.set(peer, sdp);
            return;
          }
          if (!localStreamRef.current) {
            queuedOffersRef.current.set(peer, sdp);
            return;
          }
          void handleOffer(peer, sdp);
        } else if (event.event === 'call-answer') {
          const pc = pcsRef.current.get(peer) || createPeer(peer);
          const sdp = data.sdp;
          if (!sdp) return;
          void (async () => {
            try {
              if (pc.signalingState === 'have-local-offer') {
                await pc.setRemoteDescription(sdp as RTCSessionDescriptionInit);
                await flushCandidates(peer, pc);
              }
              if (!startedAtRef.current) {
                startedAtRef.current = Date.now();
                setPhase('active');
                setStatusText('');
                stopRingtone();
              }
            } catch {
              setError('Antwort konnte nicht verarbeitet werden.');
            }
          })();
        } else if (event.event === 'call-ice-candidate') {
          const candidate = data.candidate as RTCIceCandidateInit | undefined;
          if (!candidate) return;
          const pc = pcsRef.current.get(peer);
          if (pc && pc.remoteDescription && pc.remoteDescription.type) {
            void pc.addIceCandidate(candidate).catch(() => {});
          } else {
            const list = pendingCandidatesRef.current.get(peer) || [];
            if (list.length < 100) list.push(candidate);
            pendingCandidatesRef.current.set(peer, list);
          }
        } else if (event.event === 'call-end') {
          closePeer(peer);
          if (!isGroup) {
            stopRingtone();
            setPhase('ended');
          } else {
            setRemoteStreams((prev) => {
              if (Object.keys(prev).length === 0) setStatusText('Alle Teilnehmer haben den Anruf beendet.');
              return prev;
            });
          }
        }
        return;
      }
      if (event.type === 'closed') {
        stopRingtone();
        setPhase('ended');
      }
    });
    return off;
  }, [closePeer, createPeer, flushCandidates, handleOffer, isGroup, stopRingtone]);

  // timer for elapsed + ring countdown
  useEffect(() => {
    const t = window.setInterval(() => {
      if (startedAtRef.current) setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
      if (phaseRef.current === 'incoming' || phaseRef.current === 'outgoing') {
        setRingLeft((v) => Math.max(0, v - 1));
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, []);

  // local video binding
  useEffect(() => {
    if (localVideoRef.current && localStream) {
      localVideoRef.current.srcObject = localStream;
      void localVideoRef.current.play().catch(() => {});
    }
  }, [localStream, isVideo]);

  // keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const p = phaseRef.current;
        if (p === 'incoming') { void declineCall(); }
        else if (p === 'active' || p === 'outgoing' || p === 'connecting') {
          if (window.confirm('Anruf wirklich beenden?')) void finishCall('hangup');
        }
      } else if (e.key.toLowerCase() === 'm') {
        setMuted((m) => {
          const next = !m;
          localStreamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [declineCall, finishCall]);

  // cleanup on unmount
  useEffect(() => {
    return () => {
      stopRingtone();
      for (const [, pc] of pcsRef.current) { try { pc.close(); } catch { /* ignore */ } }
      pcsRef.current.clear();
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      destroyVoiceMask(maskRef.current);
      maskRef.current = null;
    };
  }, [stopRingtone]);

  const toggleMute = () => {
    const next = !muted;
    localStreamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
    setMuted(next);
  };

  const toggleCamera = () => {
    const next = !cameraOff;
    localStreamRef.current?.getVideoTracks().forEach((t) => { t.enabled = !next; });
    setCameraOff(next);
  };

  const toggleVoiceMask = () => {
    const next = !voiceMask;
    setVoiceMask(next);
    if (maskRef.current) setVoiceMaskEnabled(maskRef.current, next);
  };

  const formatTimer = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

  const otherMembers = useMemo(() => {
    if (!call) return [];
    if (call.isGroup) {
      const known = new Set([...Object.keys(peerNames), ...Object.keys(remoteStreams), ...Array.from(pcsRef.current.keys())]);
      return Array.from(known).filter((p) => p && p !== selfNumber && p !== call.peerNumber ? true : p !== selfNumber);
    }
    return [call.peerNumber];
  }, [call, peerNames, remoteStreams, selfNumber]);

  if (phase === 'loading') {
    return <div className="call-screen"><div className="spinner" /></div>;
  }
  if (phase === 'ended') {
    return (
      <div className="call-screen">
        <div className="call-center card-dark">
          <Icon name="phone" size={32} />
          <h2>{error || 'Anruf beendet'}</h2>
          <button className="btn primary" onClick={() => window.close()}>Schließen</button>
        </div>
      </div>
    );
  }
  if (!call || !init) return null;

  if (phase === 'incoming' && init.compactIncoming) {
    return (
      <div className="call-compact">
        <div className="call-compact-top">
          <span className="call-compact-badge"><Icon name="lock" size={11} /> E2E</span>
          <span className="call-compact-type"><Icon name={isVideo ? 'video' : 'phone'} size={13} /> {isGroup ? 'Gruppe' : isVideo ? 'Video' : 'Anruf'}</span>
        </div>
        <div className="call-compact-body">
          <span className="call-compact-avatar">{call.peerName.slice(0, 2).toUpperCase()}</span>
          <div className="call-compact-text">
            <span className="call-compact-label">{isGroup ? 'Gruppenanruf in' : 'Anruf von'}</span>
            <strong className="call-compact-name">{call.peerName}</strong>
            <span className="call-compact-ring">{ringLeft} s</span>
          </div>
        </div>
        <div className="call-compact-actions">
          <button className="call-compact-btn decline" onClick={() => void declineCall()} aria-label="Ablehnen">
            <span className="call-compact-icon"><Icon name="phone" size={20} /></span>
            <span>Ablehnen</span>
          </button>
          <button className="call-compact-btn accept" onClick={() => void acceptCall()} aria-label="Annehmen">
            <span className="call-compact-icon"><Icon name="phone" size={20} /></span>
            <span>Annehmen</span>
          </button>
        </div>
      </div>
    );
  }

  const groupTiles = isGroup ? otherMembers.filter((p) => p !== selfNumber) : [];
  const showGrid = isGroup;

  return (
    <div className="call-screen">
      <div className="call-top">
        <span className="call-secure-badge"><Icon name="lock" size={14} /> Ende-zu-Ende verschlüsselt</span>
        <span className="call-type">{isGroup ? `Gruppenanruf${call.groupName ? ` · ${call.groupName}` : ''}` : isVideo ? 'Videoanruf' : 'Sprachanruf'}</span>
      </div>
      {error && <div className="call-error" role="alert">{error}</div>}
      {showGrid ? (
        <div className="call-grid">
          {groupTiles.map((peer) => (
            <RemoteMedia key={peer} stream={remoteStreams[peer] || null} video={isVideo} name={peerNames[peer] || peer} />
          ))}
          {hasLocalVideo && (
            <div className="call-tile self-tile">
              <video ref={localVideoRef} autoPlay playsInline muted className="call-video mirror" />
              <span className="call-tile-label">Du{cameraOff ? ' (Kamera aus)' : ''}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="call-main">
          {isVideo && remoteStreams[call.peerNumber] ? (
            <RemoteMedia stream={remoteStreams[call.peerNumber] || null} video={true} name={call.peerName} />
          ) : (
            <div className="call-center">
              <div className="call-avatar-pulse big">
                <span className="call-avatar big">{call.peerName.slice(0, 2).toUpperCase()}</span>
              </div>
              <h2 className="call-name">{call.peerName}</h2>
            </div>
          )}
          {isVideo && remoteStreams[call.peerNumber] && <audio autoPlay ref={(el) => { if (el && remoteStreams[call.peerNumber]) el.srcObject = remoteStreams[call.peerNumber]!; }} />}
          {isVideo && hasLocalVideo && (
            <div className="call-self-preview">
              <video ref={localVideoRef} autoPlay playsInline muted className="call-video mirror" />
            </div>
          )}
          {!isVideo && remoteStreams[call.peerNumber] && (
            <audio autoPlay ref={(el) => { if (el && remoteStreams[call.peerNumber]) el.srcObject = remoteStreams[call.peerNumber]!; }} />
          )}
        </div>
      )}
      <div className="call-status">
        {phase === 'incoming' && <span>Eingehender Anruf …</span>}
        {phase === 'outgoing' && <span>Klingelt … (max. 45 s)</span>}
        {phase === 'connecting' && <span>Verbinde …</span>}
        {phase === 'active' && <span className="call-timer">{formatTimer(elapsed)}</span>}
        {(phase === 'incoming' || phase === 'outgoing') && <span className="muted small">{ringLeft} s</span>}
        {statusText && <span className="muted small">{statusText}</span>}
        <span className="voice-mask-badge">Voice Mask: {voiceMask ? 'AN' : 'AUS'}</span>
      </div>
      <div className="call-controls">
        {phase === 'incoming' ? (
          <>
            <button className="call-btn decline" onClick={() => void declineCall()} aria-label="Ablehnen"><Icon name="phone" size={26} /><span>Ablehnen</span></button>
            <button className="call-btn accept" onClick={() => void acceptCall()} aria-label="Annehmen"><Icon name="phone" size={26} /><span>Annehmen</span></button>
          </>
        ) : (
          <>
            <button className={`call-btn ${muted ? 'active' : ''}`} onClick={toggleMute} aria-label={muted ? 'Stumm aus' : 'Stumm'}><Icon name="mic" size={24} /><span>{muted ? 'Stumm' : 'Stumm'}</span></button>
            {isVideo && <button className={`call-btn ${cameraOff ? 'active' : ''}`} onClick={toggleCamera} aria-label="Kamera umschalten"><Icon name="video" size={24} /><span>{cameraOff ? 'Kamera an' : 'Kamera aus'}</span></button>}
            <button className={`call-btn ${voiceMask ? 'active mask' : ''}`} onClick={toggleVoiceMask} aria-label="Stimmverfremdung"><Icon name="mask" size={24} /><span>Stimme</span></button>
            <button className="call-btn hangup" onClick={() => void finishCall('hangup')} aria-label="Auflegen"><Icon name="phone" size={26} /><span>Auflegen</span></button>
          </>
        )}
      </div>
      <div className="call-hint muted small">Esc = {phase === 'incoming' ? 'Ablehnen' : 'Auflegen'} · M = Stumm</div>
    </div>
  );
}
