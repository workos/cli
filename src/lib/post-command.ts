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

export function resetPostCommandStateForTests(): void {
  commandCanceled = false;
}
