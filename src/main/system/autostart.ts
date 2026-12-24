import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildAutostartDesktopFile, buildIntegrationDesktopFile } from './deepLinks';
import { writePrivateFileAtomic } from '../vault/files';

export const APP_ID = 'de.arien-dev.squall';

export function xdgConfigHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME.trim() : join(homedir(), '.config');
}

export function xdgDataHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim() ? env.XDG_DATA_HOME.trim() : join(homedir(), '.local', 'share');
}

export function autostartFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdgConfigHome(env), 'autostart', `${APP_ID}.desktop`);
}

export function resolveAppImagePath(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): string | null {
  if (!isPackaged) return null;
  if (env.APPIMAGE && env.APPIMAGE.trim()) return env.APPIMAGE.trim();
  return execPath;
}

export function isAutoStartSupported(isPackaged: boolean, appImagePath: string | null): boolean {
  return !!(isPackaged && appImagePath && existsSync(appImagePath));
}

export function installAutoStart(appImagePath: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = autostartFilePath(env);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, buildAutostartDesktopFile(appImagePath), { mode: 0o644 });
}

export function removeAutoStart(env: NodeJS.ProcessEnv = process.env): void {
  const file = autostartFilePath(env);
  try {
    if (existsSync(file)) unlinkSync(file);
  } catch {
    // ignore
  }
}

export function isAutoStartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return existsSync(autostartFilePath(env));
}

export function updateAutoStartIfEnabled(appImagePath: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = autostartFilePath(env);
  if (!existsSync(file)) return;
  installAutoStart(appImagePath, env);
}

export function runIfAvailable(binary: string, args: string[]): Promise<void> {
  return new Promise((resolve) => {
    try {
      execFile(binary, args, { timeout: 8000 }, () => resolve());
    } catch {
      resolve();
    }
  });
}

export interface IconSourceResolver {
  (size: number): string | null;
}

export function iconSizes(): number[] {
  return [16, 24, 32, 48, 64, 128, 256, 512];
}

export async function installDesktopIntegration(opts: {
  appImagePath: string;
  iconSource: IconSourceResolver;
  env?: NodeJS.ProcessEnv;
  dataHome?: string;
  runCommand?: (bin: string, args: string[]) => Promise<void>;
}): Promise<{ desktopFile: string; iconDir: string }> {
  const env = opts.env ?? process.env;
  const dataHome = opts.dataHome ?? xdgDataHome(env);
  const appDir = join(dataHome, 'applications');
  const iconBase = join(dataHome, 'icons', 'hicolor');
  mkdirSync(appDir, { recursive: true });
  const icons: string[] = [];
  for (const size of iconSizes()) {
    const src = opts.iconSource(size);
    if (!src || !existsSync(src)) continue;
    const destDir = join(iconBase, `${size}x${size}`, 'apps');
    mkdirSync(destDir, { recursive: true });
    const dest = join(destDir, `${APP_ID}.png`);
    writeFileSync(dest, readFileSync(src));
    icons.push(dest);
  }
  const iconPath = join(iconBase, '256x256', 'apps', `${APP_ID}.png`);
  const desktopFile = join(appDir, `${APP_ID}.desktop`);
  writePrivateFileAtomic(desktopFile, buildIntegrationDesktopFile(opts.appImagePath, existsSync(iconPath) ? iconPath : icons[icons.length - 1] || ''));
  try {
    chmodSync(desktopFile, 0o644);
  } catch {
    // ignore
  }
  const run = opts.runCommand ?? runIfAvailable;
  await run('update-desktop-database', [appDir]);
  await run('xdg-mime', ['default', `${APP_ID}.desktop`, 'x-scheme-handler/squall']);
  return { desktopFile, iconDir: iconBase };
}

export function removeDesktopIntegration(opts?: { env?: NodeJS.ProcessEnv; dataHome?: string }): void {
  const env = opts?.env ?? process.env;
  const dataHome = opts?.dataHome ?? xdgDataHome(env);
  const desktopFile = join(dataHome, 'applications', `${APP_ID}.desktop`);
  try {
    if (existsSync(desktopFile)) unlinkSync(desktopFile);
  } catch {
    // ignore
  }
  for (const size of iconSizes()) {
    const icon = join(dataHome, 'icons', 'hicolor', `${size}x${size}`, 'apps', `${APP_ID}.png`);
    try {
      if (existsSync(icon)) unlinkSync(icon);
    } catch {
      // ignore
    }
  }
  void runIfAvailable('update-desktop-database', [join(dataHome, 'applications')]);
}
