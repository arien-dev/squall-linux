import React from 'react';
import type { UpdateState } from '../../shared/types';
import { Icon } from './ui';
import { t } from '../i18n';

export function UpdatePrompt({
  state,
  onSkip,
  onDownload
}: {
  state: UpdateState;
  onSkip: (version: string) => void;
  onDownload: () => void;
}) {
  if (!('info' in state) || !state.info) return null;
  const info = state.info;
  const busy = state.status === 'downloading' || state.status === 'ready';

  return (
    <div className="modal-backdrop update-backdrop">
      <div className="modal-card update-card" role="dialog" aria-modal="true" aria-label={t('Neue Version verfügbar')}>
        <div className="update-head">
          <div className="update-icon"><Icon name="download" size={24} /></div>
          <div>
            <h2>{t('Neue Version verfügbar')}</h2>
            <p className="muted small">
              <strong>Version {info.latestVersion}</strong> · {t('Installiert')}: {info.currentVersion}
            </p>
          </div>
        </div>

        {info.appInfo && (
          <div className="update-appinfo">
            <div className="update-appinfo-title"><Icon name="info" size={16} /> {t('Hinweis zum Update')}</div>
            <p>{info.appInfo}</p>
          </div>
        )}

        {state.status === 'downloading' && (
          <div className="update-progress">
            <div className="row-between small">
              <span>{t('Wird heruntergeladen…')}</span>
              <span>{Math.max(0, Math.min(100, Math.round(state.percent)))}%</span>
            </div>
            <div className="progress"><div className="progress-fill" style={{ width: `${Math.max(0, Math.min(100, state.percent))}%` }} /></div>
          </div>
        )}

        {state.status === 'ready' && (
          <p className="update-ready">{t('Download abgeschlossen. SQUALL wird neu gestartet…')}</p>
        )}

        {state.status === 'error' && (
          <div className="update-error">
            <strong>{t('Update konnte nicht heruntergeladen werden.')}</strong>
            {state.error && <span className="small">{t(state.error)}</span>}
          </div>
        )}

        <div className="update-actions">
          {!busy && (
            <button className="btn secondary" onClick={() => onSkip(info.latestVersion)}>
              {t('Überspringen')}
            </button>
          )}
          {state.status === 'error' ? (
            <button className="btn primary" onClick={onDownload}>{t('Erneut versuchen')}</button>
          ) : (
            <button className="btn primary" disabled={busy} onClick={onDownload}>
              <Icon name="download" size={16} /> {state.status === 'ready' ? t('Wird gestartet…') : t('Herunterladen & starten')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
