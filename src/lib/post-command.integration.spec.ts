import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { CANCELED_INSTALL_EXIT_GRACE_MS } from './post-command.js';

const fixture = join(import.meta.dirname, '../test/canceled-install-exit.fixture.ts');

function runFixture(outcome: 'canceled' | 'completed', timeout: number) {
  const startedAt = Date.now();
  const result = spawnSync('bun', [fixture], {
    env: { ...process.env, TEST_OUTCOME: outcome },
    encoding: 'utf8',
    timeout,
  });
  return { ...result, elapsedMs: Date.now() - startedAt };
}

// One ctrl-c must return to the shell even when something the cancel doesn't
// reach yet (device-auth polling, configureEnvironment) holds the event loop.
describe('canceled install exit backstop (real process)', () => {
  it('exits with code 0 within the grace period after flushing, despite pending handles', () => {
    const result = runFixture('canceled', 20_000);

    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('telemetry flushed');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(CANCELED_INSTALL_EXIT_GRACE_MS);
    expect(result.elapsedMs).toBeLessThan(CANCELED_INSTALL_EXIT_GRACE_MS + 8_000);
  }, 30_000);

  it('never cuts a completed install short', () => {
    const result = runFixture('completed', CANCELED_INSTALL_EXIT_GRACE_MS + 2_000);

    // Still running when spawnSync gives up: the backstop wasn't armed.
    expect(result.signal).toBe('SIGTERM');
    expect(result.stdout).toContain('telemetry flushed');
  }, 20_000);
});
