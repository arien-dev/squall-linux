import { describe, expect, it } from 'vitest';
import { webcrypto } from 'node:crypto';
import {
  decryptMediaBytes,
  decryptPayload,
  decryptPrivateKey,
  deriveSharedAesKey,
  encryptMediaBytes,
  encryptPayload,
  encryptPrivateKey,
  exportPrivateJwk,
  exportPublicKeyB64,
  generateEcdhKeyPair,
  importPrivateJwk,
  importPublicKeyB64
} from '../../src/main/crypto/crypto';
import {
  base64ToBytes,
  bytesToBase64,
  CHAT_THEMES,
  computeSecurityNumber,
  getContrastTextColor,
  getKeyFingerprint,
  MAX_PLAINTEXT_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  padMessagePayload,
  unpadMessagePayload,
  utf8Decode,
  utf8Encode,
  VOICE_MASK_FILTERS
} from '../../src/shared/cryptoUtils';

describe('E2EE Krypto (Web-kompatibel)', () => {
  it('erzeugt P-256 Schlüssel, öffentlicher Schlüssel ohne d, verschlüsselter Private Key', async () => {
    const pair = await generateEcdhKeyPair();
    const pubB64 = await exportPublicKeyB64(pair.publicKey);
    const pubJwk = JSON.parse(utf8Decode(base64ToBytes(pubB64)));
    expect(pubJwk.kty).toBe('EC');
    expect(pubJwk.crv).toBe('P-256');
    expect(pubJwk.x).toBeTruthy();
    expect(pubJwk.y).toBeTruthy();
    expect(pubJwk.d).toBeUndefined();

    const encrypted = await encryptPrivateKey(pair.privateKey, 'mein-passwort');
    const parsed = JSON.parse(encrypted);
    expect(Object.keys(parsed).sort()).toEqual(['encryptedJwkB64', 'ivB64', 'saltB64']);
    expect(base64ToBytes(parsed.saltB64).length).toBe(16);
    expect(base64ToBytes(parsed.ivB64).length).toBe(12);

    const decryptedKey = await decryptPrivateKey(encrypted, 'mein-passwort');
    const decryptedJwk = await exportPrivateJwk(decryptedKey);
    expect(decryptedJwk.d).toBeTruthy();
    expect(decryptedJwk.x).toBe(pubJwk.x);
    expect(decryptedJwk.y).toBe(pubJwk.y);

    await expect(decryptPrivateKey(encrypted, 'falsch')).rejects.toThrow();
  });

  it('Shared Secret ist direkt AES-256-GCM-Schlüssel und entspricht WebCrypto', async () => {
    const a = await generateEcdhKeyPair();
    const b = await generateEcdhKeyPair();
    const bPub = await importPublicKeyB64(await exportPublicKeyB64(b.publicKey));
    const aPub = await importPublicKeyB64(await exportPublicKeyB64(a.publicKey));
    const keyAB = await deriveSharedAesKey(a.privateKey, bPub);
    const keyBA = await deriveSharedAesKey(b.privateKey, aPub);

    // Referenz: ECDH deriveBits + raw AES-Import (wie WebCrypto deriveKey)
    const bitsAB = new Uint8Array(await webcrypto.subtle.deriveBits({ name: 'ECDH', public: bPub as any }, a.privateKey as any, 256));
    const refKey = await webcrypto.subtle.importKey('raw', bitsAB, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const refCt = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, refKey, utf8Encode('referenz') as unknown as BufferSource);
    const plain = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv }, keyBA as any, refCt);
    expect(utf8Decode(new Uint8Array(plain))).toBe('referenz');

    const envelope = JSON.parse(await encryptPayload('Hallo SQUALL', keyAB, false));
    expect(typeof envelope.ivB64).toBe('string');
    expect(base64ToBytes(envelope.ivB64).length).toBe(12);
    expect(await decryptPayload(envelope, keyBA)).toBe('Hallo SQUALL');
    expect(envelope.ciphertextB64).not.toContain('Hallo');
  });

  it('Padding entspricht app.js Zielgrößen und ist symmetrisch', () => {
    for (const len of [1, 100, 1900, 1947, 1948, 2000, 3000]) {
      const text = 'x'.repeat(len);
      const padded = padMessagePayload(text, true);
      const initial = utf8Encode(text).length;
      let target = 2048;
      while (target <= initial + 100) target += 1024;
      expect(utf8Encode(padded).length).toBe(target);
      const obj = JSON.parse(padded);
      expect(obj.type).toBe('padded_msg');
      expect(obj.payload).toBe(text);
      expect(/^[A-Za-z0-9]*$/.test(obj.pad)).toBe(true);
      expect(unpadMessagePayload(padded)).toBe(text);
    }
    expect(padMessagePayload('normal', false)).toBe('normal');
    expect(unpadMessagePayload('normal')).toBe('normal');
  });

  it('Medienverschlüsselung IV||Ciphertext, falscher Schlüssel schlägt fehl', async () => {
    const a = await generateEcdhKeyPair();
    const b = await generateEcdhKeyPair();
    const c = await generateEcdhKeyPair();
    const bPub = await importPublicKeyB64(await exportPublicKeyB64(b.publicKey));
    const cPub = await importPublicKeyB64(await exportPublicKeyB64(c.publicKey));
    const keyAB = await deriveSharedAesKey(a.privateKey, bPub);
    const keyAC = await deriveSharedAesKey(a.privateKey, cPub);
    const data = new Uint8Array([1, 2, 3, 4, 250, 251, 252, 0, 99]);
    const combined = await encryptMediaBytes(data, keyAB);
    expect(combined.length).toBe(data.length + 12 + 16);
    expect([...combined.subarray(0, 12)]).not.toEqual([...data.subarray(0, 9)].concat([]).slice(0, 12));
    const decrypted = await decryptMediaBytes(combined, keyAB);
    expect([...decrypted]).toEqual([...data]);
    await expect(decryptMediaBytes(combined, keyAC)).rejects.toThrow();
    expect(MAX_PLAINTEXT_UPLOAD_BYTES).toBe(MAX_UPLOAD_BYTES - 28);
    expect(MAX_PLAINTEXT_UPLOAD_BYTES).toBe(25 * 1024 * 1024 - 28);
    expect(MAX_UPLOAD_BYTES).toBe(25 * 1024 * 1024);
  });

  it('Sicherheitsnummer und Fingerprint', async () => {
    const pair1 = await generateEcdhKeyPair();
    const pair2 = await generateEcdhKeyPair();
    const k1 = await exportPublicKeyB64(pair1.publicKey);
    const k2 = await exportPublicKeyB64(pair2.publicKey);
    const g12 = await computeSecurityNumber(k1, k2);
    const g21 = await computeSecurityNumber(k2, k1);
    expect(g12).toEqual(g21);
    expect(g12).toHaveLength(12);
    for (const g of g12) expect(g).toMatch(/^\d{5}$/);
    const fp = await getKeyFingerprint(k1);
    expect(fp).toMatch(/^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
  });

  it('Base64/Roundtrip und private JWK Import', async () => {
    const bytes = new Uint8Array([0, 1, 2, 254, 255, 128, 64]);
    expect([...base64ToBytes(bytesToBase64(bytes))]).toEqual([...bytes]);
    const pair = await generateEcdhKeyPair();
    const jwk = await exportPrivateJwk(pair.privateKey);
    const imported = await importPrivateJwk(jwk);
    expect(imported.type).toBe('private');
  });

  it('Voice-Mask-Parameter und Theme-Kontrast', () => {
    expect(VOICE_MASK_FILTERS).toEqual([
      { type: 'lowshelf', frequency: 350, gain: 14 },
      { type: 'highpass', frequency: 120, gain: 0 },
      { type: 'peaking', frequency: 800, Q: 3.0, gain: 10 }
    ]);
    expect(getContrastTextColor('#ffffff')).toBe('#111b21');
    expect(getContrastTextColor('#000000')).toBe('#ffffff');
    expect(getContrastTextColor('#ffe1c7')).toBe('#111b21');
    expect(getContrastTextColor('#0c4a6e')).toBe('#ffffff');
    expect(getContrastTextColor('#zzz')).toBe('#111b21');
    expect(CHAT_THEMES.ocean.light.ownBubble).toBe('#cfe8ff');
    expect(CHAT_THEMES.midnight.light.chatBg).toBe('#071318');
  });
});
