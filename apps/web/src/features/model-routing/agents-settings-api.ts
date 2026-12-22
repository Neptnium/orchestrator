import {
  AGENTS_SETTINGS_PATH,
  type AgentsSettings,
  AgentsSettingsSchema,
  type AgentsSettingsUpdate,
} from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { apiJson } from '../../lib/http';

/** Query key of the "Agents and models" installation settings. */
export const agentsSettingsKey = ['settings', 'agents'] as const;

/**
 * Query of the model access settings: the gateway-only switch and the
 * address of each direct provider, for admins.
 *
 * @returns Query options for `GET /api/settings/agents`.
 */
export function agentsSettingsQuery() {
  return queryOptions({
    queryKey: agentsSettingsKey,
    queryFn: ({ signal }) =>
      apiJson('GET', AGENTS_SETTINGS_PATH, AgentsSettingsSchema, undefined, signal),
  });
}

/**
 * `PATCH /api/settings/agents`: changes some settings; `null` resets one.
 *
 * @param update - The settings to change.
 * @returns The settings after the change.
 * @throws ApiRequestError when the server refuses the change.
 */
export function updateAgentsSettings(update: AgentsSettingsUpdate): Promise<AgentsSettings> {
  return apiJson('PATCH', AGENTS_SETTINGS_PATH, AgentsSettingsSchema, update);
}
