import type { FeatureRegistration } from '../../../../app/registration';
import { PreviewPanel } from './PreviewPanel';

export default {
  sidePanelTabs: [
    {
      id: 'preview',
      label: 'Preview',
      icon: 'terminal',
      order: 50,
      permission: 'session.preview',
      Component: PreviewPanel,
      fill: true,
      wide: true,
    },
  ],
} satisfies FeatureRegistration;
