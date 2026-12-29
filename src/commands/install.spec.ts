import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../run.js', () => ({
  runInstaller: vi.fn(),
}));

// The consolidated setup offer (skills + MCP) now runs behind one consented
// hook. handleInstall just invokes it after a successful install.
vi.mock('./setup.js', () => ({
  maybeRunSetupAfter: vi.fn(),
  maybeOfferSkillsUpdate: vi.fn(),
}));

vi.mock('../utils/ui.js', () => ({
  default: {
    log: { info: vi.fn(), error: vi.fn() },
  },
}));

vi.mock('../utils/output.js', () => ({
  exitWithError: vi.fn(),
  isJsonMode: vi.fn(() => false),
}));

vi.mock('../utils/debug.js', () => ({
  getLogFilePath: vi.fn(() => null),
}));

const { runInstaller } = await import('../run.js');
const { maybeRunSetupAfter, maybeOfferSkillsUpdate } = await import('./setup.js');
const { runPostCommandOffers, armCanceledInstallExit, resetPostCommandStateForTests } =
  await import('../lib/post-command.js');
const { exitWithError, isJsonMode } = await import('../utils/output.js');
const ui = await import('../utils/ui.js');
const { CliExit } = await import('../utils/cli-exit.js');
const { setInteractionMode, resetInteractionModeForTests } = await import('../utils/interaction-mode.js');

const { handleInstall } = await import('./install.js');

