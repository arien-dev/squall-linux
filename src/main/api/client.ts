import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

export const PRODUCTION_BASE_URL = 'https://squall.arien-dev.de';
export const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const PASSKEY_PATH = /passkey|webauthn/i;

/** Liest die Ablaufzeit aus einem JWT (exp), höchstens 24 h ab jetzt. */
export function tokenExpiryFromJwt(token: string, nowMs = Date.now()): number | null {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const payload = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
    const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as { exp?: unknown };
    if (typeof json.exp !== 'number' || !Number.isFinite(json.exp) || json.exp <= 0) return null;
    return Math.min(json.exp * 1000, nowMs + TOKEN_TTL_MS);
  } catch {
    return null;
  }
}

export function resolveBaseUrl(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): string {
  if (isPackaged) return PRODUCTION_BASE_URL;
  const override = (env.SQUALL_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!override) return PRODUCTION_BASE_URL;
  try {
    const u = new URL(override);
    if (u.protocol === 'https:') return override;
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return override;
  } catch {
    // ungültig
  }
  return PRODUCTION_BASE_URL;
}

export function deriveWsUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = '';
  return u.toString();
}

/** WebSocket-URL mit kurzlebigem Ticket; das Langzeit-Token erscheint nie in der URL. */
export function buildWsTicketUrl(baseUrl: string, ticket: string): string {
  const url = new URL(deriveWsUrl(baseUrl));
  url.searchParams.set('ticket', String(ticket || ''));
  return url.toString();
}

