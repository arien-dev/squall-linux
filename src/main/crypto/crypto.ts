import { webcrypto, randomBytes, randomInt, scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { base64ToBytes, bytesToBase64, padMessagePayload, unpadMessagePayload, utf8Decode, utf8Encode } from '../../shared/cryptoUtils';

const subtle = webcrypto.subtle as unknown as SubtleCrypto;
const scryptAsync = promisify(nodeScrypt) as unknown as (
  password: string,
  salt: Uint8Array,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number }
) => Promise<Buffer>;

export interface ScryptParams {
  name: 'scrypt';
  N: number;
  r: number;
  p: number;
}

export const DEFAULT_SCRYPT: ScryptParams = { name: 'scrypt', N: 1 << 17, r: 8, p: 1 };

export function randomBytesBuf(length: number): Uint8Array {
  return new Uint8Array(randomBytes(length));
}

export function generate8DigitNumber(): string {
  return String(randomInt(0, 100000000)).padStart(8, '0');
}

export async function generateEcdhKeyPair(): Promise<CryptoKeyPair> {
  return subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']) as Promise<CryptoKeyPair>;
}

export async function exportPublicKeyB64(publicKey: CryptoKey): Promise<string> {
  const exported = await subtle.exportKey('jwk', publicKey);
  return bytesToBase64(utf8Encode(JSON.stringify(exported)) as unknown as Uint8Array);
}

export async function importPublicKeyB64(jwkB64: string): Promise<CryptoKey> {
  if (!jwkB64 || typeof jwkB64 !== 'string') throw new Error('Public Key nicht verfügbar');
  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(utf8Decode(base64ToBytes(jwkB64))) as JsonWebKey;
  } catch {
    throw new Error('Public Key nicht verfügbar');
  }
  const { kty, crv, x, y } = jwk;
  if (kty !== 'EC' || crv !== 'P-256' || !x || !y) throw new Error('Public Key nicht verfügbar');
  return subtle.importKey('jwk', { kty, crv, x, y }, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

export async function importPrivateJwk(jwk: JsonWebKey): Promise<CryptoKey> {
  return subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
}

async function derivePasswordKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const keyMaterial = await subtle.importKey('raw', utf8Encode(password) as unknown as BufferSource, { name: 'PBKDF2' }, false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  ) as Promise<CryptoKey>;
}

export async function encryptPrivateKey(privateKey: CryptoKey, password: string): Promise<string> {
  const jwk = await subtle.exportKey('jwk', privateKey);
  const salt = randomBytesBuf(16);
  const iv = randomBytesBuf(12);
  const aesKey = await derivePasswordKey(password, salt);
  const encryptedBuffer = await subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, aesKey, utf8Encode(JSON.stringify(jwk)) as unknown as BufferSource);
  return JSON.stringify({
    encryptedJwkB64: bytesToBase64(new Uint8Array(encryptedBuffer)),
    saltB64: bytesToBase64(salt),
    ivB64: bytesToBase64(iv)
  });
}

export async function decryptPrivateKey(encryptedDataStr: string, password: string): Promise<CryptoKey> {
  const encryptedData = JSON.parse(encryptedDataStr) as { encryptedJwkB64?: string; saltB64?: string; ivB64?: string };
  if (!encryptedData.encryptedJwkB64 || !encryptedData.saltB64 || !encryptedData.ivB64) {
    throw new Error('Schlüsseldaten unvollständig.');
  }
  const salt = base64ToBytes(encryptedData.saltB64);
  const iv = base64ToBytes(encryptedData.ivB64);
  const encryptedBytes = base64ToBytes(encryptedData.encryptedJwkB64);
  const aesKey = await derivePasswordKey(password, salt);
  let decrypted: ArrayBuffer;
  try {
    decrypted = await subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, aesKey, encryptedBytes as BufferSource);
  } catch {
    throw new Error('Entschlüsselung des privaten Schlüssels fehlgeschlagen.');
  }
  const jwk = JSON.parse(utf8Decode(new Uint8Array(decrypted))) as JsonWebKey;
  return importPrivateJwk(jwk);
}

export async function exportPrivateJwk(privateKey: CryptoKey): Promise<JsonWebKey> {
  return subtle.exportKey('jwk', privateKey);
}

export async function deriveSharedAesKey(privateKey: CryptoKey, peerPublicKey: CryptoKey): Promise<CryptoKey> {
  return subtle.deriveKey(
    { name: 'ECDH', public: peerPublicKey },
    privateKey as CryptoKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  ) as Promise<CryptoKey>;
}

