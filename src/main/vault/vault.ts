import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  aesGcmDecryptRaw,
  aesGcmEncryptRaw,
  DEFAULT_SCRYPT,
  randomBytesBuf,
  scryptDerive,
  wipeBytes
} from '../crypto/crypto';
import type { ScryptParams } from '../crypto/crypto';
import { base64ToBytes, bytesToBase64, utf8Decode, utf8Encode } from '../../shared/cryptoUtils';
import { ensurePrivateDir, readJsonFile, removeFileIfExists, writePrivateFileAtomic } from './files';
import type { SafetyFile } from './safety';

const VAULT_AAD = 'squall-vault-v1';

export interface KeyWrap {
  kdf: ScryptParams;
  salt: string;
  iv: string;
  ciphertext: string;
  tag: string;
}

export interface VaultFile {
  version: number;
  iv: string;
  ciphertext: string;
  tag: string;
  wraps: {
    passcode: KeyWrap;
    accountPassword?: KeyWrap;
  };
}

export interface KeyringWrapData {
  quickKeyEncrypted: string;
  iv: string;
  ciphertext: string;
  tag: string;
}

export interface SafeStorageLike {
  isAvailable(): Promise<boolean>;
  backend(): Promise<string>;
  encryptString(plaintext: string): Promise<string>;
  decryptString(encryptedBase64: string): Promise<string>;
}

export interface VaultFileStoreLike {
  readSafety(): SafetyFile;
  writeSafety(patch: Partial<SafetyFile>): SafetyFile;
}

async function deriveWrapKey(password: string, salt: Uint8Array, params: ScryptParams): Promise<Uint8Array> {
  return scryptDerive(password, salt, params);
}

export class VaultStore {
  readonly dir: string;
  readonly vaultPath: string;
  readonly kdf: ScryptParams;
  private safeStorage: SafeStorageLike | null;
  private safetyStore: VaultFileStoreLike | null;
  private dek: Uint8Array | null = null;

  constructor(
    dir: string,
    opts?: { kdf?: ScryptParams; safeStorage?: SafeStorageLike | null; safetyStore?: VaultFileStoreLike | null }
  ) {
    this.dir = dir;
    this.vaultPath = join(dir, 'vault.json');
    this.kdf = opts?.kdf ?? DEFAULT_SCRYPT;
    this.safeStorage = opts?.safeStorage ?? null;
    this.safetyStore = opts?.safetyStore ?? null;
    ensurePrivateDir(dir);
  }

  exists(): boolean {
    return existsSync(this.vaultPath);
  }

  readVaultFile(): VaultFile | null {
    if (!this.exists()) return null;
    const v = readJsonFile<VaultFile | null>(this.vaultPath, null);
    if (!v || typeof v !== 'object' || !v.wraps || !v.wraps.passcode) return null;
    return v;
  }

  private async wrapDek(dek: Uint8Array, password: string, salt?: Uint8Array, params: ScryptParams = this.kdf): Promise<KeyWrap> {
    const useSalt = salt ?? randomBytesBuf(16);
    const wrapKey = await deriveWrapKey(password, useSalt, params);
    try {
      const encrypted = await aesGcmEncryptRaw(wrapKey, dek);
      return { kdf: { ...params }, salt: bytesToBase64(useSalt), ...encrypted };
    } finally {
      wipeBytes(wrapKey);
    }
  }

  private async unwrapDek(wrap: KeyWrap, password: string): Promise<Uint8Array> {
    const salt = base64ToBytes(wrap.salt);
    const wrapKey = await deriveWrapKey(password, salt, wrap.kdf ?? this.kdf);
    try {
      return await aesGcmDecryptRaw(wrapKey, wrap);
    } finally {
      wipeBytes(wrapKey);
    }
  }

  private async encryptVaultData(dek: Uint8Array, data: unknown): Promise<{ iv: string; ciphertext: string; tag: string }> {
    return aesGcmEncryptRaw(dek, utf8Encode(JSON.stringify(data)), VAULT_AAD);
  }

  private async decryptVaultData<T>(dek: Uint8Array, file: VaultFile): Promise<T> {
    const plain = await aesGcmDecryptRaw(dek, { iv: file.iv, ciphertext: file.ciphertext, tag: file.tag }, VAULT_AAD);
    const parsed = JSON.parse(utf8Decode(plain)) as { schema?: number } & T;
    return parsed;
  }

