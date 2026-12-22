import {
  APPROVAL_MODE_INFO,
  AGENT_DRIVER_IDS,
  type AdminSandboxAction,
  type AdminSandboxRow,
  type AgentDriverId,
  type ApprovalMode,
  type SandboxStatus,
} from '@app/protocol';
import { formatDuration } from '../../lib/format';

/** Share of a limit from which the usage bar turns amber. */
export const HIGH_USAGE_RATIO = 0.8;

/** A sample older than this is shown as stale, in milliseconds (three runner intervals). */
export const STALE_SAMPLE_MS = 30_000;

/** Label of each approval mode, as the composer's approval menu names them. */
export const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
  approve_for_me: APPROVAL_MODE_INFO.approve_for_me.label,
  auto: APPROVAL_MODE_INFO.auto.label,
  auto_approve: APPROVAL_MODE_INFO.auto_approve.label,
};

/** How freely a sandbox's agent works, as the admin screen names it. */
export type SandboxMode = 'standard' | 'autonomous' | 'locked-down';

/** Label of each {@link SandboxMode}. */
export const SANDBOX_MODE_LABELS: Record<SandboxMode, string> = {
  standard: 'Standard',
  autonomous: 'Autonomous',
  'locked-down': 'Locked-down',
};

/**
 * The mode of a sandbox from its session's approval mode and its egress.
 *
 * @param approval - The session's approval mode.
 * @param egress - The sandbox's egress mode.
 * @returns `autonomous` when the agent never asks (`auto_approve`);
 *   `locked-down` when it asks before risky tools (`approve_for_me`) and
 *   reaches allowlisted hosts only (`restricted`); `standard` otherwise.
 */
export function sandboxMode(approval: ApprovalMode, egress: 'open' | 'restricted'): SandboxMode {
  if (approval === 'auto_approve') return 'autonomous';
  if (approval === 'approve_for_me' && egress === 'restricted') return 'locked-down';
  return 'standard';
}

/** Label of each listed status. */
export const STATUS_LABELS: Partial<Record<SandboxStatus, string>> = {
  provisioning: 'Provisioning',
  starting: 'Starting',
  running: 'Running',
  stopping: 'Stopping',
  idle_stopping: 'Suspending',
  sleeping: 'Suspended',
  waking: 'Waking',
  wake_failed: 'Wake failed',
};

/** Verb and past participle of each action, for buttons and notices. */
export const ACTION_TEXT: Record<AdminSandboxAction, { verb: string; done: string }> = {
  sleep: { verb: 'Suspend', done: 'suspension requested' },
  wake: { verb: 'Wake', done: 'wake requested' },
  stop: { verb: 'Stop', done: 'stop requested' },
  reset: { verb: 'Reset', done: 'reset to a clean image requested' },
};

/**
 * Formats bytes in binary gigabytes the way the reference does ("3.1", "16").
 *
 * @param bytes - A size.
 * @returns One decimal under 10 GB, whole numbers above.
 */
export function gigabytes(bytes: number): string {
  const value = bytes / 1024 ** 3;
  if (value >= 10) return String(Math.round(value));
  const rounded = Math.round(value * 10) / 10;
  return rounded === 0 && bytes > 0 ? '<0.1' : String(rounded);
}

/**
 * Formats CPU cores ("2", "1.5", "0.25").
 *
 * @param cores - Cores.
 * @returns At most two decimals, no trailing zeros.
 */
export function cores(cores: number): string {
  return String(Math.round(cores * 100) / 100);
}

/** What the CPU / mem cell shows. */
export interface UsageView {
  /** Main text: `2 vCPU · 3.1/8 GB`. */
  text: string;
  /** Fill of the bar, 0 to 1: the higher of the CPU and memory ratios; null without a sample. */
  ratio: number | null;
  /** Whether either ratio reached {@link HIGH_USAGE_RATIO}. */
  high: boolean;
  /** Whether the sample is older than {@link STALE_SAMPLE_MS}. */
  stale: boolean;
  /** Longer text for the tooltip and screen readers. */
  detail: string;
}

