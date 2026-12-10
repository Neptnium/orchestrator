import type { SessionStatus } from '@app/protocol';
import { SESSION_STATUS_LABELS, SESSION_STATUS_TONES, type StatusTone } from '../lib/status';

const TONE_CLASSES: Record<StatusTone, string> = {
  neutral:
    'bg-zinc-100 text-zinc-700 ring-zinc-300 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-600',
  info: 'bg-sky-50 text-sky-800 ring-sky-300 dark:bg-sky-950 dark:text-sky-200 dark:ring-sky-700',
  success:
    'bg-emerald-50 text-emerald-800 ring-emerald-300 dark:bg-emerald-950 dark:text-emerald-200 dark:ring-emerald-700',
  warning:
    'bg-amber-50 text-amber-900 ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-700',
  danger: 'bg-red-600 text-white ring-red-700 dark:bg-red-600 dark:text-white dark:ring-red-400',
};

/** Props of {@link StatusBadge}. */
export interface StatusBadgeProps {
  /** Text of the badge. */
  label: string;
  /** Color family. */
  tone: StatusTone;
  /** Shows a pulsing dot, for statuses that are in progress. */
  pulse?: boolean;
}

/**
 * Small rounded label showing a status.
 *
 * @param props - Label, tone and pulse flag.
 * @returns The badge.
 */
export function StatusBadge({ label, tone, pulse = false }: StatusBadgeProps) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${TONE_CLASSES[tone]}`}
    >
      {pulse && (
        <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-current" />
      )}
      {label}
    </span>
  );
}

/**
 * Badge of a session status, red for crashed and failed.
 *
 * @param props - The status.
 * @returns The badge.
 */
export function SessionStatusBadge({ status }: { status: SessionStatus }) {
  const pulse = status === 'provisioning' || status === 'running' || status === 'stopping';
  return (
    <StatusBadge
      label={SESSION_STATUS_LABELS[status]}
      tone={SESSION_STATUS_TONES[status]}
      pulse={pulse}
    />
  );
}
