// @vitest-environment jsdom
import {
  AGENTS_SETTINGS_PAGE_PATH,
  organizationAgentRulesPath,
  type OrganizationPolicy,
  type OrganizationRole,
} from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses';

const page = AGENTS_SETTINGS_PAGE_PATH;
const policiesPath = `/api/organizations/${team.id}/policies`;
const rulesPath = organizationAgentRulesPath(team.id);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/**
 * Renders the page over a stored policy the routes read and change.
 *
 * @param policy - The stored policy.
 * @param role - The caller's organization role.
 * @param instanceAdmin - Whether the caller is an instance administrator.
 * @returns The app and the stored policy as the last save left it.
 */
async function renderPage(
  policy: OrganizationPolicy,
  role: OrganizationRole = 'owner',
  instanceAdmin = true,
) {
  const state = { policy, saves: [] as unknown[] };
  const app = await renderApp({
    route: page,
    mock: { organizationAccount: organizationAccount(role, instanceAdmin) },
    respond: ({ pathname, method, body }) => {
      if (pathname === rulesPath && method === 'PUT') {
        state.saves.push(body);
        // The server keeps every other field: this card sends its three only.
        const {
          allowedAgents: _a,
          allowedModels: _m,
          maxApprovalMode: _x,
          ...others
        } = state.policy;
        state.policy = { ...others, ...(body as OrganizationPolicy) };
      } else if (pathname !== policiesPath) {
        return undefined;
      }
      return json(200, { policy: state.policy, instanceDefaults: {}, affectedProjects: [] });
    },
  });
  return { app, state };
}

function card(): HTMLFormElement {
  const form = document.querySelector<HTMLFormElement>('form[aria-label="What may run"]');
  if (form === null) throw new Error('No What may run card');
  return form;
}

function toggle(label: string): HTMLButtonElement {
  const row = Array.from(card().querySelectorAll('[role=switch]')).find(
    (candidate) =>
      document.getElementById(candidate.getAttribute('aria-labelledby') ?? '')?.textContent ===
      label,
  );
  if (!(row instanceof HTMLButtonElement)) throw new Error(`No switch ${label}`);
  return row;
}

function checkbox(label: string): HTMLInputElement {
  const found = named<HTMLLabelElement>('form[aria-label="What may run"] label', label);
  const input = found?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`No checkbox ${label}`);
  return input;
}

