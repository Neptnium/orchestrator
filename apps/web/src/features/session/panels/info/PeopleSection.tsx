import { ShareLinkAccess } from '../../../share-links/ShareLinkAccess';
import type { SessionDetail, SessionPerson } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { errorMessage } from '../../../../lib/http';
import { Button } from '../../../../ui/Button';
import { Popover } from '../../../../ui/Popover';
import { SearchField } from '../../../../ui/SearchField';
import { ResourceTeamSharing } from '../../../organizations/ResourceTeamSharing';
import { meQuery } from '../../../auth/queries';
import { changeCollaborator } from '../../api';
import { collaboratorCandidatesQuery, sessionKeys } from '../../queries';
import { PersonAvatar } from '../../timeline/PromptPerson';
import { PanelSection } from './PanelSection';

function PersonRow({
  person,
  role,
  you,
  remove,
  pending,
}: {
  person: SessionPerson;
  role: string;
  you: boolean;
  remove?: () => void;
  pending: boolean;
}) {
  return (
    <li className="flex min-h-10 items-center gap-2.5 px-2.5 py-1">
      <PersonAvatar name={person.name} />
      <span className="min-w-0 flex-1 truncate text-ui text-ink" title={person.name}>
        {person.name}
        {you && <span className="text-ink-3"> (you)</span>}
      </span>
      <span className="shrink-0 text-meta text-ink-3">{role}</span>
      {remove !== undefined && (
        <Button
          aria-label={you ? 'Leave this session' : `Remove ${person.name}`}
          className="mobile:min-h-10"
          aria-disabled={pending}
          onClick={remove}
        >
          {you ? 'Leave' : 'Remove'}
        </Button>
      )}
    </li>
  );
}

/**
 * The session's owner and collaborators, with an invitation picker for managers.
 * @param props - Session snapshot.
 * @returns The People section when the server provides sharing data.
 */
export function PeopleSection({ session }: { session: SessionDetail }) {
  const people = session.people;
  const { data: viewer } = useQuery(meQuery());
  const client = useQueryClient();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const canInvite =
    people?.canManage === true && session.projectId !== null && session.role !== 'orchestrator';
  const candidates = useQuery({
    ...collaboratorCandidatesQuery(session.id, search.trim()),
    enabled: open && canInvite,
  });
  const change = useMutation({
    mutationFn: ({ userId, add }: { userId: string; add: boolean }) =>
      changeCollaborator(session.id, userId, add),
    onSuccess: async (_result, { add }) => {
      if (add) setOpen(false);
      await Promise.all([
        client.invalidateQueries({ queryKey: sessionKeys.session(session.id) }),
        client.invalidateQueries({ queryKey: sessionKeys.collaboratorCandidates(session.id) }),
      ]);
    },
  });
  if (people === undefined) return null;
  const close = () => {
    setOpen(false);
  };
  const apply = (userId: string, add: boolean) => {
    if (!change.isPending) change.mutate({ userId, add });
  };

  return (
    <PanelSection title="People">
      <ul className="m-0 list-none divide-y divide-line rounded-card border border-line p-0">
        <PersonRow
          person={people.owner}
          role="Owner"
          you={viewer?.id === people.owner.id}
          pending={false}
        />
        {people.collaborators.map((person) => (
          <PersonRow
            key={person.id}
            person={person}
            role={
              people.linkMembers?.some(({ id }) => id === person.id)
                ? 'Collaborator · via link'
                : 'Collaborator'
            }
            you={viewer?.id === person.id}
            pending={change.isPending}
            remove={
              people.canManage || viewer?.id === person.id
                ? () => {
                    apply(person.id, false);
                  }
                : undefined
            }
          />
        ))}
        {people.linkMembers
          ?.filter(({ id }) => !people.collaborators.some((person) => person.id === id))
          .map((person) => (
            <PersonRow
              key={`link-${person.id}`}
              person={person}
              role={person.role === 'write' ? 'Write via link' : 'Watch via link'}
              you={viewer?.id === person.id}
              pending={false}
            />
          ))}
      </ul>
      {session.projectId !== null && session.role !== 'orchestrator' && !people.linkOnly && (
        <ResourceTeamSharing
          resource={{ kind: 'session', resourceId: session.id }}
          fallback={people.teams}
        />
      )}
      {session.projectId !== null && session.role !== 'orchestrator' && (
        <ShareLinkAccess resource={{ kind: 'session', resourceId: session.id }} />
      )}
      {canInvite && (
        <>
          <Button
            ref={anchor}
            icon="plus"
            aria-haspopup="dialog"
            aria-expanded={open}
            className="self-start mobile:min-h-10"
            onClick={() => {
              change.reset();
              setSearch('');
              setOpen(!open);
            }}
          >
            Invite
          </Button>
          <Popover
            open={open}
            onClose={close}
            anchorRef={anchor}
            label="Invite to session"
            className="w-72 gap-2 p-2"
          >
            <SearchField
              label="Search project members"
              placeholder="Search project members"
              value={search}
              maxLength={120}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
              }}
              variant="picker"
              className="w-full mobile:min-h-10"
            />
            {candidates.isPending && (
              <p role="status" className="m-0 p-2 text-secondary text-ink-3">
                Loading people…
              </p>
            )}
            {candidates.isError && (
              <p role="alert" className="m-0 p-2 text-secondary text-red">
                {errorMessage(candidates.error)}
              </p>
            )}
            {candidates.data?.length === 0 && (
              <p className="m-0 p-2 text-secondary text-ink-3">No available project members</p>
            )}
            {candidates.data?.map((person) => (
              <Button
                key={person.id}
                aria-label={`Invite ${person.name}`}
                className="min-w-0 justify-start gap-2 mobile:min-h-10"
                aria-disabled={change.isPending}
                onClick={() => {
                  apply(person.id, true);
                }}
              >
                <PersonAvatar name={person.name} />
                <span className="truncate">{person.name}</span>
              </Button>
            ))}
            {open && change.isError && (
              <p role="alert" className="m-0 p-2 text-secondary text-red">
                {errorMessage(change.error)}
              </p>
            )}
          </Popover>
        </>
      )}
      {!open && change.isError && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(change.error)}
        </p>
      )}
    </PanelSection>
  );
}
