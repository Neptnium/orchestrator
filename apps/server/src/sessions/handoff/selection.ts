import { ConflictException } from '@nestjs/common';
import {
  AgentDriverIdSchema,
  MODEL_GATEWAY_API_OF_DRIVER,
  modelProvider,
  usesModelProvider,
  type AcceptHandoff,
} from '@app/protocol';
import {
  usableAgentAccounts,
  type AgentAccountScope,
} from '../../agent-accounts/agent-account-access.js';
import { accountStatus } from '../../agent-accounts/agent-accounts.service.js';
import type { AppConfig } from '../../config/config.js';
import type { DbOrTx, Tx } from '../../db/database.js';
import type { SessionRow } from '../../db/schema.js';
import {
  hasModelCredentials,
  readModelRouting,
  usesAgentApiKey,
} from '../../model-gateway/model-routing-settings.js';
import { driverAvailabilityFor, requireAvailableDriver } from '../drivers.js';

/**
 * Identifies when the current model uses an operator credential.
 * @param db - Connection or transaction.
 * @param config - Application gateway configuration.
 * @param organizationId - Tenant whose model route applies.
 * @param session - Current driver and selected model API.
 * @returns Whether keeping the current model uses server credentials.
 */
export async function handoffUsesServerCredentials(
  db: DbOrTx,
  config: AppConfig,
  organizationId: string | null,
  session: Pick<SessionRow, 'driver' | 'model_gateway_api'>,
): Promise<boolean> {
  const api =
    session.model_gateway_api ??
    MODEL_GATEWAY_API_OF_DRIVER[AgentDriverIdSchema.parse(session.driver)];
  if (api === null) return false;
  const { upstream } = (await readModelRouting(db, organizationId)).select(api);
  return !usesAgentApiKey(config, api, upstream);
}

/**
 * Chooses the recipient's connected account and resolves the matching model route.
 * @param tx - Session transaction holding the organization account policy lock.
 * @param config - Application driver and gateway configuration.
 * @param scope - Recipient and project organization.
 * @param source - Session before handoff.
 * @param input - Recipient's optional selection.
 * @returns Agent selection scoped to the recipient.
 */
export async function handoffSelection(
  tx: Tx,
  config: AppConfig,
  scope: AgentAccountScope,
  source: SessionRow,
  input: AcceptHandoff,
) {
  const driver = input.driver ?? AgentDriverIdSchema.parse(source.driver);
  const available = requireAvailableDriver(
    await driverAvailabilityFor(tx, config, scope.userId, scope, input.agentAccountId, true),
    driver,
  );
  const model =
    input.model !== undefined ? input.model : driver === source.driver ? source.model : null;
  const api = usesModelProvider(driver)
    ? (modelProvider(model) ??
      (driver === source.driver && input.model === undefined ? source.model_gateway_api : null) ??
      modelProvider(available.models.find(({ isDefault }) => isDefault)?.id) ??
      null)
    : null;
  const routingApi = api ?? MODEL_GATEWAY_API_OF_DRIVER[driver];
  const routing =
    routingApi === null
      ? null
      : (await readModelRouting(tx, scope.organizationId)).select(routingApi);
  if (
    routingApi !== null &&
    routing?.upstream != null &&
    !usesAgentApiKey(config, routingApi, routing.upstream)
  ) {
    if (input.agentAccountId !== undefined) {
      throw new ConflictException(
        'This model route uses a server credential. Clear the account selection.',
      );
    }
    if (!hasModelCredentials(config, routing.upstream)) {
      throw new ConflictException('The selected model route has no server credential.');
    }
    return { driver, model, api, account: undefined };
  }
  const accounts = (await usableAgentAccounts(tx, scope)).filter(
    (account) =>
      account.user_id === scope.userId &&
      account.agent === driver &&
      account.provider === api &&
      accountStatus(account, config.environmentKeys) === 'ready',
  );
  const account =
    input.agentAccountId === undefined
      ? (accounts.find(({ is_default }) => is_default) ?? accounts[0])
      : accounts.find(({ id }) => id === input.agentAccountId);
  if ((driver !== 'fake' || input.agentAccountId !== undefined) && account === undefined) {
    throw new ConflictException('Connect your own account for this agent or choose another agent.');
  }
  if (routing?.upstream != null && account?.kind === 'cli_login') {
    throw new ConflictException('This model route requires an API key account.');
  }
  return { driver, model, api, account };
}
