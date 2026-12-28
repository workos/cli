import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FrameworkConfig } from './framework-config.js';
import type { InstallerOptions } from '../utils/types.js';

vi.mock('./skills-assets.js', () => ({ getReference: vi.fn() }));
vi.mock('./agent-interface.js', () => ({ initializeAgent: vi.fn(), runAgent: vi.fn() }));
vi.mock('./validation/index.js', () => ({ validateInstallation: vi.fn(), quickCheckValidateAndFormat: vi.fn() }));
vi.mock('./validation/security-checks.js', () => ({
  runInstallSecurityChecks: vi.fn(async () => ({ findings: [], blocking: [] })),
  securityFindingsToIssues: vi.fn(() => []),
  formatSecurityFindingsForAgent: vi.fn(() => ''),
}));
vi.mock('../steps/index.js', () => ({}));
vi.mock('./workos-management.js', () => ({ autoConfigureWorkOSEnvironment: vi.fn() }));
vi.mock('./env-writer.js', () => ({ writeEnvLocal: vi.fn(), writeEnvFile: vi.fn() }));
vi.mock('../utils/ui-utils.js', () => ({
  ensurePackageIsInstalled: vi.fn(),
  getOrAskForWorkOSCredentials: vi.fn(async () => ({ apiKey: 'test-key', clientId: 'client_test' })),
  getPackageDotJson: vi.fn(async () => ({ dependencies: { next: '16.3.5' } })),
  isUsingTypeScript: vi.fn(() => true),
}));
vi.mock('../utils/analytics.js', () => ({
  analytics: { setTag: vi.fn(), capture: vi.fn(), shutdown: vi.fn() },
}));

import { getReference } from './skills-assets.js';
import { initializeAgent, runAgent } from './agent-interface.js';
import { runAgentInstaller } from './agent-runner.js';
import { validateInstallation, quickCheckValidateAndFormat } from './validation/index.js';
import { autoConfigureWorkOSEnvironment } from './workos-management.js';
import { writeEnvFile, writeEnvLocal } from './env-writer.js';
import { ensurePackageIsInstalled, getOrAskForWorkOSCredentials, getPackageDotJson } from '../utils/ui-utils.js';
import { config as nextjsPagesConfig } from '../integrations/nextjs-pages/index.js';

const options: InstallerOptions = {
  debug: false,
  forceInstall: false,
  installDir: '/tmp/test-authkit-app',
  local: false,
  ci: true,
  skipAuth: true,
  clientId: 'client_test',
  noValidate: true,
};

const config: FrameworkConfig = {
  metadata: {
    name: 'Next.js',
    integration: 'nextjs',
    skillName: 'workos-authkit-nextjs',
    language: 'javascript',
    docsUrl: 'https://workos.com/docs/authkit/nextjs',
    stability: 'stable',
    priority: 100,
  },
  detection: { packageName: 'next', packageDisplayName: 'Next.js', getVersion: () => '16.3.5' },
  environment: { requiresApiKey: true, uploadToHosting: false, getEnvVars: () => ({}) },
  analytics: { getTags: () => ({}) },
  prompts: { getAdditionalContextLines: () => ['Router: app'] },
  ui: { successMessage: 'Installed', getOutroChanges: () => [], getOutroNextSteps: () => [] },
};

const setupContent = 'Configure and read back Sign-out URI and Initiate login URI. Report unverified flows.';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getReference).mockImplementation(async (name) => {
    if (name === 'workos-authkit-setup') return setupContent;
    return `Instructions from ${name}`;
  });
  vi.mocked(runAgent).mockResolvedValue({});
  vi.mocked(quickCheckValidateAndFormat).mockResolvedValue(null);
  vi.mocked(validateInstallation).mockResolvedValue({ passed: true, framework: 'nextjs', issues: [], durationMs: 0 });
});

