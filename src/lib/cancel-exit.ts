/**
 * Backstop for a canceled install, so one ctrl-c always returns to the shell.
 *
 * Cleanup after a cancel (aborting the agent, stopping the credential proxy,
 * flushing telemetry) is meant to let the event loop empty on its own, and it
 * usually does within milliseconds. But a step that doesn't honor the cancel
 * signal yet (device-auth polling, configureEnvironment), or cleanup that
 * hangs, would keep the CLI open. So runWithCore arms this the moment the
 * install is canceled, in parallel with cleanup, not after it: cleanup that
 * never settles can't stop it from arming.
 *
 * The timer is unref'd. When everything settles first, the process exits on
 * its own and the timer never fires. Completed and failed runs never arm it.
 */

/**
 * How long after the cancel the process may stay alive.
 *
 * Longer than the agent SDK's worst case for stopping the `claude` subprocess.
 * On abort, the SDK waits 2s for it to exit, then sends SIGTERM, then SIGKILL
 * 5s later (claude-agent-sdk 0.3.295). That's up to 7s after the cancel for a
 * child that ignores SIGTERM. Exiting earlier would kill the SIGKILL timer
 * with the process and leave that child running, still editing the project.
 */
export const CANCEL_EXIT_BOUND_MS = 8_000;

/** How long the telemetry flush may take after a cancel, well inside the bound. */
export const CANCEL_FLUSH_TIMEOUT_MS = 2_000;

let armed = false;

/**
 * Arm the backstop: exit within the bound with the exit code set by then, or 0,
 * the exit code a canceled install has on main.
 */
export function armCancelExit(boundMs = CANCEL_EXIT_BOUND_MS): void {
  if (armed) return;
  armed = true;
  setTimeout(() => process.exit(process.exitCode ?? 0), boundMs).unref();
}

/** Wait for a flush after a cancel, but no longer than its own timeout. */
export async function flushWithinCancelBound(
  flush: Promise<unknown>,
  timeoutMs = CANCEL_FLUSH_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([
      flush.then(
        () => undefined,
        () => undefined,
      ),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function resetCancelExitForTests(): void {
  armed = false;
}
