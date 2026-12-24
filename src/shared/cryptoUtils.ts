import type { ChatTheme } from './types';

const STD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    out += STD_ALPHABET[b0 >> 2];
    out += STD_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? STD_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? STD_ALPHABET[b2 & 63] : '=';
  }
  return out;
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const valid = /^[A-Za-z0-9+/]*={0,2}$/.test(clean);
  if (!valid) throw new Error('Ungültige Base64-Daten.');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const len = (clean.length * 3) / 4 - pad;
  const out = new Uint8Array(Math.max(0, len));
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = STD_ALPHABET.indexOf(clean[i] ?? '=');
    const c1 = STD_ALPHABET.indexOf(clean[i + 1] ?? '=');
    const c2 = clean[i + 2] === '=' || clean[i + 2] === undefined ? 0 : STD_ALPHABET.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' || clean[i + 3] === undefined ? 0 : STD_ALPHABET.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) throw new Error('Ungültige Base64-Daten.');
    if (p < out.length) out[p++] = (c0 << 2) | (c1 >> 4);
    if (p < out.length) out[p++] = ((c1 & 15) << 4) | (c2 >> 2);
    if (p < out.length) out[p++] = ((c2 & 3) << 6) | c3;
  }
  return out;
}

export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** exakt wie padMessagePayload in app.js, mit optionalem RNG für Tests */
export function padMessagePayload(
  text: string,
  enabled: boolean,
  random: () => number = Math.random
): string {
  if (!enabled) return text;
  const initialBytes = utf8Encode(text).length;
  let targetSize = 2048;
  while (targetSize <= initialBytes + 100) targetSize += 1024;
  const baseObj = { type: 'padded_msg', payload: text, pad: '' };
  const baseLength = utf8Encode(JSON.stringify(baseObj)).length;
  const padNeeded = Math.max(0, targetSize - baseLength);
  const padChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let padStr = '';
  for (let i = 0; i < padNeeded; i++) {
    const idx = Math.min(padChars.length - 1, Math.floor(random() * padChars.length));
    padStr += padChars.charAt(idx);
  }
  baseObj.pad = padStr;
  return JSON.stringify(baseObj);
}

export const MESSAGE_PADDING_BUCKET = 512;

export function padMessagePayloadBuckets(
  text: string,
  bucket = MESSAGE_PADDING_BUCKET,
  random: () => number = Math.random
): string {
  const safeBucket = Math.max(1, Math.trunc(bucket));
  const baseObj = { type: 'padded_msg', payload: text, pad: '' };
  const baseLength = utf8Encode(JSON.stringify(baseObj)).length;
  const targetSize = (Math.floor(baseLength / safeBucket) + 1) * safeBucket;
  const padNeeded = Math.max(1, targetSize - baseLength);
  const padChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let padStr = '';
  for (let i = 0; i < padNeeded; i++) {
    const idx = Math.min(padChars.length - 1, Math.floor(random() * padChars.length));
    padStr += padChars.charAt(idx);
  }
  baseObj.pad = padStr;
  return JSON.stringify(baseObj);
}

export function unpadMessagePayload(decryptedStr: string): string {
  try {
    if (decryptedStr && decryptedStr.startsWith('{')) {
      const parsed = JSON.parse(decryptedStr) as { type?: string; payload?: unknown };
      if (parsed && parsed.type === 'padded_msg' && parsed.payload !== undefined) {
        return typeof parsed.payload === 'string' ? parsed.payload : JSON.stringify(parsed.payload);
      }
    }
  } catch {
    // unverändert zurückgeben
  }
  return decryptedStr;
}

export const STEGO_PREFIX = 'AEGIS_STEGO:';

export function stegoEncodePixels(rgba: Uint8Array, envelopeJson: string): Uint8Array {
  const payloadBytes = utf8Encode(STEGO_PREFIX + envelopeJson);
  const payloadLen = payloadBytes.length;
  const total = new Uint8Array(4 + payloadLen);
  const view = new DataView(total.buffer);
  view.setUint32(0, payloadLen, false);
  total.set(payloadBytes, 4);
  const bits: number[] = [];
  for (let i = 0; i < total.length; i++) {
    const byte = total[i] ?? 0;
    for (let bitIndex = 7; bitIndex >= 0; bitIndex--) bits.push((byte >> bitIndex) & 1);
  }
  const availableRgbChannels = Math.floor(rgba.length * 0.75);
  if (bits.length > availableRgbChannels) {
    throw new Error('Das gewählte Bild ist zu klein für diese Geheimbotschaft.');
  }
  const out = new Uint8Array(rgba);
  let bitIdx = 0;
  for (let i = 0; i < out.length && bitIdx < bits.length; i++) {
    if ((i + 1) % 4 === 0) continue;
    out[i] = ((out[i] ?? 0) & 0xfe) | (bits[bitIdx++] ?? 0);
  }
  return out;
}

