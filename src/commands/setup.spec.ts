import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────────────────────────
const CANCEL = Symbol('cancel');

vi.mock('../utils/ui.js', () => ({
  default: {
    heading: vi.fn(),
    note: vi.fn(),
    log: { info: vi.fn(), success: vi.fn(), error: vi.fn(), hint: vi.fn(), warn: vi.fn() },
    confirm: vi.fn(),
  },
  isCancel: (v: unknown) => v === CANCEL,
  CANCEL,
}));

vi.mock('../utils/output.js', () => ({
  isJsonMode: vi.fn(() => false),
  outputSuccess: vi.fn(),
  exitWithError: vi.fn((e: { code: string }) => {
    throw new Error(`exit:${e.code}`);
  }),
}));

vi.mock('../utils/exit-codes.js', () => ({
  ExitCode: { GENERAL_ERROR: 1 },
  exitWithCode: vi.fn((c: number) => {
    throw new Error(`exitCode:${c}`);
  }),
}));

vi.mock('../utils/interaction-mode.js', () => ({
  isPromptAllowed: vi.fn(() => true),
  isCiMode: vi.fn(() => false),
}));

// handleInstall drives the real setup offer; only the installer run is faked.
vi.mock('../run.js', () => ({
  runInstaller: vi.fn(async () => 'completed'),
}));

vi.mock('../lib/preferences.js', () => ({
  isSetupDeclined: vi.fn(() => false),
  isSetupCompleted: vi.fn(() => false),
  recordSetupDeclined: vi.fn(),
  recordSetupCompleted: vi.fn(),
  clearSetupDecline: vi.fn(),
  getSkillsUpdateOfferedVersion: vi.fn(() => undefined),
  recordSkillsUpdateOffered: vi.fn(),
  hasSkillsUpdateRetried: vi.fn(() => false),
  recordSkillsUpdateRetry: vi.fn(),
}));

vi.mock('./install-skill.js', () => ({
  createAgents: vi.fn(() => ({
    'claude-code': { name: 'claude-code', displayName: 'Claude Code' },
    cursor: { name: 'cursor', displayName: 'Cursor' },
  })),
  detectAgents: vi.fn(),
  refreshWorkOSSkills: vi.fn(),
}));

vi.mock('../doctor/checks/skills.js', () => ({
  checkSkills: vi.fn(),
}));

vi.mock('../lib/mcp-clients.js', () => ({
  detectMcpClients: vi.fn(),
  MCP_AGENT_KEYS: ['claude-code', 'codex', 'cursor'],
  MCP_OUTCOME_LABELS: {
    installed: 'configured',
    'already-installed': 'already configured',
    removed: 'removed',
    'not-installed': 'not configured',
    skipped: 'skipped',
    failed: 'failed',
  },
}));

vi.mock('../utils/analytics.js', () => ({
  analytics: { emitCommandEvent: vi.fn(), captureException: vi.fn() },
}));

vi.mock('../utils/command-invocation.js', () => ({
  formatWorkOSCommand: (a: string) => `workos ${a}`,
}));

const ui = (await import('../utils/ui.js')).default;
const { isJsonMode, outputSuccess } = await import('../utils/output.js');
const { isPromptAllowed } = await import('../utils/interaction-mode.js');
const prefs = await import('../lib/preferences.js');
const { detectAgents, refreshWorkOSSkills } = await import('./install-skill.js');
const { checkSkills } = await import('../doctor/checks/skills.js');
const { detectMcpClients } = await import('../lib/mcp-clients.js');
const { analytics } = await import('../utils/analytics.js');

const { runSetup, maybeRunSetupAfter, maybeOfferSkillsUpdate } = await import('./setup.js');
const { handleInstall } = await import('./install.js');
const { markCommandCanceled, resetCommandCancelForTests } = await import('../lib/command-cancel.js');

