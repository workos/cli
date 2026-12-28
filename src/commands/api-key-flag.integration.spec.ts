/**
 * The API-key precedence through the REAL command line: bin.ts parses
 * `--api-key` with yargs, the resource-group middleware hands it to the auth
 * selector, and the request goes out with that key. api-key-auth.spec.ts
 * covers the selector in-process; this drives the actual CLI as a subprocess
 * (bin.ts runs at import and has no seams) against a local HTTP stub of the
 * WorkOS API, with a throwaway HOME and file-only credential storage so the
 * host keychain and ~/.workos are never touched.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const binPath = fileURLToPath(new URL('../bin.ts', import.meta.url));
const forceInsecureStorageImport = fileURLToPath(new URL('../test/force-insecure-storage.ts', import.meta.url));

const ORG = {
  object: 'organization',
  id: 'org_1',
  name: 'FooCorp',
  domains: [],
  metadata: {},
  external_id: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

let server: Server;
let baseUrl: string;
/** Requests the stub saw. Unclaimed profiles also trigger an unrelated claim-status check, so assertions filter. */
const seen: Array<{ method: string; url: string; auth: string }> = [];
/** Authorization headers sent to the organizations API (the resource command's own requests). */
const orgAuth = () => seen.filter((request) => request.url.startsWith('/organizations')).map((request) => request.auth);
let home: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ method: String(req.method), url: String(req.url), auth: String(req.headers.authorization ?? '') });
    if (req.method === 'GET' && req.url === '/organizations/org_1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ORG));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  // Drop any connection a stray child still holds, so close() can't hang.
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  home = mkdtempSync(join(tmpdir(), 'wos-cli-api-key-it-'));
  // An unclaimed active profile with its own key: the lowest-precedence key.
  mkdirSync(join(home, '.workos'), { recursive: true });
  writeFileSync(
    join(home, '.workos', 'config.json'),
    JSON.stringify({
      activeEnvironment: 'unclaimed',
      environments: {
        unclaimed: {
          name: 'unclaimed',
          type: 'unclaimed',
          apiKey: 'sk_test_unclaimed',
          clientId: 'client_test',
          claimToken: 'claim_test',
        },
      },
    }),
  );
});

afterEach(() => {
  // A test that timed out can leave its CLI child running; never let it outlive the test.
  for (const child of running) child.kill('SIGKILL');
  running.clear();
  rmSync(home, { recursive: true, force: true });
});

/** CLI children still running; killed in afterEach. */
const running = new Set<ChildProcess>();

/** Kill a hung CLI well before the 30s test timeout, so the failure names the hang. */
const CHILD_TIMEOUT_MS = 20_000;

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      'bun',
      [
        '--preload',
        forceInsecureStorageImport,
        binPath,
        ...args,
        ...(env.WORKOS_FORCE_TTY ? [] : ['--json']),
        '--insecure-storage',
      ],
      {
        // An empty cwd: nothing for Bun to auto-load from a .env file.
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          TMPDIR: home,
          WORKOS_MODE: 'agent',
          WORKOS_TELEMETRY: 'false',
          WORKOS_API_URL: baseUrl,
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    running.add(child);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      stderr += `\nkilled after ${CHILD_TIMEOUT_MS / 1000}s`;
      child.kill('SIGKILL');
    }, CHILD_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('--api-key through the real command line', () => {
  it.each([[''], ['   '], ['first', '--api-key', 'second']])(
    'rejects empty or repeated --api-key (%s) without fallback',
    async (...values) => {
      const result = await runCli(['organization', 'get', 'org_1', '--api-key', ...values], {
        WORKOS_API_KEY: 'sk_test_fallback',
      });
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stderr.trim().split('\n').pop()!)).toMatchObject({
        error: { code: 'invalid_argument' },
      });
      expect(orgAuth()).toEqual([]);
    },
  );

  it.each(['flag', 'env'])(
    'does not advertise a profile endpoint for a %s key in human mode',
    async (source) => {
      writeFileSync(
        join(home, '.workos', 'config.json'),
        JSON.stringify({
          activeEnvironment: 'sandbox',
          environments: { sandbox: { name: 'sandbox', type: 'sandbox', endpoint: 'http://127.0.0.1:1/' } },
        }),
      );
      // The conflicting environment flag stops the command before it can leave the machine.
      const args = ['org', 'get', 'org_1', '--environment-id', 'env_1'];
      if (source === 'flag') args.push('--api-key', 'sk_test_flag');
      const env = {
        WORKOS_MODE: undefined,
        WORKOS_FORCE_TTY: '1',
        WORKOS_API_KEY: source === 'env' ? 'sk_test_env' : '',
        WORKOS_API_URL: '',
      };
      const result = await runCli(args, env);
      expect(result.stderr).toContain('--environment-id cannot be combined');
      expect(result.stderr).not.toContain('127.0.0.1:1/');
      const override = await runCli(args, { ...env, WORKOS_API_URL: baseUrl });
      expect(override.stderr).toContain(baseUrl);
      if (source === 'env') {
        const branding = await runCli(['branding', 'get'], env);
        expect(branding.stderr).toContain('127.0.0.1:1/');
      }
    },
    30_000,
  );

  it('sends the --api-key flag over WORKOS_API_KEY and the unclaimed profile with an API key', async () => {
    const result = await runCli(['organization', 'get', 'org_1', '--api-key', 'sk_test_flag'], {
      WORKOS_API_KEY: 'sk_test_env',
    });

    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ organization: { id: 'org_1', name: 'FooCorp' } });
    expect(orgAuth()).toEqual(['Bearer sk_test_flag']);
  }, 30_000);

  it('falls back to WORKOS_API_KEY, then the unclaimed profile’s key, with an API key from each', async () => {
    const fromEnv = await runCli(['organization', 'get', 'org_1'], { WORKOS_API_KEY: 'sk_test_env' });
    expect(fromEnv.code, fromEnv.stderr).toBe(0);

    const fromProfile = await runCli(['org', 'get', 'org_1']);
    expect(fromProfile.code, fromProfile.stderr).toBe(0);

    expect(orgAuth()).toEqual(['Bearer sk_test_env', 'Bearer sk_test_unclaimed']);
  }, 30_000);

  it('refuses --environment-id with an API key passed as a flag, before any request', async () => {
    const result = await runCli([
      'organization',
      'get',
      'org_1',
      '--api-key',
      'sk_test_flag',
      '--environment-id',
      'env_x',
    ]);

    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr.trim().split('\n').pop()!)).toMatchObject({ error: { code: 'invalid_argument' } });
    expect(orgAuth()).toEqual([]);
  }, 30_000);
});
