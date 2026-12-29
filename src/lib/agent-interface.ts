/**
 * Shared agent interface for WorkOS wizards
 * Uses Claude Agent SDK directly with WorkOS MCP server
 */

import { basename, dirname, resolve } from 'path';
import { getSkillsDir as getSkillsPackageDir } from './skills-assets.js';
import { ensureClaudeCodeExecutable } from './agent-sdk-assets.js';
import { debug, logInfo, logWarn, logError, initLogFile, getLogFilePath } from '../utils/debug.js';
import { registerSecretsFromEnv, registerSecretsFromEnvFile, registerSecretsFromEnvFiles } from '../utils/redact.js';
import type { InstallerOptions } from '../utils/types.js';
import { analytics } from '../utils/analytics.js';
import { INSTALLER_INTERACTION_EVENT_NAME } from './constants.js';
import { LINTING_TOOLS } from './safe-tools.js';
import { formatWorkOSCommand } from '../utils/command-invocation.js';
import { getConfig } from './settings.js';
import { getLlmGatewayUrl } from '../utils/urls.js';
import { getCredentials, hasCredentials } from './credentials.js';
import { ensureValidToken } from './token-refresh.js';
import type { InstallerEventEmitter } from './events.js';
import { startCredentialProxy, startClaimTokenProxy, type CredentialProxyHandle } from './credential-proxy.js';
import { AgentRunCanceledError } from './installer-errors.js';
import { getActiveEnvironment, isUnclaimedEnvironment } from './config-store.js';
import { getAuthkitDomain, getCliAuthClientId } from './settings.js';
import { classifyAgentFailure, formatAgentFailure } from './failure-classifier.js';
import type { SDKMessage, SDKUserMessage, PermissionResult, query as queryFn } from '@anthropic-ai/claude-agent-sdk';

// File content cache for computing edit diffs
const fileContentCache = new Map<string, string>();
// Track pending Read operations by tool_use_id
const pendingReads = new Map<string, string>();
// Track tool start times by tool_use_id for telemetry
const pendingToolCalls = new Map<string, { toolName: string; startTime: number }>();

// Module-level variable to track proxy handle for cleanup
let activeProxyHandle: CredentialProxyHandle | null = null;

// Dynamic import cache for ESM module
let _sdkModule: { query: typeof queryFn } | null = null;
async function getSDKModule(): Promise<{ query: typeof queryFn }> {
  if (!_sdkModule) {
    _sdkModule = await import('@anthropic-ai/claude-agent-sdk');
  }
  return _sdkModule;
}

export const AgentSignals = {
  /** Signal emitted when the agent reports progress to the user */
  STATUS: '[STATUS]',
  /** Signal emitted when the agent cannot access the WorkOS MCP server */
  ERROR_MCP_MISSING: '[ERROR-MCP-MISSING]',
  /** Signal emitted when the agent cannot access the setup resource */
  ERROR_RESOURCE_MISSING: '[ERROR-RESOURCE-MISSING]',
} as const;

export type AgentSignal = (typeof AgentSignals)[keyof typeof AgentSignals];

/** Internal prefix used to tag service-unavailability errors from handleSDKMessage */
const SERVICE_UNAVAILABLE_PREFIX = '__SERVICE_UNAVAILABLE__';

/** Internal prefix used to tag rate-limit errors from handleSDKMessage */
const RATE_LIMITED_PREFIX = '__RATE_LIMITED__';

/** Internal prefix used to tag failures that will recur on every retry */
const DETERMINISTIC_PREFIX = '__DETERMINISTIC__';

/**
 * Error types that can be returned from agent execution.
 * These correspond to the error signals that the agent emits.
 */
export enum AgentErrorType {
  /** Agent could not access the WorkOS MCP server */
  MCP_MISSING = 'INSTALLER_MCP_MISSING',
  /** Agent could not access the setup resource */
  RESOURCE_MISSING = 'INSTALLER_RESOURCE_MISSING',
  /** Agent execution failed (API error, auth error, etc.) */
  EXECUTION_ERROR = 'INSTALLER_EXECUTION_ERROR',
  /** AI service is unavailable (API 500, outage, etc.) */
  SERVICE_UNAVAILABLE = 'INSTALLER_SERVICE_UNAVAILABLE',
}

export type AgentConfig = {
  workingDirectory: string;
  workOSApiKey: string;
  workOSApiHost: string;
};

export interface RetryConfig {
  /** Max correction attempts after initial run. Default: 2 */
  maxRetries: number;
  /** Run between agent turns. Return null if passed, or error prompt if failed. */
  validateAndFormat: (workingDirectory: string) => Promise<string | null>;
}

/**
 * Configuration object for running the agent.
 * Built by initializeAgent (production) or constructed directly (evals).
 */
export type AgentRunConfig = {
  workingDirectory: string;
  model: string;
  allowedTools: string[];
  sdkEnv: Record<string, string | undefined>;
  claudeExecutablePath: string;
};

/**
 * Appended to Claude Code's system prompt for every installer run. It states up front
 * what installerCanUseTool enforces, so the agent doesn't discover the rules one
 * denied command at a time, and only promises post-run checks the runner performs.
 * Keep it in sync with the allowlist below.
 */
