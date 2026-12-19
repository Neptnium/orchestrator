import { ShareLinkAccess } from '../share-links/ShareLinkAccess';
import {
  ResourceTeamsSchema,
  resourceTeamsPath,
  type ResourceTeamGrant,
  type TeamResource,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { SearchField } from '../../ui/SearchField';
import { Spinner } from '../../ui/Spinner';
import { sessionKeys } from '../session/queries';
import { TeamDialog, TeamImpactDialog } from './TeamDialogs';

/**
 * Displays team grants and lets resource managers share with a team.
 * @param props - Project or session to share.
 * @returns The team sharing rows and controls.
 */
export function ResourceTeamSharing({
  resource,
  fallback = [],
}: {
  resource: TeamResource;
  fallback?: ResourceTeamGrant[];
}) {
  const path = resourceTeamsPath(resource.kind, resource.resourceId);
  const client = useQueryClient();
  const queryKey = ['resource-teams', path];
  const sharing = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiJson('GET', path, ResourceTeamsSchema, undefined, signal),
    retry: false,
  });
  const [dialog, setDialog] = useState<null | 'share' | ResourceTeamGrant>(null);
  const [search, setSearch] = useState('');
  const [access, setAccess] = useState<'watch' | 'write'>('watch');
  const roleId = useId();
  const invalidate = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey }),
      client.invalidateQueries({ queryKey: ['organization-teams'] }),
      ...(resource.kind === 'session'
        ? [client.invalidateQueries({ queryKey: sessionKeys.session(resource.resourceId) })]
        : []),
    ]);
  };
  const share = useMutation({
    mutationFn: (id: string) =>
      apiVoid('PUT', path, {
        teamId: id,
        ...(resource.kind === 'session' ? { access } : {}),
      }),
    onSuccess: async () => {
      await invalidate();
      setDialog(null);
    },
  });
  const grants = sharing.data?.grants ?? fallback;
  const canManage = sharing.data?.canManage === true;
  const via = sharing.data?.via ?? [];
  const candidates =
    sharing.data?.candidates.filter(
      (team) =>
        team.name.toLowerCase().includes(search.trim().toLowerCase()) &&
        !grants.some((grant) => grant.id === team.id),
    ) ?? [];
  return (
    <div className="flex flex-col gap-2">
      {sharing.isLoading && <Spinner />}
      {sharing.isError && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(sharing.error)}
        </p>
      )}
      {via.length > 0 && (
        <p className="m-0 break-words text-secondary text-ink-3">
          Access via {via.map(({ name }) => name).join(', ')}
        </p>
      )}
      {grants.length > 0 && (
        <ul
          aria-label="Team grants"
          className="m-0 list-none divide-y divide-line rounded-card border border-line p-0"
        >
          {grants.map((grant) => (
            <li key={grant.id} className="flex min-h-10 items-center gap-2 px-2.5">
              <span className="min-w-0 flex-1 break-words text-ui">{grant.name}</span>
              <span className="text-meta text-ink-3">
                {grant.access === 'write' ? 'Write' : grant.access === 'watch' ? 'Watch' : 'Member'}
              </span>
              {canManage && (
                <Button
                  touchTarget
                  aria-label={`Remove team ${grant.name}`}
                  onClick={() => {
                    setDialog(grant);
                  }}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage && (
        <Button
          icon="plus"
          className="self-start"
          touchTarget
          onClick={() => {
            share.reset();
            setSearch('');
            setAccess('watch');
            setDialog('share');
          }}
        >
          Add team
        </Button>
      )}
      {resource.kind === 'project' && <ShareLinkAccess resource={resource} />}
      {dialog === 'share' && (
        <TeamDialog
          title="Share with a team"
          pending={share.isPending}
          close={() => {
            setDialog(null);
          }}
        >
          <div className="flex flex-col gap-2">
            <SearchField
              label="Find a team"
              placeholder="Find a team"
              value={search}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
              }}
            />
            {resource.kind === 'session' && (
              <label htmlFor={roleId} className="flex items-center justify-between gap-2 text-ui">
                Session access
                <select
                  id={roleId}
                  className="min-h-10 rounded-control border border-line bg-panel px-2"
                  value={access}
                  disabled={share.isPending}
                  onChange={(event) => {
                    setAccess(event.currentTarget.value === 'write' ? 'write' : 'watch');
                  }}
                >
                  <option value="watch">Watch</option>
                  <option value="write">Write</option>
                </select>
              </label>
            )}
            {candidates.length === 0 ? (
              <p className="text-secondary text-ink-3">No available teams.</p>
            ) : (
              <ul
                aria-label="Available teams"
                className="m-0 max-h-56 list-none divide-y divide-line overflow-y-auto p-0"
              >
                {candidates.map((team) => (
                  <li key={team.id}>
                    <Button
                      touchTarget
                      className="w-full justify-start whitespace-normal text-left"
                      disabled={share.isPending}
                      onClick={() => {
                        share.mutate(team.id);
                      }}
                    >
                      {team.name}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {share.isError && (
              <p role="alert" className="text-secondary text-red">
                {errorMessage(share.error)}
              </p>
            )}
            <Button
              className="self-end"
              touchTarget
              disabled={share.isPending}
              onClick={() => {
                setDialog(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </TeamDialog>
      )}
      {dialog !== null && dialog !== 'share' && (
        <TeamImpactDialog
          title={`Remove access for ${dialog.name}?`}
          label="Remove access"
          close={() => {
            setDialog(null);
          }}
          previewPath={`${path}/${dialog.id}/impact`}
          apply={async () => {
            await apiVoid('DELETE', `${path}/${dialog.id}`);
            await invalidate();
          }}
        />
      )}
    </div>
  );
}