function choose(value: string): void {
  const select = card().querySelector('select');
  if (select === null) throw new Error('No approval mode select');
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

it('shows the saved limits first on the page', async () => {
  await renderPage({
    allowedAgents: ['claude-code'],
    allowedModels: { 'claude-code': ['claude-opus-4-1', 'claude-sonnet-4-5'] },
    maxApprovalMode: 'auto',
  });
  await waitFor(() => document.querySelector('form[aria-label="What may run"]'));
  expect(document.querySelector('main section h3, main h3')?.textContent).toBe('What may run');
  expect(toggle('Limit the agents').getAttribute('aria-checked')).toBe('true');
  expect(checkbox('Claude Code').checked).toBe(true);
  expect(checkbox('Codex').checked).toBe(false);
  expect(field<HTMLInputElement>('Claude Code models')?.value).toBe(
    'claude-opus-4-1, claude-sonnet-4-5',
  );
  expect(card().querySelector('select')?.value).toBe('auto');
});

it('saves the three fields only, as the Policies page built them', async () => {
  const { state } = await renderPage({ requireRestrictedEgress: true, approvalsToMerge: 1 });
  await waitFor(() => document.querySelector('form[aria-label="What may run"]'));
  expect(toggle('Limit the agents').getAttribute('aria-checked')).toBe('false');

  click(toggle('Limit the agents'));
  click(checkbox('Codex'));
  click(checkbox('Claude Code'));
  click(toggle('Limit the models'));
  typeInto(field('Claude Code models')!, ' claude-opus-4-1 ,, claude-sonnet-4-5 ');
  choose('approve_for_me');
  click(button('Save what may run'));
  await waitFor(() => hasText('Saved.'));

  // Agents in their usual order; a model list for every agent, empty for
  // those without models, as the Policies page sent.
  const expected = {
    allowedAgents: ['claude-code', 'codex'],
    allowedModels: {
      fake: [],
      'claude-code': ['claude-opus-4-1', 'claude-sonnet-4-5'],
      codex: [],
      'gemini-cli': [],
      opencode: [],
      aider: [],
    },
    maxApprovalMode: 'approve_for_me',
  };
  expect(Object.keys(expected.allowedModels).sort()).toEqual(
    Object.keys((state.saves[0] as typeof expected).allowedModels).sort(),
  );
  expect(state.saves).toEqual([expected]);
  expect(state.policy).toEqual({ requireRestrictedEgress: true, approvalsToMerge: 1, ...expected });

  // Turning the limits off removes the fields.
  click(toggle('Limit the agents'));
  click(toggle('Limit the models'));
  choose('');
  click(button('Save what may run'));
  await waitFor(() => state.saves.length === 2);
  expect(state.saves[1]).toEqual({});
});

it('warns when no agent is checked, and shows a refused save', async () => {
  const app = await renderApp({
    route: page,
    mock: { organizationAccount: organizationAccount('owner', true) },
    respond: ({ pathname, method }) =>
      pathname === rulesPath && method === 'PUT'
        ? json(403, { error: 'Forbidden', message: 'Not allowed here' })
        : pathname === policiesPath
          ? json(200, { policy: { allowedAgents: [] }, instanceDefaults: {}, affectedProjects: [] })
          : undefined,
  });
  await waitFor(() => hasText('No agent checked: no session can start.'));
  click(button('Save what may run'));
  await waitFor(() => document.querySelector('form[aria-label="What may run"] [role=alert]'));
  expect(hasText('Saved.')).toBe(false);
  expect(app.requests).toContainEqual({
    method: 'PUT',
    path: rulesPath,
    body: { allowedAgents: [] },
  });
});

it('is read only for an instance administrator who is a member, hidden for a member', async () => {
  await renderPage({ allowedAgents: ['codex'] }, 'member', true);
  await waitFor(() => hasText('An organization administrator can change what may run.'));
  expect(checkbox('Codex').checked).toBe(true);
  expect(checkbox('Codex').matches(':disabled')).toBe(true);
  expect(toggle('Limit the agents').disabled).toBe(true);
  expect(
    Array.from(document.querySelectorAll('button')).some(
      (b) => b.textContent === 'Save what may run',
    ),
  ).toBe(false);
  cleanup();

  await renderPage({ allowedAgents: ['codex'] }, 'member', false);
  await waitFor(() => hasText('The server administrator sets model access and routing.'));
  expect(document.querySelector('form[aria-label="What may run"]')).toBeNull();
});

it('offers a retry when the policy cannot be read', async () => {
  await renderApp({
    route: page,
    mock: { organizationAccount: organizationAccount('owner', true) },
    respond: ({ pathname }) =>
      pathname === policiesPath ? json(500, { error: 'Internal', message: 'Down' }) : undefined,
  });
  await waitFor(() => hasText('Could not load what may run'));
  expect(button('Retry')).toBeTruthy();
});

it('does not repeat the blocked-project count of the policy settings', async () => {
  // That count does not apply the session start's own filtering (a project
  // whose role keeps the legacy Fake default is counted), so this card does
  // not show it.
  await renderApp({
    route: page,
    mock: { organizationAccount: organizationAccount('owner', true) },
    respond: ({ pathname }) =>
      pathname === policiesPath
        ? json(200, {
            policy: { allowedAgents: ['codex'] },
            instanceDefaults: {},
            affectedProjects: [
              {
                id: team.id,
                name: 'Legacy',
                violations: [
                  {
                    scope: 'organization',
                    field: 'agents.worker.driver',
                    policy: 'allowedAgents',
                    message: 'The organization policy does not allow fake.',
                  },
                ],
              },
            ],
          })
        : undefined,
  });
  await waitFor(() => document.querySelector('form[aria-label="What may run"]'));
  expect(hasText('not follow the organization')).toBe(false);
});
