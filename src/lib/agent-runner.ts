import { getReference } from './skills-assets.js';
import { SPINNER_MESSAGE, type FrameworkConfig } from './framework-config.js';
import { validateInstallation, quickCheckValidateAndFormat } from './validation/index.js';
import {
  runInstallSecurityChecks,
  securityFindingsToIssues,
  formatSecurityFindingsForAgent,
  formatBlockingSecurityError,
} from './validation/security-checks.js';
import type { InstallerOptions } from '../utils/types.js';
import {
  ensurePackageIsInstalled,
  getOrAskForWorkOSCredentials,
  getPackageDotJson,
  isUsingTypeScript,
} from '../utils/ui-utils.js';
import { analytics } from '../utils/analytics.js';
import { INSTALLER_INTERACTION_EVENT_NAME } from './constants.js';
import { initializeAgent, runAgent, type RetryConfig } from './agent-interface.js';
import { uploadEnvironmentVariablesStep } from '../steps/index.js';
import { autoConfigureWorkOSEnvironment } from './workos-management.js';
import { assertSupportedNextJsRouter, assertNextjsSignInRouteAvailable } from '../integrations/nextjs/utils.js';
import { detectPort, getClientEnvPrefix, resolveRedirectUri } from './port-detection.js';
import { buildSignInSection } from './sign-in-route.js';
import { writeEnvFile, writeEnvLocal } from './env-writer.js';

/**
 * Universal agent-powered wizard runner.
 * Handles the complete flow for any framework using WorkOS MCP integration.
 *
 * @returns A detailed summary of what was done and next steps
 */
/**
 * Integrations whose validation rules gate the install: errors feed the agent's
 * retries, and errors that survive them fail the install before any dashboard
 * URL setup.
 */
const BLOCKING_VALIDATION_INTEGRATIONS: ReadonlySet<string> = new Set(['nextjs', 'nextjs-pages']);

