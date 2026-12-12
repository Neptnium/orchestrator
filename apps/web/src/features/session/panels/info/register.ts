import type { FeatureRegistration } from '../../../../app/registration';
import { InfoTab } from './InfoTab';

export default {
  // First tab, so the default one. It scrolls by itself to keep the account pinned at the bottom.
  sidePanelTabs: [
    { id: 'info', label: 'Info', icon: 'list', Component: InfoTab, fill: true, order: 10 },
  ],
} satisfies FeatureRegistration;