  async createVault(
    data: unknown,
    passcode: string,
    accountPassword: string | null,
    enableKeyring: boolean
  ): Promise<{ dek: Uint8Array; data: unknown }> {
    const dek = randomBytesBuf(32);
    const encryptedData = await this.encryptVaultData(dek, data);
    const passcodeWrap = await this.wrapDek(dek, passcode);
    const accountPasswordWrap = accountPassword ? await this.wrapDek(dek, accountPassword) : undefined;
    const file: VaultFile = {
      version: 1,
      ...encryptedData,
      wraps: {
        passcode: passcodeWrap,
        ...(accountPasswordWrap ? { accountPassword: accountPasswordWrap } : {})
      }
    };
    writePrivateFileAtomic(this.vaultPath, JSON.stringify(file, null, 2));
    this.dek = new Uint8Array(dek);
    if (enableKeyring) await this.enableKeyring(dek);
    else await this.disableKeyring();
    return { dek, data };
  }

  async unlockWithPasscode(passcode: string): Promise<{ dek: Uint8Array; data: any }> {
    const file = this.readVaultFile();
    if (!file) throw new Error('Kein Vault vorhanden.');
    const dek = await this.unwrapDek(file.wraps.passcode, passcode);
    try {
      const data = await this.decryptVaultData<any>(dek, file);
      this.setDek(dek);
      return { dek, data };
    } catch {
      wipeBytes(dek);
      throw new Error('Falscher Passcode');
    }
  }

  async unlockWithAccountPassword(password: string): Promise<{ dek: Uint8Array; data: any }> {
    const file = this.readVaultFile();
    if (!file || !file.wraps.accountPassword) throw new Error('Kein Kontopasswort-Wrap vorhanden.');
    const dek = await this.unwrapDek(file.wraps.accountPassword, password);
    try {
      const data = await this.decryptVaultData<any>(dek, file);
      this.setDek(dek);
      return { dek, data };
    } catch {
      wipeBytes(dek);
      throw new Error('Falsches Passwort');
    }
  }

  async canUseKeyring(): Promise<boolean> {
    if (!this.safeStorage) return false;
    try {
      if (!(await this.safeStorage.isAvailable())) return false;
      const backend = await this.safeStorage.backend();
      return !!backend && backend !== 'basic_text' && backend !== 'unknown';
    } catch {
      return false;
    }
  }

  async hasKeyringWrap(): Promise<boolean> {
    if (!this.safetyStore) return false;
    const s = this.safetyStore.readSafety();
    return !!s.keyringWrap && (await this.canUseKeyring());
  }

  async enableKeyring(dekIn?: Uint8Array): Promise<void> {
    const dek = dekIn ?? this.dek;
    if (!dek) throw new Error('Vault ist gesperrt.');
    if (!this.safetyStore || !(await this.canUseKeyring()) || !this.safeStorage) {
      throw new Error('Systemschlüsselbund nicht verfügbar.');
    }
    const quickKey = randomBytesBuf(32);
    try {
      const wrapped = await aesGcmEncryptRaw(quickKey, dek, 'squall-keyring-dek-v1');
      const encryptedQuickKey = await this.safeStorage.encryptString(bytesToBase64(quickKey));
      this.safetyStore.writeSafety({
        keyringWrap: { quickKeyEncrypted: encryptedQuickKey, ...wrapped }
      });
    } finally {
      wipeBytes(quickKey);
    }
  }

  async disableKeyring(): Promise<void> {
    if (!this.safetyStore) return;
    this.safetyStore.writeSafety({ keyringWrap: null });
  }

