import type { FeatureRegistration } from '../../app/registration';
import { InstanceSettingsLink } from './InstanceSettingsLink';
import { sourceControlRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    sourceControl: typeof sourceControlRoute;
  }
}

export default {
  shellRoutes: [{ route: sourceControlRoute, order: 90 }],
  sidebarFooter: [{ id: 'instance-settings', Component: InstanceSettingsLink, order: 20 }],
} satisfies FeatureRegistration;
