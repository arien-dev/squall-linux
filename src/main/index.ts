import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  protocol,
  session as electronSession,
  Tray,
  screen
} from 'electron';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, normalize, resolve, sep } from 'node:path';
import { SquallSession } from './session';
import type { SessionHost } from './session';
import { registerIpc } from './ipc/register';
import { UpdateManager } from './updater';
import type { CallEventMessage, CallInit, MainEvent } from '../shared/protocol';
import type { NotificationContent } from './notifications/content';
import { buildCallNotification } from './notifications/content';
import { extractDeepLinksFromArgs, type DeepLinkTarget } from './system/deepLinks';
import { configureSystemTrustStore } from './net/tls';

const APP_PROTOCOL = 'app';
const APP_HOST = 'squall';
const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'";
const DEV_CSP =
  "default-src 'self' http://localhost:* http://127.0.0.1:*; script-src 'self' 'unsafe-inline' http://localhost:* http://127.0.0.1:*; style-src 'self' 'unsafe-inline' http://localhost:* http://127.0.0.1:*; img-src 'self' data: blob: http://localhost:* http://127.0.0.1:*; media-src 'self' blob: http://localhost:* http://127.0.0.1:*; font-src 'self' http://localhost:* http://127.0.0.1:*; connect-src http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'";

app.setName('SQUALL');
// Autoplay nur für die App-eigenen Fenster (Klingelton im Anruffenster)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_PROTOCOL,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
]);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let ctrl: SquallSession;
let updater: UpdateManager;
let mainWindow: BrowserWindow | null = null;
let callWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let shutdownDone = false;
let closingCallWindow = false;
let callNotification: Notification | null = null;
const activeNotifications = new Set<Notification>();
const pendingDeepLinks: DeepLinkTarget[] = [];
let rendererLoaded = false;
let boundsTimer: NodeJS.Timeout | null = null;

const devServerUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL ? process.env.ELECTRON_RENDERER_URL.replace(/\/+$/, '') : null;

function rendererDir(): string {
  return join(__dirname, '../renderer');
}

function preloadPath(name: 'index' | 'call'): string {
  return join(__dirname, `../preload/${name}.js`);
}

function iconPath(file: string): string {
  const packaged = join(process.resourcesPath, 'icons', file);
  if (existsSync(packaged)) return packaged;
  const dev = join(app.getAppPath(), 'build', 'icons', file);
  return dev;
}

function isOwnUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('app://squall/')) return true;
  if (devServerUrl && url.startsWith(devServerUrl)) return true;
  return false;
}

function cspForCurrentMode(): string {
  return devServerUrl ? DEV_CSP : PROD_CSP;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

async function handleAppProtocol(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.host !== APP_HOST) return new Response('Not found', { status: 404 });
    let pathname = decodeURIComponent(url.pathname || '/');
    if (pathname === '/' || pathname === '') pathname = '/index.html';
    if (pathname.includes('\0') || pathname.includes('..')) return new Response('Forbidden', { status: 403 });
    const base = resolve(rendererDir());
    const target = normalize(join(base, pathname));
    if (target !== base && !target.startsWith(base + sep)) return new Response('Forbidden', { status: 403 });
    const info = await stat(target);
    if (!info.isFile()) return new Response('Not found', { status: 404 });
    const data = await readFile(target);
    const ext = target.slice(target.lastIndexOf('.')).toLowerCase();
    const headers: Record<string, string> = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Security-Policy': cspForCurrentMode(),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store'
    };
    return new Response(data as unknown as BodyInit, { status: 200, headers });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

