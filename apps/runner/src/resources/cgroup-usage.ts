import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RUNNER_RESOURCE_USAGE_INTERVAL_MS, type RunnerResourceUsageMessage } from '@app/protocol';

/** Where a container sees its own cgroup v2 hierarchy (its cgroup namespace root). */
export const CGROUP_ROOT = '/sys/fs/cgroup';

/** One reading of the sandbox's cgroup v2 counters. */
export interface CgroupReading {
  /** `usage_usec` of `cpu.stat`: CPU time used since the cgroup started. */
  usageUsec: number;
  /** `memory.current`, in bytes. */
  memoryBytes: number;
  /** `memory.max` in bytes, or null for `max`. */
  memoryLimitBytes: number | null;
  /** `cpu.max` quota over period, in cores, or null for `max`. */
  cpuLimitCores: number | null;
  /** Monotonic time of the reading, in milliseconds. */
  atMs: number;
}

function positiveInteger(text: string): number | null {
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Reads the cgroup v2 counters of the process's own cgroup.
 *
 * @param root - Directory holding `cpu.stat`, `memory.current`, `memory.max`
 *   and `cpu.max` (the container's `/sys/fs/cgroup`).
 * @param atMs - Monotonic time to record with the reading.
 * @returns The reading, or null when the files are absent or malformed (cgroup
 *   v1, a host without a cgroup namespace): the runner then reports nothing.
 */
export async function readCgroup(
  root: string = CGROUP_ROOT,
  atMs: number = performance.now(),
): Promise<CgroupReading | null> {
  let texts: string[];
  try {
    texts = await Promise.all(
      ['cpu.stat', 'memory.current', 'memory.max', 'cpu.max'].map((name) =>
        readFile(join(root, name), 'utf8'),
      ),
    );
  } catch {
    return null;
  }
  const [cpuStat = '', current = '', memoryMax = '', cpuMax = ''] = texts.map((text) =>
    text.trim(),
  );
  const usage = /^usage_usec (\d+)$/m.exec(cpuStat)?.[1];
  const usageUsec = usage === undefined ? NaN : Number(usage);
  const memoryBytes = Number(current);
  if (!Number.isSafeInteger(usageUsec) || !Number.isSafeInteger(memoryBytes) || memoryBytes < 0)
    return null;
  const [quota = '', period = ''] = cpuMax.split(/\s+/);
  const quotaUsec = quota === 'max' ? null : positiveInteger(quota);
  const periodUsec = positiveInteger(period);
  return {
    usageUsec,
    memoryBytes,
    memoryLimitBytes: memoryMax === 'max' ? null : positiveInteger(memoryMax),
    cpuLimitCores: quotaUsec === null || periodUsec === null ? null : quotaUsec / periodUsec,
    atMs,
  };
}

/**
 * Builds the `resources.usage` message from two consecutive readings.
 *
 * @param previous - The earlier reading.
 * @param current - The newer reading.
 * @returns The message: CPU is the average number of cores used between them.
 */
export function usageMessage(
  previous: CgroupReading,
  current: CgroupReading,
): RunnerResourceUsageMessage {
  const elapsedUsec = (current.atMs - previous.atMs) * 1000;
  const usedUsec = Math.max(0, current.usageUsec - previous.usageUsec);
  const cpuCores = elapsedUsec > 0 ? Math.min(10_000, usedUsec / elapsedUsec) : 0;
  return {
    type: 'resources.usage',
    cpuCores: Math.round(cpuCores * 1000) / 1000,
    memoryBytes: current.memoryBytes,
    memoryLimitBytes: current.memoryLimitBytes,
    cpuLimitCores: current.cpuLimitCores,
  };
}

/** Options of {@link ResourceUsageReporter}. */
export interface ResourceUsageReporterOptions {
  /** Sends a message on the current connection; false when it was not sent. */
  send: (message: RunnerResourceUsageMessage) => boolean;
  /** Cgroup directory, {@link CGROUP_ROOT} by default. */
  root?: string;
  /** Interval between two messages, {@link RUNNER_RESOURCE_USAGE_INTERVAL_MS} by default. */
  intervalMs?: number;
  /** Called once each reading has been handled (sent or not); for tests. */
  onSample?: () => void;
}

/**
 * Sends the sandbox's cgroup usage every interval while a connection whose
 * server stores samples is open.
 *
 * @remarks
 * The runner reads its own counters, so the server never queries the
 * container engine for statistics and the same code serves Docker and
 * Kubernetes. A missing or unreadable cgroup sends nothing.
 */
export class ResourceUsageReporter {
  private timer: NodeJS.Timeout | null = null;
  private previous: CgroupReading | null = null;
  private generation = 0;

  /**
   * Creates a stopped reporter.
   * @param options - Where to send and read.
   */
  constructor(private readonly options: ResourceUsageReporterOptions) {}

  /** Starts sampling; the first message follows one interval later. No-op when started. */
  start(): void {
    if (this.timer !== null) return;
    const generation = ++this.generation;
    void this.sample(generation, false);
    this.timer = setInterval(() => {
      void this.sample(generation, true);
    }, this.options.intervalMs ?? RUNNER_RESOURCE_USAGE_INTERVAL_MS);
    this.timer.unref();
  }

  /** Stops sampling (connection closed, runner stopping). */
  stop(): void {
    this.generation += 1;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.previous = null;
  }

  private async sample(generation: number, send: boolean): Promise<void> {
    try {
      const current = await readCgroup(this.options.root);
      if (generation !== this.generation) return;
      const previous = this.previous;
      this.previous = current;
      if (!send || current === null || previous === null) return;
      this.options.send(usageMessage(previous, current));
    } finally {
      this.options.onSample?.();
    }
  }
}
