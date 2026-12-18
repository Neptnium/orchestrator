import type { FeatureRegistration } from '../../app/registration';
import { SidebarRail } from '../../app/sidebar-rail';
import { ProjectDialogs } from './project-dialogs';
import { ProjectsSection } from './ProjectsSection';
import { ProjectTaskAction } from './ProjectTaskButton';
import { archivedRoute, projectRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    projects: typeof projectRoute | typeof archivedRoute;
  }
}

export default {
  shellRoutes: [
    { route: projectRoute, order: 30 },
    { route: archivedRoute, order: 40 },
  ],
  sidebarSections: [
    { id: 'projects', Component: ProjectsSection, RailComponent: SidebarRail, order: 20 },
  ],
  topBarActions: [{ id: 'project-task', Component: ProjectTaskAction, order: 20 }],
  dialogs: [{ id: 'project-dialogs', Component: ProjectDialogs, order: 20 }],
} satisfies FeatureRegistration;
