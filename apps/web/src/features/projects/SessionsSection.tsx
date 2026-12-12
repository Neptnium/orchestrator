import { NO_PROJECT } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { NAV_ITEM_ACTIVE_CLASSES, NAV_ITEM_CLASSES } from '../../shell/NavItem';
import { SidebarGroup } from '../../shell/SidebarGroup';
import { Icon } from '../../ui/Icon';
import { archivedSessionsQuery } from './queries';
import { ScopeSessionList } from './ScopeSessionList';
import { useProjectsApi, useScopeSessions, useSidebarSelection } from './use-sidebar';

/**
 * The "Archived sessions" entry (navigation preview): a nav row to the
 * archived list with the number of archived sessions, every project included.
 *
 * @returns The link.
 */
export function ArchivedSessionsLink() {
  const { data } = useQuery(archivedSessionsQuery());
  const count = data?.length ?? 0;
  return (
    <Link
      to="/archived"
      className={NAV_ITEM_CLASSES}
      activeProps={{ className: NAV_ITEM_ACTIVE_CLASSES }}
    >
      <Icon name="archive" className="flex-none" />
      <span className="clip min-w-0 flex-1">Archived sessions</span>
      {count > 0 && (
        <span className="num flex-none text-secondary text-ink-3">
          {count}
          <span className="sr-only"> archived</span>
        </span>
      )}
    </Link>
  );
}

/** Props of {@link SessionsSection}. */
export interface SessionsSectionProps {
  /** Control at the right of the header: the `+` starting a project-less session. */
  action?: ReactNode;
}

/**
 * Sidebar section: the "Sessions" group, the sessions that belong to no
 * project (polled every 5 s), then the "Archived sessions" entry. On a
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
    <SidebarGroup id="sessions" title="Sessions" action={action}>
      <ScopeSessionList
        id={NO_PROJECT}
        sessions={sessions}
        error={error}
        selectedSessionId={sessionId}
        editable={api === 'available'}
        emptyLabel={api === 'missing' ? 'No sessions yet.' : 'No sessions outside projects.'}
      />
      {api === 'available' && <ArchivedSessionsLink />}
    </SidebarGroup>
  );
}
