import type { FeatureRegistration } from '../../app/registration';
import { SessionsGroup } from '../../app/sessions-section';
import { InfoTab } from './info/InfoTab';
import { NewTaskAction, NewTaskDialog } from './NewTaskButton';
import { homeRoute, sessionRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    session: typeof homeRoute | typeof sessionRoute;
  }
}

export default {
  shellRoutes: [
    { route: homeRoute, order: 10 },
    { route: sessionRoute, order: 20 },
  ],
  sidebarSections: [{ id: 'sessions', Component: SessionsGroup, order: 10 }],
  topBarActions: [{ id: 'new-task', Component: NewTaskAction, order: 10 }],
  sidePanelTabs: [{ id: 'info', label: 'Info', icon: 'list', Component: InfoTab, order: 10 }],
  dialogs: [{ id: 'new-task', Component: NewTaskDialog, order: 10 }],
} satisfies FeatureRegistration;
