import type { Issue, DoctorReport } from './types.js';
import { getInstallHint, languageToSdkLanguage } from './checks/language.js';
import { isNextjsPagesAuthKitReact } from './checks/framework.js';
import { formatWorkOSCommand } from '../utils/command-invocation.js';

export const ISSUE_DEFINITIONS = {
  MISSING_API_KEY: {
    severity: 'error' as const,
    message: 'WORKOS_API_KEY environment variable not set',
    remediation: 'Set WORKOS_API_KEY in your .env.local file',
    docsUrl: 'https://dashboard.workos.com/api-keys',
  },
  MISSING_CLIENT_ID: {
    severity: 'error' as const,
    message: 'WORKOS_CLIENT_ID environment variable not set',
    remediation: 'Set WORKOS_CLIENT_ID in your .env.local file',
    docsUrl: 'https://dashboard.workos.com/configuration',
  },
  SDK_OUTDATED: {
    severity: 'warning' as const,
    message: 'SDK version is outdated',
    // remediation generated dynamically
  },
  COOKIE_DOMAIN_NOT_SET: {
    severity: 'warning' as const,
    message: 'Cookie domain not explicitly set',
    remediation: 'Consider setting WORKOS_COOKIE_DOMAIN for cross-subdomain auth',
    // docsUrl is per-SDK, see COOKIE_DOMAIN_DOCS
  },
  NO_SDK_FOUND: {
    severity: 'error' as const,
    message: 'No WorkOS SDK found in dependencies',
    remediation: 'Install a WorkOS SDK: npm install @workos-inc/authkit-nextjs',
    docsUrl: 'https://workos.com/docs',
  },
  API_UNREACHABLE: {
    severity: 'warning' as const,
    message: 'Cannot reach WorkOS API',
    // remediation generated dynamically based on error
  },
  REDIRECT_URI_MISMATCH: {
    severity: 'warning' as const,
    message: 'Redirect URI not found in dashboard configuration',
    docsUrl: 'https://workos.com/docs/authkit/redirect-uri',
  },
  PROD_API_CALL_BLOCKED: {
    severity: 'warning' as const,
    message: 'Dashboard settings not fetched (production API key)',
    remediation: 'Use a staging API key to fetch dashboard settings',
  },
  INVALID_API_KEY: {
    severity: 'error' as const,
    message: 'API key is invalid or expired',
    remediation: 'Check your WORKOS_API_KEY in the WorkOS dashboard',
    docsUrl: 'https://dashboard.workos.com/api-keys',
  },
  CLIENT_ID_MISMATCH: {
    severity: 'error' as const,
    message: 'Client ID does not match the API key environment',
    remediation: 'Ensure WORKOS_CLIENT_ID matches the environment for your API key',
    docsUrl: 'https://dashboard.workos.com/configuration',
  },
  HOST_EXECUTION_UNTRUSTED: {
    severity: 'warning' as const,
    message: 'Host-only WorkOS state may be unavailable in this shell',
    remediation:
      'Agent/CI host execution is untrusted. Re-run this command on the host shell before trusting auth, config, or API failures.',
  },
};

// The Next.js Pages Router setup reads its client ID in the browser, under the NEXT_PUBLIC_ name.
const MISSING_BROWSER_CLIENT_ID = {
  ...ISSUE_DEFINITIONS.MISSING_CLIENT_ID,
  message: 'NEXT_PUBLIC_WORKOS_CLIENT_ID environment variable not set',
  remediation: 'Set NEXT_PUBLIC_WORKOS_CLIENT_ID in your .env.local file',
};

// Only these AuthKit SDKs read WORKOS_COOKIE_DOMAIN; the others ignore it.
const COOKIE_DOMAIN_DOCS: Record<string, string> = {
  '@workos-inc/authkit-nextjs': 'https://workos.com/docs/sdks/authkit-nextjs#readme-optional-configuration',
  '@workos/authkit-tanstack-react-start':
    'https://workos.com/docs/sdks/authkit-tanstack-start#readme-optional-configuration',
};

