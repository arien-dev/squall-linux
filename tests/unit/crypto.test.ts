import { describe, expect, it } from 'vitest';
import { createCipheriv, createDecipheriv, createECDH, createHash, hkdfSync, webcrypto } from 'node:crypto';
import {
  buildEnvelopeAad,
  computeSenderKeyId,
  decryptMediaBytes,
  decryptPayload,
  decryptPayloadCompat,
  decryptPayloadV2,
  decryptPrivateKey,
  decryptPrivateKeyDetailed,
  deriveSharedAesKey,
  encryptMediaBytes,
  encryptPayload,
  encryptPayloadV2,
  encryptPrivateKey,
  exportPrivateJwk,
  exportPublicKeyB64,
  generateEcdhKeyPair,
  importPrivateJwk,
  importPublicKeyB64,
  LEGACY_PBKDF2_ITERATIONS,
  unlockAndMigratePrivateKey
} from '../../src/main/crypto/crypto';
import {
  base64ToBytes,
  bytesToBase64,
  CHAT_THEMES,
  computeSecurityNumber,
  getContrastTextColor,
  getKeyFingerprint,
  isSqf1,
  MAX_PLAINTEXT_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  MESSAGE_PADDING_BUCKET,
  padMediaSqf1,
  padMessagePayload,
  padMessagePayloadBuckets,
  SAFETY_NUMBER_ROUNDS,
  SAFETY_NUMBER_VERSION,
  sqf1PaddedLength,
  unpadMediaSqf1,
  unpadMessagePayload,
  utf8Decode,
  utf8Encode,
  VOICE_MASK_FILTERS
} from '../../src/shared/cryptoUtils';

function rawPublicPoint(pubKeyB64: string): Buffer {
  const jwk = JSON.parse(utf8Decode(base64ToBytes(pubKeyB64))) as { x: string; y: string };
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
}

function nodeSharedSecret(privateJwk: { d?: string }, peerPublicB64: string): Buffer {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(String(privateJwk.d || ''), 'base64url'));
  return ecdh.computeSecret(rawPublicPoint(peerPublicB64));
}

