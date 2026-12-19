import { CONTEXT_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { ContextPage } from './ContextPage';

/** `/settings/context` (`CONTEXT_SETTINGS_PAGE_PATH`): organization context, in the settings. */
export const contextRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: CONTEXT_SETTINGS_PAGE_PATH,
  component: () => <ContextPage />,
});
