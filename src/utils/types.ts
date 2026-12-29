import type { CredentialSource } from '../lib/installer-core.types.js';

export type InstallerOptions = {
  /**
   * Whether to enable debug mode.
   */
  debug: boolean;

  /**
   * Whether to force install the SDK package to continue with the installation in case
   * any package manager checks are failing (e.g. peer dependency versions).
   *
   * Use with caution and only if you know what you're doing.
   *
   * Does not apply to all wizard flows (currently NPM only)
   */
  forceInstall: boolean;

  /**
   * The directory to run the wizard in.
   */
  installDir: string;

  /**
   * Whether to use local services (LLM gateway on localhost:8000)
   */
  local: boolean;

  /**
   * CI mode - non-interactive execution
   */
  ci: boolean;

  /**
   * Skip authentication check (for local development only)
   */
  skipAuth: boolean;

  /**
   * WorkOS API key (sk_xxx)
   */
  apiKey?: string;

  /**
   * WorkOS Client ID (client_xxx)
   */
  clientId?: string;

  /**
   * How the WorkOS credentials were resolved by the state machine
   * (`cli`|`env`|`stored`|`device`|`manual`). Threaded downstream so
   * user-facing copy can be source-accurate (e.g. avoid claiming the user
   * "provided" credentials on the auto-provisioned path).
   */
  credentialSource?: CredentialSource;

  /**
   * App homepage URL for WorkOS dashboard config.
   * Defaults to http://localhost:{detected_port}
   */
  homepageUrl?: string;

  /**
   * Redirect URI for WorkOS callback.
   * Defaults to framework-specific convention (e.g., /api/auth/callback)
   */
  redirectUri?: string;

  /**
   * Use the plain CLI output instead of the full-screen installer (--no-tui).
   */
  noTui?: boolean;

  /**
   * Event emitter for installer state machine events
   */
  emitter?: import('../lib/events.js').InstallerEventEmitter;

  /**
   * Aborted when the installer is canceled (ctrl-c). The agent run passes it to
   * the SDK, which stops the `claude` subprocess.
   */
  abortSignal?: AbortSignal;

  /**
   * Enable XState inspector - opens browser to visualize state machine live
   */
  inspect?: boolean;

  /**
   * Skip post-installation validation (includes build check)
   */
  noValidate?: boolean;

  /**
   * @deprecated Ignored: installer changes are always left uncommitted.
   */
  noCommit?: boolean;

  /**
   * Skip branch creation (continue on current branch)
   */
  noBranch?: boolean;

  /**
   * @deprecated Ignored: the installer never pushes or creates pull requests.
   */
  createPr?: boolean;

  /**
   * Skip git dirty working tree check
   */
  noGitCheck?: boolean;

  /**
   * Direct mode - bypass llm-gateway and use user's own Anthropic API key.
   * Requires ANTHROPIC_API_KEY environment variable.
   */
  direct?: boolean;

  /**
   * Max correction attempts after initial agent run.
   * The agent gets this many chances to fix validation failures (typecheck/build).
   * Default: 2. Set to 0 to disable retries entirely.
   */
  maxRetries?: number;

  /**
   * Observe every message from the agent session. Used by evals to record tool
   * calls and latency while running the real integration flow.
   */
  onAgentMessage?: (message: import('@anthropic-ai/claude-agent-sdk').SDKMessage) => void;

  /**
   * Scaffold a new Next.js app when run in an empty directory.
   * Auto-enabled in headless mode; opt-in via --scaffold in interactive mode.
   */
  scaffold?: boolean;

  /**
   * Package manager for the scaffolded app (npm/pnpm/yarn/bun).
   * Overrides detection from npm_config_user_agent.
   */
  pm?: string;

  /** Select App Router in mixed projects; Pages-only projects remain unsupported. */
  router?: 'app';
};

export interface Feature {
  id: string;
  prompt: string;
  enabledHint?: string;
  disabledHint?: string;
}

export type FileChange = {
  filePath: string;
  oldContent?: string;
  newContent: string;
};
