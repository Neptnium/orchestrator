import {
  exactGrantPattern,
  repositoryFromPath,
  repositoryGrantCovers,
  type CurrentOrganization,
  type SourceControlConnection,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Button } from '../../ui/Button';
import { SearchField } from '../../ui/SearchField';
import { Spinner } from '../../ui/Spinner';
import {
  authorizeRepository,
  fetchConnectionRepositories,
  fetchRepositoryGrants,
  revokeRepositoryGrant,
  sourceControlErrorText,
} from './api';
import { Notice } from './parts';

/** Props of {@link RepositoryAccess}. */
interface RepositoryAccessProps {
  /** The connection whose inventory is visible to the admin. */
  connection: SourceControlConnection;
  /** The organization whose workers can use granted repositories. */
  organization: CurrentOrganization;
}

interface RepositoryRow {
  name: string;
  pattern: string;
  grantId: string | null;
  wildcard: boolean;
}

/**
 * Shows the connection's repositories and changes the current organization's exact grants.
 * @param props - Connection and organization in scope.
 * @returns The grant controls for the connection card.
 */
export function RepositoryAccess({ connection, organization }: RepositoryAccessProps) {
  const heading = useId();
  const [search, setSearch] = useState('');
  const queryClient = useQueryClient();
  const grantsKey = ['repository-grants', organization.id] as const;
  const inventory = useQuery({
    queryKey: ['source-control', 'repositories', connection.id],
    queryFn: ({ signal }) => fetchConnectionRepositories(connection.id, signal),
  });
  const grants = useQuery({
    queryKey: grantsKey,
    queryFn: ({ signal }) => fetchRepositoryGrants(organization.id, signal),
  });
  const change = useMutation({
    mutationFn: async (row: RepositoryRow) => {
      if (row.grantId !== null) await revokeRepositoryGrant(row.grantId);
      else
        await authorizeRepository({
          organizationId: organization.id,
          connectionId: connection.id,
          pattern: row.pattern,
        });
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: grantsKey }),
        queryClient.invalidateQueries({ queryKey: ['project-repository-options'] }),
      ]);
    },
  });

  const active = (grants.data ?? []).filter(
    (grant) => grant.connectionId === connection.id && !grant.stale,
  );
  const rows = (inventory.data?.repositories ?? []).flatMap((name): RepositoryRow[] => {
    const repository = repositoryFromPath(name);
    if (repository === null) return [];
    const pattern = exactGrantPattern(repository);
    const grantId = active.find((grant) => grant.pattern === pattern)?.id ?? null;
    const wildcard = active.some(
      (grant) => grant.pattern.includes('*') && repositoryGrantCovers(grant.pattern, repository),
    );
    return [{ name, pattern, grantId, wildcard }];
  });
  const authorized = rows.filter((row) => row.grantId !== null || row.wildcard);
  const unauthorized = rows.filter((row) => row.grantId === null && !row.wildcard);
  const details = connection.details;
  const installations =
    details.provider === 'github' && 'installations' in details ? details.installations : [];
  const error = inventory.error ?? grants.error;
  const retry = (): void => {
    if (inventory.isError) void inventory.refetch();
    if (grants.isError) void grants.refetch();
  };

  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2 border-t border-line pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h5 id={heading} className="m-0 text-ui font-semibold">
          Repositories for {organization.name}
        </h5>
        {installations.map((installation) =>
          installation.manageUrl === null ? null : (
            <a
              key={installation.id}
              href={installation.manageUrl}
              target="_blank"
              rel="noreferrer"
              className="text-secondary text-ink-2"
            >
              Add repositories on GitHub
              {installations.length > 1 ? ` · ${installation.account.login}` : ''}
            </a>
          ),
        )}
      </div>
      {error !== null ? (
        <Notice tone="error">
          <span>{sourceControlErrorText(error)}</span>
          <Button onClick={retry}>Retry repository list</Button>
        </Notice>
      ) : inventory.isPending || grants.isPending ? (
        <div className="flex items-center gap-2 text-secondary text-ink-3" role="status">
          <Spinner size={14} /> Loading repositories…
        </div>
      ) : (
        <>
          {inventory.data?.truncated === true && (
            <Notice tone="info">
              The provider’s listing limit was reached. Some repositories may be missing.
            </Notice>
          )}
          {rows.length === 0 && (
            <p className="m-0 text-secondary text-ink-3">
              This connection has no repositories to authorize.
            </p>
          )}
          {rows.length > 8 && (
            <SearchField
              label={`Search ${connection.displayName} repositories`}
              placeholder="Search repositories"
              variant="picker"
              value={search}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
              }}
            />
          )}
          {change.isError && <Notice tone="error">{sourceControlErrorText(change.error)}</Notice>}
          <div className="grid grid-cols-2 gap-3 mobile:grid-cols-1">
            <RepositoryGroup
              title="Authorized"
              rows={authorized}
              search={search}
              pending={change.isPending}
              onChange={change.mutate}
            />
            <RepositoryGroup
              title="Not authorized"
              rows={unauthorized}
              search={search}
              pending={change.isPending}
              onChange={change.mutate}
            />
          </div>
        </>
      )}
    </section>
  );
}

function RepositoryGroup({
  title,
  rows,
  search,
  pending,
  onChange,
}: {
  title: string;
  rows: RepositoryRow[];
  search: string;
  pending: boolean;
  onChange: (row: RepositoryRow) => void;
}) {
  const heading = useId();
  const filter = search.trim().toLowerCase();
  const matching = rows.filter(({ name }) => name.toLowerCase().includes(filter));
  return (
    <section aria-labelledby={heading} className="min-w-0 rounded-control border border-line p-2">
      <h6 id={heading} className="m-0 text-secondary font-semibold">
        {title} <span className="text-ink-3">({rows.length})</span>
      </h6>
      {matching.length === 0 ? (
        <p className="my-2 text-secondary text-ink-3">
          {filter === '' ? 'No repositories' : 'No matches'}
        </p>
      ) : (
        <ul className="m-0 max-h-72 list-none divide-y divide-line overflow-auto p-0">
          {matching.map((row) => (
            <li key={row.pattern} className="flex items-center justify-between gap-2">
              <span className="min-w-0 break-all text-secondary">{row.name}</span>
              {row.wildcard ? (
                <span className="text-meta text-ink-3">Authorized by a wildcard grant</span>
              ) : (
                <Button
                  aria-label={`${row.grantId === null ? 'Authorize' : 'Revoke'} ${row.name}`}
                  disabled={pending}
                  onClick={() => {
                    onChange(row);
                  }}
                  touchTarget
                >
                  {row.grantId === null ? 'Authorize' : 'Revoke'}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
