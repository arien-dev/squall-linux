import type { IceConfig, IceServerEntry } from '../../shared/types';

const ICE_SCHEME = /^(stuns?|turns?):/i;
const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/i;

function sanitizeIceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 512) return null;
  const match = ICE_SCHEME.exec(value);
  if (!match) return null;
  let rest = value.slice(match[0].length);
  if (rest.startsWith('//')) rest = rest.slice(2);
  if (!rest) return null;
  // Zugangsdaten gehören in username/credential, nicht in die URL.
  if (rest.split(/[/?#]/)[0]!.includes('@')) return null;
  const hostPort = rest.split(/[/?#]/)[0]!;
  let host = hostPort;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) return null;
    host = host.slice(1, end);
  } else {
    host = host.split(':')[0]!;
  }
  host = host.replace(/\.$/, '').toLowerCase();
  if (!host || GOOGLE_HOST.test(host) || host.includes('google')) return null;
  return `${match[1]!.toLowerCase()}:${rest}`;
}

/**
 * Validiert TURN/STUN-Zugangsdaten vom Server: nur stun/stuns/turn/turns,
 * keine Google-STUN-Server, keine Zugangsdaten in der URL.
 */
export function sanitizeIceConfig(raw: unknown): IceConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(obj.iceServers)
    ? (obj.iceServers as unknown[])
    : Array.isArray(obj.ice_servers)
      ? (obj.ice_servers as unknown[])
      : [];
  const iceServers: IceServerEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const rawUrls = Array.isArray(entry.urls) ? entry.urls : typeof entry.urls === 'string' ? [entry.urls] : [];
    const urls = rawUrls.map(sanitizeIceUrl).filter((u): u is string => !!u);
    if (urls.length === 0) continue;
    const server: IceServerEntry = { urls: urls.length === 1 ? urls[0]! : urls };
    if (typeof entry.username === 'string' && entry.username) server.username = entry.username;
    if (typeof entry.credential === 'string' && entry.credential) server.credential = entry.credential;
    iceServers.push(server);
  }
  const relayRecommended = obj.relayRecommended === true || obj.relay_recommended === true;
  return {
    iceServers,
    iceTransportPolicy: relayRecommended ? 'relay' : 'all',
    relayRecommended
  };
}