function hardenWebContents(contents: Electron.WebContents): void {
  contents.on('will-navigate', (event, url) => {
    if (!isOwnUrl(url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function emitMainEvent(event: MainEvent): void {
  if (mainWindow && !mainWindow.isDestroyed() && rendererLoaded) {
    mainWindow.webContents.send('squall:event', event);
  }
  if (event.type === 'phase' && event.phase === 'unlocked') {
    setTimeout(() => flushDeepLinks(), 150);
  }
}

function flushDeepLinks(): void {
  if (!ctrl?.isUnlocked()) return;
  while (pendingDeepLinks.length) {
    const next = pendingDeepLinks.shift();
    if (next) ctrl.handleDeepLink(next);
  }
}

function routeDeepLink(target: DeepLinkTarget): void {
  if (!ctrl) return;
  if (ctrl.isUnlocked()) {
    showMainWindow();
    ctrl.handleDeepLink(target);
  } else {
    pendingDeepLinks.push(target);
  }
}

function cancelAllNotifications(): void {
  for (const n of activeNotifications) {
    try {
      n.close();
    } catch {
      // ignore
    }
  }
  activeNotifications.clear();
  if (callNotification) {
    try {
      callNotification.close();
    } catch {
      // ignore
    }
    callNotification = null;
  }
}

function showMessageNotification(content: NotificationContent, target: { peer?: string; support?: boolean }): void {
  if (!Notification.isSupported()) return;
  try {
    const notification = new Notification({
      title: content.title,
      body: content.body,
      silent: content.silent,
      urgency: content.urgency,
      icon: iconPath('256x256.png')
    });
    activeNotifications.add(notification);
    notification.on('close', () => activeNotifications.delete(notification));
    notification.on('click', () => {
      activeNotifications.delete(notification);
      showMainWindow();
      if (target.support) ctrl.handleDeepLink({ kind: 'action', action: 'support' });
      else if (target.peer) ctrl.handleDeepLink({ kind: 'chat', peer: target.peer });
      if (!rendererLoaded) pendingDeepLinks.push(target.support ? { kind: 'action', action: 'support' } : { kind: 'chat', peer: target.peer || '' });
    });
    notification.show();
  } catch {
    // Benachrichtigungsdienst kann fehlen
  }
}

function showCallNotification(name: string): void {
  if (!Notification.isSupported()) return;
  const payload = buildCallNotification(name);
  try {
    if (callNotification) {
      callNotification.close();
      callNotification = null;
    }
    const notification = new Notification({
      title: payload.title,
      body: payload.body,
      silent: true,
      urgency: 'critical',
      timeoutType: 'default',
      icon: iconPath('256x256.png')
    });
    callNotification = notification;
    notification.on('click', () => {
      if (callWindow && !callWindow.isDestroyed()) {
        if (callWindow.isMinimized()) callWindow.restore();
        callWindow.show();
        callWindow.moveTop();
        callWindow.focus();
      }
    });
    notification.on('close', () => {
      if (callNotification === notification) callNotification = null;
    });
    notification.show();
  } catch {
    // ignorieren; das Anruffenster bleibt trotzdem
  }
}

function cancelCallNotification(): void {
  if (callNotification) {
    try {
      callNotification.close();
    } catch {
      // ignore
    }
    callNotification = null;
  }
}

function buildTray(): void {
  if (tray) return;
  try {
    const image = nativeImage.createFromPath(iconPath('32x32.png'));
    if (image.isEmpty()) return;
    tray = new Tray(image);
    tray.setToolTip('SQUALL');
    tray.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible() && mainWindow.isFocused()) mainWindow.hide();
      else showMainWindow();
    });
    updateTray();
  } catch {
    tray = null;
  }
}

function requestQuit(): void {
  if (ctrl?.callManager?.hasActiveCall() && !quitting) {
    const res = dialog.showMessageBoxSync(mainWindow ?? callWindow ?? undefined as any, {
      type: 'question',
      buttons: ['Beenden', 'Abbrechen'],
      defaultId: 1,
      cancelId: 1,
      title: 'SQUALL beenden',
      message: 'Ein Anruf läuft.',
      detail: 'Möchtest du die App wirklich beenden? Der laufende Anruf wird beendet.'
    });
    if (res !== 0) return;
  }
  quitting = true;
  app.quit();
}

function updateTray(): void {
  if (!tray) return;
  const state = ctrl?.getTrayState() || { unlocked: false, muted: false, unread: 0 };
  tray.setToolTip(state.unread > 0 ? `SQUALL – ${state.unread} ungelesen` : 'SQUALL');
  const menu = Menu.buildFromTemplate([
    { label: 'SQUALL öffnen', click: () => showMainWindow() },
    {
      label: 'Neuer Chat',
      click: () => {
        showMainWindow();
        if (ctrl.isUnlocked()) emitMainEvent({ type: 'navigate', target: 'new-chat' });
      }
    },
    { type: 'separator' },
    {
      label: 'Jetzt sperren',
      enabled: state.unlocked,
      click: () => {
        void ctrl.lock();
      }
    },
    {
      label: 'Nachrichten stumm',
      type: 'checkbox',
      checked: state.muted,
      click: (item) => {
        ctrl.traySetMuted(!!item.checked);
      }
    },
    { type: 'separator' },
    { label: 'Beenden', click: () => requestQuit() }
  ]);
  tray.setContextMenu(menu);
}

function saveWindowBounds(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const bounds = mainWindow.getNormalBounds();
    ctrl.prefs.writePrefs({ windowBounds: bounds, maximized: mainWindow.isMaximized() });
  } catch {
    // ignore
  }
}

function scheduleBoundsSave(): void {
  if (boundsTimer) clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    boundsTimer = null;
    saveWindowBounds();
  }, 400);
}

