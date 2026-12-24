import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { UpdatePrompt } from '../../src/renderer/components/UpdatePrompt';
import type { UpdateInfo, UpdateState } from '../../src/shared/types';

const info = (appInfo: string | null): UpdateInfo => ({
  currentVersion: '3.2.0',
  latestVersion: '3.3.0',
  tag: 'v3.3.0',
  releaseName: 'SQUALL 3.3.0',
  releaseUrl: 'https://github.com/arien-dev/squall-linux/releases/tag/v3.3.0',
  downloadUrl: 'https://github.com/arien-dev/squall-linux/releases/download/v3.3.0/SQUALL-3.3.0-x86_64.AppImage',
  fileName: 'SQUALL-3.3.0-x86_64.AppImage',
  appInfo
});

describe('Update-Hinweis', () => {
  it('zeigt APPINFO nur an, wenn der Release-Text einen Hinweis enthält', () => {
    const state: UpdateState = { status: 'available', info: info('Wichtiger Hinweis für alte Versionen') };
    const { rerender } = render(<UpdatePrompt state={state} onSkip={vi.fn()} onDownload={vi.fn()} />);
    expect(screen.getByText('Neue Version verfügbar')).toBeTruthy();
    expect(screen.getByText('Wichtiger Hinweis für alte Versionen')).toBeTruthy();
    expect(screen.getByText('Hinweis zum Update')).toBeTruthy();

    rerender(<UpdatePrompt state={{ status: 'available', info: info(null) }} onSkip={vi.fn()} onDownload={vi.fn()} />);
    expect(screen.queryByText('Hinweis zum Update')).toBeNull();
  });

  it('ruft Überspringen und Herunterladen auf', () => {
    const onSkip = vi.fn();
    const onDownload = vi.fn();
    render(<UpdatePrompt state={{ status: 'available', info: info(null) }} onSkip={onSkip} onDownload={onDownload} />);
    fireEvent.click(screen.getByRole('button', { name: 'Überspringen' }));
    expect(onSkip).toHaveBeenCalledWith('3.3.0');
    fireEvent.click(screen.getByRole('button', { name: /Herunterladen/ }));
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it('zeigt Fortschritt beim Herunterladen', () => {
    render(<UpdatePrompt state={{ status: 'downloading', info: info(null), percent: 42 }} onSkip={vi.fn()} onDownload={vi.fn()} />);
    expect(screen.getByText('42%')).toBeTruthy();
    expect(screen.getByText('Wird heruntergeladen…')).toBeTruthy();
  });
});
