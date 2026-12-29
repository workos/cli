/**
 * Lightweight HTTP proxy that injects credentials into upstream requests.
 * Includes lazy token refresh - refreshes proactively when token is expiring soon.
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { logInfo, logError, logWarn } from '../utils/debug.js';
import { getCredentials, updateTokens, type Credentials } from './credentials.js';
import { analytics } from '../utils/analytics.js';
import { refreshAccessToken } from './token-refresh-client.js';
import { formatWorkOSCommand } from '../utils/command-invocation.js';
import { observeHostFailure } from './host-probe.js';

export interface RefreshConfig {
  /** AuthKit domain for refresh endpoint */
  authkitDomain: string;
  /** OAuth client ID */
  clientId: string;
  /** Threshold in ms - refresh when token expires within this window (default: 60000 = 1 min) */
  refreshThresholdMs?: number;
  /** Callback when refresh succeeds */
  onRefreshSuccess?: () => void;
  /** Callback when refresh fails permanently (token expired, invalid_grant) */
  onRefreshExpired?: () => void;
}

export interface CredentialProxyOptions {
  /** Upstream URL to forward requests to */
  upstreamUrl: string;
  /** Optional: specific port to bind (default: random) */
  port?: number;
  /** Optional: refresh configuration for lazy token refresh */
  refresh?: RefreshConfig;
}

export interface CredentialProxyHandle {
  /** Port the proxy is listening on */
  port: number;
  /** Full URL for the proxy (e.g., http://localhost:54321) */
  url: string;
  /** Stop the proxy server */
  stop: () => Promise<void>;
}

/**
 * Socket inactivity timeout for gateway requests. Node's `timeout` option is
 * already an idle timer, so this is a value change, not a mechanism change.
 * 600s matches the Anthropic SDK's own 10-minute non-streaming ceiling. It must
 * stay well above a single agent turn: when the gateway aggregates a stream
 * internally, a non-streaming client receives no bytes until the turn completes,
 * and the old 120s cut those requests off mid-flight.
 */
const UPSTREAM_IDLE_TIMEOUT_MS = 600_000;

// Hop-by-hop headers that must not be forwarded by proxies (RFC 7230 §6.1)
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Copy headers, excluding hop-by-hop headers */
function filterHeaders(headers: Record<string, string | string[] | undefined>): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase()) && value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** Build the upstream path, stripping the `beta` query param (unsupported by WorkOS LLM gateway) */
function buildUpstreamPath(reqUrl: string | undefined, upstream: URL): string {
  const requestPath = reqUrl || '/';
  const basePath = upstream.pathname.replace(/\/$/, '');
  const fullPath = basePath + requestPath;
  const upstreamUrl = new URL(fullPath, upstream.origin);
  const searchParams = new URLSearchParams(upstreamUrl.search);
  searchParams.delete('beta');
  const queryString = searchParams.toString();
  return upstreamUrl.pathname + (queryString ? `?${queryString}` : '');
}

// Module-level state for lazy refresh
let refreshPromise: Promise<void> | null = null;
let refreshConfig: RefreshConfig | null = null;
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Perform token refresh, updating credentials file.
 * Returns true if refresh succeeded. `signal` is the proxy's stop signal, so a
 * refresh still in flight when the proxy stops (on a cancel) doesn't keep the
 * CLI alive for up to the refresh client's 30s timeout.
 */
