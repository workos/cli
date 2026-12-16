import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Create test directory before mocking
const testDir = mkdtempSync(join(tmpdir(), 'workos-test-'));

// Mock homedir to use temp directory
vi.mock('os', async () => {
  const actual = await vi.importActual('os');
  return { ...actual, homedir: () => testDir };
});

// Mock the UI facade
vi.mock('./ui.js', () => ({
  default: {
    log: { info: vi.fn() },
  },
}));

describe('debug logging', () => {
  afterEach(() => {
    vi.resetModules();
  });

  // Clean up after all tests
  afterEach(() => {
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures
    }
  });

  it('creates log file on init', async () => {
    const { initLogFile, getLogFilePath } = await import('./debug.js');

    initLogFile();
    const path = getLogFilePath();

    expect(path).toBeTruthy();
    expect(path).toContain('.workos/logs/workos-');
  });

  it('rotates old log files keeping max 10', async () => {
    // Create the logs directory
    const logsDir = join(testDir, '.workos', 'logs');
    mkdirSync(logsDir, { recursive: true });

    // Create 12 fake log files with timestamps that sort correctly
    for (let i = 0; i < 12; i++) {
      const day = i.toString().padStart(2, '0');
      writeFileSync(join(logsDir, `workos-2024-01-${day}T00-00-00.000Z.log`), '');
    }

    // Import fresh module
    vi.resetModules();
    vi.doMock('os', async () => {
      const actual = await vi.importActual('os');
      return { ...actual, homedir: () => testDir };
    });
    vi.doMock('./ui.js', () => ({
      default: { log: { info: vi.fn() } },
    }));

    const { initLogFile } = await import('./debug.js');
    initLogFile();

    const files = readdirSync(logsDir).filter((f) => f.startsWith('workos-') && f.endsWith('.log'));
    expect(files.length).toBe(10);
  });

  it('writes severity prefixes', async () => {
    const { initLogFile, getLogFilePath, logInfo, logWarn, logError } = await import('./debug.js');

    initLogFile();
    logInfo('test info');
    logWarn('test warn');
    logError('test error');

    const logPath = getLogFilePath();
    expect(logPath).toBeTruthy();

    const content = readFileSync(logPath!, 'utf-8');
    expect(content).toContain('ℹ️  INFO: test info');
    expect(content).toContain('⚠️  WARN: test warn');
    expect(content).toContain('❌ ERROR: test error');
  });

  it('writes visible warnings to stderr before log initialization', async () => {
    vi.resetModules();
    vi.doMock('os', async () => {
      const actual = await vi.importActual('os');
      return { ...actual, homedir: () => testDir };
    });
    vi.doMock('./ui.js', () => ({
      default: { log: { info: vi.fn() } },
    }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const { getLogFilePath, logVisibleWarn } = await import('./debug.js');

      logVisibleWarn('sandbox warning', 'host shell');

      expect(getLogFilePath()).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('sandbox warning host shell'));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('suppresses visible warnings in JSON mode', async () => {
    vi.resetModules();
    vi.doMock('os', async () => {
      const actual = await vi.importActual('os');
      return { ...actual, homedir: () => testDir };
    });
    vi.doMock('./ui.js', () => ({
      default: { log: { info: vi.fn() } },
    }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const { setOutputMode } = await import('./output.js');
      setOutputMode('json');
      const { logVisibleWarn } = await import('./debug.js');

      logVisibleWarn('sandbox warning', 'host shell');

      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('getLogFilePath returns null before init', async () => {
    vi.resetModules();
    vi.doMock('os', async () => {
      const actual = await vi.importActual('os');
      return { ...actual, homedir: () => testDir };
    });
    vi.doMock('./ui.js', () => ({
      default: { log: { info: vi.fn() } },
    }));

    const { getLogFilePath } = await import('./debug.js');
    expect(getLogFilePath()).toBeNull();
  });

  it('redacts secrets passed as strings, including stringified agent messages', async () => {
    const { initLogFile, getLogFilePath, logInfo } = await import('./debug.js');
    const { registerSecretsFromEnv } = await import('./redact.js');
    const apiKey = 'sk_test_abcdefghijklmnop';
    const cookiePassword = '0123456789abcdef0123456789abcdef';
    // The installer records env values when it writes or finds the env file.
    registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${cookiePassword}`);
    const sdkMessage = {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', content: `WORKOS_API_KEY=${apiKey}\nWORKOS_COOKIE_PASSWORD=${cookiePassword}\n` },
        ],
      },
    };

    initLogFile();
    logInfo(`Key in a plain string: ${apiKey}`);
    logInfo('SDK Message: user', JSON.stringify(sdkMessage, null, 2));

    const content = readFileSync(getLogFilePath()!, 'utf-8');
    expect(content).not.toContain(apiKey);
    expect(content).not.toContain(cookiePassword);
    expect(content).toContain('WORKOS_COOKIE_PASSWORD=[REDACTED]');
  });

  it('redacts debug() output printed to the terminal', async () => {
    const { enableDebugLogs, debug } = await import('./debug.js');
    const { registerSecretsFromEnv } = await import('./redact.js');
    const ui = (await import('./ui.js')).default as unknown as { log: { info: ReturnType<typeof vi.fn> } };
    const apiKey = 'sk_test_abcdefghijklmnop';
    const cookiePassword = '0123456789abcdef0123456789abcdef';
    registerSecretsFromEnv(`WORKOS_COOKIE_PASSWORD=${cookiePassword}`);

    enableDebugLogs();
    debug(`Allowing bash command: WORKOS_API_KEY=${apiKey} npm run dev`, { password: cookiePassword });

    const printed = ui.log.info.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain('npm run dev');
    expect(printed).not.toContain(apiKey);
    expect(printed).not.toContain(cookiePassword);
  });

  it('keeps the message and stack of an Error, with secrets redacted', async () => {
    const { initLogFile, getLogFilePath, logError, enableDebugLogs, debug } = await import('./debug.js');
    const ui = (await import('./ui.js')).default as unknown as { log: { info: ReturnType<typeof vi.fn> } };
    const apiKey = 'sk_test_abcdefghijklmnop';
    const error = new Error(`gateway returned 500 for ${apiKey}`);

    initLogFile();
    enableDebugLogs();
    logError('Agent run failed:', error);
    debug('Full error:', error);

    const logged = readFileSync(getLogFilePath()!, 'utf-8');
    const printed = ui.log.info.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('Agent run failed: Error: gateway returned 500');
    expect(printed).toContain('Full error: Error: gateway returned 500');
    for (const text of [logged, printed]) {
      // A stack frame, which an object copy of the Error does not have.
      expect(text).toContain('debug.spec.ts');
      expect(text).not.toContain(apiKey);
    }
  });

  // Windows doesn't report POSIX permission bits.
  it.skipIf(process.platform === 'win32')('creates the log file readable only by its owner', async () => {
    const { initLogFile, getLogFilePath } = await import('./debug.js');

    initLogFile();

    expect(statSync(getLogFilePath()!).mode & 0o777).toBe(0o600);
  });

  it('keeps concurrent scoped runs in separate log files', async () => {
    const { runWithLogFile, initLogFile, logInfo, getLogFilePath } = await import('./debug.js');
    const dir = mkdtempSync(join(tmpdir(), 'workos-scoped-log-'));
    const a = join(dir, 'a', 'run.log');
    const b = join(dir, 'b', 'run.log');
    const run = (path: string, message: string) =>
      runWithLogFile(path, async () => {
        initLogFile();
        await new Promise((resolve) => setTimeout(resolve, 5));
        logInfo(message);
        return getLogFilePath();
      });

    const [pathA, pathB] = await Promise.all([run(a, 'from-a'), run(b, 'from-b')]);

    expect([pathA, pathB]).toEqual([a, b]);
    expect(readFileSync(a, 'utf8')).toContain('from-a');
    expect(readFileSync(a, 'utf8')).not.toContain('from-b');
    expect(readFileSync(b, 'utf8')).toContain('from-b');
    expect(readFileSync(b, 'utf8')).not.toContain('from-a');
    rmSync(dir, { recursive: true, force: true });
  });
});
