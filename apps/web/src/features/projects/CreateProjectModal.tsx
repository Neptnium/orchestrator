import {
  CreateProjectRequestSchema,
  DEFAULT_BRANCH_PREFIX,
  MAX_PROJECT_NAME_LENGTH,
  PROJECT_COLORS,
  RepoUrlSchema,
  defaultProjectColor,
  projectInitial,
  type CreateProjectRequest,
  type Project,
  type ProjectVisibility,
} from '@app/protocol';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { flushSync } from 'react-dom';
import { useId, useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { useCurrentOrganization } from '../organizations/access';
import { createProject, fetchProjectRepositoryOptions } from './api';
import {
  EMPTY_REPOSITORY_DRAFT,
  RepositoryFields,
  RepositoryFolderField,
  repositoryRequest,
  type RepositoryDraft,
} from './RepositoryFields';
import { ProjectAvatar } from './ProjectAvatar';
import { ProjectVisibilityField } from './ProjectVisibilityField';
import { projectKeys } from './queries';

/** Names of the default project colours, for screen readers (same order as `PROJECT_COLORS`). */
const COLOR_NAMES: Readonly<Record<(typeof PROJECT_COLORS)[number], string>> = {
  '#7b61ff': 'Violet',
  '#4f8cff': 'Blue',
  '#22a6a1': 'Teal',
  '#3fae5f': 'Green',
  '#d4a017': 'Amber',
  '#e5743c': 'Orange',
  '#e05a7a': 'Pink',
  '#9a6be0': 'Purple',
};

/** Messages keyed by the checkout fields in the request schema. */
const REPOSITORY_ERRORS = {
  repoUrl: 'Enter a valid HTTPS repository URL or full name.',
  defaultBranch: 'Enter a valid Git branch name.',
  folderName: 'Enter a single workspace folder name (up to 80 characters).',
};

type RepositoryErrors = Partial<typeof REPOSITORY_ERRORS>;

interface FormErrors {
  name?: string;
  branchPrefix?: string;
  repositories: Record<number, RepositoryErrors>;
}

/**
 * Suggests a project name based on the last segment of the repository URL.
 * @param address - Resolved HTTPS repository URL, if there is one.
 * @returns The suggested project name or an empty string while the URL is incomplete.
 */
function suggestedName(address: string | undefined): string {
  const url = RepoUrlSchema.safeParse(address);
  if (!url.success) return '';
  const segment = new URL(url.data).pathname.split('/').filter(Boolean).at(-1) ?? 'repository';
  return segment.replace(/\.git$/i, '').slice(0, MAX_PROJECT_NAME_LENGTH);
}

/**
 * Sorts projects like `GET /api/projects`: by name (case and accents
 * ignored), then id.
 *
 * @param projects - Projects.
 * @returns A new sorted list.
 */
function byName(projects: readonly Project[]): Project[] {
  const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
  return [...projects].sort((a, b) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id));
}

/** Props of {@link CreateProjectForm}. */
interface CreateProjectFormProps {
  /** Receives the repository input, the dialog's first focus. */
  repositoryRef: RefObject<HTMLInputElement | null>;
  /** The creation, held by the dialog so it cannot close while it runs. */
  mutation: UseMutationResult<Project, Error, CreateProjectRequest>;
  /** Called by the Cancel button. */
  onCancel: () => void;
}

/**
 * Shows the repository first and collects checkout and project overrides on demand.
 * @param props - Repository input ref, the creation and the cancel handler.
 * @returns The form.
 */
