import { webcrypto, randomBytes, randomInt, scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { argon2idAsync } from '@noble/hashes/argon2.js';
import {
  base64ToBytes,
  bytesToBase64,
  MEDIA_PADDING_BUCKET,
  MESSAGE_PADDING_BUCKET,
  padMediaSqf1,
  padMessagePayload,
  padMessagePayloadBuckets,
  unpadMediaSqf1,
  unpadMessagePayload,
  utf8Decode,
  utf8Encode
} from '../../shared/cryptoUtils';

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

export interface Argon2idParams {
  name: 'argon2id';
  m: number;
  t: number;
  p: number;
  dkLen: number;
}

export interface Pbkdf2Params {
  name: 'pbkdf2';
  iterations: number;
  hash: 'SHA-256';
}

export type PrivateKeyKdfParams = Argon2idParams | Pbkdf2Params;

export const DEFAULT_ARGON2ID: Argon2idParams = { name: 'argon2id', m: 19456, t: 2, p: 1, dkLen: 32 };
export const LEGACY_PBKDF2_ITERATIONS = 100000;
const PRIVATE_KEY_V2_AAD = 'squall-private-key-v2';

export const ENVELOPE_V2_VERSION = 2;
export const ENVELOPE_V2_HKDF_SALT = 'squall-e2ee-v2-hkdf-salt';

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

function assertArgon2idParams(params: Argon2idParams): void {
  if (params.name !== 'argon2id') throw new Error('Ungültige KDF-Parameter.');
  if (!Number.isInteger(params.m) || params.m < 19456) throw new Error('Argon2id-Speicherkosten zu niedrig (min. 19456 KiB).');
  if (!Number.isInteger(params.t) || params.t < 2) throw new Error('Argon2id-Iterationen zu niedrig (min. 2).');
  if (!Number.isInteger(params.p) || params.p < 1) throw new Error('Ungültige Argon2id-Parallelität.');
  if (params.dkLen !== 32) throw new Error('Ungültige Argon2id-Schlüssellänge.');
}

async function deriveArgon2idKey(password: string, salt: Uint8Array, params: Argon2idParams): Promise<Uint8Array> {
  return argon2idAsync(utf8Encode(password), salt, {
    m: params.m,
    t: params.t,
    p: params.p,
    dkLen: params.dkLen
  });
}

async function deriveLegacyPbkdf2Key(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const keyMaterial = await subtle.importKey('raw', utf8Encode(password) as unknown as BufferSource, { name: 'PBKDF2' }, false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  ) as Promise<CryptoKey>;
}

/**
 * Verschlüsselt den privaten JWK mit Argon2id (m=19456 KiB, t=2, p=1) und AES-256-GCM.
 * Die KDF-Parameter werden im Vault-JSON mitgeschrieben.
 */
export async function encryptPrivateKey(
  privateKey: CryptoKey,
  password: string,
  params: Argon2idParams = DEFAULT_ARGON2ID
): Promise<string> {
  assertArgon2idParams(params);
  const jwk = await subtle.exportKey('jwk', privateKey);
  const salt = randomBytesBuf(16);
  const iv = randomBytesBuf(12);
  const kdf: Argon2idParams = { name: 'argon2id', m: params.m, t: params.t, p: params.p, dkLen: params.dkLen };
  const rawKey = await deriveArgon2idKey(password, salt, kdf);
  try {
    const aesKey = await importAesRawKey(rawKey);
    const encryptedBuffer = await subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: utf8Encode(PRIVATE_KEY_V2_AAD) as BufferSource },
      aesKey,
      utf8Encode(JSON.stringify(jwk)) as unknown as BufferSource
    );
    return JSON.stringify({
      v: 2,
      kdf,
      saltB64: bytesToBase64(salt),
      ivB64: bytesToBase64(iv),
      encryptedJwkB64: bytesToBase64(new Uint8Array(encryptedBuffer))
    });
  } finally {
    wipeBytes(rawKey);
  }
}

export interface DecryptedPrivateKey {
  key: CryptoKey;
  legacyPbkdf2: boolean;
  kdf: PrivateKeyKdfParams;
}

