import { ConflictException } from '@nestjs/common';
import {
  AGENT_DRIVER_IDS,
  MODEL_GATEWAY_API_OF_DRIVER,
  MODEL_GATEWAY_APIS,
  MAX_AGENT_MODELS,
  modelProvider,
  STARTER_AGENT_MODELS,
  usesModelProvider,
  type AgentDriverId,
  type DriverInfo,
} from '@app/protocol';
import {
  type AgentAccountScope,
  accountScope,
  usableAgentAccounts,
} from '../agent-accounts/agent-account-access.js';
import { environmentAgentCredentialsInUse } from '../agent-accounts/environment-accounts.js';
import {
  CLI_CATALOG_MANAGEMENT_REQUIRED,
  newModelExpirations,
} from '../agent-accounts/model-catalog.js';
import { accountStatus } from '../agent-accounts/agent-accounts.service.js';
import { CLAUDE_TOKEN_NOT_CONFIGURED } from '../agent-credentials/env-agent-credential-provider.js';
import type { AppConfig } from '../config/config.js';
import type { DbOrTx } from '../db/database.js';
import {
  hasModelCredentials,
  readModelAccessRouting,
  residencyAllows,
  usesAgentApiKey,
} from '../model-gateway/model-routing-settings.js';

/** Reason given when a user's `claude-code` sessions have no credential at all. */
export const CLAUDE_CODE_NO_ACCOUNT =
  'Claude Code has no account: add one in Settings, Agent accounts (or set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN on the server)';

/**
 * Tells which agent drivers sessions can use on this server, and why not.
 *
 * @remarks
 * The fallback catalog is empty until a runner reports its real models.
 *
 * `claude-code` needs a Claude subscription token in the server environment
 * (`CLAUDE_CODE_OAUTH_TOKEN`), which the runner fetches when it starts the
 * agent (`EnvAgentCredentialProvider`). `codex` needs no server-side
 * credential: the user logs in from inside the sandbox (device code flow,
 * see docs/real-agents.md). Both need the agents image.
 *
 * @param config - Server configuration.
 * @returns One entry per known driver.
 */
export function driverAvailability(config: AppConfig): DriverInfo[] {
  return AGENT_DRIVER_IDS.map((id) => {
    if (id === 'claude-code' && config.agentCredentials.claudeCodeOauthToken === null) {
      return {
        id,
        available: false,
        reason: CLAUDE_TOKEN_NOT_CONFIGURED,
        models: [],
        modelsSource: 'static',
      };
    }
    return {
      id,
      available: true,
      reason: null,
      models: STARTER_AGENT_MODELS[id] ?? [],
      modelsSource: 'static',
    };
  });
}

/**
 * Tells which agent drivers a user's sessions can use, and why not.
 *
 * @remarks
 * Explicit gateway routes require an eligible upstream and the selected
 * credential. Server default routes preserve account-based availability.
 *
 * @param db - Connection or transaction.
 * @param config - Server configuration.
 * @param userId - The user creating sessions.
 * @param scope - Organization and member for this operation. Defaults to the member’s current organization.
 * @param accountId - Optional account whose model catalog is requested.
 * @param discoverAlternatives - Advertise other ready accounts when presenting the agent picker.
 * @param routingOrganizationId - Project tenant for model routing.
 * @param options - Whether to require a connection before a driver is offered.
 * @returns One entry per known driver.
 */
