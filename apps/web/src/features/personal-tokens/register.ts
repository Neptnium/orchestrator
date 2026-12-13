import { PERSONAL_TOKENS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { TokensPage } from './TokensPage';

const tokensRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
  component: TokensPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    tokens: typeof tokensRoute;
  }
}

export default {
  shellRoutes: [{ route: tokensRoute, order: 91 }],
} satisfies FeatureRegistration;
