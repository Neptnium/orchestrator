import type { InstallationSettingsArea } from './area.js';

/** Agent and model settings: how real agents reach their model through the gateway. */
export const agentsArea: InstallationSettingsArea<'agents'> = {
  area: 'agents',
  servedFromStore: false,
  fromConfig: ({ modelGateway }) => ({
    'agents.gatewayOnly': modelGateway.only,
    'agents.anthropicBaseUrl': modelGateway.upstreams.anthropic,
    'agents.openaiBaseUrl': modelGateway.upstreams.openai,
  }),
};
