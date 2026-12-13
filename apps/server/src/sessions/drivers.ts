import {
  AGENT_DRIVER_IDS,
  MODEL_GATEWAY_API_OF_DRIVER,
  type AgentDriverId,
  type DriverInfo,
} from '@app/protocol';
import { accountStatus } from '../agent-accounts/agent-accounts.service.js';
import { CLAUDE_TOKEN_NOT_CONFIGURED } from '../agent-credentials/env-agent-credential-provider.js';
import type { AppConfig } from '../config/config.js';
import type { DbOrTx } from '../db/database.js';
import {
  hasModelCredentials,
  readModelRouting,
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
    return { id, available: true, reason: null, models: [], modelsSource: 'static' };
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
 * @returns One entry per known driver.
 */
export async function driverAvailabilityFor(
  db: DbOrTx,
  config: AppConfig,
  userId: string,
): Promise<DriverInfo[]> {
  const routing = await readModelRouting(db, null);
  const accounts = await db
    .selectFrom('agent_accounts')
    .select(['agent', 'kind', 'signed_in', 'key_id'])
    .where('user_id', '=', userId)
    .where('is_default', '=', true)
    .execute();
  return driverAvailability(config).map((driver) => {
    const api = MODEL_GATEWAY_API_OF_DRIVER[driver.id];
    if (api === null) return driver;
    const selection = routing.select(api);
    const account = accounts.find(({ agent }) => agent === driver.id);
    const accountReady =
      account !== undefined && accountStatus(account, config.environmentKeys) === 'ready';
    const environmentKey =
      api === 'anthropic'
        ? config.agentCredentials.anthropicApiKey
        : config.agentCredentials.openaiApiKey;
    if (!residencyAllows(selection)) {
      return {
        ...driver,
        available: false,
        reason: 'The model upstream is outside the allowed processing regions',
      };
    }
    const { upstream } = selection;
    if (upstream !== null) {
      const available = usesAgentApiKey(config, api, upstream)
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
    if (driver.id !== 'claude-code') return driver;
    if (accountReady || environmentKey !== null)
      return { ...driver, available: true, reason: null };
    return driver.available ? driver : { ...driver, reason: CLAUDE_CODE_NO_ACCOUNT };
  });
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
 * availability for the user ({@link driverAvailabilityFor}), with the last model list a user's runner reported for it
 * (`reported`), else the static one.
 *
 * @param db - Connection or transaction.
 * @param config - Server configuration.
 * @param userId - Owner of the reported model catalogs.
 * @returns One entry per known driver.
 */
export async function readDriverCatalog(
  db: DbOrTx,
  config: AppConfig,
  userId: string,
): Promise<DriverInfo[]> {
  const reports = await db
    .selectFrom('driver_model_catalogs')
    .select(['driver', 'models'])
    .where('user_id', '=', userId)
    .execute();
  const catalogs = new Map(reports.map(({ driver, models }) => [driver, models]));
  return (await driverAvailabilityFor(db, config, userId)).map((driver) => {
    const models = catalogs.get(driver.id);
    return models === undefined ? driver : { ...driver, models, modelsSource: 'reported' };
  });
}