// ── Fixtures ──────────────────────────────────────────────────────────────────
const claudeAgent = { name: 'claude-code', displayName: 'Claude Code', globalSkillsDir: '/x', detect: () => true };
function mcpTarget(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    key: 'claude-code',
    displayName: 'Claude Code',
    isAvailable: vi.fn(async () => true),
    isInstalled: vi.fn(async () => false),
    add: vi.fn(async () => ({ agent: 'claude-code', displayName: 'Claude Code', outcome: 'installed' })),
    remove: vi.fn(),
    ...overrides,
  };
}

function detectSome() {
  vi.mocked(detectAgents).mockReturnValue([claudeAgent as any]);
  vi.mocked(detectMcpClients).mockResolvedValue([mcpTarget() as any]);
}
function detectNone() {
  vi.mocked(detectAgents).mockReturnValue([]);
  vi.mocked(detectMcpClients).mockResolvedValue([]);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandCancelForTests();
  vi.mocked(isPromptAllowed).mockReturnValue(true);
  vi.mocked(isJsonMode).mockReturnValue(false);
  vi.mocked(prefs.isSetupDeclined).mockReturnValue(false);
  vi.mocked(prefs.isSetupCompleted).mockReturnValue(false);
  vi.mocked(prefs.getSkillsUpdateOfferedVersion).mockReturnValue(undefined);
  vi.mocked(prefs.hasSkillsUpdateRetried).mockReturnValue(false);
  vi.mocked(checkSkills).mockResolvedValue(null);
  vi.mocked(refreshWorkOSSkills).mockResolvedValue({
    agents: [claudeAgent as any],
    skills: ['workos', 'workos-widgets'],
    version: '1.0.0',
    perAgentBefore: {},
    perAgentAfter: {},
  });
});

