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
import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { flushSync } from 'react-dom';
import { useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { useCurrentOrganization } from '../organizations/access';
import { createProject } from './api';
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
type Field = 'name' | 'repoUrl' | 'defaultBranch' | 'branchPrefix';

/** Message of each field's validation error. */
const FIELD_ERRORS: Readonly<Record<Field, string>> = {
  name: `Enter a name (up to ${MAX_PROJECT_NAME_LENGTH} characters).`,
  repoUrl: 'Enter a public https git URL without credentials.',
  defaultBranch: 'Use letters, digits, ".", "_", "-" and "/" (no "..", no leading "-").',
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
  const [repoUrl, setRepoUrl] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('');
  const [branchPrefix, setBranchPrefix] = useState(DEFAULT_BRANCH_PREFIX);
  const [pickedColor, setPickedColor] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<ProjectVisibility>('public');
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const color = pickedColor ?? defaultProjectColor(name.trim());

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const branch = defaultBranch.trim();
    const parsed = CreateProjectRequestSchema.safeParse({
      name,
      repoUrl: repoUrl.trim(),
      defaultBranch: branch === '' ? undefined : branch,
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
      const form = event.currentTarget;
      flushSync(() => {
        setErrors(next);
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
      <TextField
        label="Repository"
        required
        type="url"
        inputMode="url"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="https://github.com/owner/repo.git"
        hint="Public https URL. Every task clones it; it cannot change later."
        value={repoUrl}
        error={errors.repoUrl ?? null}
        onChange={(event) => {
          setRepoUrl(event.target.value);
        }}
        className="[&_input]:h-10"
      />
      <div className="grid grid-cols-2 gap-4 mobile:grid-cols-1">
        <TextField
          label="Default branch (optional)"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Read from the repository"
          hint="Pull requests target it."
          value={defaultBranch}
          error={errors.defaultBranch ?? null}
          onChange={(event) => {
            setDefaultBranch(event.target.value);
          }}
          className="[&_input]:h-10 [&_input]:font-code"
        />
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
      </div>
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
