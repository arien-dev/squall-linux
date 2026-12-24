import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

export const PRODUCTION_BASE_URL = 'https://squall.arien-dev.de';
const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;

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
  if (status === 413) return 'Datei ist zu groß (max. 25 MB).';
  if (status === 410) return 'Nicht mehr verfügbar.';
  if (status >= 500) return `Serverfehler (${status}). Bitte später erneut versuchen.`;
  return `Anfrage fehlgeschlagen (${status}).`;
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

export class ApiClient {
  baseUrl: string;
  token: string | null = null;
  onUnauthorized: (() => void) | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  private buildUrl(path: string): string {
    return this.baseUrl.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`);
  }

  async request<T = any>(path: string, options: RequestOptions = {}): Promise<T> {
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
      res = await fetch(this.buildUrl(path), {
        method,
        headers,
        body,
        signal: controller.signal,
        cache: 'no-store',
        redirect: 'follow'
      });
    } catch (e) {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onExternalAbort);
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
      if (res.status === 401) {
        this.onUnauthorized?.();
      }
      throw new ApiError(serverError || germanMessageForStatus(res.status), res.status);
    }
    return data as T;
  }

  /**
   * Upload mit Fortschritt über node:http(s), damit kein XHR nötig ist.
   * `path` ist /api/upload?folder=files|audios, Body sind verschlüsselte Bytes.
   */
  uploadBytes(path: string, bytes: Uint8Array, onProgress?: (percent: number) => void): Promise<{ file_url: string; file_id: string }> {
    return new Promise((resolve, reject) => {
      let target: URL;
      try {
        target = new URL(this.buildUrl(path));
      } catch {
        reject(new ApiError('Ungültige Upload-URL.', 0));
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

  async downloadFileBytes(fileUrl: string, maxBytes = MAX_DOWNLOAD_BYTES, onProgress?: (percent: number) => void): Promise<Uint8Array> {
    const url = fileUrl.startsWith('http') ? fileUrl : this.buildUrl(fileUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      if (!res.ok) throw new ApiError(res.status === 404 ? 'Datei nicht gefunden oder bereits gelöscht.' : `Download fehlgeschlagen (${res.status}).`, res.status);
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
}
