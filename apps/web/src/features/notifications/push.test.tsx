// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { pushFixture } from '../../../test/fixtures/v2/notifications/fixtures';
import { error } from '../../../test/fixtures/v2/responses';
import { rotatePushSubscription } from './push';

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, 'serviceWorker');
  vi.unstubAllGlobals();
});

/**
 * Install a mock PushManager and browser permission.
 *
 * @param permission - The initial permission for this origin.
 * @param accepted - What the user selects when prompted.
 * @returns Spies and the serializable subscription.
 */
function installPush(
  permission: NotificationPermission,
  accepted: NotificationPermission = 'granted',
) {
  let subscribed: PushSubscription | null = null;
  const unsubscribe = vi.fn(() => {
    subscribed = null;
    return Promise.resolve(true);
  });
  const subscription: PushSubscription = {
    endpoint: pushFixture.subscription.endpoint,
    expirationTime: null,
    options: { userVisibleOnly: true, applicationServerKey: null },
    getKey: () => null,
    toJSON: () => pushFixture.subscription,
    unsubscribe,
  };
  const getSubscription = vi.fn(() => Promise.resolve(subscribed));
  const subscribe = vi.fn<PushManager['subscribe']>(() => {
    subscribed = subscription;
    return Promise.resolve(subscription);
  });
  const requestPermission = vi.fn(() => {
    permission = accepted;
    return Promise.resolve(permission);
  });
  const registration = { pushManager: { getSubscription, subscribe } };
  const workers = Object.assign(new EventTarget(), {
    startMessages: vi.fn(),
    getRegistration: vi.fn(() => Promise.resolve(registration)),
    register: vi.fn(() => Promise.resolve(registration)),
    ready: Promise.resolve(registration),
  });
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: workers });
  vi.stubGlobal('PushManager', vi.fn());
  vi.stubGlobal('Notification', {
    get permission() {
      return permission;
    },
    requestPermission,
  });
  return { subscription, subscribe, unsubscribe, requestPermission, workers };
}

/**
 * Open the bell and wait for device settings to load.
 *
 * @param configured - Whether the server exposes a public key.
 * @returns The mock app.
 */
async function openPush(configured: true | 'missing' | false = true) {
  const app = await renderApp({
    route: '/',
    mock: { webPush: configured === true ? 'configured' : configured || undefined },
  });
  const bell = document.querySelector<HTMLElement>(
    'button[aria-label^="Notifications"][aria-haspopup="dialog"]',
  );
  if (bell === null) throw new Error('Notification bell is missing');
  click(bell);
  await waitFor(() => hasText('Web Push') && !hasText('Checking push availability'));
  return app;
}

describe('device push opt-in', () => {
  it('only prompts on Enable, registers the browser key and removes the subscription on Disable', async () => {
    const browser = installPush('default');
    const app = await openPush();
    expect(browser.requestPermission).not.toHaveBeenCalled();
    expect(browser.subscribe).not.toHaveBeenCalled();
    expect(browser.workers.register).toHaveBeenCalledWith('/push-worker.js', {
      type: 'module',
      scope: '/',
    });

    click(button('Enable push'));
    expect(browser.requestPermission).toHaveBeenCalledOnce();
    await waitFor(() => named('button', 'Disable push'));
    expect(browser.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: Uint8Array.from([4, ...Array<number>(64).fill(0)]),
    });
    expect(app.requests).toContainEqual({
      method: 'POST',
      path: '/api/push/subscriptions',
      body: pushFixture.subscription,
    });

    click(button('Disable push'));
    await waitFor(() => named('button', 'Enable push'));
    expect(browser.unsubscribe).toHaveBeenCalledOnce();
    expect(app.requests).toContainEqual({
      method: 'POST',
      path: '/api/push/unsubscribe',
      body: { endpoint: pushFixture.subscription.endpoint },
    });
  });

  it('supports a previously granted browser without prompting or subscribing automatically', async () => {
    const browser = installPush('granted');
    await openPush();
    expect(hasText('Browser permission is on.')).toBe(true);
    expect(browser.subscribe).not.toHaveBeenCalled();
    click(button('Enable push'));
    await waitFor(() => named('button', 'Disable push'));
    expect(browser.subscribe).toHaveBeenCalledOnce();
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });

  it('reports a denied prompt and does not subscribe', async () => {
    const browser = installPush('default', 'denied');
    const app = await openPush();
    click(button('Enable push'));
    await waitFor(() => hasText('Notifications are blocked'));
    expect(browser.subscribe).not.toHaveBeenCalled();
    expect(app.requests.some(({ path }) => path === '/api/push/subscriptions')).toBe(false);
  });

  it('never prompts again when the browser already denied permission', async () => {
    const browser = installPush('denied');
    await openPush();
    expect(hasText('Notifications are blocked')).toBe(true);
    expect(named('button', 'Enable push')).toBeNull();
    expect(browser.workers.register).not.toHaveBeenCalled();
  });

  it('reports unsupported browsers', async () => {
    await openPush();
    expect(hasText('does not support push')).toBe(true);
    expect(named('button', 'Enable push')).toBeNull();
  });

  it.each([false, 'missing'] as const)('reports an unavailable server (%s)', async (configured) => {
    const browser = installPush('default');
    await openPush(configured);
    expect(hasText('Push is unavailable on this server.')).toBe(true);
    expect(named('button', 'Enable push')).toBeNull();
    expect(browser.workers.register).not.toHaveBeenCalled();
  });

  it('rolls back a newly created browser subscription when server registration fails', async () => {
    const browser = installPush('granted');
    const app = await renderApp({
      route: '/',
      mock: { webPush: 'configured' },
      respond: ({ pathname }) =>
        pathname === '/api/push/subscriptions'
          ? error(503, 'Unavailable', 'Temporary failure')
          : undefined,
    });
    click(button('Notifications, 2 unread'));
    const enable = await waitFor(() => named('button', 'Enable push'));
    click(enable);
    await waitFor(() => hasText('Could not update Web Push.'));
    expect(browser.unsubscribe).toHaveBeenCalledOnce();
    expect(app.requests.some(({ path }) => path === '/api/push/subscriptions')).toBe(true);
  });

  it('registers a rotated subscription before retiring the old endpoint', async () => {
    const browser = installPush('granted');
    const app = await renderApp({ route: '/' });
    const previous = Object.assign({}, browser.subscription, {
      endpoint: 'https://push.example.com/old-device',
    });
    await rotatePushSubscription({ subscribe: browser.subscribe }, previous, browser.subscription);
    expect(
      app.requests.filter(({ method, path }) => method === 'POST' && path.startsWith('/api/push')),
    ).toEqual([
      { method: 'POST', path: '/api/push/subscriptions', body: pushFixture.subscription },
      { method: 'POST', path: '/api/push/unsubscribe', body: { endpoint: previous.endpoint } },
    ]);
    expect(browser.subscribe).not.toHaveBeenCalled();
  });
});
