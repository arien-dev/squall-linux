import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCallNotification,
  buildMessageNotification,
  NotificationDeduper,
  normalizePreviewText
} from '../../src/main/notifications/content';
import {
  buildEventSummaryText,
  buildLocationSummaryText,
  buildOsmLink,
  detectAddressQuery,
  extractFirstUrl,
  extractUrls,
  parseMapCoordsFromUrl
} from '../../src/shared/links';
import {
  buildAutostartDesktopFile,
  buildIntegrationDesktopFile,
  extractDeepLinksFromArgs,
  parseDeepLink,
  quoteExecArg
} from '../../src/main/system/deepLinks';
import {
  autostartFilePath,
  installAutoStart,
  isAutoStartEnabled,
  removeAutoStart,
  installDesktopIntegration,
  removeDesktopIntegration
} from '../../src/main/system/autostart';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'squall-feature-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('Benachrichtigungen', () => {
  const base = {
    chatType: 'direct' as const,
    chatKey: '22222222',
    titleName: 'Alex',
    senderKnown: true,
    messageId: 'm1',
    previewText: '  Hallo   Welt  ',
    previewEnabled: false,
    unlocked: true,
    muted: false,
    chatVisibleFocused: false
  };
  it('Vorschau nur bei aktivierter Einstellung und entsperrtem Vault, max. 140 Zeichen', () => {
    const noPreview = buildMessageNotification(base);
    expect(noPreview.suppress).toBe(false);
    expect(noPreview.body).toBe('Neue Nachricht');
    const withPreview = buildMessageNotification({ ...base, previewEnabled: true });
    expect(withPreview.body).toBe('Hallo Welt');
    const long = buildMessageNotification({ ...base, previewEnabled: true, previewText: 'a'.repeat(200) });
    expect(long.body.length).toBe(140);
    expect(long.body.endsWith('…')).toBe(true);
    expect(normalizePreviewText('x\n\ty', 10)).toBe('x y');
  });
  it('unterdrückt bei gesperrt, stumm, sichtbarem Chat und Dedup', () => {
    expect(buildMessageNotification({ ...base, unlocked: false }).suppress).toBe(true);
    expect(buildMessageNotification({ ...base, muted: true }).suppress).toBe(true);
    expect(buildMessageNotification({ ...base, chatVisibleFocused: true }).suppress).toBe(true);
    const dedupe = new NotificationDeduper(15000);
    expect(buildMessageNotification({ ...base, dedupe, nowMs: 1000 }).suppress).toBe(false);
    expect(buildMessageNotification({ ...base, dedupe, nowMs: 2000 }).suppress).toBe(true);
    expect(buildMessageNotification({ ...base, dedupe, nowMs: 17000 }).suppress).toBe(false);
  });
  it('Gruppe ohne bekannten Absender keine Vorschau, Support-Titel', () => {
    const g = buildMessageNotification({ ...base, chatType: 'group', chatKey: 'grp:1', groupName: 'Team', senderKnown: false, previewEnabled: true });
    expect(g.body).toBe('Neue Nachricht in Team');
    const s = buildMessageNotification({ ...base, chatType: 'support', chatKey: 'support' });
    expect(s.title).toContain('Support');
  });
  it('Anrufbenachrichtigung enthält keine Call-ID/SDP und ist kritisch + still', () => {
    const n = buildCallNotification('Alex');
    expect(n.title).toBe('SQUALL Anruf');
    expect(n.body).toBe('Eingehender Anruf von Alex');
    expect(n.urgency).toBe('critical');
    expect(n.silent).toBe(true);
    expect(n.timeoutType).toBe('default');
    expect(JSON.stringify(n)).not.toMatch(/callId|sdp|candidate/i);
    expect(buildCallNotification('').body).toBe('Eingehender Anruf');
  });
});

describe('Links, Karten und Events', () => {
  it('extrahiert URLs ohne Satzzeichen und ergänzt www', () => {
    expect(extractUrls('Siehe https://example.com/a?b=1). Und www.test.de, bitte.')).toEqual([
      'https://example.com/a?b=1',
      'https://www.test.de'
    ]);
    expect(extractFirstUrl('kein link')).toBeNull();
    expect(extractUrls('(www.a.de)')).toEqual(['https://www.a.de']);
  });
  it('parst Karten-Koordinaten aus OSM/Google/Apple/Bing -Mustern', () => {
    expect(parseMapCoordsFromUrl('https://www.openstreetmap.org/#map=16/52.5200/13.4050')).toEqual({ lat: 52.52, lon: 13.405 });
    expect(parseMapCoordsFromUrl('https://maps.google.com/?q=48.1372,11.5756')).toEqual({ lat: 48.1372, lon: 11.5756 });
    expect(parseMapCoordsFromUrl('https://www.google.com/maps/@52.5200,13.4050,15z')).toEqual({ lat: 52.52, lon: 13.405 });
    expect(parseMapCoordsFromUrl('https://www.google.com/maps/place/X/data=!3d48.8584!4d2.2945')).toEqual({ lat: 48.8584, lon: 2.2945 });
    expect(parseMapCoordsFromUrl('https://maps.apple.com/?ll=40.7128,-74.0060')).toEqual({ lat: 40.7128, lon: -74.006 });
    expect(parseMapCoordsFromUrl('https://www.bing.com/maps?cp=51.5~-0.12')).toBeNull();
    expect(parseMapCoordsFromUrl('https://example.com/@52.5,13.4')).toBeNull();
    expect(parseMapCoordsFromUrl('https://www.openstreetmap.org/#map=16/999/13')).toBeNull();
  });
  it('erkennt Adressen/PLZ/Koordinaten und baut OSM/Event/Standort-Texte', () => {
    expect(detectAddressQuery('52.5200, 13.4050')).toEqual({ query: '52.5200, 13.4050', coords: { lat: 52.52, lon: 13.405 } });
    expect(detectAddressQuery('10115 Berlin')?.query).toBe('10115 Berlin');
    expect(detectAddressQuery('Hauptstraße 5, 10115 Berlin')?.query).toContain('Hauptstraße 5');
    expect(detectAddressQuery('https://example.com')).toBeNull();
    expect(detectAddressQuery('Hallo Welt')).toBeNull();
    const osm = buildOsmLink(52.5, 13.4);
    expect(osm).toContain('openstreetmap.org');
    expect(osm).toContain('mlat=52.50000');
    const ev = buildEventSummaryText({ title: 'Treffen', date: '2026-12-24', time: '18:00', location: 'Berlin', description: 'Hallo' });
    expect(ev).toContain('Event: Treffen');
    expect(ev).toContain('18:00 Uhr');
    expect(ev).toContain('Ort: Berlin');
    expect(buildLocationSummaryText({ label: 'Punkt', lat: 1, lon: 2 })).toContain('openstreetmap');
  });
});

