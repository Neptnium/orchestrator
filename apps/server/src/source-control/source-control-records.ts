import {
  gitHubApiUrl,
  gitLabApiUrl,
  MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH,
  repositoryHostOf,
  type SourceControlAccountReach,
  type SourceControlCandidate,
  type SourceControlConnection,
  type SourceControlConnectionSource,
  type SourceControlConnectionStatus,
  type SourceControlLimitation,
  SourceControlConnectionSchema,
} from '@app/protocol';
import type { Selectable } from 'kysely';
import type { SourceControlConnectionsTable } from '../db/schema.js';

/**
 * A source control connection as the server works with it: a row of
 * `source_control_connections`, or the App of the `ORCH_GITHUB_*` variables
 * (`source: environment`), which has none.
 *
 * @remarks
 * Never holds a secret: those stay sealed in `source_control_secrets` and
 * are opened by the provider's kit when it builds the connection's client.
 */
export interface SourceControlConnectionRecord {
  /** Connection id; `ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID` for the environment's App. */
  id: string;
  /** The provider, for example `github`. */
  provider: string;
  /** The version control system of its repositories, `git` today. */
  vcs: string;
  /** Where it comes from. */
  source: SourceControlConnectionSource;
  /** Fences OAuth clients against replacement of the stored grant. */
  authorizationRevision?: string | null;
  /** Origin of the provider's pages. */
  baseUrl: string;
  /** Host of the repository URLs it serves. */
  repositoryHost: string;
  /** API base URL the server calls. */
  apiUrl: string;
  /** Name shown to admins. */
  displayName: string;
  status: SourceControlConnectionStatus;
  /** Why it is not `connected`; null when connected. */
  statusReason: string | null;
  /** The provider's words about the last failure, redacted; null when none. */
  statusMessage: string | null;
  /** Provider-specific part, without `provider` and without any secret. */
  details: Record<string, unknown>;
  /** What it offers now. */
  capabilities: string[];
  /** Capabilities of its provider it does not offer, and why. */
  limitations: SourceControlLimitation[];
  /** What it is known to reach; null when it reaches whatever its user can. */
  reach: SourceControlAccountReach[] | null;
  /** The admin who connected it; null for the environment's App or a deleted account. */
  createdBy: string | null;
  createdAt: Date;
  /** Changes when the configuration or the secrets change. */
  updatedAt: Date;
  /** When the server last asked the provider about it; null before. */
  checkedAt: Date | null;
}

/**
 * Returns the API base URL of a provider's base URL.
 *
 * @param provider - The provider.
 * @param baseUrl - A normalised base URL.
 * @returns `gitHubApiUrl` or `gitLabApiUrl`; the base URL itself for a
 *   provider this version does not know.
 */
export function sourceControlApiUrl(provider: string, baseUrl: string): string {
  if (provider === 'github') return gitHubApiUrl(baseUrl);
  if (provider === 'gitlab') return gitLabApiUrl(baseUrl);
  return baseUrl;
}

/**
 * Builds the record of a stored connection.
 *
 * @param row - A row of `source_control_connections`.
 * @returns The record.
 */
export function recordOfRow(
  row: Selectable<SourceControlConnectionsTable>,
): SourceControlConnectionRecord {
  return {
    id: row.id,
    provider: row.provider,
    vcs: row.vcs,
    source: 'settings',
    authorizationRevision: row.authorization_revision,
    baseUrl: row.base_url,
    repositoryHost: repositoryHostOf(row.base_url),
    apiUrl: sourceControlApiUrl(row.provider, row.base_url),
    displayName: row.display_name,
    status: row.status,
    statusReason: row.status === 'connected' ? null : (row.status_reason ?? 'host_unavailable'),
    statusMessage: row.status_message,
    details: row.details,
    capabilities: row.capabilities,
    limitations: row.limitations,
    reach: row.reach,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    checkedAt: row.checked_at,
  };
}

/**
 * Builds what the ranking of connections knows of one
 * (`rankSourceControlConnections`).
 *
 * @param record - A connection.
 * @returns The candidate.
 */
export function candidateOf(record: SourceControlConnectionRecord): SourceControlCandidate {
  return {
    id: record.id,
    provider: record.provider,
    source: record.source,
    repositoryHost: record.repositoryHost,
    createdAt: record.createdAt.toISOString(),
    reach: record.reach,
  };
}

/**
 * Builds the API's view of a connection, and checks it.
 *
 * @remarks
 * The protocol's schema is strict for the providers this version knows: a
 * field that is not in it (a key, a token) fails here, on the server,
 * instead of reaching a client.
 *
 * @param record - A connection.
 * @returns The connection as `GET /api/source-control/connections` answers it.
 * @throws ZodError when the record does not fit the schema.
 */
export function toSourceControlConnection(
  record: SourceControlConnectionRecord,
): SourceControlConnection {
  return SourceControlConnectionSchema.parse({
    id: record.id,
    provider: record.provider,
    vcs: record.vcs,
    capabilities: record.capabilities,
    limitations: record.limitations,
    source: record.source,
    displayName: record.displayName,
    baseUrl: record.baseUrl,
    repositoryHost: record.repositoryHost,
    apiUrl: record.apiUrl,
    status: record.status,
    statusReason: record.statusReason,
    statusMessage:
      record.statusMessage === null
        ? null
        : record.statusMessage.slice(0, MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH),
    details: { ...record.details, provider: record.provider },
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    checkedAt: record.checkedAt?.toISOString() ?? null,
  });
}
