import { MeSchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { json, noContent } from '../responses.ts';
import { account } from './account.ts';

export default {
  samples: [{ name: 'account', schema: MeSchema, value: account }],
  routes: [
    {
      method: 'POST',
      path: '/api/auth/login',
      public: true,
      respond: () => json(200, account),
      update: ({ status }) => (status === 200 ? { authenticated: true } : {}),
    },
    {
      method: 'POST',
      path: '/api/auth/logout',
      public: true,
      respond: noContent,
      update: () => ({ authenticated: false }),
    },
    { method: 'GET', path: '/api/auth/me', respond: () => json(200, account) },
  ],
} satisfies FixtureContribution;