/**
 * Entschlüsselt einen privaten Schlüssel. Unterstützt Argon2id (v2) und
 * bestehende PBKDF2-SHA256-Vaults (ohne KDF-Kennzeichnung oder mit kdf.name=pbkdf2).
 */
export async function decryptPrivateKeyDetailed(encryptedDataStr: string, password: string): Promise<DecryptedPrivateKey> {
  let encryptedData: {
    v?: number;
    kdf?: Partial<Argon2idParams> & Partial<Pbkdf2Params> & { name?: string };
    encryptedJwkB64?: string;
    saltB64?: string;
    ivB64?: string;
  };
  try {
    encryptedData = JSON.parse(encryptedDataStr) as typeof encryptedData;
  } catch {
    throw new Error('Schlüsseldaten unvollständig.');
  }
  if (!encryptedData || !encryptedData.encryptedJwkB64 || !encryptedData.saltB64 || !encryptedData.ivB64) {
    throw new Error('Schlüsseldaten unvollständig.');
  }
  const salt = base64ToBytes(encryptedData.saltB64);
  const iv = base64ToBytes(encryptedData.ivB64);
  const encryptedBytes = base64ToBytes(encryptedData.encryptedJwkB64);
  const rawKdf = encryptedData.kdf;
  let aesKey: CryptoKey;
  let legacyPbkdf2 = false;
  let kdf: PrivateKeyKdfParams;

  if (rawKdf && rawKdf.name === 'argon2id') {
    const params: Argon2idParams = {
      name: 'argon2id',
      m: Number(rawKdf.m),
      t: Number(rawKdf.t),
      p: Number(rawKdf.p),
      dkLen: Number(rawKdf.dkLen) || 32
    };
    assertArgon2idParams(params);
    const rawKey = await deriveArgon2idKey(password, salt, params);
    try {
      aesKey = await importAesRawKey(rawKey);
    } finally {
      wipeBytes(rawKey);
    }
    kdf = params;
  } else if (!rawKdf || rawKdf.name === 'pbkdf2') {
    const iterations = Number(rawKdf?.iterations) > 0 ? Math.trunc(Number(rawKdf?.iterations)) : LEGACY_PBKDF2_ITERATIONS;
    aesKey = await deriveLegacyPbkdf2Key(password, salt, iterations);
    legacyPbkdf2 = true;
    kdf = { name: 'pbkdf2', iterations, hash: 'SHA-256' };
  } else {
    throw new Error('Nicht unterstützter Schlüssel-KDF.');
  }

  const decryptParams: AesGcmParams = { name: 'AES-GCM', iv: iv as BufferSource };
  if (encryptedData.v === 2) decryptParams.additionalData = utf8Encode(PRIVATE_KEY_V2_AAD) as BufferSource;
  let decrypted: ArrayBuffer;
  try {
    decrypted = await subtle.decrypt(decryptParams, aesKey, encryptedBytes as BufferSource);
  } catch {
    throw new Error('Entschlüsselung des privaten Schlüssels fehlgeschlagen.');
  }
  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(utf8Decode(new Uint8Array(decrypted))) as JsonWebKey;
  } catch {
    throw new Error('Entschlüsselung des privaten Schlüssels fehlgeschlagen.');
  }
  const key = await importPrivateJwk(jwk);
  return { key, legacyPbkdf2, kdf };
}

export async function decryptPrivateKey(encryptedDataStr: string, password: string): Promise<CryptoKey> {
  const result = await decryptPrivateKeyDetailed(encryptedDataStr, password);
  return result.key;
}

export interface PrivateKeyMigrationResult {
  key: CryptoKey;
  /** Neu mit Argon2id verschlüsselter Private Key, falls der Altbestand PBKDF2 nutzte. */
  encryptedPrivateKey: string | null;
  legacyPbkdf2: boolean;
  kdf: PrivateKeyKdfParams;
}

/**
 * Entschlüsselt einen privaten Schlüssel und verschlüsselt ihn bei einem
 * bestehenden PBKDF2-Vault sofort transparent mit Argon2id neu.
 */
