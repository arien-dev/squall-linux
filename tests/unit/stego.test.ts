import { describe, expect, it } from 'vitest';
import { stegoDecodePixels, stegoEncodePixels } from '../../src/shared/cryptoUtils';

function makeRgba(pixels: number): Uint8Array {
  const out = new Uint8Array(pixels * 4);
  for (let i = 0; i < out.length; i++) out[i] = (i * 37) % 256;
  return out;
}

describe('Steganografie (LSB RGB)', () => {
  it('Roundtrip mit Präfix AEGIS_STEGO: und Alpha unverändert', () => {
    const rgba = makeRgba(200);
    const envelope = JSON.stringify({ ivB64: 'AAAA', ciphertextB64: 'BBBB' });
    const encoded = stegoEncodePixels(rgba, envelope);
    expect(encoded.length).toBe(rgba.length);
    for (let i = 3; i < rgba.length; i += 4) expect(encoded[i]).toBe(rgba[i]);
    const decoded = stegoDecodePixels(encoded);
    expect(decoded).toBe(envelope);
  });

  it('liefert null für Bilder ohne Stego und wirft bei zu kleinem Bild', () => {
    const rgba = makeRgba(60);
    expect(stegoDecodePixels(rgba)).toBeNull();
    expect(() => stegoEncodePixels(makeRgba(4), 'x'.repeat(100))).toThrow('zu klein');
  });

  it('Kompatibilitätsvektor: MSB-first in LSBs, Alpha wird übersprungen', () => {
    const big = new Uint8Array(4 * 80).fill(0);
    const encoded = stegoEncodePixels(big, '{}');
    // Referenzdecoder unabhängig von der Implementierung: Kanal k liegt bei Byte k + floor(k/3)
    const bitAt = (k: number): number => encoded[k + Math.floor(k / 3)] & 1;
    const bytes: number[] = [];
    for (let i = 0; i < 4 + 14; i++) {
      let v = 0;
      for (let b = 0; b < 8; b++) v = (v << 1) | bitAt(i * 8 + b);
      bytes.push(v);
    }
    const len = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    expect(len).toBe(14);
    expect(Buffer.from(bytes.slice(4)).toString('utf8')).toBe('AEGIS_STEGO:{}');
    for (let i = 3; i < encoded.length; i += 4) expect(encoded[i]).toBe(big[i]);
    expect(big.every((b) => b === 0)).toBe(true);
    expect(stegoDecodePixels(encoded)).toBe('{}');
  });
});
