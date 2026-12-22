import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type {
  DataRetention,
  DataSettings,
  InstallationDataSettings,
  InstallationDataUpdate,
  Me,
} from '@app/protocol';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { DataExports } from './data-exports.js';
import { authorizeData, type DataScope, lockLifecycle } from './data-scope.js';
import { readDataSettings, readDataSettingsView, writeDataSettings } from './installation-data.js';

const INHERIT: DataRetention = {
  sessions: null,
  attachments: null,
  artifacts: null,
  audit: null,
  usage: null,
};

/**
 * Reads data settings and applies organization retention policy changes and
 * the installation's data settings (storage limits, retention defaults).
 */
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
    const exports = await this.exports.list(user, scope);
    if (policy === null) {
      return {
        deleteAt: row.delete_at?.toISOString() ?? null,
        retention: null,
        // Deprecated, kept one release for pages loaded before the upgrade.
        auditMaximumDays: null,
        exports,
      };
    }
    const defaults = await readDataSettings(this.db, this.config);
    return {
      deleteAt: row.delete_at?.toISOString() ?? null,
      retention: policy?.retention ?? INHERIT,
      auditMaximumDays: null,
      retentionDefaults: {
        attachmentHours: defaults['data.attachmentRetentionHours'],
        auditDays: defaults['data.auditRetentionDays'],
        usageDays: defaults['data.usageRetentionDays'],
      },
      exports,
    };
  }

  /**
   * Replaces the policy with the organization's selected periods. A period
   * the organization sets replaces the installation's default for its data,
   * longer or shorter: no default caps it.
   * @param user - Authenticated account.
   * @param id - Target organization.
   * @param policy - Days to retain each data class, or null to inherit.
   */
  async update(user: Me, id: string, policy: DataRetention): Promise<void> {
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

  /**
   * Reads the installation's data settings for the instance administrator.
   * @returns Value, default and source of each storage limit and retention default.
   */
  installation(): Promise<InstallationDataSettings> {
    return readDataSettingsView(this.db, this.config);
  }

  /**
   * Saves installation data settings and records one `settings.update`
   * audit event with them, in one transaction.
   * @param user - The instance administrator.
   * @param update - The settings to change; null puts one back to its default.
   * @returns The settings as they now stand.
   * @throws BadRequestException when a value is outside its setting's range.
   */
  async updateInstallation(
    user: Me,
    update: InstallationDataUpdate,
  ): Promise<InstallationDataSettings> {
    return this.db.transaction().execute(async (tx) => {
      const changed = await writeDataSettings(tx, update, user.id);
      if (changed.length > 0) {
        await this.audit.recordIn(tx, {
          action: 'settings.update',
          actor: userActor(user),
          target: { kind: 'instance', id: null },
          organizationId: null,
          outcome: 'success',
          metadata: { settings: changed, values: changed.map((key) => update[key] ?? null) },
        });
      }
      return readDataSettingsView(tx, this.config);
    });
  }
}