  async unlockWithKeyring(): Promise<{ dek: Uint8Array; data: any }> {
    const file = this.readVaultFile();
    if (!file) throw new Error('Kein Vault vorhanden.');
    if (!this.safetyStore || !this.safeStorage) throw new Error('Systemschlüsselbund nicht verfügbar.');
    const wrap = this.safetyStore.readSafety().keyringWrap;
    if (!wrap) throw new Error('Keine Schnellentsperrung eingerichtet.');
    if (!(await this.canUseKeyring())) throw new Error('Systemschlüsselbund nicht verfügbar.');
    const quickKeyB64 = await this.safeStorage.decryptString(wrap.quickKeyEncrypted);
    const quickKey = base64ToBytes(quickKeyB64);
    try {
      const dek = await aesGcmDecryptRaw(quickKey, { iv: wrap.iv, ciphertext: wrap.ciphertext, tag: wrap.tag }, 'squall-keyring-dek-v1');
      try {
        const data = await this.decryptVaultData<any>(dek, file);
        this.setDek(dek);
        return { dek, data };
      } catch (e) {
        wipeBytes(dek);
        throw e;
      }
    } finally {
      wipeBytes(quickKey);
    }
  }

  private setDek(dek: Uint8Array): void {
    this.wipeCurrentDek();
    this.dek = new Uint8Array(dek);
  }

  wipeCurrentDek(): void {
    if (this.dek) {
      wipeBytes(this.dek);
      this.dek = null;
    }
  }

  getDek(): Uint8Array | null {
    return this.dek;
  }

  async saveData(data: unknown): Promise<void> {
    if (!this.dek) throw new Error('Vault ist gesperrt.');
    const file = this.readVaultFile();
    if (!file) throw new Error('Kein Vault vorhanden.');
    const encrypted = await this.encryptVaultData(this.dek, data);
    const next: VaultFile = { ...file, ...encrypted };
    writePrivateFileAtomic(this.vaultPath, JSON.stringify(next, null, 2));
  }

  async changePasscode(currentPasscode: string, newPasscode: string): Promise<void> {
    const file = this.readVaultFile();
    if (!file) throw new Error('Kein Vault vorhanden.');
    // Aktuellen Passcode prüfen (DEK bleibt erhalten)
    const dek = await this.unwrapDek(file.wraps.passcode, currentPasscode);
    try {
      const newWrap = await this.wrapDek(dek, newPasscode);
      const next: VaultFile = { ...file, wraps: { ...file.wraps, passcode: newWrap } };
      writePrivateFileAtomic(this.vaultPath, JSON.stringify(next, null, 2));
    } finally {
      wipeBytes(dek);
    }
  }

  async replaceAccountPasswordWrap(newPassword: string): Promise<void> {
    const file = this.readVaultFile();
    if (!file) throw new Error('Kein Vault vorhanden.');
    const dek = this.dek ? new Uint8Array(this.dek) : null;
    if (!dek) throw new Error('Vault ist gesperrt.');
    try {
      const wrap = await this.wrapDek(dek, newPassword);
      const next: VaultFile = { ...file, wraps: { ...file.wraps, accountPassword: wrap } };
      writePrivateFileAtomic(this.vaultPath, JSON.stringify(next, null, 2));
    } finally {
      wipeBytes(dek);
    }
  }

  hasAccountPasswordWrap(): boolean {
    const file = this.readVaultFile();
    return !!file?.wraps.accountPassword;
  }

  async verifyPasscodeWrap(password: string): Promise<boolean> {
    const file = this.readVaultFile();
    if (!file?.wraps.passcode) return false;
    try {
      const dek = await this.unwrapDek(file.wraps.passcode, password);
      wipeBytes(dek);
      return true;
    } catch {
      return false;
    }
  }

  async verifyAccountPasswordWrap(password: string): Promise<boolean> {
    const file = this.readVaultFile();
    if (!file?.wraps.accountPassword) return false;
    try {
      const dek = await this.unwrapDek(file.wraps.accountPassword, password);
      wipeBytes(dek);
      return true;
    } catch {
      return false;
    }
  }

  async readDataWithDek<T = unknown>(dek: Uint8Array): Promise<T> {
    const file = this.readVaultFile();
    if (!file) throw new Error('Kein Vault vorhanden.');
    return this.decryptVaultData<T>(dek, file);
  }

  wipeVaultFiles(): void {
    this.wipeCurrentDek();
    removeFileIfExists(this.vaultPath);
    removeFileIfExists(join(this.dir, 'cache.enc'));
    try {
      if (existsSync(join(this.dir, 'vault.json.tmp'))) unlinkSync(join(this.dir, 'vault.json.tmp'));
    } catch {
      // ignore
    }
  }

  lock(): void {
    this.wipeCurrentDek();
  }
}