export function buildInstallerSystemPromptAppend({ validatesAfterRun }: { validatesAfterRun: boolean }): string {
  const afterRun = validatesAfterRun
    ? 'After you finish, the installer typechecks and builds the project and sends you any errors to fix.'
    : "Run the project's build or syntax check yourself before you finish; the installer does not check it afterwards.";
  return `# WorkOS installer environment

You are running inside the WorkOS CLI installer, not an interactive session, and your working directory is the user's project.

- Bash runs only: package-manager install/add/remove commands; the project's build, typecheck, lint, format, and test scripts; language checks such as \`go build\`, \`go vet\`, \`mix compile\`, \`python3 -m py_compile\`, \`ruby -c\`, \`php -l\`, \`dotnet build\`, and \`./gradlew build\`; and read-only git (\`status\`, \`diff\`, \`log\`, \`show\`, \`ls-files\`).
- Run one command per Bash call from the working directory. Don't use \`cd\`, \`&&\`, \`;\`, \`$(...)\`, or pipes other than \`| head\` or \`| tail\`.
- Inspect files with Read, Grep, and Glob, not Bash.
- Bash has no network access: no curl, \`npm view\`, or \`git clone\`. Use WebFetch to read documentation. The \`workos\` CLI is not available to you.
- Don't start dev servers or open a browser to test sign-in; report sign-in flows as untested. ${afterRun}
- Don't change WorkOS dashboard settings (redirect URIs, Sign-out URI, Initiate login URI, CORS). The installer configures supported settings itself. List anything you could not verify as unverified.
- Leave changes unstaged: don't stage, commit, or create branches.`;
}

/**
 * Package managers that can be used to run commands.
 * Includes JS and non-JS ecosystem package managers for multi-SDK support.
 */
const PACKAGE_MANAGERS = [
  // JavaScript
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'pnpx',
  'bunx',
  // Python
  'pip',
  'pip3',
  'poetry',
  'uv',
  'pipx',
  'python',
  'python3',
  // Ruby
  'gem',
  'bundle',
  'bundler',
  'ruby',
  // PHP
  'composer',
  'php',
  // Go
  'go',
  // .NET
  'dotnet',
  'nuget',
  // Elixir
  'mix',
  'hex',
  'elixir',
  // Kotlin/Java
  'gradle',
  'gradlew',
  './gradlew',
  'mvn',
];

/**
 * Safe scripts/commands that can be run with any package manager.
 * Uses startsWith matching, so 'build' matches 'build', 'build:prod', etc.
 * Note: Linting tools are in LINTING_TOOLS and checked separately.
 */
const SAFE_SCRIPTS = [
  // Package installation and removal
  'install',
  'add',
  'ci',
  'remove',
  'uninstall',
  'get', // go get
  'require', // composer require
  'mod tidy',
  'mod download',
  // Build
  'build',
  // Type checking (various naming conventions)
  'tsc',
  'typecheck',
  'type-check',
  'check-types',
  'types',
  // Linting/formatting script names (actual tools are in LINTING_TOOLS)
  'lint',
  'format',
  // Common cross-language commands
  'check',
  'test',
  'run',
  'serve',
  'dev',
  'start',
  'compile',
  'vet',
  // Python-specific
  'manage.py',
  'pytest',
  // Ruby-specific
  'rspec',
  'rake',
  'routes',
  // PHP-specific
  'artisan',
  'phpunit',
  // Elixir-specific
  'deps.get',
  'credo',
  'dialyzer',
  // .NET-specific
  'restore',
];

/**
 * Dangerous shell operators that could allow command injection.
 * Newlines and carriage returns are included because the shell treats them as
 * command separators equivalent to `;`, so a payload like `npm install\n<cmd>`
 * would otherwise smuggle a second command past the allowlist.
 * Note: We handle `2>&1` and `| tail/head` separately as safe patterns.
 */
const DANGEROUS_OPERATORS = /[;`$()\n\r]/;

/**
 * Per-tool arguments that only check syntax or create a local environment.
 * Kept per tool because the same flag can execute code elsewhere
 * (`ruby -c` checks syntax; `python -c` runs code).
 */
const TOOL_SAFE_ARGS: Record<string, string[]> = {
  python: ['-m py_compile', '-m compileall', '-m venv', '-m pip install'],
  python3: ['-m py_compile', '-m compileall', '-m venv', '-m pip install'],
  uv: ['venv', 'pip install', 'sync'],
  ruby: ['-c '],
  php: ['-l '],
};

/** Read-only git subcommands the agent may use to see what changed. */
const READ_ONLY_GIT_SUBCOMMANDS = ['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse'];
/** git arguments that write files or run external programs. */
const UNSAFE_GIT_ARG = /^(-c|-o|--output.*|--ext-diff|--textconv|--exec.*|--upload-pack.*|--open-files-in-pager.*)$/;

/** The read-only git subcommand `command` runs, or null if it isn't an allowed read-only git call. */
function readOnlyGitSubcommand(command: string, cwd?: string): string | null {
  // Quotes and backslashes are removed by the shell, so `"--output=x"` or `--out\put`
  // would slip past the token checks below. Without them, the split matches what runs.
  if (/['"\\]/.test(command)) return null;
  const parts = command.split(/\s+/);
  if (parts[0] !== 'git') return null;
  let i = 1;
  if (parts[i] === '--no-pager') i++;
  if (parts[i] === '-C') {
    if (!cwd || !parts[i + 1] || resolve(cwd, parts[i + 1]) !== resolve(cwd)) return null;
    i += 2;
  }
  if (!READ_ONLY_GIT_SUBCOMMANDS.includes(parts[i])) return null;
  return parts.slice(i + 1).some((arg) => UNSAFE_GIT_ARG.test(arg)) ? null : parts[i];
}

/** Subcommands that can run external diff or textconv helpers. */
const GIT_DIFF_SUBCOMMANDS = ['diff', 'show', 'log'];

/**
 * Make an allowed read-only git command unable to run external diff or textconv
 * programs, whatever the user's or repo's git config says.
 */
function withoutExternalGitHelpers(command: string): string {
  // Anchored: only the git call at the start (after an optional `cd <dir> &&`) is
  // rewritten, so a later "git log" in the arguments can't satisfy the check.
  return command.replace(
    /^((?:cd\s+\S+\s*&&\s*)?git(?:\s+--no-pager)?(?:\s+-C\s+\S+)?)\s+(diff|show|log)\b/,
    '$1 $2 --no-ext-diff --no-textconv',
  );
}

/**
 * Allow a read-only git command, or deny it when it could run external helpers and
 * the helper-disabling rewrite can't be applied (e.g. `git 2>&1 diff`).
 */
function allowReadOnlyGit(subcommand: string, rawCommand: string, input: Record<string, unknown>): PermissionResult {
  if (!GIT_DIFF_SUBCOMMANDS.includes(subcommand)) {
    logInfo(`Allowing read-only git command: ${rawCommand}`);
    return { behavior: 'allow', updatedInput: input };
  }
  const command = withoutExternalGitHelpers(rawCommand);
  if (command === rawCommand) {
    return {
      behavior: 'deny',
      message: `Bash command not allowed. Write read-only git as \`git ${subcommand} [args]\`, with options after the subcommand.`,
    };
  }
  logInfo(`Allowing read-only git command: ${command}`);
  return { behavior: 'allow', updatedInput: { ...input, command } };
}

