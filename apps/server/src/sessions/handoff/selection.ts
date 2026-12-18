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
import type { Tx } from '../../db/database.js';
import type { SessionRow } from '../../db/schema.js';
import { readModelRouting, usesAgentApiKey } from '../../model-gateway/model-routing-settings.js';
import { driverAvailabilityFor, requireAvailableDriver } from '../drivers.js';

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
      modelProvider(available.models.find(({ isDefault }) => isDefault)?.id) ??
      null)
    : null;
  const routingApi = api ?? MODEL_GATEWAY_API_OF_DRIVER[driver];
  const routing =
    routingApi === null
      ? null
      : (await readModelRouting(tx, scope.organizationId)).select(routingApi);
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
  if (
    routingApi !== null &&
    routing?.upstream != null &&
    !usesAgentApiKey(config, routingApi, routing.upstream)
  ) {
    throw new ConflictException(
      'This model route cannot use your connected account. Choose another agent or model.',
    );
  }
  if (routing?.upstream != null && account?.kind === 'cli_login') {
    throw new ConflictException('This model route requires an API key account.');
  }
  return { driver, model, api, account };
}
