import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANCEL_EXIT_BOUND_MS } from './command-cancel.js';

const fixture = join(import.meta.dirname, '../test/cancel-exit.fixture.ts');

// The `claude` stub is a POSIX shell script; Windows can't launch it.
const itPosix = it.skipIf(process.platform === 'win32');

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('canceled install exit backstop (real process, real agent SDK)', () => {
  itPosix(
    'exits with code 0 within the bound when cleanup never settles, after the slow `claude` child is gone',
    () => {
      // The spec owns the stub's directory and PID file, so it can clean up
      // whatever happens to the fixture (a timeout, a crash, a failed assertion).
      const dir = mkdtempSync(join(tmpdir(), 'cancel-exit-'));
      const pidFile = join(dir, 'stub.pid');
      const stubPid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : undefined);

      try {
        const startedAt = Date.now();
        const result = spawnSync('bun', [fixture], {
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, CANCEL_EXIT_DIR: dir },
        });
        const elapsedMs = Date.now() - startedAt;

        expect(result.error).toBeUndefined();
        expect(result.signal).toBeNull();
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('canceled');
        expect(elapsedMs).toBeGreaterThanOrEqual(CANCEL_EXIT_BOUND_MS);
        expect(elapsedMs).toBeLessThan(CANCEL_EXIT_BOUND_MS + 10_000);

        // The SDK's SIGKILL (7s after the abort) landed before the forced exit.
        const pid = stubPid();
        expect(pid).toBeGreaterThan(0);
        expect(isAlive(pid!)).toBe(false);
      } finally {
        // The stub ignores SIGTERM: never leave it running.
        const pid = stubPid();
        if (pid && isAlive(pid)) process.kill(pid, 'SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    },
    45_000,
  );
});
