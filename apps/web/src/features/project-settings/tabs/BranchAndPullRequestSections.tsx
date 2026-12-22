import { GitBranchNameSchema, type Project, type UpdateProjectRequest } from '@app/protocol';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { TextField } from '../../../ui/TextField';
import { Toggle } from '../../../ui/Toggle';
import { PencilButton, SavingIndicator, SettingRow } from '../controls';
import { FieldMessage, SectionTitle } from '../layout';
import { useProjectPatch } from '../project-patch';
import { useUnsavedChanges } from '../unsaved-changes';
import { schemaError } from '../validation';
import { MergeSettingsRows } from './MergeSettingsRows';

/*
 * The rules of the project's repositories, under their list on the
 * Repositories tab (ST9; they were on General): the branch new worktrees
 * start from, and how pull requests are reviewed and merged. Each row saves
 * itself, as on General.
 */

/** Props of a row. */
interface RowProps {
  /** The project. */
  project: Project;
}

/** Draft of the default branch editor. */
interface BranchDraft {
  /** Follow the remote's default branch. */
  auto: boolean;
  /** Branch typed, used when not `auto`. */
  branch: string;
}

/** Props of {@link BranchEditor}. */
interface BranchEditorProps {
  /** The project. */
  project: Project;
  /** Draft to start from. */
  initial: BranchDraft;
  /** Error of a refused attempt, or null. */
  initialError: string | null;
  /** Saves the draft. */
  onSubmit: (draft: BranchDraft) => void;
  /** Leaves without saving. */
  onCancel: () => void;
}

/**
 * Editor of the default branch: "Auto" (follow the remote's default branch)
 * or a branch name.
 *
 * @param props - Project, draft, error and handlers.
 * @returns The form.
 */
function BranchEditor({ project, initial, initialError, onSubmit, onCancel }: BranchEditorProps) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState(initialError);
  const autoLabelId = useId();
  const changed = draft.auto
    ? !project.defaultBranchAuto
    : project.defaultBranchAuto || draft.branch !== project.defaultBranch;
  useUnsavedChanges('general.branch', 'the default branch', changed);
  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };
  return (
    <form
      noValidate
      onKeyDown={onKeyDown}
      onSubmit={(event) => {
        event.preventDefault();
        if (!changed) {
          onCancel();
          return;
        }
        const message = draft.auto
          ? null
          : schemaError(GitBranchNameSchema, draft.branch, 'a branch');
        if (message !== null) {
          setError(message);
          return;
        }
        onSubmit(draft);
      }}
      className="flex w-[min(460px,100%)] flex-wrap items-start gap-2"
    >
      <span className="inline-flex h-[34px] items-center gap-2 mobile:h-10">
        <Toggle
          size="sm"
          checked={draft.auto}
          aria-labelledby={autoLabelId}
          onCheckedChange={(auto) => {
            setDraft({ ...draft, auto });
            setError(null);
          }}
        />
        <span id={autoLabelId} className="text-secondary text-ink-2">
          Auto
        </span>
      </span>
      <TextField
        label="Default branch"
        hideLabel
        value={draft.auto ? project.defaultBranch : draft.branch}
        disabled={draft.auto}
        error={error}
        autoFocus
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setDraft({ ...draft, branch: event.target.value });
          setError(null);
        }}
        className="min-w-[140px] flex-1 [&_input]:font-code [&_input]:text-mono mobile:[&_input]:h-10"
      />
      <Button variant="primary" type="submit" className="h-[34px] mobile:h-10">
        Save
      </Button>
      <Button onClick={onCancel} className="h-[34px] mobile:h-10">
        Cancel
      </Button>
    </form>
  );
}

/**
 * "Default branch": a branch, or "auto" (the remote's default branch, shown
 * after the word).
 *
 * @param props - The project.
 * @returns The row.
 */
function DefaultBranchRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const [editing, setEditing] = useState<{ draft: BranchDraft; error: string | null } | null>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && editing === null) pencil.current?.focus();
    wasEditing.current = editing !== null;
  }, [editing]);
  const save = (draft: BranchDraft): void => {
    setEditing(null);
    const request: UpdateProjectRequest = draft.auto
      ? { defaultBranchAuto: true }
      : { defaultBranch: draft.branch };
    patch.mutate(request, {
      onError: (error) => {
        setEditing({ draft, error: errorMessage(error) });
      },
    });
  };
  return (
    <SettingRow
      label="Default branch"
      description="New worktrees branch from it. Auto follows the remote's default branch."
    >
      {editing === null ? (
        <span className="inline-flex min-w-0 items-center gap-1 text-ink-2">
          {project.defaultBranchAuto ? (
            <>
              auto
              <span className="mono clip text-[13px] text-ink-3">({project.defaultBranch})</span>
            </>
          ) : (
            <span className="mono clip text-[13px]">{project.defaultBranch}</span>
          )}
          <SavingIndicator pending={patch.isPending} />
          <PencilButton
            ref={pencil}
            label="Edit default branch"
            onClick={() => {
              setEditing({
                draft: { auto: project.defaultBranchAuto, branch: project.defaultBranch },
                error: null,
              });
            }}
          />
        </span>
      ) : (
        <BranchEditor
          project={project}
          initial={editing.draft}
          initialError={editing.error}
          onSubmit={save}
          onCancel={() => {
            setEditing(null);
          }}
        />
      )}
    </SettingRow>
  );
}

/**
 * "Auto review PRs": whether new workers start with auto review on
 * (`settings.workerAutomation.autoReview`).
 *
 * @param props - The project.
 * @returns The row.
 */
function AutoReviewRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const labelId = useId();
  return (
    <SettingRow
      roomy
      label="Auto review PRs"
      labelId={labelId}
      description="When enabled, new worker sessions automatically review their pull requests. You can still toggle it per session after spawn."
      message={
        patch.isError ? (
          <FieldMessage>Could not change auto review: {errorMessage(patch.error)}</FieldMessage>
        ) : undefined
      }
    >
      <Toggle
        checked={project.settings.workerAutomation.autoReview}
        aria-labelledby={labelId}
        disabled={patch.isPending}
        onCheckedChange={(autoReview) => {
          patch.mutate({ settings: { workerAutomation: { autoReview } } });
        }}
        className="relative before:absolute before:-inset-2 before:content-['']"
      />
    </SettingRow>
  );
}

/**
 * The "Worktrees" (default branch) and "Pull requests" (auto review, merge
 * method, approvals, agent merges) sections of the Repositories tab.
 *
 * @param props - The project.
 * @returns The two sections.
 */
export function BranchAndPullRequestSections({ project }: RowProps) {
  return (
    <>
      <section aria-label="Worktrees">
        <SectionTitle>Worktrees</SectionTitle>
        <DefaultBranchRow project={project} />
      </section>
      <section aria-label="Pull requests">
        <SectionTitle>Pull requests</SectionTitle>
        <AutoReviewRow project={project} />
        <MergeSettingsRows project={project} />
      </section>
    </>
  );
}