describe('installer prompt', () => {
  it.each(['javascript', 'php'] as const)('injects shared application setup for %s integrations', async (language) => {
    const framework = {
      ...config,
      metadata: {
        ...config.metadata,
        language,
        integration: language === 'javascript' ? 'nextjs' : 'php',
        skillName: language === 'javascript' ? 'workos-authkit-nextjs' : 'workos-php',
      },
    };
    await runAgentInstaller(framework, options);

    const prompt = vi.mocked(runAgent).mock.calls[0][1];
    if (framework.metadata.integration === 'nextjs') {
      expect(getReference).toHaveBeenCalledWith('workos-authkit-setup');
      expect(prompt).toContain(setupContent);
    } else {
      expect(getReference).not.toHaveBeenCalledWith('workos-authkit-setup');
      expect(prompt).not.toContain(setupContent);
      expect(prompt).not.toContain('installer handles supported dashboard configuration');
    }
    expect(prompt).toContain(`Instructions from ${framework.metadata.skillName}`);
    expect(prompt).toContain('Router: app');
    expect(prompt).not.toContain('test-key');
    if (language === 'javascript') {
      expect(prompt).toContain('NEXT_PUBLIC_WORKOS_REDIRECT_URI');
      expect(prompt).toContain('Instructions from workos-authkit-base');
    } else {
      expect(prompt).toContain('WORKOS_REDIRECT_URI');
      expect(prompt).not.toContain('NEXT_PUBLIC_WORKOS_REDIRECT_URI');
      expect(getReference).not.toHaveBeenCalledWith('workos-authkit-base');
    }
  });

  const promptFor = async (integration: FrameworkConfig['metadata']['integration'], skillName: string) => {
    const requiresApiKey = !['react', 'vanilla-js'].includes(integration);
    await runAgentInstaller(
      {
        ...config,
        metadata: { ...config.metadata, integration, skillName },
        environment: { ...config.environment, requiresApiKey },
      },
      options,
    );
    return vi.mocked(runAgent).mock.calls[0][1];
  };

  it('tells a client-only app to add a /login route and pass its redirect URI', async () => {
    const prompt = await promptFor('react', 'workos-authkit-react');
    expect(prompt).toContain('## Sign-in route (Initiate login URI)');
    expect(prompt).toContain('the app origin plus /login');
    expect(prompt).toContain('add a /login client route');
    expect(prompt).toContain("Use the app's existing router and component conventions");
    expect(prompt).toContain('without a click');
    expect(prompt).toContain('leaves the Initiate login URI unchanged');
    expect(prompt).toContain('confirm automatic sign-in in the browser');
    expect(prompt).not.toContain('relative default or named import');
    expect(prompt).toContain('VITE_WORKOS_REDIRECT_URI for Vite');
  });

  it("pins a server SDK to its guide's sign-in route without the client-only steps", async () => {
    const prompt = await promptFor('kotlin', 'workos-kotlin');
    expect(prompt).toContain('the app origin plus /auth/login');
    expect(prompt).not.toContain('client route');
  });

  it.each([
    ['react-router', '/login'],
    ['tanstack-start', '/api/auth/sign-in'],
    ['sveltekit', '/sign-in'],
    ['node', '/login'],
    ['php', '/login.php'],
  ])('pins %s to its documented sign-in route %s', async (integration, path) => {
    const prompt = await promptFor(integration, `workos-${integration}`);
    expect(prompt).toContain(`the app origin plus ${path}.`);
  });

  it('leaves Next.js to its own sign-in instructions', async () => {
    const prompt = await promptFor('nextjs', 'workos-authkit-nextjs');
    expect(prompt).not.toContain('## Sign-in route (Initiate login URI)');
  });

  it('declines Pages Router before requesting credentials, writing files, or starting the agent', async () => {
    const framework = {
      ...config,
      metadata: { ...config.metadata, gatherContext: async () => ({ router: 'pages-router' }) },
    };
    await expect(runAgentInstaller(framework, options)).rejects.toMatchObject({
      code: 'unsupported_nextjs_router',
    });
    expect(getOrAskForWorkOSCredentials).not.toHaveBeenCalled();
    expect(writeEnvLocal).not.toHaveBeenCalled();
    expect(initializeAgent).not.toHaveBeenCalled();
  });

  it('forwards an accepted recovered pair to files, agent initialization and downstream options', async () => {
    const pair = { apiKey: 'sk_test_fake_recovered', clientId: 'client_test' };
    vi.mocked(autoConfigureWorkOSEnvironment).mockResolvedValueOnce({
      redirectUri: { success: true, alreadyExists: false },
      corsOrigin: { success: true, alreadyExists: false },
      recoveredCredentials: pair,
    });
    const direct = { ...options, clientId: undefined };
    await runAgentInstaller({ ...config, metadata: { ...config.metadata, integration: 'sveltekit' } }, direct);
    expect(autoConfigureWorkOSEnvironment).toHaveBeenCalledWith(
      'test-key',
      'sveltekit',
      expect.any(Number),
      expect.objectContaining({ clientId: pair.clientId }),
    );
    expect(writeEnvLocal).toHaveBeenCalledWith(
      direct.installDir,
      expect.objectContaining({ WORKOS_API_KEY: pair.apiKey, WORKOS_CLIENT_ID: pair.clientId }),
    );
    expect(initializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ workOSApiKey: pair.apiKey }),
      expect.objectContaining(pair),
    );
    expect(direct).toMatchObject(pair);
    expect(vi.mocked(runAgent).mock.calls[0][1]).not.toContain(pair.apiKey);
  });

  it('does not register a callback in the API-key environment when run directly', async () => {
    await runAgentInstaller(config, { ...options, clientId: undefined });
    expect(autoConfigureWorkOSEnvironment).not.toHaveBeenCalled();
    expect(runAgent).toHaveBeenCalled();
  });

  it.each(['tanstack-start', 'react', 'react-router', 'vanilla-js'])(
    'keeps %s completeness checks advisory',
    async (integration) => {
      const framework = { ...config, metadata: { ...config.metadata, integration } };
      vi.mocked(validateInstallation).mockResolvedValue({
        passed: false,
        framework: integration,
        durationMs: 0,
        issues: [
          { type: 'file', severity: 'error', message: 'Legacy layout missing', hint: 'Install obsolete package' },
        ],
      });
      await expect(runAgentInstaller(framework, { ...options, noValidate: false })).resolves.toContain('Successfully');
      const retry = vi.mocked(runAgent).mock.calls[0][5]!;
      expect(await retry.validateAndFormat(options.installDir)).toBeNull();
      vi.mocked(quickCheckValidateAndFormat).mockResolvedValue('Fix a genuine build failure');
      expect(await retry.validateAndFormat(options.installDir)).toBe('Fix a genuine build failure');
    },
  );

  it('blocks success when an application route is still missing after retries', async () => {
    vi.mocked(validateInstallation).mockResolvedValue({
      passed: false,
      framework: 'nextjs',
      durationMs: 0,
      issues: [{ type: 'file', severity: 'error', message: 'Missing sign-in route', hint: 'Create /sign-in' }],
    });
    await expect(runAgentInstaller(config, { ...options, noValidate: false })).rejects.toThrow('Missing sign-in route');
    const retry = vi.mocked(runAgent).mock.calls[0][5];
    expect(await retry!.validateAndFormat(options.installDir)).toContain('Create /sign-in');
  });

  it('does not start the agent when the bundled setup reference is missing', async () => {
    vi.mocked(getReference).mockImplementation(async (name) => {
      if (name === 'workos-authkit-setup') throw new Error('Missing bundled setup reference');
      return `Instructions from ${name}`;
    });

    await expect(runAgentInstaller(config, options)).rejects.toThrow('Missing bundled setup reference');
    expect(initializeAgent).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe('project manifest checks', () => {
  it.each([
    ['kotlin', 'kotlin', 'workos-kotlin'],
    ['php', 'php', 'workos-php'],
    ['php-laravel', 'php', 'workos-php-laravel'],
  ] as const)('does not read package.json for %s projects', async (integration, language, skillName) => {
    await runAgentInstaller({ ...config, metadata: { ...config.metadata, integration, language, skillName } }, options);

    expect(getPackageDotJson).not.toHaveBeenCalled();
    expect(ensurePackageIsInstalled).not.toHaveBeenCalled();
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  it.each(['kotlin', 'php', 'php-laravel'] as const)(
    'writes %s credentials to .env even when the caller supplied them',
    async (integration) => {
      await runAgentInstaller(
        {
          ...config,
          metadata: { ...config.metadata, integration, language: 'php', skillName: `workos-${integration}` },
        },
        { ...options, apiKey: 'sk_test', clientId: 'client_test' },
      );

      expect(writeEnvFile).toHaveBeenCalledWith(
        options.installDir,
        expect.objectContaining({
          WORKOS_API_KEY: 'test-key',
          WORKOS_CLIENT_ID: 'client_test',
          WORKOS_REDIRECT_URI: expect.any(String),
        }),
      );
      expect(writeEnvLocal).not.toHaveBeenCalled();
      const prompt = vi.mocked(runAgent).mock.calls[0][1];
      expect(prompt).toContain('configured in .env:');
      expect(prompt).not.toContain('.env.local');
      expect(prompt).not.toContain('WORKOS_COOKIE_PASSWORD');
    },
  );

  it('does not require a framework package for vanilla JS', async () => {
    await runAgentInstaller(
      {
        ...config,
        metadata: { ...config.metadata, integration: 'vanilla-js', skillName: 'workos-authkit-vanilla-js' },
        detection: { packageName: 'workos', packageDisplayName: 'Vanilla JavaScript', getVersion: () => undefined },
      },
      options,
    );

    expect(getPackageDotJson).toHaveBeenCalled();
    expect(ensurePackageIsInstalled).not.toHaveBeenCalled();
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  it('still requires the framework package for other JS integrations', async () => {
    await runAgentInstaller(config, options);

    expect(ensurePackageIsInstalled).toHaveBeenCalledWith(expect.anything(), 'next', 'Next.js');
  });
});

describe('Next.js Pages Router (nextjs-pages)', () => {
  let installDir: string;

  beforeEach(async () => {
    installDir = await mkdtemp(join(tmpdir(), 'agent-runner-nextjs-pages-'));
    await writeFile(
      join(installDir, 'package.json'),
      JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0' } }),
    );
  });

  afterEach(async () => {
    await rm(installDir, { recursive: true, force: true });
  });

  it('adds the Pages Router addendum and lists only the NEXT_PUBLIC_ browser vars', async () => {
    await runAgentInstaller(nextjsPagesConfig, { ...options, installDir });

    const prompt = vi.mocked(runAgent).mock.calls[0][1];
    expect(prompt).toContain('## Next.js Pages Router');
    expect(prompt).toContain('Instructions from workos-authkit-react');
    expect(prompt).toContain('- NEXT_PUBLIC_WORKOS_CLIENT_ID\n');
    expect(prompt).toContain('- NEXT_PUBLIC_WORKOS_REDIRECT_URI\n');
    expect(prompt).not.toContain('WORKOS_COOKIE_PASSWORD');
    expect(prompt).not.toContain('WORKOS_API_KEY');
    expect(prompt).not.toMatch(/^- WORKOS_CLIENT_ID$/m);
    expect(prompt).not.toMatch(/^- WORKOS_REDIRECT_URI$/m);
    // No App Router setup reference and no pinned sign-in route.
    expect(getReference).not.toHaveBeenCalledWith('workos-authkit-setup');
    expect(prompt).not.toContain('## Sign-in route (Initiate login URI)');
    expect(prompt).not.toContain('test-key');
  });

  it('does not run the App Router decline for a Pages-Router-only project', async () => {
    await expect(runAgentInstaller(nextjsPagesConfig, { ...options, installDir })).resolves.toContain('Successfully');
    expect(ensurePackageIsInstalled).toHaveBeenCalledWith(expect.anything(), 'next', 'Next.js');
  });

  it('writes only the NEXT_PUBLIC_ vars, without a cookie password, when run directly', async () => {
    await runAgentInstaller(nextjsPagesConfig, { ...options, installDir, apiKey: undefined, clientId: undefined });

    expect(getOrAskForWorkOSCredentials).toHaveBeenCalledWith(expect.anything(), false);
    expect(autoConfigureWorkOSEnvironment).not.toHaveBeenCalled();
    expect(writeEnvLocal).toHaveBeenCalledTimes(1);
    expect(writeEnvLocal).toHaveBeenCalledWith(
      installDir,
      {
        NEXT_PUBLIC_WORKOS_CLIENT_ID: 'client_test',
        NEXT_PUBLIC_WORKOS_REDIRECT_URI: 'http://localhost:3000/',
      },
      { cookiePassword: false },
    );
    expect(writeEnvFile).not.toHaveBeenCalled();
  });

  it('leaves env writing to the caller when it supplied the client ID', async () => {
    await runAgentInstaller(nextjsPagesConfig, { ...options, installDir, clientId: 'client_test' });
    expect(writeEnvLocal).not.toHaveBeenCalled();
  });

  it('blocks success, and so URL setup, when the provider is still missing after retries', async () => {
    vi.mocked(validateInstallation).mockResolvedValue({
      passed: false,
      framework: 'nextjs-pages',
      durationMs: 0,
      issues: [
        {
          type: 'file',
          severity: 'error',
          message: 'AuthKitProvider not found in pages/_app',
          hint: 'Wrap the app in AuthKitProvider',
        },
      ],
    });
    await expect(runAgentInstaller(nextjsPagesConfig, { ...options, installDir, noValidate: false })).rejects.toThrow(
      'Installation validation failed',
    );
    const retry = vi.mocked(runAgent).mock.calls[0][5];
    expect(await retry!.validateAndFormat(installDir)).toContain('Wrap the app in AuthKitProvider');
  });
});
