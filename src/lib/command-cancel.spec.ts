import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CANCEL_EXIT_BOUND_MS,
  CANCEL_FLUSH_TIMEOUT_MS,
  flushWithinCancelBound,
  isCommandCanceled,
  markCommandCanceled,
  resetCommandCancelForTests,
} from './command-cancel.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetCommandCancelForTests();
});

describe('markCommandCanceled', () => {
  it('records the cancel without arming the exit backstop by default', () => {
    vi.useFakeTimers();
    expect(isCommandCanceled()).toBe(false);

    markCommandCanceled();

    expect(isCommandCanceled()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('with exitWithinBound, exits with code 0 once the bound passes, unless the loop empties first', () => {
    vi.useFakeTimers();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      markCommandCanceled({ exitWithinBound: true });
      expect(isCommandCanceled()).toBe(true);
      vi.advanceTimersByTime(CANCEL_EXIT_BOUND_MS - 1);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      process.exitCode = savedExitCode;
    }
  });

  it('arms one timer however often the cancel is reported', () => {
    vi.useFakeTimers();
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    markCommandCanceled({ exitWithinBound: true });
    markCommandCanceled({ exitWithinBound: true });

    expect(vi.getTimerCount()).toBe(1);
  });

  it('stays clear of the agent SDK stopping a slow `claude` child: 2s, then SIGTERM, then SIGKILL 5s later', () => {
    expect(CANCEL_EXIT_BOUND_MS).toBeGreaterThan(2_000 + 5_000);
    expect(CANCEL_FLUSH_TIMEOUT_MS).toBeLessThan(CANCEL_EXIT_BOUND_MS);
  });
});

describe('flushWithinCancelBound', () => {
  it('stops waiting for a flush that never settles after its own timeout', async () => {
    vi.useFakeTimers();
    let done = false;
    const waiting = flushWithinCancelBound(new Promise(() => {})).then(() => (done = true));

    await vi.advanceTimersByTimeAsync(CANCEL_FLUSH_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns as soon as the flush settles, even when it fails', async () => {
    vi.useFakeTimers();
    await flushWithinCancelBound(Promise.resolve(true));
    await flushWithinCancelBound(Promise.reject(new Error('network down')));
    expect(vi.getTimerCount()).toBe(0);
  });
});
