import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../../src/main/vault/vault';
import { PrefsAndSafetyStore, deadmanExpired } from '../../src/main/vault/safety';

const FAST = { name: 'scrypt' as const, N: 1024, r: 8, p: 1 };
const dirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'squall-vault-test-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('VaultStore', () => {
  it('legt Vault mit Passcode- und Kontopasswort-Wrap an, Dateirechte 0600/0700', async () => {
    const dir = tmpDir();
    const vault = new VaultStore(dir, { kdf: FAST });
    const data = { schema: 1, hello: 'welt' };
    await vault.createVault(data, 'passcode123', 'account-pw', false);
    expect(existsSync(vault.vaultPath)).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(vault.vaultPath).mode & 0o777).toBe(0o600);
    const raw = vault.readVaultFile()!;
    expect(raw.wraps.passcode.kdf.N).toBe(1024);
    expect(raw.wraps.accountPassword).toBeTruthy();
    expect(JSON.stringify(raw)).not.toContain('passcode123');
    expect(JSON.stringify(raw)).not.toContain('hello');

    await expect(vault.unlockWithPasscode('falsch')).rejects.toThrow();
    const withPasscode = await vault.unlockWithPasscode('passcode123');
    expect(withPasscode.data.hello).toBe('welt');
    const withAccount = await vault.unlockWithAccountPassword('account-pw');
    expect(withAccount.data.hello).toBe('welt');
    await expect(vault.unlockWithAccountPassword('falsch')).rejects.toThrow();
    expect(await vault.verifyPasscodeWrap('passcode123')).toBe(true);
    expect(await vault.verifyPasscodeWrap('falsch')).toBe(false);
    expect(await vault.verifyAccountPasswordWrap('account-pw')).toBe(true);
  });

  it('Passcode ändern erhält DEK und Daten; alter Passcode wird ungültig', async () => {
    const dir = tmpDir();
    const vault = new VaultStore(dir, { kdf: FAST });
    const created = await vault.createVault({ schema: 1, wert: 42 }, 'altpasscode', 'acc-pw', false);
    const oldDek = new Uint8Array(created.dek);
    await vault.changePasscode('altpasscode', 'neupasscode');
    expect(await vault.verifyPasscodeWrap('altpasscode')).toBe(false);
    expect(await vault.verifyPasscodeWrap('neupasscode')).toBe(true);
    const reopened = new VaultStore(dir, { kdf: FAST });
    await expect(reopened.unlockWithPasscode('altpasscode')).rejects.toThrow();
    const res = await reopened.unlockWithPasscode('neupasscode');
    expect([...res.dek]).toEqual([...oldDek]);
    expect(res.data.wert).toBe(42);

    await reopened.replaceAccountPasswordWrap('neues-acc-pw');
    expect(await reopened.verifyAccountPasswordWrap('acc-pw')).toBe(false);
    expect(await reopened.verifyAccountPasswordWrap('neues-acc-pw')).toBe(true);
  });

  it('wipeVaultFiles löscht Dateien und setzt DEK zurück', async () => {
    const dir = tmpDir();
    const vault = new VaultStore(dir, { kdf: FAST });
    await vault.createVault({ schema: 1 }, 'passcode123', null, false);
    expect(vault.getDek()).not.toBeNull();
    vault.wipeVaultFiles();
    expect(vault.exists()).toBe(false);
    expect(vault.getDek()).toBeNull();
    vault.wipeCurrentDek();
    expect(vault.getDek()).toBeNull();
  });

  it('Keyring-Wrap nur bei echtem Backend verfügbar (Mock)', async () => {
    const dir = tmpDir();
    let available = true;
    let backend = 'gnome_libsecret';
    const store = {
      isAvailable: async () => available,
      backend: async () => backend,
      encryptString: async (s: string) => Buffer.from(`enc:${s}`).toString('base64'),
      decryptString: async (s: string) => Buffer.from(s, 'base64').toString('utf8').replace(/^enc:/, '')
    };
    const vault = new VaultStore(dir, { kdf: FAST, safeStorage: store });
    expect(await vault.canUseKeyring()).toBe(true);
    // Ohne Safety-Store darf kein Keyring-Wrap geschrieben werden
    await expect(vault.createVault({ schema: 1, a: 1 }, 'passcode123', null, true)).rejects.toThrow('Systemschlüsselbund nicht verfügbar');
    const store2 = new PrefsAndSafetyStore(tmpDir(), { panicKdf: FAST });
    const v2 = new VaultStore(tmpDir(), { kdf: FAST, safeStorage: store, safetyStore: store2 });
    await v2.createVault({ schema: 1, b: 2 }, 'passcode123', null, true);
    expect(await v2.hasKeyringWrap()).toBe(true);
    const viaKeyring = await v2.unlockWithKeyring();
    expect(viaKeyring.data.b).toBe(2);

    const dir2 = tmpDir();
    backend = 'basic_text';
    const vault2 = new VaultStore(dir2, { kdf: FAST, safeStorage: store });
    expect(await vault2.canUseKeyring()).toBe(false);
    available = false;
    expect(await vault2.canUseKeyring()).toBe(false);
  });
});

