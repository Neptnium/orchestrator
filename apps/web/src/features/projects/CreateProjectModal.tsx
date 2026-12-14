import {
  CreateProjectRequestSchema,
  DEFAULT_BRANCH_PREFIX,
  MAX_PROJECT_NAME_LENGTH,
  PROJECT_COLORS,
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
import { useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { useCurrentOrganization } from '../organizations/access';
import { createProject, fetchProjectRepositoryOptions } from './api';
import { EMPTY_REPOSITORY_DRAFT, RepositoryFields, repositoryRequest } from './RepositoryFields';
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

/** Fields of the form that can show an error. */
type Field = 'name' | 'repositories' | 'branchPrefix';

/** Message of each field's validation error. */
const FIELD_ERRORS: Readonly<Record<Field, string>> = {
  name: `Enter a name (up to ${MAX_PROJECT_NAME_LENGTH} characters).`,
  repositories: 'Enter a valid repository URL or full name, branch, and workspace folder.',
  branchPrefix: 'Use lowercase letters, digits and inner "-" (up to 32 characters).',
};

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
  /** Receives the name input, the dialog's first focus. */
  nameRef: RefObject<HTMLInputElement | null>;
  /** The creation, held by the dialog so it cannot close while it runs. */
  mutation: UseMutationResult<Project, Error, CreateProjectRequest>;
  /** Called by the Cancel button. */
  onCancel: () => void;
}

/**
 * The form of the "New project" dialog: name, repository, default branch
 * (read from the repository when left empty), branch prefix and colour (the
 * name's default colour until one is picked), with a live avatar preview.
 * Validated with `CreateProjectRequestSchema`; opens the project on success.
 *
 * @param props - Name input ref, the creation and the cancel handler.
 * @returns The form.
 */
function CreateProjectForm({ nameRef, mutation, onCancel }: CreateProjectFormProps) {
  const [name, setName] = useState('');
  const [repositories, setRepositories] = useState([{ id: 0, draft: EMPTY_REPOSITORY_DRAFT }]);
  const [primaryId, setPrimaryId] = useState(0);
  const nextId = useRef(1);
  const organizationId = useCurrentOrganization()?.id;
  const { data: options = [] } = useQuery({
    queryKey: ['project-repository-options', organizationId],
    queryFn: () => fetchProjectRepositoryOptions(organizationId),
    enabled: organizationId !== undefined,
    retry: false,
  });
  const [branchPrefix, setBranchPrefix] = useState(DEFAULT_BRANCH_PREFIX);
  const [pickedColor, setPickedColor] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<ProjectVisibility>('public');
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [repositoryErrorId, setRepositoryErrorId] = useState<number>();
  const color = pickedColor ?? defaultProjectColor(name.trim());

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = CreateProjectRequestSchema.safeParse({
      name,
      repositories: repositories.map(({ id, draft }) => ({
        ...repositoryRequest(draft, options),
        primary: id === primaryId,
      })),
      branchPrefix: branchPrefix.trim(),
      color,
      ...(visibility === 'private' ? { visibility } : {}),
    });
    if (!parsed.success) {
      const next: Partial<Record<Field, string>> = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if (typeof field === 'string' && field in FIELD_ERRORS) {
          next[field as Field] = FIELD_ERRORS[field as Field];
        }
      }
      const repositoryIndex = parsed.error.issues.find(({ path }) => path[0] === 'repositories')
        ?.path[1];
      const form = event.currentTarget;
      flushSync(() => {
        setErrors(next);
        setRepositoryErrorId(
          typeof repositoryIndex === 'number' ? repositories[repositoryIndex]?.id : primaryId,
        );
      });
      form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    setErrors({});
    mutation.mutate(parsed.data);
  };

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        {name.trim() === '' && pickedColor === null ? (
          // No name yet: a neutral tile, the colour comes from the name.
          <span
            aria-hidden="true"
            className="mt-[27px] size-7 flex-none rounded-[7px] border border-dashed border-line-strong"
          />
        ) : (
          <ProjectAvatar
            project={{ color, initial: name.trim() === '' ? '' : projectInitial(name) }}
            size={28}
            className="mt-[27px]"
          />
        )}
        <TextField
          ref={nameRef}
          label="Name"
          required
          maxLength={MAX_PROJECT_NAME_LENGTH}
          autoComplete="off"
          placeholder="cctf-2"
          value={name}
          error={errors.name ?? null}
          onChange={(event) => {
            setName(event.target.value);
          }}
          className="min-w-0 flex-1 [&_input]:h-10"
        />
      </div>
      <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
        <legend className="mb-1.5 p-0 text-secondary font-medium text-ink-2">Repositories</legend>
        {repositories.map(({ id, draft }) => (
          <div key={id} className="flex flex-col gap-2 rounded-control border border-line p-3">
            {repositories.length > 1 && (
              <div className="flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-secondary">
                  <input
                    type="radio"
                    name="primary-repository"
                    checked={id === primaryId}
                    disabled={mutation.isPending}
                    onChange={() => {
                      setPrimaryId(id);
                    }}
                  />
                  Primary repository
                </label>
                <Button
                  variant="ghost"
                  disabled={mutation.isPending}
                  onClick={() => {
                    const remaining = repositories.filter((repository) => repository.id !== id);
                    setRepositories(remaining);
                    if (id === primaryId && remaining[0] !== undefined)
                      setPrimaryId(remaining[0].id);
                  }}
                >
                  Remove
                </Button>
              </div>
            )}
            <RepositoryFields
              draft={draft}
              options={options}
              disabled={mutation.isPending}
              error={id === repositoryErrorId ? errors.repositories : undefined}
              onChange={(value) => {
                setRepositories((rows) =>
                  rows.map((row) => (row.id === id ? { id, draft: value } : row)),
                );
              }}
            />
          </div>
        ))}
        <Button
          variant="ghost"
          disabled={mutation.isPending}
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
        onChange={(event) => {
          setBranchPrefix(event.target.value);
        }}
        className="[&_input]:h-10 [&_input]:font-code"
      />
      <ProjectVisibilityField
        value={visibility}
        onChange={setVisibility}
        disabled={mutation.isPending}
      />
      <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
        <legend className="mb-1.5 p-0 text-secondary font-medium text-ink-2">Colour</legend>
        <div className="flex flex-wrap gap-2">
          {PROJECT_COLORS.map((swatch) => (
            <label
              key={swatch}
              className={cx(
                'relative inline-flex size-8 cursor-pointer items-center justify-center rounded-control border has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus mobile:size-10',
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
      {mutation.isError && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(mutation.error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button touchTarget onClick={onCancel} disabled={mutation.isPending} className="px-3.5">
          Cancel
        </Button>
        <Button touchTarget type="submit" variant="primary" disabled={mutation.isPending}>
          {mutation.isPending ? 'Creating…' : 'Create project'}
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
  const nameRef = useRef<HTMLInputElement>(null);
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
      className="max-w-[560px]"
      initialFocusRef={nameRef}
      closeOnVeilClick={false}
      dismissible={!mutation.isPending}
    >
      {open && <CreateProjectForm nameRef={nameRef} mutation={mutation} onCancel={close} />}
    </Modal>
  );
}