async function doRefresh(signal: AbortSignal): Promise<boolean> {
  if (!refreshConfig) {
    logError('[credential-proxy] No refresh config available');
    return false;
  }

  const { authkitDomain, clientId, onRefreshSuccess, onRefreshExpired } = refreshConfig;
  const startTime = Date.now();

  logInfo('[credential-proxy] Starting token refresh...');

  analytics.capture('installer.token.refresh', {
    action: 'refresh_attempt',
    trigger: 'lazy',
  });

  const result = await refreshAccessToken(authkitDomain, clientId, { signal });

  // The proxy stopped mid-refresh (the installer was canceled): not a failure.
  if (result.errorType === 'canceled') {
    logInfo('[credential-proxy] Token refresh canceled: the proxy stopped');
    return false;
  }

  if (result.success && result.accessToken && result.expiresAt) {
    // Update credentials file atomically
    updateTokens(result.accessToken, result.expiresAt, result.refreshToken);

    consecutiveFailures = 0;
    const durationMs = Date.now() - startTime;

    logInfo(
      `[credential-proxy] Token refreshed in ${durationMs}ms, expires: ${new Date(result.expiresAt).toISOString()}`,
    );

    analytics.capture('installer.token.refresh', {
      action: 'refresh_success',
      duration_ms: durationMs,
      token_rotated: !!result.refreshToken,
    });

    onRefreshSuccess?.();
    return true;
  }

  consecutiveFailures++;

  logError(`[credential-proxy] Refresh failed: ${result.error}`);

  analytics.capture('installer.token.refresh', {
    action: 'refresh_failure',
    error_type: result.errorType || 'unknown',
    error_message: result.error || 'Unknown error',
    consecutive_failures: consecutiveFailures,
  });

  // Handle permanent failure
  if (result.errorType === 'invalid_grant' || consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    logError('[credential-proxy] Refresh token expired or too many failures');
    onRefreshExpired?.();
  }

  return false;
}

/**
 * Ensure we have valid credentials, refreshing if needed.
 * Uses a promise-based lock to prevent concurrent refreshes.
 *
 * @returns Credentials to use for request, or null if unavailable
 */
async function ensureValidCredentials(thresholdMs: number, signal: AbortSignal): Promise<Credentials | null> {
  const creds = getCredentials();

  if (!creds?.accessToken) {
    return null;
  }

  // No refresh token = can't refresh, just use what we have
  if (!creds.refreshToken || !refreshConfig) {
    return creds;
  }

  const timeUntilExpiry = creds.expiresAt - Date.now();

  if (timeUntilExpiry <= 0) {
    // Token expired - must wait for refresh
    logWarn('[credential-proxy] Token expired, waiting for refresh...');

    if (!refreshPromise) {
      refreshPromise = doRefresh(signal)
        .then(() => {})
        .finally(() => {
          refreshPromise = null;
        });
    }

    await refreshPromise;
    return getCredentials(); // Return fresh credentials
  }

  if (timeUntilExpiry < thresholdMs) {
    // Token expiring soon - trigger background refresh, but use current token
    logInfo(`[credential-proxy] Token expires in ${Math.round(timeUntilExpiry / 1000)}s, triggering refresh`);

    if (!refreshPromise) {
      refreshPromise = doRefresh(signal)
        .then(() => {})
        .finally(() => {
          refreshPromise = null;
        });
    }
    // Don't await - fire and forget, use current (still valid) token
  }

  return creds;
}

/**
 * What one proxy has in flight: upstream requests and a token refresh. When the
 * installer is canceled, the `claude` child dies mid-request and the proxy
 * stops. Work left open (a long agent turn, up to the 600s idle timeout, or a
 * refresh, up to 30s) would keep the CLI alive after "Installer canceled by
 * user", so stopping aborts it all.
 */
class InFlight {
  private readonly open = new Set<http.ClientRequest>();
  private readonly aborted = new WeakSet<http.ClientRequest>();
  private readonly stopController = new AbortController();

  /** Aborted when the proxy stops. Passed to the token refresh. */
  get stopSignal(): AbortSignal {
    return this.stopController.signal;
  }

  /** Whether to skip the upstream call: the proxy stopped or the client left. */
  shouldSkip(res: http.ServerResponse): boolean {
    return this.stopController.signal.aborted || res.destroyed;
  }

  /** Track a request until it closes. Abort it if its client disconnects first. */
  track(proxyReq: http.ClientRequest, res: http.ServerResponse): void {
    this.open.add(proxyReq);
    proxyReq.on('close', () => this.open.delete(proxyReq));
    res.on('close', () => {
      if (!res.writableFinished) this.abort(proxyReq);
    });
  }

