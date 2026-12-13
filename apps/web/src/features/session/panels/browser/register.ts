import type { FeatureRegistration } from '../../../../app/registration';
import { BrowserAddressSlot, BrowserPanel } from './BrowserPanel';

export default {
  sidePanelTabs: [
    {
      id: 'browser',
      permission: 'session.browser.view',
      label: 'Browser',
      icon: 'globe',
      order: 40,
      Component: BrowserPanel,
      Toolbar: BrowserAddressSlot,
      fill: true,
      wide: true,
    },
  ],
} satisfies FeatureRegistration;
