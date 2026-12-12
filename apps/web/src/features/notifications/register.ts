import type { FeatureRegistration } from '../../app/registration';
import { NotificationBell } from './NotificationBell';
import { NotificationHost } from './NotificationHost';

export default {
  topBarActions: [
    { id: 'notifications', Component: NotificationBell, order: 5, placement: 'after-end' },
  ],
  dialogs: [{ id: 'notifications', Component: NotificationHost, order: 90 }],
} satisfies FeatureRegistration;