/** Berechnet die Token-Gültigkeit: höchstens 24 Stunden ab Ausstellung. */
export function resolveTokenExpiry(response: Record<string, unknown> | null | undefined, nowMs = Date.now()): number {
  const max = nowMs + TOKEN_TTL_MS;
  const candidates: number[] = [];
  const rawExp = response?.expires_at ?? response?.token_expires_at;
  if (typeof rawExp === 'number' && Number.isFinite(rawExp)) {
    candidates.push(rawExp > 10_000_000_000 ? rawExp : nowMs + rawExp * 1000);
  } else if (typeof rawExp === 'string' && rawExp.trim()) {
    const parsed = Date.parse(rawExp);
    if (Number.isFinite(parsed)) candidates.push(parsed);
  }
  const rawIn = response?.expires_in ?? response?.expiresIn;
  if (typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn > 0) {
    candidates.push(nowMs + rawIn * 1000);
  }
  if (candidates.length === 0) return max;
  return Math.min(max, Math.max(nowMs, Math.min(...candidates)));
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function germanMessageForStatus(status: number): string {
  if (status === 401) return 'Sitzung abgelaufen. Bitte erneut anmelden.';
  if (status === 403) return 'Zugriff verweigert.';
  if (status === 404) return 'Nicht gefunden.';
  if (status === 410) return 'Nicht mehr verfügbar.';
  if (status === 413) return 'Datei ist zu groß.';
  if (status >= 500) return `Serverfehler (${status}). Bitte später erneut versuchen.`;
  return `Anfrage fehlgeschlagen (${status}).`;
}

function detectSessionRevoked(data: any, text: string): boolean {
  if (data && typeof data === 'object') {
    if (data.session_revoked === true) return true;
    for (const key of ['code', 'error_code', 'error', 'reason', 'message']) {
      const v = data[key];
      if (typeof v === 'string' && /session_revoked/i.test(v)) return true;
    }
  }
  return /session_revoked/i.test(text || '');
}

function assertNoLegacyPasskeyPath(path: string): void {
  if (PASSKEY_PATH.test(path)) {
    throw new ApiError('Passkeys werden nicht mehr unterstützt.', 410, 'passkey_removed');
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
  rawBody?: Uint8Array;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SessionRevokedInfo {
  code: 'session_revoked';
  status?: number;
}

export class ApiClient {
  baseUrl: string;
  token: string | null = null;
  tokenExpiresAt: number | null = null;
  onUnauthorized: (() => void) | null = null;
  onSessionRevoked: ((info: SessionRevokedInfo) => void) | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  setToken(token: string | null, expiresAt?: number | null): void {
    if (!token) {
      this.token = null;
      this.tokenExpiresAt = null;
      return;
    }
    this.token = token;
    const now = Date.now();
    if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now) {
      this.tokenExpiresAt = Math.min(expiresAt, now + TOKEN_TTL_MS);
    } else {
      this.tokenExpiresAt = now + TOKEN_TTL_MS;
    }
  }

  getTokenExpiresAt(): number | null {
    return this.tokenExpiresAt;
  }

  private isExpired(nowMs = Date.now()): boolean {
    return !!this.token && !!this.tokenExpiresAt && this.tokenExpiresAt <= nowMs;
  }

  private notifySessionRevoked(status?: number): void {
    this.token = null;
    this.tokenExpiresAt = null;
    this.onSessionRevoked?.({ code: 'session_revoked', status });
  }

  /** Prüft 401/403-Antworten auf session_revoked und löst Logout/Neu-Login aus. */
  private async handleAuthFailure(res: Response): Promise<void> {
    if (res.status !== 401 && res.status !== 403) return;
    let text = '';
    try {
      text = await res.clone().text();
    } catch {
      text = '';
    }
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (detectSessionRevoked(data, text)) {
      this.notifySessionRevoked(res.status);
      throw new ApiError('Sitzung widerrufen. Bitte erneut anmelden.', res.status, 'session_revoked');
    }
    if (res.status === 401) this.onUnauthorized?.();
  }

  private assertUsableToken(auth: boolean | undefined): void {
    if (auth === false) return;
    if (this.isExpired()) {
      this.notifySessionRevoked(401);
      throw new ApiError('Sitzung abgelaufen. Bitte erneut anmelden.', 401, 'session_revoked');
    }
  }

  private buildUrl(path: string): string {
    return this.baseUrl.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`);
  }

  private isAllowedOrigin(url: URL): boolean {
    let base: URL;
    try {
      base = new URL(this.baseUrl);
    } catch {
      return false;
    }
    const localDev = base.protocol === 'http:' && (base.hostname === 'localhost' || base.hostname === '127.0.0.1');
    const secure = url.protocol === 'https:' || (localDev && url.protocol === 'http:');
    return secure && url.host === base.host;
  }

  /** Führt fetch mit manueller Weiterleitungsprüfung aus (kein Downgrade, kein Fremd-Origin). */
  private async safeFetch(initialUrl: string, init: RequestInit): Promise<{ response: Response; finalUrl: string }> {
    let current: URL;
    try {
      current = new URL(initialUrl);
    } catch {
      throw new ApiError('Ungültige Server-URL.', 0, 'invalid_url');
    }
    if (!this.isAllowedOrigin(current)) {
      throw new ApiError('Unsichere Verbindung blockiert (nur HTTPS zum Server).', 0, 'insecure_transport');
    }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(current.toString(), { ...init, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) throw new ApiError('Weiterleitung ohne Ziel.', 0, 'unsafe_redirect');
        if (hop === MAX_REDIRECTS) throw new ApiError('Zu viele Weiterleitungen.', 0, 'unsafe_redirect');
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new ApiError('Ungültiges Weiterleitungsziel.', 0, 'unsafe_redirect');
        }
        if (!this.isAllowedOrigin(next)) {
          throw new ApiError('Unsichere Weiterleitung blockiert.', 0, 'unsafe_redirect');
        }
        current = next;
        continue;
      }
      return { response: res, finalUrl: current.toString() };
    }
    throw new ApiError('Zu viele Weiterleitungen.', 0, 'unsafe_redirect');
  }

  async request<T = any>(path: string, options: RequestOptions = {}): Promise<T> {
    assertNoLegacyPasskeyPath(path);
    this.assertUsableToken(options.auth);
    const method = options.method || 'GET';
    const headers: Record<string, string> = { ...(options.headers || {}) };
    let body: BodyInit | undefined;
    if (options.rawBody) {
      body = options.rawBody as unknown as BodyInit;
      headers['Content-Type'] = headers['Content-Type'] || 'application/octet-stream';
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['Content-Type'] = 'application/json';
    }
    if (options.auth !== false && this.token) headers.Authorization = `Bearer ${this.token}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 25000);
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort);
    let res: Response;
    try {
      const out = await this.safeFetch(this.buildUrl(path), {
        method,
        headers,
        body,
        signal: controller.signal,
        cache: 'no-store'
      });
      res = out.response;
    } catch (e) {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (e instanceof ApiError) throw e;
      const err = e as Error;
      if (err.name === 'AbortError') throw new ApiError('Zeitüberschreitung. Bitte erneut versuchen.', 0, 'timeout');
      throw new ApiError('Netzwerkfehler. Bitte Internetverbindung prüfen.', 0, 'network');
    }
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onExternalAbort);
    if (res.status === 204) return undefined as T;
    const text = await res.text().catch(() => '');
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const serverError = data && typeof data === 'object' && typeof data.error === 'string' ? data.error : '';
      const revoked = (res.status === 401 || res.status === 403) && detectSessionRevoked(data, text);
      if (revoked) {
        if (options.auth !== false) this.notifySessionRevoked(res.status);
        throw new ApiError('Sitzung widerrufen. Bitte erneut anmelden.', res.status, 'session_revoked');
      }
      if (res.status === 401 && options.auth !== false) {
        this.onUnauthorized?.();
      }
      const code = data && typeof data === 'object' && typeof data.code === 'string' ? data.code : undefined;
      throw new ApiError(serverError || germanMessageForStatus(res.status), res.status, code);
    }
    return data as T;
  }

  async requestWsTicket(): Promise<string> {
    const res = await this.request<Record<string, unknown>>('/api/ws-ticket', { method: 'POST', body: {} });
    const ticket = typeof res?.ticket === 'string' ? res.ticket : typeof res?.ws_ticket === 'string' ? res.ws_ticket : '';
    if (!ticket || ticket.length > 4096) throw new ApiError('WebSocket-Ticket konnte nicht geladen werden.', 0, 'ws_ticket');
    return ticket;
  }

  /**
   * Upload mit Fortschritt über node:http(s), damit kein XHR nötig ist.
   * `path` ist /api/upload?folder=files|audios, Body sind verschlüsselte Bytes.
   */
  uploadBytes(path: string, bytes: Uint8Array, onProgress?: (percent: number) => void): Promise<{ file_url: string; file_id: string }> {
    assertNoLegacyPasskeyPath(path);
    return new Promise((resolve, reject) => {
      try {
        this.assertUsableToken(undefined);
      } catch (e) {
        reject(e);
        return;
      }
      let target: URL;
      try {
        target = new URL(this.buildUrl(path));
      } catch {
        reject(new ApiError('Ungültige Upload-URL.', 0));
        return;
      }
      if (!this.isAllowedOrigin(target)) {
        reject(new ApiError('Unsichere Verbindung blockiert (nur HTTPS zum Server).', 0, 'insecure_transport'));
        return;
      }
      const mod = target.protocol === 'https:' ? https : http;
      const req = mod.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method: 'POST',
          rejectUnauthorized: true,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(bytes.length),
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {})
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const status = res.statusCode || 0;
            const text = Buffer.concat(chunks).toString('utf8');
            let data: any = null;
            try {
              data = text ? JSON.parse(text) : null;
            } catch {
              data = null;
            }
            if ((status === 401 || status === 403) && detectSessionRevoked(data, text)) {
              this.notifySessionRevoked(status);
              reject(new ApiError('Sitzung widerrufen. Bitte erneut anmelden.', status, 'session_revoked'));
              return;
            }
            if (status === 401) this.onUnauthorized?.();
            if (status >= 200 && status < 300 && data?.file_url) {
              resolve(data);
            } else if (status === 413) {
              reject(new ApiError('Datei ist zu groß (max. 25 MB).', 413));
            } else {
              reject(new ApiError(data?.error || germanMessageForStatus(status), status));
            }
          });
          res.on('error', () => reject(new ApiError('Netzwerkfehler beim Upload.', 0)));
        }
      );
      req.setTimeout(120000, () => req.destroy(new Error('timeout')));
      req.on('error', (err) => {
        if ((err as Error).message === 'timeout') reject(new ApiError('Zeitüberschreitung beim Upload.', 0, 'timeout'));
        else reject(new ApiError('Netzwerkfehler beim Upload.', 0, 'network'));
      });
      // Chunked senden für Fortschritt
      const chunkSize = 256 * 1024;
      let offset = 0;
      const sendNext = () => {
        if (offset >= bytes.length) {
          req.end();
          return;
        }
        const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
        offset += chunk.length;
        const ok = req.write(Buffer.from(chunk), () => {
          onProgress?.(Math.min(100, Math.round((offset / bytes.length) * 100)));
          sendNext();
        });
        if (!ok) req.once('drain', () => {});
      };
      if (bytes.length === 0) req.end();
      else sendNext();
    });
  }

  private resolveServerUrl(fileUrl: string): URL {
    let url: URL;
    try {
      url = /^https?:\/\//i.test(fileUrl) ? new URL(fileUrl) : new URL(this.buildUrl(fileUrl));
    } catch {
      throw new ApiError('Ungültige Datei-URL.', 0, 'invalid_url');
    }
    if (!this.isAllowedOrigin(url)) {
      throw new ApiError('Externe oder unsichere Datei-URL blockiert.', 0, 'insecure_transport');
    }
    return url;
  }

  async downloadFileBytes(
    fileUrl: string,
    maxBytes = MAX_DOWNLOAD_BYTES,
    onProgress?: (percent: number) => void
  ): Promise<Uint8Array> {
    assertNoLegacyPasskeyPath(fileUrl);
    this.assertUsableToken(undefined);
    const url = this.resolveServerUrl(fileUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const headers: Record<string, string> = {};
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      const { response: res } = await this.safeFetch(url.toString(), {
        method: 'GET',
        headers,
        signal: controller.signal,
        cache: 'no-store'
      });
      if (!res.ok) {
        await this.handleAuthFailure(res);
        throw new ApiError(res.status === 404 ? 'Datei nicht gefunden oder bereits gelöscht.' : `Download fehlgeschlagen (${res.status}).`, res.status);
      }
      const lenHeader = Number(res.headers.get('content-length') || 0);
      if (lenHeader > maxBytes) throw new ApiError('Datei ist zu groß.', 413);
      if (!res.body) {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.length > maxBytes) throw new ApiError('Datei ist zu groß.', 413);
        onProgress?.(100);
        return buf;
      }
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let lastPercent = -1;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.length;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new ApiError('Datei ist zu groß.', 413);
          }
          chunks.push(value);
          const percent = lenHeader > 0 ? Math.min(99, Math.round((total / lenHeader) * 100)) : 50;
          if (percent !== lastPercent) {
            lastPercent = percent;
            onProgress?.(percent);
          }
        }
      }
      const out = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        out.set(c, pos);
        pos += c.length;
      }
      onProgress?.(100);
      return out;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      const err = e as Error;
      if (err.name === 'AbortError') throw new ApiError('Zeitüberschreitung beim Download.', 0, 'timeout');
      throw new ApiError('Netzwerkfehler beim Download.', 0, 'network');
    } finally {
      clearTimeout(timeout);
    }
  }

  async getAvatarBytes(userId: string): Promise<{ bytes: Uint8Array; contentType: string }> {
    this.assertUsableToken(undefined);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const headers: Record<string, string> = { Accept: 'image/*' };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      const { response: res } = await this.safeFetch(this.buildUrl(`/api/avatars/${encodeURIComponent(userId)}`), {
        method: 'GET',
        headers,
        signal: controller.signal,
        cache: 'no-store'
      });
      if (!res.ok) {
        await this.handleAuthFailure(res);
        throw new ApiError(res.status === 404 ? 'Kein Profilbild vorhanden.' : `Profilbild konnte nicht geladen werden (${res.status}).`, res.status);
      }
      const rawType = String(res.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase();
      if (!rawType.startsWith('image/')) throw new ApiError('Ungültiger Bildinhalt.', 415);
      const lenHeader = Number(res.headers.get('content-length') || 0);
      if (lenHeader > 2 * 1024 * 1024) throw new ApiError('Profilbild ist zu groß.', 413);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > 2 * 1024 * 1024) throw new ApiError('Profilbild ist zu groß.', 413);
      return { bytes: buf, contentType: rawType };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      const err = e as Error;
      if (err.name === 'AbortError') throw new ApiError('Zeitüberschreitung beim Laden des Profilbilds.', 0, 'timeout');
      throw new ApiError('Netzwerkfehler beim Laden des Profilbilds.', 0, 'network');
    } finally {
      clearTimeout(timeout);
    }
  }
}
