import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { NewChatPage } from './NewChatPage';

const newChatRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/chat/new',
  component: NewChatPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    chat: typeof newChatRoute;
  }
}

export default {
  shellRoutes: [{ route: newChatRoute, order: 25 }],
} satisfies FeatureRegistration;
