// Bun subprocess fixture for the canceled-install exit backstop. It ends the way
// runCli does (telemetry flushed, exit code set, then the backstop armed) while
// something the cancel never reached still holds the event loop.
import { createServer } from 'node:net';
import { armCanceledInstallExit, markInstallCanceled } from '../lib/post-command.js';

// Never settles: a ref'd interval and a listening socket.
setInterval(() => {}, 1_000);
createServer().listen(0, '127.0.0.1');

if (process.env.TEST_OUTCOME === 'canceled') markInstallCanceled();

// Stands in for runWithCore's analytics.shutdown and runCli's telemetry flush.
await new Promise((resolve) => setTimeout(resolve, 100));
process.stdout.write('telemetry flushed\n');

process.exitCode = 0;
armCanceledInstallExit();
