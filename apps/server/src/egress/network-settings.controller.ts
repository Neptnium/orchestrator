import { Body, Controller, Get, Header, Inject, Put, Req } from '@nestjs/common';
import {
  type EgressRule,
  formatEgressRule,
  type InstallationAllowedHosts,
  INSTALLATION_SETTINGS,
  installationSettingDefinition,
  type Me,
  NETWORK_SETTINGS_PATH,
  type NetworkSettings,
  parseAllowedHostRule,
  UpdateNetworkSettingsSchema,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { networkArea } from '../settings/areas/network.js';
import {
  sameSettingValue,
  writeInstallationSetting,
} from '../settings/installation-settings-store.js';
import { DEFAULT_EGRESS_ALLOWLIST } from './egress-allowlist.js';
import { readAllowedHostsState, storeDecidesAllowedHosts } from './installation-egress-rules.js';

const KEY = 'network.allowedHosts';

function ruleKey(rule: EgressRule): string {
  return `${rule.wildcard ? '*.' : ''}${rule.host}|${String(rule.port ?? '')}`;
}

/**
 * The installation's network settings, Settings › Network: the hosts
 * restricted sandboxes may reach (the setting `network.allowedHosts`).
 *
 * @remarks
 * Instance administrators only (`ROUTE_ACCESS`: `instance.policies.read`
 * and `instance.policies.manage`). The egress mode is shown, not changed:
 * it is a deployment choice. The egress decision reads the saved value at
 * the next connection (`readInstallationEgressRules`).
 */
@Controller(NETWORK_SETTINGS_PATH)
export class NetworkSettingsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads the allowed hosts in effect and where they come from.
   * @returns The network settings.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  get(): Promise<NetworkSettings> {
    return this.read(this.db);
  }

  /**
   * Saves the allowed hosts. From then on `ORCH_EGRESS_ALLOWLIST` has no
   * say, as after the import.
   *
   * @param user - The administrator.
   * @param body - `UpdateNetworkSettings`.
   * @param request - The request, for the audit event's origin.
   * @returns The network settings after the save.
   * @throws BadRequestException for a body that is not an update.
   */
  @Put()
  @Header('Cache-Control', 'no-store')
  async put(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<NetworkSettings> {
    const { allowedHosts } = parseInput(UpdateNetworkSettingsSchema, body);
    const rules = new Map<string, EgressRule>();
    for (const text of allowedHosts.rules) {
      // The schema checked every rule: parsing cannot fail here.
      const rule = parseAllowedHostRule(text);
      if (rule !== null) rules.set(ruleKey(rule), rule);
    }
    const value: InstallationAllowedHosts = {
      builtIn: allowedHosts.builtIn,
      rules: [...rules.values()],
    };
    const origin = this.audit.origin(request);
    return this.db.transaction().execute(async (tx) => {
      await writeInstallationSetting(tx, KEY, value, user.id);
      // Names the setting, never its value (docs/settings-store.md).
      await this.audit.recordIn(tx, {
        action: 'settings.update',
        actor: userActor(user),
        target: { kind: 'instance', id: null },
        outcome: 'success',
        organizationId: null,
        origin,
        metadata: { settings: [KEY] },
      });
      return this.read(tx);
    });
  }

  private async read(db: DbOrTx): Promise<NetworkSettings> {
    // One snapshot (see `readAllowedHostsState`); the save's transaction
    // holds the settings lock.
    const { snapshot, importedAreas: imported } = await readAllowedHostsState(db);
    const definition = installationSettingDefinition(KEY);
    let hosts: InstallationAllowedHosts;
    let source: NetworkSettings['source'];
    let updatedAt: Date | null = null;
    if (storeDecidesAllowedHosts(snapshot, imported)) {
      const row = snapshot.stored.get(KEY);
      hosts = snapshot.values[KEY];
      source = row === undefined || snapshot.invalid.includes(KEY) ? 'default' : row.source;
      updatedAt = row?.updatedAt ?? null;
    } else {
      hosts = networkArea.fromConfig(this.config)[KEY];
      source = sameSettingValue(hosts, definition.defaultValue) ? 'default' : 'environment';
    }
    return {
      egressMode: this.config.egress.mode,
      allowedHosts: { builtIn: hosts.builtIn, rules: hosts.rules.map(formatEgressRule) },
      builtInHosts: [...DEFAULT_EGRESS_ALLOWLIST],
      source,
      updatedAt: updatedAt?.toISOString() ?? null,
      legacyVariable: INSTALLATION_SETTINGS[KEY].legacyVariable,
    };
  }
}
