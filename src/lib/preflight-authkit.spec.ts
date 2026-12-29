import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CliExit } from '../utils/cli-exit.js';
import { resetInteractionModeForTests, setInteractionMode } from '../utils/interaction-mode.js';
import { setOutputMode } from '../utils/output.js';

// Mock the UI facade — the interactive branch prompts, which has no place in a unit test.
const mockConfirm = vi.fn();
const mockUi = {
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), step: vi.fn(), success: vi.fn(), detail: vi.fn() },
  rows: vi.fn(),
  confirm: (...args: unknown[]) => mockConfirm(...args),
  // Mirrors the real facade: only the CANCEL symbol counts as a cancellation.
  isCancel: (value: unknown) => typeof value === 'symbol',
};
vi.mock('../utils/ui.js', () => ({ default: mockUi }));

const { assertInstallPreflight, assertNoExistingAuthKit, detectExistingAuthKit } =
  await import('./preflight-authkit.js');
const { InstallDeclinedError } = await import('./installer-errors.js');

function writePackageJson(dir: string, deps: Record<string, string>, devDeps?: Record<string, string>): void {
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture', dependencies: deps, devDependencies: devDeps ?? {} }),
  );
}

describe('preflight-authkit', () => {
  let testDir: string;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const stdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const setStdinTTY = (value: boolean | undefined) =>
    Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'preflight-authkit-test-'));
    // reset, not clear: a decline must not leave a queued prompt answer for the next test.
    vi.resetAllMocks();
    resetInteractionModeForTests();
    // The interactive branches prompt, which needs a terminal on stdin.
    setStdinTTY(true);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    if (stdinIsTTY) Object.defineProperty(process.stdin, 'isTTY', stdinIsTTY);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    rmSync(testDir, { recursive: true, force: true });
    resetInteractionModeForTests();
    setOutputMode('human');
    errorSpy.mockRestore();
  });

  describe('Pages-Router-only Next.js projects', () => {
    function writePagesProject(pages = 'pages'): void {
      writePackageJson(testDir, { next: '16.0.0' });
      mkdirSync(join(testDir, pages), { recursive: true });
      writeFileSync(join(testDir, pages, '_app.tsx'), 'export default function App() {}');
    }

    async function expectPagesDecline(options: Parameters<typeof assertInstallPreflight>[0]) {
      const error = await assertInstallPreflight(options).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InstallDeclinedError);
      const declined = error as InstanceType<typeof InstallDeclinedError>;
      expect(declined.code).toBe('unsupported_nextjs_router');
      expect(declined.message).toContain('AuthKit for Next.js supports App Router only');
      expect(declined.recovery?.hints[0]).toMatchObject({
        description: expect.stringContaining('@workos-inc/authkit-react'),
        // The test project is a temp dir, not cwd, so the re-run must target it.
        command: expect.stringMatching(/ install --router pages --install-dir \S+$/),
      });
      expect(declined.recovery?.hints[1]?.description).toContain('app/layout.tsx');
      return declined;
    }

    describe.each(['pages', 'src/pages'])('%s/_app', (pages) => {
      beforeEach(() => writePagesProject(pages));

      // The full-screen installer starts after the preflight, so this one
      // prompt is what both the plain and the TUI installer show.
      describe('human and TUI', () => {
        it('asks once, naming a client-side authkit-react integration, and continues on yes', async () => {
          mockConfirm.mockResolvedValueOnce(true);
          await expect(assertInstallPreflight({ installDir: testDir })).resolves.toEqual({ nextjsPages: true });
          expect(mockConfirm).toHaveBeenCalledTimes(1);
          expect(mockConfirm.mock.calls[0][0].message).toContain('client-side authkit-react integration');
        });

        it('declines with the current message and recovery hints on no, writing nothing', async () => {
          mockConfirm.mockResolvedValueOnce(false);
          const before = readdirSync(testDir);
          await expectPagesDecline({ installDir: testDir });
          expect(readdirSync(testDir)).toEqual(before);
        });

        it('cancels with exit 2 when the prompt is canceled', async () => {
          mockConfirm.mockResolvedValueOnce(Symbol('workos.prompt.cancel'));
          const error = await assertInstallPreflight({ installDir: testDir }).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(CliExit);
          expect((error as InstanceType<typeof CliExit>).exitCode).toBe(2);
        });

        it('skips the prompt with --router pages', async () => {
          await expect(assertInstallPreflight({ installDir: testDir, router: 'pages' })).resolves.toEqual({
            nextjsPages: true,
          });
          expect(mockConfirm).not.toHaveBeenCalled();
        });

        // Interaction mode reads stdout/stderr only; `workos install </dev/null` on a terminal.
        it('declines with the hints instead of prompting when stdin is not a terminal', async () => {
          setStdinTTY(false);
          await expectPagesDecline({ installDir: testDir });
          expect(mockConfirm).not.toHaveBeenCalled();
        });

        it('repeats the target and explicit URLs, but no credentials, in the opt-in command', async () => {
          setStdinTTY(false);
          const error = await assertInstallPreflight({
            installDir: testDir,
            redirectUri: 'https://app.example.test/',
            homepageUrl: 'https://app.example.test/',
          }).catch((e: unknown) => e as InstanceType<typeof InstallDeclinedError>);
          const command = (error as InstanceType<typeof InstallDeclinedError>).recovery?.hints[0].command;
          expect(command).toMatch(
            / install --router pages --install-dir \S+ --redirect-uri https:\/\/app\.example\.test\/ --homepage-url https:\/\/app\.example\.test\/$/,
          );
        });

        // `--ci` is a plain flag: it does not change interaction mode.
        it('declines with the hints instead of prompting with --ci on a TTY', async () => {
          await expectPagesDecline({ installDir: testDir, ci: true });
          expect(mockConfirm).not.toHaveBeenCalled();
        });

        it('still declines --router app, even with --force', async () => {
          await expectPagesDecline({ installDir: testDir, router: 'app', force: true });
          expect(mockConfirm).not.toHaveBeenCalled();
        });
      });

      describe('--json and non-interactive', () => {
        it('declines by default under --json on a TTY without prompting or printing', async () => {
          setInteractionMode({ mode: 'human', source: 'default' });
          setOutputMode('json');
          await expectPagesDecline({ installDir: testDir, force: true });
          expect(mockConfirm).not.toHaveBeenCalled();
          for (const log of Object.values(mockUi.log)) expect(log).not.toHaveBeenCalled();
        });

        it.each([
          ['agent', 'env'],
          ['ci', 'ci_env'],
        ] as const)('declines by default in %s mode without prompting', async (mode, source) => {
          setInteractionMode({ mode, source });
          await expectPagesDecline({ installDir: testDir });
          expect(mockConfirm).not.toHaveBeenCalled();
        });

        it('continues with the --router pages opt-in, without printing', async () => {
          setInteractionMode({ mode: 'agent', source: 'env' });
          setOutputMode('json');
          await expect(assertInstallPreflight({ installDir: testDir, router: 'pages' })).resolves.toEqual({
            nextjsPages: true,
          });
          expect(mockConfirm).not.toHaveBeenCalled();
          for (const log of Object.values(mockUi.log)) expect(log).not.toHaveBeenCalled();
        });
      });
    });

    it('rejects --router pages in a mixed project, which stays on AuthKit for Next.js', async () => {
      writePagesProject();
      mkdirSync(join(testDir, 'app'));
      writeFileSync(join(testDir, 'app/layout.tsx'), 'export default function Layout() {}');
      await expect(assertInstallPreflight({ installDir: testDir, router: 'pages' })).rejects.toMatchObject({
        code: 'unsupported_nextjs_router',
        message: expect.stringContaining('only for Next.js projects that use the Pages Router alone'),
      });
      expect(mockConfirm).not.toHaveBeenCalled();
    });

    // A custom _app is optional in the Pages Router.
    it.each(['pages/index.tsx', 'src/pages/account.js', 'pages/blog/[slug].mdx'])(
      'treats a project whose only route is %s as Pages-only',
      async (route) => {
        writePackageJson(testDir, { next: '16.0.0' });
        mkdirSync(join(testDir, route, '..'), { recursive: true });
        writeFileSync(join(testDir, route), 'export default function Page() {}');
        await expect(assertInstallPreflight({ installDir: testDir, router: 'pages' })).resolves.toEqual({
          nextjsPages: true,
        });
      },
    );

    it('ignores an App Router layout that belongs to a nested project', async () => {
      writePagesProject();
      mkdirSync(join(testDir, 'examples/foo/app'), { recursive: true });
      writeFileSync(join(testDir, 'examples/foo/app/layout.tsx'), 'export default function Layout() {}');
      await expect(assertInstallPreflight({ installDir: testDir, router: 'pages' })).resolves.toEqual({
        nextjsPages: true,
      });
    });

    it('rejects --router pages without a next dependency, before anything else', async () => {
      writePackageJson(testDir, { react: '19.0.0' });
      mkdirSync(join(testDir, 'pages'));
      writeFileSync(join(testDir, 'pages/_app.tsx'), 'export default function App() {}');
      const before = readdirSync(testDir);
      await expect(assertInstallPreflight({ installDir: testDir, router: 'pages', force: true })).rejects.toMatchObject(
        {
          code: 'unsupported_nextjs_router',
          message: expect.stringContaining('no next dependency'),
        },
      );
      expect(readdirSync(testDir)).toEqual(before);
      expect(mockConfirm).not.toHaveBeenCalled();
    });

    it('rejects --router pages in an App-Router-only project', async () => {
      writePackageJson(testDir, { next: '16.0.0' });
      mkdirSync(join(testDir, 'app'));
      writeFileSync(join(testDir, 'app/layout.tsx'), 'export default function Layout() {}');
      await expect(assertInstallPreflight({ installDir: testDir, router: 'pages' })).rejects.toMatchObject({
        code: 'unsupported_nextjs_router',
      });
    });
  });

  describe('unsupported Next.js routers', () => {
    it.each([true, false])(
      'rejects runtime Pages selection before provisioning (Next.js manifest: %s)',
      async (hasManifest) => {
        if (hasManifest) writePackageJson(testDir, { next: '16.0.0' });
        const before = readdirSync(testDir);
        const runtimeOptions = JSON.parse(JSON.stringify({ installDir: testDir, router: 'pages', force: true }));
        await expect(assertInstallPreflight(runtimeOptions)).rejects.toMatchObject({
          code: 'unsupported_nextjs_router',
        });
        expect(readdirSync(testDir)).toEqual(before);
        expect(mockConfirm).not.toHaveBeenCalled();
      },
    );

    it('allows pages/api-only projects using the same detection as the installer', async () => {
      writePackageJson(testDir, { next: '16.0.0' });
      mkdirSync(join(testDir, 'pages/api'), { recursive: true });
      writeFileSync(join(testDir, 'pages/api/health.ts'), 'export default function handler() {}');
      await expect(assertInstallPreflight({ installDir: testDir })).resolves.toEqual({ nextjsPages: false });
      expect(mockUi.log.warn).not.toHaveBeenCalled();
    });

    it.each(['app/sign-in', 'src/app/(auth)/sign-in'])(
      'declines an existing %s page without modifying it',
      async (path) => {
        writePackageJson(testDir, { next: '16.0.0' });
        mkdirSync(join(testDir, path), { recursive: true });
        writeFileSync(join(testDir, path, 'page.tsx'), 'export default function ExistingLogin() {}');
        await expect(assertInstallPreflight({ installDir: testDir, force: true })).rejects.toMatchObject({
          code: 'conflicting_sign_in_route',
        });
        expect(readdirSync(join(testDir, path))).toEqual(['page.tsx']);
      },
    );

    it('does not mistake a non-Next.js pages directory for a Pages Router project', async () => {
      writePackageJson(testDir, { react: '19.0.0' });
      mkdirSync(join(testDir, 'pages'));
      await expect(assertInstallPreflight({ installDir: testDir })).resolves.toEqual({ nextjsPages: false });
    });

    it('allows mixed-router projects', async () => {
      writePackageJson(testDir, { next: '16.0.0' });
      mkdirSync(join(testDir, 'pages'));
      mkdirSync(join(testDir, 'app'));
      writeFileSync(join(testDir, 'pages/_app.tsx'), 'export default function App() {}');
      writeFileSync(join(testDir, 'app/layout.tsx'), 'export default function Layout() {}');
      await expect(assertInstallPreflight({ installDir: testDir })).resolves.toEqual({ nextjsPages: false });
    });
  });

  describe('detectExistingAuthKit', () => {
    it('returns [] when the project has no package.json', () => {
      expect(detectExistingAuthKit(testDir)).toEqual([]);
    });

    it('returns [] when package.json is malformed (parse failure must not block a run)', () => {
      writeFileSync(join(testDir, 'package.json'), '{ not json');

      expect(detectExistingAuthKit(testDir)).toEqual([]);
    });

    it('returns [] for a framework project with no WorkOS packages', () => {
      writePackageJson(testDir, { next: '15.0.0', react: '19.0.0' });

      expect(detectExistingAuthKit(testDir)).toEqual([]);
    });

    it('detects an installed AuthKit SDK with its version range', () => {
      writePackageJson(testDir, { next: '15.0.0', '@workos-inc/authkit-nextjs': '^2.6.0' });

      expect(detectExistingAuthKit(testDir)).toEqual([{ name: '@workos-inc/authkit-nextjs', version: '^2.6.0' }]);
    });

    it('detects AuthKit declared as a devDependency', () => {
      writePackageJson(testDir, { next: '15.0.0' }, { '@workos-inc/authkit-js': '1.0.0' });

      expect(detectExistingAuthKit(testDir)).toEqual([{ name: '@workos-inc/authkit-js', version: '1.0.0' }]);
    });

    // False-positive guard: the base SDK is in plenty of projects that have
    // never installed AuthKit, and those must stay installable.
    it('does NOT trip on @workos-inc/node alone', () => {
      writePackageJson(testDir, { '@workos-inc/node': '^7.0.0' });

      expect(detectExistingAuthKit(testDir)).toEqual([]);
    });

    it('does NOT trip on the legacy workos package alone', () => {
      writePackageJson(testDir, { workos: '^4.0.0' });

      expect(detectExistingAuthKit(testDir)).toEqual([]);
    });

    it('ignores @workos-inc/node when it sits alongside AuthKit', () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0', '@workos-inc/node': '^7.0.0' });

      expect(detectExistingAuthKit(testDir)).toEqual([{ name: '@workos-inc/authkit-nextjs', version: '^2.6.0' }]);
    });

    it('lists every AuthKit SDK found, not just the first', () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0', '@workos-inc/authkit-react': '^1.2.0' });

      expect(detectExistingAuthKit(testDir)).toEqual([
        { name: '@workos-inc/authkit-nextjs', version: '^2.6.0' },
        { name: '@workos-inc/authkit-react', version: '^1.2.0' },
      ]);
    });
  });

  describe('assertNoExistingAuthKit', () => {
    it('is a no-op when no AuthKit is present', async () => {
      writePackageJson(testDir, { next: '15.0.0' });

      await expect(assertNoExistingAuthKit({ installDir: testDir })).resolves.toBeUndefined();
      expect(mockConfirm).not.toHaveBeenCalled();
    });

    it('throws CliExit (exit 1) naming the packages and doctor in non-interactive mode', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0' });
      setInteractionMode({ mode: 'agent', source: 'env' });

      const error = await assertNoExistingAuthKit({ installDir: testDir }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CliExit);
      const exit = error as InstanceType<typeof CliExit>;
      expect(exit.exitCode).toBe(1);
      expect(exit.context?.errorCode).toBe('authkit_already_installed');
      expect(exit.context?.reason).toBe('validation_error');

      const printed = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(printed).toContain('@workos-inc/authkit-nextjs ^2.6.0');
      expect(printed).toContain('doctor');
      expect(printed).toContain('--force');
      // Never prompt in a non-interactive session.
      expect(mockConfirm).not.toHaveBeenCalled();
    });

    // --json on a real TTY: output mode is json while interaction mode stays
    // human, so isPromptAllowed() alone is not enough of a gate. Prompting here
    // would put plain text in the JSON stream and report prompt_unavailable.
    it('refuses without prompting or printing under --json on a TTY (interaction mode human)', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0' });
      setInteractionMode({ mode: 'human', source: 'default' });
      setOutputMode('json');

      const error = await assertNoExistingAuthKit({ installDir: testDir }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CliExit);
      expect((error as InstanceType<typeof CliExit>).context?.errorCode).toBe('authkit_already_installed');
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(mockUi.log.warn).not.toHaveBeenCalled();
      expect(mockUi.log.info).not.toHaveBeenCalled();
      expect(mockUi.rows).not.toHaveBeenCalled();
    });

    it('also refuses in CI mode', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-remix': '^1.0.0' });
      setInteractionMode({ mode: 'ci', source: 'ci_env' });

      await expect(assertNoExistingAuthKit({ installDir: testDir })).rejects.toBeInstanceOf(CliExit);
    });

    it('refuses without prompting with --ci on a TTY (interaction mode human)', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-remix': '^1.0.0' });
      setInteractionMode({ mode: 'human', source: 'default' });

      const error = await assertNoExistingAuthKit({ installDir: testDir, ci: true }).catch((e: unknown) => e);
      expect((error as InstanceType<typeof CliExit>).context?.errorCode).toBe('authkit_already_installed');
      expect(mockConfirm).not.toHaveBeenCalled();
    });

    it('returns without throwing when force is set in non-interactive mode', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0' });
      setInteractionMode({ mode: 'agent', source: 'env' });

      await expect(assertNoExistingAuthKit({ installDir: testDir, force: true })).resolves.toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('does not even read package.json when force is set', async () => {
      // force short-circuits before detection, so a malformed manifest is irrelevant.
      writeFileSync(join(testDir, 'package.json'), '{ not json');

      await expect(assertNoExistingAuthKit({ installDir: testDir, force: true })).resolves.toBeUndefined();
    });

    it('returns normally when an interactive user accepts', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0' });
      mockConfirm.mockResolvedValueOnce(true);

      await expect(assertNoExistingAuthKit({ installDir: testDir })).resolves.toBeUndefined();
      expect(mockConfirm).toHaveBeenCalledTimes(1);
      expect(mockUi.log.warn).toHaveBeenCalledWith(expect.stringContaining('already installed'));
      expect(mockUi.rows).toHaveBeenCalledWith([
        { key: '@workos-inc/authkit-nextjs', value: '^2.6.0', statusKind: 'muted' },
      ]);
      // Names the exact file at risk — .env.local here, since package.json exists.
      expect(mockUi.log.info).toHaveBeenCalledWith(expect.stringContaining(join(testDir, '.env.local')));
    });

    // The consent copy must not promise an outcome that cannot happen: with a key
    // already on disk, credential resolution refuses to provision and logs in.
    it('promises credentials will be KEPT (not rewritten) when the project env already has a key', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0' });
      writeFileSync(join(testDir, '.env.local'), 'WORKOS_API_KEY=sk_existing\n');
      mockConfirm.mockResolvedValueOnce(true);

      await expect(assertNoExistingAuthKit({ installDir: testDir })).resolves.toBeUndefined();

      const printed = mockUi.log.info.mock.calls.map((call) => String(call[0])).join('\n');
      expect(printed).toContain('will be kept');
      expect(printed).not.toContain('provision a new WorkOS environment');
    });

    it('names the file the key actually lives in, even when it is not the write target', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0' });
      // JS project, so the write target is .env.local — but the real key is in .env.
      writeFileSync(join(testDir, '.env'), 'WORKOS_API_KEY=sk_existing\n');
      mockConfirm.mockResolvedValueOnce(true);

      await expect(assertNoExistingAuthKit({ installDir: testDir })).resolves.toBeUndefined();

      const printed = mockUi.log.info.mock.calls.map((call) => String(call[0])).join('\n');
      expect(printed).toContain(join(testDir, '.env'));
      expect(printed).not.toContain(join(testDir, '.env.local'));
    });

    it('throws CliExit (exit 2) and writes nothing when an interactive user declines', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0' });
      mockConfirm.mockResolvedValueOnce(false);

      const error = await assertNoExistingAuthKit({ installDir: testDir }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CliExit);
      const exit = error as InstanceType<typeof CliExit>;
      expect(exit.exitCode).toBe(2);
      expect(exit.context?.reason).toBe('cancelled');
      // No env file, no .gitignore — the guard runs before anything is written.
      expect(readdirSync(testDir)).toEqual(['package.json']);
    });

    it('throws CliExit (exit 2) when the prompt is canceled', async () => {
      writePackageJson(testDir, { '@workos-inc/authkit-nextjs': '^2.6.0' });
      mockConfirm.mockResolvedValueOnce(Symbol('workos.prompt.cancel'));

      const error = await assertNoExistingAuthKit({ installDir: testDir }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CliExit);
      expect((error as InstanceType<typeof CliExit>).exitCode).toBe(2);
    });
  });
});
