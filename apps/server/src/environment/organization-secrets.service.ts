import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { type EnvironmentVariable, type Me, type PutSecretVariable } from '@app/protocol';
import { sql } from 'kysely';
import { type AuditOrigin, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { organizationActor, requireAction } from '../organizations/organization-access.js';
import { lockOrganization } from '../organizations/organizations.service.js';
import { checkEnvironmentLimits } from './environment-limits.js';
import { organizationSecretScope, variableSummaries } from './environment-store.js';
import { SealedSecretsProvider } from './secrets-provider.js';

/** Shared write-only environment variables for an organization and its projects. */
@Injectable()
export class OrganizationSecretsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SealedSecretsProvider) private readonly sealed: SealedSecretsProvider,
  ) {}

  /**
   * Lists variable names and status after a membership check.
   *
   * @param user - Authenticated user.
   * @param organizationId - Organization UUID.
   * @returns The organization variables without values or references.
   */
  async list(user: Me, organizationId: string): Promise<EnvironmentVariable[]> {
    requireAction(
      await organizationActor(this.db, organizationId, user),
      'organization.secrets.read',
    );
    return this.listForOrganization(organizationId);
  }

  /**
   * Lists shared variables for a caller whose project access was already checked.
   *
   * @param organizationId - Organization owning the authorized project.
   * @returns The shared variable summaries.
   */
  async listForOrganization(organizationId: string): Promise<EnvironmentVariable[]> {
    const rows = await this.db
      .selectFrom('organization_secrets')
      .select(['name', 'value_length', 'updated_at', 'reference'])
      .where('organization_id', '=', organizationId)
      .orderBy(sql`name collate "C"`)
      .execute();
    return variableSummaries(rows);
  }

  /**
   * Writes a shared variable and its audit event in one transaction.
   *
   * @param user - Authenticated administrator.
   * @param organizationId - Organization UUID.
   * @param name - Valid environment name.
   * @param input - Write-only value or external reference.
   * @param origin - Request origin for the audit event.
   * @returns The variable's summary.
   */
  async put(
    user: Me,
    organizationId: string,
    name: string,
    input: PutSecretVariable,
    origin: AuditOrigin,
  ): Promise<EnvironmentVariable> {
    return this.change(
      user,
      organizationId,
      name,
      origin,
      'environment.variable_set',
      async (tx) => {
        const existing = await tx
          .selectFrom('organization_secrets')
          .select(['name', 'value_length'])
          .where('organization_id', '=', organizationId)
          .execute();
        const value = 'value' in input ? input.value : '';
        checkEnvironmentLimits(
          existing.map((row) => ({ name: row.name, length: row.value_length })),
          [{ name, length: value.length }],
          'organization',
        );
        const sealed = this.sealed.seal(organizationSecretScope(organizationId), name, value);
        secrets.add(value);
        const columns = {
          ...sealed,
          reference: 'reference' in input ? JSON.stringify(input.reference) : null,
          updated_at: sql<Date>`now()`,
        };
        const row = await tx
          .insertInto('organization_secrets')
          .values({ organization_id: organizationId, name, ...columns })
          .onConflict((conflict) =>
            conflict.columns(['organization_id', 'name']).doUpdateSet(columns),
          )
          .returning(['name', 'value_length', 'updated_at', 'reference'])
          .executeTakeFirstOrThrow();
        const [variable] = variableSummaries([row]);
        if (variable === undefined) throw new Error('Variable missing after write');
        return variable;
      },
    );
  }

  /**
   * Deletes a shared variable and records the change.
   *
   * @param user - Authenticated administrator.
   * @param organizationId - Organization UUID.
   * @param name - Variable name.
   * @param origin - Request origin for the audit event.
   * @throws NotFoundException when the variable is absent.
   */
  async remove(user: Me, organizationId: string, name: string, origin: AuditOrigin): Promise<void> {
    await this.change(
      user,
      organizationId,
      name,
      origin,
      'environment.variable_delete',
      async (tx) => {
        const result = await tx
          .deleteFrom('organization_secrets')
          .where('organization_id', '=', organizationId)
          .where('name', '=', name)
          .executeTakeFirst();
        if (result.numDeletedRows === 0n) throw new NotFoundException('Variable not found');
      },
    );
  }

  private async change<T>(
    user: Me,
    organizationId: string,
    name: string,
    origin: AuditOrigin,
    action: 'environment.variable_set' | 'environment.variable_delete',
    work: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, organizationId);
      requireAction(
        await organizationActor(tx, organizationId, user),
        'organization.secrets.manage',
      );
      const result = await work(tx);
      await this.audit.recordIn(tx, {
        action,
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        origin,
        outcome: 'success',
        metadata: { name },
      });
      return result;
    });
  }
}