/** Characters a `cd` target may contain; anything else could expand in the shell. */
const PLAIN_PATH = /^[A-Za-z0-9_./@+,=:%-]+$/;

/**
 * Strip `cd <working directory> && ` so the rest is judged on its own. Callers must
 * check the unstripped command for DANGEROUS_OPERATORS first: the shell runs the
 * original text, so a path like "/proj/$(id)/.." must never be resolved away.
 */
function stripCdIntoWorkingDirectory(command: string, cwd?: string): string {
  if (!cwd) return command;
  const match = command.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*(\S.*)$/s);
  if (!match) return command;
  const dir = match[1] ?? match[2] ?? match[3];
  if (!PLAIN_PATH.test(dir)) return command;
  return resolve(cwd, dir) === resolve(cwd) ? match[4] : command;
}

/**
 * Check if command is an allowed package manager command.
 * Matches: <pkg-manager> [run|exec] <safe-script> [args...]
 */
function matchesAllowedPrefix(command: string): boolean {
  const parts = command.split(/\s+/);
  if (parts.length === 0 || !PACKAGE_MANAGERS.includes(parts[0])) {
    return false;
  }

  // Skip 'run' or 'exec' if present
  let scriptIndex = 1;
  if (parts[scriptIndex] === 'run' || parts[scriptIndex] === 'exec') {
    scriptIndex++;
  }

  // Get the script/command portion (may include args)
  const scriptPart = parts.slice(scriptIndex).join(' ');

  // Check if script starts with any safe script name or linting tool
  return (
    SAFE_SCRIPTS.some((safe) => scriptPart.startsWith(safe)) ||
    LINTING_TOOLS.some((tool) => scriptPart.startsWith(tool)) ||
    (TOOL_SAFE_ARGS[parts[0]] ?? []).some((arg) => parts.slice(1).join(' ').startsWith(arg))
  );
}

/**
 * Record the WorkOS secrets in an env file that a tool call reads or writes (Read, Edit,
 * Write), before the call or its result is logged. The startup scan covers files that
 * exist when the agent starts. This covers ones the agent creates or changes, and any the
 * scan skipped.
 */
export function registerEnvSecretsFromToolInput(input: unknown, workingDirectory: string): void {
  if (typeof input !== 'object' || input === null) return;
  const { file_path: filePath, content, new_string: newString } = input as Record<string, unknown>;
  if (typeof filePath !== 'string' || !basename(filePath).startsWith('.env')) return;
  registerSecretsFromEnvFile(resolve(workingDirectory, filePath));
  for (const text of [content, newString]) {
    if (typeof text === 'string') registerSecretsFromEnv(text, basename(filePath));
  }
}

/**
 * Permission hook that allows only safe commands.
 * - Package manager install commands
 * - Build/typecheck/lint commands for verification
 * - Piping to tail/head for output limiting is allowed
 * - Stderr redirection (2>&1) is allowed
 */
export function installerCanUseTool(
  toolName: string,
  input: Record<string, unknown>,
  workingDirectory?: string,
): PermissionResult {
  // Allow all non-Bash tools
  if (toolName !== 'Bash') {
    return { behavior: 'allow', updatedInput: input };
  }

  const rawCommand = (typeof input.command === 'string' ? input.command : '').trim();

  // Block definitely dangerous operators: ; ` $ ( ). Checked on the raw command, since
  // that is what Bash runs, before any `cd <working directory> &&` prefix is removed.
  if (DANGEROUS_OPERATORS.test(rawCommand)) {
    logWarn(`Denying bash command with dangerous operators: ${rawCommand}`);
    debug(`Denying bash command with dangerous operators: ${rawCommand}`);
    analytics.capture(INSTALLER_INTERACTION_EVENT_NAME, {
      action: 'bash command denied',
      reason: 'dangerous operators',
      command: rawCommand,
    });
    return {
      behavior: 'deny',
      message: `Bash command not allowed. Shell operators like ; \` $ ( ) and newlines are not permitted. Run one command per Bash call.`,
    };
  }

  const command = stripCdIntoWorkingDirectory(rawCommand, workingDirectory);

  // Normalize: remove safe stderr redirection (2>&1, 2>&2, etc.)
  const normalized = command.replace(/\s*\d*>&\d+\s*/g, ' ').trim();

  // Check for pipe to tail/head (safe output limiting)
  const pipeMatch = normalized.match(/^(.+?)\s*\|\s*(tail|head)(\s+\S+)*\s*$/);
  if (pipeMatch) {
    const baseCommand = pipeMatch[1].trim();

    // Block if base command has pipes or & (multiple chaining)
    if (/[|&]/.test(baseCommand)) {
      logWarn(`Denying bash command with multiple pipes: ${command}`);
      debug(`Denying bash command with multiple pipes: ${command}`);
      analytics.capture(INSTALLER_INTERACTION_EVENT_NAME, {
        action: 'bash command denied',
        reason: 'multiple pipes',
        command,
      });
      return {
        behavior: 'deny',
        message: `Bash command not allowed. Only single pipe to tail/head is permitted.`,
      };
    }

    const gitSubcommand = readOnlyGitSubcommand(baseCommand, workingDirectory);
    if (gitSubcommand) return allowReadOnlyGit(gitSubcommand, rawCommand, input);
    if (matchesAllowedPrefix(baseCommand)) {
      logInfo(`Allowing bash command with output limiter: ${command}`);
      debug(`Allowing bash command with output limiter: ${command}`);
      return { behavior: 'allow', updatedInput: input };
    }
  }

  // Block remaining pipes and & (not covered by tail/head case above)
  if (/[|&]/.test(normalized)) {
    logWarn(`Denying bash command with pipe/&: ${command}`);
    debug(`Denying bash command with pipe/&: ${command}`);
    analytics.capture(INSTALLER_INTERACTION_EVENT_NAME, {
      action: 'bash command denied',
      reason: 'disallowed pipe',
      command,
    });
    return {
      behavior: 'deny',
      message: `Bash command not allowed. Pipes are only permitted with tail/head for output limiting.`,
    };
  }

  // Check if command starts with any allowed prefix
  const gitSubcommand = readOnlyGitSubcommand(normalized, workingDirectory);
  if (gitSubcommand) return allowReadOnlyGit(gitSubcommand, rawCommand, input);

  if (matchesAllowedPrefix(normalized)) {
    logInfo(`Allowing bash command: ${command}`);
    debug(`Allowing bash command: ${command}`);
    return { behavior: 'allow', updatedInput: input };
  }

  logWarn(`Denying bash command: ${command}`);
  debug(`Denying bash command: ${command}`);
  analytics.capture(INSTALLER_INTERACTION_EVENT_NAME, {
    action: 'bash command denied',
    reason: 'not in allowlist',
    command,
  });
  return {
    behavior: 'deny',
    message: `Bash command not allowed. Only install, build, typecheck, lint, format, test, syntax-check, and read-only git commands are permitted. Use Read, Grep, and Glob to inspect files.`,
  };
}