describe('runSetup — automatic triggers (login/install)', () => {
  it('does nothing when prompting is not allowed (agent/CI/non-TTY)', async () => {
    detectSome();
    vi.mocked(isPromptAllowed).mockReturnValue(false);

    await runSetup({ trigger: 'login' });

    expect(ui.confirm).not.toHaveBeenCalled();
    expect(refreshWorkOSSkills).not.toHaveBeenCalled();
    // Bails BEFORE agent detection so a machine login never pays for the
    // MCP client shell-outs (`claude mcp list`, etc.).
    expect(detectMcpClients).not.toHaveBeenCalled();
    expect(detectAgents).not.toHaveBeenCalled();
  });

  it('does nothing in JSON mode', async () => {
    detectSome();
    vi.mocked(isJsonMode).mockReturnValue(true);

    await runSetup({ trigger: 'install' });

    expect(ui.confirm).not.toHaveBeenCalled();
    expect(refreshWorkOSSkills).not.toHaveBeenCalled();
  });

  it('does nothing when already declined (incl. legacy mcp decline)', async () => {
    detectSome();
    vi.mocked(prefs.isSetupDeclined).mockReturnValue(true);

    await runSetup({ trigger: 'login' });

    expect(ui.confirm).not.toHaveBeenCalled();
  });

  it('does nothing when setup already completed', async () => {
    detectSome();
    vi.mocked(prefs.isSetupCompleted).mockReturnValue(true);

    await runSetup({ trigger: 'login' });

    expect(ui.confirm).not.toHaveBeenCalled();
  });

  it('installs skills + MCP and records completion on accept', async () => {
    detectSome();
    vi.mocked(ui.confirm).mockResolvedValue(true);
    const target = mcpTarget();
    vi.mocked(detectMcpClients).mockResolvedValue([target as any]);

    await runSetup({ trigger: 'login' });

    expect(refreshWorkOSSkills).toHaveBeenCalledWith({ agents: [claudeAgent] });
    expect(target.add).toHaveBeenCalledOnce();
    expect(prefs.recordSetupCompleted).toHaveBeenCalledOnce();
    expect(prefs.recordSetupDeclined).not.toHaveBeenCalled();
    expect(analytics.emitCommandEvent).toHaveBeenCalledWith(
      'setup offer',
      expect.any(Number),
      true,
      expect.objectContaining({ extraAttributes: expect.objectContaining({ 'setup.accepted': true }) }),
    );
  });

  it('does NOT record completion when every install fails (transient failure gets re-offered)', async () => {
    // No skill agents to fall back on, and the only MCP target fails to add.
    vi.mocked(detectAgents).mockReturnValue([]);
    const target = mcpTarget({
      add: vi.fn(async () => ({
        agent: 'claude-code',
        displayName: 'Claude Code',
        outcome: 'failed',
        error: 'timeout',
      })),
    });
    vi.mocked(detectMcpClients).mockResolvedValue([target as any]);
    vi.mocked(ui.confirm).mockResolvedValue(true);

    // reportResults still exits non-zero on a failed MCP add.
    await expect(runSetup({ trigger: 'login' })).rejects.toThrow('exitCode:1');

    // Completion must stay unset so the next login/install re-offers.
    expect(prefs.recordSetupCompleted).not.toHaveBeenCalled();
  });

  it('defaults the consent prompt to No (AUTH-6734: install is explicit opt-in)', async () => {
    detectSome();
    vi.mocked(ui.confirm).mockResolvedValue(false);

    await runSetup({ trigger: 'login' });

    expect(ui.confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
  });

  it('records an absolute decline and installs nothing on "no"', async () => {
    detectSome();
    vi.mocked(ui.confirm).mockResolvedValue(false);

    await runSetup({ trigger: 'login' });

    expect(prefs.recordSetupDeclined).toHaveBeenCalledOnce();
    expect(refreshWorkOSSkills).not.toHaveBeenCalled();
    expect(prefs.recordSetupCompleted).not.toHaveBeenCalled();
  });

  it('prints manual-install instructions when the user declines', async () => {
    detectSome();
    vi.mocked(ui.confirm).mockResolvedValue(false);

    await runSetup({ trigger: 'login' });

    const hints = vi.mocked(ui.log.hint).mock.calls.map(([msg]) => String(msg));
    expect(hints.some((m) => m.includes('Nothing was installed'))).toBe(true);
    expect(hints.some((m) => m.includes('workos setup'))).toBe(true);
    expect(hints.some((m) => m.includes('workos skills install'))).toBe(true);
    expect(hints.some((m) => m.includes('workos mcp install'))).toBe(true);
  });

  it('treats cancel (ctrl-c) as skip — no decline recorded, but emits a canceled event', async () => {
    detectSome();
    vi.mocked(ui.confirm).mockResolvedValue(CANCEL);

    await runSetup({ trigger: 'login' });

    expect(prefs.recordSetupDeclined).not.toHaveBeenCalled();
    expect(prefs.recordSetupCompleted).not.toHaveBeenCalled();
    expect(refreshWorkOSSkills).not.toHaveBeenCalled();
    // The cut-off must be observable in telemetry (previously it was silent).
    expect(analytics.emitCommandEvent).toHaveBeenCalledWith(
      'setup offer',
      expect.any(Number),
      expect.any(Boolean),
      expect.objectContaining({ extraAttributes: expect.objectContaining({ 'setup.outcome': 'cancelled' }) }),
    );
  });

  it('stays silent when no supported agents are detected', async () => {
    detectNone();

    await runSetup({ trigger: 'login' });

    expect(ui.confirm).not.toHaveBeenCalled();
    expect(ui.log.info).not.toHaveBeenCalled();
  });
});

describe('runSetup — command trigger', () => {
  it('reset clears the decline and returns without offering', async () => {
    await runSetup({ trigger: 'command', reset: true });

    expect(prefs.clearSetupDecline).toHaveBeenCalledOnce();
    expect(detectAgents).not.toHaveBeenCalled();
  });

  it('reports "no agents" explicitly when invoked directly', async () => {
    detectNone();

    await runSetup({ trigger: 'command' });

    expect(ui.log.info).toHaveBeenCalledWith(expect.stringContaining('No supported coding agents'));
  });

  it('ignores a prior decline/completion (always runs)', async () => {
    detectSome();
    vi.mocked(prefs.isSetupDeclined).mockReturnValue(true);
    vi.mocked(prefs.isSetupCompleted).mockReturnValue(true);
    vi.mocked(ui.confirm).mockResolvedValue(true);

    await runSetup({ trigger: 'command' });

    expect(refreshWorkOSSkills).toHaveBeenCalledOnce();
  });

  it('errors with confirmation_required in non-interactive mode without --yes', async () => {
    detectSome();
    vi.mocked(isPromptAllowed).mockReturnValue(false);

    await expect(runSetup({ trigger: 'command' })).rejects.toThrow('exit:confirmation_required');
  });

  it('errors (never prompts) for --json on a TTY without --yes', async () => {
    detectSome();
    // JSON output mode, but interaction mode stays human — the exact combo the
    // old guard missed. A prompt here would corrupt machine-readable stdout.
    vi.mocked(isJsonMode).mockReturnValue(true);
    vi.mocked(isPromptAllowed).mockReturnValue(true);

    await expect(runSetup({ trigger: 'command' })).rejects.toThrow('exit:confirmation_required');
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(ui.heading).not.toHaveBeenCalled();
  });

  it('installs without prompting when --yes is passed', async () => {
    detectSome();

    await runSetup({ trigger: 'command', assumeYes: true });

    expect(ui.confirm).not.toHaveBeenCalled();
    expect(refreshWorkOSSkills).toHaveBeenCalledOnce();
    expect(prefs.recordSetupCompleted).toHaveBeenCalledOnce();
  });

  it('a "no" on a manual run does NOT record a permanent decline', async () => {
    detectSome();
    vi.mocked(ui.confirm).mockResolvedValue(false);

    await runSetup({ trigger: 'command' });

    expect(prefs.recordSetupDeclined).not.toHaveBeenCalled();
  });

  it('scopes the decline instructions to what was offered', async () => {
    vi.mocked(detectAgents).mockReturnValue([claudeAgent as any]);
    vi.mocked(ui.confirm).mockResolvedValue(false);

    await runSetup({ trigger: 'command', skillsOnly: true });

    const hints = vi.mocked(ui.log.hint).mock.calls.map(([msg]) => String(msg));
    expect(hints.some((m) => m.includes('workos skills install'))).toBe(true);
    expect(hints.some((m) => m.includes('workos mcp install'))).toBe(false);
  });

  it('skillsOnly skips MCP detection/install', async () => {
    vi.mocked(detectAgents).mockReturnValue([claudeAgent as any]);
    vi.mocked(ui.confirm).mockResolvedValue(true);

    await runSetup({ trigger: 'command', skillsOnly: true });

    expect(detectMcpClients).not.toHaveBeenCalled();
    expect(refreshWorkOSSkills).toHaveBeenCalledOnce();
  });

  it('mcpOnly skips skill install', async () => {
    const target = mcpTarget();
    vi.mocked(detectMcpClients).mockResolvedValue([target as any]);
    vi.mocked(ui.confirm).mockResolvedValue(true);

    await runSetup({ trigger: 'command', mcpOnly: true });

    expect(detectAgents).not.toHaveBeenCalled();
    expect(refreshWorkOSSkills).not.toHaveBeenCalled();
    expect(target.add).toHaveBeenCalledOnce();
  });

  it('reports structured Codex OAuth recovery after configuration', async () => {
    const target = mcpTarget({
      key: 'codex',
      displayName: 'Codex',
      add: vi.fn(async () => ({
        agent: 'codex',
        displayName: 'Codex',
        outcome: 'installed',
        configuration: { scope: 'user', authentication: 'action-required' },
        recovery: {
          docsUrl: 'https://workos.com/docs/mcp',
          hints: [
            {
              description: 'Complete or refresh WorkOS OAuth in your normal host shell',
              command: 'codex mcp login workos',
              hostShellRequired: true,
            },
          ],
        },
      })),
    });
    vi.mocked(detectMcpClients).mockResolvedValue([target as any]);

    await runSetup({ trigger: 'command', mcpOnly: true, assumeYes: true });

    expect(ui.log.success).toHaveBeenCalledWith('MCP server: Codex — configured (user scope)');
    expect(ui.log.hint).toHaveBeenCalledWith(expect.stringContaining('codex mcp login workos'));
    expect(ui.log.hint).toHaveBeenCalledWith(expect.stringContaining('https://workos.com/docs/mcp'));
  });

  it('rejects unknown --agents values', async () => {
    await expect(runSetup({ trigger: 'command', agents: ['bogus'] })).rejects.toThrow('exit:unknown_agent');
  });

  it('emits a JSON summary in JSON mode with --yes', async () => {
    detectSome();
    vi.mocked(isJsonMode).mockReturnValue(true);

    await runSetup({ trigger: 'command', assumeYes: true });

    expect(outputSuccess).toHaveBeenCalledWith(
      'Setup complete',
      expect.objectContaining({ skills: expect.anything() }),
    );
  });
});

describe('maybeRunSetupAfter', () => {
  it('never throws even if the offer rejects, and reports the failure to telemetry', async () => {
    detectSome();
    const boom = new Error('boom');
    vi.mocked(ui.confirm).mockRejectedValue(boom);

    await expect(maybeRunSetupAfter('login')).resolves.toBeUndefined();

    // The swallowed failure must still reach telemetry (previously dropped).
    expect(analytics.captureException).toHaveBeenCalledWith(boom, { 'setup.trigger': 'login' });
  });

  it('does not pass an abort signal to the confirm (the prompt is not time-bounded)', async () => {
    detectSome();
    vi.mocked(ui.confirm).mockResolvedValue(true);

    await maybeRunSetupAfter('login');

    const confirmArgs = vi.mocked(ui.confirm).mock.calls[0][0] as { signal?: AbortSignal };
    expect(confirmArgs.signal).toBeUndefined();
  });
});

describe('maybeOfferSkillsUpdate', () => {
  const realStdinIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    // Interaction mode is mocked, but the stdin gate reads the real stream — and
    // vitest runs with stdin redirected. Stub an answerable terminal.
    process.stdin.isTTY = true;
  });

  afterEach(() => {
    process.stdin.isTTY = realStdinIsTTY;
  });

  function staleClaude() {
    vi.mocked(checkSkills).mockResolvedValue({
      bundledVersion: '2.0.0',
      agents: [
        { agent: 'Claude Code', installedVersion: '1.0.0', stale: true },
        { agent: 'Cursor', installedVersion: '2.0.0', stale: false },
      ],
    });
  }

  it('is silent for exempt commands, non-human mode, JSON mode, and after a setup decline', async () => {
    staleClaude();

    await maybeOfferSkillsUpdate('skills.install');
    await maybeOfferSkillsUpdate('root');
    vi.mocked(isPromptAllowed).mockReturnValue(false);
    await maybeOfferSkillsUpdate('organization.list');
    vi.mocked(isPromptAllowed).mockReturnValue(true);
    vi.mocked(isJsonMode).mockReturnValue(true);
    await maybeOfferSkillsUpdate('organization.list');
    vi.mocked(isJsonMode).mockReturnValue(false);
    vi.mocked(prefs.isSetupDeclined).mockReturnValue(true);
    await maybeOfferSkillsUpdate('organization.list');

    expect(ui.confirm).not.toHaveBeenCalled();
  });

  it('does not prompt when nothing is stale or this bundled version was already offered', async () => {
    await maybeOfferSkillsUpdate('organization.list');
    staleClaude();
    vi.mocked(prefs.getSkillsUpdateOfferedVersion).mockReturnValue('2.0.0');
    await maybeOfferSkillsUpdate('organization.list');

    expect(ui.confirm).not.toHaveBeenCalled();
  });

  it('refreshes only the stale agents on accept and remembers the bundled version', async () => {
    staleClaude();
    vi.mocked(ui.confirm).mockResolvedValue(true);

    await maybeOfferSkillsUpdate('organization.list');

    expect(ui.confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
    expect(refreshWorkOSSkills).toHaveBeenCalledWith({
      agents: [expect.objectContaining({ name: 'claude-code' })],
    });
    expect(prefs.recordSkillsUpdateOffered).toHaveBeenCalledWith('2.0.0');
    expect(ui.log.success).toHaveBeenCalled();
  });

  it('installs nothing on decline but remembers the version so it is not asked again', async () => {
    staleClaude();
    vi.mocked(ui.confirm).mockResolvedValue(false);

    await maybeOfferSkillsUpdate('organization.list');

    expect(refreshWorkOSSkills).not.toHaveBeenCalled();
    expect(prefs.recordSkillsUpdateOffered).toHaveBeenCalledWith('2.0.0');
  });

  it('treats cancel (ctrl-c) as skip without remembering the version', async () => {
    staleClaude();
    vi.mocked(ui.confirm).mockResolvedValue(CANCEL);

    await maybeOfferSkillsUpdate('organization.list');

    expect(refreshWorkOSSkills).not.toHaveBeenCalled();
    expect(prefs.recordSkillsUpdateOffered).not.toHaveBeenCalled();
  });

  it('stays silent when stdin is redirected, so it never asks a question nobody can answer', async () => {
    staleClaude();
    process.stdin.isTTY = undefined;

    await maybeOfferSkillsUpdate('organization.list');

    // The message must not print either: `ui.confirm` would throw on the
    // redirected stdin, leaving the version unrecorded and the offer to repeat
    // after every later command.
    expect(ui.log.info).not.toHaveBeenCalled();
    expect(ui.confirm).not.toHaveBeenCalled();
  });

  /** Both agents stale, but only Claude Code lands — a truthy result all the same. */
  function partialRefresh() {
    vi.mocked(checkSkills).mockResolvedValue({
      bundledVersion: '2.0.0',
      agents: [
        { agent: 'Claude Code', installedVersion: '1.0.0', stale: true },
        { agent: 'Cursor', installedVersion: '1.0.0', stale: true },
      ],
    });
    vi.mocked(ui.confirm).mockResolvedValue(true);
    vi.mocked(refreshWorkOSSkills).mockResolvedValue({
      agents: [claudeAgent as any],
      skills: ['workos'],
      version: '2.0.0',
      perAgentBefore: {},
      perAgentAfter: {},
    });
  }

  it('reports a partial refresh as incomplete rather than a success', async () => {
    partialRefresh();

    await maybeOfferSkillsUpdate('organization.list');

    expect(ui.log.success).not.toHaveBeenCalled();
    const warning = vi.mocked(ui.log.warn).mock.calls[0][0];
    expect(warning).toContain('Claude Code');
    expect(warning).toContain('Cursor');
    expect(warning).toContain('workos skills install');
  });

  it('leaves a partial refresh eligible for exactly one more offer', async () => {
    partialRefresh();

    await maybeOfferSkillsUpdate('organization.list');

    // The version is recorded up front so a throwing refresh can't nag forever,
    // then re-opened by the retry marker because some agents did land.
    expect(prefs.recordSkillsUpdateOffered).toHaveBeenCalledWith('2.0.0');
    expect(prefs.recordSkillsUpdateRetry).toHaveBeenCalledWith('2.0.0');
  });

  it('goes quiet after a second incomplete refresh for the same version', async () => {
    partialRefresh();
    vi.mocked(prefs.hasSkillsUpdateRetried).mockReturnValue(true);

    await maybeOfferSkillsUpdate('organization.list');

    expect(ui.log.warn).toHaveBeenCalled();
    // Retry already spent: the recorded version stands, so only the explicit
    // `workos skills install` remains.
    expect(prefs.recordSkillsUpdateRetry).not.toHaveBeenCalled();
    expect(prefs.recordSkillsUpdateOffered).toHaveBeenCalledWith('2.0.0');
  });

  it('points at the retry command when nothing could be refreshed', async () => {
    staleClaude();
    vi.mocked(ui.confirm).mockResolvedValue(true);
    vi.mocked(refreshWorkOSSkills).mockResolvedValue(null);

    await maybeOfferSkillsUpdate('organization.list');

    expect(ui.log.success).not.toHaveBeenCalled();
    expect(ui.log.error).toHaveBeenCalledWith(expect.stringContaining('workos skills install'));
    // Nothing landed, so nothing suggests a retry would fare better: remembered,
    // not re-offered.
    expect(prefs.recordSkillsUpdateOffered).toHaveBeenCalledWith('2.0.0');
    expect(prefs.recordSkillsUpdateRetry).not.toHaveBeenCalled();
  });

  it('never throws; failures are reported to telemetry', async () => {
    vi.mocked(checkSkills).mockRejectedValue(new Error('boom'));

    await expect(maybeOfferSkillsUpdate('organization.list')).resolves.toBeUndefined();

    expect(analytics.captureException).toHaveBeenCalledWith(expect.any(Error), { 'setup.trigger': 'skills-update' });
  });
});

