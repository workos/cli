import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../commands/setup.js', () => ({
  maybeOfferSkillsUpdate: vi.fn(),
}));

const { maybeOfferSkillsUpdate } = await import('../commands/setup.js');
const {
  markCommandCanceled,
  markInstallCanceled,
  runPostCommandOffers,
  armCanceledInstallExit,
  CANCELED_INSTALL_EXIT_GRACE_MS,
  resetPostCommandStateForTests,
} = await import('./post-command.js');

describe('runPostCommandOffers', () => {
  afterEach(() => {
    vi.clearAllMocks();
    resetPostCommandStateForTests();
  });

  it('offers the skills update after a command that was not canceled', async () => {
    await runPostCommandOffers('organization.list');

    expect(maybeOfferSkillsUpdate).toHaveBeenCalledOnce();
    expect(maybeOfferSkillsUpdate).toHaveBeenCalledWith('organization.list');
  });

  it('makes no offer after a canceled command', async () => {
    markCommandCanceled();

    await runPostCommandOffers('install');

    expect(maybeOfferSkillsUpdate).not.toHaveBeenCalled();
  });
});

describe('armCanceledInstallExit', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetPostCommandStateForTests();
  });

  function spyExit() {
    return vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  }

  it('exits with the exit code runCli set once the grace period ends after a canceled install', () => {
    vi.useFakeTimers();
    const exit = spyExit();
    const savedExitCode = process.exitCode;
    process.exitCode = 0;
    markInstallCanceled();

    try {
      armCanceledInstallExit();
      vi.advanceTimersByTime(CANCELED_INSTALL_EXIT_GRACE_MS - 1);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      process.exitCode = savedExitCode;
    }
  });

  it('does not arm for a run that was not canceled, or for a cancel at a later offer', () => {
    vi.useFakeTimers();
    const exit = spyExit();

    armCanceledInstallExit();
    markCommandCanceled();
    armCanceledInstallExit();
    vi.advanceTimersByTime(CANCELED_INSTALL_EXIT_GRACE_MS * 10);

    expect(exit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
