import { join } from 'node:path';
import { DEFAULT_SCRYPT, scryptDerive, randomBytesBuf, constantTimeEqual } from '../crypto/crypto';
import { base64ToBytes, bytesToBase64 } from '../../shared/cryptoUtils';
import { ensurePrivateDir, readJsonFile, writePrivateFileAtomic } from './files';
import type { ScryptParams } from '../crypto/crypto';

export interface PanicVerifier {
  kdf: ScryptParams;
  salt: string;
  hash: string;
}

export interface FailedAttemptState {
  count: number;
  lockedUntilMs: number;
}

export interface DeadmanState {
  mode: 'off' | '24h' | '48h' | '7d';
  last_activity_epoch_ms: number;
}

export interface KeyringWrap {
  quickKeyEncrypted: string;
  iv: string;
  ciphertext: string;
  tag: string;
}

export interface SafetyFile {
  panicVerifier?: PanicVerifier;
  deadman: DeadmanState;
  failed: FailedAttemptState;
  keyringWrap?: KeyringWrap | null;
  sessionTokenEncrypted?: string | null;
}

const LEGACY_PASSKEY_FIELD = /passkey|webauthn/i;

/** Entfernt alle Alt-Felder mit Passkey-/WebAuthn-Bezug rekursiv aus gespeicherten Daten. */
export function stripLegacyPasskeyFields<T>(value: T): { value: T; changed: boolean } {
  let changed = false;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item));
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (LEGACY_PASSKEY_FIELD.test(key)) {
          changed = true;
          continue;
        }
        out[key] = walk(val);
      }
      return out;
    }
    return node;
  };
  return { value: walk(value) as T, changed };
}

export interface PrefsFile {
  savedIdentifier: string;
  windowBounds?: { x?: number; y?: number; width: number; height: number };
  maximized?: boolean;
  desktopIntegrationInstalled?: boolean;
  skippedUpdateVersion?: string;
}

export type DeadmanMode = 'off' | '24h' | '48h' | '7d';

export function deadmanMs(mode: DeadmanMode): number {
  if (mode === '24h') return 24 * 3600 * 1000;
  if (mode === '48h') return 48 * 3600 * 1000;
  if (mode === '7d') return 7 * 24 * 3600 * 1000;
  return 0;
}

export function deadmanExpired(mode: DeadmanMode, lastActivityMs: number, nowMs: number): boolean {
  const ms = deadmanMs(mode);
  if (ms <= 0) return false;
  if (!Number.isFinite(lastActivityMs) || lastActivityMs <= 0) return false;
  return nowMs - lastActivityMs > ms;
}

const PANIC_DOMAIN = 'squall-panic-verifier-v1:';

export class PrefsAndSafetyStore {
  readonly dir: string;
  readonly prefsPath: string;
  readonly safetyPath: string;
  private panicKdf: ScryptParams;

  constructor(dir: string, opts?: { panicKdf?: ScryptParams }) {
    this.dir = dir;
    this.prefsPath = join(dir, 'prefs.json');
    this.safetyPath = join(dir, 'safety.json');
    this.panicKdf = opts?.panicKdf ?? { ...DEFAULT_SCRYPT, N: 1 << 15 };
    ensurePrivateDir(dir);
  }

  readPrefs(): PrefsFile {
    const p = readJsonFile<Partial<PrefsFile>>(this.prefsPath, {});
    return {
      savedIdentifier: typeof p.savedIdentifier === 'string' ? p.savedIdentifier : '',
      windowBounds: p.windowBounds,
      maximized: !!p.maximized,
      desktopIntegrationInstalled: !!p.desktopIntegrationInstalled,
      skippedUpdateVersion: typeof p.skippedUpdateVersion === 'string' ? p.skippedUpdateVersion : ''
    };
  }

  writePrefs(patch: Partial<PrefsFile>): PrefsFile {
    const next = { ...this.readPrefs(), ...patch };
    writePrivateFileAtomic(this.prefsPath, JSON.stringify(next, null, 2));
    return next;
  }

  readSafety(): SafetyFile {
    const s = readJsonFile<Partial<SafetyFile>>(this.safetyPath, {});
    return {
      panicVerifier: s.panicVerifier,
      deadman: {
        mode: s.deadman?.mode && ['off', '24h', '48h', '7d'].includes(s.deadman.mode) ? s.deadman.mode : 'off',
        last_activity_epoch_ms: Number(s.deadman?.last_activity_epoch_ms) || 0
      },
      failed: {
        count: Number(s.failed?.count) || 0,
        lockedUntilMs: Number(s.failed?.lockedUntilMs) || 0
      },
      keyringWrap: s.keyringWrap ?? null,
      sessionTokenEncrypted: typeof s.sessionTokenEncrypted === 'string' && s.sessionTokenEncrypted ? s.sessionTokenEncrypted : null
    };
  }

