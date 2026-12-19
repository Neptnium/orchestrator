import type { Project, ProjectVisibility, UpdateProjectAccess } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { Spinner } from '../../../ui/Spinner';
import { TextField } from '../../../ui/TextField';
import { ResourceTeamSharing } from '../../organizations/ResourceTeamSharing';
import { organizationsApi } from '../../organizations/api';
import { fetchProjectAccess, updateProjectAccess } from '../../projects/api';
import { ProjectVisibilityField } from '../../projects/ProjectVisibilityField';
import { projectKeys } from '../../projects/queries';
import { FieldMessage, SectionTitle, TabScroll } from '../layout';

/**
 * Shows the visibility and lets project access managers choose organization members.
 * @param props - The project whose access is shown.
 * @returns Project access settings.
 */
export function AccessTab({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const queryKey = [...projectKeys.project(project.id), 'access'] as const;
  const access = useQuery({ queryKey, queryFn: () => fetchProjectAccess(project.id) });
  const organizationId = project.organizationId;
  const members = useQuery({
    queryKey: ['project-access-organization-members', organizationId],
    queryFn: ({ signal }) => organizationsApi.members(organizationId ?? '', signal),
    enabled: organizationId !== undefined,
  });
  const [visibilityDraft, setVisibility] = useState<ProjectVisibility | null>(null);
  const [memberDraft, setMembers] = useState<Set<string> | null>(null);
  const [search, setSearch] = useState('');
  const save = useMutation({
    mutationFn: (update: UpdateProjectAccess) => updateProjectAccess(project.id, update),
    onSuccess: (updated) => {
      setVisibility(null);
      setMembers(null);
      queryClient.setQueryData(queryKey, updated);
      void queryClient.invalidateQueries({
        queryKey: projectKeys.project(project.id),
        exact: true,
      });
      void queryClient.invalidateQueries({ queryKey: projectKeys.list });
    },
  });
  const current = access.data;
  if (access.isError)
    return (
      <TabScroll>
        <FieldMessage>{errorMessage(access.error)}</FieldMessage>
      </TabScroll>
    );
  if (current === undefined)
    return (
      <TabScroll>
        <Spinner />
      </TabScroll>
    );
  const visibility = visibilityDraft ?? current.visibility;
  const savedMembers = new Set(current.members.map(({ userId }) => userId));
  const selected = memberDraft ?? savedMembers;
  const selectionChanged =
    selected.size !== savedMembers.size || [...selected].some((id) => !savedMembers.has(id));
  const visibilityChanged = visibility !== current.visibility;
  const canEdit = current.canManage && !save.isPending;
  const people = (members.data ?? []).filter(
    ({ email, userId }) =>
      (current.canManage || selected.has(userId)) &&
      email.toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <TabScroll className="flex flex-col gap-3 pt-2">
      <ProjectVisibilityField value={visibility} onChange={setVisibility} disabled={!canEdit} />
      {visibility === 'private' && (
        <>
          <SectionTitle first>Selected members</SectionTitle>
          {current.canManage && (
            <TextField
              label="Find a member"
              value={search}
              type="search"
              onChange={(event) => {
                setSearch(event.target.value);
              }}
            />
          )}
          {members.isError && <FieldMessage>{errorMessage(members.error)}</FieldMessage>}
          {members.isLoading && <Spinner />}
          {members.data !== undefined && people.length === 0 && (
            <FieldMessage tone="note">No matching members.</FieldMessage>
          )}
          <ul className="m-0 flex max-h-56 list-none flex-col overflow-y-auto rounded-control border border-line p-0">
            {people.map(({ userId, email }) => (
              <li key={userId} className="border-b border-line last:border-b-0">
                <label className="flex min-h-9 items-center gap-2 px-3 text-secondary">
                  <input
                    type="checkbox"
                    checked={selected.has(userId)}
                    disabled={!canEdit || userId === current.creatorId}
                    onChange={(event) => {
                      const next = new Set(selected);
                      if (event.target.checked) next.add(userId);
                      else next.delete(userId);
                      setMembers(next);
                    }}
                  />
                  <span className="clip">{email}</span>
                  {userId === current.creatorId && <span className="text-ink-3">Creator</span>}
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      {organizationId !== undefined && (
        <>
          <SectionTitle first>Teams</SectionTitle>
          <ResourceTeamSharing resource={{ kind: 'project', resourceId: project.id }} />
        </>
      )}
      {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
      {current.canManage && (
        <Button
          className="self-end"
          disabled={!canEdit || (!visibilityChanged && !selectionChanged)}
          onClick={() => {
            save.mutate({
              ...(visibilityChanged ? { visibility } : {}),
              ...(selectionChanged ? { memberIds: [...selected] } : {}),
            });
          }}
        >
          {save.isPending ? 'Saving…' : 'Save access'}
        </Button>
      )}
    </TabScroll>
  );
}
