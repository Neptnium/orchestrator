import type { FeatureRegistration } from '../../app/registration';
import { openProjectSettings } from './open-request';
import { ProjectSettingsGear } from './SettingsGear';
import { SettingsHost } from './SettingsHost';

export default {
  dialogs: [{ id: 'project-settings', Component: SettingsHost, order: 40 }],
  sidebarFooter: [{ id: 'project-settings', Component: ProjectSettingsGear, order: 30 }],
  projectMenuItems: [
    {
      id: 'project-settings',
      label: 'Project settings',
      icon: 'gear',
      onSelect: (projectId) => {
        openProjectSettings(projectId);
      },
      order: 10,
    },
  ],
} satisfies FeatureRegistration;
