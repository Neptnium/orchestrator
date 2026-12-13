import type { FeatureRegistration } from '../../app/registration';
import { chatSettingsRoute } from './chat-settings-route';
import { NotificationBell } from './NotificationBell';
import { NotificationHost } from './NotificationHost';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    chatSettings: typeof chatSettingsRoute;
  }
}

export default {
  shellRoutes: [{ route: chatSettingsRoute, order: 91 }],
  topBarActions: [
    { id: 'notifications', Component: NotificationBell, order: 5, placement: 'after-end' },
  ],
  dialogs: [{ id: 'notifications', Component: NotificationHost, order: 90 }],
} satisfies FeatureRegistration;
