import { createHash } from 'node:crypto';
import { chmod, mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  isNewerVersion,
  parseAppInfo,
  parseSha256,
  selectChecksumAsset,
  selectUpdateAsset,
  type ReleaseAsset
} from '../shared/update';
import type { UpdateInfo, UpdateState } from '../shared/types';

const RELEASE_API = 'https://api.github.com/repos/arien-dev/squall-linux/releases/latest';
const USER_AGENT = 'SQUALL-Updater';
const CHECK_DELAY_MS = 6000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

interface GitHubRelease {
  tag_name?: string;
  name?: string;
  html_url?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: ReleaseAsset[];
}

export interface UpdaterDeps {
  currentVersion: string;
  arch: string;
  updatesDir: string;
  emit: (state: UpdateState) => void;
  readSkippedVersion: () => string | null;
  writeSkippedVersion: (version: string) => void;
  relaunch: (execPath: string) => void;
  quitForUpdate: () => void;
  fetchImpl?: typeof fetch;
  checkDelayMs?: number;
  checkIntervalMs?: number;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function assertDownloadUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Ungültige Download-URL.');
  }
  if (parsed.protocol !== 'https:') throw new Error('Ungültige Download-URL.');
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && !host.endsWith('.github.com') && host !== 'githubusercontent.com' && !host.endsWith('.githubusercontent.com')) {
    throw new Error('Ungültige Download-URL.');
  }
  return parsed;
}

export class UpdateManager {
  private deps: UpdaterDeps;
  private fetchImpl: typeof fetch;
  private state: UpdateState = { status: 'idle' };
  private startTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private checking = false;
  private downloading = false;

  constructor(deps: UpdaterDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl || fetch;
  }

  getState(): UpdateState {
    return this.state;
  }

  start(): void {
    const delay = this.deps.checkDelayMs ?? CHECK_DELAY_MS;
    const interval = this.deps.checkIntervalMs ?? CHECK_INTERVAL_MS;
    this.startTimer = setTimeout(() => { void this.check(); }, delay);
    this.startTimer.unref?.();
    this.intervalTimer = setInterval(() => { void this.check(); }, interval);
    this.intervalTimer.unref?.();
  }

  stop(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.startTimer = null;
    this.intervalTimer = null;
  }

  private setState(next: UpdateState): UpdateState {
    this.state = next;
    try {
      this.deps.emit(next);
    } catch {
      // Renderer kann bereits geschlossen sein
    }
    return next;
  }

  private async loadLatestRelease(): Promise<UpdateInfo | null> {
    const res = await this.fetchImpl(RELEASE_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT
      },
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) throw new Error('Releases konnten nicht geladen werden.');
    const release = (await res.json()) as GitHubRelease;
    if (!release || release.draft || release.prerelease) return null;
    const tag = String(release.tag_name || '').trim();
    if (!tag) return null;
    const latestVersion = tag.replace(/^v/i, '');
    if (!isNewerVersion(this.deps.currentVersion, latestVersion)) return null;
    const asset = selectUpdateAsset(release.assets, this.deps.arch);
    if (!asset) throw new Error('Keine passende AppImage-Datei gefunden.');
    const downloadUrl = assertDownloadUrl(asset.browser_download_url).toString();
    const checksumAsset = selectChecksumAsset(release.assets, asset.name);
    const checksumUrl = checksumAsset ? assertDownloadUrl(checksumAsset.browser_download_url).toString() : undefined;
    return {
      currentVersion: this.deps.currentVersion,
      latestVersion,
      tag,
      releaseName: String(release.name || tag),
      releaseUrl: String(release.html_url || ''),
      downloadUrl,
      fileName: basename(asset.name),
      checksumUrl,
      appInfo: parseAppInfo(release.body)
    };
  }

  async check(): Promise<UpdateState> {
    if (this.downloading) return this.state;
    if (this.state.status === 'downloading') return this.state;
    if (this.checking) return this.state;
    this.checking = true;
    this.setState({ status: 'checking' });
    try {
      const info = await this.loadLatestRelease();
      if (!info) return this.setState({ status: 'idle' });
      const skipped = this.deps.readSkippedVersion();
      if (skipped && skipped === info.latestVersion) return this.setState({ status: 'idle' });
      return this.setState({ status: 'available', info });
    } catch {
      return this.setState({ status: 'idle' });
    } finally {
      this.checking = false;
    }
  }

  skip(version: string): UpdateState {
    if (version) {
      try {
        this.deps.writeSkippedVersion(version);
      } catch {
        // ignorieren
      }
    }
    if (this.state.status === 'available' || this.state.status === 'downloading' || this.state.status === 'ready') {
      return this.setState({ status: 'idle' });
    }
    return this.state;
  }

  async download(): Promise<UpdateState> {
    if (this.downloading) return this.state;
    const current = this.state;
    if (!('info' in current) || !current.info) return this.state;
    const info = current.info;
    if (current.status === 'ready') return this.state;
    this.downloading = true;
    this.setState({ status: 'downloading', info, percent: 0 });
    const dir = this.deps.updatesDir;
    const target = join(dir, info.fileName);
    const part = `${target}.part`;
    try {
      await mkdir(dir, { recursive: true });
      const res = await this.fetchImpl(info.downloadUrl, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(15 * 60 * 1000)
      });
      if (!res.ok) throw new Error('Download fehlgeschlagen.');
      const total = Number(res.headers.get('content-length')) || 0;
      const body = res.body;
      if (!body) throw new Error('Download fehlgeschlagen.');

      const hash = createHash('sha256');
      const handle = await open(part, 'w');
      let received = 0;
      let lastPercent = -1;
      try {
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          await handle.write(value);
          hash.update(value);
          received += value.byteLength;
          const percent = total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : 0;
          if (percent !== lastPercent) {
            lastPercent = percent;
            this.setState({ status: 'downloading', info, percent });
          }
        }
      } finally {
        await handle.close();
      }
      if (received === 0) throw new Error('Download fehlgeschlagen.');

      if (info.checksumUrl) {
        let expected: string | null = null;
        try {
          const shaRes = await this.fetchImpl(info.checksumUrl, {
            headers: { 'User-Agent': USER_AGENT },
            signal: AbortSignal.timeout(20000)
          });
          if (shaRes.ok) expected = parseSha256(await shaRes.text());
        } catch {
          expected = null;
        }
        if (!expected) {
          await rm(part, { force: true }).catch(() => {});
          throw new Error('Prüfsumme konnte nicht geladen werden.');
        }
        const actual = hash.digest('hex').toLowerCase();
        if (actual !== expected) {
          await rm(part, { force: true }).catch(() => {});
          throw new Error('Prüfsumme stimmt nicht überein.');
        }
      }

      await rm(target, { force: true }).catch(() => {});
      await rename(part, target);
      await chmod(target, 0o755);

      this.setState({ status: 'ready', info });
      try {
        this.deps.relaunch(target);
      } catch {
        throw new Error('Update konnte nicht gestartet werden.');
      }
      setTimeout(() => {
        try {
          this.deps.quitForUpdate();
        } catch {
          // ignorieren
        }
      }, 350);
      return this.state;
    } catch (err) {
      await rm(part, { force: true }).catch(() => {});
      return this.setState({ status: 'error', info, error: errorMessage(err, 'Download fehlgeschlagen.') });
    } finally {
      this.downloading = false;
    }
  }
}