export async function unlockAndMigratePrivateKey(encryptedDataStr: string, password: string): Promise<PrivateKeyMigrationResult> {
  const detail = await decryptPrivateKeyDetailed(encryptedDataStr, password);
  if (!detail.legacyPbkdf2) {
    return { key: detail.key, encryptedPrivateKey: null, legacyPbkdf2: false, kdf: detail.kdf };
  }
  const encryptedPrivateKey = await encryptPrivateKey(detail.key, password);
  return { key: detail.key, encryptedPrivateKey, legacyPbkdf2: true, kdf: DEFAULT_ARGON2ID };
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

/** v1-Envelope (Legacy): direkt abgeleiteter ECDH-AES-Schlüssel, IV + AES-GCM. */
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

// ---------------------------------------------------------------------------
// v2-Envelope: ephemeres ECDH P-256 pro Nachricht, HKDF-SHA-256, AES-256-GCM, AAD
// ---------------------------------------------------------------------------

export function buildEnvelopeAad(senderKeyId: string, epoch: number): string {
  return `squall-e2ee-v2|sender_key_id=${senderKeyId}|epoch=${epoch}`;
}

/** Stabile Schlüsselkennung (erste 16 Bytes SHA-256, hex) für sender_key_id. */
export async function computeSenderKeyId(pubKeyB64: string): Promise<string> {
  const digest = await subtle.digest('SHA-256', utf8Encode(String(pubKeyB64 || '')) as unknown as BufferSource);
  return Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function deriveV2MessageKey(sharedSecret: Uint8Array, senderKeyId: string, epoch: number): Promise<CryptoKey> {
  const ikm = await subtle.importKey('raw', sharedSecret as BufferSource, { name: 'HKDF' }, false, ['deriveKey']);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: utf8Encode(ENVELOPE_V2_HKDF_SALT) as BufferSource,
      info: utf8Encode(`squall-e2ee-v2|${senderKeyId}|epoch=${epoch}`) as BufferSource
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  ) as Promise<CryptoKey>;
}

export interface EncryptEnvelopeV2Options {
  recipientPublicKeyB64: string;
  senderKeyId: string;
  epoch: number;
}

export async function encryptPayloadV2(text: string, opts: EncryptEnvelopeV2Options): Promise<string> {
  const epoch = Number.isFinite(opts.epoch) ? Math.trunc(opts.epoch) : 1;
  const senderKeyId = String(opts.senderKeyId || '');
  if (!senderKeyId) throw new Error('Sender-Key-ID fehlt.');
  const recipientPublicKey = await importPublicKeyB64(opts.recipientPublicKeyB64);
  const ephemeral = await generateEcdhKeyPair();
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: recipientPublicKey }, ephemeral.privateKey, 256));
  try {
    const aesKey = await deriveV2MessageKey(shared, senderKeyId, epoch);
    const padded = padMessagePayloadBuckets(text, MESSAGE_PADDING_BUCKET);
    const iv = randomBytesBuf(12);
    const aad = buildEnvelopeAad(senderKeyId, epoch);
    const ciphertext = new Uint8Array(
      await subtle.encrypt(
        { name: 'AES-GCM', iv: iv as BufferSource, additionalData: utf8Encode(aad) as BufferSource },
        aesKey,
        utf8Encode(padded) as unknown as BufferSource
      )
    );
    const ephemeralKey = await exportPublicKeyB64(ephemeral.publicKey);
    return JSON.stringify({
      v: ENVELOPE_V2_VERSION,
      ephemeral_key: ephemeralKey,
      sender_key_id: senderKeyId,
      epoch,
      aad,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(ciphertext)
    });
  } finally {
    wipeBytes(shared);
  }
}

export interface DecryptEnvelopeV2Options {
  recipientPrivateKey: CryptoKey;
  expectedSenderKeyId?: string;
}