  /**
   * Handle a response error. Aborting mid-response makes the response emit
   * 'error', and an unhandled 'error' throws. Only an error this proxy didn't
   * cause is logged.
   */
  onResponseError(
    proxyReq: http.ClientRequest,
    proxyRes: http.IncomingMessage,
    res: http.ServerResponse,
    label: string,
  ): void {
    proxyRes.on('error', (err) => {
      if (!this.wasAborted(proxyReq)) logError(`[${label}] Upstream response error:`, err.message);
      res.destroy();
    });
  }

  /** True for a request this proxy aborted on purpose: its error is expected. */
  wasAborted(proxyReq: http.ClientRequest): boolean {
    return this.aborted.has(proxyReq);
  }

  /** Abort everything in flight and skip any request that arrives later. */
  stopAll(): void {
    this.stopController.abort();
    for (const proxyReq of this.open) this.abort(proxyReq);
  }

  private abort(proxyReq: http.ClientRequest): void {
    this.aborted.add(proxyReq);
    proxyReq.destroy();
  }
}

/**
 * Start the credential injector proxy with optional lazy refresh.
 */
export async function startCredentialProxy(options: CredentialProxyOptions): Promise<CredentialProxyHandle> {
  const upstream = new URL(options.upstreamUrl);
  const useHttps = upstream.protocol === 'https:';
  const thresholdMs = options.refresh?.refreshThresholdMs ?? 60_000;

  // Store refresh config for lazy refresh
  refreshConfig = options.refresh ?? null;
  consecutiveFailures = 0;

  const inFlight = new InFlight();
  const server = http.createServer(async (req, res) => {
    await handleRequest(req, res, upstream, useHttps, thresholdMs, inFlight);
  });

  // Find available port
  const port = await new Promise<number>((resolve, reject) => {
    const tryPort = options.port ?? 0; // 0 = random available port
    let attempts = 0;
    const maxAttempts = 10;

    const tryListen = (p: number) => {
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE' && attempts < maxAttempts) {
          attempts++;
          tryListen(0); // Try random port
        } else {
          observeHostFailure('localhost-bind', err, {
            operation: 'listen',
            target: `127.0.0.1:${p}`,
            label: 'credential proxy',
          });
          reject(err);
        }
      });

      server.listen(p, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          resolve(addr.port);
        } else {
          reject(new Error('Failed to get server address'));
        }
      });
    };

    tryListen(tryPort);
  });

  const url = `http://127.0.0.1:${port}`;
  logInfo(`[credential-proxy] Started on ${url}, forwarding to ${options.upstreamUrl}`);
  if (refreshConfig) {
    logInfo(`[credential-proxy] Lazy refresh enabled, threshold: ${thresholdMs}ms`);
  }

  // Telemetry for proxy start
  analytics.capture('installer.proxy', {
    action: 'start',
    port,
    refresh_enabled: !!refreshConfig,
  });

  return {
    port,
    url,
    stop: async () => {
      // Clear refresh state (stopServer cancels a refresh still in flight)
      refreshConfig = null;
      refreshPromise = null;
      consecutiveFailures = 0;
      await stopServer(server, inFlight);
    },
  };
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstream: URL,
  useHttps: boolean,
  thresholdMs: number,
  inFlight: InFlight,
): Promise<void> {
  // Get valid credentials, potentially triggering refresh
  const creds = await ensureValidCredentials(thresholdMs, inFlight.stopSignal);
  // The proxy may have stopped, or the client gone, while the refresh ran.
  if (inFlight.shouldSkip(res)) return;

  if (!creds?.accessToken) {
    logError('[credential-proxy] No credentials available');
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: 'credentials_unavailable',
        message: `Not authenticated. Run \`${formatWorkOSCommand('auth login')}\` first.`,
      }),
    );
    return;
  }

  // Build upstream request
  const headers = filterHeaders(req.headers);
  headers['authorization'] = `Bearer ${creds.accessToken}`;
  headers['host'] = upstream.host;
  const finalPath = buildUpstreamPath(req.url, upstream);

  const requestOptions: http.RequestOptions = {
    hostname: upstream.hostname,
    port: upstream.port || (useHttps ? 443 : 80),
    path: finalPath,
    method: req.method,
    headers,
    timeout: UPSTREAM_IDLE_TIMEOUT_MS,
  };

  const transport = useHttps ? https : http;

  const proxyReq = transport.request(requestOptions, (proxyRes) => {
    inFlight.onResponseError(proxyReq, proxyRes, res, 'credential-proxy');
    res.writeHead(proxyRes.statusCode || 500, filterHeaders(proxyRes.headers));
    proxyRes.pipe(res);
  });
  inFlight.track(proxyReq, res);

  proxyReq.on('error', (err) => {
    if (inFlight.wasAborted(proxyReq)) return;
    logError('[credential-proxy] Upstream error:', err.message);

    if (!res.headersSent) {
      if ((err as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'upstream_unavailable',
            message: 'Could not connect to upstream server',
          }),
        );
      } else if ((err as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'upstream_timeout',
            message: 'Upstream server timed out',
          }),
        );
      } else {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'proxy_error',
            message: err.message,
          }),
        );
      }
    }
  });

  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.writeHead(504, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'upstream_timeout',
          message: 'Upstream server timed out',
        }),
      );
    }
  });

  // Stream request body
  req.pipe(proxyReq);
}

