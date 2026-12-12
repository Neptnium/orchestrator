import { AccountFooter } from '../features/auth/AccountFooter';
import { loginRoute } from '../features/auth/login-route';
import { boardRoute } from '../features/board/routes';
import { ProjectsSection } from '../features/projects/ProjectsSection';
import { ProjectTaskAction } from '../features/projects/ProjectTaskButton';
import { archivedRoute, projectRoute } from '../features/projects/routes';
import { InfoTab } from '../features/session/info/InfoTab';
import { devComposerRoute } from '../features/session/composer/dev-route';
import { NewTaskAction } from '../features/session/NewTaskButton';
import { filesPanelTab } from '../features/session/panels/files/files-tab';
import { homeRoute, sessionRoute } from '../features/session/routes';
import type { ShellExtensions } from '../shell/extensions';
import { SessionsGroup } from './sessions-section';

/*
 * The one place features plug into the app. To add a page, a sidebar entry,
 * a top-bar control or a side panel tab: write it in its feature folder, then
 * add one line here. The shell itself never changes (see apps/web/README.md,
 * "Extension points").
 */

/** Pages outside the shell (no login needed): children of the root route. */
export const publicRoutes = [loginRoute, devComposerRoute] as const;

/** Signed-in pages, rendered inside the shell: children of `shellRoute`. */
export const shellRoutes = [
  homeRoute,
  sessionRoute,
  projectRoute,
  archivedRoute,
  boardRoute,
] as const;

/** What the shell renders besides the pages. */
export const shellExtensions: ShellExtensions = {
  // Sidebar links (Board, Automations, Artifacts): none exists yet.
  navItems: [],
  sidebarSections: [
    { id: 'sessions', Component: SessionsGroup },
    { id: 'projects', Component: ProjectsSection },
  ],
  sidebarFooter: [{ id: 'account', Component: AccountFooter }],
  topBarActions: [
    { id: 'new-task', Component: NewTaskAction },
    { id: 'project-task', Component: ProjectTaskAction },
  ],
  sidePanelTabs: [{ id: 'info', label: 'Info', icon: 'list', Component: InfoTab }, filesPanelTab],
};
