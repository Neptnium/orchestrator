import {
  AgentCatalogBusyErrorSchema,
  AgentCatalogRefreshSchema,
  agentCatalogRefreshPath,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { formatRelativeTime } from '../../lib/format';
import { ApiRequestError, apiJson, errorMessage } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import { refreshAgentAccounts } from './queries';

interface ModelRefreshProps {
  accountId: string;
  organizationId?: string | null;
  label: string;
  fetchedAt?: string;
  iconOnly?: boolean;
  disabled?: boolean;
  disabledReason?: string;
}

/**
 * Reads the session that holds the account from a refused refresh, when the
 * server named one: it only does for a session the caller can open.
 *
 * @param error - What the refresh request failed with.
 * @returns The session's id, or null when nothing can be opened.
 */
function heldBySession(error: unknown): string | null {
  if (!(error instanceof ApiRequestError)) return null;
  const busy = AgentCatalogBusyErrorSchema.safeParse(error.body);
  return busy.success ? busy.data.holder.sessionId : null;
}

/**
 * Starts a catalog update and tracks it to completion, sharing progress with other views.
 *
 * @remarks
 * A refusal says what holds the account (a session at work, an idle session
 * whose sandbox is still started, a sign-in in progress) in the server's own
 * sentence, with a link to the session when the caller can open it.
 *
 * @param props - Account scope, label and button presentation.
 * @returns The refresh action, optional timestamp and inline status.
 */
export function ModelRefreshButton({
  accountId,
  organizationId,
  label,
  fetchedAt,
  iconOnly = false,
  disabled = false,
  disabledReason,
}: ModelRefreshProps) {
  const client = useQueryClient();
  const now = useNow(60_000);
  const path = agentCatalogRefreshPath(accountId, organizationId);
  const queryKey = ['agent-catalog-refresh', accountId] as const;
  const cached = client.getQueryData(queryKey);
  const available = disabledReason === undefined;
  const status = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiJson('GET', path, AgentCatalogRefreshSchema, undefined, signal),
    enabled: available && cached !== undefined,
    refetchInterval: (query) => (query.state.data?.state === 'refreshing' ? 1000 : false),
    retry: 1,
  });
  const start = useMutation({
    mutationFn: () => apiJson('POST', path, AgentCatalogRefreshSchema),
    onSuccess: (next) => {
      client.setQueryData(queryKey, next);
    },
  });
  const lastFetch = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const next = status.data;
    if (next === undefined) return;
    if (next.state !== 'refreshing' && next.fetchedAt !== lastFetch.current) {
      void refreshAgentAccounts(client);
    }
    lastFetch.current = next.fetchedAt;
  }, [client, status.data]);

  const busy = available && (start.isPending || status.data?.state === 'refreshing');
  const updated = status.data?.fetchedAt ?? fetchedAt;
  const problem = start.isError
    ? errorMessage(start.error)
    : status.isError
      ? 'The refresh status could not be loaded.'
      : status.data?.error;
  const holderSessionId = start.isError ? heldBySession(start.error) : null;
  const accessibleName = `Refresh models for ${label}`;
  return (
    <div className={iconOnly ? 'contents' : 'flex min-w-0 flex-col items-start'}>
      <Button
        size="sm"
        touchTarget
        title={disabledReason ?? (iconOnly ? accessibleName : undefined)}
        aria-description={disabledReason}
        aria-label={accessibleName}
        aria-busy={busy}
        aria-disabled={disabled || busy || !available}
        className={
          iconOnly ? 'min-w-7 px-1.5 aria-disabled:text-ink-4' : 'aria-disabled:text-ink-4'
        }
        onClick={() => {
          if (available && !busy && !disabled) start.mutate();
        }}
      >
        {busy ? <Spinner tone="idle" size={14} /> : <Icon name="refresh" size={14} />}
        {!iconOnly && (busy ? 'Refreshing models…' : 'Refresh models')}
      </Button>
      {!iconOnly && (
        <span className="px-2.5 text-secondary text-ink-3">
          {updated === undefined
            ? 'Models haven’t been fetched yet'
            : `Updated ${formatRelativeTime(updated, now)}`}
        </span>
      )}
      {disabledReason !== undefined && (
        <span className="order-last w-full px-1 text-secondary text-ink-3">{disabledReason}</span>
      )}
      {available && problem != null && !busy && (
        <span
          role="alert"
          className={
            iconOnly
              ? 'order-last w-full px-1 text-secondary break-words text-red'
              : 'max-w-56 px-1 text-secondary break-words text-red'
          }
        >
          {problem}
          {holderSessionId !== null && (
            <>
              {' '}
              <a href={`/sessions/${holderSessionId}`} className="text-ink-2 underline">
                Open the session
              </a>
            </>
          )}
        </span>
      )}
    </div>
  );
}
