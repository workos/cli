/**
 * Which credential an environment-scoped resource command (`organization`,
 * `user`, `role`, …) runs with: the dashboard session, or an API key.
 *
 * Precedence (first match wins):
 * 1. `--api-key` flag
 * 2. `WORKOS_API_KEY`
 * 3. the active profile's stored key, but ONLY when that profile is an
 *    unclaimed environment (a dashboard session can't reach an unclaimed
 *    environment, so its key is the only credential that works there)
 * 4. otherwise the existing dashboard-session path, unchanged
 *
 * A claimed profile's stored key never switches the path. Explicit keys
 * never inherit an unrelated profile's endpoint.
 *
 * Team-scoped account-plane commands (`team`, `project`, `environment`,
 * `whoami`) don't consult this module: they have no API-key equivalent.
 */

import { getActiveEnvironment, isUnclaimedEnvironment } from './config-store.js';
import { exitWithError } from '../utils/output.js';
import { resolveResourceApiBaseUrl } from './api-key.js';
import type { ApiKeyContext } from './api-key-operations/context.js';

export type ApiKeySource = 'flag' | 'env' | 'unclaimed-profile';

/**
 * Stand-in target for the API-key path, where the key itself selects the
 * environment and no dashboard environment ID is known. Internal only: it
 * keys per-environment state inside one invocation (feature-flag state) and
 * is never sent anywhere.
 */
export const API_KEY_ENVIRONMENT_ID = 'environment_of_api_key';

export interface ApiKeyAuth {
  kind: 'api-key';
  apiKey: string;
  baseUrl: string;
  source: ApiKeySource;
}

/**
 * The credential an operation runs with: a dashboard bearer token (string, the
 * long-standing shape every call site already passes) or an API key.
 */
export type OperationAuth = string | ApiKeyContext;

export function isApiKeyAuth(auth: OperationAuth): auth is ApiKeyContext {
  return typeof auth !== 'string';
}

let apiKeyFlag: string | undefined;

/**
 * Record the `--api-key` flag for this invocation. Set from a command-group
 * middleware in bin.ts, so every subcommand handler picks it up without
 * threading the value through each options object.
 */
export function setResourceApiKeyFlag(value: unknown): void {
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
    exitWithError({ code: 'invalid_argument', message: 'Pass --api-key exactly once with a non-empty value.' });
  }
  apiKeyFlag = value?.trim();
}

export function hasResourceApiKeyFlag(): boolean {
  return apiKeyFlag !== undefined;
}

/**
 * The API key this invocation should use, or `null` to stay on the dashboard
 * session path. See the module comment for the precedence rule.
 */
export function resolveResourceApiKey(): ApiKeyAuth | null {
  const explicit = apiKeyFlag || process.env.WORKOS_API_KEY;
  if (explicit) {
    return {
      kind: 'api-key',
      apiKey: explicit,
      source: apiKeyFlag ? 'flag' : 'env',
      baseUrl: resolveResourceApiBaseUrl(),
    };
  }
  const active = getActiveEnvironment();
  if (!active?.apiKey || !isUnclaimedEnvironment(active)) return null;
  return {
    kind: 'api-key',
    apiKey: active.apiKey,
    source: 'unclaimed-profile',
    baseUrl: resolveResourceApiBaseUrl(active.endpoint),
  };
}
