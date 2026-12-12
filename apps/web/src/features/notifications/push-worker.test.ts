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
const navigator = {
  setAppBadge,
  userAgentData: undefined as { brands: { brand: string }[] } | undefined,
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
  it('displays each push silently when the visible-tab exemption is unavailable', async () => {
    for (let count = 0; count < 3; count += 1) await deliverPush();

    expect(showNotification).toHaveBeenCalledTimes(3);
    expect(showNotification).toHaveBeenLastCalledWith(
      message.title,
      expect.objectContaining({ tag: message.notificationId, silent: true }),
    );
    expect(setAppBadge).toHaveBeenLastCalledWith(message.unreadCount);
  });

  it('suppresses the display in Chromium when the target session is visible and focused', async () => {
    navigator.userAgentData = { brands: [{ brand: 'Chromium' }] };
    await deliverPush();

    expect(showNotification).not.toHaveBeenCalled();
    expect(setAppBadge).toHaveBeenCalledWith(message.unreadCount);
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
