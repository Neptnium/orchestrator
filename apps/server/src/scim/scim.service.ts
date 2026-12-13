import { Inject, Injectable } from '@nestjs/common';
import { emailDomain, type AuditAction, type Me, type OrganizationRole } from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import {
  ANONYMOUS_ACTOR,
  repeatableRefusal,
  SYSTEM_ACTOR,
  userActor,
  type AuditOrigin,
} from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { hashToken, randomToken, SCIM_TOKEN_PREFIX } from '../common/crypto.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import type { ScimGroupsTable, ScimSettingsTable } from '../db/schema.js';
import { organizationActor, requireAction } from '../organizations/organization-access.js';
import { lockOrganization } from '../organizations/organizations.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import {
  SCIM_SCHEMA,
  ScimError,
  scimGroup,
  scimPatch,
  scimUser,
  type ScimGroupInput,
  type ScimListInput,
  type ScimUserInput,
} from './scim-protocol.js';

type Mappings = Selectable<ScimSettingsTable>['role_mappings'];
type GroupRow = Selectable<ScimGroupsTable>;
/** Resources exposed by the organization directory. */
export type ScimResourceKind = 'Users' | 'Groups';
type Stop = { sessionId: string; sandboxId: string };
/** An organization-scoped SCIM request and its authentication and audit context. */
export interface ScimRequestScope {
  organizationId: string;
  base: string;
  origin: AuditOrigin;
  authorization?: string;
}
type Directory = {
  tx: Tx;
  scope: ScimRequestScope;
  mappings: Mappings;
  allowedDomains: string[];
  stops: Stop[];
};
/** HTTP verbs for SCIM writes. */
export type ScimMutation = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const bearerPattern = new RegExp(`^Bearer (${SCIM_TOKEN_PREFIX}[A-Za-z0-9_-]{43})$`, 'i');
const userFields = [
  'scim_users.user_id as id',
  'scim_users.user_name',
  'scim_users.external_id',
  'scim_users.display_name',
  'scim_users.name',
  'users.email',
  'users.disabled_at',
] as const;
const rank = { viewer: 0, member: 1, admin: 2 } as const;

function directoryUsers(tx: Tx, organizationId: string) {
  return tx
    .selectFrom('scim_users')
    .innerJoin('users', 'users.id', 'scim_users.user_id')
    .where('scim_users.organization_id', '=', organizationId)
    .where('scim_users.deleted', '=', false);
}

function directoryGroups(tx: Tx, organizationId: string) {
  return tx.selectFrom('scim_groups').where('organization_id', '=', organizationId);
}

async function getUser(tx: Tx, organizationId: string, id: string) {
  const row = await directoryUsers(tx, organizationId)
    .select(userFields)
    .where('scim_users.user_id', '=', id)
    .executeTakeFirst();
  if (!row) throw new ScimError(404, 'User not found');
  return row;
}

async function getGroup(tx: Tx, organizationId: string, id: string) {
  const row = await directoryGroups(tx, organizationId)
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) throw new ScimError(404, 'Group not found');
  return row;
}

function viewUser(base: string, row: Awaited<ReturnType<typeof getUser>>) {
  return {
    schemas: [SCIM_SCHEMA.user],
    id: row.id,
    userName: row.user_name,
    ...(row.external_id === null ? {} : { externalId: row.external_id }),
    ...(row.display_name === null ? {} : { displayName: row.display_name }),
    ...(row.name === null ? {} : { name: row.name }),
    emails: [{ value: row.email, primary: true }],
    active: row.disabled_at === null,
    meta: { resourceType: 'User', location: `${base}/Users/${row.id}` },
  };
}

