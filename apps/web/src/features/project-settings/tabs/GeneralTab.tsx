import {
  AgentExecutionModeSchema,
  BranchPrefixSchema,
  ProjectSettingsPatchSchema,
  GitBranchNameSchema,
  ProjectNameSchema,
  SandboxIdleMinutesSchema,
  workerBranchName,
  type Project,
  type UpdateProjectRequest,
} from '@app/protocol';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { Spinner } from '../../../ui/Spinner';
import { TextField } from '../../../ui/TextField';
import { Toggle } from '../../../ui/Toggle';
import { PolicyResourceFields, readResourceFields } from '../../organizations/PolicyResourceFields';
import { ProjectAvatar } from '../../projects/ProjectAvatar';
import { ConfirmDialog } from '../ConfirmDialog';
import { InlineEditor, PencilButton, SettingRow } from '../controls';
import { FieldMessage, SectionTitle, TabScroll } from '../layout';
import { useProjectPatch } from '../project-patch';
import { useUnsavedChanges } from '../unsaved-changes';
import { SandboxImageSection } from './SandboxImageSection';
import { MergeSettingsRows } from './MergeSettingsRows';
import { schemaError } from '../validation';

/*
 * The General tab (docs/protocol.md "Project settings", General): the rows
 * the protocol maps to fields. Each row saves itself (the mockup's pencils
 * and toggle): the new value shows at once and goes back if the server
 * refuses it, with the reason under the row. The mockup's "Project folder"
 * and "Workers request a built-in review" are not modelled by the protocol
 * and are left out.
 */

/** Props of a General row. */
interface RowProps {
  /** The project. */
  project: Project;
}

/** A refused attempt to show in the reopened editor. */
interface Refused {
  /** What the user tried to save. */
  draft: string;
  /** Why it was refused. */
  error: string;
}

/**
 * State of a row edited with a pencil: closed, open on a draft, or reopened
 * after a refusal. Focus goes back to the pencil when the editor closes.
 *
 * @returns The state, its setters and the pencil's ref.
 */
function useRowEditor() {
  const [editing, setEditing] = useState<Refused | 'open' | null>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && editing === null) pencil.current?.focus();
    wasEditing.current = editing !== null;
  }, [editing]);
  return { editing, setEditing, pencil };
}

/**
 * Saving indicator after a row's value while its change is sent.
 *
 * @param props - Whether a save runs.
 * @returns The spinner, or nothing.
 */
function Saving({ pending }: { pending: boolean }) {
  return pending ? <Spinner size={12} tone="idle" label="Saving" className="mx-1" /> : null;
}

/**
 * "Project name": the name, renamed in place.
 *
 * @param props - The project.
 * @returns The row.
 */
function NameRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const { editing, setEditing, pencil } = useRowEditor();
  const save = (name: string): void => {
    setEditing(null);
    patch.mutate(
      { name },
      {
        onError: (error) => {
          setEditing({ draft: name, error: errorMessage(error) });
        },
      },
    );
  };
  return (
    <SettingRow label="Project name">
      {editing === null ? (
        <span className="inline-flex min-w-0 items-center gap-1 text-ink-2">
          <ProjectAvatar project={project} />
          <span className="clip">{project.name}</span>
          <Saving pending={patch.isPending} />
          <PencilButton
            ref={pencil}
            label="Rename project"
            onClick={() => {
              setEditing('open');
            }}
          />
        </span>
      ) : (
        <InlineEditor
          label="Project name"
          unsavedKey="general.name"
          unsavedLabel="the project name"
          saved={project.name}
          initial={editing === 'open' ? project.name : editing.draft}
          initialError={editing === 'open' ? null : editing.error}
          validate={(value) => schemaError(ProjectNameSchema, value, 'a name')}
          onSubmit={save}
          onCancel={() => {
            setEditing(null);
          }}
        />
      )}
    </SettingRow>
  );
}

function RepositoryAvatarRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const labelId = useId();
  return (
    <SettingRow
      label="Use the repository owner's avatar"
      labelId={labelId}
      message={patch.isError ? <FieldMessage>{errorMessage(patch.error)}</FieldMessage> : undefined}
    >
      <Toggle
        checked={project.repositoryAvatar?.enabled ?? true}
        aria-labelledby={labelId}
        disabled={patch.isPending}
        onCheckedChange={(useRepositoryAvatar) => {
          patch.mutate({ useRepositoryAvatar });
        }}
      />
    </SettingRow>
  );
}

/**
 * Shows the current primary URL. Changes are made in Repositories.
 *
 * @param props - The project.
 * @returns The row.
 */