describe('handleInstall', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks resets call history but NOT implementations, so restore the
    // default resolve here — otherwise the "setup offer throws" test's
    // mockRejectedValue leaks into later tests (e.g. the CI-validation cases).
    vi.mocked(maybeRunSetupAfter).mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetInteractionModeForTests();
    resetPostCommandStateForTests();
  });

  it('runs the setup offer after a successful install', async () => {
    vi.mocked(runInstaller).mockResolvedValue('completed');

    await expect(handleInstall({ _: ['install'], $0: 'workos' } as any)).resolves.toBeUndefined();

    expect(runInstaller).toHaveBeenCalledOnce();
    expect(maybeRunSetupAfter).toHaveBeenCalledWith('install');

    // Order: setup offer runs after the installer.
    const runInstallerOrder = vi.mocked(runInstaller).mock.invocationCallOrder[0];
    const setupOrder = vi.mocked(maybeRunSetupAfter).mock.invocationCallOrder[0];
    expect(setupOrder).toBeGreaterThan(runInstallerOrder);
  });

  // ctrl-c already printed "Installer canceled by user". Offering setup after it
  // opened a prompt the user had to cancel a second time.
  it('ends a canceled install without offering setup, exiting as a cancel always has', async () => {
    vi.mocked(runInstaller).mockResolvedValue('canceled');

    await expect(handleInstall({ _: ['install'], $0: 'workos' } as any)).resolves.toBeUndefined();

    expect(runInstaller).toHaveBeenCalledOnce();
    expect(maybeRunSetupAfter).not.toHaveBeenCalled();
    expect(exitWithError).not.toHaveBeenCalled();
  });

  // runCli runs the post-command offers after the handler returns. A canceled
  // install must not reach the skills refresh offer ("Update them now?") either.
  it('skips the skills update offer runCli makes after a canceled install', async () => {
    vi.mocked(runInstaller).mockResolvedValue('canceled');

    await handleInstall({ _: ['install'], $0: 'workos' } as any);
    await runPostCommandOffers('install');

    expect(maybeOfferSkillsUpdate).not.toHaveBeenCalled();
  });

  it('still makes the skills update offer after a completed install', async () => {
    vi.mocked(runInstaller).mockResolvedValue('completed');

    await handleInstall({ _: ['install'], $0: 'workos' } as any);
    await runPostCommandOffers('install');

    expect(maybeOfferSkillsUpdate).toHaveBeenCalledWith('install');
  });

  // runCli arms the exit backstop last. Only the canceled install may arm it.
  it.each([
    ['a canceled install arms', 'canceled', 1],
    ['a completed install does not arm', 'completed', 0],
  ] as const)('%s the exit backstop', async (_name, outcome, timers) => {
    vi.useFakeTimers();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      vi.mocked(runInstaller).mockResolvedValue(outcome);

      await handleInstall({ _: ['install'], $0: 'workos' } as any);
      armCanceledInstallExit();

      expect(vi.getTimerCount()).toBe(timers);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      exit.mockRestore();
    }
  });

  it('does not arm the exit backstop when the install fails', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(runInstaller).mockRejectedValue(new Error('install failed'));

      await expect(handleInstall({ _: ['install'], $0: 'workos' } as any)).rejects.toThrow(CliExit);
      armCanceledInstallExit();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not run setup when runInstaller throws', async () => {
    vi.mocked(runInstaller).mockRejectedValue(new Error('install failed'));

    await expect(handleInstall({ _: ['install'], $0: 'workos' } as any)).rejects.toThrow(CliExit);

    expect(runInstaller).toHaveBeenCalledOnce();
    expect(maybeRunSetupAfter).not.toHaveBeenCalled();
  });

  it('surfaces a CliExit if the setup offer throws (defense in depth)', async () => {
    vi.mocked(runInstaller).mockResolvedValue('completed');
    // In production maybeRunSetupAfter never throws; this tests the outer catch.
    vi.mocked(maybeRunSetupAfter).mockRejectedValue(new Error('setup exploded'));

    await expect(handleInstall({ _: ['install'], $0: 'workos' } as any)).rejects.toThrow(CliExit);

    expect(runInstaller).toHaveBeenCalledOnce();
    expect(maybeRunSetupAfter).toHaveBeenCalledOnce();
  });

  describe('declined installs (e.g. unsupported framework version)', () => {
    it('carries the structured decline code in JSON mode and exits non-zero', async () => {
      const { InstallDeclinedError } = await import('../lib/installer-errors.js');
      vi.mocked(runInstaller).mockRejectedValue(new InstallDeclinedError('Next.js 14 is unsupported'));
      vi.mocked(isJsonMode).mockReturnValue(true);

      await expect(handleInstall({ _: ['install'], $0: 'workos' } as any)).rejects.toThrow(CliExit);

      expect(exitWithError).toHaveBeenCalledWith({
        code: 'unsupported_framework_version',
        message: 'Next.js 14 is unsupported',
      });
    });

    it.each([
      ['auth_required', 4],
      ['cancelled', 2],
    ] as const)('preserves %s exit conventions in human and JSON modes', async (code, exitCode) => {
      const { InstallDeclinedError } = await import('../lib/installer-errors.js');
      vi.mocked(runInstaller).mockRejectedValue(
        new InstallDeclinedError('Callback unverified; recover access or configure manually.', code),
      );
      for (const json of [false, true]) {
        vi.mocked(isJsonMode).mockReturnValue(json);
        await expect(handleInstall({ _: ['install'], $0: 'workos' } as any)).rejects.toMatchObject({ exitCode });
        if (json)
          expect(exitWithError).toHaveBeenCalledWith({ code, message: expect.stringContaining('Callback unverified') });
      }
      expect(maybeRunSetupAfter).not.toHaveBeenCalled();
    });

    it('exits non-zero without extra output in human mode (guidance already printed)', async () => {
      const { InstallDeclinedError } = await import('../lib/installer-errors.js');
      vi.mocked(runInstaller).mockRejectedValue(new InstallDeclinedError('Next.js 14 is unsupported'));
      vi.mocked(isJsonMode).mockReturnValue(false);

      await expect(handleInstall({ _: ['install'], $0: 'workos' } as any)).rejects.toThrow(CliExit);

      expect(exitWithError).not.toHaveBeenCalled();
      expect(ui.default.log.info).not.toHaveBeenCalled();
    });
  });

  describe('CI-mode required-arg validation', () => {
    it('WORKOS_MODE=ci requires --api-key (validation triggered without the --ci flag)', async () => {
      vi.mocked(runInstaller).mockResolvedValue('completed');
      setInteractionMode({ mode: 'ci', source: 'env' });

      await handleInstall({ _: ['install'], $0: 'workos' } as any);

      expect(exitWithError).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'missing_args', message: expect.stringContaining('--api-key') }),
      );
    });

    it('WORKOS_MODE=ci with all required args does not error', async () => {
      vi.mocked(runInstaller).mockResolvedValue('completed');
      setInteractionMode({ mode: 'ci', source: 'env' });

      await handleInstall({
        _: ['install'],
        $0: 'workos',
        apiKey: 'sk_test',
        clientId: 'client_x',
        installDir: '/tmp/x',
      } as any);

      expect(exitWithError).not.toHaveBeenCalled();
    });

    it('default (human) mode does not trigger CI validation', async () => {
      vi.mocked(runInstaller).mockResolvedValue('completed');
      await handleInstall({ _: ['install'], $0: 'workos' } as any);

      expect(exitWithError).not.toHaveBeenCalled();
    });
  });
});
