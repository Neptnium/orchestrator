import { describe, expect, it } from 'vitest';
import { pushFixture } from '../../../test/fixtures/v2/notifications/fixtures';
import { isSessionVisible, pushClickTarget, pushDelivery, pushPath } from './push-delivery';

describe('push delivery', () => {
  it('uses only the validated payload for display and derives the same-origin target', () => {
    const message = pushFixture.message;
    expect(pushDelivery(message)).toEqual({
      message,
      notification: {
        body: `${message.body}\n${message.context}`,
        data: message.sessionId,
        icon: '/icons/icon-192.png',
        tag: message.notificationId,
      },
    });
    expect(pushPath(message.sessionId)).toBe(`/sessions/${message.sessionId ?? ''}`);
    expect(pushPath(null)).toBe('/#notifications');
    expect(pushPath('https://outside.example.com')).toBe('/#notifications');
    expect(pushDelivery({ ...message, title: undefined })).toBeNull();
  });

  it('suppresses only a visible, focused copy of the affected session', () => {
    const { sessionId } = pushFixture.message;
    const path = pushPath(sessionId);
    expect(
      isSessionVisible(sessionId, [
        { path, focused: false },
        { path: '/', focused: true },
      ]),
    ).toBe(false);
    expect(isSessionVisible(sessionId, [{ path: `${path}#latest`, focused: true }])).toBe(true);
    expect(isSessionVisible(null, [{ path: '/#notifications', focused: true }])).toBe(false);
  });

  it('prefers an existing target tab, then a different app tab, then a new window', () => {
    const path = pushPath(pushFixture.message.sessionId);
    const current = { path: '/' };
    const exact = { path };
    expect(pushClickTarget([current, exact], path)).toEqual({ client: exact, navigate: false });
    expect(pushClickTarget([current], path)).toEqual({ client: current, navigate: true });
    expect(pushClickTarget([], path)).toBeNull();
  });
});