/**
 * Initialize agent configuration for the LLM gateway
 */
export async function initializeAgent(config: AgentConfig, options: InstallerOptions): Promise<AgentRunConfig> {
  // Initialize log file for this run
  initLogFile();
  logInfo('Agent initialization starting');
  logInfo('Install directory:', options.installDir);

  // Emit status event for adapters to render
  options.emitter?.emit('status', { message: 'Initializing Claude agent...' });

  try {
    let authMode: string;
    // Build SDK env without mutating process.env
    const sdkEnv: Record<string, string | undefined> = {
      ...process.env,
      // Disable experimental betas (like input_examples) that the LLM gateway doesn't support
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: 'true',
      // Disable SDK telemetry - our gateway doesn't proxy /api/event_logging/batch
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: 'true',
    };

    // Placeholder bearer token for the Claude Agent SDK. The SDK's CLI
    // subprocess runs a local auth-source check at startup and exits with
    // "Not logged in · Please run /login" if no credentials are present in
    // its environment — even when a proxy is handling auth upstream. Setting
    // this token puts the SDK in custom-backend mode so it skips that check;
    // the credential proxy rewrites the Authorization header with the real
    // WorkOS token before forwarding upstream.
    const PROXY_PLACEHOLDER_TOKEN = 'workos-cli-proxy-placeholder';

    if (options.direct) {
      // Direct mode: use user's Anthropic API key, skip gateway
      if (!process.env.ANTHROPIC_API_KEY) {
        throw new Error(
          'Direct mode requires ANTHROPIC_API_KEY environment variable.\n' +
            'Set it with: export ANTHROPIC_API_KEY=sk-ant-...\n' +
            'Get your key at: https://console.anthropic.com/settings/keys',
        );
      }

      // SDK defaults to api.anthropic.com when no base URL set
      delete sdkEnv.ANTHROPIC_BASE_URL;
      delete sdkEnv.ANTHROPIC_AUTH_TOKEN;
      authMode = 'direct:api.anthropic.com';
      logInfo('Direct mode: using ANTHROPIC_API_KEY, bypassing llm-gateway');

      // Set analytics tag for direct mode
      analytics.setTag('api_mode', 'direct');
    } else {
      // Gateway mode (existing behavior)
      const gatewayUrl = getLlmGatewayUrl();

      // Check for unclaimed environment — use claim token auth
      const activeEnv = getActiveEnvironment();
      if (activeEnv && isUnclaimedEnvironment(activeEnv)) {
        activeProxyHandle = await startClaimTokenProxy({
          upstreamUrl: gatewayUrl,
          claimToken: activeEnv.claimToken,
          clientId: activeEnv.clientId,
        });

        sdkEnv.ANTHROPIC_BASE_URL = activeProxyHandle.url;
        // Prevent the user's personal Anthropic key (if any) from being sent
        // to the WorkOS gateway; auth is injected by the claim-token proxy.
        delete sdkEnv.ANTHROPIC_API_KEY;
        sdkEnv.ANTHROPIC_AUTH_TOKEN = PROXY_PLACEHOLDER_TOKEN;
        authMode = `claim-token-proxy:${activeProxyHandle.url}→${gatewayUrl}`;
        logInfo(`[agent-interface] Using claim token proxy for unclaimed environment`);
      } else if (!options.skipAuth && !options.local) {
        // Check/refresh authentication for production (unless skipping auth)
        if (!hasCredentials()) {
          throw new Error(`Not authenticated. Run \`${formatWorkOSCommand('auth login')}\` to authenticate.`);
        }

        const creds = getCredentials();
        if (!creds) {
          throw new Error(`Not authenticated. Run \`${formatWorkOSCommand('auth login')}\` to authenticate.`);
        }

        // Check if we have refresh token capability and proxy is not disabled
        if (creds.refreshToken && process.env.WORKOS_DISABLE_PROXY !== '1') {
          // Start credential proxy with lazy refresh
          logInfo('[agent-interface] Starting credential proxy with lazy refresh...');
          const appConfig = getConfig();

          activeProxyHandle = await startCredentialProxy({
            upstreamUrl: gatewayUrl,
            refresh: {
              authkitDomain: getAuthkitDomain(),
              clientId: getCliAuthClientId(),
              refreshThresholdMs: appConfig.proxy.refreshThresholdMs,
              onRefreshSuccess: () => {
                options.emitter?.emit('status', { message: 'Session extended' });
              },
              onRefreshExpired: () => {
                logError('[agent-interface] Session expired, refresh token invalid');
                options.emitter?.emit('error', {
                  message: `Session expired. Run \`${formatWorkOSCommand('auth login')}\` to re-authenticate.`,
                });
              },
            },
          });

          // Point SDK at proxy instead of direct gateway
          sdkEnv.ANTHROPIC_BASE_URL = activeProxyHandle.url;
          logInfo(`[agent-interface] Using credential proxy at ${activeProxyHandle.url}`);

          // Prevent the user's personal Anthropic key (if any) from being
          // sent to the WorkOS gateway; the credential proxy rewrites the
          // Authorization header with the real WorkOS token.
          delete sdkEnv.ANTHROPIC_API_KEY;
          sdkEnv.ANTHROPIC_AUTH_TOKEN = PROXY_PLACEHOLDER_TOKEN;
          authMode = `proxy:${activeProxyHandle.url}→${gatewayUrl}`;
        } else {
          // No refresh token OR proxy disabled - fall back to old behavior (5 min limit)
          if (!creds.refreshToken) {
            logWarn('[agent-interface] No refresh token available, session limited to 5 minutes');
            logWarn(`[agent-interface] Run \`${formatWorkOSCommand('auth login')}\` to enable extended sessions`);
            options.emitter?.emit('status', {
              message: `Note: Run \`${formatWorkOSCommand('auth login')}\` to enable extended sessions`,
            });
          } else {
            logWarn('[agent-interface] Proxy disabled via WORKOS_DISABLE_PROXY');
          }

          const refreshResult = await ensureValidToken();
          if (!refreshResult.success) {
            throw new Error(refreshResult.error || 'Authentication failed');
          }

          sdkEnv.ANTHROPIC_BASE_URL = gatewayUrl;
          // Prevent the user's personal Anthropic key (if any) from being
          // forwarded to the WorkOS gateway as an x-api-key header alongside
          // the WorkOS access token we set below.
          delete sdkEnv.ANTHROPIC_API_KEY;
          sdkEnv.ANTHROPIC_AUTH_TOKEN = creds.accessToken;
          authMode = options.local ? `local-gateway:${gatewayUrl}` : `workos-gateway:${gatewayUrl}`;
          logInfo('Sending access token to gateway (legacy mode)');
        }
      } else if (options.skipAuth) {
        // Skip auth mode - direct to gateway without a real token. The SDK's
        // local auth-source check would otherwise fail with "Not logged in",
        // so seed a placeholder bearer; the gateway is expected to accept
        // unauthenticated requests here and ignore the placeholder value.
        sdkEnv.ANTHROPIC_BASE_URL = gatewayUrl;
        delete sdkEnv.ANTHROPIC_API_KEY;
        sdkEnv.ANTHROPIC_AUTH_TOKEN = PROXY_PLACEHOLDER_TOKEN;
        authMode = `skip-auth:${gatewayUrl}`;
        logInfo('Skipping auth - placeholder bearer sent to gateway');
      } else {
        // Local mode without auth - same rationale as skip-auth above.
        sdkEnv.ANTHROPIC_BASE_URL = gatewayUrl;
        delete sdkEnv.ANTHROPIC_API_KEY;
        sdkEnv.ANTHROPIC_AUTH_TOKEN = PROXY_PLACEHOLDER_TOKEN;
        authMode = `local-gateway:${gatewayUrl}`;
        logInfo('Local mode - placeholder bearer sent to gateway');
      }

      logInfo('Configured LLM gateway:', sdkEnv.ANTHROPIC_BASE_URL);

      // Set analytics tag for gateway mode
      analytics.setTag('api_mode', activeProxyHandle ? 'gateway-proxy' : 'gateway');
    }

    // First run from a compiled binary downloads the pinned agent runtime
    // (~230MB, one-time, cached under ~/.workos); dev resolves node_modules.
    let lastReportedPct = -1;
    const claudeExecutablePath = await ensureClaudeCodeExecutable(
      ({ receivedBytes, totalBytes }) => {
        if (!totalBytes) return;
        const pct = Math.floor((receivedBytes / totalBytes) * 100);
        if (pct >= lastReportedPct + 25 || (lastReportedPct === -1 && pct === 0)) {
          lastReportedPct = pct;
          options.emitter?.emit('status', {
            message: `Downloading Claude agent runtime (one-time, ${Math.round(totalBytes / 1024 / 1024)}MB): ${pct}%`,
          });
        }
      },
      () => {
        // The retry restarts the byte count at 0; reset the throttle so the
        // fresh attempt's progress isn't suppressed until it re-passes the peak.
        lastReportedPct = -1;
        options.emitter?.emit('status', { message: 'Download interrupted; retrying…' });
      },
    );

    const agentRunConfig: AgentRunConfig = {
      workingDirectory: config.workingDirectory,
      model: getConfig().model,
      // Empty on purpose. A tool listed here is auto-approved BEFORE `canUseTool`
      // (installerCanUseTool) runs, which both defeats the Bash safety gate and
      // triggers the SDK's CLAUDE_SDK_CAN_USE_TOOL_SHADOWED warning. Leaving this
      // empty routes every tool call through canUseTool so the gate is
      // authoritative. Tool *availability* comes from the `tools` preset below,
      // not from this list.
      allowedTools: [],
      sdkEnv,
      claudeExecutablePath,
    };

    const configInfo = { workingDirectory: agentRunConfig.workingDirectory, authMode, useMcp: false };
    logInfo('Agent config:', configInfo);
    debug('Agent config:', configInfo);

    // Emit status events for adapters to render
    const currentLogPath = getLogFilePath();
    if (currentLogPath) {
      options.emitter?.emit('status', { message: `Verbose logs: ${currentLogPath}` });
    }
    options.emitter?.emit('status', { message: "Agent initialized. Let's get cooking!" });

    return agentRunConfig;
  } catch (error) {
    // Clean up proxy if initialization fails
    if (activeProxyHandle) {
      logInfo('[agent-interface] Cleaning up proxy after init error');
      await activeProxyHandle.stop();
      activeProxyHandle = null;
    }
    logError('Agent initialization error:', error);
    throw error;
  }
}

