// @vitest-environment jsdom
import {
  ORGANIZATION_DATA_SETTINGS_PATH,
  organizationPublicLinksPath,
  type OrganizationPolicy,
  type OrganizationRole,
} from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { hasText, renderApp, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses';

const policiesPath = `/api/organizations/${team.id}/policies`;
const linksPath = organizationPublicLinksPath(team.id);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/**
 * Renders the organization's Data page over a stored policy.
 *
 * @param policy - The stored policy.
 * @param role - The caller's organization role.
 * @param refuse - Whether a save is refused.
 * @returns The stored policy as the last save left it, and the saves.
 */
async function renderPage(policy: OrganizationPolicy, role: OrganizationRole, refuse = false) {
  const state = { policy, saves: [] as unknown[] };
  await renderApp({
    route: ORGANIZATION_DATA_SETTINGS_PATH,
    mock: { organizationAccount: organizationAccount(role) },
    respond: ({ pathname, method, body }) => {
      if (pathname === linksPath && method === 'PUT') {
        state.saves.push(body);
        if (refuse) return json(403, { error: 'Forbidden', message: 'Owners only' });
        const { allowAnonymousArtifactLinks: _links, ...others } = state.policy;
        state.policy = { ...others, ...(body as OrganizationPolicy) };
      } else if (pathname !== policiesPath) {
        return undefined;
      }
      return json(200, { policy: state.policy, instanceDefaults: {}, affectedProjects: [] });
    },
  });
  return state;
}

function linksSwitch(): HTMLButtonElement | null {
  return (
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role=switch]')).find(
      (candidate) =>
        document.getElementById(candidate.getAttribute('aria-labelledby') ?? '')?.textContent ===
        'Anonymous artifact links',
    ) ?? null
  );
}

it('lets the owner block and allow anonymous links, sending that field only', async () => {
  const state = await renderPage({ approvalsToMerge: 1 }, 'owner');
  const toggle = await waitFor(linksSwitch);
  expect(hasText('Public links')).toBe(true);
  expect(toggle.getAttribute('aria-checked')).toBe('true');

  click(toggle);
  await waitFor(() => linksSwitch()?.getAttribute('aria-checked') === 'false');
  await waitFor(() => hasText('Saved.'));
  expect(state.policy).toEqual({ approvalsToMerge: 1, allowAnonymousArtifactLinks: false });

  click(linksSwitch()!);
  await waitFor(() => linksSwitch()?.getAttribute('aria-checked') === 'true');
  // Allowed is the policy without the field, as the Policies page saved it.
  expect(state.saves).toEqual([{ allowAnonymousArtifactLinks: false }, {}]);
  expect(state.policy).toEqual({ approvalsToMerge: 1 });
});

it('shows the rule to an administrator without letting them change it', async () => {
  const state = await renderPage({ allowAnonymousArtifactLinks: false }, 'admin');
  const toggle = await waitFor(linksSwitch);
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(toggle.disabled).toBe(true);
  expect(hasText('Only an organization owner can change this.')).toBe(true);
  expect(state.saves).toEqual([]);
});

it('shows a refused save and keeps the saved value', async () => {
  await renderPage({}, 'owner', true);
  click(await waitFor(linksSwitch));
  await waitFor(() => hasText('Owners only'));
  expect(linksSwitch()?.getAttribute('aria-checked')).toBe('true');
});

it('offers a retry when the policy cannot be read', async () => {
  await renderApp({
    route: ORGANIZATION_DATA_SETTINGS_PATH,
    mock: { organizationAccount: organizationAccount('owner') },
    respond: ({ pathname }) =>
      pathname === policiesPath ? json(500, { error: 'Internal', message: 'Down' }) : undefined,
  });
  await waitFor(() => hasText('Could not load the public links rule'));
  expect(button('Retry')).toBeTruthy();
});

it('says what switching off does to links already shared', async () => {
  await renderPage({}, 'owner');
  await waitFor(linksSwitch);
  // Off: an "anyone with the link" URL stops opening for everyone, members
  // included; on again, it opens again while it is still valid.
  expect(
    hasText(
      'Off: links already shared that way stop opening, for everyone, signed in or not; they open again if this is switched back on, while they are still valid.',
    ),
  ).toBe(true);
  expect(hasText('Off: only signed-in members of the organization can open it.')).toBe(false);
});

it('stays available when the other data settings cannot be read', async () => {
  await renderApp({
    route: ORGANIZATION_DATA_SETTINGS_PATH,
    mock: { organizationAccount: organizationAccount('owner'), dataLifecycle: 'error' },
    respond: ({ pathname }) =>
      pathname === policiesPath
        ? json(200, { policy: {}, instanceDefaults: {}, affectedProjects: [] })
        : undefined,
  });
  const toggle = await waitFor(linksSwitch);
  expect(toggle.disabled).toBe(false);
});