describe('PrefsAndSafetyStore', () => {
  it('Panik-Verifier salzt und prüft konstant, entfernen löscht ihn', async () => {
    const dir = tmpDir();
    const store = new PrefsAndSafetyStore(dir, { panicKdf: FAST });
    await store.setPanicPassword('MeinPanik123');
    const safety = store.readSafety();
    expect(safety.panicVerifier).toBeTruthy();
    expect(safety.panicVerifier!.salt).toBeTruthy();
    expect(JSON.stringify(safety)).not.toContain('MeinPanik123');
    expect(await store.verifyPanicPassword('MeinPanik123')).toBe(true);
    expect(await store.verifyPanicPassword('falsch')).toBe(false);
    store.removePanicPassword();
    expect(store.readSafety().panicVerifier).toBeUndefined();
    expect(statSync(join(dir, 'safety.json')).mode & 0o777).toBe(0o600);
  });

  it('Fehlversuche sperren exponentiell gedeckelt bei 15 Minuten', () => {
    const dir = tmpDir();
    const store = new PrefsAndSafetyStore(dir, { panicKdf: FAST });
    const t0 = 1_000_000;
    for (let i = 1; i <= 4; i++) {
      expect(store.recordFailedAttempt(t0)).toBe(0);
      expect(store.remainingLockMs(t0)).toBe(0);
    }
    const lock1 = store.recordFailedAttempt(t0);
    expect(lock1).toBe(30_000);
    expect(store.remainingLockMs(t0 + 1000)).toBe(29_000);
    // Nach Ablauf: Verdopplung 60s
    const lock2 = store.recordFailedAttempt(t0 + 31_000);
    expect(lock2).toBe(60_000);
    let now = t0 + 31_000;
    let last = lock2;
    for (let i = 0; i < 10; i++) {
      now += last + 1;
      last = store.recordFailedAttempt(now);
    }
    expect(last).toBe(15 * 60 * 1000);
    store.resetFailedAttempts();
    expect(store.remainingLockMs(now)).toBe(0);
    expect(store.readSafety().failed.count).toBe(0);
  });

  it('Dead-Man-Zeitlogik und Aktivitäts-Update', () => {
    expect(deadmanExpired('off', 0, Date.now())).toBe(false);
    expect(deadmanExpired('24h', 1000, 1000 + 24 * 3600 * 1000)).toBe(false);
    expect(deadmanExpired('24h', 1000, 1000 + 24 * 3600 * 1000 + 1)).toBe(true);
    expect(deadmanExpired('7d', 1000, 1000 + 7 * 24 * 3600 * 1000 + 1)).toBe(true);
    const dir = tmpDir();
    const store = new PrefsAndSafetyStore(dir, { panicKdf: FAST });
    store.setDeadman('48h', 5000);
    expect(store.readSafety().deadman.mode).toBe('48h');
    expect(store.readSafety().deadman.last_activity_epoch_ms).toBe(5000);
    store.touchActivity(16000);
    expect(store.readSafety().deadman.last_activity_epoch_ms).toBe(16000);
    expect(store.checkDeadman(16000 + 48 * 3600 * 1000)).toBe(false);
    expect(store.checkDeadman(16000 + 48 * 3600 * 1000 + 1)).toBe(true);
    store.clearSecrets();
    expect(store.readSafety().deadman.mode).toBe('off');
    expect(store.readSafety().panicVerifier).toBeUndefined();
  });
});
