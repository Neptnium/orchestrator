import type { FeatureRegistration } from '../../app/registration';
import { CommandPaletteHost } from './CommandPaletteHost';

export default {
  dialogs: [{ id: 'command-palette', Component: CommandPaletteHost, order: 95 }],
} satisfies FeatureRegistration;
