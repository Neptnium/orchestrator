import {
  type UsageLimitState,
  UsageLimitStateSchema,
  UsageLimitStatusSchema,
  usageLimitStatusPath,
} from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiRequestError, apiJson } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { formatTokens, formatUsd } from './model';

/** Reset times, in the viewer's time zone: a date and a time, never ambiguous. */
const resetFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/**
 * Reads the limit a refused send names, from the server's `budget_exhausted`
 * refusal (its scope, window, amount and reset).
 * @param error - The send's error.
 * @returns The reached limit, or null for any other error.
 */
function refusedLimit(error: unknown): UsageLimitState | null {
  if (!(error instanceof ApiRequestError) || error.status !== 429) return null;
  const body = error.body;
  if (typeof body !== 'object' || body === null) return null;
  const refusal = body as Record<string, unknown>;
  if (refusal.code !== 'budget_exhausted') return null;
  const parsed = UsageLimitStateSchema.safeParse({
    scope: refusal.scope,
    label: refusal.label,
    window: refusal.window,
    unit: refusal.unit,
    used: String(refusal.limit),
    limit: String(refusal.limit),
    percent: 100,
    exceeded: true,
    resetsAt: refusal.resetsAt,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * Tells whether a send failed on a usage limit, which {@link UsageLimitBanner}
 * shows: the composer then shows no error of its own.
 * @param error - The send's error.
 * @returns True for a `budget_exhausted` refusal naming its limit.
 */
export function isUsageLimitRefusal(error: unknown): boolean {
  return refusedLimit(error) !== null;
}

/** Props of {@link UsageLimitBanner}. */
export interface UsageLimitBannerProps {
  /** Session whose next turn the limits apply to. */
  sessionId: string;
  /** The last send's error; a usage limit refusal is shown here, once. */
  refusal?: unknown;
}

/**
 * Warns above the composer when a usage limit that applies to the session's
 * next turn is near or reached.
 *
 * @remarks
 * Reads `GET /api/sessions/:id/usage-limits` once a minute. A refused send
 * (`refusal`) speaks instead until a status fetched after it arrives (it asks
 * for one at once) and never past its reset: a limit raised or reset since
 * clears it. A reached limit is said once. The reset is a date and time in
 * the viewer's time zone. Renders nothing while
 * no limit is at its warning threshold, or when the request fails.
 *
 * @param props - Session and the last send's error.
 * @returns The banner, or null.
 */
export function UsageLimitBanner({ sessionId, refusal = null }: UsageLimitBannerProps) {
  const queryClient = useQueryClient();
  const { data, dataUpdatedAt } = useQuery({
    queryKey: ['usage-limits', sessionId],
    queryFn: ({ signal }) =>
      apiJson('GET', usageLimitStatusPath(sessionId), UsageLimitStatusSchema, undefined, signal),
    refetchInterval: 60_000,
    retry: false,
  });
  // The status reading the refusal arrived over: a status fetched after it
  // (asked for at once, not at the next poll) replaces the refusal.
  const [seen, setSeen] = useState<{ refusal: unknown; statusAt: number } | null>(null);
  if (refusal !== (seen?.refusal ?? null)) {
    setSeen(refusal === null ? null : { refusal, statusAt: dataUpdatedAt });
  }
  useEffect(() => {
    if (refusedLimit(refusal) !== null)
      void queryClient.invalidateQueries({ queryKey: ['usage-limits', sessionId] });
  }, [refusal, queryClient, sessionId]);
  const now = useNow(60_000);
  const refused = refusedLimit(refusal);
  const current =
    refused !== null &&
    Date.parse(refused.resetsAt) > now &&
    (seen === null || seen.refusal !== refusal || dataUpdatedAt <= seen.statusAt)
      ? refused
      : null;
  const limit = current ?? data?.limits[0];
  if (limit === undefined) return null;
  const amount =
    limit.unit === 'usd' ? formatUsd(limit.limit) : `${formatTokens(limit.limit)} tokens`;
  const window = limit.window === 'day' ? 'daily' : 'monthly';
  const scope =
    limit.scope === 'member' && limit.label === 'you'
      ? 'Your'
      : limit.scope === 'agent_account'
        ? `The agent account "${limit.label}"`
        : `The ${limit.scope} "${limit.label}"`;
  const reset = resetFormat.format(new Date(limit.resetsAt));
  return (
    <p
      role="status"
      data-usage-limit-banner
      className={cx(
        'm-0 mb-2 flex items-start gap-2 rounded-control border px-3 py-2 text-secondary',
        limit.exceeded ? 'border-red/40 text-red' : 'border-orange/40 text-orange',
      )}
    >
      <Icon name="info" size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span>
        {scope} {window} limit of {amount}{' '}
        {limit.exceeded
          ? `is reached: new messages are refused until ${reset}.`
          : `is ${String(Math.round(limit.percent))}% used. It resets ${reset}.`}
      </span>
    </p>
  );
}
