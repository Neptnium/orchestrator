import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';

/** Keeps the new account's Home session list empty in the gallery. */
function withoutSessions() {
  const fetchResponse = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.origin);
    return url.pathname === '/api/sessions' && (init?.method ?? 'GET') === 'GET'
      ? Promise.resolve(Response.json([]))
      : fetchResponse(input, init);
  };
}

export default [
  {
    order: 31,
    shots: [
      {
        name: 'onboarding-fresh',
        route: '/',
        mock: {
          onboarding: 'fresh',
          emptyPersonalSessions: true,
          organizationAccount: organizationAccount('owner', true),
        },
        initScript: withoutSessions,
        waitFor: 'main button:has-text("Create project")',
      },
      {
        name: 'onboarding-invited',
        route: '/',
        mock: {
          onboarding: 'noAgent',
          emptyPersonalSessions: true,
          organizationAccount: organizationAccount('member'),
          sampleProject: { ...projectRecord(), organizationId: team.id },
        },
        waitFor: 'main a:has-text("Open agent accounts")',
      },
      {
        name: 'onboarding-done',
        route: '/',
        mock: { onboarding: 'done' },
        waitFor: 'main:not(:has(#first-task-title)) a[href="/chat/new"]',
      },
      {
        name: 'onboarding-example',
        route: '/',
        mock: { onboarding: 'ready' },
        clicks: ['main a:has-text("Draft a task")'],
        waitForAfter: 'textarea',
      },
    ],
  },
] satisfies readonly ShotGroup[];
