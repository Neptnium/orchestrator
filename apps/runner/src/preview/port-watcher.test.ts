import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseListeners, PortWatcher } from './port-watcher.js';

function entry(address: string, state: string, inode: number): string {
  return `0: ${address} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 1000 0 ${inode} 1 00000000`;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('sandbox listener snapshots', () => {
  it('reads only TCP listeners reachable via IPv4 loopback', () => {
    const table = [
      entry('0100007F:1435', '0A', 42),
      entry('00000000:1F90', '0A', 43),
      entry('0100007F:1388', '01', 44),
      entry('0A0112AC:1400', '0A', 45),
      'invalid input',
    ].join('\n');
    expect(parseListeners(table)).toEqual([
      [5173, '42'],
      [8080, '43'],
    ]);
    expect(parseListeners(entry('00000000000000000000000000000000:1435', '0A', 46), true)).toEqual([
      [5173, '46'],
    ]);
    expect(parseListeners(entry('00000000000000000000000001000000:1435', '0A', 46), true)).toEqual(
      [],
    );
  });

  it('reports opens and closes, excludes DevTools and rechecks every dial', async () => {
    vi.useFakeTimers();
    let ports = [5173, 9222];
    let chromium: Set<number> | null = new Set([9222]);
    const publish = vi.fn((_ports: number[]) => true);
    const watcher = new PortWatcher(
      () => chromium,
      publish,
      () => Promise.resolve(ports),
    );
    watcher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(publish.mock.calls).toEqual([[[5173]]]);
    expect(await watcher.allows(5173)).toBe(true);
    expect(await watcher.allows(9222)).toBe(false);
    ports = [8080, 9222];
    expect(await watcher.allows(5173)).toBe(false);
    expect(await watcher.allows(8080)).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenLastCalledWith([8080]);
    chromium = null;
    expect(await watcher.allows(8080)).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish.mock.calls).toEqual([[[5173]], [[8080]]]);
    chromium = new Set([9222]);
    ports = [9222];
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenLastCalledWith([]);
    watcher.stop();
    expect(await watcher.allows(8080)).toBe(false);
  });
});
