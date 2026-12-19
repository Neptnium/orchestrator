import { MEMORY_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { MemoryPage } from './MemoryPage';

/** `/settings/memory` (`MEMORY_SETTINGS_PAGE_PATH`): project memory, in the settings. */
export const memoryRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: MEMORY_SETTINGS_PAGE_PATH,
  component: () => <MemoryPage />,
});
