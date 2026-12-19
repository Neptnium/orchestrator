import type { Project } from '@app/protocol';
import { useState, type ReactNode } from 'react';
import { useOrganizationAccess } from '../organizations/access';
import { openCreateProject } from '../projects/project-dialogs';
import { useProjects } from '../projects/queries';
import { errorMessage } from '../../lib/http';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { Button } from '../../ui/Button';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Menu } from '../../ui/Menu';
import { Spinner } from '../../ui/Spinner';
import { featureUnavailable } from './api';

/**
 * Project picker and inset layout shared by the two sidebar pages.
 * @param props - Page title and the project content renderer.
 * @returns The scoped page layout.
 */
export function PageLayout({
  title,
  children,
}: {
  title: 'Automations' | 'Artifacts';
  children: (project: Project) => ReactNode;
}) {
  const query = useProjects();
  const createReason = useOrganizationAccess(undefined)('project.create');
  const [selected, setSelected] = useState<string>();
  const projects = query.data ?? [];
  const project =
    projects.find(({ id }) => id === selected) ??
    projects.find(({ archivedAt }) => archivedAt === null) ??
    projects[0];

  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 className="text-[18px] font-semibold">{title}</h1>
      </TopBar>
      <ContentPanel className="overflow-y-auto">
        <div className="mx-auto w-full max-w-[1160px] min-w-0 px-6 py-5 mobile:px-4 mobile:py-4">
          {query.isPending && <Loading label="Loading projects" />}
          {query.isError && project === undefined && (
            <LoadError error={query.error} feature={title} retry={() => void query.refetch()} />
          )}
          {query.isSuccess && project === undefined && (
            <div className="flex flex-col items-start gap-3">
              <p className="text-secondary text-ink-3">
                Create a project to use {title.toLowerCase()}.
              </p>
              <Button
                variant="primary"
                icon="plus"
                disabled={createReason !== null}
                title={createReason ?? undefined}
                aria-haspopup="dialog"
                className="mobile:min-h-10"
                onClick={openCreateProject}
              >
                New project
              </Button>
            </div>
          )}
          {project !== undefined && (
            <>
              <div className="mb-4 flex min-w-0 items-center gap-3">
                <span className="text-secondary text-ink-3">Project</span>
                <ChoiceMenu
                  label="Project"
                  value={project.id}
                  items={projects.map(({ id, name, archivedAt }) => ({
                    value: id,
                    label: archivedAt === null ? name : `${name} (archived)`,
                  }))}
                  onSelect={setSelected}
                />
              </div>
              {children(project)}
            </>
          )}
        </div>
      </ContentPanel>
    </>
  );
}

/**
 * Bordered, keyboard-operable selector with clipped long labels.
 * @param props - Accessible name, current value, choices, and selection callback.
 * @returns A trigger and its menu.
 */
export function ChoiceMenu<T extends string>({
  label,
  value,
  items,
  onSelect,
}: {
  label: string;
  value: T;
  items: { value: T; label: string; disabled?: boolean }[];
  onSelect: (value: T) => void;
}) {
  const current = items.find((item) => item.value === value)?.label ?? value;
  return (
    <Menu
      label={label}
      value={value}
      items={items}
      onSelect={onSelect}
      className="max-w-[min(320px,90vw)] [&_[role=menuitemradio]]:min-w-0 [&_[role=menuitemradio]_span]:truncate mobile:[&_[role=menuitemradio]]:min-h-10"
      renderTrigger={(props) => (
        <DropdownTrigger
          {...props}
          aria-label={`${label}: ${current}`}
          className="max-w-full min-w-0 shrink! mobile:min-h-10"
        >
          <span className="clip min-w-0" title={current}>
            {current}
          </span>
        </DropdownTrigger>
      )}
    />
  );
}

/**
 * Announces a pending section without relying on motion.
 * @param props - Label for the loading operation.
 * @returns The loading indicator.
 */
export function Loading({ label }: { label: string }) {
  return (
    <p role="status" className="flex items-center gap-2 py-4 text-secondary text-ink-3">
      <Spinner size={14} /> {label}…
    </p>
  );
}

/**
 * Explains a failed fetch and lets the user retry it.
 * @param props - Request error, feature name, and retry callback.
 * @returns The error and its retry button.
 */
export function LoadError({
  error,
  feature,
  retry,
}: {
  error: unknown;
  feature: string;
  retry: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 py-2 text-secondary">
      <p role="alert">
        {featureUnavailable(error)
          ? `${feature} are not available on this server yet.`
          : errorMessage(error)}
      </p>
      <Button icon="refresh" className="mobile:min-h-10" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}
