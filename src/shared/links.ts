export const URL_REGEX = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;

export function extractUrls(text: string): string[] {
  const raw = String(text || '');
  const re = new RegExp(URL_REGEX.source, 'gi');
  const urls: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    let url = m[0];
    while (/[.,;:!?)]$/.test(url)) url = url.slice(0, -1);
    if (url) urls.push(url.startsWith('www.') ? `https://${url}` : url);
  }
  return [...new Set(urls)];
}

export function extractFirstUrl(text: string): string | null {
  return extractUrls(text)[0] ?? null;
}

export function parseMapCoordsFromUrl(urlStr: string): { lat: number; lon: number } | null {
  try {
    const full = /^https?:\/\//i.test(urlStr) ? urlStr : `https://${urlStr}`;
    const u = new URL(full);
    const host = u.hostname.toLowerCase();
    const isMapHost =
      /(^|\.)openstreetmap\.org$|(^|\.)osm\.org$|(^|\.)google\.[a-z.]+$|(^|\.)maps\.apple\.com$|(^|\.)bing\.com$/i.test(host) ||
      /(^|\.)maps\.google\./i.test(host);
    if (!isMapHost) return null;
    if (/google/i.test(host) && !/\/maps/i.test(u.pathname) && !/(maps\.google\.)/i.test(host) && !u.search) return null;
    let lat: number | null = null;
    let lon: number | null = null;
    const decodedHref = decodeURIComponent(u.href);
    let m = (u.hash || '').match(/map=\d+(?:\.\d+)?\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)/);
    if (m) {
      lat = parseFloat(m[1] ?? '');
      lon = parseFloat(m[2] ?? '');
    }
    if (lat === null || lon === null) {
      const mLat = u.search.match(/[?&](?:mlat|lat|latitude)=(-?\d+(?:\.\d+)?)/);
      const mLon = u.search.match(/[?&](?:mlon|lon|longitude)=(-?\d+(?:\.\d+)?)/);
      if (mLat && mLon) {
        lat = parseFloat(mLat[1] ?? '');
        lon = parseFloat(mLon[1] ?? '');
      }
    }
    if (lat === null || lon === null) {
      m = decodedHref.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
      if (m) {
        lat = parseFloat(m[1] ?? '');
        lon = parseFloat(m[2] ?? '');
      }
    }
    if (lat === null || lon === null) {
      m = decodedHref.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
      if (m) {
        lat = parseFloat(m[1] ?? '');
        lon = parseFloat(m[2] ?? '');
      }
    }
    if (lat === null || lon === null) {
      m = decodeURIComponent(u.search).match(
        /[?&](?:q|query|ll|sll|center)=(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/
      );
      if (m) {
        lat = parseFloat(m[1] ?? '');
        lon = parseFloat(m[2] ?? '');
      }
    }
    if (lat !== null && lon !== null && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      return { lat, lon };
    }
  } catch {
    // ungültige URL
  }
  return null;
}

export function detectAddressQuery(text: string): { query: string; coords?: { lat: number; lon: number } } | null {
  const clean = String(text || '').trim();
  if (!clean || clean.length < 6 || clean.length > 200) return null;
  if (/https?:\/\/|www\./i.test(clean) || clean.includes('\n')) return null;
  const coord = clean.match(/^(-?\d{1,2}\.\d{3,})\s*[,;]\s*(-?\d{1,3}\.\d{3,})$/);
  if (coord) {
    const lat = parseFloat(coord[1] ?? '');
    const lon = parseFloat(coord[2] ?? '');
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { query: clean, coords: { lat, lon } };
    return null;
  }
  const plzRe = /\b\d{5}\s+[A-ZÄÖÜ][\p{L}\-]+/u;
  const streetMatch = clean.match(
    /\b[A-ZÄÖÜ][\p{L}.\-]*(?:stra(?:ß|ss)e|str\.|weg|allee|platz|gasse|ring|damm|ufer|steig)\s+\d+[a-zA-Z]?(?:\s*,\s*\d{5}\s+[A-ZÄÖÜ][\p{L}\-]+)?/iu
  );
  const plzMatch = clean.match(plzRe);
  const hasStreet = !!streetMatch;
  const hasPlz = !!plzMatch;
  const words = clean.split(/\s+/).length;
  let locality = '';
  if (streetMatch && streetMatch.index !== undefined) {
    const afterStreet = clean.slice(streetMatch.index + streetMatch[0].length);
    const locMatch = afterStreet.match(/^\s*,\s*([A-ZÄÖÜ][\p{L}.\-]+(?:\s+[A-ZÄÖÜ][\p{L}.\-]+){0,3})(?=\s*(?:,|$))/u);
    if (locMatch) locality = locMatch[1]!.trim();
  }
  const commaPlaceRe = /^[A-ZÄÖÜ][\p{L}.\-]+(?:\s+[A-ZÄÖÜ][\p{L}.\-]+){0,3}(?:,\s*[A-ZÄÖÜ][\p{L}.\-]+(?:\s+[A-ZÄÖÜ][\p{L}.\-]+){0,3})+$/u;
  const looksLikeAddress = (hasStreet && (hasPlz || locality !== '' || words <= 5)) || (hasPlz && words <= 12);
  const looksLikePlace = !hasStreet && !hasPlz && commaPlaceRe.test(clean);
  if (!looksLikeAddress && !looksLikePlace) return null;
  let query = clean;
  if (streetMatch) {
    query = streetMatch[0].trim();
    if (!/\d{5}/.test(query)) {
      if (plzMatch && !query.includes(plzMatch[0])) query = `${query}, ${plzMatch[0].trim()}`;
      else if (locality) query = `${query}, ${locality}`;
    }
  } else if (plzMatch) {
    query = plzMatch[0].trim();
  }
  return { query: query.replace(/\s+/g, ' ').slice(0, 180) };
}

export function buildOsmLink(lat: number, lon: number): string {
  return `https://www.openstreetmap.org/?mlat=${lat.toFixed(5)}&mlon=${lon.toFixed(5)}#map=16/${lat.toFixed(5)}/${lon.toFixed(5)}`;
}

export function formatEventDate(dateStr: string): string {
  if (!dateStr) return '';
  const parts = String(dateStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return String(dateStr);
  const d = new Date(parts[0]!, (parts[1] ?? 1) - 1, parts[2] ?? 1);
  if (isNaN(d.getTime())) return String(dateStr);
  return d.toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function buildEventSummaryText(ev: {
  title?: string;
  date?: string;
  time?: string;
  location?: string;
  description?: string;
}): string {
  const parts = [`Event: ${ev.title || 'Event'}`];
  const dateStr = formatEventDate(ev.date || '');
  if (dateStr || ev.time) parts.push([dateStr, ev.time ? `${ev.time} Uhr` : ''].filter(Boolean).join(' '));
  if (ev.location) parts.push(`Ort: ${ev.location}`);
  if (ev.description) parts.push(ev.description);
  return parts.join('\n');
}

export function buildLocationSummaryText(loc: { label?: string; address?: string; lat: number; lon: number }): string {
  return `Standort: ${loc.label || 'Standort'}${loc.address ? ' – ' + loc.address : ''}\n${buildOsmLink(loc.lat, loc.lon)}`;
}