function createMainWindow(): BrowserWindow {
  const prefs = ctrl.prefs.readPrefs();
  const saved = prefs.windowBounds;
  const dark = nativeTheme.shouldUseDarkColors;
  const options: Electron.BrowserWindowConstructorOptions = {
    width: saved?.width && saved.width >= 900 ? saved.width : 1180,
    height: saved?.height && saved.height >= 600 ? saved.height : 780,
    minWidth: 900,
    minHeight: 600,
    title: 'SQUALL',
    show: false,
    backgroundColor: dark ? '#000000' : '#f2f2f7',
    icon: iconPath('256x256.png'),
    webPreferences: {
      preload: preloadPath('index'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false
    }
  };
  if (saved?.x !== undefined && saved?.y !== undefined) {
    options.x = saved.x;
    options.y = saved.y;
  }
  const win = new BrowserWindow(options);
  mainWindow = win;
  win.setMenuBarVisibility(false);
  if (prefs.maximized) win.maximize();
  hardenWebContents(win.webContents);
  win.once('ready-to-show', () => {
    if (mainWindow === win && !startHiddenAccepted) {
      win.show();
    }
  });
  win.on('resize', scheduleBoundsSave);
  win.on('move', scheduleBoundsSave);
  win.on('maximize', scheduleBoundsSave);
  win.on('unmaximize', scheduleBoundsSave);
  win.on('close', (event) => {
    if (quitting) {
      saveWindowBounds();
      return;
    }
    const canTray = !!tray && ctrl.isCloseToTrayEnabled();
    if (canTray) {
      event.preventDefault();
      win.hide();
      saveWindowBounds();
      return;
    }
    if (ctrl.callManager?.hasActiveCall()) {
      event.preventDefault();
      const res = dialog.showMessageBoxSync(win, {
        type: 'question',
        buttons: ['Beenden', 'Abbrechen'],
        defaultId: 1,
        cancelId: 1,
        title: 'SQUALL beenden',
        message: 'Ein Anruf läuft.',
        detail: 'Möchtest du die App wirklich beenden? Der laufende Anruf wird beendet.'
      });
      if (res !== 0) return;
    }
    quitting = true;
    saveWindowBounds();
    app.quit();
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  win.webContents.on('did-finish-load', () => {
    rendererLoaded = true;
    setTimeout(() => flushDeepLinks(), 200);
    const notice = ctrl.getPendingWipeNotice();
    if (notice) emitMainEvent({ type: 'toast', message: notice, error: true });
  });
  if (devServerUrl) void win.loadURL(`${devServerUrl}/index.html`);
  else void win.loadURL('app://squall/index.html');
  return win;
}

let startHiddenAccepted = false;

async function openCallWindow(init: CallInit): Promise<void> {
  if (callWindow && !callWindow.isDestroyed()) {
    callWindow.show();
    callWindow.moveTop();
    callWindow.focus();
    return;
  }
  let display: Electron.Display;
  try {
    const cursor = screen.getCursorScreenPoint();
    display = screen.getDisplayNearestPoint(cursor);
  } catch {
    display = screen.getPrimaryDisplay();
  }
  const bounds = display.bounds;
  const work = display.workArea;
  const fullscreen = ctrl?.getCallFullscreen?.() ?? false;
  const compactIncoming = init.call.phase === 'incoming' && !fullscreen;
  init.compactIncoming = compactIncoming;
  const compactSize = 320;
  const normalWidth = Math.max(320, Math.min(960, work.width - 24));
  const normalHeight = Math.max(320, Math.min(640, work.height - 24));
  const winWidth = compactIncoming ? compactSize : fullscreen ? bounds.width : normalWidth;
  const winHeight = compactIncoming ? compactSize : fullscreen ? bounds.height : normalHeight;
  const winX = compactIncoming
    ? work.x + work.width - compactSize - 16
    : fullscreen
      ? bounds.x
      : work.x + Math.max(0, Math.floor((work.width - normalWidth) / 2));
  const winY = compactIncoming
    ? work.y + 16
    : fullscreen
      ? bounds.y
      : work.y + Math.max(0, Math.floor((work.height - normalHeight) / 2));
  const win = new BrowserWindow({
    x: winX,
    y: winY,
    width: winWidth,
    height: winHeight,
    show: false,
    fullscreen,
    alwaysOnTop: fullscreen || compactIncoming,
    skipTaskbar: compactIncoming,
    resizable: !compactIncoming,
    minimizable: true,
    maximizable: !compactIncoming,
    backgroundColor: compactIncoming ? '#1c1c1e' : '#000000',
    title: 'SQUALL Anruf',
    icon: iconPath('256x256.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath('call'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });
  callWindow = win;
  win.setMenuBarVisibility(false);
  hardenWebContents(win.webContents);
  if (!compactIncoming && !fullscreen) {
    try {
      const minW = Math.min(720, normalWidth);
      const minH = Math.min(520, normalHeight);
      win.setMinimumSize(minW, minH);
    } catch {
      // ignore
    }
  }
  win.once('ready-to-show', () => {
    if (callWindow !== win || win.isDestroyed()) return;
    win.show();
    win.moveTop();
    if (fullscreen || compactIncoming) {
      try {
        win.setAlwaysOnTop(true);
        try {
          win.setAlwaysOnTop(true, 'screen-saver');
        } catch {
          // X11-Verfeinerung optional
        }
      } catch {
        // ignore
      }
    }
    win.focus();
    win.flashFrame(true);
  });
  win.on('focus', () => {
    try {
      win.flashFrame(false);
    } catch {
      // ignore
    }
  });
  win.on('close', (event) => {
    if (quitting || closingCallWindow) return;
    if (ctrl.isCallStarted()) {
      event.preventDefault();
      const res = dialog.showMessageBoxSync(win, {
        type: 'question',
        buttons: ['Auflegen', 'Abbrechen'],
        defaultId: 1,
        cancelId: 1,
        title: 'Anruf beenden',
        message: 'Ein Anruf läuft.',
        detail: 'Möchtest du den Anruf wirklich beenden?'
      });
      if (res !== 0) return;
    }
  });
  win.on('closed', () => {
    if (callWindow === win) callWindow = null;
    if (closingCallWindow) {
      closingCallWindow = false;
      return;
    }
    void ctrl.callManager.handleWindowClosed().catch(() => {});
  });
  if (devServerUrl) void win.loadURL(`${devServerUrl}/call.html`);
  else void win.loadURL('app://squall/call.html');
  void init;
}

function expandCallWindow(): void {
  const win = callWindow;
  if (!win || win.isDestroyed()) return;
  const fullscreen = ctrl?.getCallFullscreen?.() ?? false;
  try {
    const display = screen.getDisplayMatching(win.getBounds());
    const work = display.workArea;
    const width = Math.max(320, Math.min(960, work.width - 24));
    const height = Math.max(320, Math.min(640, work.height - 24));
    win.setSkipTaskbar(false);
    win.setResizable(true);
    win.setMaximizable(true);
    if (fullscreen) {
      win.setAlwaysOnTop(true);
      win.setFullScreen(true);
      win.show();
      win.focus();
      return;
    }
    win.setFullScreen(false);
    win.setSize(width, height);
    win.center();
    win.setMinimumSize(Math.min(720, width), Math.min(520, height));
    win.setAlwaysOnTop(false);
    win.show();
    win.moveTop();
    win.focus();
  } catch {
    // ignore
  }
}

function closeCallWindow(): void {
  if (callWindow && !callWindow.isDestroyed()) {
    closingCallWindow = true;
    callWindow.destroy();
    callWindow = null;
  }
}

function sendCallWindowEvent(event: CallEventMessage): void {
  if (callWindow && !callWindow.isDestroyed()) {
    callWindow.webContents.send('call:event', event);
  }
}

function setupPermissions(): void {
  const ses = electronSession.defaultSession;
  const isKnown = (wc: Electron.WebContents): 'main' | 'call' | null => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === wc) return 'main';
    if (callWindow && !callWindow.isDestroyed() && callWindow.webContents === wc) return 'call';
    return null;
  };
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    try {
      if (permission !== 'media') return callback(false);
      const kind = isKnown(wc);
      if (!kind || !isOwnUrl(wc.getURL())) return callback(false);
      const types = (details as { mediaTypes?: string[] }).mediaTypes || [];
      if (kind === 'call') {
        if (!ctrl.isCallWindowActive()) return callback(false);
        const info = ctrl.callManager.callInfo;
        const ok = types.length > 0 && types.every((t) => (t === 'video' ? info?.callType === 'video' : t === 'audio'));
        return callback(ok);
      }
      if (kind === 'main') {
        const ok = types.length > 0 && types.every((t) => (t === 'video' ? ctrl.isQrScanActive() : t === 'audio' ? ctrl.isVoiceSessionActive() : false));
        return callback(ok);
      }
      return callback(false);
    } catch {
      return callback(false);
    }
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    try {
      if (permission !== 'media') return false;
      if (!wc) return false;
      if (!isOwnUrl(requestingOrigin || wc.getURL())) return false;
      const kind = isKnown(wc);
      if (kind === 'call') return ctrl.isCallWindowActive();
      if (kind === 'main') return ctrl.isQrScanActive() || ctrl.isVoiceSessionActive();
      return false;
    } catch {
      return false;
    }
  });
}

function setupCspHeaders(): void {
  electronSession.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (isOwnUrl(details.url)) {
      const headers = { ...(details.responseHeaders || {}) };
      headers['Content-Security-Policy'] = [cspForCurrentMode()];
      callback({ responseHeaders: headers });
    } else {
      callback({});
    }
  });
}

