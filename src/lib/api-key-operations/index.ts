/**
 * API-key execution for environment-scoped resource commands.
 *
 * `executeDashboardOperation()` routes here when the invocation runs with an
 * API key (see `resource-auth.ts`). Each catalog operation that has a WorkOS
 * REST equivalent has an adapter that returns the dashboard operation's data
 * shape, so command handlers and their `--json` shapers don't change. An
 * operation with no REST equivalent exits with a structured
 * `api_key_unsupported` error naming what's missing; nothing is faked.
 *
 * User-facing copy here follows the no-internal-terms rule enforced by
 * `no-graphql-leak.spec.ts`.
 */

import { createApiErrorHandler } from '../api-error-handler.js';
import { CliExit } from '../../utils/cli-exit.js';
import { exitWithError } from '../../utils/output.js';
import { WorkOSApiError } from '../workos-api.js';
import { type ApiKeyContext, type ApiKeyOperation, type Variables, exitApiKeyUnsupported } from './context.js';
import { organizationOperations } from './organizations.js';
import { userOperations } from './users.js';
import { membershipOperations } from './memberships.js';
import { rbacOperations } from './rbac.js';
import { platformOperations } from './platform.js';
import { appConfigOperations } from './app-config.js';

const OPERATIONS: Record<string, ApiKeyOperation> = {
  ...organizationOperations,
  ...userOperations,
  ...membershipOperations,
  ...rbacOperations,
  ...platformOperations,
  ...appConfigOperations,
};

/**
 * Operations the WorkOS REST API can't serve, keyed by catalog operation name,
 * with what's missing in user-facing terms.
 */
export const API_KEY_UNSUPPORTED: Record<string, string> = {
  environmentAppBranding: 'AuthKit branding images have no WorkOS API endpoint',
  updateAppBranding: 'AuthKit branding images have no WorkOS API endpoint',
};

/** What's missing for an operation the API key can't run, in user-facing terms. */
export function apiKeyUnsupportedReason(opName: string): string {
  return API_KEY_UNSUPPORTED[opName] ?? 'this action has no WorkOS API endpoint';
}

const handleApiError = createApiErrorHandler('WorkOS API');

/**
 * Run one catalog operation against the REST API with an API key, returning
 * the dashboard operation's data shape. Exits with a structured error on any
 * failure; never returns on error.
 */
export async function executeApiKeyOperation<T>(
  opName: string,
  variables: Variables | undefined,
  ctx: ApiKeyContext,
): Promise<T> {
  const operation = OPERATIONS[opName];
  if (!operation) exitApiKeyUnsupported(apiKeyUnsupportedReason(opName));
  return withApiKey(ctx, (context) => operation(variables ?? {}, context) as Promise<T>);
}

function redactDetails(value: unknown, redact: ApiKeyContext['redact']): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((entry) => redactDetails(entry, redact));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key), redactDetails(entry, redact)]));
  }
  return value;
}

/**
 * Run REST calls with an API key under the same structured-error contract as
 * {@link executeApiKeyOperation}. For the few commands whose REST semantics
 * differ enough that they call REST directly (flag targets, homepage URL).
 */
export async function withApiKey<T>(ctx: ApiKeyContext, run: (ctx: ApiKeyContext) => Promise<T>): Promise<T> {
  try {
    return await run(ctx);
  } catch (error) {
    // An adapter's own structured exit is already reported.
    if (error instanceof CliExit) throw error;
    // Proxies can echo request headers in messages and nested validation details.
    if (error instanceof WorkOSApiError) {
      const message = ctx.redact(error.message);
      const code = typeof error.code === 'string' ? ctx.redact(error.code) : undefined;
      if (error.statusCode === 404) {
        exitWithError({
          code: 'not_found',
          message: message || 'Not found.',
          apiContext: { status: 404, code: code ?? 'not_found' },
        });
      }
      const details = redactDetails(error.errors, ctx.redact) as WorkOSApiError['errors'];
      return handleApiError(new WorkOSApiError(message, error.statusCode, code, details));
    }
    return handleApiError(new Error(ctx.redact(error instanceof Error ? error.message : String(error))));
  }
}

export { exitApiKeyUnsupported, apiKeyUnsupportedMessage } from './context.js';
export { changeFlagTarget } from './platform.js';
export { getInvitation } from './memberships.js';
export { getOrganizationDomain } from './organizations.js';
export { changeRolePermission } from './rbac.js';
export { addConfigEntry, setHomepageUrl } from './app-config.js';
