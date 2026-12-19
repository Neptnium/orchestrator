import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerMessageSchema } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCgroup, ResourceUsageReporter, usageMessage } from './cgroup-usage.js';

let root: string;

async function cgroup(files: Record<string, string>): Promise<void> {
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(root, name), text)));
}

const limited = {
  'cpu.stat': 'usage_usec 2000000\nuser_usec 1500000\nsystem_usec 500000\n',
  'memory.current': '3221225472\n',
  'memory.max': '8589934592\n',
  'cpu.max': '200000 100000\n',
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orch-cgroup-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

describe('readCgroup', () => {
  it('reads usage and limits of cgroup v2 files', async () => {
    await cgroup(limited);
    expect(await readCgroup(root, 5)).toEqual({
      usageUsec: 2_000_000,
      memoryBytes: 3_221_225_472,
      memoryLimitBytes: 8_589_934_592,
      cpuLimitCores: 2,
      atMs: 5,
    });
  });

  it('reports unlimited CPU and memory as null', async () => {
    await cgroup({ ...limited, 'memory.max': 'max\n', 'cpu.max': 'max 100000\n' });
    expect(await readCgroup(root, 0)).toMatchObject({
      memoryLimitBytes: null,
      cpuLimitCores: null,
    });
  });

  it('returns null without cgroup v2 files or with malformed counters', async () => {
    expect(await readCgroup(root)).toBeNull();
    await cgroup({ ...limited, 'cpu.stat': 'user_usec 4\n' });
    expect(await readCgroup(root)).toBeNull();
    await cgroup({ ...limited, 'memory.current': 'lots\n' });
    expect(await readCgroup(root)).toBeNull();
  });
});

describe('usageMessage', () => {
  it('averages the cores used between two readings, as a valid runner message', () => {
    const base = { memoryBytes: 1024, memoryLimitBytes: null, cpuLimitCores: 2 };
    const message = usageMessage(
      { ...base, usageUsec: 1_000_000, atMs: 0 },
      { ...base, usageUsec: 16_000_000, atMs: 10_000 },
    );
    expect(message).toEqual({
      type: 'resources.usage',
      cpuCores: 1.5,
      memoryBytes: 1024,
      memoryLimitBytes: null,
      cpuLimitCores: 2,
    });
    expect(RunnerMessageSchema.parse(message)).toEqual(message);
  });

  it('never reports negative usage after a counter reset', () => {
    const base = { memoryBytes: 0, memoryLimitBytes: null, cpuLimitCores: null };
    expect(
      usageMessage({ ...base, usageUsec: 9, atMs: 0 }, { ...base, usageUsec: 1, atMs: 0 }).cpuCores,
    ).toBe(0);
  });
});

describe('ResourceUsageReporter', () => {
  it('sends one sample per interval after the first, and nothing once stopped', async () => {
    await cgroup(limited);
    // The interval is driven by hand; each reading is awaited, so the count
    // does not depend on how fast the machine runs.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let settled = 0;
    const sampled = async (count: number) => {
      for (let wait = 0; settled < count; wait += 1) {
        if (wait > 2000) throw new Error(`Only ${String(settled)} readings settled`);
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const send = vi.fn(() => true);
    const reporter = new ResourceUsageReporter({
      send,
      root,
      intervalMs: 1000,
      onSample: () => {
        settled += 1;
      },
    });
    reporter.start();
    await sampled(1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    await sampled(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toEqual([
      expect.objectContaining({ type: 'resources.usage', memoryBytes: 3_221_225_472 }),
    ]);
    vi.advanceTimersByTime(1000);
    await sampled(3);
    expect(send).toHaveBeenCalledTimes(2);
    reporter.stop();
    vi.advanceTimersByTime(5000);
    expect(vi.getTimerCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(settled).toBe(3);
  });

  it('sends nothing when the cgroup cannot be read', async () => {
    const send = vi.fn(() => true);
    const reporter = new ResourceUsageReporter({ send, root, intervalMs: 10 });
    reporter.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    reporter.stop();
    expect(send).not.toHaveBeenCalled();
  });
});
