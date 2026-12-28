/**
 * End to end over the real writers: a fresh unclaimed environment provisioned
 * for the Next.js Pages Router setup, then the installer's env step. The app's
 * env file must end with only the browser vars plus whatever the user had.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CliConfig } from './config-store.js';
import type { InstallerOptions } from '../utils/types.js';

vi.mock('../utils/debug.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debug.js')>()),
  logInfo: vi.fn(),
  logError: vi.fn(),
}));
vi.mock('../utils/box.js', () => ({ renderStderrNotice: vi.fn() }));

const provisioned = {
  clientId: 'client_pages_test',
  apiKey: 'sk_test_pages_fake',
  claimToken: 'ct_pages_fake',
  authkitDomain: 'auth.example.test',
};
vi.mock('./unclaimed-env-api.js', () => ({
  provisionUnclaimedEnvironment: vi.fn(async () => provisioned),
  UnclaimedEnvApiError: class extends Error {},
}));

let stored: CliConfig | null = null;
vi.mock('./config-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config-store.js')>();
  return {
    ...actual,
    getConfig: () => stored,
    saveConfig: (config: CliConfig) => {
      stored = structuredClone(config);
    },
    getActiveEnvironment: () => (stored?.activeEnvironment ? stored.environments[stored.activeEnvironment] : null),
  };
});

const { tryProvisionUnclaimedEnv } = await import('./unclaimed-env-provision.js');
const { resolveStagingCredentials } = await import('./resolve-install-credentials.js');
const { configureInstallEnvironment } = await import('./run-with-core.js');

function envKeys(content: string): string[] {
  return content
    .split('\n')
    .map((line) => line.match(/^([A-Z0-9_]+)=/)?.[1])
    .filter((key): key is string => Boolean(key));
}

describe('Next.js Pages Router setup with a freshly provisioned environment', () => {
  let directory: string;
  let options: InstallerOptions;

  beforeEach(async () => {
    stored = null;
    directory = await mkdtemp(join(tmpdir(), 'nextjs-pages-provision-'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({ dependencies: { next: '16.0.0' } }));
    await mkdir(join(directory, 'pages'));
    await writeFile(join(directory, 'pages/index.tsx'), 'export default function Home() {}');
    options = { installDir: directory, debug: false, forceInstall: false, local: false, ci: true, skipAuth: true };
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  });

  async function provisionAndConfigure() {
    expect(await tryProvisionUnclaimedEnv({ installDir: directory, writeProjectEnv: false })).toBe(true);
    // The installer reads the pair from the active environment, not the project.
    const credentials = await resolveStagingCredentials(directory, undefined);
    expect(credentials).toEqual({ clientId: provisioned.clientId, apiKey: provisioned.apiKey });
    await configureInstallEnvironment({ options, integration: 'nextjs-pages', credentials });
    return readFile(join(directory, '.env.local'), 'utf8');
  }

  it('writes only the browser client ID and redirect URI to the app', async () => {
    const content = await provisionAndConfigure();
    expect(envKeys(content).sort()).toEqual(['NEXT_PUBLIC_WORKOS_CLIENT_ID', 'NEXT_PUBLIC_WORKOS_REDIRECT_URI']);
    expect(content).toContain(`NEXT_PUBLIC_WORKOS_CLIENT_ID=${provisioned.clientId}`);
    expect(content).toContain('NEXT_PUBLIC_WORKOS_REDIRECT_URI=http://localhost:3000/');
    expect(content).not.toContain(provisioned.apiKey);
    expect(content).not.toContain(provisioned.claimToken);
    // The server credentials and claim token stay in CLI storage.
    expect(stored?.environments[stored.activeEnvironment!]).toMatchObject({
      type: 'unclaimed',
      apiKey: provisioned.apiKey,
      claimToken: provisioned.claimToken,
    });
  });

  it('preserves entries the user already had', async () => {
    await writeFile(join(directory, '.env.local'), '# my settings\nDATABASE_URL=postgres://localhost/app\n');
    const content = await provisionAndConfigure();
    expect(content).toContain('# my settings');
    expect(content).toContain('DATABASE_URL=postgres://localhost/app');
    expect(envKeys(content).sort()).toEqual([
      'DATABASE_URL',
      'NEXT_PUBLIC_WORKOS_CLIENT_ID',
      'NEXT_PUBLIC_WORKOS_REDIRECT_URI',
    ]);
  });

  it('still writes the project env file for other setups (default)', async () => {
    expect(await tryProvisionUnclaimedEnv({ installDir: directory })).toBe(true);
    expect(existsSync(join(directory, '.env.local'))).toBe(true);
    expect(await readFile(join(directory, '.env.local'), 'utf8')).toContain('WORKOS_API_KEY=');
  });
});
