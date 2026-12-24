import WebSocket from 'ws';
import { buildWsTicketUrl } from '../api/client';

export type WsStatus = 'connected' | 'connecting' | 'disconnected';

export interface WsCallbacks {
  onEvent: (event: Record<string, unknown>) => void;
  onStatus: (status: WsStatus) => void;
  onUnauthorized: () => void;
}

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const PING_INTERVAL_MS = 25000;
const PONG_TIMEOUT_MS = 10000;

/**
 * Echtzeit-Verbindung über kurzlebige WS-Tickets:
 * 1. POST /api/ws-ticket (authentifiziert per Header)
 * 2. wss://…/ws?ticket=… (das Langzeit-Token erscheint nie in der URL)
 * Reconnect mit exponentiellem Backoff und Ping/Pong-Überwachung.
 */
export class RealtimeSocket {
  private baseUrl: string;
  private getTicket: (() => Promise<string | null>) | null = null;
  private ws: WebSocket | null = null;
  private callbacks: WsCallbacks | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private manuallyClosed = true;
  private unauthorized = false;
  private opening = false;
  private awaitingPong = false;
  status: WsStatus = 'disconnected';

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  private setStatus(status: WsStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.callbacks?.onStatus(status);
  }

  connect(getTicket: () => Promise<string | null>, callbacks: WsCallbacks): void {
    this.disconnect();
    this.getTicket = getTicket;
    this.callbacks = callbacks;
    this.manuallyClosed = false;
    this.unauthorized = false;
    this.attempt = 0;
    void this.open();
  }

  private async open(): Promise<void> {
    if (this.manuallyClosed || this.opening || !this.getTicket || !this.callbacks) return;
    this.opening = true;
    this.setStatus('connecting');
    let ticket: string | null = null;
    try {
      ticket = await this.getTicket();
    } catch {
      ticket = null;
    }
    if (this.manuallyClosed || !this.callbacks) {
      this.opening = false;
      return;
    }
    if (!ticket) {
      this.opening = false;
      this.scheduleReconnect();
      return;
    }
    let wsUrl: string;
    try {
      wsUrl = buildWsTicketUrl(this.baseUrl, ticket);
    } catch {
      this.opening = false;
      this.scheduleReconnect();
      return;
    }
    let ws: WebSocket;
    try {
      // Kein Authorization-Header, kein Langzeit-Token: Authentifizierung nur über das Ticket.
      ws = new WebSocket(wsUrl);
    } catch {
      this.opening = false;
      this.scheduleReconnect();
      return;
    }
    this.opening = false;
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
        if (!data || typeof data !== 'object') return;
        const type = String(data.type || '');
        if (type === 'pong') {
          this.clearPongWait();
          return;
        }
        if (type === 'ping') {
          this.sendJson({ type: 'pong' });
          return;
        }
        this.callbacks?.onEvent(data);
      } catch {
        // ungültige Nachricht ignorieren
      }
    });
    ws.on('pong', () => {
      if (this.ws === ws) this.clearPongWait();
    });
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        this.markUnauthorized(ws);
      }
    });
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      this.setStatus('disconnected');
      if (code === 4001 || code === 4003) {
        this.unauthorized = true;
        this.manuallyClosed = true;
        this.callbacks?.onUnauthorized();
        return;
      }
      this.scheduleReconnect();
    });
    ws.on('error', () => {
      // close folgt; nichts loggen (keine Tickets/Tokens)
    });
  }

  private markUnauthorized(ws: WebSocket): void {
    this.unauthorized = true;
    this.manuallyClosed = true;
    this.stopTimers();
    if (this.ws === ws) this.ws = null;
    this.setStatus('disconnected');
    try {
      ws.terminate();
    } catch {
      // ignore
    }
    this.callbacks?.onUnauthorized();
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (this.awaitingPong) {
        try {
          this.ws.terminate();
        } catch {
          // close-event folgt
        }
        return;
      }
      this.awaitingPong = true;
      try {
        this.ws.ping();
      } catch {
        // JSON-Ping bleibt als Fallback
      }
      this.sendJson({ type: 'ping' });
      if (this.pongTimer) clearTimeout(this.pongTimer);
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        if (!this.awaitingPong) return;
        try {
          this.ws?.terminate();
        } catch {
          // ignore
        }
      }, PONG_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
  }

  private clearPongWait(): void {
    this.awaitingPong = false;
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearPongWait();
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
      void this.open();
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
    void this.open();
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
    this.opening = false;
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
    this.getTicket = null;
    this.setStatus('disconnected');
  }

  isConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }
}