export async function runAgentInstaller(config: FrameworkConfig, options: InstallerOptions): Promise<string> {
  // Emit status for UI adapters to render
  options.emitter?.emit('status', {
    message: `Setting up WorkOS AuthKit for ${config.metadata.name}`,
  });

  const typeScriptDetected = isUsingTypeScript(options);

  // Git check is now handled by the state machine - no need to check here

  // Framework detection and version
  // Only JS integrations have a package.json; reading it elsewhere aborts the install
  // (Kotlin, PHP, Laravel). Vanilla JS is the fallback for any JS project, so it has
  // no framework package to require.
  const isJavaScriptProject = config.metadata.language === 'javascript';
  const packageJson = isJavaScriptProject ? await getPackageDotJson(options) : {};
  if (isJavaScriptProject && config.metadata.integration !== 'vanilla-js') {
    await ensurePackageIsInstalled(packageJson, config.detection.packageName, config.detection.packageDisplayName);
  }

  const frameworkVersion = config.detection.getVersion(packageJson);

  // Set analytics tags for framework version
  if (frameworkVersion && config.detection.getVersionBucket) {
    const versionBucket = config.detection.getVersionBucket(frameworkVersion);
    analytics.setTag(`${config.metadata.integration}-version`, versionBucket);
  }

  analytics.capture(INSTALLER_INTERACTION_EVENT_NAME, {
    action: 'started agent integration',
    integration: config.metadata.integration,
  });

  // Reject unsupported routers before requesting credentials or changing the project.
  const frameworkContext = config.metadata.gatherContext ? await config.metadata.gatherContext(options) : {};
  if (config.metadata.integration === 'nextjs') {
    assertSupportedNextJsRouter(frameworkContext.router, options.installDir);
    await assertNextjsSignInRouteAvailable(options.installDir);
  }

  // Get WorkOS credentials (API key optional for client-only SDKs)
  let { apiKey, clientId } = await getOrAskForWorkOSCredentials(options, config.environment.requiresApiKey);

  // Check if caller (state machine) already configured WorkOS environment
  // If credentials were passed via options, the caller handled config+env writing
  const callerHandledConfig = Boolean(options.apiKey || options.clientId);

  // Auto-configure WorkOS environment (redirect URI, CORS, homepage)
  // Skip if caller already handled this (prevents duplicate dashboard config output)
  // Next.js URL setup runs after validation in the caller, which chooses either
  // dashboard targeting or the API-only callback path, never both.
  if (!callerHandledConfig && apiKey && config.environment.requiresApiKey && config.metadata.integration !== 'nextjs') {
    const port = detectPort(config.metadata.integration, options.installDir);
    const result = await autoConfigureWorkOSEnvironment(apiKey, config.metadata.integration, port, {
      clientId,
      interactive: !options.ci,
      homepageUrl: options.homepageUrl,
      redirectUri: options.redirectUri,
    });
    if (result?.recoveredCredentials) {
      ({ apiKey, clientId } = result.recoveredCredentials);
      Object.assign(options, result.recoveredCredentials);
    }
  }

  // Write environment variables to .env.local BEFORE agent runs
  // Skip if caller already handled this (prevents double-writing)
  if (!isJavaScriptProject) {
    // Non-JS projects use .env. The installer's environment step skips non-JS apps, so
    // write credentials here even when the caller supplied them; otherwise the agent
    // starts with none (Kotlin, PHP, Laravel).
    writeEnvFile(options.installDir, {
      ...(apiKey ? { WORKOS_API_KEY: apiKey } : {}),
      WORKOS_CLIENT_ID: clientId,
      WORKOS_REDIRECT_URI: resolveRedirectUri(config.metadata.integration, options),
    });
  } else if (!callerHandledConfig) {
    const redirectUri = resolveRedirectUri(config.metadata.integration, options);
    const browserPrefix = config.environment.browserEnvOnly ? getClientEnvPrefix(options.installDir) : undefined;

    if (browserPrefix) {
      // Browser-only SDK: the bundler exposes only prefixed vars, and there is
      // no server session to sign with a cookie password.
      writeEnvLocal(
        options.installDir,
        {
          [`${browserPrefix}WORKOS_CLIENT_ID`]: clientId,
          [`${browserPrefix}WORKOS_REDIRECT_URI`]: redirectUri,
        },
        { cookiePassword: false },
      );
    } else {
      // Next.js requires NEXT_PUBLIC_ prefix for client-side env vars
      const redirectUriKey =
        config.metadata.integration === 'nextjs' ? 'NEXT_PUBLIC_WORKOS_REDIRECT_URI' : 'WORKOS_REDIRECT_URI';

      writeEnvLocal(options.installDir, {
        ...(apiKey ? { WORKOS_API_KEY: apiKey } : {}),
        WORKOS_CLIENT_ID: clientId,
        [redirectUriKey]: redirectUri,
      });
    }
  }

  // Set analytics tags from framework context
  const contextTags = config.analytics.getTags(frameworkContext);
  Object.entries(contextTags).forEach(([key, value]) => {
    analytics.setTag(key, value);
  });

  // Build integration prompt (credentials are already in .env.local)
  const integrationPrompt = await buildIntegrationPrompt(
    config,
    {
      frameworkVersion: frameworkVersion || 'latest',
      typescript: typeScriptDetected,
    },
    frameworkContext,
  );

  // Initialize and run agent
  // Spinner is now handled by adapters listening to agent:start/agent:progress events
  const agent = await initializeAgent(
    {
      workingDirectory: options.installDir,
      workOSApiKey: apiKey,
      workOSApiHost: 'https://api.workos.com',
    },
    options,
  );

  const integration = config.metadata.integration;

  const retryConfig: RetryConfig | undefined = options.noValidate
    ? undefined
    : {
        maxRetries: options.maxRetries ?? 2,
        // Self-correction combines two layers: build/typecheck (existing) AND the
        // security subset of doctor's auth-pattern checks. The latter is what was
        // missing — it's why an insecure GET sign-out could pass the build and
        // ship as a "successful" install. Only error-severity security findings
        // force a retry; warning findings ride along in the prompt only when a
        // retry is already triggered by an error or a build failure (warnings are
        // still surfaced in the final validation report regardless).
        validateAndFormat: async (workingDirectory: string) => {
          const quickPrompt = await quickCheckValidateAndFormat(workingDirectory);
          const security = await runInstallSecurityChecks(integration, workingDirectory);
          // Only the Next.js rules were curated for a blocking gate in this installer.
          const errors = BLOCKING_VALIDATION_INTEGRATIONS.has(integration)
            ? (await validateInstallation(integration, workingDirectory, { runBuild: false })).issues.filter(
                (issue) => issue.severity === 'error',
              )
            : [];
          if (quickPrompt === null && security.blocking.length === 0 && errors.length === 0) return null;
          const completenessPrompt = errors.map((issue) => `${issue.message}. ${issue.hint ?? ''}`).join('\n');
          return [quickPrompt, completenessPrompt, formatSecurityFindingsForAgent(security.findings)]
            .filter((p): p is string => Boolean(p))
            .join('\n\n');
        },
      };

  // Run agent with retry support — agent gets correction prompts on validation failure
  const agentResult = await runAgent(
    agent,
    integrationPrompt,
    options,
    {
      spinnerMessage: SPINNER_MESSAGE,
      successMessage: config.ui.successMessage,
      errorMessage: 'Integration failed',
    },
    options.emitter,
    retryConfig,
  );

  // If agent returned an error, throw so state machine can handle it
  if (agentResult.error) {
    await analytics.shutdown('error');
    const message = agentResult.errorMessage || agentResult.error;
    // Pass user-friendly messages through without wrapping them in
    // "Agent SDK error:" — that prefix obscures the actionable text.
    throw new Error(message);
  }

  // Run full validation after agent (with retries) completes
  // Quick checks already ran inside the retry loop — skip build
  if (!options.noValidate) {
    options.emitter?.emit('validation:start', { framework: integration });

    const validationResult = await validateInstallation(integration, options.installDir, {
      runBuild: false,
    });

    // Run doctor's security subset as the final gate. Its absence here is the
    // install-validate ↔ doctor gap: install reported success while `workos
    // doctor` immediately found a SIGNOUT_GET_HANDLER hole.
    const security = await runInstallSecurityChecks(integration, options.installDir);
    const allIssues = [...validationResult.issues, ...securityFindingsToIssues(security.findings)];

    if (allIssues.length > 0) {
      options.emitter?.emit('validation:issues', { issues: allIssues });
    }

    options.emitter?.emit('validation:complete', {
      passed: validationResult.passed && security.blocking.length === 0,
      issueCount: allIssues.length,
      durationMs: validationResult.durationMs,
    });

    // Block success: an error-severity security finding that survived the
    // self-correction retries fails the install rather than shipping silently.
    // Throwing routes through the state machine's error state (success: false,
    // non-zero exit), leaving the insecure code uncommitted for the user to
    // inspect.
    if (security.blocking.length > 0) {
      analytics.capture(INSTALLER_INTERACTION_EVENT_NAME, {
        action: 'security gate blocked install',
        integration,
        codes: security.blocking.map((f) => f.code).join(','),
      });
      await analytics.shutdown('error');
      throw new Error(formatBlockingSecurityError(security.blocking));
    }
    if (BLOCKING_VALIDATION_INTEGRATIONS.has(integration) && !validationResult.passed) {
      await analytics.shutdown('error');
      throw new Error(
        `Installation validation failed:\n${validationResult.issues
          .filter((issue) => issue.severity === 'error')
          .map((issue) => `${issue.message}. ${issue.hint ?? ''}`)
          .join('\n')}`,
      );
    }
  }

  // Track retry metrics AFTER the security gate. `passed_after_retry` must
  // reflect a genuinely successful install, not just an exhausted retry loop —
  // emitting it before the gate could pair a "passed after retry" event with a
  // "security gate blocked install" failure for the same run.
  if (agentResult.retryCount !== undefined && agentResult.retryCount > 0) {
    analytics.capture(INSTALLER_INTERACTION_EVENT_NAME, {
      action: 'agent retry summary',
      retry_count: agentResult.retryCount,
      max_retries: options.maxRetries ?? 2,
      passed_after_retry: true,
    });
  }

  // Build environment variables from WorkOS credentials
  const envVars = config.environment.getEnvVars(apiKey, clientId);

  // Upload environment variables to hosting providers (if configured)
  let uploadedEnvVars: string[] = [];
  if (config.environment.uploadToHosting) {
    uploadedEnvVars = await uploadEnvironmentVariablesStep(envVars, {
      integration: config.metadata.integration,
      options,
    });
  }

  const changes = [
    ...config.ui.getOutroChanges(frameworkContext),
    Object.keys(envVars).length > 0 ? `Added environment variables to .env file` : '',
    uploadedEnvVars.length > 0 ? `Uploaded environment variables to your hosting provider` : '',
  ].filter(Boolean);

  const nextSteps = [
    ...config.ui.getOutroNextSteps(frameworkContext),
    uploadedEnvVars.length === 0 && config.environment.uploadToHosting
      ? `Upload your WorkOS credentials to your hosting provider`
      : '',
  ].filter(Boolean);

  const summary = buildCompletionSummary(config, changes, nextSteps);

  await analytics.shutdown('success');

  return summary;
}

