import { NO_PROJECT } from '@app/protocol';
import type { ReactNode } from 'react';
import { SidebarGroup } from '../../shell/SidebarGroup';
import { ArchiveShortcut } from './ArchiveShortcut';
import { ScopeSessionList } from './ScopeSessionList';
import { useProjectsApi, useScopeSessions, useSidebarSelection } from './use-sidebar';

/** Props of {@link SessionsSection}. */
export interface SessionsSectionProps {
  /** Control at the right of the header: the `+` starting a project-less session. */
  action?: ReactNode;
}

/**
 * Sidebar section: the "Sessions" group, the sessions that belong to no
 * project (polled every 5 s), with an archive shortcut in the header. On a
 * server without the projects API it is the plain list of every session,
 * without pin or archive.
 *
 * @param props - The header's action.
 * @returns The section.
 */
export function SessionsSection({ action }: SessionsSectionProps) {
  const { sessionId } = useSidebarSelection();
  const api = useProjectsApi();
  // Polled: the sidebar opens no stream of its own (see `useSidebarSelection`).
  const { sessions, error } = useScopeSessions(NO_PROJECT, false);
  return (
    <SidebarGroup
      id="sessions"
      title="Sessions"
      action={action}
      hoverAction={
        api === 'available' ? (
          <ArchiveShortcut to="/archived" label="Archived sessions" />
        ) : undefined
      }
    >
      <ScopeSessionList
        id={NO_PROJECT}
        sessions={sessions}
        error={error}
        selectedSessionId={sessionId}
        editable={api === 'available'}
      />
    </SidebarGroup>
  );
}
