import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { InteractionMode } from '../../utils/interaction-mode.js';

vi.mock('fast-glob', () => ({ default: vi.fn() }));

vi.mock('../../utils/ui.js', () => ({
  default: {
    select: vi.fn(),
    isCancel: vi.fn(() => false),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      success: vi.fn(),
      step: vi.fn(),
      message: vi.fn(),
      detail: vi.fn(),
    },
  },
}));

const fg = (await import('fast-glob')).default;
const ui = (await import('../../utils/ui.js')).default;
const { getNextJsRouter, NextJsRouter, detectNextJsRouterLayout, assertSupportedNextJsRouter } =
  await import('./utils.js');
const { setInteractionMode, resetInteractionModeForTests } = await import('../../utils/interaction-mode.js');
const { setOutputMode } = await import('../../utils/output.js');

/** Configure fast-glob to report presence of pages/ and/or app/ dirs. */
function mockDetection({ pages, app }: { pages: boolean; app: boolean }): void {
  vi.mocked(fg).mockImplementation((async (pattern: string) => {
    if (String(pattern).includes('pages')) return pages ? ['pages/_app.tsx'] : [];
    return app ? ['app/layout.tsx'] : [];
  }) as never);
}

const modes: InteractionMode[] = ['human', 'agent', 'ci'];

describe('getNextJsRouter', () => {
  beforeEach(() => {
    resetInteractionModeForTests();
    vi.clearAllMocks();
    vi.mocked(ui.isCancel).mockReturnValue(false);
  });

  afterEach(() => {
    resetInteractionModeForTests();
    setOutputMode('human');
  });

  it.each(modes)('pages-only detection returns pages router without prompting (%s mode)', async (mode) => {
    setInteractionMode({ mode, source: mode === 'human' ? 'default' : 'env' });
    mockDetection({ pages: true, app: false });

    const result = await getNextJsRouter({ installDir: '/proj' });

    expect(result).toBe(NextJsRouter.PAGES_ROUTER);
    expect(ui.select).not.toHaveBeenCalled();
  });

  it.each(modes)('app-only detection returns app router without prompting (%s mode)', async (mode) => {
    setInteractionMode({ mode, source: mode === 'human' ? 'default' : 'env' });
    mockDetection({ pages: false, app: true });

    const result = await getNextJsRouter({ installDir: '/proj' });

    expect(result).toBe(NextJsRouter.APP_ROUTER);
    expect(ui.select).not.toHaveBeenCalled();
  });

  it('mixed-router detection uses App Router without offering unsupported Pages Router', async () => {
    setInteractionMode({ mode: 'human', source: 'default' });
    mockDetection({ pages: true, app: true });

    const result = await getNextJsRouter({ installDir: '/proj' });

    expect(result).toBe(NextJsRouter.APP_ROUTER);
    expect(ui.select).not.toHaveBeenCalled();
  });

  it('ambiguous detection in agent mode defaults to app router with a warning (no prompt)', async () => {
    setInteractionMode({ mode: 'agent', source: 'env' });
    mockDetection({ pages: true, app: true });

    const result = await getNextJsRouter({ installDir: '/proj' });

    expect(result).toBe(NextJsRouter.APP_ROUTER);
    expect(ui.select).not.toHaveBeenCalled();
    expect(ui.log.warn).toHaveBeenCalled();
  });

  it('ambiguous detection in ci mode defaults to app router with a warning (no prompt)', async () => {
    setInteractionMode({ mode: 'ci', source: 'env' });
    mockDetection({ pages: true, app: true });

    const result = await getNextJsRouter({ installDir: '/proj' });

    expect(result).toBe(NextJsRouter.APP_ROUTER);
    expect(ui.select).not.toHaveBeenCalled();
    expect(ui.log.warn).toHaveBeenCalled();
  });

  it('does not warn about nonexistent Pages Router routes in a fresh project', async () => {
    mockDetection({ pages: false, app: false });
    expect(await getNextJsRouter({ installDir: '/proj' })).toBe(NextJsRouter.APP_ROUTER);
    expect(ui.log.warn).not.toHaveBeenCalled();
    expect(ui.select).not.toHaveBeenCalled();
  });

  it.each(['unknown', '', null, false, 0])(
    'rejects unsupported runtime router input %j before detection',
    async (router) => {
      const input = JSON.parse(JSON.stringify({ installDir: '/proj', router }));
      await expect(getNextJsRouter(input)).rejects.toMatchObject({ code: 'unsupported_nextjs_router' });
      expect(fg).not.toHaveBeenCalled();
      expect(ui.select).not.toHaveBeenCalled();
    },
  );

  it.each([
    { pages: true, app: false, expected: NextJsRouter.PAGES_ROUTER },
    { pages: true, app: true, expected: NextJsRouter.APP_ROUTER },
    { pages: false, app: true, expected: NextJsRouter.APP_ROUTER },
    { pages: false, app: false, expected: NextJsRouter.APP_ROUTER },
  ])('--router app respects detection ($pages pages, $app app)', async ({ pages, app, expected }) => {
    mockDetection({ pages, app });
    expect(await getNextJsRouter({ installDir: '/proj', router: 'app' })).toBe(expected);
    expect(ui.select).not.toHaveBeenCalled();
  });

  it('--router pages selects the Pages Router in a Pages-only project', async () => {
    mockDetection({ pages: true, app: false });
    expect(await getNextJsRouter({ installDir: '/proj', router: 'pages' })).toBe(NextJsRouter.PAGES_ROUTER);
  });

  it.each([
    { pages: true, app: true },
    { pages: false, app: true },
    { pages: false, app: false },
  ])('--router pages declines unless the project is Pages-only ($pages pages, $app app)', async ({ pages, app }) => {
    mockDetection({ pages, app });
    await expect(getNextJsRouter({ installDir: '/proj', router: 'pages' })).rejects.toMatchObject({
      code: 'unsupported_nextjs_router',
      message: expect.stringContaining('only for Next.js projects that use the Pages Router alone'),
    });
  });

  it.each([
    { pages: true, app: false },
    { pages: true, app: true },
  ])('prints no human lines under --json ($pages pages, $app app)', async ({ pages, app }) => {
    setOutputMode('json');
    mockDetection({ pages, app });
    await getNextJsRouter({ installDir: '/proj' });
    expect(ui.log.detail).not.toHaveBeenCalled();
    expect(ui.log.warn).not.toHaveBeenCalled();
  });
});