export async function encryptPayload(text: string, sharedKey: CryptoKey, paddingEnabled: boolean): Promise<string> {
  const padded = padMessagePayload(text, paddingEnabled);
  const iv = randomBytesBuf(12);
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, sharedKey, utf8Encode(padded) as unknown as BufferSource);
  return JSON.stringify({ ivB64: bytesToBase64(iv), ciphertextB64: bytesToBase64(new Uint8Array(ciphertext)) });
}

export async function decryptPayload(payloadJsonOrObj: string | { ivB64?: string; ciphertextB64?: string }, sharedKey: CryptoKey): Promise<string> {
  if (!sharedKey) throw new Error('Kein Entschlüsselungsschlüssel vorhanden.');
  let data = payloadJsonOrObj;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data) as { ivB64?: string; ciphertextB64?: string };
    } catch {
      throw new Error('Verschlüsselte Nutzlast ist kein gültiges JSON.');
    }
  }
  if (!data || typeof data !== 'object' || typeof data.ivB64 !== 'string' || typeof data.ciphertextB64 !== 'string') {
    throw new Error('Verschlüsselte Nutzlast ist unvollständig.');
  }
  const iv = base64ToBytes(data.ivB64);
  const ciphertext = base64ToBytes(data.ciphertextB64);
  let decrypted: ArrayBuffer;
  try {
    decrypted = await subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, sharedKey, ciphertext as BufferSource);
  } catch {
    throw new Error('Entschlüsselung fehlgeschlagen (falscher Schlüssel oder beschädigte Nachricht).');
  }
  return unpadMessagePayload(utf8Decode(new Uint8Array(decrypted)));
}

export async function encryptMediaBytes(bytes: Uint8Array, sharedKey: CryptoKey): Promise<Uint8Array> {
  const iv = randomBytesBuf(12);
  const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, sharedKey, bytes as BufferSource));
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.length);
  return combined;
}

export async function decryptMediaBytes(combined: Uint8Array, sharedKey: CryptoKey): Promise<Uint8Array> {
  if (combined.length < 12 + 16) throw new Error('Ungültige verschlüsselte Datei.');
  const iv = combined.subarray(0, 12);
  const ciphertext = combined.subarray(12);
  try {
    const decrypted = await subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, sharedKey, ciphertext as BufferSource);
    return new Uint8Array(decrypted);
  } catch {
    throw new Error('Datei konnte nicht entschlüsselt werden.');
  }
}

export async function scryptDerive(password: string, salt: Uint8Array, params: ScryptParams = DEFAULT_SCRYPT): Promise<Uint8Array> {
  const maxmem = Math.max(256 * 1024 * 1024, params.N * params.r * 128 * 2 + 1024 * 1024);
  const out = await scryptAsync(password, salt, 32, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem
  });
  return new Uint8Array(out);
}

export async function importAesRawKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function aesGcmEncryptRaw(rawKey: Uint8Array, plaintext: Uint8Array, aad?: string): Promise<{ iv: string; ciphertext: string; tag: string }> {
  const key = await importAesRawKey(rawKey);
  const iv = randomBytesBuf(12);
  const params: AesGcmParams = { name: 'AES-GCM', iv: iv as BufferSource };
  if (aad) params.additionalData = utf8Encode(aad) as BufferSource;
  const combined = new Uint8Array(await subtle.encrypt(params, key, plaintext as BufferSource));
  const tag = combined.subarray(combined.length - 16);
  const ciphertext = combined.subarray(0, combined.length - 16);
  return { iv: bytesToBase64(iv), ciphertext: bytesToBase64(ciphertext), tag: bytesToBase64(tag) };
}

export async function aesGcmDecryptRaw(
  rawKey: Uint8Array,
  encrypted: { iv: string; ciphertext: string; tag: string },
  aad?: string
): Promise<Uint8Array> {
  const key = await importAesRawKey(rawKey);
  const iv = base64ToBytes(encrypted.iv);
  const ciphertext = base64ToBytes(encrypted.ciphertext);
  const tag = base64ToBytes(encrypted.tag);
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.length);
  const params: AesGcmParams = { name: 'AES-GCM', iv: iv as BufferSource };
  if (aad) params.additionalData = utf8Encode(aad) as BufferSource;
  return new Uint8Array(await subtle.decrypt(params, key, combined as BufferSource));
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function wipeBytes(buf: Uint8Array | null | undefined): void {
  if (!buf) return;
  try {
    buf.fill(0);
  } catch {
    // ignore
  }
}
