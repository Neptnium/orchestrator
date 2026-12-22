import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { ModelAccessSettings } from './ModelAccessSettings';
import { ModelRoutingSettings } from './ModelRoutingPage';

/**
 * Settings, Agents and models (`/settings/agents`), for admins: whether
 * agents must use the model gateway, each provider's address, then the
 * route of each agent and the permitted processing regions.
 *
 * @returns The settings page.
 */
export function AgentsAndModelsPage() {
  return (
    <InstanceSettingsLayout
      title="Agents and models"
      description="How agents reach their model: through the gateway or directly, at which address, and through which provider."
    >
      <ModelRoutingSettings before={<ModelAccessSettings />} />
    </InstanceSettingsLayout>
  );
}