export async function decryptPayloadV2(
  payloadJsonOrObj: string | Record<string, unknown>,
  opts: DecryptEnvelopeV2Options
): Promise<string> {
  if (!opts.recipientPrivateKey) throw new Error('Kein Entschlüsselungsschlüssel vorhanden.');
  let env: Record<string, unknown>;
  if (typeof payloadJsonOrObj === 'string') {
    try {
      env = JSON.parse(payloadJsonOrObj) as Record<string, unknown>;
    } catch {
      throw new Error('Verschlüsselte Nutzlast ist kein gültiges JSON.');
    }
  } else {
    env = payloadJsonOrObj;
  }
  if (!env || Number(env.v) !== ENVELOPE_V2_VERSION) throw new Error('Kein v2-Envelope.');
  if (typeof env.ephemeral_key !== 'string' || !env.ephemeral_key) throw new Error('Ephemerer Schlüssel fehlt.');
  if (typeof env.sender_key_id !== 'string' || !env.sender_key_id) throw new Error('Sender-Key-ID fehlt.');
  if (typeof env.epoch !== 'number' || !Number.isFinite(env.epoch)) throw new Error('Epoch fehlt.');
  if (typeof env.iv !== 'string' || typeof env.ciphertext !== 'string') throw new Error('Verschlüsselte Nutzlast ist unvollständig.');
  const epoch = Math.trunc(env.epoch);
  if (opts.expectedSenderKeyId && env.sender_key_id !== opts.expectedSenderKeyId) {
    throw new Error('Absender-Schlüssel-ID stimmt nicht überein.');
  }
  const expectedAad = buildEnvelopeAad(env.sender_key_id, epoch);
  if (typeof env.aad === 'string' && env.aad !== expectedAad) {
    throw new Error('AAD stimmt nicht überein.');
  }
  const ephemeralPublic = await importPublicKeyB64(env.ephemeral_key);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: ephemeralPublic }, opts.recipientPrivateKey, 256));
  try {
    const aesKey = await deriveV2MessageKey(shared, env.sender_key_id, epoch);
    const iv = base64ToBytes(env.iv);
    const ciphertext = base64ToBytes(env.ciphertext);
    let decrypted: ArrayBuffer;
    try {
      decrypted = await subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource, additionalData: utf8Encode(expectedAad) as BufferSource },
        aesKey,
        ciphertext as BufferSource
      );
    } catch {
      throw new Error('Entschlüsselung fehlgeschlagen (falscher Schlüssel oder beschädigte Nachricht).');
    }
    return unpadMessagePayload(utf8Decode(new Uint8Array(decrypted)));
  } finally {
    wipeBytes(shared);
  }
}

export interface DecryptCompatOptions {
  legacySharedKey?: CryptoKey | null;
  recipientPrivateKey?: CryptoKey | null;
  expectedSenderKeyId?: string;
}

/** Entschlüsselt v2-Envelopes und weiterhin v1-Envelopes. */
export async function decryptPayloadCompat(
  payloadJsonOrObj: string | Record<string, unknown>,
  opts: DecryptCompatOptions
): Promise<string> {
  let obj: unknown = payloadJsonOrObj;
  if (typeof payloadJsonOrObj === 'string') {
    try {
      obj = JSON.parse(payloadJsonOrObj);
    } catch {
      throw new Error('Verschlüsselte Nutzlast ist kein gültiges JSON.');
    }
  }
  if (obj && typeof obj === 'object' && Number((obj as { v?: unknown }).v) === ENVELOPE_V2_VERSION) {
    if (!opts.recipientPrivateKey) throw new Error('Kein Entschlüsselungsschlüssel vorhanden.');
    return decryptPayloadV2(obj as Record<string, unknown>, {
      recipientPrivateKey: opts.recipientPrivateKey,
      expectedSenderKeyId: opts.expectedSenderKeyId
    });
  }
  if (!opts.legacySharedKey) throw new Error('Kein Entschlüsselungsschlüssel vorhanden.');
  return decryptPayload(obj as { ivB64?: string; ciphertextB64?: string }, opts.legacySharedKey);
}

// ---------------------------------------------------------------------------
// Medien: SQF1-Padding (4 KiB-Buckets) + AES-256-GCM mit geteiltem Schlüssel
// ---------------------------------------------------------------------------

export async function encryptMediaBytes(bytes: Uint8Array, sharedKey: CryptoKey): Promise<Uint8Array> {
  const padded = padMediaSqf1(bytes, MEDIA_PADDING_BUCKET);
  const iv = randomBytesBuf(12);
  const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, sharedKey, padded as BufferSource));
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
    return unpadMediaSqf1(new Uint8Array(decrypted));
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
