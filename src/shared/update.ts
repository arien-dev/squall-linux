export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

function parseVersion(value: string): { parts: number[]; prerelease: boolean } {
  const raw = String(value || '').trim().replace(/^v/i, '');
  const [main, ...rest] = raw.split('-');
  const parts = (main || '')
    .split('.')
    .map((p) => {
      const n = parseInt(p, 10);
      return Number.isFinite(n) ? n : 0;
    });
  while (parts.length < 3) parts.push(0);
  return { parts: parts.slice(0, 3), prerelease: rest.length > 0 };
}

export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    const diff = (va.parts[i] || 0) - (vb.parts[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (va.prerelease !== vb.prerelease) return va.prerelease ? -1 : 1;
  return 0;
}

export function isNewerVersion(current: string, latest: string): boolean {
  return compareVersions(latest, current) > 0;
}

/**
 * Liest `{{APPINFO: Nachricht}}` (auch mehrfach / mit Zeilenumbrüchen) aus dem Release-Text.
 * Leere APPINFO-Blöcke werden ignoriert; ohne Treffer wird null zurückgegeben.
 */
export function parseAppInfo(body: unknown): string | null {
  const text = typeof body === 'string' ? body : '';
  if (!text.trim()) return null;
  const matches: string[] = [];
  const re = /\{\{\s*appinfo\s*:\s*([\s\S]*?)\s*\}\}/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const message = (match[1] || '').trim();
    if (message) matches.push(message);
  }
  return matches.length > 0 ? matches.join('\n\n') : null;
}

function archTags(arch: string): string[] {
  if (arch === 'arm64') return ['arm64', 'aarch64'];
  if (arch === 'ia32') return ['ia32', 'i386', 'x86'];
  return ['x86_64', 'x64', 'amd64'];
}

/** Wählt die AppImage-Datei für die laufende Architektur aus. */
export function selectUpdateAsset(assets: ReleaseAsset[] | undefined | null, arch: string): ReleaseAsset | null {
  const images = (assets || []).filter((a) => a && typeof a.name === 'string' && /\.AppImage$/i.test(a.name) && typeof a.browser_download_url === 'string');
  if (images.length === 0) return null;
  const tags = archTags(arch);
  const preferred = images.find((a) => {
    const lower = a.name.toLowerCase();
    return lower.includes(`-${tags[0]}`) || tags.some((tag) => lower.includes(`-${tag}.appimage`));
  });
  return preferred || images[0] || null;
}

export function selectChecksumAsset(assets: ReleaseAsset[] | undefined | null, appImageFileName: string): ReleaseAsset | null {
  const files = (assets || []).filter((a) => a && typeof a.name === 'string' && /\.sha256$/i.test(a.name) && typeof a.browser_download_url === 'string');
  if (files.length === 0) return null;
  return files.find((a) => a.name.toLowerCase() === `${appImageFileName}.sha256`.toLowerCase()) || files[0] || null;
}

export function parseSha256(text: string): string | null {
  const match = String(text || '').match(/\b([a-f0-9]{64})\b/i);
  return match ? match[1]!.toLowerCase() : null;
}
