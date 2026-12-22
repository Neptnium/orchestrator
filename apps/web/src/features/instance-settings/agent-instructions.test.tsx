// @vitest-environment jsdom
import {
  AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
  CONTEXT_SETTINGS_PAGE_PATH,
  organizationAgentInstructionsPath,
} from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { field, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses';

const page = AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH;
const path = organizationAgentInstructionsPath(team.id);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('hides the Organization page from members and guards direct visits', async () => {
  const app = await renderApp({
    route: page,
    mock: { organizationAccount: organizationAccount('member') },
  });
  // Knowledge opens on the Context tab: the instructions are not theirs.
  expect(named('nav[aria-label="Settings sections"] a', 'Knowledge')?.getAttribute('href')).toBe(
    CONTEXT_SETTINGS_PAGE_PATH,
  );
  expect(
    named('main p[role="status"]', 'Organization administrator access is required.'),
  ).not.toBeNull();
  expect(document.querySelector('main textarea')).toBeNull();
  expect(app.requests.some((request) => request.path === path)).toBe(false);
});

it('opens from Knowledge in the Organization group, shows built-in rules and saves Markdown', async () => {
  const app = await renderApp({
    route: '/settings',
    mock: { organizationAccount: organizationAccount('admin') },
    respond: (request) => {
      if (request.pathname !== path) return undefined;
      return json(200, request.method === 'PUT' ? request.body : { markdown: 'Existing rules' });
    },
  });
  click(named('nav [aria-label="Organization"] a', 'Knowledge')!);
  await waitFor(() =>
    named('main nav[aria-label="Knowledge tabs"] a[aria-current="page"]', 'Instructions'),
  );
  const editor = await waitFor(() =>
    field<HTMLTextAreaElement>('Organization instructions (Markdown)'),
  );
  expect(editor.value).toBe('Existing rules');
  expect(document.querySelector('main details pre')?.textContent).toContain('orch-worker create');
  const markdown = '## New rules\n\nCheck the migration.';
  typeInto(editor, markdown);
  click(named<HTMLButtonElement>('main button', 'Save')!);
  await waitFor(() => named('main [role="status"]', 'Saved'));
  expect(app.requests.find((request) => request.method === 'PUT')).toMatchObject({
    path,
    body: { markdown },
  });
});
