import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { ChatSettings } from './ChatSettings';

function NotificationSettingsPage() {
  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 className="text-[18px] font-semibold">Notification settings</h1>
      </TopBar>
      <ContentPanel>
        <div className="min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[740px] px-7 py-6 mobile:px-4">
            <ChatSettings />
          </div>
        </div>
      </ContentPanel>
    </>
  );
}

/** Account-level chat notification settings, reachable from the notification panel. */
export const chatSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/notifications',
  component: NotificationSettingsPage,
});