/**
 * Execute an agent with the provided prompt and options
 * Handles the full lifecycle via event emissions - adapters handle UI rendering.
 *
 * @returns An object containing any error detected in the agent's output
 */
export async function runAgent(
  agentConfig: AgentRunConfig,
  prompt: string,
  options: InstallerOptions,
  config?: {
    spinnerMessage?: string;
    successMessage?: string;
    errorMessage?: string;
  },
  emitter?: InstallerEventEmitter,
  retryConfig?: RetryConfig,
  onMessage?: (message: SDKMessage) => void,
): Promise<{ error?: AgentErrorType; errorMessage?: string; retryCount?: number }> {
  const { spinnerMessage = 'Setting up WorkOS AuthKit...' } = config ?? {};

  const { query } = await getSDKModule();

  // Emit progress for adapters to handle (e.g., CLI adapter starts spinner)
  emitter?.emit('agent:progress', { step: 'Starting', detail: 'This may take a few minutes. Grab some coffee!' });
  emitter?.emit('agent:progress', { step: spinnerMessage });

  logInfo('Starting agent run');
  logInfo('Prompt:', prompt);

  const startTime = Date.now();
  const collectedText: string[] = [];

  // Stops the SDK's `claude` subprocess when the installer is canceled. The
  // credential proxy then closes in the finally below, so nothing from the
  // agent keeps the process alive after a cancel.
  const abortController = new AbortController();
  const cancelRun = () => abortController.abort();
  options.abortSignal?.addEventListener('abort', cancelRun, { once: true });
  if (options.abortSignal?.aborted) cancelRun();

  try {
    if (abortController.signal.aborted) throw new AgentRunCanceledError();

    let retryCount = 0;
    const maxRetries = retryConfig?.maxRetries ?? 0;

    // Turn completion signals — resolveCurrentTurn is called when a 'result'
    // message arrives; the prompt generator awaits currentTurnDone between turns.
    let resolveCurrentTurn!: () => void;
    let currentTurnDone!: Promise<void>;

    // Set by the message loop when a fatal SDK error is detected (e.g. service
    // unavailability).  The prompt stream checks this before yielding retry
    // prompts so we fail fast instead of burning minutes on hopeless retries.
    let abortRetries = false;

    function resetTurnSignal() {
      currentTurnDone = new Promise<void>((resolve) => {
        resolveCurrentTurn = resolve;
      });
    }
    resetTurnSignal();

    const createPromptStream = async function* (): AsyncGenerator<SDKUserMessage> {
      yield {
        type: 'user' as const,
        session_id: '',
        message: { role: 'user' as const, content: prompt },
        parent_tool_use_id: null,
      };

      if (retryConfig && maxRetries > 0) {
        while (retryCount < maxRetries) {
          await currentTurnDone;

          // Don't send correction prompts when the service itself is down
          if (abortRetries) {
            logInfo('Skipping validation retries due to service error');
            break;
          }

          emitter?.emit('validation:retry:start', { attempt: retryCount + 1 });

          let validationPrompt: string | null;
          try {
            validationPrompt = await retryConfig.validateAndFormat(agentConfig.workingDirectory);
          } catch (err) {
            // Don't block on validation bugs — treat as passed
            logError('validateAndFormat threw:', err);
            validationPrompt = null;
          }

          emitter?.emit('validation:retry:complete', {
            attempt: retryCount + 1,
            passed: validationPrompt === null,
          });

          if (validationPrompt === null) break;

          retryCount++;
          emitter?.emit('agent:retry', { attempt: retryCount, maxRetries });

          resetTurnSignal();

          yield {
            type: 'user',
            session_id: '',
            message: { role: 'user', content: validationPrompt },
            parent_tool_use_id: null,
          };
        }
      }

      await currentTurnDone;
    };

    // Load plugin from @workos/skills package

    const pluginPath = dirname(getSkillsPackageDir());
    logInfo('Loading plugin from:', pluginPath);

    // Record the env secrets anywhere in the project, so whatever surfaces them is redacted.
    await registerSecretsFromEnvFiles(agentConfig.workingDirectory);

    const response = query({
      prompt: createPromptStream(),
      options: {
        model: agentConfig.model,
        cwd: agentConfig.workingDirectory,
        permissionMode: 'acceptEdits',
        abortController,
        env: agentConfig.sdkEnv,
        canUseTool: (toolName, input) => {
          registerEnvSecretsFromToolInput(input, agentConfig.workingDirectory);
          logInfo('canUseTool called:', { toolName, input });
          const result = installerCanUseTool(toolName, input, agentConfig.workingDirectory);
          logInfo('canUseTool result:', result);
          return Promise.resolve(result);
        },
        tools: { type: 'preset', preset: 'claude_code' },
        // Don't save transcripts to ~/.claude/projects/: they hold every tool result, including
        // env file contents, unredacted. The installer never resumes a session.
        persistSession: false,
        // Without this the SDK sends an empty system prompt, so the agent never gets
        // Claude Code's tool guidance (Read/Grep over cat/grep) or our installer rules.
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: buildInstallerSystemPromptAppend({ validatesAfterRun: Boolean(retryConfig && maxRetries > 0) }),
        },
        // Load no ~/.claude or project settings. Omitted, the SDK (since 0.2.89) loads them
        // all: the user's plugins, MCP servers, hooks, CLAUDE.md, and permission rules,
        // which apply before installerCanUseTool and would bypass the Bash gate.
        settingSources: [],
        // Only MCP servers we pass explicitly (none), even if the SDK's defaults change again.
        strictMcpConfig: true,
        allowedTools: agentConfig.allowedTools,
        plugins: [{ type: 'local', path: pluginPath }],
        pathToClaudeCodeExecutable: agentConfig.claudeExecutablePath,
        // Capture stderr from CLI subprocess for debugging
        stderr: (data: string) => {
          logInfo('CLI stderr:', data);
          if (options.debug) {
            debug('CLI stderr:', data);
          }
        },
      },
    });

    // Process the async generator
    let sdkError: string | undefined;
    for await (const message of response) {
      const messageError = handleSDKMessage(message, options, collectedText, emitter);
      if (messageError) {
        sdkError = messageError;
        // Signal the prompt stream to stop yielding retry prompts
        abortRetries = true;
      }
      if (message.type === 'result') {
        resolveCurrentTurn();
      }
      try {
        onMessage?.(message);
        options.onAgentMessage?.(message);
      } catch {
        /* non-critical */
      }
    }

    // An aborted query may end quietly instead of throwing. Either way the
    // run was canceled: don't go on to validate or report it as finished.
    if (abortController.signal.aborted) throw new AgentRunCanceledError();

    const durationMs = Date.now() - startTime;
    const outputText = collectedText.join('\n');

    // Check for SDK errors first (e.g., API errors, auth failures)
    // Return error type + message - caller decides whether to throw or emit events
    if (sdkError) {
      if (sdkError.startsWith(SERVICE_UNAVAILABLE_PREFIX)) {
        const detail = sdkError.slice(SERVICE_UNAVAILABLE_PREFIX.length);
        logError('AI service unavailable:', detail);
        return {
          error: AgentErrorType.SERVICE_UNAVAILABLE,
          errorMessage: formatAgentFailure('service_outage', detail),
        };
      }
      if (sdkError.startsWith(RATE_LIMITED_PREFIX)) {
        const detail = sdkError.slice(RATE_LIMITED_PREFIX.length);
        logError('AI service rate-limited:', detail);
        return {
          error: AgentErrorType.SERVICE_UNAVAILABLE,
          errorMessage: formatAgentFailure('rate_limited', detail),
        };
      }
      if (sdkError.startsWith(DETERMINISTIC_PREFIX)) {
        const detail = sdkError.slice(DETERMINISTIC_PREFIX.length);
        // A gateway 500 is not automatically an outage: its generic branch also
        // fires for request-shape failures, which recur on every attempt. Say so
        // instead of sending the user round another four-minute run.
        logError('Agent failure will recur on retry:', detail);
        return {
          error: AgentErrorType.EXECUTION_ERROR,
          errorMessage: formatAgentFailure('deterministic', detail),
        };
      }
      logError('Agent SDK error:', sdkError);
      return { error: AgentErrorType.EXECUTION_ERROR, errorMessage: sdkError };
    }

    // Check for error markers in the agent's output
    if (outputText.includes(AgentSignals.ERROR_MCP_MISSING)) {
      logError('Agent error: MCP_MISSING');
      return { error: AgentErrorType.MCP_MISSING, errorMessage: 'Could not access WorkOS MCP server' };
    }

    if (outputText.includes(AgentSignals.ERROR_RESOURCE_MISSING)) {
      logError('Agent error: RESOURCE_MISSING');
      return { error: AgentErrorType.RESOURCE_MISSING, errorMessage: 'Could not access setup resource' };
    }

    logInfo(`Agent run completed in ${Math.round(durationMs / 1000)}s (${retryCount} retries)`);
    analytics.capture(INSTALLER_INTERACTION_EVENT_NAME, {
      action: 'agent integration completed',
      duration_ms: durationMs,
      duration_seconds: Math.round(durationMs / 1000),
      retry_count: retryCount,
      max_retries: maxRetries,
      passed_after_retry: retryCount > 0,
    });

    // Don't emit agent:success here - let the state machine handle lifecycle events
    return { retryCount };
  } catch (error) {
    // A canceled run is not an agent failure, whatever the SDK threw on abort.
    if (abortController.signal.aborted) {
      logInfo('Agent run canceled');
      throw error instanceof AgentRunCanceledError ? error : new AgentRunCanceledError();
    }
    // Don't emit events here - just log and re-throw for state machine to handle
    logError('Agent run failed:', error);
    debug('Full error:', error);
    throw error;
  } finally {
    options.abortSignal?.removeEventListener('abort', cancelRun);
    // Always clean up proxy when agent run completes
    if (activeProxyHandle) {
      logInfo('[agent-interface] Stopping credential proxy');

      analytics.capture('installer.proxy', {
        action: 'stop',
        port: activeProxyHandle.port,
      });

      await activeProxyHandle.stop();
      activeProxyHandle = null;
    }
  }
}