  writeSafety(patch: Partial<SafetyFile>): SafetyFile {
    const next = { ...this.readSafety(), ...patch };
    const sanitized = stripLegacyPasskeyFields(next).value;
    writePrivateFileAtomic(this.safetyPath, JSON.stringify(sanitized, null, 2));
    return sanitized;
  }

  /** Bereinigt Alt-Dateien (safety.json, prefs.json) von Passkey-/WebAuthn-Feldern. */
  purgeLegacyPasskeyData(): boolean {
    let changed = false;
    for (const filePath of [this.safetyPath, this.prefsPath]) {
      const raw = readJsonFile<unknown>(filePath, null);
      if (!raw || typeof raw !== 'object') continue;
      const before = JSON.stringify(raw);
      const stripped = stripLegacyPasskeyFields(raw);
      if (stripped.changed && JSON.stringify(stripped.value) !== before) {
        writePrivateFileAtomic(filePath, JSON.stringify(stripped.value, null, 2));
        changed = true;
      }
    }
    return changed;
  }

  // ---- Panik-Passwort ----
  async setPanicPassword(panicPassword: string): Promise<void> {
    const salt = randomBytesBuf(16);
    const hash = await scryptDerive(PANIC_DOMAIN + panicPassword, salt, this.panicKdf);
    this.writeSafety({
      panicVerifier: {
        kdf: { ...this.panicKdf },
        salt: bytesToBase64(salt),
        hash: bytesToBase64(hash)
      }
    });
  }

  async verifyPanicPassword(candidate: string): Promise<boolean> {
    const s = this.readSafety();
    if (!s.panicVerifier) return false;
    try {
      const salt = base64ToBytes(s.panicVerifier.salt);
      const expected = base64ToBytes(s.panicVerifier.hash);
      const actual = await scryptDerive(PANIC_DOMAIN + candidate, salt, s.panicVerifier.kdf);
      return constantTimeEqual(actual, expected);
    } catch {
      return false;
    }
  }

  removePanicPassword(): void {
    const s = this.readSafety();
    delete s.panicVerifier;
    writePrivateFileAtomic(this.safetyPath, JSON.stringify(s, null, 2));
  }

  // ---- Fehlversuche ----
  remainingLockMs(nowMs = Date.now()): number {
    const s = this.readSafety();
    return Math.max(0, s.failed.lockedUntilMs - nowMs);
  }

  recordFailedAttempt(nowMs = Date.now()): number {
    const s = this.readSafety();
    const count = s.failed.count + 1;
    let lockedUntilMs = 0;
    if (count >= 5) {
      const seconds = Math.min(900, 30 * Math.pow(2, count - 5));
      lockedUntilMs = nowMs + seconds * 1000;
    }
    this.writeSafety({ failed: { count, lockedUntilMs } });
    return Math.max(0, lockedUntilMs - nowMs);
  }

  resetFailedAttempts(): void {
    this.writeSafety({ failed: { count: 0, lockedUntilMs: 0 } });
  }

  // ---- Dead-Man's-Switch ----
  setDeadman(mode: DeadmanMode, nowMs = Date.now()): void {
    const s = this.readSafety();
    this.writeSafety({
      deadman: {
        mode,
        last_activity_epoch_ms: s.deadman.last_activity_epoch_ms || nowMs
      }
    });
  }

  touchActivity(nowMs = Date.now()): void {
    const s = this.readSafety();
    if (nowMs - s.deadman.last_activity_epoch_ms < 10000) return;
    this.writeSafety({ deadman: { ...s.deadman, last_activity_epoch_ms: nowMs } });
  }

  forceTouchActivity(nowMs = Date.now()): void {
    const s = this.readSafety();
    this.writeSafety({ deadman: { ...s.deadman, last_activity_epoch_ms: nowMs } });
  }

  checkDeadman(nowMs = Date.now()): boolean {
    const s = this.readSafety();
    if (s.deadman.mode === 'off') return false;
    if (!s.deadman.last_activity_epoch_ms) {
      this.forceTouchActivity(nowMs);
      return false;
    }
    return deadmanExpired(s.deadman.mode, s.deadman.last_activity_epoch_ms, nowMs);
  }

  clearSecrets(): void {
    const prefs = this.readPrefs();
    // Pre-Unlock-Ablage: Panik-Verifier, Dead-Man-Aktivität, Fehlversuche, Keyring-Wrap entfernen; Kennung darf bleiben
    writePrivateFileAtomic(
      this.safetyPath,
      JSON.stringify(
        {
          deadman: { mode: 'off', last_activity_epoch_ms: 0 },
          failed: { count: 0, lockedUntilMs: 0 },
          keyringWrap: null,
          sessionTokenEncrypted: null
        },
        null,
        2
      )
    );
    this.writePrefs({ savedIdentifier: prefs.savedIdentifier || '' });
  }
}

export function buildSafetyFilePath(dir: string): string {
  ensurePrivateDir(dir);
  return join(dir, 'safety.json');
}