// What runCli does for `workos install`: the handler (installer, then the
// automatic setup offer), then the skills update offer. One ctrl-c at "Set up
// now?" used to be followed by "Update them now?" for stale skills.
describe('one ctrl-c at the setup offer after a completed install', () => {
  const realStdinIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    process.stdin.isTTY = true;
    vi.mocked(checkSkills).mockResolvedValue({
      bundledVersion: '2.0.0',
      agents: [{ agent: 'Claude Code', installedVersion: '1.0.0', stale: true }],
    });
  });

  afterEach(() => {
    process.stdin.isTTY = realStdinIsTTY;
  });

  async function runInstallCommand() {
    await handleInstall({ _: ['install'], $0: 'workos' } as any);
    await maybeOfferSkillsUpdate('install');
  }

  it('ends the run without the skills update prompt and writes no preference', async () => {
    detectSome();
    vi.mocked(ui.confirm).mockResolvedValue(CANCEL);

    await runInstallCommand();

    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(ui.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'Set up now?' }));
    expect(checkSkills).not.toHaveBeenCalled();
    // A cancel is not a decline: the setup offer comes back next time.
    expect(prefs.recordSetupDeclined).not.toHaveBeenCalled();
    expect(prefs.recordSetupCompleted).not.toHaveBeenCalled();
    expect(prefs.clearSetupDecline).not.toHaveBeenCalled();
    expect(prefs.recordSkillsUpdateOffered).not.toHaveBeenCalled();
    expect(prefs.recordSkillsUpdateRetry).not.toHaveBeenCalled();
  });

  it('still offers the skills update when there is no setup offer to cancel', async () => {
    detectSome();
    vi.mocked(prefs.isSetupCompleted).mockReturnValue(true);
    vi.mocked(ui.confirm).mockResolvedValue(false);

    await runInstallCommand();

    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(ui.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'Update them now?' }));
  });

  // runWithCore records a canceled install before handleInstall returns.
  it('makes no skills update offer after a canceled install', async () => {
    markCommandCanceled();

    await maybeOfferSkillsUpdate('install');

    expect(checkSkills).not.toHaveBeenCalled();
    expect(ui.confirm).not.toHaveBeenCalled();
  });
});