/**
 * Start a lightweight proxy that injects claim token headers for unclaimed environments.
 * No refresh logic — claim tokens are assumed valid for the duration of an install session.
 */
export async function startClaimTokenProxy(options: {
  upstreamUrl: string;
  claimToken: string;
  clientId: string;
}): Promise<CredentialProxyHandle> {
  const upstream = new URL(options.upstreamUrl);
  const useHttps = upstream.protocol === 'https:';

  const inFlight = new InFlight();
  const server = http.createServer(async (req, res) => {
    if (inFlight.shouldSkip(res)) return;
    const headers = filterHeaders(req.headers);
    headers['x-workos-claim-token'] = options.claimToken;
    headers['x-workos-client-id'] = options.clientId;
    headers['host'] = upstream.host;
    const finalPath = buildUpstreamPath(req.url, upstream);

    const transport = useHttps ? https : http;

    const proxyReq = transport.request(
      {
        hostname: upstream.hostname,
        port: upstream.port || (useHttps ? 443 : 80),
        path: finalPath,
        method: req.method,
        headers,
        timeout: UPSTREAM_IDLE_TIMEOUT_MS,
      },
      (proxyRes) => {
        inFlight.onResponseError(proxyReq, proxyRes, res, 'claim-token-proxy');
        res.writeHead(proxyRes.statusCode || 500, filterHeaders(proxyRes.headers));
        proxyRes.pipe(res);
      },
    );
    inFlight.track(proxyReq, res);

    proxyReq.on('error', (err) => {
      if (inFlight.wasAborted(proxyReq)) return;
      logError('[claim-token-proxy] Upstream error:', err.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'proxy_error', message: err.message }));
      }
    });

    proxyReq.on('timeout', () => {
      proxyReq.destroy();
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream_timeout', message: 'Upstream server timed out' }));
      }
    });

    req.pipe(proxyReq);
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', (err) => {
      observeHostFailure('localhost-bind', err, {
        operation: 'listen',
        target: '127.0.0.1:0',
        label: 'claim token proxy',
      });
      reject(err);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(new Error('Failed to get server address'));
    });
  });

  const url = `http://127.0.0.1:${port}`;
  logInfo(`[claim-token-proxy] Started on ${url}, forwarding to ${options.upstreamUrl}`);

  return {
    port,
    url,
    stop: async () => stopServer(server, inFlight),
  };
}

function stopServer(server: http.Server, inFlight: InFlight): Promise<void> {
  // Abort upstream calls and a token refresh still in flight, and drop client
  // connections now: any of them would otherwise keep the process alive after
  // the agent stopped.
  inFlight.stopAll();
  server.closeAllConnections?.();
  return new Promise((resolve, reject) => {
    // Set a timeout for graceful shutdown
    const timeout = setTimeout(() => {
      logInfo('[credential-proxy] Force closing after timeout');
      server.closeAllConnections?.();
      resolve();
    }, 5000);

    server.close((err) => {
      clearTimeout(timeout);
      if (err) {
        logError('[credential-proxy] Error stopping server:', err);
        reject(err);
      } else {
        logInfo('[credential-proxy] Stopped');
        resolve();
      }
    });
  });
}
