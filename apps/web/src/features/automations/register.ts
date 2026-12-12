import { linkOptions } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { SessionArtifacts } from './ArtifactsPage';
import { artifactsRoute, automationsRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    automations: typeof automationsRoute | typeof artifactsRoute;
  }
}

export default {
  shellRoutes: [
    { route: automationsRoute, order: 70 },
    { route: artifactsRoute, order: 80 },
  ],
  navItems: [
    {
      id: 'automations',
      label: 'Automations',
      icon: 'automations',
      link: linkOptions({ to: '/automations' }),
      order: 70,
    },
    {
      id: 'artifacts',
      label: 'Artifacts',
      icon: 'artifacts',
      link: linkOptions({ to: '/artifacts' }),
      order: 80,
    },
  ],
  sidePanelTabs: [
    {
      id: 'artifacts',
      label: 'Artifacts',
      icon: 'artifacts',
      Component: SessionArtifacts,
      order: 60,
    },
  ],
} satisfies FeatureRegistration;