export function stegoDecodePixels(rgba: Uint8Array): string | null {
  let pIdx = 0;
  let bits: number[] = [];
  while (pIdx < rgba.length && bits.length < 32) {
    if ((pIdx + 1) % 4 === 0) {
      pIdx++;
      continue;
    }
    bits.push((rgba[pIdx] ?? 0) & 1);
    pIdx++;
  }
  if (bits.length < 32) return null;
  const header = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    let byteVal = 0;
    for (let b = 0; b < 8; b++) byteVal = (byteVal << 1) | (bits[i * 8 + b] ?? 0);
    header[i] = byteVal;
  }
  const payloadLen = new DataView(header.buffer).getUint32(0, false);
  if (payloadLen <= 0 || payloadLen > 500000) return null;
  const targetBits = payloadLen * 8;
  bits = [];
  while (pIdx < rgba.length && bits.length < targetBits) {
    if ((pIdx + 1) % 4 === 0) {
      pIdx++;
      continue;
    }
    bits.push((rgba[pIdx] ?? 0) & 1);
    pIdx++;
  }
  if (bits.length < targetBits) return null;
  const payloadBytes = new Uint8Array(payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    let byteVal = 0;
    for (let b = 0; b < 8; b++) byteVal = (byteVal << 1) | (bits[i * 8 + b] ?? 0);
    payloadBytes[i] = byteVal;
  }
  const decoded = utf8Decode(payloadBytes);
  if (!decoded.startsWith(STEGO_PREFIX)) return null;
  return decoded.slice(STEGO_PREFIX.length);
}

export const SQF1_MAGIC = 'SQF1';
export const MEDIA_PADDING_BUCKET = 4096;
export const SQF1_HEADER_BYTES = 8;

export function sqf1PaddedLength(length: number, bucket = MEDIA_PADDING_BUCKET): number {
  const safeBucket = Math.max(SQF1_HEADER_BYTES, Math.trunc(bucket));
  return Math.max(safeBucket, Math.ceil((SQF1_HEADER_BYTES + Math.max(0, length)) / safeBucket) * safeBucket);
}

export function isSqf1(bytes: Uint8Array): boolean {
  return (
    bytes.length >= SQF1_HEADER_BYTES &&
    bytes[0] === 0x53 &&
    bytes[1] === 0x51 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x31
  );
}

/** Datei-/Sprachnachricht in SQF1-Container mit 4 KiB-Buckets verpacken. */
export function padMediaSqf1(bytes: Uint8Array, bucket = MEDIA_PADDING_BUCKET): Uint8Array {
  if (bytes.length > 0xffffffff) throw new Error('Datei ist zu groß.');
  const safeBucket = Math.max(SQF1_HEADER_BYTES, Math.trunc(bucket));
  const total = sqf1PaddedLength(bytes.length, safeBucket);
  const out = new Uint8Array(total);
  out[0] = 0x53;
  out[1] = 0x51;
  out[2] = 0x46;
  out[3] = 0x31;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(4, bytes.length, false);
  out.set(bytes, SQF1_HEADER_BYTES);
  return out;
}

/** SQF1-Container auspacken; ältere ungepaddete Dateien werden unverändert zurückgegeben. */
export function unpadMediaSqf1(bytes: Uint8Array): Uint8Array {
  if (!isSqf1(bytes)) return bytes;
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, false);
  if (len > bytes.length - SQF1_HEADER_BYTES) throw new Error('Ungültige SQF1-Datei.');
  return bytes.slice(SQF1_HEADER_BYTES, SQF1_HEADER_BYTES + len);
}

const subtle = (): SubtleCrypto => {
  const c = (globalThis as any).crypto as Crypto | undefined;
  if (!c?.subtle) throw new Error('WebCrypto nicht verfügbar.');
  return c.subtle;
};

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await subtle().digest('SHA-256', utf8Encode(String(text || '')) as unknown as BufferSource);
  return toHex(digest);
}

export const SAFETY_NUMBER_VERSION = 'SQUALL-SN-v2';
export const SAFETY_NUMBER_ROUNDS = 5200;

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const digest = await subtle().digest('SHA-256', data as unknown as BufferSource);
  return new Uint8Array(digest);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * Safety Number nach SQUALL-SN-v2: iteratives SHA-256 mit 5200 Runden.
 * Die Schlüssel werden kanonisch sortiert, damit beide Seiten dasselbe Ergebnis erhalten.
 */
export async function computeSecurityNumber(myKeyB64: string, peerKeyB64: string): Promise<string[]> {
  const sorted = [String(myKeyB64 || ''), String(peerKeyB64 || '')].sort();
  const low = sorted[0] ?? '';
  const high = sorted[1] ?? '';
  const keys = utf8Encode(`|${low}|${high}`);
  let digest = await sha256Bytes(utf8Encode(`${SAFETY_NUMBER_VERSION}|${low}|${high}`));
  for (let round = 0; round < SAFETY_NUMBER_ROUNDS; round++) {
    digest = await sha256Bytes(concatBytes([digest, utf8Encode(`|round:${round}`), keys]));
  }
  const groups: string[] = [];
  for (let i = 0; i < 12; i++) {
    const value = (((digest[i * 2] ?? 0) << 8) | (digest[i * 2 + 1] ?? 0)) % 100000;
    groups.push(String(value).padStart(5, '0'));
  }
  return groups;
}

