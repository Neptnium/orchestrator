import {
  organizationTeamsPath,
  resourceTeamsPath,
  TeamIdentitySchema,
  TeamListSchema,
  TeamNameInputSchema,
  type Team,
  type TeamGrant,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { SearchField } from '../../ui/SearchField';
import { Spinner } from '../../ui/Spinner';
import { TextField } from '../../ui/TextField';
import { organizationsApi } from './api';
import { TeamDialog, TeamImpactDialog } from './TeamDialogs';

const teamInitial = new Intl.Segmenter();

type Dialog =
  | { kind: 'create' }
  | { kind: 'rename' | 'add' | 'delete'; team: Team }
  | { kind: 'remove'; team: Team; member: Team['members'][number] }
  | { kind: 'grant'; team: Team; grant: TeamGrant };

function NameDialog({
  path,
  team,
  onSave,
  close,
}: {
  path: string;
  team?: Team;
  onSave: (id: string) => Promise<void>;
  close: () => void;
}) {
  const [name, setName] = useState(team?.name ?? '');
  const input = TeamNameInputSchema.safeParse({ name });
  const save = useMutation({
    mutationFn: (valid: { name: string }) =>
      apiJson(
        team === undefined ? 'POST' : 'PATCH',
        team === undefined ? path : `${path}/${team.id}`,
        TeamIdentitySchema,
        valid,
      ),
    onSuccess: async ({ id }) => {
      await onSave(id);
      close();
    },
  });
  return (
    <TeamDialog
      title={team === undefined ? 'New team' : 'Rename team'}
      pending={save.isPending}
      close={close}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (input.success && !save.isPending) save.mutate(input.data);
        }}
      >
        <TextField
          label="Team name"
          value={name}
          onChange={(event) => {
            setName(event.currentTarget.value);
          }}
          required
          maxLength={120}
        />
        {save.isError && (
          <p role="alert" className="text-secondary text-red">
            {errorMessage(save.error)}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button touchTarget onClick={close} disabled={save.isPending}>
            Cancel
          </Button>
          <Button
            touchTarget
            variant="primary"
            type="submit"
            disabled={!input.success || save.isPending}
          >
            {team === undefined ? 'Create team' : 'Save name'}
          </Button>
        </div>
      </form>
    </TeamDialog>
  );
}

function AddMemberDialog({
  organizationId,
  base,
  team,
  refresh,
  close,
}: {
  organizationId: string;
  base: string;
  team: Team;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const [search, setSearch] = useState('');
  const people = useQuery({
    queryKey: ['team-member-picker', organizationId],
    queryFn: ({ signal }) => organizationsApi.members(organizationId, signal),
  });
  const add = useMutation({
    mutationFn: (userId: string) => apiVoid('PUT', `${base}/${team.id}/members/${userId}`),
    onSuccess: async () => {
      await refresh();
      close();
    },
  });
  const candidates = (people.data ?? []).filter(
    ({ disabled, email, userId }) =>
      !disabled &&
      email.toLowerCase().includes(search.trim().toLowerCase()) &&
      !team.members.some(({ id }) => id === userId),
  );
  return (
    <TeamDialog title="Add a team member" close={close} pending={add.isPending}>
      <div className="flex flex-col gap-2">
        <SearchField
          label="Find a person"
          placeholder="Find a person"
          value={search}
          onChange={(event) => {
            setSearch(event.currentTarget.value);
          }}
        />
        {people.isLoading && <Spinner />}
        {people.isError && (
          <p role="alert" className="text-secondary text-red">
            {errorMessage(people.error)}
          </p>
        )}
        {people.isSuccess && candidates.length === 0 && (
          <p className="text-secondary text-ink-3">No matching people.</p>
        )}
        <ul
          aria-label="Available people"
          className="m-0 max-h-56 list-none divide-y divide-line overflow-y-auto p-0"
        >
          {candidates.map(({ userId, email }) => (
            <li key={userId}>
              <Button
                touchTarget
                className="w-full justify-start whitespace-normal break-all text-left"
                disabled={add.isPending}
                onClick={() => {
                  add.mutate(userId);
                }}
              >
                {email}
              </Button>
            </li>
          ))}
        </ul>
        {add.isError && (
          <p role="alert" className="text-secondary text-red">
            {errorMessage(add.error)}
          </p>
        )}
        <Button touchTarget className="self-end" onClick={close} disabled={add.isPending}>
          Cancel
        </Button>
      </div>
    </TeamDialog>
  );
}

/**
 * Lists the organization's teams and opens the member and grant management view.
 * @param props - The selected organization.
 * @returns The Teams settings section.
 */
export function Teams({ organizationId }: { organizationId: string }) {
  const path = organizationTeamsPath(organizationId);
  const queryKey = ['organization-teams', organizationId];
  const client = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const list = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiJson('GET', path, TeamListSchema, undefined, signal),
    retry: false,
  });
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey }),
      client.invalidateQueries({ queryKey: ['resource-teams'] }),
    ]);
  };
  if (list.isLoading) return <Spinner />;
  if (list.isError)
    return (
      <p role="alert" className="text-secondary text-red">
        {errorMessage(list.error)}
      </p>
    );
  const canManage = list.data?.canManage === true;
  const team = list.data?.teams.find(({ id }) => id === selected);
  const close = () => {
    setDialog(null);
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {team === undefined ? (
        <>
          {canManage && (
            <Button
              icon="plus"
              variant="primary"
              className="self-end"
              touchTarget
              onClick={() => {
                setDialog({ kind: 'create' });
              }}
            >
              New team
            </Button>
          )}
          {list.data?.teams.length === 0 && (
            <p className="my-12 text-center text-secondary text-ink-3">No teams to show.</p>
          )}
          <ul aria-label="Teams" className="m-0 list-none divide-y divide-line rounded-card p-0">
            {list.data?.teams.map((item) => (
              <li key={item.id}>
                <Button
                  className="min-h-14 w-full justify-start text-left"
                  onClick={() => {
                    setSelected(item.id);
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="grid size-9 shrink-0 place-items-center rounded-control bg-control text-ui text-ink"
                  >
                    {teamInitial.segment(item.name).containing(0)?.segment.toUpperCase()}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui text-ink">{item.name}</span>
                    <span className="block text-secondary text-ink-3">
                      {item.members.length} {item.members.length === 1 ? 'person' : 'people'}
                    </span>
                  </span>
                  <Icon name="chevron-right" size={14} />
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <Button
            icon="arrow-left"
            touchTarget
            className="self-start"
            onClick={() => {
              setSelected(null);
            }}
          >
            All teams
          </Button>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 min-w-0 break-words text-lg font-semibold">{team.name}</h2>
            {canManage && (
              <Button
                touchTarget
                onClick={() => {
                  setDialog({ kind: 'rename', team });
                }}
              >
                Rename
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-ui font-semibold">Members</h3>
            {canManage && (
              <Button
                icon="plus"
                touchTarget
                onClick={() => {
                  setDialog({ kind: 'add', team });
                }}
              >
                Add member
              </Button>
            )}
          </div>
          {team.members.length === 0 && (
            <p className="m-0 text-secondary text-ink-3">No members.</p>
          )}
          <ul
            aria-label="Team members"
            className="m-0 list-none divide-y divide-line rounded-card border border-line p-0 empty:hidden"
          >
            {team.members.map((member) => (
              <li key={member.id} className="flex min-h-11 items-center gap-2 px-3">
                <span className="min-w-0 flex-1 break-words text-ui">{member.name}</span>
                {canManage && (
                  <Button
                    touchTarget
                    aria-label={`Remove ${member.name}`}
                    onClick={() => {
                      setDialog({ kind: 'remove', team, member });
                    }}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <h3 className="m-0 text-ui font-semibold">Grants</h3>
          {team.grants.length === 0 && (
            <p className="m-0 text-secondary text-ink-3">No resources shared with this team.</p>
          )}
          <ul
            aria-label="Team grants"
            className="m-0 list-none divide-y divide-line rounded-card border border-line p-0 empty:hidden"
          >
            {team.grants.map((grant) => (
              <li key={grant.resourceId} className="flex min-h-11 items-center gap-2 px-3">
                <span className="min-w-0 flex-1 break-words text-ui">
                  {grant.name}
                  <span className="block text-secondary text-ink-3">
                    {grant.kind === 'project' ? 'Project' : 'Session'} · {grant.access}
                  </span>
                </span>
                {canManage && (
                  <Button
                    touchTarget
                    aria-label={`Remove access to ${grant.name}`}
                    onClick={() => {
                      setDialog({ kind: 'grant', team, grant });
                    }}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {canManage && (
            <Button
              touchTarget
              className="self-start text-red"
              onClick={() => {
                setDialog({ kind: 'delete', team });
              }}
            >
              Delete team
            </Button>
          )}
        </>
      )}
      {(dialog?.kind === 'create' || dialog?.kind === 'rename') && (
        <NameDialog
          path={path}
          team={dialog.kind === 'rename' ? dialog.team : undefined}
          close={close}
          onSave={async (id) => {
            await refresh();
            setSelected(id);
          }}
        />
      )}
      {dialog?.kind === 'add' && (
        <AddMemberDialog
          organizationId={organizationId}
          base={path}
          team={dialog.team}
          refresh={refresh}
          close={close}
        />
      )}
      {dialog?.kind === 'delete' && (
        <TeamImpactDialog
          title={`Delete ${dialog.team.name}?`}
          label="Delete team"
          close={close}
          previewPath={`${path}/${dialog.team.id}/impact?change=team`}
          apply={async () => {
            await apiVoid('DELETE', `${path}/${dialog.team.id}`);
            await refresh();
            setSelected(null);
          }}
        />
      )}
      {dialog?.kind === 'remove' && (
        <TeamImpactDialog
          title={`Remove ${dialog.member.name} from ${dialog.team.name}?`}
          label="Remove member"
          close={close}
          previewPath={`${path}/${dialog.team.id}/impact?change=member&userId=${dialog.member.id}`}
          apply={async () => {
            await apiVoid('DELETE', `${path}/${dialog.team.id}/members/${dialog.member.id}`);
            await refresh();
          }}
        />
      )}
      {dialog?.kind === 'grant' && (
        <TeamImpactDialog
          title={`Remove access to ${dialog.grant.name}?`}
          label="Remove access"
          close={close}
          previewPath={`${path}/${dialog.team.id}/impact?change=grant&kind=${dialog.grant.kind}&resourceId=${dialog.grant.resourceId}`}
          apply={async () => {
            await apiVoid(
              'DELETE',
              `${resourceTeamsPath(dialog.grant.kind, dialog.grant.resourceId)}/${dialog.team.id}`,
            );
            await refresh();
          }}
        />
      )}
    </div>
  );
}
