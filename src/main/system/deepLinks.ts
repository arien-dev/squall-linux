export type DeepLinkTarget =
  | { kind: 'chat'; peer: string }
  | { kind: 'action'; action: 'new-chat' | 'settings' | 'support' }
  | { kind: 'admin' };

export function parseDeepLink(input: string): DeepLinkTarget | null {
  if (!input || typeof input !== 'string' || input.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'squall:') return null;
  const host = url.hostname.toLowerCase();
  const pathname = decodeURIComponent(url.pathname || '');
  const fullPath = (host + pathname).replace(/\/+$/g, '');
  if (host === 'chat') {
    const peer = pathname.replace(/^\/+/, '').trim();
    if (!peer || peer.length > 60) return null;
    if (!/^[A-Za-z0-9_.-]+$/.test(peer)) return null;
    return { kind: 'chat', peer };
  }
  if (host === 'action') {
    const action = pathname.replace(/^\/+/, '').toLowerCase();
    if (action === 'new-chat' || action === 'settings' || action === 'support') {
      return { kind: 'action', action };
    }
    return null;
  }
  if (fullPath === 'admin/dashboard' || fullPath === 'admin') return { kind: 'admin' };
  return null;
}

export function extractDeepLinksFromArgs(args: string[]): DeepLinkTarget[] {
  const out: DeepLinkTarget[] = [];
  for (const arg of args || []) {
    if (typeof arg !== 'string' || !arg.toLowerCase().startsWith('squall://')) continue;
    const parsed = parseDeepLink(arg);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** Freedesktop Exec-Quoting: Argumente mit Leerzeichen/Sonderzeichen in "" setzen, % -> %%, \ -> \\ */
export function quoteExecArg(value: string): string {
  const escapedPercent = String(value).replace(/%/g, '%%');
  const needsQuote = /[\s"'\\><~|&;$*()#`]/.test(escapedPercent);
  if (!needsQuote) return escapedPercent;
  const escaped = escapedPercent.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/`/g, '\\`').replace(/\$/g, '\\$');
  return `"${escaped}"`;
}

export function buildAutostartDesktopFile(appImagePath: string): string {
  const execPath = quoteExecArg(appImagePath);
  // TryExec ist ein einzelner Pfad (kein Quoting nach Spec); Sonderzeichen escapen
  const tryExec = appImagePath.replace(/%/g, '%%');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=SQUALL',
    'Comment=SQUALL im Hintergrund starten',
    `Exec=${execPath} --hidden`,
    `TryExec=${tryExec}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    ''
  ].join('\n');
}

export function buildIntegrationDesktopFile(appImagePath: string, iconPath: string): string {
  const execPath = quoteExecArg(appImagePath);
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=SQUALL',
    'Comment=SQUALL Encrypted Messenger',
    `Exec=${execPath} %u`,
    `Icon=${iconPath}`,
    'Terminal=false',
    'Categories=Network;InstantMessaging;',
    'Keywords=chat;messenger;squall;',
    'MimeType=x-scheme-handler/squall;',
    'StartupWMClass=de.arien-dev.squall',
    'Actions=NewChat;Settings;Support;',
    '',
    '[Desktop Action NewChat]',
    'Name=Neuer Chat',
    `Exec=${execPath} squall://action/new-chat`,
    '',
    '[Desktop Action Settings]',
    'Name=Einstellungen',
    `Exec=${execPath} squall://action/settings`,
    '',
    '[Desktop Action Support]',
    'Name=Support',
    `Exec=${execPath} squall://action/support`,
    ''
  ].join('\n');
}