describe('E2EE Krypto (Web-kompatibel)', () => {
  it('erzeugt P-256 Schlüssel und verschlüsselt den Private Key mit Argon2id inkl. KDF-Kennzeichnung', async () => {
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
    expect(Object.keys(parsed).sort()).toEqual(['encryptedJwkB64', 'ivB64', 'kdf', 'saltB64', 'v']);
    expect(parsed.v).toBe(2);
    expect(parsed.kdf).toEqual({ name: 'argon2id', m: 19456, t: 2, p: 1, dkLen: 32 });
    expect(base64ToBytes(parsed.saltB64).length).toBe(16);
    expect(base64ToBytes(parsed.ivB64).length).toBe(12);

    const detail = await decryptPrivateKeyDetailed(encrypted, 'mein-passwort');
    expect(detail.legacyPbkdf2).toBe(false);
    expect(detail.kdf).toEqual({ name: 'argon2id', m: 19456, t: 2, p: 1, dkLen: 32 });
    const decryptedJwk = await exportPrivateJwk(detail.key);
    expect(decryptedJwk.d).toBeTruthy();
    expect(decryptedJwk.x).toBe(pubJwk.x);
    expect(decryptedJwk.y).toBe(pubJwk.y);

    const decryptedKey = await decryptPrivateKey(encrypted, 'mein-passwort');
    expect((await exportPrivateJwk(decryptedKey)).x).toBe(pubJwk.x);
    await expect(decryptPrivateKey(encrypted, 'falsch')).rejects.toThrow();
  });

  it('entschlüsselt bestehende PBKDF2-Vaults (ohne KDF-Kennzeichnung) weiter', async () => {
    const pair = await generateEcdhKeyPair();
    const jwk = await exportPrivateJwk(pair.privateKey);
    const salt = webcrypto.getRandomValues(new Uint8Array(16));
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const material = await webcrypto.subtle.importKey(
      'raw',
      utf8Encode('alt-passwort') as unknown as BufferSource,
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    const aesKey = await webcrypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: salt as BufferSource, iterations: LEGACY_PBKDF2_ITERATIONS, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    const ciphertext = await webcrypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      aesKey,
      utf8Encode(JSON.stringify(jwk)) as unknown as BufferSource
    );
    const legacyEncrypted = JSON.stringify({
      saltB64: bytesToBase64(salt),
      ivB64: bytesToBase64(iv),
      encryptedJwkB64: bytesToBase64(new Uint8Array(ciphertext))
    });

    const detail = await decryptPrivateKeyDetailed(legacyEncrypted, 'alt-passwort');
    expect(detail.legacyPbkdf2).toBe(true);
    expect(detail.kdf).toEqual({ name: 'pbkdf2', iterations: LEGACY_PBKDF2_ITERATIONS, hash: 'SHA-256' });
    const exported = await exportPrivateJwk(detail.key);
    expect(exported.x).toBe(jwk.x);
    expect(exported.y).toBe(jwk.y);
    await expect(decryptPrivateKeyDetailed(legacyEncrypted, 'falsch')).rejects.toThrow();

    // Transparente Migration: PBKDF2 -> Argon2id (wie beim Login via PATCH /api/profiles/update)
    const migrated = await unlockAndMigratePrivateKey(legacyEncrypted, 'alt-passwort');
    expect(migrated.legacyPbkdf2).toBe(true);
    expect(migrated.encryptedPrivateKey).toBeTruthy();
    const migratedParsed = JSON.parse(migrated.encryptedPrivateKey || '{}');
    expect(migratedParsed.v).toBe(2);
    expect(migratedParsed.kdf).toEqual({ name: 'argon2id', m: 19456, t: 2, p: 1, dkLen: 32 });
    const migratedDetail = await decryptPrivateKeyDetailed(migrated.encryptedPrivateKey || '', 'alt-passwort');
    expect(migratedDetail.legacyPbkdf2).toBe(false);
    expect((await exportPrivateJwk(migratedDetail.key)).x).toBe(jwk.x);
    const again = await unlockAndMigratePrivateKey(migrated.encryptedPrivateKey || '', 'alt-passwort');
    expect(again.legacyPbkdf2).toBe(false);
    expect(again.encryptedPrivateKey).toBeNull();
  });

  it('v1-Envelope bleibt kompatibel (Shared Secret = AES-256-GCM-Schlüssel, WebCrypto-Referenz)', async () => {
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
    expect(await decryptPayloadCompat(envelope, { legacySharedKey: keyBA })).toBe('Hallo SQUALL');
    expect(envelope.ciphertextB64).not.toContain('Hallo');
  });

  it('v2-Envelope: ephemeres ECDH, HKDF, AES-256-GCM, AAD, 512-Byte-Buckets, Server- und Android-Kompatibilität', async () => {
    const recipient = await generateEcdhKeyPair();
    const sender = await generateEcdhKeyPair();
    const recipientPub = await exportPublicKeyB64(recipient.publicKey);
    const senderPub = await exportPublicKeyB64(sender.publicKey);
    const senderKeyId = await computeSenderKeyId(senderPub);
    expect(senderKeyId).toMatch(/^[0-9a-f]{16}$/);

    const text = 'Geheime Nachricht v2 – äöü ß';
    const envStr = await encryptPayloadV2(text, {
      senderPrivateKey: sender.privateKey,
      recipientPublicKeyB64: recipientPub,
      senderKeyId,
      epoch: 7
    });
    const env = JSON.parse(envStr);
    expect(Object.keys(env).sort()).toEqual(['ciphertextB64', 'ephemeral_key', 'epoch', 'ivB64', 'sender_key_id', 'v']);
    expect(env.v).toBe(2);
    expect(env.sender_key_id).toBe(senderKeyId);
    expect(env.epoch).toBe(7);
    expect(env.ephemeral_key).toMatch(/^[A-Za-z0-9_-]{87}$/);
    const ephRaw = Buffer.from(env.ephemeral_key, 'base64url');
    expect(ephRaw.length).toBe(65);
    expect(ephRaw[0]).toBe(4);
    expect(env.ephemeral_key.length).toBeLessThanOrEqual(512);
    expect(env.sender_key_id.length).toBeLessThanOrEqual(128);
    expect(base64ToBytes(env.ivB64).length).toBe(12);
    expect((base64ToBytes(env.ciphertextB64).length - 16) % MESSAGE_PADDING_BUCKET).toBe(0);
    expect(envStr).not.toContain(text);
    expect(buildEnvelopeAad(senderKeyId, env.ivB64)).toBe(`squall-v2|${senderKeyId}|${env.ivB64}`);

    const decOpts = { recipientPrivateKey: recipient.privateKey, senderPublicKeyB64: senderPub, expectedSenderKeyId: senderKeyId };
    expect(await decryptPayloadV2(envStr, decOpts)).toBe(text);
    expect(await decryptPayloadCompat(envStr, decOpts)).toBe(text);

    // Der Server speichert ivB64/ciphertextB64 samt v2-Feldern und entfernt aad.
    const serverStored = JSON.stringify({
      v: env.v,
      ivB64: env.ivB64,
      ciphertextB64: env.ciphertextB64,
      ephemeral_key: env.ephemeral_key,
      sender_key_id: env.sender_key_id,
      epoch: env.epoch
    });
    expect(await decryptPayloadV2(serverStored, decOpts)).toBe(text);

    // Referenzprüfung mit Node-OpenSSL-Primitiven (entspricht dem Android-v2-Format).
    const recipientJwk = await exportPrivateJwk(recipient.privateKey);
    const refAuthBits = nodeSharedSecret(recipientJwk, senderPub);
    const refEph = createECDH('prime256v1');
    refEph.setPrivateKey(Buffer.from(String(recipientJwk.d || ''), 'base64url'));
    const refIkm = Buffer.concat([refEph.computeSecret(ephRaw), refAuthBits]);
    const refIv = Buffer.from(base64ToBytes(env.ivB64));
    const refKey = Buffer.from(hkdfSync('sha256', refIkm, refIv, Buffer.from(`squall-v2|${env.sender_key_id}|v2`), 32) as ArrayBuffer);
    const refCt = Buffer.from(base64ToBytes(env.ciphertextB64));
    const refDecipher = createDecipheriv('aes-256-gcm', refKey, refIv);
    refDecipher.setAAD(Buffer.from(`squall-v2|${env.sender_key_id}|${env.ivB64}`));
    refDecipher.setAuthTag(refCt.subarray(refCt.length - 16));
    const refPlain = Buffer.concat([refDecipher.update(refCt.subarray(0, refCt.length - 16)), refDecipher.final()]).toString('utf8');
    expect(unpadMessagePayload(refPlain)).toBe(text);

    const senderJwk = await exportPrivateJwk(sender.privateKey);
    const refSender = createECDH('prime256v1');
    refSender.setPrivateKey(Buffer.from(String(senderJwk.d || ''), 'base64url'));
    const refEphemeral = createECDH('prime256v1');
    const refEphemeralPub = refEphemeral.generateKeys();
    expect(refEphemeralPub.length).toBe(65);
    const refIkm2 = Buffer.concat([refEphemeral.computeSecret(rawPublicPoint(recipientPub)), refSender.computeSecret(rawPublicPoint(recipientPub))]);
    const refIv2 = webcrypto.getRandomValues(new Uint8Array(12));
    const refIv2B64 = bytesToBase64(refIv2);
    const refSenderKeyId = createHash('sha256').update(senderPub, 'utf8').digest('hex').slice(0, 16);
    expect(refSenderKeyId).toBe(senderKeyId);
    const refKey2 = Buffer.from(hkdfSync('sha256', refIkm2, Buffer.from(refIv2), Buffer.from(`squall-v2|${refSenderKeyId}|v2`), 32) as ArrayBuffer);
    const refCipher = createCipheriv('aes-256-gcm', refKey2, Buffer.from(refIv2));
    refCipher.setAAD(Buffer.from(`squall-v2|${refSenderKeyId}|${refIv2B64}`));
    const refPadded = padMessagePayloadBuckets('Von Android v2', MESSAGE_PADDING_BUCKET);
    const refCt2 = Buffer.concat([refCipher.update(Buffer.from(refPadded, 'utf8')), refCipher.final()]);
    const androidEnv = JSON.stringify({
      v: 2,
      ivB64: refIv2B64,
      ciphertextB64: Buffer.concat([refCt2, refCipher.getAuthTag()]).toString('base64'),
      ephemeral_key: refEphemeralPub.toString('base64url'),
      sender_key_id: refSenderKeyId,
      epoch: 0
    });
    expect(await decryptPayloadV2(androidEnv, decOpts)).toBe('Von Android v2');

    // Falsche Sender-Key-ID, falscher Absender-/Empfängerschlüssel, manipulierte Daten
    await expect(decryptPayloadV2(envStr, { ...decOpts, expectedSenderKeyId: '0000000000000000' })).rejects.toThrow();
    const other = await generateEcdhKeyPair();
    const otherPub = await exportPublicKeyB64(other.publicKey);
    await expect(decryptPayloadV2(envStr, { ...decOpts, senderPublicKeyB64: otherPub })).rejects.toThrow();
    await expect(decryptPayloadV2(envStr, { ...decOpts, recipientPrivateKey: other.privateKey })).rejects.toThrow();
    await expect(decryptPayloadV2(JSON.stringify({ ...env, aad: 'falsch' }), decOpts)).rejects.toThrow();
    const tamperedCt = Buffer.from(base64ToBytes(env.ciphertextB64));
    tamperedCt[0] ^= 0xff;
    await expect(decryptPayloadV2(JSON.stringify({ ...env, ciphertextB64: tamperedCt.toString('base64') }), decOpts)).rejects.toThrow();

    // Zwei Nachrichten nutzen unterschiedliche ephemere Schlüssel
    const env2 = JSON.parse(
      await encryptPayloadV2(text, { senderPrivateKey: sender.privateKey, recipientPublicKeyB64: recipientPub, senderKeyId, epoch: 7 })
    );
    expect(env2.ephemeral_key).not.toBe(env.ephemeral_key);
    expect(env2.ciphertextB64).not.toBe(env.ciphertextB64);
  });

  it('Padding: Legacy 2048/1024 bleibt, v2 immer 512-Byte-Buckets', () => {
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

    for (const len of [1, 200, 600, 1500, 5000]) {
      const text = 'y'.repeat(len);
      const padded = padMessagePayloadBuckets(text);
      const bytes = utf8Encode(padded);
      expect(bytes.length % MESSAGE_PADDING_BUCKET).toBe(0);
      expect(bytes.length).toBeGreaterThanOrEqual(MESSAGE_PADDING_BUCKET);
      expect(unpadMessagePayload(padded)).toBe(text);
    }
  });

  it('Datei-/Sprachnachrichten: SQF1 + 4-Byte-Länge, 4-KiB-Buckets, Legacy-Fallback', async () => {
    const a = await generateEcdhKeyPair();
    const b = await generateEcdhKeyPair();
    const c = await generateEcdhKeyPair();
    const bPub = await importPublicKeyB64(await exportPublicKeyB64(b.publicKey));
    const cPub = await importPublicKeyB64(await exportPublicKeyB64(c.publicKey));
    const keyAB = await deriveSharedAesKey(a.privateKey, bPub);
    const keyAC = await deriveSharedAesKey(a.privateKey, cPub);

    const data = new Uint8Array([1, 2, 3, 4, 250, 251, 252, 0, 99]);
    const combined = await encryptMediaBytes(data, keyAB);
    expect(combined.length).toBe(12 + 16 + sqf1PaddedLength(data.length));
    expect((combined.length - 28) % 4096).toBe(0);
    expect(combined.length - 28).toBeGreaterThanOrEqual(4096);
    expect([...combined.subarray(0, 12)]).not.toEqual([...data.subarray(0, 9)]);
    const decrypted = await decryptMediaBytes(combined, keyAB);
    expect([...decrypted]).toEqual([...data]);
    await expect(decryptMediaBytes(combined, keyAC)).rejects.toThrow();

    const big = new Uint8Array(5000).fill(7);
    const bigCombined = await encryptMediaBytes(big, keyAB);
    expect(bigCombined.length).toBe(12 + 16 + 8192);
    expect([...(await decryptMediaBytes(bigCombined, keyAB))]).toEqual([...big]);

    const sqf1 = padMediaSqf1(data);
    expect(isSqf1(sqf1)).toBe(true);
    expect(utf8Decode(sqf1.subarray(0, 4))).toBe('SQF1');
    expect(new DataView(sqf1.buffer).getUint32(4, false)).toBe(data.length);
    expect(sqf1.length % 4096).toBe(0);
    expect([...unpadMediaSqf1(sqf1)]).toEqual([...data]);
    expect([...unpadMediaSqf1(data)]).toEqual([...data]);

    // Legacy: ungepaddete Datei (ohne SQF1) mit IV || Ciphertext bleibt lesbar
    const bits = await webcrypto.subtle.deriveBits({ name: 'ECDH', public: bPub as any }, a.privateKey as any, 256);
    const rawKey = await webcrypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const rawCt = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, rawKey, data as unknown as BufferSource));
    const legacyCombined = new Uint8Array(iv.length + rawCt.length);
    legacyCombined.set(iv, 0);
    legacyCombined.set(rawCt, iv.length);
    expect([...(await decryptMediaBytes(legacyCombined, rawKey as unknown as CryptoKey))]).toEqual([...data]);

    expect(MAX_PLAINTEXT_UPLOAD_BYTES).toBe(MAX_UPLOAD_BYTES - 28);
    expect(MAX_PLAINTEXT_UPLOAD_BYTES).toBe(25 * 1024 * 1024 - 28);
    expect(MAX_UPLOAD_BYTES).toBe(25 * 1024 * 1024);
  });

  it('Safety Number SQUALL-SN-v2 (5200 Runden) ist symmetrisch', async () => {
    const pair1 = await generateEcdhKeyPair();
    const pair2 = await generateEcdhKeyPair();
    const k1 = await exportPublicKeyB64(pair1.publicKey);
    const k2 = await exportPublicKeyB64(pair2.publicKey);
    expect(SAFETY_NUMBER_VERSION).toBe('SQUALL-SN-v2');
    expect(SAFETY_NUMBER_ROUNDS).toBe(5200);
    const g12 = await computeSecurityNumber(k1, k2);
    const g21 = await computeSecurityNumber(k2, k1);
    expect(g12).toEqual(g21);
    expect(g12).toHaveLength(12);
    for (const g of g12) expect(g).toMatch(/^\d{5}$/);
    const g11 = await computeSecurityNumber(k1, k1);
    expect(g11).not.toEqual(g12);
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
