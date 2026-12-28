/**
 * API-key adapters for `workos role` and `workos permission`, backed by
 * `/authorization/roles`, `/authorization/organizations/{id}/roles` and
 * `/authorization/permissions`.
 *
 * The dashboard mutations are ID-keyed; REST is slug-keyed. Resolve IDs
 * within this invocation only. For single grants and organization role
 * revocations, REST can mutate the permission directly.
 */

import { WorkOSApiError } from '../workos-api.js';
import {
  type ApiKeyContext,
  type ApiKeyOperation,
  encode,
  listAll,
  NOT_FOUND,
  orNotFound,
  readOrNull,
  requireBody,
} from './context.js';
import { exitWithError } from '../../utils/output.js';
import { formatWorkOSCommand } from '../../utils/command-invocation.js';
import type { RestRole } from './lookups.js';

interface RestPermission {
  object?: 'permission';
  id: string;
  slug: string;
  name: string;
  description?: string | null;
  system?: boolean;
  resource_type_slug?: string;
  created_at?: string;
  updated_at?: string;
}

export type RoleRef = { slug: string; organizationId?: string };

/** REST `EnvironmentRole`/`OrganizationRole` → the dashboard's `Environment`/`Organization`. */
function roleType(type: string | undefined): string | null {
  if (!type) return null;
  return type.endsWith('Role') ? type.slice(0, -'Role'.length) : type;
}

function roleNode(role: RestRole) {
  return {
    id: role.id,
    name: role.name,
    slug: role.slug,
    description: role.description ?? null,
    state: null,
    type: roleType(role.type),
    permissions: (role.permissions ?? []).map((slug) => ({ id: null, slug })),
    createdAt: role.created_at ?? null,
    updatedAt: role.updated_at ?? null,
  };
}

function rememberRoles(ctx: ApiKeyContext, roles: RestRole[], organizationId?: string): RestRole[] {
  for (const role of roles) {
    const custom = organizationId !== undefined && roleType(role.type) === 'Organization';
    ctx.roleRefs.set(role.id, { slug: role.slug, ...(custom ? { organizationId } : {}) });
  }
  return roles;
}

function permissionNode(permission: RestPermission) {
  return {
    id: permission.id,
    name: permission.name,
    slug: permission.slug,
    description: permission.description ?? null,
    system: permission.system ?? false,
    createdAt: permission.created_at ?? null,
    updatedAt: permission.updated_at ?? null,
  };
}

function sameSlugs(actual: string[], expected: string[]): boolean {
  const want = new Set(expected);
  const got = new Set(actual);
  return got.size === want.size && [...got].every((slug) => want.has(slug));
}

function rolePath(ref: RoleRef): string {
  return ref.organizationId
    ? `/authorization/organizations/${encode(ref.organizationId)}/roles/${encode(ref.slug)}`
    : `/authorization/roles/${encode(ref.slug)}`;
}

function isConflict(error: unknown): boolean {
  return (
    error instanceof WorkOSApiError &&
    (error.statusCode === 409 || (typeof error.code === 'string' && error.code.includes('already_exists')))
  );
}

async function readRole(ctx: ApiKeyContext, ref: RoleRef): Promise<RestRole | null> {
  return readOrNull(ctx.request<RestRole>({ method: 'GET', path: rolePath(ref) }));
}

/** Single grants and organization revocations never replace other permissions. */
export async function changeRolePermission(
  ctx: ApiKeyContext,
  ref: RoleRef,
  permission: string,
  action: 'add' | 'remove',
) {
  const path = `${rolePath(ref)}/permissions`;
  const changed = await ctx.request<RestRole | null>(
    action === 'add'
      ? { method: 'POST', path, body: { slug: permission } }
      : { method: 'DELETE', path: `${path}/${encode(permission)}` },
  );
  const role = changed ?? (await readRole(ctx, ref));
  if (!role) exitWithError({ code: 'not_found', message: `Role "${ref.slug}" was not found.` });
  return roleNode(role);
}

