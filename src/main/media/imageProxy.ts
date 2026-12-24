import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 7000;

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function parseIPv6(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  let ipv4Tail: number[] | null = null;
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    ipv4Tail = parseIPv4(addr.slice(lastColon + 1));
    if (!ipv4Tail) return null;
    addr = addr.slice(0, lastColon);
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (s: string): number[] | null => {
    if (!s) return [];
    const groups = s.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = parseGroups(halves[0] ?? '');
  const right = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (!left || !right) return null;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length - (ipv4Tail ? 2 : 0);
    if (missing < 0) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    groups = left;
  }
  if (ipv4Tail) {
    groups.push((ipv4Tail[0]! << 8) | ipv4Tail[1]!, (ipv4Tail[2]! << 8) | ipv4Tail[3]!);
  }
  if (groups.length !== 8) return null;
  return groups;
}

export function isPrivateIp(rawIp: string): boolean {
  const ip = String(rawIp || '').trim();
  const family = isIP(ip);
  if (family === 4) {
    const o = parseIPv4(ip);
    if (!o) return true;
    const [a, b] = [o[0]!, o[1]!];
    if (a === 0) return true;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 192 && b === 0 && o[2] === 0) return true;
    if (a === 192 && b === 0 && o[2] === 2) return true;
    if (a === 198 && b === 51 && o[2] === 100) return true;
    if (a === 203 && b === 0 && o[2] === 113) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    const g = parseIPv6(ip);
    if (!g) return true;
    const allZero = g.every((x) => x === 0);
    if (allZero) return true;
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    // IPv4-mapped ::ffff:a.b.c.d
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      const a = g[6]! >> 8;
      const b = g[6]! & 0xff;
      const c = g[7]! >> 8;
      const d = g[7]! & 0xff;
      return isPrivateIp(`${a}.${b}.${c}.${d}`);
    }
    // IPv4-compatible ::a.b.c.d
    if (g.slice(0, 6).every((x) => x === 0)) {
      const a = g[6]! >> 8;
      const b = g[6]! & 0xff;
      const c = g[7]! >> 8;
      const d = g[7]! & 0xff;
      if (a || b || c || d) return isPrivateIp(`${a}.${b}.${c}.${d}`);
    }
    if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((g[0]! & 0xff00) === 0xff00) return true; // multicast ff00::/8
    if ((g[0]! & 0xffc0) === 0xfec0) return true; // site-local
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
    return false;
  }
  return true;
}

export function validateHttpUrl(rawUrl: string): URL | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return null;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return null;
    if (url.port && url.port !== '80' && url.port !== '443') return null;
    return url;
  } catch {
    return null;
  }
}

type LookupFn = (hostname: string, options: { all: true; verbatim: boolean }) => Promise<Array<{ address: string; family: number }>>;

export async function resolveAndValidateHost(
  host: string,
  lookup: LookupFn = dnsLookup as unknown as LookupFn
): Promise<Array<{ address: string; family: number }>> {
  const cleanHost = host.replace(/^\[/, '').replace(/\]$/, '');
  if (isIP(cleanHost)) {
    if (isPrivateIp(cleanHost)) throw new Error('Private IP-Adresse blockiert.');
    return [{ address: cleanHost, family: isIP(cleanHost) }];
  }
  const results = await lookup(cleanHost, { all: true, verbatim: true });
  if (!results || results.length === 0) throw new Error('Host konnte nicht aufgelöst werden.');
  for (const r of results) {
    if (isPrivateIp(r.address)) throw new Error('Private IP-Adresse blockiert.');
  }
  return results;
}

export interface ImageFetchResult {
  bytes: Uint8Array;
  contentType: string;
}

function requestOnce(
  url: URL,
  addresses: Array<{ address: string; family: number }>,
  timeoutMs: number,
  maxBytes: number
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    let addrIndex = 0;
    const agent = url.protocol === 'https:' ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        servername: url.hostname,
        headers: {
          Host: url.host,
          Accept: 'image/*',
          'User-Agent': 'SQUALL/3 Desktop'
        },
        lookup: (_hostname, options, cb) => {
          const wantAll = (options as { all?: boolean }).all;
          const entry = addresses[addrIndex % addresses.length]!;
          addrIndex++;
          if (wantAll) cb(null, addresses);
          else cb(null, entry.address, entry.family);
        }
      } as https.RequestOptions,
      (res) => {
        const status = res.statusCode || 0;
        const headers = res.headers;
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ status, headers, body: new Uint8Array() });
          return;
        }
        const type = String(headers['content-type'] || '').toLowerCase();
        if (status >= 200 && status < 300 && !type.startsWith('image/')) {
          res.destroy();
          reject(new Error('Kein Bild-Inhalt.'));
          return;
        }
        const lenHeader = Number(headers['content-length'] || 0);
        if (lenHeader > maxBytes) {
          res.destroy();
          reject(new Error('Bild zu groß.'));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new Error('Bild zu groß.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status, headers, body: new Uint8Array(Buffer.concat(chunks)) }));
        res.on('error', (err) => reject(err));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Zeitüberschreitung beim Bildabruf.'));
    });
    req.on('error', (err) => reject(err));
    req.end();
    void agent;
  });
}

export async function fetchRemoteImage(
  rawUrl: string,
  opts?: { lookup?: LookupFn; timeoutMs?: number; maxBytes?: number; maxRedirects?: number }
): Promise<ImageFetchResult> {
  const timeoutMs = opts?.timeoutMs ?? TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? MAX_IMAGE_BYTES;
  const maxRedirects = opts?.maxRedirects ?? MAX_REDIRECTS;
  let current = validateHttpUrl(rawUrl);
  if (!current) throw new Error('Ungültige Bild-URL.');
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const host = current.hostname.replace(/^\[/, '').replace(/\]$/, '');
    const addresses = await resolveAndValidateHost(host, opts?.lookup);
    const res = await requestOnce(current, addresses, timeoutMs, maxBytes);
    if (res.status >= 300 && res.status < 400) {
      if (hop === maxRedirects) throw new Error('Zu viele Weiterleitungen.');
      const location = res.headers.location;
      if (!location) throw new Error('Weiterleitung ohne Ziel.');
      const next = validateHttpUrl(new URL(String(location), current).toString());
      if (!next) throw new Error('Ungültiges Weiterleitungsziel.');
      current = next;
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`Bildabruf fehlgeschlagen (${res.status}).`);
    const type = String(res.headers['content-type'] || '').split(';')[0]!.trim().toLowerCase();
    if (!type.startsWith('image/')) throw new Error('Kein Bild-Inhalt.');
    return { bytes: res.body, contentType: type };
  }
  throw new Error('Bildabruf fehlgeschlagen.');
}
