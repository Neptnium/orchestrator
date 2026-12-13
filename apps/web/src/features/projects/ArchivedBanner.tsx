import { useOrganizationAccess } from '../organizations/access';
import type { Project } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { setProjectArchived } from './api';
import { projectKeys } from './queries';

/** Props of {@link ArchivedBanner}. */
export interface ArchivedBannerProps {
  /** The archived project. */
  project: Project;
}

/**
 * Banner of an archived project's pages (its sessions, its board), with the
 * button restoring it. The answer replaces the project's detail and list
 * entries (which keep the newer copy), so the page, the sidebar and "+ Task"
 * follow at once, even while the project stream reconnects.
 *
 * @param props - The project.
 * @returns The banner.
 */
export function ArchivedBanner({ project }: ArchivedBannerProps) {
  const reason = useOrganizationAccess(project.organizationId)('project.settings.edit');
  const queryClient = useQueryClient();
  const restore = useMutation({
    mutationFn: () => setProjectArchived(project.id, false),
    onSuccess: (restored) => {
      queryClient.setQueryData(projectKeys.project(restored.id), restored);
      queryClient.setQueriesData<Project[]>({ queryKey: projectKeys.list }, (list) =>
        list?.map((entry) => (entry.id === restored.id ? restored : entry)),
      );
      void queryClient.invalidateQueries({ queryKey: projectKeys.list });
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-surface px-4 py-3">
      <Icon name="archive" className="flex-none text-ink-3" />
      <p className="m-0 min-w-0 flex-1 text-ui text-ink-2">
        This project is archived: it is hidden from the sidebar and takes no new tasks.
      </p>
      <Button
        icon="undo"
        disabled={restore.isPending || reason !== null}
        title={reason ?? undefined}
        onClick={() => {
          restore.mutate();
        }}
      >
        Restore project
      </Button>
      {restore.isError && (
        <p role="alert" className="m-0 w-full text-secondary text-red">
          {errorMessage(restore.error)}
        </p>
      )}
    </div>
  );
}