/**
 * Builds the CPU / mem cell of a row.
 *
 * @param row - The sandbox.
 * @param now - Current time, for staleness.
 * @returns The view.
 */
export function usageView(row: AdminSandboxRow, now: number): UsageView {
  const cpuLimit = row.usage?.cpuLimitCores ?? row.granted?.cpus ?? null;
  const memoryLimit = row.usage?.memoryLimitBytes ?? row.granted?.memoryBytes ?? null;
  const cpuText = cpuLimit === null ? '' : `${cores(cpuLimit)} vCPU`;
  if (row.usage === null) {
    const granted = memoryLimit === null ? '' : `${gigabytes(memoryLimit)} GB`;
    const text = [cpuText, granted].filter(Boolean).join(' · ') || 'Not granted yet';
    return { text, ratio: null, high: false, stale: false, detail: `${text}. No live data.` };
  }
  const cpuRatio = cpuLimit === null ? 0 : row.usage.cpuCores / cpuLimit;
  const memoryRatio = memoryLimit === null ? 0 : row.usage.memoryBytes / memoryLimit;
  const ratio = Math.min(1, Math.max(cpuRatio, memoryRatio));
  const memoryText =
    memoryLimit === null
      ? `${gigabytes(row.usage.memoryBytes)} GB`
      : `${gigabytes(row.usage.memoryBytes)}/${gigabytes(memoryLimit)} GB`;
  const stale = now - Date.parse(row.usage.sampledAt) > STALE_SAMPLE_MS;
  return {
    text: [cpuText, memoryText].filter(Boolean).join(' · '),
    ratio,
    high: ratio >= HIGH_USAGE_RATIO,
    stale,
    detail:
      `CPU ${cores(row.usage.cpuCores)} of ${cpuLimit === null ? 'unlimited' : cores(cpuLimit)} cores, ` +
      `memory ${gigabytes(row.usage.memoryBytes)} of ${memoryLimit === null ? 'unlimited' : `${gigabytes(memoryLimit)} GB`}` +
      (stale ? '. Last sample is more than 30 seconds old.' : '.'),
  };
}

/**
 * Uptime of a sandbox's current compute unit ("41m", "2h 12m").
 *
 * @param row - The sandbox.
 * @param now - Current time.
 * @returns The uptime, or a dash when it has not started or is suspended.
 */
export function uptime(row: AdminSandboxRow, now: number): string {
  if (row.startedAt === null || row.status === 'sleeping' || row.status === 'wake_failed')
    return '–';
  const ms = now - Date.parse(row.startedAt);
  if (ms < 60_000) return formatDuration(ms);
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

/**
 * The agent driver of a row's session, when it is a known driver.
 *
 * @param row - The sandbox.
 * @returns The driver id, or null for a sandbox without a session or an unknown driver.
 */
export function driverOf(row: AdminSandboxRow): AgentDriverId | null {
  const driver = row.session?.driver;
  return AGENT_DRIVER_IDS.find((id) => id === driver) ?? null;
}

/**
 * Name of the row's agent column: the session title, its branch, or the sandbox id.
 *
 * @param row - The sandbox.
 * @returns The name.
 */
export function rowName(row: AdminSandboxRow): string {
  const title = row.session?.title.trim();
  if (title !== undefined && title !== '') return title;
  return row.session?.branch ?? `Sandbox ${row.sandboxId.slice(0, 8)}`;
}

/**
 * Actions a row's state allows.
 *
 * @param row - The sandbox.
 * @returns The actions, in menu order.
 */
export function allowedActions(row: AdminSandboxRow): AdminSandboxAction[] {
  if (row.status === 'running') return ['sleep', 'stop', 'reset'];
  if (row.status === 'sleeping' || row.status === 'wake_failed') return ['wake', 'stop', 'reset'];
  if (row.status === 'stopping') return [];
  return ['stop'];
}