describe('detectNextJsRouterLayout', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    { pages: true, app: false, expected: 'pages' },
    { pages: true, app: true, expected: 'mixed' },
    { pages: false, app: true, expected: 'app' },
    { pages: false, app: false, expected: 'none' },
  ])('reports $expected for $pages pages, $app app', async ({ pages, app, expected }) => {
    mockDetection({ pages, app });
    expect(await detectNextJsRouterLayout('/proj')).toBe(expected);
  });
});

describe('assertSupportedNextJsRouter', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => setOutputMode('human'));

  const declineFor = (installDir: string, urls: { redirectUri?: string; homepageUrl?: string } = {}): unknown => {
    try {
      assertSupportedNextJsRouter(NextJsRouter.PAGES_ROUTER, { installDir, ...urls });
    } catch (e) {
      return e;
    }
    return undefined;
  };

  it('allows App Router', () => {
    expect(() => assertSupportedNextJsRouter(NextJsRouter.APP_ROUTER, { installDir: process.cwd() })).not.toThrow();
  });

  it('declines Pages Router with recovery hints naming the authkit-react opt-in', () => {
    expect(declineFor(process.cwd())).toMatchObject({
      code: 'unsupported_nextjs_router',
      recovery: {
        hints: [
          expect.objectContaining({ command: expect.stringMatching(/ install --router pages$/) }),
          expect.anything(),
        ],
      },
    });
    expect(ui.log.warn).toHaveBeenCalledTimes(1);
  });

  it('keeps the original --install-dir in the opt-in command', () => {
    const error = declineFor('/tmp/my site') as { recovery: { hints: Array<{ command?: string }> } };
    expect(error.recovery.hints[0].command).toMatch(/ install --router pages --install-dir '\/tmp\/my site'$/);
  });

  it('keeps explicit --redirect-uri and --homepage-url, and tells the user to repeat the original command', () => {
    const error = declineFor(process.cwd(), {
      redirectUri: 'https://app.example.test/',
      homepageUrl: 'https://app.example.test/home page',
    }) as { recovery: { hints: Array<{ command?: string; description: string }> } };
    const [hint] = error.recovery.hints;
    expect(hint.command).toMatch(
      / install --router pages --redirect-uri https:\/\/app\.example\.test\/ --homepage-url 'https:\/\/app\.example\.test\/home page'$/,
    );
    expect(hint.description).toContain('re-run your original command with --router pages');
  });

  it.each([
    ['userinfo', 'https://user:synthetic-pass-123@app.example.test/about'],
    ['a username alone', 'https://synthetic-pass-123@app.example.test/'],
    ['an unparsable value', 'not a url synthetic-pass-123'],
  ])('drops a URL with %s from the hint instead of echoing it', (_label, url) => {
    const error = declineFor(process.cwd(), { redirectUri: url, homepageUrl: url });
    expect(JSON.stringify(error)).not.toContain('synthetic-pass-123');
    const [hint] = (error as { recovery: { hints: Array<{ command?: string; description: string }> } }).recovery.hints;
    expect(hint.command).toMatch(/ install --router pages$/);
    expect(hint.description).toContain('re-run your original command with --router pages');
  });

  it('keeps --json output to the structured error', () => {
    setOutputMode('json');
    expect(() => assertSupportedNextJsRouter(NextJsRouter.PAGES_ROUTER, { installDir: process.cwd() })).toThrow();
    expect(ui.log.warn).not.toHaveBeenCalled();
  });
});
