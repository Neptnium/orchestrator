import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { DataRetention, DataSettings, Me } from '@app/protocol';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { DataExports } from './data-exports.js';
import { authorizeData, type DataScope, lockLifecycle } from './data-scope.js';

const INHERIT: DataRetention = {
  sessions: null,
  attachments: null,
  artifacts: null,
  audit: null,
  usage: null,
};

/** Reads data settings and applies organization retention policy changes. */
@Injectable()
export class LifecycleSettings {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DataExports) private readonly exports: DataExports,
  ) {}

  /**
   * Reads the deletion deadline, policy and recent export statuses.
   * @param user - Authenticated account.
   * @param scope - Target organization or personal scope.
   * @returns Visible lifecycle settings.
   */
  async get(user: Me, scope: DataScope): Promise<DataSettings> {
    const table = scope === null ? 'users' : 'organizations';
    const row = await this.db
      .selectFrom(table)
      .select('delete_at')
      .where('id', '=', scope ?? user.id)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException();
    const policy =
      scope === null
        ? null
        : await this.db
            .selectFrom('organizations')
            .select('retention')
            .where('id', '=', scope)
            .executeTakeFirst();
    return {
      deleteAt: row.delete_at?.toISOString() ?? null,
      retention: policy === null ? null : (policy?.retention ?? INHERIT),
      auditMaximumDays: scope === null ? null : this.config.audit.retentionDays || null,
      exports: await this.exports.list(user, scope),
    };
  }

  /**
   * Replaces the policy with the organization's selected periods.
   * @param user - Authenticated account.
   * @param id - Target organization.
   * @param policy - Days to retain each data class, or null to inherit.
   */
  async update(user: Me, id: string, policy: DataRetention): Promise<void> {
    const max = this.config.audit.retentionDays;
    if (max > 0 && policy.audit !== null && policy.audit > max)
      throw new BadRequestException(`Audit log retention cannot exceed ${max} days`);
    await this.db.transaction().execute(async (tx) => {
      await lockLifecycle(tx);
      await authorizeData(tx, user, id, 'organization.data.manage');
      await tx
        .updateTable('organizations')
        .set({ retention: JSON.stringify(policy) })
        .where('id', '=', id)
        .execute();
      await this.audit.recordIn(tx, {
        action: 'data.retention.update',
        actor: userActor(user),
        target: { kind: 'organization', id },
        organizationId: id,
        outcome: 'success',
        metadata: policy,
      });
    });
  }
}