function RepositoryRow({ project }: RowProps) {
  return (
    <SettingRow label="Repository">
      <span title={project.repoUrl} className="mono clip pr-8 text-[13px] text-ink-2 mobile:pr-0">
        {project.repoUrl}
      </span>
    </SettingRow>
  );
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
          <Saving pending={patch.isPending} />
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
 * "Session prefix": the first part of worker branch names.
 *
 * @param props - The project.
 * @returns The row.
 */
function PrefixRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const { editing, setEditing, pencil } = useRowEditor();
  const save = (branchPrefix: string): void => {
    setEditing(null);
    patch.mutate(
      { branchPrefix },
      {
        onError: (error) => {
          setEditing({ draft: branchPrefix, error: errorMessage(error) });
        },
      },
    );
  };
  return (
    <SettingRow
      label="Session prefix"
      description={
        <>
          Branches are named{' '}
          <span className="mono text-meta">
            {workerBranchName(project.branchPrefix, '<session>')}
          </span>
          .
        </>
      }
    >
      {editing === null ? (
        <span className="inline-flex min-w-0 items-center gap-1 text-ink-2">
          <span className="mono clip text-[13px]">{project.branchPrefix}</span>
          <Saving pending={patch.isPending} />
          <PencilButton
            ref={pencil}
            label="Edit session prefix"
            onClick={() => {
              setEditing('open');
            }}
          />
        </span>
      ) : (
        <InlineEditor
          label="Session prefix"
          unsavedKey="general.prefix"
          unsavedLabel="the session prefix"
          saved={project.branchPrefix}
          initial={editing === 'open' ? project.branchPrefix : editing.draft}
          initialError={editing === 'open' ? null : editing.error}
          validate={(value) => schemaError(BranchPrefixSchema, value, 'a prefix')}
          onSubmit={save}
          onCancel={() => {
            setEditing(null);
          }}
          mono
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

function SandboxLimits({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const [error, setError] = useState<string | null>(null);
  const resources = project.settings.sandboxResources;
  const hosts = project.settings.egress.allowedHosts.join(', ');
  return (
    <details className="my-4 rounded-control border border-line p-3">
      <summary className="cursor-pointer font-medium">
        Sandbox limits and extra egress hosts
      </summary>
      <form
        key={JSON.stringify([resources, hosts])}
        className="flex flex-col items-start gap-3 pt-3"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const limits = readResourceFields(data);
          const input = data.get('hosts');
          const hostText = typeof input === 'string' ? input : '';
          const candidate = {
            ...(hostText === hosts
              ? {}
              : {
                  egress: {
                    allowedHosts: hostText
                      .split(',')
                      .map((host) => host.trim())
                      .filter(Boolean),
                  },
                }),
            ...(JSON.stringify(limits) === JSON.stringify(resources ?? {})
              ? {}
              : {
                  sandboxResources: Object.keys(limits).length === 0 ? null : limits,
                }),
          };
          if (Object.keys(candidate).length === 0) return;
          const result = ProjectSettingsPatchSchema.safeParse(candidate);
          if (!result.success) {
            setError(result.error.issues[0]?.message ?? 'Check the sandbox settings.');
            return;
          }
          setError(null);
          patch.mutate({ settings: result.data });
        }}
      >
        <fieldset
          disabled={patch.isPending}
          className="m-0 flex w-full flex-col gap-3 border-0 p-0"
        >
          <PolicyResourceFields limits={resources} />
          <TextField
            name="hosts"
            label="Extra egress hosts"
            defaultValue={hosts}
            placeholder="Separate host rules with commas"
          />
        </fieldset>
        {(error !== null || patch.isError) && (
          <FieldMessage>{error ?? errorMessage(patch.error)}</FieldMessage>
        )}
        <Button type="submit" disabled={patch.isPending}>
          Save sandbox settings
        </Button>
      </form>
    </details>
  );
}

/**
 * Edits the project's optional override of the instance idle timeout.
 * @param props - Project to edit.
 */
function IdleStopRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const { editing, setEditing, pencil } = useRowEditor();
  const minutes = project.settings.sandboxIdleStopMinutes;
  const saved = minutes === null ? '' : String(minutes);

  return (
    <SettingRow label="Stop idle sandboxes">
      {editing === null ? (
        <span className="inline-flex items-center gap-1 text-ink-2">
          {minutes === null ? 'Instance default' : minutes === 0 ? 'Off' : `After ${saved} min`}
          <Saving pending={patch.isPending} />
          <PencilButton
            ref={pencil}
            label="Edit sandbox idle timeout"
            onClick={() => {
              setEditing('open');
            }}
          />
        </span>
      ) : (
        <InlineEditor
          label="Idle timeout in minutes"
          unsavedKey="general.sandboxIdleStop"
          unsavedLabel="the sandbox idle timeout"
          saved={saved}
          initial={editing === 'open' ? saved : editing.draft}
          initialError={editing === 'open' ? null : editing.error}
          placeholder="Blank uses instance default, 0 turns off"
          validate={(value) =>
            value.trim() === ''
              ? null
              : schemaError(SandboxIdleMinutesSchema, Number(value), 'minutes between 0 and 525600')
          }
          onSubmit={(value) => {
            setEditing(null);
            patch.mutate(
              { settings: { sandboxIdleStopMinutes: value.trim() === '' ? null : Number(value) } },
              {
                onError: (error) => {
                  setEditing({ draft: value, error: errorMessage(error) });
                },
              },
            );
          }}
          onCancel={() => {
            setEditing(null);
          }}
        />
      )}
    </SettingRow>
  );
}

/** Adds the opt-in for workers launched by the project orchestrator.
 * @param props - Project to edit.
 */
function ShareOrchestratorSandboxRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const labelId = useId();
  return (
    <SettingRow
      label="Share the orchestrator sandbox"
      labelId={labelId}
      description="Workers started by this project's orchestrator use its sandbox and Git object store."
      message={patch.isError ? <FieldMessage>{errorMessage(patch.error)}</FieldMessage> : undefined}
    >
      <Toggle
        checked={project.settings.shareOrchestratorSandbox}
        aria-labelledby={labelId}
        disabled={patch.isPending}
        onCheckedChange={(shareOrchestratorSandbox) => {
          patch.mutate({ settings: { shareOrchestratorSandbox } });
        }}
      />
    </SettingRow>
  );
}

function AgentExecutionRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  return (
    <SettingRow label="Agent execution">
      <div className="flex flex-col items-end gap-1">
        <select
          aria-label="Agent execution"
          className="rounded border border-line bg-surface px-2 py-1 text-ui text-ink"
          value={project.settings.agentExecutionMode ?? ''}
          disabled={patch.isPending}
          onChange={(event) => {
            const value = event.currentTarget.value;
            patch.mutate({
              settings: {
                agentExecutionMode: value === '' ? null : AgentExecutionModeSchema.parse(value),
              },
            });
          }}
        >
          <option value="">Instance default</option>
          <option value="in_sandbox">In sandbox</option>
          <option value="agent_host">Agent host (experimental)</option>
        </select>
        {project.settings.agentExecutionMode === 'agent_host' && (
          <span className="text-secondary text-ink-2">
            Experimental, not verified against the real agent.
          </span>
        )}
        {patch.isError && <FieldMessage>{errorMessage(patch.error)}</FieldMessage>}
      </div>
    </SettingRow>
  );
}

