/** AuthKit list setters add missing entries before removing obsolete ones. */
import {
  type ApiKeyContext,
  type ApiKeyOperation,
  type Variables,
  encode,
  exitApiKeyUnsupported,
  listAll,
  listEnvelope,
  num,
  restOrder,
  str,
} from './context.js';
import { WorkOSApiError, type WorkOSListResponse } from '../workos-api.js';
import { exitWithError } from '../../utils/output.js';

const REDIRECT = '/user_management/redirect_uris';
const LOGOUT = '/user_management/logout_uris';
const CORS = '/user_management/cors_origins';

interface RestUri {
  id: string;
  uri: string;
  default: boolean;
}

interface RestCorsOrigin {
  id: string;
  origin: string;
}

type UriInput = { uri: string; isDefault?: boolean };

function uriNode(uri: RestUri) {
  return { id: uri.id, uri: uri.uri, isDefault: uri.default };
}

function refuseDryRun(dryRun: unknown): void {
  if (dryRun) exitApiKeyUnsupported('--dry-run has no validate-only equivalent in the WorkOS API');
}

/** Native additive writes leave concurrent edits alone. Returns whether the entry already existed. */
export async function addConfigEntry(ctx: ApiKeyContext, body: { uri: string } | { origin: string }): Promise<boolean> {
  try {
    await ctx.request({ method: 'POST', path: 'uri' in body ? REDIRECT : CORS, body });
    return false;
  } catch (error) {
    if (error instanceof WorkOSApiError) {
      if (error.statusCode === 409) return true;
      if (
        error.statusCode === 422 &&
        (error.code === 'cors_origin_already_exists' || /already exists\.?$/i.test(error.message))
      ) {
        return true;
      }
    }
    throw error;
  }
}

async function listUris(ctx: ApiKeyContext, path: string, variables: Variables) {
  const page = await ctx.request<WorkOSListResponse<RestUri>>({
    method: 'GET',
    path,
    params: {
      limit: num(variables.limit) ?? 100,
      before: str(variables.before),
      after: str(variables.after),
      order: restOrder(),
    },
  });
  return listEnvelope(page.data.map(uriNode), page.list_metadata);
}

/** Check the whole replacement before the first write. WorkOS also permits
 * wildcard ports on loopback redirect and logout URIs. */
function validateUrls(values: Set<string>, path: typeof REDIRECT | typeof LOGOUT | typeof CORS): void {
  for (const value of values) {
    if (path !== CORS) {
      if (!/\s/.test(value) && URL.parse(value.replace(/:\*(?=[/?#]|$)/, ':80')) !== null) continue;
      exitWithError({
        code: path === REDIRECT ? 'invalid_redirect_uri' : 'invalid_logout_uri',
        message: 'Each --uri must be a valid URI without whitespace.',
      });
    }
    const parsed = /^https?:\/\//i.test(value) ? URL.parse(value) : null;
    if (!parsed || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      exitWithError({
        code: 'invalid_web_origin',
        message: 'Each --origin must be an HTTP or HTTPS origin without a path, query, or fragment.',
      });
    }
  }
}

async function setUris(ctx: ApiKeyContext, path: typeof REDIRECT | typeof LOGOUT, entries: UriInput[]) {
  const desired = new Set(entries.map((entry) => entry.uri));
  validateUrls(desired, path);
  const requested = entries.find((entry) => entry.isDefault)?.uri;
  const current = await listAll<RestUri>(ctx, path);
  const byUri = new Map(current.map((entry) => [entry.uri, entry]));
  const previous = current.find((entry) => entry.default);
  const retainedDefault = previous && desired.has(previous.uri) ? previous.uri : undefined;

  if (path === LOGOUT && requested) {
    // No PATCH for logout URIs. The first created becomes default; deleting
    // the default promotes the oldest remaining URI (listAll is newest first).
    const promoted = retainedDefault ?? [...current].reverse().find((entry) => desired.has(entry.uri))?.uri;
    if (promoted && promoted !== requested) {
      exitApiKeyUnsupported(
        'another existing logout URI would be the default, and the WorkOS API cannot reassign the default logout URI',
      );
    }
  }

  // Create the requested default first, including for an empty application.
  const ordered = requested ? new Set([requested, ...desired]) : desired;
  for (const uri of ordered) {
    if (byUri.has(uri)) continue;
    const created = await ctx.request<RestUri>({ method: 'POST', path, body: { uri } });
    byUri.set(uri, created);
  }

  // The API refuses to delete a default redirect URI. When replacing it
  // without an explicit default, promote the first requested URI.
  const target = requested ?? retainedDefault ?? entries[0].uri;
  const next = byUri.get(target);
  if (path === REDIRECT && next && !next.default) {
    await ctx.request({ method: 'PATCH', path: `${path}/${encode(next.id)}`, body: { default: true } });
  }
  for (const entry of current) {
    if (!desired.has(entry.uri)) await ctx.request({ method: 'DELETE', path: `${path}/${encode(entry.id)}` });
  }
  const saved = await listAll<RestUri>(ctx, path);
  if (requested && !saved.some((entry) => entry.uri === requested && entry.default)) {
    exitWithError({ code: 'unexpected_result', message: `The default URI was not set to "${requested}".` });
  }
  return saved.map(uriNode);
}

export const appConfigOperations: Record<string, ApiKeyOperation> = {
  async redirectUris(variables, ctx) {
    return { redirectUris: await listUris(ctx, REDIRECT, variables) };
  },

  async setRedirectUris(variables, ctx) {
    const input = variables.input as { redirectUris: UriInput[]; dryRun?: boolean };
    refuseDryRun(input.dryRun);
    const redirectUris = await setUris(ctx, REDIRECT, input.redirectUris);
    return { setRedirectUris: { __typename: 'RedirectUrisSet', redirectUris } };
  },

  async logoutUris(variables, ctx) {
    return { logoutUris: await listUris(ctx, LOGOUT, variables) };
  },

  async setLogoutUris(variables, ctx) {
    const input = variables.input as { logoutUris: UriInput[]; dryRun?: boolean };
    refuseDryRun(input.dryRun);
    const logoutUris = await setUris(ctx, LOGOUT, input.logoutUris);
    return { setLogoutUris: { __typename: 'LogoutUrisSet', logoutUris } };
  },

  async corsConfig(_variables, ctx) {
    const origins = await listAll<RestCorsOrigin>(ctx, CORS);
    return { webOrigins: { webOrigins: { origins: origins.map((origin) => origin.origin) } } };
  },

  async updateCorsConfig(variables, ctx) {
    refuseDryRun(variables.dryRun);
    const desired = new Set(variables.origins as string[]);
    validateUrls(desired, CORS);
    const current = await listAll<RestCorsOrigin>(ctx, CORS);
    const existing = new Set(current.map((entry) => entry.origin));
    for (const origin of desired) {
      if (!existing.has(origin)) await ctx.request({ method: 'POST', path: CORS, body: { origin } });
    }
    for (const entry of current) {
      if (!desired.has(entry.origin)) await ctx.request({ method: 'DELETE', path: `${CORS}/${encode(entry.id)}` });
    }
    const saved = await listAll<RestCorsOrigin>(ctx, CORS);
    return { setWebOrigins: { __typename: 'WebOriginsSet', origins: saved.map((entry) => entry.origin) } };
  },
};

export async function setHomepageUrl(ctx: ApiKeyContext, url: string): Promise<void> {
  await ctx.request({ method: 'PUT', path: '/user_management/app_homepage_url', body: { url } });
}
