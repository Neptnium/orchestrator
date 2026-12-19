import type { ShotGroup } from '../../../scripts/shots';
import { project } from '../../../test/fixtures/v2/shared/project';

const route = `/projects/${project.id}/board`;
const bell = 'button[aria-label^="Notifications"][aria-haspopup="dialog"]';

/** Present Chrome's permission prompt state in headless captures. */
function defaultPermission(): void {
  Object.defineProperty(Notification, 'permission', { value: 'default' });
}

const open = { route, fullPage: false, clicks: [bell], initScript: defaultPermission } as const;

export default [
  {
    order: 145,
    shots: [
      {
        ...open,
        name: 'notifications',
        viewports: ['desktop'],
        mockup: 'V2BoardNotifications.html',
      },
      {
        route,
        name: 'notifications-mobile-bell',
        viewports: ['mobile'],
        mockup: 'V2MobileBoard.html',
        fullPage: false,
      },
      {
        ...open,
        name: 'notifications-mobile-sheet',
        viewports: ['mobile'],
        mockup: 'V2MobileBoard.html',
      },
      {
        ...open,
        name: 'notifications-expanded',
        clicks: [bell, 'button[data-notification-row]:has-text("Review complete for PR #94")'],
      },
      { ...open, name: 'notifications-empty', mock: { notifications: 'empty' } },
      { ...open, name: 'notifications-error', mock: { notifications: 'error' } },
      {
        ...open,
        name: 'notifications-unavailable',
        mock: { notifications: 'missing', webPush: 'missing' },
      },
      { ...open, name: 'notifications-long', mock: { notifications: 'long' } },
      { ...open, name: 'notifications-paged', mock: { notifications: 'paged' } },
      { ...open, name: 'notifications-live', mock: { notifications: 'live' } },
      {
        route,
        name: 'notifications-toast',
        fullPage: false,
        mock: { notifications: 'live' },
        waitFor: 'aside[aria-label="New notification"]',
      },
      { ...open, name: 'notifications-handoff', mock: { notifications: 'handoff' } },
      {
        ...open,
        name: 'notifications-loading',
        mock: { notifications: 'loading' },
        initScript: () => {
          Object.defineProperty(Notification, 'permission', { value: 'default' });
          const fetch = window.fetch.bind(window);
          window.fetch = (input, init) =>
            typeof input === 'string' && input.startsWith('/api/notifications?')
              ? new Promise<Response>(() => undefined)
              : fetch(input, init);
        },
      },
      {
        ...open,
        name: 'notifications-push-opt-in',
        mock: { webPush: 'configured' },
        waitForAfter: 'button:has-text("Enable push")',
      },
      {
        ...open,
        name: 'notifications-push-granted',
        mock: { webPush: 'configured' },
        waitForAfter: 'button:has-text("Enable push")',
        initScript: () => {
          Object.defineProperty(Notification, 'permission', { value: 'granted' });
        },
      },
      {
        ...open,
        name: 'notifications-push-denied',
        mock: { webPush: 'configured' },
        initScript: () => {
          Object.defineProperty(Notification, 'permission', { value: 'denied' });
        },
      },
      {
        ...open,
        name: 'notifications-push-enabled',
        mock: { webPush: 'configured' },
        clicks: [bell, 'button:has-text("Enable push")'],
        waitForAfter: 'button:has-text("Disable push")',
        initScript: () => {
          Object.defineProperty(Notification, 'permission', { value: 'granted' });
          const endpoint = 'https://push.example.com/device';
          const subscription: PushSubscription = {
            endpoint,
            expirationTime: null,
            options: { userVisibleOnly: true, applicationServerKey: null },
            getKey: () => null,
            unsubscribe: () => Promise.resolve(true),
            toJSON: () => ({
              endpoint,
              expirationTime: null,
              keys: { p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22) },
            }),
          };
          let current: PushSubscription | null = null;
          PushManager.prototype.subscribe = () => {
            current = subscription;
            return Promise.resolve(subscription);
          };
          PushManager.prototype.getSubscription = () => Promise.resolve(current);
        },
      },
      {
        ...open,
        name: 'notifications-push-unsupported',
        initScript: () => {
          Object.defineProperty(window, 'PushManager', { value: undefined });
        },
      },
    ],
  },
] satisfies readonly ShotGroup[];