async function viewGroups(tx: Tx, scope: ScimRequestScope, rows: GroupRow[]) {
  if (rows.length === 0) return [];
  const memberships = await tx
    .selectFrom('scim_group_members')
    .select(['group_id', 'user_id'])
    .where('organization_id', '=', scope.organizationId)
    .where(
      'group_id',
      'in',
      rows.map((row) => row.id),
    )
    .orderBy('user_id')
    .execute();
  return rows.map((row) => ({
    schemas: [SCIM_SCHEMA.group],
    id: row.id,
    displayName: row.display_name,
    ...(row.external_id === null ? {} : { externalId: row.external_id }),
    members: memberships
      .filter((member) => member.group_id === row.id)
      .map((member) => ({
        value: member.user_id,
        $ref: `${scope.base}/Users/${member.user_id}`,
        type: 'User',
      })),
    meta: { resourceType: 'Group', location: `${scope.base}/Groups/${row.id}` },
  }));
}

function page(input: ScimListInput, totalResults: number, resources: unknown[]) {
  return {
    schemas: [SCIM_SCHEMA.list],
    totalResults,
    startIndex: input.startIndex,
    itemsPerPage: resources.length,
    Resources: resources,
  };
}

function isUnique(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

function auditAction(kind: ScimResourceKind, method: ScimMutation, active?: boolean): AuditAction {
  if (kind === 'Groups') {
    if (method === 'POST') return 'scim.group_create';
    if (method === 'DELETE') return 'scim.group_delete';
    return 'scim.group_update';
  }
  if (method === 'POST') return 'scim.user_create';
  if (method === 'DELETE') return 'scim.user_delete';
  if (active === false) return 'scim.user_deactivate';
  return 'scim.user_update';
}

/** Manages organization-scoped SCIM credentials, users, memberships and roles. */
@Injectable()
export class ScimService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /**
   * Reads the provisioning settings without access to the bearer credential.
   * @param organizationId - Organization named in the service URL.
   * @returns Credential status, group role mappings and allowed email domains.
   */
  async settings(organizationId: string) {
    const row = await this.db
      .selectFrom('scim_settings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return {
      enabled: row?.credential_hash != null,
      roleMappings: row?.role_mappings ?? [],
      allowedDomains: row?.allowed_domains ?? [],
    };
  }

  /**
   * Rotates or revokes the organization's bearer token and atomically audits the change.
   * @param scope - Directory URL, authorization and audit context.
   * @param user - Authenticated administrator.
   * @param enabled - Whether to issue a fresh credential.
   * @returns New plaintext credential or null after revocation.
   */
  async credential(scope: ScimRequestScope, user: Me, enabled: boolean) {
    const token = enabled ? SCIM_TOKEN_PREFIX + randomToken() : null;
    await this.db.transaction().execute(async (tx) => {
      await this.manage(tx, scope.organizationId, user);
      const values = { credential_hash: token === null ? null : hashToken(token) };
      await tx
        .insertInto('scim_settings')
        .values({ organization_id: scope.organizationId, ...values })
        .onConflict((conflict) => conflict.column('organization_id').doUpdateSet(values))
        .execute();
      await this.audit.recordIn(tx, {
        action: enabled ? 'scim.credential_issue' : 'scim.credential_revoke',
        actor: userActor(user),
        organizationId: scope.organizationId,
        target: { kind: 'provisioning', id: scope.organizationId },
        origin: scope.origin,
        outcome: 'success',
      });
    });
    return token;
  }

  /**
   * Replaces role mappings and recalculates the directory's active memberships.
   * @param scope - Directory URL, authorization and audit context.
   * @param user - Authenticated administrator.
   * @param mappings - New group role mappings.
   */
  async setMappings(scope: ScimRequestScope, user: Me, mappings: Mappings) {
    const { organizationId } = scope;
    await this.db.transaction().execute(async (tx) => {
      await this.manage(tx, organizationId, user);
      const data = { role_mappings: JSON.stringify(mappings) };
      await tx
        .insertInto('scim_settings')
        .values({ organization_id: organizationId, credential_hash: null, ...data })
        .onConflict((conflict) => conflict.column('organization_id').doUpdateSet(data))
        .execute();
      const users = await directoryUsers(tx, organizationId)
        .select('scim_users.user_id')
        .where('users.disabled_at', 'is', null)
        .execute();
      await this.syncRoles(
        tx,
        organizationId,
        mappings,
        users.map((row) => row.user_id),
      );
      await this.audit.recordIn(tx, {
        action: 'scim.mappings_update',
        actor: userActor(user),
        origin: scope.origin,
        organizationId,
        target: { kind: 'provisioning', id: organizationId },
        outcome: 'success',
        metadata: { mappingCount: mappings.length },
      });
    });
  }

  /**
   * Sets the email domains the directory may claim, atomically with its audit event.
   * @param scope - Directory and audit context.
   * @param user - Authenticated instance administrator.
   * @param domains - Exact email domains approved for the organization.
   */
  async setAllowedDomains(scope: ScimRequestScope, user: Me, domains: string[]) {
    requireAction({ instanceAdmin: user.admin === true, role: null }, 'instance.sso.manage');
    const { organizationId } = scope;
    await this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, organizationId);
      const values = { allowed_domains: domains };
      await tx
        .insertInto('scim_settings')
        .values({ organization_id: organizationId, credential_hash: null, ...values })
        .onConflict((conflict) => conflict.column('organization_id').doUpdateSet(values))
        .execute();
      await this.audit.recordIn(tx, {
        action: 'scim.domains_update',
        actor: userActor(user),
        origin: scope.origin,
        organizationId,
        target: { kind: 'provisioning', id: organizationId },
        outcome: 'success',
        metadata: { allowedDomains: domains },
      });
    });
  }

  /**
   * Authenticates a discovery request.
   * @param scope - Directory URL, authorization and audit context.
   * @returns SCIM service provider configuration.
   */
  async discover(scope: ScimRequestScope) {
    return this.request(scope, false, () =>
      Promise.resolve({
        schemas: [SCIM_SCHEMA.config],
        meta: {
          resourceType: 'ServiceProviderConfig',
          location: `${scope.base}/ServiceProviderConfig`,
        },
        patch: { supported: true },
        bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
        filter: { supported: true, maxResults: 200 },
        changePassword: { supported: false },
        sort: { supported: false },
        etag: { supported: false },
        authenticationSchemes: [
          {
            type: 'oauthbearertoken',
            name: 'Bearer token',
            description: 'Organization provisioning bearer credential',
            primary: true,
          },
        ],
      }),
    );
  }

  /**
   * Loads an organization-scoped page using the directory credential.
   * @param scope - Directory URL, authorization and audit context.
   * @param kind - Users or Groups collection.
   * @param input - Page bounds and optional filter.
   * @returns A SCIM ListResponse.
   */
  async list(scope: ScimRequestScope, kind: ScimResourceKind, input: ScimListInput) {
    return this.request(scope, false, async ({ tx }) => {
      const { filter, startIndex, count } = input;
      if (kind === 'Users') {
        let query = directoryUsers(tx, scope.organizationId);
        if (filter?.field === 'userName')
          query = query.where(sql`lower(scim_users.user_name)`, '=', filter.value.toLowerCase());
        if (filter?.field === 'externalId')
          query = query.where('scim_users.external_id', '=', filter.value);
        if (filter?.field === 'id') query = query.where('scim_users.user_id', '=', filter.value);
        if (filter?.field === 'emails.value') query = query.where('users.email', '=', filter.value);
        const total = await query
          .select(sql<number>`count(*)::int`.as('n'))
          .executeTakeFirstOrThrow();
        const results =
          count === 0
            ? []
            : await query
                .select(userFields)
                .orderBy('scim_users.user_id')
                .offset(startIndex - 1)
                .limit(count)
                .execute();
        return page(
          input,
          total.n,
          results.map((row) => viewUser(scope.base, row)),
        );
      }
      let query = directoryGroups(tx, scope.organizationId);
      if (filter?.field === 'displayName')
        query = query.where(sql`lower(display_name)`, '=', filter.value.toLowerCase());
      if (filter?.field === 'externalId') query = query.where('external_id', '=', filter.value);
      if (filter?.field === 'id') query = query.where('id', '=', filter.value);
      const total = await query
        .select(sql<number>`count(*)::int`.as('n'))
        .executeTakeFirstOrThrow();
      const results =
        count === 0
          ? []
          : await query
              .selectAll()
              .orderBy('id')
              .offset(startIndex - 1)
              .limit(count)
              .execute();
      return page(input, total.n, await viewGroups(tx, scope, results));
    });
  }

  /**
   * Loads one directory user or group.
   * @param scope - Directory URL, authorization and audit context.
   * @param kind - Users or Groups collection.
   * @param id - Directory resource UUID.
   * @returns The requested resource.
   */
  async get(scope: ScimRequestScope, kind: ScimResourceKind, id: string) {
    return this.request(scope, false, async ({ tx }) =>
      kind === 'Users'
        ? viewUser(scope.base, await getUser(tx, scope.organizationId, id))
        : (await viewGroups(tx, scope, [await getGroup(tx, scope.organizationId, id)]))[0],
    );
  }

  /**
   * Writes one resource and all of its access changes and audit events atomically.
   * @param scope - Directory URL, authorization and audit context.
   * @param kind - Users or Groups collection.
   * @param method - Requested SCIM write method.
   * @param id - Directory resource UUID.
   * @param body - Untrusted request body.
   * @returns The new resource representation, or undefined after deletion.
   */
  async mutate(
    scope: ScimRequestScope,
    kind: ScimResourceKind,
    method: ScimMutation,
    id: string,
    body: unknown,
  ) {
    try {
      return await this.request(scope, true, async (directory) => {
        const result =
          kind === 'Users'
            ? await this.writeUser(directory, method, id, body)
            : await this.writeGroup(directory, method, id, body);
        await this.audit.recordIn(directory.tx, {
          action: auditAction(
            kind,
            method,
            result !== undefined && 'active' in result ? result.active : undefined,
          ),
          actor: SYSTEM_ACTOR,
          target: { kind: kind === 'Users' ? 'user' : 'scim_group', id },
          origin: scope.origin,
          organizationId: scope.organizationId,
          outcome: 'success',
          metadata: { stoppedSessions: directory.stops.length },
        });
        return result;
      });
    } catch (error) {
      if (isUnique(error))
        throw new ScimError(
          409,
          'A resource with that identifier or email already exists',
          'uniqueness',
        );
      throw error;
    }
  }

  private async manage(tx: Tx, organizationId: string, user: Me) {
    await lockOrganization(tx, organizationId);
    requireAction(await organizationActor(tx, organizationId, user), 'provisioning.manage');
  }

  private async request<T>(
    scope: ScimRequestScope,
    write: boolean,
    operation: (directory: Directory) => Promise<T>,
  ): Promise<T> {
    const stops: Stop[] = [];
    const token = bearerPattern.exec(scope.authorization ?? '')?.[1];
    try {
      const result = await this.db.transaction().execute(async (tx) => {
        if (!token) throw new ScimError(401, 'Invalid provisioning credential');
        const lookup = tx
          .selectFrom('scim_settings')
          .select(['role_mappings', 'allowed_domains'])
          .where('organization_id', '=', scope.organizationId)
          .where('credential_hash', '=', hashToken(token));
        // Follow the settings update's organization-before-credential lock order.
        if (write) {
          if (!(await lookup.executeTakeFirst()))
            throw new ScimError(401, 'Invalid provisioning credential');
          const organization = await tx
            .selectFrom('organizations')
            .select('id')
            .where('id', '=', scope.organizationId)
            .forNoKeyUpdate()
            .executeTakeFirst();
          if (!organization) throw new ScimError(401, 'Invalid provisioning credential');
        }
        const settings = await (write ? lookup.forUpdate() : lookup.forShare()).executeTakeFirst();
        if (!settings) throw new ScimError(401, 'Invalid provisioning credential');
        return operation({
          tx,
          scope,
          mappings: settings.role_mappings,
          allowedDomains: settings.allowed_domains,
          stops,
        });
      });
      for (const stop of stops) this.sessions.notifyStopping(stop.sessionId, stop.sandboxId);
      return result;
    } catch (error) {
      if (error instanceof ScimError && error.status === 401) {
        await this.audit.record({
          action: 'scim.authentication_refused',
          actor: ANONYMOUS_ACTOR,
          target: { kind: 'provisioning', id: scope.organizationId },
          organizationId: scope.organizationId,
          origin: scope.origin,
          outcome: 'denied',
          dedupe: repeatableRefusal(scope.origin, 'scim', scope.organizationId),
        });
      }
      throw error;
    }
  }

  private async writeUser(directory: Directory, method: ScimMutation, id: string, body: unknown) {
    const { tx, scope, mappings } = directory;
    const { organizationId } = scope;
    const previous = method === 'POST' ? undefined : await getUser(tx, organizationId, id);
    if (method === 'DELETE') {
      await this.deactivate(directory, id);
      await tx
        .deleteFrom('scim_group_members')
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', id)
        .execute();
      await tx
        .updateTable('scim_users')
        .set({ deleted: true })
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', id)
        .execute();
      return undefined;
    }
    const before = previous === undefined ? undefined : viewUser(scope.base, previous);
    const input = scimUser(
      method === 'PATCH' && before !== undefined ? scimPatch(body, before, 'user') : body,
    );
    if (method === 'PUT' && before?.active === false && !Object.hasOwn(body as object, 'active'))
      input.active = false;
    if (
      previous?.email !== input.email &&
      !directory.allowedDomains.includes(emailDomain(input.email))
    ) {
      throw new ScimError(400, 'Email domain is not approved for this directory', 'invalidValue');
    }
    await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.sso.email.${input.email}`}, 0))`.execute(
      tx,
    );
    if (previous === undefined) {
      await tx
        .insertInto('users')
        .values({
          id,
          email: input.email,
          password_hash: null,
          disabled_at: input.active ? null : new Date(),
          current_organization_id: input.active ? organizationId : null,
        })
        .execute();
      await tx
        .insertInto('scim_users')
        .values({ ...userAttributes(input), organization_id: organizationId, user_id: id })
        .execute();
    } else {
      // Deactivate takes the creation lock before touching the account row.
      if (!input.active) await this.deactivate(directory, id);
      await tx
        .updateTable('users')
        .set({
          email: input.email,
          ...(input.active ? { disabled_at: null } : {}),
          ...(input.active && previous.disabled_at !== null
            ? { current_organization_id: organizationId }
            : {}),
        })
        .where('id', '=', id)
        .execute();
      await tx
        .updateTable('scim_users')
        .set(userAttributes(input))
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', id)
        .execute();
    }
    if (input.active) await this.syncRoles(tx, organizationId, mappings, [id]);
    return viewUser(scope.base, await getUser(tx, organizationId, id));
  }

  private async deactivate(directory: Directory, id: string) {
    const { tx, stops, scope } = directory;
    await this.sessions.lockCreation(tx);
    const user = await tx
      .selectFrom('users')
      .select('instance_admin')
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const owner = await tx
      .selectFrom('organization_members')
      .select('organization_id')
      .where('user_id', '=', id)
      .where('role', '=', 'owner')
      .limit(1)
      .executeTakeFirst();
    if (user.instance_admin || owner)
      throw new ScimError(409, 'Transfer ownership before deprovisioning this account');
    await tx
      .updateTable('users')
      .set({
        disabled_at: sql<Date>`coalesce(disabled_at, now())`,
        current_organization_id: null,
      })
      .where('id', '=', id)
      .execute();
    await tx.deleteFrom('auth_sessions').where('user_id', '=', id).execute();
    await tx.deleteFrom('personal_access_tokens').where('user_id', '=', id).execute();
    await tx
      .deleteFrom('organization_members')
      .where('organization_id', '=', scope.organizationId)
      .where('user_id', '=', id)
      .execute();
    const sessions = await tx
      .selectFrom('sessions')
      .select('id')
      .where('owner_id', '=', id)
      .where('sandbox_id', 'is not', null)
      .where('ended_at', 'is', null)
      .orderBy('id')
      .execute();
    for (const { id: sessionId } of sessions) {
      const sandboxId = await this.sessions.stopIn(tx, sessionId);
      if (sandboxId !== null) stops.push({ sessionId, sandboxId });
    }
  }

  private async writeGroup(directory: Directory, method: ScimMutation, id: string, body: unknown) {
    const { tx, scope, mappings } = directory;
    const { organizationId } = scope;
    const previous = method === 'POST' ? undefined : await getGroup(tx, organizationId, id);
    const before = previous ? (await viewGroups(tx, scope, [previous]))[0] : undefined;
    const impacted = new Set(before?.members.map((member) => member.value));
    if (method === 'DELETE') {
      await tx
        .deleteFrom('scim_groups')
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .execute();
      await this.syncRoles(tx, organizationId, mappings, [...impacted]);
      return undefined;
    }
    const input = scimGroup(
      method === 'PATCH' && before !== undefined ? scimPatch(body, before, 'group') : body,
    );
    const attributes = groupAttributes(input);
    if (!previous)
      await tx
        .insertInto('scim_groups')
        .values({ organization_id: organizationId, id, ...attributes })
        .execute();
    else
      await tx
        .updateTable('scim_groups')
        .set(attributes)
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .execute();
    const ids = [...new Set(input.members.map((member) => member.value))];
    if (ids.length > 0) {
      const users = await directoryUsers(tx, organizationId)
        .select('scim_users.user_id')
        .where('user_id', 'in', ids)
        .execute();
      if (users.length !== ids.length)
        throw new ScimError(400, 'A group member is outside this directory', 'invalidValue');
    }
    await tx
      .deleteFrom('scim_group_members')
      .where('organization_id', '=', organizationId)
      .where('group_id', '=', id)
      .execute();
    if (ids.length > 0) {
      await tx
        .insertInto('scim_group_members')
        .values(
          ids.map((userId) => ({
            organization_id: organizationId,
            user_id: userId,
            group_id: id,
          })),
        )
        .execute();
    }
    for (const userId of ids) impacted.add(userId);
    await this.syncRoles(tx, organizationId, mappings, [...impacted]);
    return (await viewGroups(tx, scope, [await getGroup(tx, organizationId, id)]))[0];
  }

  private async syncRoles(tx: Tx, organizationId: string, mappings: Mappings, ids: string[]) {
    if (ids.length === 0) return;
    const active = await directoryUsers(tx, organizationId)
      .select('scim_users.user_id')
      .where('scim_users.user_id', 'in', ids)
      .where('users.disabled_at', 'is', null)
      .execute();
    if (active.length === 0) return;
    const memberships = await tx
      .selectFrom('scim_group_members as m')
      .innerJoin('scim_groups as g', (join) =>
        join.onRef('g.organization_id', '=', 'm.organization_id').onRef('g.id', '=', 'm.group_id'),
      )
      .select(['m.user_id', 'g.display_name'])
      .where('m.organization_id', '=', organizationId)
      .where('m.user_id', 'in', ids)
      .execute();
    const mapping = new Map(mappings.map(({ displayName, role }) => [displayName, role]));
    const strongest = new Map<string, Exclude<OrganizationRole, 'owner'>>();
    for (const member of memberships) {
      const role = mapping.get(member.display_name);
      if (role !== undefined && rank[role] > rank[strongest.get(member.user_id) ?? 'viewer']) {
        strongest.set(member.user_id, role);
      }
    }
    await tx
      .insertInto('organization_members')
      .values(
        active.map(({ user_id }) => ({
          organization_id: organizationId,
          user_id,
          role: strongest.get(user_id) ?? 'viewer',
        })),
      )
      .onConflict((conflict) =>
        conflict
          .columns(['organization_id', 'user_id'])
          .doUpdateSet((eb) => ({ role: eb.ref('excluded.role') }))
          .where('organization_members.role', '!=', 'owner'),
      )
      .execute();
  }
}

function userAttributes(input: ScimUserInput) {
  return {
    user_name: input.userName,
    external_id: input.externalId ?? null,
    display_name: input.displayName ?? null,
    name: input.name == null ? null : JSON.stringify(input.name),
  };
}

function groupAttributes(input: ScimGroupInput) {
  return { display_name: input.displayName, external_id: input.externalId ?? null };
}
