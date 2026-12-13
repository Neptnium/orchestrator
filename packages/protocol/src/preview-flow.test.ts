import { expect, it, vi } from 'vitest';
import { PreviewFlow } from './preview-flow.js';

it('waits for one chunk of credit, then releases stalled streams at the idle deadline', async () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn(() => true);
    const close = vi.fn();
    const flow = new PreviewFlow({ id: 'preview', send, close, write: vi.fn(), end: vi.fn() }, 100);
    const first = flow.sendData('YQ==');
    flow.receive({ type: 'preview.ack', streamId: 'preview' });
    await expect(first).resolves.toBe(true);
    const stalled = flow.sendData('Yg==');
    await vi.advanceTimersByTimeAsync(100);
    await expect(stalled).resolves.toBe(false);
    expect(send).toHaveBeenLastCalledWith({
      type: 'preview.abort',
      streamId: 'preview',
      reason: 'timeout',
    });
    expect(close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
