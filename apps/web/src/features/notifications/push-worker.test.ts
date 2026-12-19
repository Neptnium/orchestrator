import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { account } from '../../../test/fixtures/v2/auth/account';
import { pushFixture } from '../../../test/fixtures/v2/notifications/fixtures';
import { CHECK_VISIBLE_SESSION, pushPath } from './push-delivery';
import { pushOwner } from './push-owner';

vi.mock('./push-owner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./push-owner')>()),
  pushOwner: vi.fn(),
}));

const message = pushFixture.message;
const showNotification = vi.fn<(title: string, options: NotificationOptions) => Promise<void>>();
const setAppBadge = vi.fn<(count: number) => Promise<void>>();
const matchingWindow = {
  focused: true,
  visibilityState: 'visible',
  postMessage: (request: unknown, [port]: MessagePort[]) => {
    if (request === CHECK_VISIBLE_SESSION) {
      port?.postMessage({ path: pushPath(message.sessionId), focused: true });
    }
    port?.close();
  },
};
const matchAll = vi.fn<() => Promise<(typeof matchingWindow)[]>>();
const chromium = { brands: [{ brand: 'Chromium' }] };
const navigator = {
  setAppBadge,
  userAgentData: undefined as typeof chromium | undefined,
};
const worker = Object.assign(new EventTarget(), {
  clients: { matchAll },
  navigator,
  registration: { showNotification },
});

beforeAll(async () => {
  vi.stubGlobal('self', worker);
  await import('./push-worker');
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.clearAllMocks();
  navigator.userAgentData = undefined;
  vi.mocked(pushOwner).mockResolvedValue(account.id);
  showNotification.mockResolvedValue(undefined);
  setAppBadge.mockResolvedValue(undefined);
  matchAll.mockResolvedValue([matchingWindow]);
});

/**
 * Dispatch a push to the worker and wait for its work to finish.
 */
async function deliverPush(): Promise<void> {
  const waitUntil = vi.fn<(work: Promise<void>) => void>();
  const event = Object.assign(new Event('push'), { data: { json: () => message }, waitUntil });
  worker.dispatchEvent(event);
  const work = waitUntil.mock.calls[0]?.[0];
  if (work === undefined) throw new Error('The worker did not handle the push');
  await work;
}

describe('foreground Web Push', () => {
  it('requests quiet display for a focused matching client when the exemption is unknown', async () => {
    await deliverPush();

    expect(showNotification).toHaveBeenCalledWith(
      message.title,
      expect.objectContaining({ tag: message.notificationId, silent: true }),
    );
    expect(setAppBadge).toHaveBeenCalledWith(message.unreadCount);
  });

  it('suppresses Chromium display when a focused client reports the live target session', async () => {
    navigator.userAgentData = chromium;
    await deliverPush();

    expect(matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true });
    expect(showNotification).not.toHaveBeenCalled();
    expect(setAppBadge).toHaveBeenCalledWith(message.unreadCount);
  });

  it('shows a push when the matching client is unfocused', async () => {
    navigator.userAgentData = chromium;
    matchAll.mockResolvedValue([{ ...matchingWindow, focused: false }]);
    await deliverPush();
    expect(showNotification).toHaveBeenCalledOnce();
  });

  it('shows a push when the focused client is on a different SPA route', async () => {
    navigator.userAgentData = chromium;
    matchAll.mockResolvedValue([
      {
        ...matchingWindow,
        postMessage: (_request, [port]) => {
          port?.postMessage({ path: '/settings/notifications', focused: true });
          port?.close();
        },
      },
    ]);
    await deliverPush();
    expect(showNotification).toHaveBeenCalledOnce();
  });

  it('uses the default alert settings when no app window is open', async () => {
    matchAll.mockResolvedValue([]);
    await deliverPush();

    expect(showNotification).toHaveBeenCalledOnce();
    expect(showNotification.mock.calls[0]?.[1].silent).toBeUndefined();
  });

  it('ignores a queued push once the device has been unlinked', async () => {
    vi.mocked(pushOwner).mockResolvedValue(null);
    await deliverPush();

    expect(showNotification).not.toHaveBeenCalled();
    expect(setAppBadge).not.toHaveBeenCalled();
  });

  it('closes a notification from a previous owner without opening a session', async () => {
    vi.mocked(pushOwner).mockResolvedValue(null);
    const close = vi.fn();
    const waitUntil = vi.fn<(work: Promise<void>) => void>();
    worker.dispatchEvent(
      Object.assign(new Event('notificationclick'), {
        notification: { close, data: { owner: account.id, sessionId: message.sessionId } },
        waitUntil,
      }),
    );
    const work = waitUntil.mock.calls[0]?.[0];
    if (work === undefined) throw new Error('The worker did not handle the click');
    await work;

    expect(close).toHaveBeenCalledOnce();
    expect(matchAll).not.toHaveBeenCalled();
  });
});
