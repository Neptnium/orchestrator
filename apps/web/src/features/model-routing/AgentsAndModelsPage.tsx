import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { ModelAccessSettings } from './ModelAccessSettings';
import { ModelRoutingSettings } from './ModelRoutingPage';
import { WhatMayRun } from './WhatMayRun';

/**
 * Settings, Agents and models (`/settings/agents`): what may run in the
 * organization's sessions (organization administrators), then for instance
 * administrators whether agents must use the model gateway, each provider's
 * address, the route of each agent and the permitted processing regions.
 *
 * @returns The settings page.
 */
export function AgentsAndModelsPage() {
  return (
    <InstanceSettingsLayout
      title="Agents and models"
      description="What may run, and how agents reach their model: through the gateway or directly, at which address, and through which provider."
    >
      <div className="flex min-w-0 flex-col gap-6">
        <WhatMayRun />
        <ModelRoutingSettings before={<ModelAccessSettings />} />
      </div>
    </InstanceSettingsLayout>
  );
}
