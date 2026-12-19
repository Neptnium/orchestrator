import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { MemberDetailPage } from './MemberDetailPage';

/** One member of the organization, for administrators. */
export const memberDetailRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization/members/$userId',
  component: function MemberDetailRoute() {
    const { userId } = memberDetailRoute.useParams();
    return <MemberDetailPage key={userId} userId={userId} />;
  },
});
