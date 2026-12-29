import { runInstaller } from '../run.js';
import type { InstallerArgs } from '../run.js';
import ui from '../utils/ui.js';
import { exitWithError, isJsonMode } from '../utils/output.js';
import { ExitCode, exitWithCode, resolveErrorCode } from '../utils/exit-codes.js';
import { isCiMode } from '../utils/interaction-mode.js';
import type { ArgumentsCamelCase } from 'yargs';
import { InstallDeclinedError } from '../lib/installer-errors.js';
import { CliExit } from '../utils/cli-exit.js';
import { maybeRunSetupAfter } from './setup.js';
import { markInstallCanceled } from '../lib/post-command.js';

/**
 * Handle install command execution.
 */
export async function handleInstall(argv: ArgumentsCamelCase<InstallerArgs>): Promise<void> {
  const options = { ...argv };

  // CI mode validation — trigger for the hidden --ci flag or WORKOS_MODE=ci.
  if (options.ci || isCiMode()) {
    if (!options.apiKey) {
      exitWithError({ code: 'missing_args', message: 'CI mode requires --api-key (WorkOS API key sk_xxx)' });
    }
    if (!options.clientId) {
      exitWithError({ code: 'missing_args', message: 'CI mode requires --client-id (WorkOS Client ID client_xxx)' });
    }
    if (!options.installDir) {
      exitWithError({
        code: 'missing_args',
        message: 'CI mode requires --install-dir (directory to install WorkOS AuthKit in)',
      });
    }
  }

  try {
    const outcome = await runInstaller(options);

    // A ctrl-c already printed "Installer canceled by user". Offering setup (or,
    // in runCli, a skills refresh) now would open a prompt the user has to cancel
    // a second time, so end here with the same exit code (0) a canceled install
    // has always had. runCli then bounds how long the exit may take.
    if (outcome === 'canceled') {
      markInstallCanceled();
      return;
    }

    // One consented moment offers skills + MCP together. Self-gating
    // (human/TTY-only, decline-respecting) and best-effort — never fails install.
    await maybeRunSetupAfter('install');
  } catch (err) {
    // Structured exits (e.g. the environment picker's cancel, exit 2) carry
    // their own code and messaging — masking them as installer_error would
    // turn a clean cancel into a failure.
    if (err instanceof CliExit) throw err;
    if (err instanceof InstallDeclinedError) {
      // The integration already printed actionable guidance; exit non-zero
      // so scripts don't proceed as if AuthKit were installed.
      if (isJsonMode()) {
        exitWithError({ code: err.code, message: err.message });
      }
      exitWithCode(resolveErrorCode(err.code).exit);
    }

    const { getLogFilePath } = await import('../utils/debug.js');
    const logPath = getLogFilePath();

    if (isJsonMode()) {
      exitWithError({
        code: 'installer_error',
        message: err instanceof Error ? err.message : 'Unknown error',
      });
    }

    if (options.debug && err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    if (logPath) {
      ui.log.info(`Debug logs: ${logPath}`);
    }
    exitWithCode(ExitCode.GENERAL_ERROR);
  }
}
