/**
 * A deliberate, user-facing refusal to install (e.g. unsupported framework
 * version). Routed through the installer's error path so machine consumers
 * get a non-zero exit with a structured code, while adapters and the install
 * command recognize it as a decline: the integration has already printed
 * actionable guidance, so no generic failure output is layered on top.
 */
export class InstallDeclinedError extends Error {
  readonly code: string;

  constructor(message: string, code = 'unsupported_framework_version') {
    super(message);
    this.name = 'InstallDeclinedError';
    this.code = code;
  }
}

/**
 * The agent run stopped because the installer was canceled (ctrl-c), not
 * because the agent failed. Logged as a cancel, never as an agent failure.
 */
export class AgentRunCanceledError extends Error {
  constructor() {
    super('Agent run canceled');
    this.name = 'AgentRunCanceledError';
  }
}
