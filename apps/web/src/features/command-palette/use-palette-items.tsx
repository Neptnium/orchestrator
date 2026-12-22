import { sessionDisplayTitle, type Project, type SessionSummary } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useShellExtensions } from '../../shell/extensions';
import {
  DRAWER_OPEN_BUTTON_ID,
  SIDEBAR_HIDE_BUTTON_ID,
  SIDEBAR_SHOW_BUTTON_ID,
} from '../../shell/focus-targets';
import { useLogout } from '../auth/use-logout';
import { useSettingsSections } from '../instance-settings/sections';
import { useCurrentOrganization, useOrganizationAccess } from '../organizations/access';
import { PROJECT_BOARD_PATH, PROJECT_ORCHESTRATOR_PATH, projectPageHref } from '../projects/paths';
import { openProjectTask } from '../projects/project-dialogs';
import { projectsQuery, useProjectAccess } from '../projects/queries';
import { sessionQuery, sessionsQuery } from '../session/queries';
import { SessionActivityIcon } from '../session/SessionActivityIcon';
import { sessionRenameTriggerId, useCanRenameSession } from '../session/use-session-actions';
import type { PaletteItem } from './items';
import { openShortcuts } from './overlay-state';

/** Sessions listed as "Recent sessions" while the query is empty. */
const RECENT_LIMIT = 5;

/** What {@link usePaletteItems} returns. */
export interface PaletteItems {
  /** Every item the palette can list for this user. */
  items: readonly PaletteItem[];
  /** Whether a list the palette searches is still loading. */
  loading: boolean;
}

/**
 * Time a session was last active, for ordering recents.
 *
 * @param session - A session.
 * @returns Epoch milliseconds.
 */
function lastActive(session: SessionSummary): number {
  return Date.parse(session.lastActivityAt ?? session.updatedAt);
}

/**
 * Finds the control that shows or hides the sidebar on this screen: the
 * sidebar's own hide button, the top bar's show button, or the phone's
 * drawer button. The shell holds that state below the layout that mounts the
 * palette, so the palette presses the control.
 *
 * @returns The control, or null where there is no sidebar (settings pages).
 */
function sidebarToggle(): HTMLElement | null {
  for (const id of [SIDEBAR_HIDE_BUTTON_ID, SIDEBAR_SHOW_BUTTON_ID, DRAWER_OPEN_BUTTON_ID]) {
    const element = document.getElementById(id);
    if (element !== null) return element;
  }
  return null;
}

/**
 * Builds a session's row.
 *
 * @param session - The session.
 * @param group - Group to list it under.
 * @param projects - Projects by id, for the subtitle.
 * @param open - Opens the session page.
 * @returns The item.
 */
function sessionItem(
  session: SessionSummary,
  group: 'recent' | 'sessions',
  projects: ReadonlyMap<string, Project>,
  open: (sessionId: string) => void,
): PaletteItem {
  const project = session.projectId === null ? undefined : projects.get(session.projectId);
  return {
    id: `${group}:${session.id}`,
    group,
    title: sessionDisplayTitle(session),
    subtitle: project?.name ?? (session.role === 'orchestrator' ? 'Orchestrator' : 'Chat'),
    keywords: session.branch === null ? [] : [session.branch],
    leading: <SessionActivityIcon activity={session.activity} />,
    run: () => {
      open(session.id);
    },
  };
}

/**
 * Collects what the palette lists, from the data the rest of the app already
 * loads: projects, sessions, the settings sections the user may open, the
 * pages features contribute to the sidebar, and the app's actions. Mount it
 * only while the palette is open: it polls the lists it reads.
 *
 * Nothing the user may not use is listed: settings sections come from the
 * same permission check as the settings navigation, and "New chat" and "New
 * task" need `session.create`.
 *
 * @returns The items and whether any list is loading.
 */
