import { PROJECT_MEMORY_MODES, type ProjectMemoryMode } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../../lib/http';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { FieldMessage, SectionTitle } from '../project-settings/layout';
import { useProjectAccess } from '../projects/queries';
import { AddMemoryEntry } from './AddMemoryEntry';
import { saveMemorySettings } from './api';
import { MEMORY_CEILING_LABELS, MEMORY_MODE_DESCRIPTIONS, MEMORY_MODE_LABELS } from './labels';
import { MemoryBrowser } from './MemoryBrowser';
import { memorySettingsQuery } from './queries';

/**
 * The project's agent memory setting: a segmented control for admins, the
 * value for the other members, and the organization's ceiling when it
 * restricts the project.
 *
 * @param props - The project.
 * @returns The setting.
 */
function MemoryMode({ projectId }: { projectId: string }) {
  const client = useQueryClient();
  const access = useProjectAccess(projectId);
  const query = useQuery(memorySettingsQuery(projectId));
  const save = useMutation({
    mutationFn: (mode: ProjectMemoryMode) => saveMemorySettings(projectId, mode),
    onSuccess: (settings) => {
      client.setQueryData(memorySettingsQuery(projectId).queryKey, settings);
    },
  });
  if (query.data === undefined) {
    return query.isError ? (
      <FieldMessage>{errorMessage(query.error)}</FieldMessage>
    ) : (
      <p role="status" className="m-0 text-ink-2">
        Loading setting…
      </p>
    );
  }
  const settings = query.data;
  const mode = save.isPending ? save.variables : settings.mode;
  const canEdit = access('project.settings.edit') === null;
  return (
    <div className="flex flex-col gap-2">
      {canEdit ? (
        <SegmentedControl
          label="Agent memory"
          semantics="radio"
          value={mode}
          options={PROJECT_MEMORY_MODES.map((value) => ({
            value,
            label: MEMORY_MODE_LABELS[value],
          }))}
          onChange={(value) => {
            if (!save.isPending) save.mutate(value);
          }}
          className="self-start"
        />
      ) : (
        <p className="m-0 text-ui text-ink">{MEMORY_MODE_LABELS[mode]}</p>
      )}
      <p className="m-0 text-secondary text-ink-3">{MEMORY_MODE_DESCRIPTIONS[mode]}</p>
      {settings.effectiveMode !== settings.mode && (
        <p role="note" className="m-0 text-secondary text-warning">
          The organization policy ({MEMORY_CEILING_LABELS[settings.ceiling].toLowerCase()}) makes it{' '}
          {MEMORY_MODE_LABELS[settings.effectiveMode].toLowerCase()} for this project.
        </p>
      )}
      {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
    </div>
  );
}

/** Props of {@link ProjectMemoryTab}. */
export interface ProjectMemoryTabProps {
  /** The project. */
  projectId: string;
  /** Clock for relative times (screenshots and tests freeze it). */
  now?: number;
}

/**
 * The Memory tab of a project's settings: the agent memory setting, a form
 * to add an entry, and the project's entries.
 *
 * @param props - The project.
 * @returns The tab.
 */
export function ProjectMemoryTab({ projectId, now }: ProjectMemoryTabProps) {
  const access = useProjectAccess(projectId);
  const canManage = access('project.memory.manage') === null;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <SectionTitle first>Agent memory</SectionTitle>
      <MemoryMode projectId={projectId} />
      {canManage && (
        <>
          <SectionTitle>Add an entry</SectionTitle>
          <AddMemoryEntry projectId={projectId} />
        </>
      )}
      <SectionTitle>Entries</SectionTitle>
      <MemoryBrowser
        projectId={projectId}
        canManage={canManage}
        {...(now === undefined ? {} : { now })}
      />
    </div>
  );
}