describe('Deep Links, Autostart und Desktop-Integration', () => {
  it('parst erlaubte squall://-Ziele und ignoriert Fremdes', () => {
    expect(parseDeepLink('squall://chat/12345678')).toEqual({ kind: 'chat', peer: '12345678' });
    expect(parseDeepLink('squall://chat/alex_1')).toEqual({ kind: 'chat', peer: 'alex_1' });
    expect(parseDeepLink('squall://action/new-chat')).toEqual({ kind: 'action', action: 'new-chat' });
    expect(parseDeepLink('squall://action/settings')).toEqual({ kind: 'action', action: 'settings' });
    expect(parseDeepLink('squall://action/support')).toEqual({ kind: 'action', action: 'support' });
    expect(parseDeepLink('squall://admin/dashboard')).toEqual({ kind: 'admin' });
    expect(parseDeepLink('squall://admin')).toEqual({ kind: 'admin' });
    expect(parseDeepLink('https://squall.arien-dev.de/chat/1')).toBeNull();
    expect(parseDeepLink('squall://chat/')).toBeNull();
    expect(parseDeepLink('squall://chat/<script>')).toBeNull();
    expect(parseDeepLink('squall://unknown/x')).toBeNull();
    const links = extractDeepLinksFromArgs(['--hidden', 'squall://chat/12345678', 'squall://bad/x', 'squall://action/settings']);
    expect(links).toHaveLength(2);
  });
  it('quotet Exec-Pfade mit Leerzeichen und % korrekt', () => {
    expect(quoteExecArg('/home/a/My Apps/SQUALL.AppImage')).toBe('"/home/a/My Apps/SQUALL.AppImage"');
    expect(quoteExecArg('/home/a/100%/App.AppImage')).toBe('/home/a/100%%/App.AppImage');
    expect(quoteExecArg('/home/a/50% x/App')).toBe('"/home/a/50%% x/App"');
    const auto = buildAutostartDesktopFile('/home/a/My Apps/SQUALL.AppImage');
    expect(auto).toContain('Exec="/home/a/My Apps/SQUALL.AppImage" --hidden');
    expect(auto).toContain('TryExec=/home/a/My Apps/SQUALL.AppImage');
    expect(auto).toContain('X-GNOME-Autostart-enabled=true');
    expect(auto).not.toContain('--no-sandbox');
    const integ = buildIntegrationDesktopFile('/home/a/My Apps/SQUALL.AppImage', '/icons/icon.png');
    expect(integ).toContain('Exec="/home/a/My Apps/SQUALL.AppImage" %u');
    expect(integ).toContain('MimeType=x-scheme-handler/squall;');
    expect(integ).toContain('StartupWMClass=de.arien-dev.squall');
    expect(integ).not.toContain('--no-sandbox');
  });
  it('Autostart-Datei in Temp-XDG_CONFIG_HOME anlegen und entfernen', () => {
    const home = tmp();
    const env = { ...process.env, XDG_CONFIG_HOME: home } as NodeJS.ProcessEnv;
    expect(autostartFilePath(env)).toBe(join(home, 'autostart', 'de.arien-dev.squall.desktop'));
    installAutoStart('/tmp/Mein Squall.AppImage', env);
    expect(isAutoStartEnabled(env)).toBe(true);
    const content = readFileSync(autostartFilePath(env), 'utf8');
    expect(content).toContain('Exec="/tmp/Mein Squall.AppImage" --hidden');
    expect(content).not.toContain('--no-sandbox');
    removeAutoStart(env);
    expect(isAutoStartEnabled(env)).toBe(false);
  });
  it('Desktop-Integration schreibt/entfernt nur eigene Dateien in Temp-HOME', async () => {
    const data = tmp();
    const config = tmp();
    const prevData = process.env.XDG_DATA_HOME;
    const prevConfig = process.env.XDG_CONFIG_HOME;
    process.env.XDG_DATA_HOME = data;
    process.env.XDG_CONFIG_HOME = config;
    try {
      await installDesktopIntegration({
        appImagePath: '/opt/My Apps/SQUALL.AppImage',
        iconSource: () => null
      });
      const desktopFile = join(data, 'applications', 'de.arien-dev.squall.desktop');
      expect(existsSync(desktopFile)).toBe(true);
      const content = readFileSync(desktopFile, 'utf8');
      expect(content).toContain('Exec="/opt/My Apps/SQUALL.AppImage" %u');
      expect(content).not.toContain('--no-sandbox');
      removeDesktopIntegration();
      expect(existsSync(desktopFile)).toBe(false);
    } finally {
      if (prevData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevData;
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevConfig;
    }
  });
});