async function start(): Promise<void> {
  configureSystemTrustStore();
  protocol.handle(APP_PROTOCOL, handleAppProtocol);
  setupPermissions();
  setupCspHeaders();
  app.on('web-contents-created', (_e, contents) => {
    hardenWebContents(contents);
  });

  ctrl = new SquallSession();
  await ctrl.init();
  ctrl.setHost({
    emitMain: (event) => emitMainEvent(event),
    openCallWindow: (init) => openCallWindow(init),
    closeCallWindow: () => closeCallWindow(),
    sendCallWindowEvent: (event) => sendCallWindowEvent(event),
    showMessageNotification: (content, target) => showMessageNotification(content, target),
    showCallNotification: (name) => showCallNotification(name),
    cancelCallNotification: () => cancelCallNotification(),
    isMainWindowFocused: () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && mainWindow.isVisible(),
    clearRendererSession: async () => {
      cancelAllNotifications();
      try {
        await electronSession.defaultSession.clearCache();
        await electronSession.defaultSession.clearStorageData({
          storages: ['localstorage', 'indexdb', 'cookies', 'serviceworkers', 'cachestorage']
        });
      } catch {
        // ignore
      }
    },
    getMainWindow: () => mainWindow,
    updateTray: () => updateTray()
  } satisfies SessionHost);

  updater = new UpdateManager({
    currentVersion: app.getVersion(),
    arch: process.arch,
    updatesDir: join(app.getPath('userData'), 'updates'),
    emit: (state) => emitMainEvent({ type: 'update', state }),
    readSkippedVersion: () => ctrl.prefs.readPrefs().skippedUpdateVersion || null,
    writeSkippedVersion: (version) => { ctrl.prefs.writePrefs({ skippedUpdateVersion: version }); },
    relaunch: (execPath) => {
      app.relaunch({ execPath, args: [] });
    },
    quitForUpdate: () => {
      quitting = true;
      saveWindowBounds();
      app.quit();
    }
  });

  registerIpc(ctrl, {
    updater,
    isTrustedSender: (event) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      if (event.sender !== mainWindow.webContents) return false;
      const frameUrl = event.senderFrame?.url || event.sender.getURL();
      return isOwnUrl(frameUrl);
    },
    isTrustedCallSender: (event) => {
      if (!callWindow || callWindow.isDestroyed()) return false;
      if (event.sender !== callWindow.webContents) return false;
      const frameUrl = event.senderFrame?.url || event.sender.getURL();
      return isOwnUrl(frameUrl);
    },
    expandCallWindow: () => expandCallWindow(),
    testNotification: async () => {
      if (!Notification.isSupported()) return { ok: false, supported: false };
      try {
        const n = new Notification({ title: 'SQUALL', body: 'Test-Benachrichtigung – Benachrichtigungen funktionieren.', icon: iconPath('256x256.png') });
        activeNotifications.add(n);
        n.on('close', () => activeNotifications.delete(n));
        n.show();
        return { ok: true, supported: true };
      } catch {
        return { ok: false, supported: true };
      }
    }
  });

  // Start mit --hidden: nur bei aktiver Schnellentsperrung automatisch entsperren
  const hiddenArg = process.argv.includes('--hidden');
  startHiddenAccepted = false;
  if (hiddenArg) {
    try {
      const res = await ctrl.unlockKeyring();
      if (res.ok && ctrl.isAutoUnlockEnabled()) {
        startHiddenAccepted = true;
      } else if (res.ok) {
        // Entsperrt, aber Auto-Unlock nicht aktiv → Fenster zeigen
        startHiddenAccepted = false;
      }
    } catch {
      startHiddenAccepted = false;
    }
  }

  buildTray();
  if (!tray) {
    // Kein Tray verfügbar: Schließen beendet die App
  }
  createMainWindow();
  // Kein automatischer Update-Abruf im Hintergrund (keine ungefragten externen Requests).

  if (hiddenArg && startHiddenAccepted) {
    // Hauptfenster bleibt versteckt; Tray-Menü holt es hervor
  }

  for (const target of extractDeepLinksFromArgs(process.argv)) routeDeepLink(target);

  powerMonitor.on('resume', () => ctrl.onResume());
  setInterval(() => ctrl.onDeadmanTick(), 60000);
  setInterval(() => ctrl.onAutoLockTick(), 30000);
}

if (gotLock) {
  app.on('second-instance', (_event, commandLine) => {
    showMainWindow();
    if (!rendererLoaded) {
      // nach dem Laden verarbeiten
    }
    for (const target of extractDeepLinksFromArgs(commandLine)) routeDeepLink(target);
  });

  app.on('window-all-closed', () => {
    // App läuft im Tray weiter; Beenden erfolgt explizit
    if (process.platform !== 'linux') app.quit();
  });

  app.on('activate', () => {
    showMainWindow();
  });

  app.on('before-quit', (event) => {
    if (shutdownDone) return;
    event.preventDefault();
    quitting = true;
    void (async () => {
      try {
        if (ctrl) await ctrl.shutdown();
      } catch {
        // ignore
      }
      shutdownDone = true;
      app.quit();
    })();
  });

  app.whenReady().then(start).catch(() => {
    app.quit();
  });
}
