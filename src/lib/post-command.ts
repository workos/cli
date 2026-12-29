/**
 * What `runCli` does after a command returns normally: today, the offer to
 * refresh stale CLI-installed skills.
 *
 * A command the user canceled with ctrl-c can still return normally (a canceled
 * install exits 0, and so does a ctrl-c at the automatic setup offer after
 * login/install), so it marks itself here. Offering anything after a cancel
 * opens a prompt the user has to cancel a second time.
 */
let commandCanceled = false;

/** Record that the user canceled the running command, so no offer follows it. */
export function markCommandCanceled(): void {
  commandCanceled = true;
}

/**
 * Offer to refresh stale CLI-installed skills unless the command was canceled.
 * The offer is self-gating (human TTY only, once per bundled version) and
 * best-effort, so it never affects the command's outcome.
 */
export async function runPostCommandOffers(commandName: string): Promise<void> {
  if (commandCanceled) return;
  const { maybeOfferSkillsUpdate } = await import('../commands/setup.js');
  await maybeOfferSkillsUpdate(commandName);
}

let installCanceled = false;

/**
 * Record that the user canceled the install itself (not just a later offer).
 * No offer follows it, and runCli arms the exit backstop below.
 */
export function markInstallCanceled(): void {
  installCanceled = true;
  markCommandCanceled();
}

/**
 * How long a canceled install may take to exit on its own after its cleanup.
 * Clearly longer than the agent SDK's grace for a slow `claude` subprocess
 * (about 2s from the abort, then it's killed), so the backstop never exits
 * while that child could still be running and leave it orphaned.
 */
export const CANCELED_INSTALL_EXIT_GRACE_MS = 5_000;

/**
 * Backstop for a canceled install, so one ctrl-c always returns to the shell.
 *
 * runCli calls this last, after its cleanup: the installer session's telemetry
 * was shut down in runWithCore, runCli has flushed the command telemetry, and
 * the installer log is written synchronously. If something the cancel doesn't
 * reach yet still holds the event loop (device-auth polling and
 * configureEnvironment ignore the cancel signal), the process exits anyway
 * once the grace period ends, with the exit code runCli set (0 for a cancel, as
 * on main). The timer is unref'd: when the loop empties first, the process exits
 * on its own and the timer never fires. Completed and failed runs, and a cancel
 * at a later offer, never arm it.
 */
export function armCanceledInstallExit(graceMs = CANCELED_INSTALL_EXIT_GRACE_MS): void {
  if (!installCanceled) return;
  setTimeout(() => process.exit(process.exitCode), graceMs).unref();
}

export function resetPostCommandStateForTests(): void {
  commandCanceled = false;
  installCanceled = false;
}