export async function driverAvailabilityFor(
  db: DbOrTx,
  config: AppConfig,
  userId: string,
  scope?: AgentAccountScope,
  accountId?: string,
  discoverAlternatives = false,
  routingOrganizationId: string | null = scope?.organizationId ?? null,
  options: { requireConnection?: boolean } = {},
): Promise<DriverInfo[]> {
  // The credentials of the environment count until they are imported as
  // organization accounts. Read from Postgres, before the accounts, so every
  // server of the installation agrees: one that started before the import
  // still has the variables in its configuration.
  const environment = await environmentAgentCredentialsInUse(db, config);
  const routing = await readModelAccessRouting(db, config, routingOrganizationId);
  const accounts = await usableAgentAccounts(db, scope ?? (await accountScope(db, userId)));
  return driverAvailability({ ...config, agentCredentials: environment }).map((driver) => {
    const api = MODEL_GATEWAY_API_OF_DRIVER[driver.id];
    const ready = (row: (typeof accounts)[number] | undefined) =>
      row !== undefined && accountStatus(row, config.environmentKeys) === 'ready';
    const driverAccounts = accounts.filter(({ agent }) => agent === driver.id);
    const selected = driverAccounts.find(({ id }) => id === accountId);
    const accountFor = (provider: (typeof MODEL_GATEWAY_APIS)[number] | null) => {
      const candidates = driverAccounts.filter((row) => row.provider === provider);
      return (
        (selected?.provider === provider ? selected : undefined) ??
        candidates.find(({ is_default }) => is_default) ??
        (discoverAlternatives ? candidates.find(ready) : undefined)
      );
    };
    const account = accountFor(null);
    const accountReady = ready(account);
    const environmentKeyFor = (vendor: (typeof MODEL_GATEWAY_APIS)[number]) =>
      vendor === 'anthropic' ? environment.anthropicApiKey : environment.openaiApiKey;
    if (driver.id === 'gemini-cli') {
      const blocked = routing.gatewayOnly || routing.select('openai').allowlists.length > 0;
      const available = !blocked && accountReady;
      return {
        ...driver,
        available,
        reason: available
          ? null
          : blocked
            ? 'Gemini CLI needs direct Google API access'
            : 'Add a Gemini API key in Settings, Agent accounts',
      };
    }
    if (usesModelProvider(driver.id)) {
      const apis = MODEL_GATEWAY_APIS.filter((vendor) => {
        if (!discoverAlternatives && selected !== undefined && selected.provider !== vendor)
          return false;
        const selection = routing.select(vendor);
        if (!residencyAllows(selection)) return false;
        const row = accountFor(vendor);
        const { upstream } = selection;
        return usesAgentApiKey(selection)
          ? row === undefined
            ? environmentKeyFor(vendor) !== null
            : ready(row)
          : upstream !== null && hasModelCredentials(config, upstream);
      });
      const models = driver.models.filter(({ id }) =>
        apis.some((vendor) => vendor === modelProvider(id)),
      );
      const defaultModel = models.find(({ isDefault }) => isDefault) ?? models[0];
      return {
        ...driver,
        available: apis.length > 0,
        reason:
          apis.length > 0
            ? null
            : 'Configure a model gateway provider or add an API key in Settings, Agent accounts',
        models: models.map((model) => ({ ...model, isDefault: model.id === defaultModel?.id })),
      };
    }
    if (api === null) return driver;
    const selection = routing.select(api);
    const environmentKey = environmentKeyFor(api);
    if (!residencyAllows(selection)) {
      return {
        ...driver,
        available: false,
        reason: 'The model upstream is outside the allowed processing regions',
      };
    }
    const { upstream } = selection;
    if (upstream !== null) {
      const available = usesAgentApiKey(selection)
        ? account === undefined
          ? environmentKey !== null
          : accountReady && account.kind === 'api_key'
        : hasModelCredentials(config, upstream);
      return {
        ...driver,
        available,
        reason: available ? null : 'The selected model provider has no API credential',
      };
    }
    if (routing.gatewayOnly) {
      const available =
        account === undefined
          ? environmentKey !== null
          : accountReady && account.kind === 'api_key';
      return {
        ...driver,
        available,
        reason: available ? null : 'A model gateway API key is required',
      };
    }
    if (driver.id === 'codex' && options.requireConnection === true) {
      const available = account === undefined ? environmentKey !== null : accountReady;
      return {
        ...driver,
        available,
        reason: available ? null : 'Connect Codex in Settings, Agent accounts',
      };
    }
    if (driver.id !== 'claude-code') return driver;
    if (accountReady || environmentKey !== null)
      return { ...driver, available: true, reason: null };
    return driver.available ? driver : { ...driver, reason: CLAUDE_CODE_NO_ACCOUNT };
  });
}

/**
 * Refuses to start or transfer a session when its owner cannot run the selected driver.
 * @param drivers - The prospective owner's driver availability.
 * @param driverId - The selected driver.
 * @param suffix - Optional guidance to append to the refusal reason.
 * @returns The available driver.
 * @throws ConflictException when the driver is unavailable.
 */
export function requireAvailableDriver(
  drivers: readonly DriverInfo[],
  driverId: string,
  suffix = '',
): DriverInfo {
  const driver = drivers.find(({ id }) => id === driverId);
  if (driver?.available !== true) {
    throw new ConflictException(
      `${driver?.reason ?? `Driver ${driverId} is not available`}${suffix}`,
    );
  }
  return driver;
}

/**
 * Selects the sandbox image provisioned for a driver.
 * @param config - Server configuration.
 * @param driver - Driver of the new session.
 * @returns The configured image reference.
 */
export function sandboxImageForDriver(config: AppConfig, driver: AgentDriverId): string {
  return driver === 'fake' ? config.sandbox.image : config.sandbox.agentsImage;
}

/**
 * Reads the driver catalog `GET /api/drivers` answers: each driver's
 * availability for the user and the last model list a user's runner
 * reported for it (`reported`), else the static one.
 *
 * @param db - Connection or transaction.
 * @param config - Server configuration.
 * @param userId - Owner of the reported model catalogs.
 * @param scope - Organization and member for this operation. Defaults to the member’s current organization.
 * @param accountId - Optional account whose model catalog is requested.
 * @param routingOrganizationId - Project tenant for model routing.
 * @param availabilityOptions - Whether the catalog requires a connection for each choice.
 * @returns One entry per driver offered for new sessions.
 */
