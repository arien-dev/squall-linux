import { describe, expect, it } from 'vitest';
import { compareVersions, isNewerVersion, parseAppInfo, parseSha256, selectChecksumAsset, selectUpdateAsset } from '../../src/shared/update';

describe('Update-Helfer', () => {
  it('vergleicht Versionen numerisch', () => {
    expect(compareVersions('3.2.0', '3.2.0')).toBe(0);
    expect(compareVersions('v3.2.1', '3.2.0')).toBe(1);
    expect(compareVersions('3.10.0', '3.2.9')).toBe(1);
    expect(compareVersions('3.2.0', '3.10.0')).toBe(-1);
    expect(isNewerVersion('3.2.0', '3.3.0')).toBe(true);
    expect(isNewerVersion('3.3.0', '3.2.0')).toBe(false);
  });

  it('liest APPINFO aus dem Release-Text und ignoriert leere oder fehlende Blöcke', () => {
    expect(parseAppInfo('## Änderungen\n{{APPINFO: Bitte aktualisieren, alte Versionen werden nicht mehr unterstützt.}}\nMehr Text')).toBe(
      'Bitte aktualisieren, alte Versionen werden nicht mehr unterstützt.'
    );
    expect(parseAppInfo('{{appinfo: Zeile 1\nZeile 2}}')).toBe('Zeile 1\nZeile 2');
    expect(parseAppInfo('{{APPINFO:   }}')).toBeNull();
    expect(parseAppInfo('Release ohne Hinweis')).toBeNull();
    expect(parseAppInfo(undefined)).toBeNull();
    expect(parseAppInfo('{{APPINFO: Eins}} und {{APPINFO: Zwei}}')).toBe('Eins\n\nZwei');
  });

  it('wählt die AppImage-Datei für die Architektur und die passende Prüfsumme', () => {
    const assets = [
      { name: 'SQUALL-3.3.0-arm64.AppImage', browser_download_url: 'https://github.com/a/b/releases/download/v3.3.0/SQUALL-3.3.0-arm64.AppImage' },
      { name: 'SQUALL-3.3.0-x86_64.AppImage', browser_download_url: 'https://github.com/a/b/releases/download/v3.3.0/SQUALL-3.3.0-x86_64.AppImage' },
      { name: 'SQUALL-3.3.0-x86_64.AppImage.sha256', browser_download_url: 'https://github.com/a/b/releases/download/v3.3.0/SQUALL-3.3.0-x86_64.AppImage.sha256' },
      { name: 'latest-linux.yml', browser_download_url: 'https://github.com/a/b/releases/download/v3.3.0/latest-linux.yml' }
    ];
    expect(selectUpdateAsset(assets, 'x64')?.name).toBe('SQUALL-3.3.0-x86_64.AppImage');
    expect(selectUpdateAsset(assets, 'arm64')?.name).toBe('SQUALL-3.3.0-arm64.AppImage');
    expect(selectChecksumAsset(assets, 'SQUALL-3.3.0-x86_64.AppImage')?.name).toBe('SQUALL-3.3.0-x86_64.AppImage.sha256');
    expect(selectUpdateAsset([{ name: 'latest-linux.yml', browser_download_url: 'https://github.com/x' }], 'x64')).toBeNull();
  });

  it('liest eine SHA-256-Prüfsumme aus der Checksum-Datei', () => {
    const hash = 'a'.repeat(64);
    expect(parseSha256(`${hash}  SQUALL-3.3.0-x86_64.AppImage\n`)).toBe(hash);
    expect(parseSha256('kein hash')).toBeNull();
  });
});