export function usePaletteItems(): PaletteItems {
  const navigate = useNavigate();
  const router = useRouter();
  const { mutate: signOut } = useLogout();
  const { navItems, projectMenuItems = [] } = useShellExtensions();
  const org = useCurrentOrganization();
  const orgKey = org === null ? null : org?.id;
  const projects = useQuery(projectsQuery(orgKey));
  const sessions = useQuery(sessionsQuery(orgKey));
  const sections = useSettingsSections();
  const canCreate = useOrganizationAccess(undefined)('session.create') === null;
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const sessionId = /^\/sessions\/([^/]+)/.exec(pathname)?.[1];
  // The open session's own record: the list holds only the user's sessions, and
  // a teammate's worker opened from the board is not in it.
  const routeSession = useQuery({
    ...sessionQuery(sessionId ?? ''),
    enabled: sessionId !== undefined,
  });
  const canRename = useCanRenameSession(routeSession.data);
  const currentProjectId =
    /^\/projects\/([^/]+)/.exec(pathname)?.[1] ??
    (sessionId === undefined ? undefined : routeSession.data?.projectId);
  const currentProject = projects.data?.find((project) => project.id === currentProjectId);
  const projectAccess = useProjectAccess(currentProject?.id ?? null);
  const canCreateInProject = projectAccess('session.create') === null;
  const routes = router.routesByPath as Record<string, unknown>;

  const items = useMemo(() => {
    const list: PaletteItem[] = [];
    const byId = new Map((projects.data ?? []).map((project) => [project.id, project]));
    const openSession = (id: string): void => {
      void navigate({ to: '/sessions/$sessionId', params: { sessionId: id } });
    };

    // Actions.
    if (sessionId !== undefined && canRename) {
      list.push({
        id: 'action:rename-session',
        group: 'actions',
        title: 'Rename session',
        keywords: ['title', 'name'],
        run: () => {
          const control = document.getElementById(sessionRenameTriggerId(sessionId));
          if (control instanceof HTMLInputElement) control.focus();
          else control?.click();
        },
      });
    }
    if (canCreate) {
      list.push({
        id: 'action:new-chat',
        group: 'actions',
        title: 'New chat',
        keywords: ['task', 'session', 'start', 'create'],
        icon: 'plus',
        run: () => {
          void navigate({ to: '/chat/new' });
        },
      });
    }
    if (currentProject !== undefined && canCreateInProject && currentProject.archivedAt === null) {
      const { id, name } = currentProject;
      list.push({
        id: 'action:new-project-task',
        group: 'actions',
        title: `New task in ${name}`,
        keywords: ['worker', 'session', 'create'],
        icon: 'plus',
        run: () => {
          openProjectTask(id);
        },
      });
    }
    const toggle = sidebarToggle();
    if (toggle !== null) {
      list.push({
        id: 'action:toggle-sidebar',
        group: 'actions',
        title: 'Toggle sidebar',
        keywords: ['navigation', 'drawer', 'hide', 'show'],
        icon: 'sidebar',
        run: () => {
          toggle.click();
        },
      });
    }
    list.push(
      {
        id: 'action:shortcuts',
        group: 'actions',
        title: 'Keyboard shortcuts',
        keywords: ['keys', 'hotkeys', 'help'],
        icon: 'cursor-pick',
        shortcut: '?',
        run: openShortcuts,
      },
      {
        id: 'action:sign-out',
        group: 'actions',
        title: 'Sign out',
        keywords: ['log out', 'logout', 'leave'],
        icon: 'sign-in',
        run: () => {
          signOut();
        },
      },
    );

    // Navigation.
    list.push({
      id: 'nav:artifact-catalog',
      group: 'navigation',
      title: 'Go to Artifacts',
      keywords: ['reports', 'screenshots', 'files'],
      icon: 'artifacts',
      run: () => {
        void navigate({ to: '/artifact-catalog', search: {} });
      },
    });
    list.push({
      id: 'nav:home',
      group: 'navigation',
      title: 'Home',
      keywords: ['sessions', 'start'],
      icon: 'sidebar',
      run: () => {
        void navigate({ to: '/' });
      },
    });
    for (const { id, label, icon, link } of navItems) {
      list.push({
        id: `nav:${id}`,
        group: 'navigation',
        title: label,
        icon,
        run: () => {
          void navigate(link);
        },
      });
    }
    list.push({
      id: 'nav:archived',
      group: 'navigation',
      title: 'Archived sessions',
      subtitle: 'No project',
      keywords: ['archive', 'old', 'chats'],
      icon: 'archive',
      run: () => {
        void navigate({ to: '/archived' });
      },
    });
    list.push({
      id: 'nav:archived-projects',
      group: 'navigation',
      title: 'Archived projects',
      keywords: ['archive', 'unarchive', 'old'],
      icon: 'archive',
      run: () => {
        void navigate({ to: '/projects/archived' });
      },
    });
    for (const project of projects.data ?? []) {
      if (project.archivedAt !== null) continue;
      const open = (path: string): void => {
        void navigate({ href: projectPageHref(path, project.id) });
      };
      list.push({
        id: `nav:project:${project.id}`,
        group: 'navigation',
        title: project.name,
        subtitle: 'Project',
        keywords: ['sessions'],
        icon: 'folder',
        run: () => {
          void navigate({ to: '/projects/$projectId', params: { projectId: project.id } });
        },
      });
      list.push({
        id: `nav:project:${project.id}:archived`,
        group: 'navigation',
        title: `${project.name} archive`,
        subtitle: 'Archived sessions',
        keywords: ['archived', 'old'],
        icon: 'archive',
        run: () => {
          void navigate({ to: '/projects/$projectId/archived', params: { projectId: project.id } });
        },
      });
      if (Object.hasOwn(routes, PROJECT_BOARD_PATH)) {
        list.push({
          id: `nav:project:${project.id}:board`,
          group: 'navigation',
          title: `${project.name} board`,
          subtitle: 'Board',
          icon: 'board',
          run: () => {
            open(PROJECT_BOARD_PATH);
          },
        });
      }
      if (Object.hasOwn(routes, PROJECT_ORCHESTRATOR_PATH)) {
        list.push({
          id: `nav:project:${project.id}:orchestrator`,
          group: 'navigation',
          title: `${project.name} orchestrator`,
          subtitle: 'Orchestrator',
          icon: 'orchestrator',
          run: () => {
            open(PROJECT_ORCHESTRATOR_PATH);
          },
        });
      }
      for (const entry of projectMenuItems) {
        list.push({
          id: `nav:project:${project.id}:${entry.id}`,
          group: 'navigation',
          title: `${project.name} ${entry.label.toLowerCase()}`,
          subtitle: entry.label,
          icon: entry.icon,
          run: () => {
            entry.onSelect(project.id);
          },
        });
      }
    }

    // Settings.
    for (const [scope, entries] of [
      ['Settings', sections.personal],
      ['Organization settings', sections.organization],
    ] as const) {
      for (const section of entries) {
        // A section with tabs gives one item per tab the user may open, so a
        // match on a tab's name or rows opens that tab, not the first one.
        const pages =
          section.tabs.length === 0
            ? [{ path: section.path, title: section.label, rows: section.rows }]
            : section.tabs.map((tab) => ({
                path: tab.path,
                title: `${section.label} › ${tab.label}`,
                rows: section.entries
                  .filter((entry) => entry.path === tab.path)
                  .map((entry) => entry.label),
              }));
        for (const page of pages) {
          list.push({
            id: `settings:${page.path}`,
            group: 'settings',
            title: page.title,
            subtitle: scope,
            keywords: [section.label, ...page.rows, 'settings'],
            icon: section.icon,
            run: () => {
              void navigate({ to: page.path });
            },
          });
        }
      }
    }

    // Sessions.
    const active = [...(sessions.data ?? [])].sort((a, b) => lastActive(b) - lastActive(a));
    for (const session of active.slice(0, RECENT_LIMIT)) {
      list.push(sessionItem(session, 'recent', byId, openSession));
    }
    for (const session of active) list.push(sessionItem(session, 'sessions', byId, openSession));
    return list;
  }, [
    canRename,
    sessionId,
    canCreate,
    canCreateInProject,
    currentProject,
    signOut,
    navItems,
    navigate,
    projectMenuItems,
    projects.data,
    routes,
    sections.organization,
    sections.personal,
    sessions.data,
  ]);

  return {
    items,
    loading: projects.isPending || sessions.isPending,
  };
}