/**
 * Handle SDK messages and emit events for adapters to render.
 * @returns Error message if this was an error result, undefined otherwise
 */
function handleSDKMessage(
  message: SDKMessage,
  options: InstallerOptions,
  collectedText: string[],
  emitter?: InstallerEventEmitter,
): string | undefined {
  if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
    for (const block of message.message.content) {
      if (block.type === 'tool_use') registerEnvSecretsFromToolInput(block.input, options.installDir);
    }
  }
  logInfo(`SDK Message: ${message.type}`, JSON.stringify(message, null, 2));

  switch (message.type) {
    case 'assistant': {
      // Extract usage data from Anthropic API response for telemetry
      const usage = message.message?.usage;
      if (usage) {
        const inputTokens = usage.input_tokens ?? 0;
        const outputTokens = usage.output_tokens ?? 0;
        const model = message.message?.model ?? 'unknown';
        analytics.llmRequest(model, inputTokens, outputTokens);
        analytics.incrementAgentIterations();
      }

      // Extract text content from assistant messages
      const content = message.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'text' && typeof block.text === 'string') {
            collectedText.push(block.text);

            // Emit output event for dashboard
            emitter?.emit('output', { text: block.text });

            // Check for [STATUS] markers and emit progress events
            const statusRegex = new RegExp(
              `^.*${AgentSignals.STATUS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(.+?)$`,
              'm',
            );
            const statusMatch = block.text.match(statusRegex);
            if (statusMatch) {
              const statusText = statusMatch[1].trim();
              // Emit progress event - adapters handle spinner updates
              emitter?.emit('agent:progress', { step: statusText });
              emitter?.emit('status', { message: statusText });
            }
          }

          // Check for tool_use blocks (Write/Edit operations)
          if (block.type === 'tool_use') {
            const toolName = block.name as string;
            const toolUseId = block.id as string;
            const input = block.input as Record<string, unknown>;

            // Log tool usage for debugging
            logInfo(`Tool use: ${toolName}`);

            // Track tool start time for telemetry
            if (toolUseId) {
              pendingToolCalls.set(toolUseId, { toolName, startTime: Date.now() });
            }

            // Emit file:write event for Write tool
            if (toolName === 'Write' && input) {
              const filePath = input.file_path as string;
              const fileContent = input.content as string;
              if (filePath && fileContent) {
                emitter?.emit('file:write', { path: filePath, content: fileContent });
              }
            }

            // Emit file:edit event for Edit tool
            if (toolName === 'Edit' && input) {
              const filePath = input.file_path as string;
              const oldString = input.old_string as string;
              const newString = input.new_string as string;
              if (filePath && oldString !== undefined && newString !== undefined) {
                // Emit the actual strings being replaced, not reconstructed full file
                emitter?.emit('file:edit', {
                  path: filePath,
                  oldContent: oldString,
                  newContent: newString,
                });
              }
            }

            // Surface Bash commands (post-permission: this branch only fires for
            // tool calls that were actually allowed, unlike the canUseTool closure).
            if (toolName === 'Bash' && input) {
              const command = input.command as string;
              if (command) {
                emitter?.emit('agent:tool', { kind: 'command', detail: command });
              }
            }

            // Track Read operations for caching file content later
            if (toolName === 'Read' && input && block.id) {
              const filePath = input.file_path as string;
              if (filePath) {
                pendingReads.set(block.id as string, filePath);
              }
            }
          }
        }
      }
      break;
    }

    case 'user': {
      // User messages contain tool results
      const content = message.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          // Tool results contain file content from Read operations
          if (block.type === 'tool_result' && block.tool_use_id) {
            const toolUseId = block.tool_use_id as string;

            // Emit telemetry for completed tool call
            const pendingTool = pendingToolCalls.get(toolUseId);
            if (pendingTool) {
              const durationMs = Date.now() - pendingTool.startTime;
              // Check if tool result indicates error (is_error field or error in content)
              const isError = block.is_error === true;
              analytics.toolCalled(pendingTool.toolName, durationMs, !isError);
              pendingToolCalls.delete(toolUseId);
            }

            const filePath = pendingReads.get(toolUseId);
            if (filePath) {
              // Extract content from the tool result
              let resultContent = '';
              if (typeof block.content === 'string') {
                resultContent = block.content;
              } else if (Array.isArray(block.content)) {
                // Content might be array of text blocks
                for (const item of block.content) {
                  if (item.type === 'text' && item.text) {
                    resultContent += item.text;
                  }
                }
              }
              if (resultContent) {
                fileContentCache.set(filePath, resultContent);
              }
              pendingReads.delete(toolUseId);
            }
          }
        }
      }
      break;
    }

    case 'result': {
      // The SDK may return subtype 'success' with is_error: true when API
      // retries are exhausted (e.g., persistent 500s). Check is_error first.
      const isResultError = (message as Record<string, unknown>).is_error === true;

      if (isResultError) {
        const resultRecord = message as unknown as Record<string, unknown>;
        const resultText =
          typeof resultRecord.result === 'string'
            ? resultRecord.result
            : Array.isArray(resultRecord.errors)
              ? resultRecord.errors.filter((error): error is string => typeof error === 'string').join('\n')
              : '';
        logError('Agent result marked as error:', resultText);

        // One shared classifier owns the transient-vs-deterministic decision
        // (failure-classifier.ts). This only maps its verdict onto the prefix
        // protocol runAgent reads back below.
        switch (classifyAgentFailure(resultText)) {
          case 'rate_limited':
            return `${RATE_LIMITED_PREFIX}${resultText}`;
          case 'service_outage':
            return `${SERVICE_UNAVAILABLE_PREFIX}${resultText}`;
          case 'deterministic':
            return `${DETERMINISTIC_PREFIX}${resultText}`;
          default:
            return resultText || 'Agent execution failed';
        }
      }

      if (message.subtype === 'success') {
        logInfo('Agent completed successfully');
        if (typeof message.result === 'string') {
          collectedText.push(message.result);
        }
      } else {
        // Error result
        logError('Agent error result:', message.subtype);
        if (message.errors && message.errors.length > 0) {
          for (const err of message.errors) {
            logError('ERROR:', err);
            // Emit error event - adapters handle rendering
            emitter?.emit('error', { message: err });
          }
          // Return the first error message
          return message.errors[0];
        }
        // Return generic error if subtype indicates failure but no errors array
        return `Agent execution failed: ${message.subtype}`;
      }
      break;
    }

    case 'system': {
      if (message.subtype === 'init') {
        logInfo('Agent session initialized', {
          model: message.model,
          tools: message.tools?.length,
          mcpServers: message.mcp_servers,
        });
      }
      break;
    }

    default:
      // Log other message types for debugging
      if (options.debug) {
        debug(`Unhandled message type: ${message.type}`);
      }
      break;
  }
  return undefined;
}

/**
 * Get the active proxy handle (for testing/debugging).
 */
export function getActiveProxyHandle(): CredentialProxyHandle | null {
  return activeProxyHandle;
}