export async function getKeyFingerprint(pubKeyB64: string): Promise<string> {
  const hex = await sha256Hex(pubKeyB64 || '');
  return (hex.slice(0, 16).match(/.{1,4}/g) || []).join(' ');
}

export function normalizeHexColor(value: string): string | null {
  const v = String(value || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(v)) return v.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(v)) return ('#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3]).toLowerCase();
  return null;
}

export function getContrastTextColor(hex: string): string {
  const color = normalizeHexColor(hex) || '#d9fdd3';
  const r = parseInt(color.slice(1, 3), 16);
  const g = parseInt(color.slice(3, 5), 16);
  const b = parseInt(color.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? '#111b21' : '#ffffff';
}

export interface ChatThemeTokens {
  ownBubble: string;
  ownText: string;
  ownMeta: string;
  chatBg: string;
  accent: string;
  accentDark: string;
  otherBubble?: string;
  text?: string;
  muted?: string;
  panel?: string;
  header?: string;
  border?: string;
}

export const CHAT_THEMES: Record<ChatTheme, { light: ChatThemeTokens; dark: ChatThemeTokens }> = {
  default: {
    light: { ownBubble: '#d9fdd3', ownText: '#111b21', ownMeta: 'rgba(17,27,33,0.55)', chatBg: '#ffffff', accent: '#007aff', accentDark: '#0062ce' },
    dark: { ownBubble: '#005c4b', ownText: '#e9edef', ownMeta: 'rgba(233,237,239,0.62)', chatBg: '#000000', accent: '#0a84ff', accentDark: '#3f9eff' }
  },
  ocean: {
    light: { ownBubble: '#cfe8ff', ownText: '#0b2540', ownMeta: 'rgba(11, 37, 64, 0.55)', chatBg: '#e6f2fb', accent: '#0284c7', accentDark: '#0369a1' },
    dark: { ownBubble: '#0c4a6e', ownText: '#e6f4ff', ownMeta: 'rgba(230, 244, 255, 0.68)', chatBg: '#081a24', accent: '#0284c7', accentDark: '#0369a1' }
  },
  violet: {
    light: { ownBubble: '#e4d9ff', ownText: '#21123f', ownMeta: 'rgba(33, 18, 63, 0.55)', chatBg: '#f1ecfb', accent: '#7c3aed', accentDark: '#6d28d9' },
    dark: { ownBubble: '#4c1d95', ownText: '#f1e9ff', ownMeta: 'rgba(241, 233, 255, 0.68)', chatBg: '#130e20', accent: '#7c3aed', accentDark: '#6d28d9' }
  },
  rose: {
    light: { ownBubble: '#ffd9e6', ownText: '#3d1024', ownMeta: 'rgba(61, 16, 36, 0.55)', chatBg: '#fdecf2', accent: '#db2777', accentDark: '#be185d' },
    dark: { ownBubble: '#831843', ownText: '#ffe4ef', ownMeta: 'rgba(255, 228, 239, 0.68)', chatBg: '#1a0c12', accent: '#db2777', accentDark: '#be185d' }
  },
  sunset: {
    light: { ownBubble: '#ffe1c7', ownText: '#3d1e0a', ownMeta: 'rgba(61, 30, 10, 0.55)', chatBg: '#fdf1e6', accent: '#ea580c', accentDark: '#c2410c' },
    dark: { ownBubble: '#7c2d12', ownText: '#ffe9d6', ownMeta: 'rgba(255, 233, 214, 0.68)', chatBg: '#1a100a', accent: '#ea580c', accentDark: '#c2410c' }
  },
  midnight: {
    light: {
      ownBubble: '#0b5c4f', ownText: '#e9edef', ownMeta: 'rgba(233, 237, 239, 0.62)', chatBg: '#071318', accent: '#25d366', accentDark: '#1da851',
      otherBubble: '#1b2c35', text: '#e9edef', muted: '#8fa3ad', panel: '#0f1b22', header: '#16262f', border: '#1f333d'
    },
    dark: {
      ownBubble: '#0b5c4f', ownText: '#e9edef', ownMeta: 'rgba(233, 237, 239, 0.62)', chatBg: '#071318', accent: '#25d366', accentDark: '#1da851',
      otherBubble: '#1b2c35', text: '#e9edef', muted: '#8fa3ad', panel: '#0f1b22', header: '#16262f', border: '#1f333d'
    }
  }
};

export const VOICE_MASK_FILTERS = [
  { type: 'lowshelf', frequency: 350, gain: 14 },
  { type: 'highpass', frequency: 120, gain: 0 },
  { type: 'peaking', frequency: 800, Q: 3.0, gain: 10 }
] as const;

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MEDIA_OVERHEAD_BYTES = 28;
export const MAX_PLAINTEXT_UPLOAD_BYTES = MAX_UPLOAD_BYTES - MEDIA_OVERHEAD_BYTES;
export const MAX_PADDING_TEXT_BYTES = 512 * 1024;
export const RING_TIMEOUT_MS = 45000;
export const PENDING_WINDOW_MS = 60000;
export const ICE_BUFFER_LIMIT = 100;
