import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('../utils/debug.js', () => ({
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('../utils/analytics.js', () => ({
  analytics: { capture: vi.fn() },
}));

vi.mock('./credentials.js', () => ({
  getCredentials: vi.fn(() => ({
    accessToken: 'access-token',
    expiresAt: Date.now() + 3_600_000,
    userId: 'user_x',
  })),
  updateTokens: vi.fn(),
}));

vi.mock('./token-refresh-client.js', () => ({
  refreshAccessToken: vi.fn(),
}));

vi.mock('./host-probe.js', () => ({
  observeHostFailure: vi.fn(),
}));

import { startCredentialProxy, startClaimTokenProxy, type CredentialProxyHandle } from './credential-proxy.js';
import { logError } from '../utils/debug.js';
import { analytics } from '../utils/analytics.js';
import { getCredentials } from './credentials.js';
import { refreshAccessToken } from './token-refresh-client.js';

/**
 * The socket timeout is the only knob standing between a long agent turn and a
 * spurious 504. The gateway aggregates streams internally, so a non-streaming
 * client can sit silent for minutes; 120s used to kill exactly those requests.
 * Both factories are covered because the unclaimed-environment install path
 * goes through the claim-token proxy, not the credential proxy.
 */
const EXPECTED_TIMEOUT_MS = 600_000;

/** A throwaway upstream so the proxied request completes instead of hanging. */
async function startUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('credential proxy upstream timeout', () => {
  let capturedOptions: http.RequestOptions[];
  let upstream: Awaited<ReturnType<typeof startUpstream>>;
  let proxy: CredentialProxyHandle | null = null;

  beforeEach(async () => {
    capturedOptions = [];
    upstream = await startUpstream();

    // Capture what the proxy asks the transport for, then let the real request
    // run so the response pipeline (and the test's fetch) actually completes.
    const realRequest = http.request;
    vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<typeof http.request>) => {
      capturedOptions.push(args[0] as http.RequestOptions);
      return realRequest(...args);
    }) as typeof http.request);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await proxy?.stop();
    proxy = null;
    await upstream.close();
  });

  it('startCredentialProxy forwards with a 600s socket timeout', async () => {
    proxy = await startCredentialProxy({ upstreamUrl: upstream.url });

    const res = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', body: '{}' });

    expect(res.status).toBe(200);
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0].timeout).toBe(EXPECTED_TIMEOUT_MS);
  });

  it('startClaimTokenProxy forwards with a 600s socket timeout', async () => {
    proxy = await startClaimTokenProxy({
      upstreamUrl: upstream.url,
      claimToken: 'claim_xyz',
      clientId: 'client_x',
    });

    const res = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', body: '{}' });

    expect(res.status).toBe(200);
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0].timeout).toBe(EXPECTED_TIMEOUT_MS);
  });
});

/**
 * On a cancel the `claude` child dies mid-request and the agent stops the proxy.
 * An upstream request left open (a long agent turn, up to the 600s idle
 * timeout) kept the CLI alive after "Installer canceled by user".
 */
