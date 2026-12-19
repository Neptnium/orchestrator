import type { FeatureRegistration } from '../../app/registration';
import { shareRedeemRoute } from '../../routes/share-redeem';

declare module '../../app/registration' {
  interface PublicFeatureRoutes {
    shareLink: typeof shareRedeemRoute;
  }
}

export default {
  publicRoutes: [{ route: shareRedeemRoute, order: 25 }],
} satisfies FeatureRegistration;
