import {
  BranchPrefixSchema,
  ProjectNameSchema,
  workerBranchName,
  type Project,
} from '@app/protocol';
import { useId, useRef, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { Toggle } from '../../../ui/Toggle';
import { ProjectAvatar } from '../../projects/ProjectAvatar';
import { ConfirmDialog } from '../ConfirmDialog';
import {
  InlineEditor,
  PencilButton,
  SavingIndicator as Saving,
  SettingRow,
  useRowEditor,
} from '../controls';
import { FieldMessage, SectionTitle, TabScroll } from '../layout';
import { useProjectPatch } from '../project-patch';
import { schemaError } from '../validation';

/*
 * The General tab (docs/protocol.md "Project settings", General): the
 * project's identity (name, repository, avatar, session prefix) and the
 * danger zone. Each row saves itself (the mockup's pencils and toggle): the
 * new value shows at once and goes back if the server refuses it, with the
 * reason under the row. Branch and merge rules are on the Repositories tab
 * and the sandbox rows on the Sandbox tab (ST9). The mockup's "Project
 * folder" is not modelled by the protocol and is left out.
 */

/** Props of a General row. */
interface RowProps {
  /** The project. */
  project: Project;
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
        <PrefixRow project={project} />
      </section>
      <ArchiveProjectSection project={project} />
    </TabScroll>
  );
}