describe('stopping the proxy with an upstream request in flight', () => {
  /** An upstream that holds each request open: no answer, or half an answer. */
  async function startHangingUpstream(mode: 'no-response' | 'partial-response') {
    let received!: () => void;
    const requestReceived = new Promise<void>((resolve) => (received = resolve));
    const socketClosed: Promise<void>[] = [];
    const server = http.createServer((_req, res) => {
      if (mode === 'partial-response') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: partial\n\n');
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

  const factories = [
    ['startCredentialProxy', (url: string) => startCredentialProxy({ upstreamUrl: url })],
    [
      'startClaimTokenProxy',
      (url: string) => startClaimTokenProxy({ upstreamUrl: url, claimToken: 'claim_xyz', clientId: 'client_x' }),
    ],
  ] as const;

  /** Resolves true if the promise settles within the deadline. */
  const settlesWithin = (promise: Promise<unknown>, ms: number) =>
    Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

  let upstream: Awaited<ReturnType<typeof startHangingUpstream>> | null = null;

  beforeEach(() => {
    vi.mocked(logError).mockClear();
  });

  afterEach(async () => {
    await upstream?.close();
    upstream = null;
  });

  it.each(factories)(
    '%s: closes the upstream connection when the client dies before any answer',
    async (_name, start) => {
      upstream = await startHangingUpstream('no-response');
      const proxy: CredentialProxyHandle = await start(upstream.url);
      const client = http.request(`${proxy.url}/v1/messages`, { method: 'POST' });
      client.on('error', () => {});
      client.end('{}');
      await upstream.requestReceived;

      // The `claude` child is killed on abort, then the agent stops the proxy.
      client.destroy();
      await proxy.stop();

      expect(await settlesWithin(upstream.allSocketsClosed(), 1_000)).toBe(true);
      expect(logError).not.toHaveBeenCalled();
    },
  );

  it.each(factories)(
    '%s: closes the upstream connection when stopped in the middle of a response',
    async (_name, start) => {
      upstream = await startHangingUpstream('partial-response');
      const proxy: CredentialProxyHandle = await start(upstream.url);
      const clientClosed = new Promise<void>((resolve) => {
        const client = http.request(`${proxy.url}/v1/messages`, { method: 'POST' }, (res) => {
          res.on('error', () => {});
          res.resume();
        });
        client.on('error', () => {});
        client.on('close', () => resolve());
        client.end('{}');
      });
      await upstream.requestReceived;

      await proxy.stop();

      expect(await settlesWithin(upstream.allSocketsClosed(), 1_000)).toBe(true);
      expect(await settlesWithin(clientClosed, 1_000)).toBe(true);
      expect(logError).not.toHaveBeenCalled();
    },
  );
});

// The credential proxy's lazy refresh is its own request. A cancel while it was
// pending left the CLI alive until the token endpoint answered (or 30s).
describe('stopping the credential proxy during a token refresh', () => {
  const realGetCredentials = vi.mocked(getCredentials).getMockImplementation();

  afterEach(() => {
    if (realGetCredentials) vi.mocked(getCredentials).mockImplementation(realGetCredentials);
    vi.mocked(refreshAccessToken).mockReset();
  });

  it('aborts the pending refresh and records no refresh failure', async () => {
    vi.mocked(logError).mockClear();
    vi.mocked(analytics.capture).mockClear();
    // Expired: the request waits for the refresh before going upstream.
    vi.mocked(getCredentials).mockImplementation(() => ({
      accessToken: 'expired-token',
      refreshToken: 'refresh-token',
      expiresAt: Date.now() - 1_000,
      userId: 'user_x',
    }));
    let refreshSignal: AbortSignal | undefined;
    // Like the real client: pending until its signal aborts, then 'canceled'.
    vi.mocked(refreshAccessToken).mockImplementation((_domain, _clientId, options) => {
      refreshSignal = options?.signal;
      return new Promise((resolve) => {
        options?.signal?.addEventListener('abort', () =>
          resolve({ success: false, error: 'Token refresh canceled', errorType: 'canceled' }),
        );
      });
    });
    const upstreamHit = vi.fn();
    const upstream = http.createServer((_req, res) => {
      upstreamHit();
      res.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const onRefreshExpired = vi.fn();
    const proxy = await startCredentialProxy({
      upstreamUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      refresh: { authkitDomain: 'http://127.0.0.1:9', clientId: 'client_x', onRefreshExpired },
    });

    const client = http.request(`${proxy.url}/v1/messages`, { method: 'POST' });
    client.on('error', () => {});
    client.end('{}');
    await vi.waitFor(() => expect(refreshAccessToken).toHaveBeenCalledOnce());
    expect(refreshSignal?.aborted).toBe(false);

    const stopped = proxy.stop();
    const settled = await Promise.race([
      stopped.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    await new Promise<void>((resolve) => upstream.close(() => resolve()));

    expect(settled).toBe(true);
    expect(refreshSignal?.aborted).toBe(true);
    expect(upstreamHit).not.toHaveBeenCalled();
    expect(onRefreshExpired).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
    expect(analytics.capture).not.toHaveBeenCalledWith(
      'installer.token.refresh',
      expect.objectContaining({ action: 'refresh_failure' }),
    );
  });
});