export const rbacOperations: Record<string, ApiKeyOperation> = {
  async roles(_variables, ctx) {
    const result = await ctx.request<{ data: RestRole[] }>({ method: 'GET', path: '/authorization/roles' });
    return { rolesForEnvironment: { roles: rememberRoles(ctx, requireBody(result).data).map(roleNode) } };
  },

  async rolesForOrganization(variables, ctx) {
    const organizationId = String(variables.organizationId);
    const result = await readOrNull(
      ctx.request<{ data: RestRole[] }>({
        method: 'GET',
        path: `/authorization/organizations/${encode(organizationId)}/roles`,
      }),
    );
    if (!result) return { rolesForOrganization: null };
    return { rolesForOrganization: { roles: rememberRoles(ctx, result.data ?? [], organizationId).map(roleNode) } };
  },

  async createRole(variables, ctx) {
    const input = (variables.input ?? {}) as {
      slug?: string;
      name?: string;
      description?: string;
      organizationId?: string;
    };
    const path = input.organizationId
      ? `/authorization/organizations/${encode(input.organizationId)}/roles`
      : '/authorization/roles';
    try {
      const role = await ctx.request<RestRole>({
        method: 'POST',
        path,
        body: {
          slug: input.slug,
          name: input.name,
          ...(input.description !== undefined ? { description: input.description } : {}),
        },
      });
      return { createRole: { __typename: 'RoleCreated', role: roleNode(role) } };
    } catch (error) {
      if (isConflict(error)) return { createRole: { __typename: 'RoleAlreadyExists', slug: input.slug } };
      throw error;
    }
  },

  async updateRole(variables, ctx) {
    const input = (variables.input ?? {}) as {
      roleId?: string;
      name?: string;
      description?: string;
      permissions?: string[];
    };
    const ref = input.roleId ? ctx.roleRefs.get(input.roleId) : undefined;
    const notFound = { updateRole: { __typename: 'RoleNotFound', roleId: input.roleId } };
    if (!ref) return notFound;

    let role: RestRole | null = null;
    if (input.name !== undefined || input.description !== undefined) {
      const patched = await orNotFound(
        ctx.request<RestRole>({
          method: 'PATCH',
          path: rolePath(ref),
          body: { name: input.name, description: input.description },
        }),
      );
      if (patched === NOT_FOUND) return notFound;
      role = patched;
    }
    if (input.permissions) {
      const replaced = await orNotFound(
        ctx.request<RestRole>({
          method: 'PUT',
          path: `${rolePath(ref)}/permissions`,
          body: { permissions: input.permissions },
        }),
      );
      // A 404 here means nothing changed: never fall back to the old role.
      if (replaced === NOT_FOUND) return notFound;
      role = replaced;
    }
    // An empty 2xx body: read back what the server now holds.
    role ??= await readRole(ctx, ref);
    if (!role) return notFound;
    // A successful replacement must contain exactly the requested slugs.
    if (input.permissions && !sameSlugs(role.permissions ?? [], input.permissions)) {
      exitWithError({
        code: 'unexpected_result',
        message:
          `The permissions on role "${ref.slug}" did not change as requested. ` +
          `Run \`${formatWorkOSCommand(`role get ${ref.slug}${ref.organizationId ? ` --org ${ref.organizationId}` : ''}`)}\` ` +
          'to see what it holds now.',
      });
    }
    return { updateRole: { __typename: 'RoleUpdated', role: roleNode(role) } };
  },

  async deleteRole(variables, ctx) {
    const { roleId } = (variables.input ?? {}) as { roleId?: string };
    const ref = roleId ? ctx.roleRefs.get(roleId) : undefined;
    const deleted = ref && (await orNotFound(ctx.request({ method: 'DELETE', path: rolePath(ref) }))) !== NOT_FOUND;
    return { deleteRole: deleted ? { __typename: 'RoleDeleted' } : { __typename: 'RoleNotFound', roleId } };
  },

  // --- permission ---------------------------------------------------------------

  async permissions(_variables, ctx) {
    // The dashboard returns the environment's whole permission set; REST pages it.
    const permissions = await listAll<RestPermission>(ctx, '/authorization/permissions');
    for (const permission of permissions) ctx.permissionSlugs.set(permission.id, permission.slug);
    return { permissionsForEnvironment: { permissions: permissions.map(permissionNode) } };
  },

  async createPermission(variables, ctx) {
    const input = (variables.input ?? {}) as { slug?: string; name?: string; description?: string };
    try {
      const permission = await ctx.request<RestPermission>({
        method: 'POST',
        path: '/authorization/permissions',
        body: {
          slug: input.slug,
          name: input.name,
          ...(input.description !== undefined ? { description: input.description } : {}),
        },
      });
      return { createPermission: { __typename: 'PermissionCreated', permission: permissionNode(permission) } };
    } catch (error) {
      if (isConflict(error)) return { createPermission: { __typename: 'PermissionAlreadyExists', slug: input.slug } };
      throw error;
    }
  },

  async updatePermission(variables, ctx) {
    const input = (variables.input ?? {}) as { permissionId?: string; name?: string; description?: string };
    const slug = input.permissionId ? ctx.permissionSlugs.get(input.permissionId) : undefined;
    const notFound = { updatePermission: { __typename: 'PermissionNotFound', permissionId: input.permissionId } };
    if (!slug) return notFound;
    const path = `/authorization/permissions/${encode(slug)}`;
    const updated = await orNotFound(
      ctx.request<RestPermission | null>({
        method: 'PATCH',
        path,
        body: { name: input.name, description: input.description },
      }),
    );
    if (updated === NOT_FOUND) return notFound;
    const permission = updated ?? requireBody(await ctx.request<RestPermission>({ method: 'GET', path }));
    return { updatePermission: { __typename: 'PermissionUpdated', permission: permissionNode(permission) } };
  },

  async deletePermission(variables, ctx) {
    const { permissionId } = (variables.input ?? {}) as { permissionId?: string };
    const slug = permissionId ? ctx.permissionSlugs.get(permissionId) : undefined;
    const deleted =
      slug &&
      (await orNotFound(ctx.request({ method: 'DELETE', path: `/authorization/permissions/${encode(slug)}` }))) !==
        NOT_FOUND;
    return {
      deletePermission: deleted
        ? { __typename: 'PermissionDeleted', permissionId }
        : { __typename: 'PermissionNotFound', permissionId },
    };
  },
};
