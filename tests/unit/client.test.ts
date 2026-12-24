import { describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiClient } from '../../src/main/api/client';

async function startServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/revoked-401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'session_revoked' }));
      return;
    }
    if (req.url === '/api/avatars/u1') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ session_revoked: true }));
      return;
    }
    if (req.url === '/api/files/secret') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'session_revoked' }));
      return;
    }
    if (req.url === '/api/plain-401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid token' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('ApiClient Sitzungswiderruf', () => {
  it('401/403 mit session_revoked (request, Avatar, Download) löscht Token und meldet Widerruf', async () => {
    const { server, baseUrl } = await startServer();
    try {
      const api = new ApiClient(baseUrl);
      const onSessionRevoked = vi.fn();
      const onUnauthorized = vi.fn();
      api.onSessionRevoked = onSessionRevoked;
      api.onUnauthorized = onUnauthorized;

      const expires = Date.now() + 60_000;
      api.setToken('langzeit-token', expires);
      await expect(api.request('/api/revoked-401')).rejects.toMatchObject({ status: 401, code: 'session_revoked' });
      expect(api.token).toBeNull();
      expect(onSessionRevoked).toHaveBeenLastCalledWith({ code: 'session_revoked', status: 401 });

      api.setToken('langzeit-token', expires);
      await expect(api.getAvatarBytes('u1')).rejects.toMatchObject({ status: 403, code: 'session_revoked' });
      expect(api.token).toBeNull();
      expect(onSessionRevoked).toHaveBeenLastCalledWith({ code: 'session_revoked', status: 403 });

      api.setToken('langzeit-token', expires);
      await expect(api.downloadFileBytes('/api/files/secret')).rejects.toMatchObject({ status: 403, code: 'session_revoked' });
      expect(api.token).toBeNull();
      expect(onSessionRevoked).toHaveBeenCalledTimes(3);
      expect(onUnauthorized).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('Passkey-Pfade werden ohne Netzwerk mit 410 abgelehnt', async () => {
    const api = new ApiClient('https://squall.arien-dev.de');
    api.setToken('token', Date.now() + 60_000);
    await expect(api.request('/api/passkey/login', { method: 'POST', auth: false })).rejects.toMatchObject({
      status: 410,
      code: 'passkey_removed'
    });
    await expect(api.request('/api/webauthn/register', { method: 'POST', auth: false })).rejects.toMatchObject({
      status: 410,
      code: 'passkey_removed'
    });
  });
});