/**
 * Build the integration prompt for the agent.
 * Reads reference content from @workos/skills and injects it directly into the prompt.
 * Note: Credentials are pre-written to .env.local, so not included in prompt.
 */
async function buildIntegrationPrompt(
  config: FrameworkConfig,
  context: {
    frameworkVersion: string;
    typescript: boolean;
  },
  frameworkContext: Record<string, any>,
): Promise<string> {
  const additionalLines = config.prompts.getAdditionalContextLines
    ? config.prompts.getAdditionalContextLines(frameworkContext)
    : [];

  const additionalContext =
    additionalLines.length > 0 ? '\n' + additionalLines.map((line) => `- ${line}`).join('\n') : '';

  const skillName = config.metadata.skillName;
  if (!skillName) {
    throw new Error(`Framework ${config.metadata.name} missing skillName in config`);
  }

  // Read reference content from @workos/skills package
  // Base template has JS-centric assumptions (node_modules, lockfiles, AuthKitProvider)
  // so only load it for JavaScript integrations; backend SDKs bypass this entirely
  const isJavaScript = config.metadata.language === 'javascript';
  // Inline shared setup too: relative links in the framework reference do not
  // resolve from the app directory, and agents can skip them entirely.
  const [baseContent, refContent, setupContent] = await Promise.all([
    isJavaScript ? getReference('workos-authkit-base') : Promise.resolve(''),
    getReference(skillName),
    config.metadata.integration === 'nextjs' ? getReference('workos-authkit-setup') : Promise.resolve(''),
  ]);

  // Build env var list dynamically based on what was actually configured
  // browserEnvOnly is the Next.js Pages Router setup, whose bundler prefix is NEXT_PUBLIC_.
  const envVars = config.environment.browserEnvOnly
    ? ['NEXT_PUBLIC_WORKOS_CLIENT_ID', 'NEXT_PUBLIC_WORKOS_REDIRECT_URI']
    : [
        ...(config.environment.requiresApiKey ? ['WORKOS_API_KEY'] : []),
        'WORKOS_CLIENT_ID',
        config.metadata.integration === 'nextjs' ? 'NEXT_PUBLIC_WORKOS_REDIRECT_URI' : 'WORKOS_REDIRECT_URI',
        // Only the .env.local writer generates a cookie password; non-JS SDKs configure their own.
        ...(isJavaScript ? ['WORKOS_COOKIE_PASSWORD'] : []),
      ];
  const envVarList = envVars.map((v) => `- ${v}`).join('\n');
  const signInSection = buildSignInSection(config);

  return `You are integrating WorkOS AuthKit into this ${config.metadata.name} application.

## Project Context

- Framework: ${config.metadata.name} ${context.frameworkVersion}
- TypeScript: ${context.typescript ? 'Yes' : 'No'}${additionalContext}

## Environment

The following environment variables have been configured in ${config.metadata.language === 'javascript' ? '.env.local' : '.env'}:
${envVarList}

${baseContent ? `## General Guidelines\n\n${baseContent}\n\n` : ''}## Integration Instructions

${refContent}
${config.prompts.integrationAddendum ? `\n${config.prompts.integrationAddendum}\n` : ''}
${
  baseContent && !setupContent
    ? `The references above link to workos-authkit-setup.md. It covers dashboard configuration, which this installer handles itself, and browser checks, which you can't run here, so you don't need to read it.

`
    : ''
}${
    setupContent
      ? `## Required Application Setup and Verification

${setupContent}

## Installer execution boundary

The setup reference above is already included in this prompt. Do not read a relative workos-authkit-setup.md from the app directory.
Don't install another CLI or use SDK scripts to change WorkOS settings or authenticate to the dashboard. Implement and validate the app code only.

Create a dedicated /sign-in GET route in the App Router using getSignInUrl() from @workos-inc/authkit-nextjs and redirect(await getSignInUrl()) from next/navigation. Keep the OAuth callback using handleAuth() separate. The Initiate login URI is the app origin plus /sign-in, NEVER the callback URI. Read existing files before editing; do not replace an unrelated existing sign-in flow. If a page already serves /sign-in (including inside route groups), stop: this installer cannot place a route handler alongside that page. Never delete the page or create a conflicting route. Keep /sign-in public and follow the SDK README for PKCE cookie handling.
Do not claim the full integration or browser flows are verified. Report code implementation separately from application configuration and browser testing.
`
      : ''
  }

${signInSection}Report your progress using [STATUS] prefixes.

Begin integration now.`;
}

function buildCompletionSummary(config: FrameworkConfig, changes: string[], nextSteps: string[]): string {
  const lines: string[] = ['Successfully installed WorkOS AuthKit!', ''];

  if (changes.length > 0) {
    lines.push('What the agent did:');
    for (const change of changes) lines.push(`• ${change}`);
    lines.push('');
  }

  if (nextSteps.length > 0) {
    lines.push('Next steps:');
    for (const step of nextSteps) lines.push(`• ${step}`);
    lines.push('');
  }

  lines.push(
    `Learn more: ${config.metadata.docsUrl}`,
    '',
    'Note: This installer uses an LLM agent to analyze and modify your project. Please review the changes made.',
  );

  return lines.join('\n');
}
