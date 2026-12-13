import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { ChatSettings } from './ChatSettings';

function NotificationSettingsPage() {
  return (
    <InstanceSettingsLayout
      title="Notification settings"
      description="Send your account’s notifications to Slack or Teams."
    >
      <ChatSettings />
    </InstanceSettingsLayout>
  );
}

/** Account-level chat notification settings, reachable from the notification panel. */
export const chatSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/notifications',
  component: NotificationSettingsPage,
});
