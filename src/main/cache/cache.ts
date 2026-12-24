import { existsSync, readFileSync } from 'node:fs';
import { aesGcmDecryptRaw, aesGcmEncryptRaw, wipeBytes } from '../crypto/crypto';
import { base64ToBytes, bytesToBase64 } from '../../shared/cryptoUtils';
import { removeFileIfExists, writePrivateFileAtomic } from '../vault/files';
import type { CacheData, StoredRawMessage } from '../../shared/types';

const CACHE_AAD = 'squall-cache-v1';
const MAX_CACHE_BYTES = 50 * 1024 * 1024;
const DIRECT_LIMIT = 200;
const GROUP_LIMIT = 5000;

interface CacheEncryptedFile {
  version: number;
  iv: string;
  ciphertext: string;
  tag: string;
}

function emptyCache(): CacheData {
  return { schema: 1, messages: {}, localEvents: {} };
}

export class EncryptedCache {
  readonly path: string;
  private dek: Uint8Array | null = null;
  private data: CacheData = emptyCache();
  private loaded = false;

  constructor(path: string) {
    this.path = path;
  }

  async load(dek: Uint8Array): Promise<void> {
    this.dek = new Uint8Array(dek);
    this.data = emptyCache();
    this.loaded = true;
    if (!existsSync(this.path)) return;
    try {
      const raw = readFileSync(this.path, 'utf8');
      const file = JSON.parse(raw) as CacheEncryptedFile;
      if (!file || !file.iv || !file.ciphertext || !file.tag) return;
      const plain = await aesGcmDecryptRaw(this.dek, file, CACHE_AAD);
      const parsed = JSON.parse(new TextDecoder().decode(plain)) as Partial<CacheData>;
      if (parsed && parsed.schema === 1 && parsed.messages && typeof parsed.messages === 'object') {
        this.data = {
          schema: 1,
          messages: parsed.messages as Record<string, StoredRawMessage[]>,
          localEvents: parsed.localEvents && typeof parsed.localEvents === 'object' ? parsed.localEvents : {}
        };
      }
    } catch {
      this.data = emptyCache();
    }
  }

  private isGroupKey(key: string): boolean {
    return key.startsWith('grp:') || key.startsWith('group:');
  }

  private trim(key: string, list: StoredRawMessage[]): StoredRawMessage[] {
    const limit = this.isGroupKey(key) ? GROUP_LIMIT : DIRECT_LIMIT;
    if (list.length <= limit) return list;
    return list.slice(list.length - limit);
  }

  async save(): Promise<void> {
    if (!this.dek || !this.loaded) return;
    // Abgelaufene Nachrichten vor dem Speichern entfernen
    const now = Date.now();
    for (const key of Object.keys(this.data.messages)) {
      const list = this.data.messages[key] || [];
      this.data.messages[key] = this.trim(
        key,
        list.filter((m) => !m.expires_at || Date.parse(m.expires_at) > now)
      );
    }
    const plaintext = new TextEncoder().encode(JSON.stringify(this.data));
    if (plaintext.length > MAX_CACHE_BYTES) {
      // Zu groß: älteste Einträge reduzieren
      for (const key of Object.keys(this.data.messages)) {
        const list = this.data.messages[key] || [];
        this.data.messages[key] = list.slice(Math.floor(list.length / 2));
      }
    }
    const encrypted = await aesGcmEncryptRaw(this.dek, new TextEncoder().encode(JSON.stringify(this.data)), CACHE_AAD);
    writePrivateFileAtomic(this.path, JSON.stringify({ version: 1, ...encrypted }));
  }

  upsertMessage(key: string, message: StoredRawMessage): void {
    if (!this.loaded) return;
    const list = this.data.messages[key] || [];
    const idx = list.findIndex((m) => m.id === message.id);
    if (idx >= 0) list[idx] = { ...list[idx], ...message };
    else list.push(message);
    list.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    this.data.messages[key] = this.trim(key, list);
  }

  getMessages(key: string): StoredRawMessage[] {
    return [...(this.data.messages[key] || [])];
  }

  getLocalEvents(key: string): StoredRawMessage[] {
    return [...(this.data.localEvents[key] || [])];
  }

  addLocalEvent(key: string, event: StoredRawMessage): void {
    if (!this.loaded) return;
    const list = this.data.localEvents[key] || [];
    list.push(event);
    this.data.localEvents[key] = list.slice(-1000);
  }

  removeMessage(key: string, id: string): void {
    if (!this.loaded) return;
    this.data.messages[key] = (this.data.messages[key] || []).filter((m) => m.id !== id);
    this.data.localEvents[key] = (this.data.localEvents[key] || []).filter((m) => m.id !== id);
  }

  removeMessages(key: string, ids: string[]): void {
    if (!this.loaded) return;
    const set = new Set(ids);
    this.data.messages[key] = (this.data.messages[key] || []).filter((m) => !set.has(m.id));
    this.data.localEvents[key] = (this.data.localEvents[key] || []).filter((m) => !set.has(m.id));
  }

  patchReceipts(key: string, ids: string[], status: 'delivered' | 'read', timestamp?: string): void {
    if (!this.loaded) return;
    const set = new Set(ids);
    const list = this.data.messages[key] || [];
    for (const m of list) {
      if (!set.has(m.id)) continue;
      if (status === 'delivered') m.delivered_at = timestamp || new Date().toISOString();
      else {
        m.read_at = timestamp || new Date().toISOString();
        m.delivered_at = m.delivered_at || timestamp || new Date().toISOString();
      }
    }
  }

  clearMessages(key: string): void {
    if (!this.loaded) return;
    delete this.data.messages[key];
    delete this.data.localEvents[key];
  }

  clearAll(): void {
    this.data = emptyCache();
  }

  wipeFile(): void {
    this.data = emptyCache();
    this.loaded = false;
    if (this.dek) {
      wipeBytes(this.dek);
      this.dek = null;
    }
    removeFileIfExists(this.path);
  }

  lock(): void {
    if (this.dek) {
      wipeBytes(this.dek);
      this.dek = null;
    }
    this.data = emptyCache();
    this.loaded = false;
  }

  // Hilfsfunktion für Tests
  exportBase64ForTests(): string {
    return bytesToBase64(new TextEncoder().encode(JSON.stringify(this.data)));
  }
}

export function _unusedBase64Helper(b64: string): Uint8Array {
  return base64ToBytes(b64);
}
