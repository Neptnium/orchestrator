import { queryOptions } from '@tanstack/react-query';
import { fetchSourceControlConnections, fetchSourceControlOptions } from './api';

/** Query keys of the source control feature. */
export const sourceControlKeys = {
  all: ['source-control'] as const,
  options: ['source-control', 'options'] as const,
  connections: ['source-control', 'connections'] as const,
};

/**
 * Query of the options of the source control page (providers, the GitLab
 * redirect URI and scopes, whether secrets can be stored).
 *
 * @returns Query options for `GET /api/source-control/options`.
 */
export function sourceControlOptionsQuery() {
  return queryOptions({
    queryKey: sourceControlKeys.options,
    queryFn: ({ signal }) => fetchSourceControlOptions(signal),
  });
}

/**
 * Query of the source control connections. Read again whenever the page
 * opens: a provider's callback (an installation, an authorization) changes
 * them while the browser is away.
 *
 * @returns Query options for `GET /api/source-control/connections`.
 */
export function sourceControlConnectionsQuery() {
  return queryOptions({
    queryKey: sourceControlKeys.connections,
    queryFn: ({ signal }) => fetchSourceControlConnections(signal),
    staleTime: 0,
  });
}
