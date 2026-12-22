import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type CreateRepositoryGrantRequest,
  exactGrantPattern,
  issuancesLosingCoverage,
  MAX_REPOSITORY_GRANTS,
  repositoryFromPath,
  type Me,
  type RepositoryGrant,
  RepositoryGrantPatternSchema,
  type SourceControlRepository,
} from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import { type AuditEntry, insertAuditEvent, userActor } from '../audit/audit-record.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { RepositoryGrantsTable } from '../db/schema.js';
import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { organizationError, resourceId } from './organization-access.js';
import { lockOrganization } from './organizations.service.js';
import {
  grantableConnection,
  grantsByOrganization,
  lockGrantScope,
  repositoryIsGranted,
} from './repository-grant-store.js';

/** Manages organization grants and revokes sandbox tokens that lose coverage. */
@Injectable()
export class RepositoryGrantsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly revocations: SandboxTokenRevocations,
  ) {}

  /**
   * Lists grants in creation order, with stale connections identified.
   *
   * @param organizationId - Organization holding the grants.
   * @returns Its grants with current stale status.
   */
  async list(organizationId: string): Promise<RepositoryGrant[]> {
    const [rows, records] = await Promise.all([
      grantRows(this.db)
        .where('organization_id', '=', organizationId)
        .orderBy('repository_grants.created_at')
        .orderBy('repository_grants.id')
        .execute(),
      this.registry.connections(),
    ]);
    const identities = new Map(
      records.map((record) => [record.id, grantableConnection(record).identity]),
    );
    return rows.map(({ creator, ...row }) =>
      toGrant(row, creator, identities.get(row.connection_id) !== row.connection_identity),
    );
  }

  /**
   * Adds a bound grant. An identical but stale grant can be reissued for the verified identity.
   *
   * @param user - Instance admin issuing the grant.
   * @param input - Organization, connection and repository pattern.
   * @returns The newly issued grant.
   * @throws HttpException when the grant is refused.
   */
  async create(user: Me, input: CreateRepositoryGrantRequest): Promise<RepositoryGrant> {
    const { organizationId, connectionId } = input;
    return this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, organizationId);
      await lockConnection(tx, connectionId);
      await lockGrantScope(tx, organizationId, connectionId);
      const record = await this.registry.connection(connectionId, tx);
      if (record === null) throw organizationError('not_found');
      const connection = grantableConnection(record);
      if (connection.identity === null) throw organizationError('not_found');
      return this.insertGrant(tx, user, input, connection.identity);
    });
  }

  /**
   * Ensures a project write by an instance admin has a grant for its verified repository.
   * @param tx - Project transaction, with the organization locked.
   * @param user - Instance admin making the project change.
   * @param verified - Connection identity and canonical path from the provider lookup.
   * @param context - Organization, project and request audit origin.
   */
  async ensureProjectGrant(
    tx: Tx,
    user: Me,
    verified: { id: string; identity: string; repository: SourceControlRepository },
    context: { organizationId: string; projectId: string; origin: AuditEntry['origin'] },
  ): Promise<void> {
    if (user.admin !== true) throw organizationError('instance_admin_required');
    const { organizationId, projectId, origin } = context;
    const { id: connectionId, identity, repository } = verified;
    await lockConnection(tx, connectionId);
    await lockGrantScope(tx, organizationId, connectionId);
    const record = await this.registry.connection(connectionId, tx);
    if (record === null || record.status !== 'connected') throw organizationError('not_found');
    const connection = grantableConnection(record);
    if (connection.identity !== identity) throw organizationError('not_found');
    if (await repositoryIsGranted(tx, organizationId, connection, repository)) return;
    const pattern = RepositoryGrantPatternSchema.parse(exactGrantPattern(repository));
    const grant = await this.insertGrant(
      tx,
      user,
      { organizationId, connectionId, pattern },
      identity,
    );
    await insertAuditEvent(tx, {
      action: 'repository_grant.create',
      actor: userActor(user),
      target: { kind: 'repository_grant', id: grant.id },
      outcome: 'success',
      organizationId,
      projectId,
      ...(origin === undefined ? {} : { origin }),
      metadata: { connectionId, pattern },
    });
  }

  private async insertGrant(
    tx: Tx,
    user: Me,
    input: CreateRepositoryGrantRequest,
    identity: string,
  ): Promise<RepositoryGrant> {
    const { organizationId, connectionId, pattern } = input;
    const existing = await tx
      .selectFrom('repository_grants')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('connection_id', '=', connectionId)
      .where('pattern', '=', pattern)
      .executeTakeFirst();
    if (existing?.connection_identity === identity) throw organizationError('grant_exists');
    if (existing !== undefined)
      await tx.deleteFrom('repository_grants').where('id', '=', existing.id).execute();
    const { count } = await tx
      .selectFrom('repository_grants')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('organization_id', '=', organizationId)
      .executeTakeFirstOrThrow();
    if (count >= MAX_REPOSITORY_GRANTS && existing === undefined)
      throw organizationError('limit_reached');
    const row = await tx
      .insertInto('repository_grants')
      .values({
        id: randomUUID(),
        organization_id: organizationId,
        connection_id: connectionId,
        connection_identity: identity,
        pattern,
        created_by: user.id,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toGrant(row, user.email, false);
  }

  /**
   * Removes a grant and queues revocation when no remaining grant covers an outstanding token.
   *
   * @param id - Grant to remove.
   * @returns The organization whose grant was removed.
   * @throws HttpException when the grant does not exist.
   */
  async delete(id: string): Promise<string> {
    return this.db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom('repository_grants')
        .selectAll()
        .where('id', '=', resourceId(id))
        .executeTakeFirst();
      if (row === undefined) throw organizationError('not_found');
      await lockConnection(tx, row.connection_id);
      await lockGrantScope(tx, row.organization_id, row.connection_id);
      const deleted = await tx
        .deleteFrom('repository_grants')
        .where('id', '=', id)
        .returning('id')
        .executeTakeFirst();
      if (deleted === undefined) throw organizationError('not_found');
      const record = await this.registry.connection(row.connection_id, tx);
      const connection =
        record === null ? { id: row.connection_id, identity: null } : grantableConnection(record);
      const grants = await grantsByOrganization(tx, [row.organization_id]);
      const outstanding = await tx
        .selectFrom('git_credential_issuances')
        .select(['id', 'canonical_repository'])
        .where('organization_id', '=', row.organization_id)
        .where('connection_id', '=', row.connection_id)
        .where('provider_token_kind', 'is not', null)
        .where('revocation_settled_at', 'is', null)
        .where('provider_expires_at', '>', sql<Date>`now()`)
        .execute();
      const known = outstanding.flatMap((issuance) => {
        const repository = repositoryFromPath(issuance.canonical_repository ?? '');
        return repository === null ? [] : [{ id: issuance.id, repository }];
      });
      const lost = issuancesLosingCoverage(
        known,
        grants.get(row.organization_id) ?? [],
        connection,
      );
      const unknown = outstanding.filter(
        ({ canonical_repository }) => repositoryFromPath(canonical_repository ?? '') === null,
      );
      for (const issuance of [...lost, ...unknown])
        await this.revocations.revokeIssuedNow(tx, issuance.id);
      return row.organization_id;
    });
  }
}

/**
 * Share-locks a stored connection against removal or a change of identity.
 *
 * @param tx - Transaction taking the lock.
 * @param id - Connection in scope.
 */
export async function lockConnection(tx: Tx, id: string): Promise<void> {
  // The environment's App has a row once it is imported as a stored
  // connection; before that there is nothing to lock.
  await tx
    .selectFrom('source_control_connections')
    .select('id')
    .where('id', '=', id)
    .forShare()
    .executeTakeFirst();
}

function grantRows(db: DbOrTx) {
  return db
    .selectFrom('repository_grants')
    .leftJoin('users', 'users.id', 'repository_grants.created_by')
    .selectAll('repository_grants')
    .select('users.email as creator');
}

function toGrant(
  row: Selectable<RepositoryGrantsTable>,
  createdBy: string | null,
  stale: boolean,
): RepositoryGrant {
  return {
    id: row.id,
    organizationId: row.organization_id,
    connectionId: row.connection_id,
    connectionIdentity: row.connection_identity,
    pattern: row.pattern,
    createdAt: row.created_at.toISOString(),
    createdBy,
    stale,
  };
}
