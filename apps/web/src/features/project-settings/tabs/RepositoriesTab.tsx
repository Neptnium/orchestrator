import {
  AddProjectRepositorySchema,
  type AddProjectRepository,
  type Project,
  type UpdateProjectRepository,
  UpdateProjectRepositorySchema,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { TextField } from '../../../ui/TextField';
import {
  addProjectRepository,
  fetchProjectRepositories,
  fetchProjectRepositoryOptions,
  removeProjectRepository,
  updateProjectRepository,
} from '../../projects/api';
import {
  EMPTY_REPOSITORY_DRAFT,
  RepositoryFields,
  repositoryRequest,
} from '../../projects/RepositoryFields';
import { projectKeys } from '../../projects/queries';
import { useProjectStream } from '../../projects/use-project-stream';
import { FieldMessage, TabScroll } from '../layout';

type RepositoryChange =
  | { kind: 'add'; input: AddProjectRepository }
  | { kind: 'update'; id: string; input: UpdateProjectRepository }
  | { kind: 'remove'; id: string };

/** Props of the project repository settings. */
interface RepositoriesTabProps {
  project: Project;
  canManage: boolean;
}

/**
 * Shows each checkout and lets project administrators manage the workspace and primary.
 * @param props - Project and whether the viewer may edit it.
 * @returns The repositories settings tab.
 */
export function RepositoriesTab({ project, canManage }: RepositoriesTabProps) {
  useProjectStream(project.id);
  const queryClient = useQueryClient();
  const queryKey = projectKeys.repositories(project.id);
  const repositories = useQuery({ queryKey, queryFn: () => fetchProjectRepositories(project.id) });
  const [adding, setAdding] = useState(false);
  const [newRepository, setNewRepository] = useState(EMPTY_REPOSITORY_DRAFT);
  const [edit, setEdit] = useState<{ id: string; folder: string; branch: string } | null>(null);
  const [formError, setFormError] = useState<string>();
  const { data: options = [] } = useQuery({
    queryKey: ['project-repository-options', project.organizationId],
    queryFn: () => fetchProjectRepositoryOptions(project.organizationId),
    enabled:
      canManage &&
      (adding || repositories.data?.some(({ connectionId }) => connectionId !== null) === true),
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: async (change: RepositoryChange) => {
      switch (change.kind) {
        case 'add':
          await addProjectRepository(project.id, change.input);
          break;
        case 'update':
          await updateProjectRepository(project.id, change.id, change.input);
          break;
        case 'remove':
          await removeProjectRepository(project.id, change.id);
          break;
      }
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({ queryKey: projectKeys.project(project.id) }),
      ]);
      setAdding(false);
      setEdit(null);
      setNewRepository(EMPTY_REPOSITORY_DRAFT);
      setFormError(undefined);
    },
  });

  function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = AddProjectRepositorySchema.safeParse(repositoryRequest(newRepository, options));
    if (!result.success) {
      setFormError(result.error.issues[0]?.message);
      return;
    }
    setFormError(undefined);
    mutation.mutate({ kind: 'add', input: result.data });
  }

  function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (edit === null) return;
    const current = repositories.data?.find(({ id }) => id === edit.id);
    if (current === undefined) return;
    const folderName = edit.folder.trim();
    const defaultBranch = edit.branch.trim() || null;
    const previousBranch = current.defaultBranchAuto ? null : current.defaultBranch;
    if (folderName === current.folderName && defaultBranch === previousBranch) {
      setEdit(null);
      setFormError(undefined);
      return;
    }
    const result = UpdateProjectRepositorySchema.safeParse({
      ...(folderName === current.folderName ? {} : { folderName }),
      ...(defaultBranch === previousBranch ? {} : { defaultBranch }),
    });
    if (!result.success) {
      setFormError(result.error.issues[0]?.message);
      return;
    }
    setFormError(undefined);
    mutation.mutate({ kind: 'update', id: edit.id, input: result.data });
  }

  return (
    <TabScroll className="flex flex-col gap-3">
      {repositories.isPending && <p role="status">Loading repositories…</p>}
      {repositories.isError && (
        <FieldMessage tone="error">{errorMessage(repositories.error)}</FieldMessage>
      )}
      {repositories.data?.map((repository) => (
        <section
          key={repository.id}
          aria-label={repository.fullName}
          className="border-b border-line py-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="m-0 break-all text-[15px] font-semibold">{repository.fullName}</h3>
              <p title={repository.repoUrl} className="m-0 text-secondary text-ink-3">
                {options.find(({ connectionId }) => connectionId === repository.connectionId)
                  ?.displayName ??
                  URL.parse(repository.repoUrl)?.host ??
                  repository.repoUrl}
              </p>
              <p className="m-0 text-secondary text-ink-3">
                {repository.primary ? 'Primary · ' : ''}
                {repository.folderName} · {repository.defaultBranch}
                {repository.defaultBranchAuto ? ' (automatic)' : ''}
              </p>
            </div>
            {canManage && (
              <div className="flex flex-wrap gap-1">
                <Button
                  disabled={mutation.isPending}
                  onClick={() => {
                    setAdding(false);
                    setFormError(undefined);
                    setEdit({
                      id: repository.id,
                      folder: repository.folderName,
                      branch: repository.defaultBranchAuto ? '' : repository.defaultBranch,
                    });
                  }}
                >
                  Edit
                </Button>
                {!repository.primary && (
                  <>
                    <Button
                      disabled={mutation.isPending}
                      onClick={() => {
                        mutation.mutate({
                          kind: 'update',
                          id: repository.id,
                          input: { primary: true },
                        });
                      }}
                    >
                      Set primary
                    </Button>
                    <Button
                      disabled={mutation.isPending}
                      onClick={() => {
                        mutation.mutate({ kind: 'remove', id: repository.id });
                      }}
                    >
                      Remove
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>
          {canManage && edit?.id === repository.id && (
            <form onSubmit={save} className="mt-3 flex flex-wrap items-end gap-2">
              <TextField
                label="Workspace folder"
                value={edit.folder}
                onChange={(event) => {
                  setEdit({ ...edit, folder: event.target.value });
                }}
              />
              <TextField
                label="Default branch (optional)"
                value={edit.branch}
                placeholder="Automatic"
                onChange={(event) => {
                  setEdit({ ...edit, branch: event.target.value });
                }}
              />
              <Button
                disabled={mutation.isPending}
                onClick={() => {
                  setEdit(null);
                  setFormError(undefined);
                }}
              >
                Cancel
              </Button>
              <Button disabled={mutation.isPending} type="submit" variant="primary">
                Save changes
              </Button>
            </form>
          )}
        </section>
      ))}
      {canManage && !adding && (
        <Button
          className="self-start"
          disabled={mutation.isPending}
          onClick={() => {
            setEdit(null);
            setFormError(undefined);
            setAdding(true);
          }}
        >
          Add repository
        </Button>
      )}
      {canManage && adding && (
        <form onSubmit={add} className="flex flex-col gap-3">
          <RepositoryFields
            draft={newRepository}
            options={options}
            onChange={setNewRepository}
            disabled={mutation.isPending}
          />
          <div className="flex justify-end gap-2">
            <Button
              disabled={mutation.isPending}
              onClick={() => {
                setAdding(false);
                setFormError(undefined);
              }}
            >
              Cancel
            </Button>
            <Button disabled={mutation.isPending} type="submit" variant="primary">
              Add repository
            </Button>
          </div>
        </form>
      )}
      {formError !== undefined && <FieldMessage tone="error">{formError}</FieldMessage>}
      {mutation.isError && <FieldMessage tone="error">{errorMessage(mutation.error)}</FieldMessage>}
    </TabScroll>
  );
}
