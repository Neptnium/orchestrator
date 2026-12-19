import { createRoute, redirect } from '@tanstack/react-router';
import { SHARE_LINK_PAGE_PATH, ShareLinkTokenSchema } from '@app/protocol';
import { requireLogin } from '../features/auth/require-login';
import { ShareRedeemPage, shareTokenStorageKey } from '../features/share-links/ShareRedeemPage';
import { rootRoute } from './root';

/** Authenticated link redemption, with the credential carried in the fragment. */
export const shareRedeemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: SHARE_LINK_PAGE_PATH,
  beforeLoad: async ({ context, location }) => {
    if (location.hash !== '') {
      const token = ShareLinkTokenSchema.safeParse(location.hash);
      if (token.success) sessionStorage.setItem(shareTokenStorageKey, token.data);
      else sessionStorage.removeItem(shareTokenStorageKey);
      redirect({ to: SHARE_LINK_PAGE_PATH, hash: '', replace: true, throw: true });
      return;
    }
    await requireLogin({ context, location });
  },
  component: ShareRedeemPage,
});
