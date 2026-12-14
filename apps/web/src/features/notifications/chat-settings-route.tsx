import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { ChatSettings } from './ChatSettings';
import { PushSettings } from './PushSettings';
import { SettingsGroup } from '../instance-settings/SettingsGroup';

function NotificationSettingsPage() {
  return (
    <InstanceSettingsLayout
      title="Notification settings"
      description="Choose where this account receives notifications."
    >
      <SettingsGroup title="Browser">
        <PushSettings inSettings />
      </SettingsGroup>
      <SettingsGroup title="Chat delivery" className="pt-3">
        <ChatSettings />
      </SettingsGroup>
    </InstanceSettingsLayout>
  );
}

/** Account-level chat notification settings, reachable from the notification panel. */
export const chatSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/notifications',
  component: NotificationSettingsPage,
});
