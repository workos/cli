import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { CANCEL_EXIT_BOUND_MS } from './cancel-exit.js';

const fixture = join(import.meta.dirname, '../test/cancel-exit.fixture.ts');

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('canceled install exit backstop (real process, real agent SDK)', () => {
  it('exits with code 0 within the bound when cleanup never settles, after the slow `claude` child is gone', () => {
    const startedAt = Date.now();
    const result = spawnSync('bun', [fixture], { encoding: 'utf8', timeout: 30_000 });
    const elapsedMs = Date.now() - startedAt;

    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('canceled');
    expect(elapsedMs).toBeGreaterThanOrEqual(CANCEL_EXIT_BOUND_MS);
    expect(elapsedMs).toBeLessThan(CANCEL_EXIT_BOUND_MS + 10_000);

    // The SDK's SIGKILL (7s after the abort) landed before the forced exit.
    const pid = Number(/stub (\d+)/.exec(result.stdout)?.[1]);
    expect(pid).toBeGreaterThan(0);
    const orphaned = isAlive(pid);
    // Don't leak the stub (it ignores SIGTERM) when this assertion fails.
    if (orphaned) process.kill(pid, 'SIGKILL');
    expect(orphaned).toBe(false);
  }, 45_000);
});
