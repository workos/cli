// Bun subprocess fixture for the canceled-install exit backstop, with the real
// agent SDK. The `claude` stub ignores SIGTERM (a slow shutdown), and cleanup
// after the cancel never settles. runWithCore arms the backstop when the
// machine reaches 'canceled', the same moment XState aborts the agent's signal.
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { markCommandCanceled } from '../lib/command-cancel.js';

// The spec creates and removes this directory, and kills a stub left running.
const dir = process.env.CANCEL_EXIT_DIR;
if (!dir) throw new Error('CANCEL_EXIT_DIR is required');
const pidFile = join(dir, 'stub.pid');
const stub = join(dir, 'claude');
writeFileSync(stub, `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 0.2; done\n`);
chmodSync(stub, 0o755);

const abortController = new AbortController();
const response = query({
  prompt: 'install AuthKit',
  options: { abortController, pathToClaudeCodeExecutable: stub, env: { ...process.env } },
});
void (async () => {
  try {
    for await (const _message of response) {
      // The stub never answers.
    }
  } catch {
    // "Claude Code process aborted by user"
  }
})();

while (!existsSync(pidFile)) await new Promise((resolve) => setTimeout(resolve, 20));

// The cancel: abort the agent and arm the backstop together.
abortController.abort();
markCommandCanceled({ exitWithinBound: true });
process.stdout.write('canceled\n');

// Cleanup that never settles, holding the event loop.
setInterval(() => {}, 1_000);
await new Promise(() => {});