function CreateProjectForm({ repositoryRef, mutation, onCancel }: CreateProjectFormProps) {
  const [nameOverride, setNameOverride] = useState<string>();
  const [repositories, setRepositories] = useState([{ id: 0, draft: EMPTY_REPOSITORY_DRAFT }]);
  const [primaryId, setPrimaryId] = useState(0);
  const nextId = useRef(1);
  const organizationId = useCurrentOrganization()?.id;
  const {
    data: options = [],
    isLoading: loadingSources,
    isError: failedSources,
  } = useQuery({
    queryKey: ['project-repository-options', organizationId],
    queryFn: () => fetchProjectRepositoryOptions(organizationId),
    enabled: organizationId !== undefined,
    retry: false,
  });
  const [branchPrefix, setBranchPrefix] = useState(DEFAULT_BRANCH_PREFIX);
  const [pickedColor, setPickedColor] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<ProjectVisibility>('public');
  const [errors, setErrors] = useState<FormErrors>({ repositories: {} });
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsId = useId();
  const [first, ...additional] = repositories;
  const checkouts = repositories.map(({ id, draft }) => ({
    ...repositoryRequest(draft, options),
    primary: id === primaryId,
  }));
  const primaryName = suggestedName(checkouts.find(({ primary }) => primary)?.repoUrl);
  const name = nameOverride ?? (primaryName || suggestedName(checkouts[0]?.repoUrl));
  const color = pickedColor ?? defaultProjectColor(name.trim());
  const pending = mutation.isPending;

  if (first === undefined) return null;
  const firstErrors = errors.repositories[first.id];
  const changeRepository = (id: number, draft: RepositoryDraft) => {
    setRepositories((rows) => rows.map((row) => (row.id === id ? { id, draft } : row)));
  };
  const removeRepository = (id: number) => {
    const remaining = repositories.filter((row) => row.id !== id);
    if (remaining[0] === undefined) return;
    setRepositories(remaining);
    if (id === primaryId) setPrimaryId(remaining[0].id);
  };
  const repositoryActions = (id: number, label: string) => (
    <div className="flex items-center justify-between gap-2">
      <label className="flex min-h-8 items-center gap-2 text-secondary mobile:min-h-10">
        <input
          type="radio"
          name="primary-repository"
          checked={id === primaryId}
          disabled={pending}
          onChange={() => {
            setPrimaryId(id);
          }}
        />
        {`Use ${label.toLowerCase()} as primary`}
      </label>
      <Button
        touchTarget
        variant="ghost"
        disabled={pending}
        aria-label={`Remove ${label.toLowerCase()}`}
        onClick={() => {
          removeRepository(id);
        }}
      >
        Remove
      </Button>
    </div>
  );

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const parsed = CreateProjectRequestSchema.safeParse({
      name,
      repositories: checkouts,
      branchPrefix: branchPrefix.trim(),
      color,
      ...(visibility === 'private' ? { visibility } : {}),
    });
    if (!parsed.success) {
      const next: FormErrors = { repositories: {} };
      for (const { path } of parsed.error.issues) {
        const [field, index, input] = path;
        if (field === 'name')
          next.name = `Enter a name (up to ${MAX_PROJECT_NAME_LENGTH} characters).`;
        if (field === 'branchPrefix') {
          next.branchPrefix = 'Use lowercase letters, digits and inner "-" (up to 32 characters).';
        }
        if (field === 'repositories') {
          const id = typeof index === 'number' ? (repositories[index]?.id ?? first.id) : first.id;
          const key = input === 'defaultBranch' || input === 'folderName' ? input : 'repoUrl';
          (next.repositories[id] ??= {})[key] = REPOSITORY_ERRORS[key];
        }
      }
      const form = event.currentTarget;
      flushSync(() => {
        setErrors(next);
        if (
          next.branchPrefix !== undefined ||
          next.repositories[first.id]?.folderName !== undefined ||
          additional.some(({ id }) => next.repositories[id] !== undefined)
        ) {
          setOptionsOpen(true);
        }
      });
      form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    setErrors({ repositories: {} });
    mutation.mutate(parsed.data);
  };

  return (
    <form onSubmit={onSubmit} noValidate className="flex min-h-0 flex-col gap-3">
      <div className="-mx-1 flex min-h-0 flex-col gap-3 overflow-y-auto p-1">
        {(loadingSources || failedSources) && (
          <p role="status" className="m-0 text-secondary text-ink-3">
            {loadingSources
              ? 'Loading connected repositories…'
              : 'Connected repositories are unavailable. Enter a repository URL.'}
          </p>
        )}
        <RepositoryFields
          draft={first.draft}
          options={options}
          disabled={pending}
          error={firstErrors?.repoUrl}
          branchError={firstErrors?.defaultBranch}
          addressRef={repositoryRef}
          hideFolder
          touchTargets
          onChange={(draft) => {
            changeRepository(first.id, draft);
          }}
          afterAddress={
            <div className="flex items-end gap-3">
              {name.trim() !== '' && (
                <ProjectAvatar
                  project={{ color, initial: projectInitial(name) }}
                  size={28}
                  className="self-start mt-[25px] mobile:mt-7"
                />
              )}
              <TextField
                label="Name"
                required
                maxLength={MAX_PROJECT_NAME_LENGTH}
                autoComplete="off"
                placeholder="Repository name"
                value={name}
                error={errors.name ?? null}
                disabled={pending}
                onChange={(event) => {
                  setNameOverride(event.target.value);
                }}
                className="min-w-0 flex-1 mobile:[&_input]:h-10"
              />
            </div>
          }
        />
        <div className="border-t border-line pt-2">
          <Button
            touchTarget
            icon={optionsOpen ? 'chevron-down' : 'chevron-right'}
            aria-expanded={optionsOpen}
            aria-controls={optionsId}
            onClick={() => {
              setOptionsOpen(!optionsOpen);
            }}
          >
            More options
          </Button>
          <div id={optionsId} hidden={!optionsOpen}>
            <div className="flex flex-col gap-4 pt-3">
              <RepositoryFolderField
                value={first.draft.folderName}
                disabled={pending}
                error={firstErrors?.folderName}
                touchTarget
                onChange={(folderName) => {
                  changeRepository(first.id, { ...first.draft, folderName });
                }}
              />
              <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
                <legend className="mb-1.5 p-0 text-secondary font-medium text-ink-2">
                  Additional repositories
                </legend>
                {additional.length > 0 && repositoryActions(first.id, 'First repository')}
                {additional.map(({ id, draft }, index) => (
                  <div
                    key={id}
                    className="flex flex-col gap-2 rounded-control border border-line p-3"
                  >
                    {repositoryActions(id, `Repository ${index + 2}`)}
                    <RepositoryFields
                      draft={draft}
                      options={options}
                      disabled={pending}
                      error={errors.repositories[id]?.repoUrl}
                      branchError={errors.repositories[id]?.defaultBranch}
                      folderError={errors.repositories[id]?.folderName}
                      touchTargets
                      onChange={(value) => {
                        changeRepository(id, value);
                      }}
                    />
                  </div>
                ))}
                <Button
                  touchTarget
                  variant="ghost"
                  icon="plus"
                  disabled={pending}
                  className="self-start"
                  onClick={() => {
                    const id = nextId.current++;
                    setRepositories((rows) => [...rows, { id, draft: EMPTY_REPOSITORY_DRAFT }]);
                  }}
                >
                  Add repository
                </Button>
              </fieldset>
              <TextField
                label="Branch prefix"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                hint={`Tasks push to ${branchPrefix.trim() || '…'}/<task>/root.`}
                value={branchPrefix}
                error={errors.branchPrefix ?? null}
                disabled={pending}
                onChange={(event) => {
                  setBranchPrefix(event.target.value);
                }}
                className="[&_input]:font-code mobile:[&_input]:h-10"
              />
              <ProjectVisibilityField
                value={visibility}
                onChange={setVisibility}
                disabled={pending}
              />
              <fieldset disabled={pending} className="m-0 flex flex-col gap-1.5 border-0 p-0">
                <legend className="mb-1.5 p-0 text-secondary font-medium text-ink-2">Colour</legend>
                <div className="flex flex-wrap gap-2">
                  {PROJECT_COLORS.map((swatch) => (
                    <label
                      key={swatch}
                      className={cx(
                        'relative inline-flex size-8 items-center justify-center rounded-control border has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus mobile:size-10',
                        swatch === color ? 'border-ink bg-surface-2' : 'border-line-strong',
                      )}
                    >
                      <input
                        type="radio"
                        name="project-colour"
                        value={swatch}
                        checked={swatch === color}
                        onChange={() => {
                          setPickedColor(swatch);
                        }}
                        className="sr-only"
                      />
                      <span
                        aria-hidden="true"
                        style={{ backgroundColor: swatch }}
                        className="size-5 rounded-[5px] mobile:size-6"
                      />
                      <span className="sr-only">{COLOR_NAMES[swatch]}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>
          </div>
        </div>
      </div>
      {mutation.isError && (
        <p
          role="alert"
          className="m-0 max-h-24 shrink-0 overflow-auto text-secondary break-words text-red"
        >
          {errorMessage(mutation.error)}
        </p>
      )}
      <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-line pt-3">
        <Button
          touchTarget
          onClick={onCancel}
          disabled={pending}
          className="bg-surface-2! px-3.5 text-ink"
        >
          Cancel
        </Button>
        <Button touchTarget type="submit" variant="primary" disabled={pending}>
          {pending ? 'Creating…' : 'Create project'}
        </Button>
      </div>
    </form>
  );
}

/** Props of {@link CreateProjectModal}. */
export interface CreateProjectModalProps {
  /** Whether the dialog is shown. */
  open: boolean;
  /** Closes it; focus goes back to the button that opened it. */
  onClose: () => void;
}

/**
 * The "New project" dialog (V2 modal); it cannot be closed while the project
 * is being created. The form is mounted only while open, so it starts empty
 * each time. The app mounts one (`project-dialogs.tsx`).
 *
 * @param props - Open state and close handler.
 * @returns The dialog.
 */
export function CreateProjectModal({ open, onClose }: CreateProjectModalProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const repositoryRef = useRef<HTMLInputElement>(null);
  const organizationId = useCurrentOrganization()?.id;
  const mutation = useMutation({
    mutationFn: (request: CreateProjectRequest) => createProject({ ...request, organizationId }),
    onSuccess: async (project) => {
      queryClient.setQueryData<Project[]>(
        projectKeys.listFor(project.organizationId ?? organizationId),
        (list) => (list === undefined ? list : byName([...list, project])),
      );
      queryClient.setQueryData(projectKeys.project(project.id), project);
      void queryClient.invalidateQueries({ queryKey: projectKeys.list });
      onClose();
      await navigate({ to: '/projects/$projectId', params: { projectId: project.id } });
    },
  });
  const close = (): void => {
    if (mutation.isPending) return;
    // The next opening starts without the last attempt's error.
    mutation.reset();
    onClose();
  };
  return (
    <Modal
      open={open}
      onClose={close}
      title="New project"
      className="max-w-[560px] [&>div:last-child]:flex [&>div:last-child]:flex-col"
      initialFocusRef={repositoryRef}
      closeOnVeilClick={false}
      dismissible={!mutation.isPending}
    >
      {open && (
        <CreateProjectForm repositoryRef={repositoryRef} mutation={mutation} onCancel={close} />
      )}
    </Modal>
  );
}