/**
 * Confirms archiving and keeps the project's sidebar and settings in sync.
 *
 * @param props - The project.
 * @returns The danger zone.
 */
function ArchiveProjectSection({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const [confirm, setConfirm] = useState(false);
  const statusRef = useRef<HTMLSpanElement>(null);
  const archived = project.archivedAt !== null;

  return (
    <section aria-label="Danger zone" className="mt-4 border-t border-line">
      <SectionTitle>Danger zone</SectionTitle>
      <SettingRow
        label="Archive project"
        description="Hide this project from the sidebar and prevent new tasks. You can unarchive it from Archived projects."
      >
        {archived ? (
          <span ref={statusRef} role="status" tabIndex={-1} className="text-secondary text-ink-3">
            Project archived
          </span>
        ) : (
          <Button
            variant="primary"
            touchTarget
            aria-haspopup="dialog"
            className="border-transparent! bg-red! shadow-none! enabled:hover:brightness-110"
            onClick={() => {
              patch.reset();
              setConfirm(true);
            }}
          >
            Archive project
          </Button>
        )}
      </SettingRow>
      <ConfirmDialog
        open={confirm}
        title="Archive project?"
        description={`${project.name} will be hidden from the sidebar and stop accepting new tasks.`}
        confirmLabel="Archive project"
        pendingLabel="Archiving…"
        destructive
        pending={patch.isPending}
        error={patch.error}
        onClose={() => {
          setConfirm(false);
        }}
        onConfirm={() => {
          patch.mutate(
            { archived: true },
            {
              onSuccess: () => {
                setConfirm(false);
                requestAnimationFrame(() => statusRef.current?.focus());
              },
            },
          );
        }}
      />
    </section>
  );
}

/**
 * The General tab.
 *
 * @param props - The project.
 * @returns The tab's content.
 */
export function GeneralTab({ project }: RowProps) {
  return (
    <TabScroll>
      <section aria-label="Project details">
        <SectionTitle first>Project details</SectionTitle>
        <NameRow project={project} />
        <RepositoryRow project={project} />
        <RepositoryAvatarRow project={project} />
      </section>
      <section aria-label="Worktrees">
        <SectionTitle>Worktrees</SectionTitle>
        <DefaultBranchRow project={project} />
        <PrefixRow project={project} />
      </section>
      <AgentExecutionRow project={project} />
      <IdleStopRow project={project} />
      <ShareOrchestratorSandboxRow project={project} />
      <SandboxImageSection key={project.id} project={project} />
      <SandboxLimits project={project} />
      <section aria-label="Pull requests">
        <SectionTitle>Pull requests</SectionTitle>
        <AutoReviewRow project={project} />
        <MergeSettingsRows project={project} />
      </section>
      <ArchiveProjectSection project={project} />
    </TabScroll>
  );
}
