import { UsageLimitStatusSchema, usageLimitStatusPath } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { apiJson } from '../../lib/http';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { formatTokens, formatUsd } from './model';

const resetFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

/**
 * Warns above the composer when a usage limit that applies to the session's
 * next turn is near or reached.
 *
 * @remarks
 * Reads `GET /api/sessions/:id/usage-limits` once a minute; renders nothing
 * while no limit is at its warning threshold, or when the request fails.
 *
 * @param props - Session whose next turn the limits apply to.
 * @returns The banner, or null.
 */
export function UsageLimitBanner({ sessionId }: { sessionId: string }) {
  const { data } = useQuery({
    queryKey: ['usage-limits', sessionId],
    queryFn: ({ signal }) =>
      apiJson('GET', usageLimitStatusPath(sessionId), UsageLimitStatusSchema, undefined, signal),
    refetchInterval: 60_000,
    retry: false,
  });
  const limit = data?.limits[0];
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
