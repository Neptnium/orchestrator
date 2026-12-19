import type { FeatureRegistration } from '../../app/registration';
import { KillSwitchButton } from './KillSwitchButton';

export default {
  // Just before the notification bell, after the page's right-end controls.
  topBarActions: [
    { id: 'kill-switch', Component: KillSwitchButton, order: 4, placement: 'after-end' },
  ],
} satisfies FeatureRegistration;
