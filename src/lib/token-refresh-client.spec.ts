import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('../utils/debug.js', () => ({
  logInfo: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('./credentials.js', () => ({
  getCredentials: vi.fn(() => ({
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    expiresAt: Date.now() - 1_000,
    userId: 'user_x',
  })),
}));

import { refreshAccessToken } from './token-refresh-client.js';
import { logError } from '../utils/debug.js';

type Mode = 'no-response' | 'partial-body' | 'success';

/** A local token endpoint. It can hang before headers, hang mid-body, or answer. */
async function startTokenServer(mode: Mode) {
  let received!: () => void;
  const requestReceived = new Promise<void>((resolve) => (received = resolve));
  const socketClosed: Promise<void>[] = [];
  const server = http.createServer((_req, res) => {
    if (mode === 'success') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'new-token', token_type: 'Bearer', expires_in: 3600 }));
    } else if (mode === 'partial-body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"access_token":"new-');
    }
    received();
  });
  server.on('connection', (socket) => {
    socketClosed.push(new Promise((resolve) => socket.on('close', () => resolve())));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requestReceived,
    allSocketsClosed: () => Promise.all(socketClosed),
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Resolves true if the promise settles within the deadline. */
const settlesWithin = (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

describe('refreshAccessToken cancellation', () => {
  let tokenServer: Awaited<ReturnType<typeof startTokenServer>> | null = null;

  beforeEach(() => {
    vi.mocked(logError).mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await tokenServer?.close();
    tokenServer = null;
  });

  // The credential proxy refreshes with its own signal and aborts it when it
  // stops on a cancel. A refresh still waiting kept the CLI alive for up to 30s.
  it.each([
    ['before the response headers', 'no-response'],
    ['after the headers, with a partial body', 'partial-body'],
  ] as const)('stops promptly when canceled %s, and reports a cancel, not a failure', async (_when, mode) => {
    tokenServer = await startTokenServer(mode);
    const cancel = new AbortController();

    const refresh = refreshAccessToken(tokenServer.url, 'client_x', { signal: cancel.signal });
    await tokenServer.requestReceived;
    cancel.abort();

    expect(await settlesWithin(refresh, 1_000)).toBe(true);
    await expect(refresh).resolves.toEqual({
      success: false,
      error: 'Token refresh canceled',
      errorType: 'canceled',
    });
    // The token endpoint sees the disconnect without closing anything itself.
    expect(await settlesWithin(tokenServer.allSocketsClosed(), 1_000)).toBe(true);
    expect(logError).not.toHaveBeenCalled();
  });

  it('does not send the request when already canceled', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const cancel = new AbortController();
    cancel.abort();

    await expect(
      refreshAccessToken('http://127.0.0.1:9', 'client_x', { signal: cancel.signal }),
    ).resolves.toMatchObject({ success: false, errorType: 'canceled' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still refreshes normally without a signal, and clears its timer', async () => {
    tokenServer = await startTokenServer('success');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    const result = await refreshAccessToken(tokenServer.url, 'client_x');

    expect(result).toMatchObject({ success: true, accessToken: 'new-token' });
    expect(clearSpy).toHaveBeenCalled();
  });
});