export function detectIssues(report: Omit<DoctorReport, 'issues' | 'summary'>): Issue[] {
  const issues: Issue[] = [];

  // SDK issues
  if (!report.sdk.name) {
    const lang = languageToSdkLanguage(report.language.name);
    const hint = getInstallHint(lang);
    issues.push({
      code: 'NO_SDK_FOUND',
      severity: 'error',
      message: 'No WorkOS SDK found in dependencies',
      remediation: `Install a WorkOS SDK: ${hint}`,
      docsUrl: 'https://workos.com/docs',
    });
  } else if (report.sdk.outdated && report.sdk.version && report.sdk.latest) {
    issues.push({
      code: 'SDK_OUTDATED',
      severity: 'warning',
      message: `SDK version outdated (${report.sdk.version} → ${report.sdk.latest})`,
      remediation: `Run: ${getUpdateCommand(report.runtime.packageManager, report.sdk.name)}`,
      details: { installed: report.sdk.version, latest: report.sdk.latest },
    });
  }

  // Environment issues. A browser-only app has no server, so it needs no API key.
  const browserOnly = isNextjsPagesAuthKitReact(report.framework);
  if (!report.environment.apiKeyConfigured && !browserOnly) {
    issues.push({ code: 'MISSING_API_KEY', ...ISSUE_DEFINITIONS.MISSING_API_KEY });
  }

  if (!report.environment.clientId) {
    const definition = browserOnly ? MISSING_BROWSER_CLIENT_ID : ISSUE_DEFINITIONS.MISSING_CLIENT_ID;
    issues.push({ code: 'MISSING_CLIENT_ID', ...definition });
  }

  const cookieDomainDocs = report.sdk.name ? COOKIE_DOMAIN_DOCS[report.sdk.name] : undefined;
  if (cookieDomainDocs && !report.environment.cookieDomain) {
    issues.push({
      code: 'COOKIE_DOMAIN_NOT_SET',
      ...ISSUE_DEFINITIONS.COOKIE_DOMAIN_NOT_SET,
      docsUrl: cookieDomainDocs,
    });
  }

  if (!report.hostExecution.ok) {
    issues.push({
      code: 'HOST_EXECUTION_UNTRUSTED',
      ...ISSUE_DEFINITIONS.HOST_EXECUTION_UNTRUSTED,
      details: { failures: report.hostExecution.failures },
    });
  }

  // Connectivity issues
  if (!report.connectivity.apiReachable && !report.connectivity.error?.includes('Skipped')) {
    issues.push({
      code: 'API_UNREACHABLE',
      severity: 'warning',
      message: `Cannot reach WorkOS API: ${report.connectivity.error}`,
      remediation: 'Check your network connection and firewall settings',
    });
  }

  // Note: Redirect URI mismatch detection disabled - WorkOS API doesn't expose
  // a public endpoint to list configured redirect URIs for verification

  // Production key warning (no dashboard data)
  if (report.environment.apiKeyType === 'production' && !report.dashboardSettings) {
    issues.push({
      code: 'PROD_API_CALL_BLOCKED',
      ...ISSUE_DEFINITIONS.PROD_API_CALL_BLOCKED,
    });
  }

  // Credential validation issues
  if (report.credentialValidation) {
    if (!report.credentialValidation.valid) {
      issues.push({
        code: 'INVALID_API_KEY',
        ...ISSUE_DEFINITIONS.INVALID_API_KEY,
        details: { error: report.credentialValidation.error },
      });
    } else if (!report.credentialValidation.clientIdMatch) {
      issues.push({
        code: 'CLIENT_ID_MISMATCH',
        ...ISSUE_DEFINITIONS.CLIENT_ID_MISMATCH,
        details: { error: report.credentialValidation.error },
      });
    }
  }

  // Auth pattern findings — map directly to issues
  if (report.authPatterns) {
    for (const finding of report.authPatterns.findings) {
      issues.push({
        code: finding.code,
        severity: finding.severity,
        message: finding.message,
        remediation: finding.remediation,
        docsUrl: finding.docsUrl,
      });
    }
  }

  // Skill freshness — warn when agent-installed skills trail the bundled version.
  // Surfaced so users know their coding agent is using older WorkOS guidance.
  if (report.skills?.bundledVersion) {
    const stale = report.skills.agents.filter((a) => a.stale);
    if (stale.length > 0) {
      const agentList = stale.map((a) => `${a.agent} (${a.installedVersion ?? 'unknown'})`).join(', ');
      issues.push({
        code: 'SKILLS_OUTDATED',
        severity: 'warning',
        message: `WorkOS skills outdated for ${agentList} — bundled: ${report.skills.bundledVersion}`,
        remediation: `Run: ${formatWorkOSCommand('skills install')}`,
        details: { bundledVersion: report.skills.bundledVersion, stale: stale.map((a) => a.agent) },
      });
    }
  }

  // MCP server URL drift — warn ONLY when a configured entry points at an
  // unexpected URL. Absent MCP is never an issue: the user may have declined
  // the offer, and doctor reports state without judging. Authentication remains
  // client-managed and is not inferred from configuration presence.
  if (report.mcp) {
    const misconfigured = report.mcp.agents.filter((a) => a.misconfigured);
    if (misconfigured.length > 0) {
      const agentList = misconfigured.map((a) => a.agent).join(', ');
      issues.push({
        code: 'MCP_MISCONFIGURED',
        severity: 'warning',
        message: `WorkOS MCP server configured with an unexpected URL for ${agentList} — expected ${report.mcp.serverUrl}`,
        remediation: `Run: ${formatWorkOSCommand('mcp install')}`,
        details: { agents: misconfigured.map((a) => a.agent), expectedUrl: report.mcp.serverUrl },
      });
    }
  }

  return issues;
}

function getUpdateCommand(packageManager: string | null, sdkName: string): string {
  switch (packageManager) {
    case 'pnpm':
      return `pnpm update ${sdkName}`;
    case 'Yarn V1':
    case 'Yarn V2/3/4':
      return `yarn upgrade ${sdkName}`;
    case 'Bun':
      return `bun update ${sdkName}`;
    default:
      return `npm update ${sdkName}`;
  }
}
