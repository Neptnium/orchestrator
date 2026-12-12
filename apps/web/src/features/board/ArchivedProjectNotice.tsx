import type { Project } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { setProjectArchived } from '../projects/api';
import { projectKeys } from '../projects/queries';

/** Props of {@link ArchivedProjectNotice}. */
export interface ArchivedProjectNoticeProps {
  /** The archived project. */
  project: Project;
}

/**
 * Banner above the board of an archived project, with the button restoring
 * it: `/projects/$projectId` opens the board, so the board must offer what
 * the project page offered. Same words and behaviour as the projects
 * feature's banner on its project page.
 *
 * @param props - The project.
 * @returns The banner.
 */
export function ArchivedProjectNotice({ project }: ArchivedProjectNoticeProps) {
  const queryClient = useQueryClient();
  const restore = useMutation({
    mutationFn: () => setProjectArchived(project.id, false),
    onSuccess: (restored) => {
      queryClient.setQueryData(projectKeys.project(restored.id), restored);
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
        disabled={restore.isPending}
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
