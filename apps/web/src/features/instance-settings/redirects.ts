import {
  AGENTS_SETTINGS_PAGE_PATH,
  MODEL_ROUTING_SETTINGS_PAGE_PATH,
  SIGN_IN_SETTINGS_PAGE_PATH,
  SSO_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { createRoute, redirect } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';

/** The organization policies page: what has no subject page yet. */
export const POLICIES_SETTINGS_PATH = '/settings/organization/policies';

/**
 * Former settings addresses and the page that holds their settings now.
 *
 * @remarks
 * Bookmarks, links in emails and docs keep working. A page that became a
 * tab of a section keeps its address (Members, Teams and Invitations under
 * People, for instance), so only the pages that are gone are listed. The
 * query string and the hash are kept.
 */
export const SETTINGS_REDIRECTS: readonly { from: string; to: string; why: string }[] = [
  {
    from: SSO_SETTINGS_PAGE_PATH,
    to: SIGN_IN_SETTINGS_PAGE_PATH,
    why: 'Single sign-on is the first tab of Sign-in.',
  },
  {
    from: MODEL_ROUTING_SETTINGS_PAGE_PATH,
    to: AGENTS_SETTINGS_PAGE_PATH,
    why: 'Model routing is part of Agents and models.',
  },
  {
    from: '/settings/policy-defaults',
    to: POLICIES_SETTINGS_PATH,
    why: 'Policy defaults were folded into the organization policy (#260).',
  },
];

/**
 * One route per {@link SETTINGS_REDIRECTS} entry: it replaces the history
 * entry with the new address.
 */
export const settingsRedirectRoutes = SETTINGS_REDIRECTS.map(({ from, to }) =>
  createRoute({
    getParentRoute: () => shellRoute,
    path: from,
    beforeLoad: ({ location }) => {
      const hash = location.hash === '' ? '' : `#${location.hash}`;
      redirect({ href: `${to}${location.searchStr}${hash}`, replace: true, throw: true });
    },
  }),
);