export async function readDriverCatalog(
  db: DbOrTx,
  config: AppConfig,
  userId: string,
  scope?: AgentAccountScope,
  accountId?: string,
  routingOrganizationId: string | null = scope?.organizationId ?? null,
  availabilityOptions: { requireConnection?: boolean } = {},
): Promise<DriverInfo[]> {
  const reports = await db
    .selectFrom('driver_model_catalogs')
    .select(['driver', 'models'])
    .where('user_id', '=', userId)
    .execute();
  const catalogs = new Map(reports.map(({ driver, models }) => [driver, models]));
  const resolvedScope = scope ?? (await accountScope(db, userId));
  const options = (await usableAgentAccounts(db, resolvedScope)).filter(
    (account) => account.is_default || account.id === accountId,
  );
  const accountReports =
    options.length === 0
      ? []
      : await db
          .selectFrom('agent_account_model_catalogs')
          .selectAll()
          .where(
            'account_id',
            'in',
            options.map((account) => account.id),
          )
          .execute();
  const drivers = await driverAvailabilityFor(
    db,
    config,
    userId,
    resolvedScope,
    accountId,
    true,
    routingOrganizationId,
    availabilityOptions,
  );
  const organizationId = resolvedScope.organizationId;
  const managesOrganizationSignIns =
    organizationId !== null &&
    options.some(
      (account) => account.kind === 'cli_login' && account.organization_id === organizationId,
    ) &&
    (await db
      .selectFrom('organization_members')
      .select('user_id')
      .where('user_id', '=', userId)
      .where('organization_id', '=', organizationId)
      .where('role', 'in', ['owner', 'admin'])
      .executeTakeFirst()) !== undefined;
  const offered = drivers.filter(({ id }) => config.fakeAgentEnabled || id !== 'fake');
  return offered.map((driver) => {
    const accounts = options.filter((account) => account.agent === driver.id);
    const selectedAccount =
      accounts.find((account) => account.id === accountId) ??
      accounts.find((account) => account.is_default);
    const targets = usesModelProvider(driver.id)
      ? accounts
      : accounts.filter((account) => account === selectedAccount);
    const metadata =
      targets.length === 0
        ? {}
        : {
            modelRefreshTargets: targets.map((account) => ({
              accountId: account.id,
              label: account.label,
              organizationId,
              ...(account.kind === 'cli_login' &&
              account.user_id !== userId &&
              !(managesOrganizationSignIns && account.organization_id === organizationId)
                ? { disabledReason: CLI_CATALOG_MANAGEMENT_REQUIRED }
                : {}),
            })),
          };
    if (usesModelProvider(driver.id)) {
      const models = new Map(driver.models.map((model) => [model.id, model]));
      let reported = false;
      const expirations: Record<string, string> = {};
      const providers = new Set(driver.models.map(({ id }) => modelProvider(id)));
      for (const provider of providers) {
        const candidates = options.filter(
          (row) => row.agent === driver.id && row.provider === provider,
        );
        const selected = candidates.find(({ id }) => id === accountId) ?? candidates[0];
        const report = accountReports.find((entry) => entry.account_id === selected?.id);
        const catalog = selected === undefined ? catalogs.get(driver.id) : report?.models;
        Object.assign(expirations, newModelExpirations(report?.added_models ?? {}));
        if (catalog === undefined) continue;
        for (const model of catalog) {
          if (modelProvider(model.id) !== provider) continue;
          models.set(model.id, { ...model, isDefault: models.get(model.id)?.isDefault ?? false });
          reported = true;
        }
      }
      return reported
        ? {
            ...driver,
            ...metadata,
            ...(Object.keys(expirations).length === 0 ? {} : { newModelExpirations: expirations }),
            models: [...models.values()].slice(0, MAX_AGENT_MODELS),
            modelsSource: 'reported',
          }
        : { ...driver, ...metadata };
    }
    const selected = selectedAccount;
    const report = accountReports.find((entry) => entry.account_id === selected?.id);
    const models = selected === undefined ? catalogs.get(driver.id) : report?.models;
    const expirations = newModelExpirations(report?.added_models ?? {});
    return models === undefined
      ? { ...driver, ...metadata }
      : {
          ...driver,
          ...metadata,
          ...(Object.keys(expirations).length === 0 ? {} : { newModelExpirations: expirations }),
          models,
          modelsSource: 'reported',
          ...(report?.fetched_at == null
            ? {}
            : { modelsFetchedAt: report.fetched_at.toISOString() }),
        };
  });
}
