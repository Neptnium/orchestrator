import { MeSchema } from '@app/protocol';
import { setupStatusSchema } from '../../../../src/features/auth/api.ts';
import type { FixtureContribution } from '../contracts.ts';
import { json, noContent } from '../responses.ts';
import { account, footerAccount } from './account.ts';
import { setupAnswer } from './setup.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Whether the server has no account yet (first-run setup); false by default. */
    setupNeeded?: boolean;
  }
}

export default {
  samples: [
    { name: 'account', schema: MeSchema, value: account },
    { name: 'footer account', schema: MeSchema, value: footerAccount },
    { name: 'setup status', schema: setupStatusSchema, value: { needed: true } },
  ],
  routes: [
    {
      method: 'POST',
      path: '/api/auth/login',
      public: true,
      respond: (_request, options) => json(200, options.organizationAccount ?? account),
      update: ({ status }) => (status === 200 ? { authenticated: true } : {}),
    },
    {
      method: 'POST',
      path: '/api/auth/logout',
      public: true,
      respond: noContent,
      update: () => ({ authenticated: false }),
    },
    {
      method: 'GET',
      path: '/api/auth/me',
      respond: (_request, options) => json(200, options.organizationAccount ?? account),
    },
    {
      method: 'GET',
      path: '/api/setup',
      public: true,
      respond: (_request, options) => json(200, { needed: options.setupNeeded ?? false }),
    },
    {
      method: 'POST',
      path: '/api/setup',
      public: true,
      respond: (request, options) => setupAnswer(request.body, options.setupNeeded ?? false),
      update: ({ status }) => (status === 200 ? { authenticated: true, setupNeeded: false } : {}),
    },
  ],
} satisfies FixtureContribution;
