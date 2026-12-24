import WebSocket from 'ws';
import { deriveWsUrl } from '../api/client';

export type WsStatus = 'connected' | 'connecting' | 'disconnected';

export interface WsCallbacks {
  onEvent: (event: Record<string, unknown>) => void;
  onStatus: (status: WsStatus) => void;
  onUnauthorized: () => void;
}

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const PING_INTERVAL_MS = 25000;

export class RealtimeSocket {
  private baseUrl: string;
  private token: string | null = null;
  private ws: WebSocket | null = null;
  private callbacks: WsCallbacks | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private manuallyClosed = true;
  private unauthorized = false;
  status: WsStatus = 'disconnected';

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  private setStatus(status: WsStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.callbacks?.onStatus(status);
  }

  connect(token: string, callbacks: WsCallbacks): void {
    this.disconnect();
    this.token = token;
    this.callbacks = callbacks;
    this.manuallyClosed = false;
    this.unauthorized = false;
    this.attempt = 0;
    this.open();
  }

  private open(): void {
    if (this.manuallyClosed || !this.token || !this.callbacks) return;
    this.setStatus('connecting');
    const wsUrl = deriveWsUrl(this.baseUrl);
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${this.token}` } });
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.on('open', () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.setStatus('connected');
      this.startPing();
    });
    ws.on('message', (raw) => {
      if (this.ws !== ws) return;
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const data = JSON.parse(text) as Record<string, unknown>;
        if (data && typeof data === 'object') this.callbacks?.onEvent(data);
      } catch {
        // ungültige Nachricht ignorieren
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) {
        this.unauthorized = true;
        this.manuallyClosed = true;
        this.stopTimers();
        this.ws = null;
        this.setStatus('disconnected');
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        this.callbacks?.onUnauthorized();
      }
    });
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      this.setStatus('disconnected');
      if (code === 4001) {
        this.unauthorized = true;
        this.manuallyClosed = true;
        this.callbacks?.onUnauthorized();
        return;
      }
      this.scheduleReconnect();
    });
    ws.on('error', () => {
      // close folgt; nichts loggen (keine Token)
    });
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      this.sendJson({ type: 'ping' });
    }, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private stopTimers(): void {
    this.stopPing();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.manuallyClosed || this.unauthorized) return;
    if (this.reconnectTimer) return;
    const base = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * Math.pow(2, this.attempt));
    const jitter = Math.floor(Math.random() * Math.min(1000, base * 0.25));
    const delay = Math.min(MAX_BACKOFF_MS, base + jitter);
    this.attempt = Math.min(this.attempt + 1, 10);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  reconnectNow(): void {
    if (this.manuallyClosed || this.unauthorized) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.attempt = 0;
    this.open();
  }

  sendJson(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  disconnect(): void {
    this.manuallyClosed = true;
    this.stopTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.removeAllListeners();
        ws.close();
      } catch {
        // ignore
      }
    }
    this.setStatus('disconnected');
  }

  isConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }
}
