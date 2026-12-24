import tls from 'node:tls';

interface TlsCaApi {
  getCACertificates?: (type: 'default' | 'system' | 'bundled') => string[];
  setDefaultCACertificates?: (certs: string[]) => void;
}

/**
 * Erweitert den Node-TLS-Truststore um die System-CAs. Zertifikate werden
 * weiterhin vollständig geprüft; es gibt keine Abschaltung der Verifikation.
 */
export function configureSystemTrustStore(): void {
  try {
    const api = tls as unknown as TlsCaApi;
    if (typeof api.getCACertificates !== 'function' || typeof api.setDefaultCACertificates !== 'function') return;
    const defaults = api.getCACertificates('default') || [];
    const system = api.getCACertificates('system') || [];
    const merged = Array.from(new Set([...defaults, ...system]));
    if (merged.length > 0) api.setDefaultCACertificates(merged);
  } catch {
    // Node-Version ohne System-CA-API: Standard-Truststore bleibt aktiv.
  }
}
