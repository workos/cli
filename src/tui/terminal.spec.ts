import { describe, expect, it, vi } from 'vitest';
import { releaseStdin } from './terminal.js';

function fakeStdin(overrides: Record<string, unknown> = {}) {
  return {
    isTTY: true,
    setRawMode: vi.fn(),
    pause: vi.fn(),
    ref: vi.fn(),
    ...overrides,
  } as unknown as NodeJS.ReadStream & Record<'setRawMode' | 'pause' | 'ref', ReturnType<typeof vi.fn>>;
}

describe('releaseStdin', () => {
  it('leaves stdin in cooked mode, paused and ref’d', () => {
    const stdin = fakeStdin();

    releaseStdin(stdin);

    expect(stdin.setRawMode).toHaveBeenCalledWith(false);
    expect(stdin.pause).toHaveBeenCalledOnce();
    // Ink unrefs stdin on unmount. Without the ref, Bun exits under the
    // post-install "Set up now?" prompt.
    expect(stdin.ref).toHaveBeenCalledOnce();
  });

  it('ignores a stdin that is already closed', () => {
    const stdin = fakeStdin({
      pause: vi.fn(() => {
        throw new Error('closed');
      }),
    });

    expect(() => releaseStdin(stdin)).not.toThrow();
  });
});
