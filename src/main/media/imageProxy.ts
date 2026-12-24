/**
 * URL-Validierung für Link-Vorschauen. Es gibt keinen clientseitigen Bildabruf
 * mehr: Profilbilder laufen ausschließlich über GET /api/avatars/<userId>,
 * externe Vorschaubilder werden nicht geladen.
 */
export function validateHttpUrl(rawUrl: string): URL | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return null;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return null;
    if (url.port && url.port !== '80' && url.port !== '443') return null;
    return url;
  } catch {
    return null;
  }
}
