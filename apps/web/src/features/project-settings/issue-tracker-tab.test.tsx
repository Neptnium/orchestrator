// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { project } from '../../../test/fixtures/v2';
import { json, noContent } from '../../../test/fixtures/v2/responses';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('links Linear and clears the credential from the settings form and query cache', async () => {
  const teamId = 'c0d3642f-4d91-4af0-949a-170e07c515dd';
  const id = 'a4d16e12-7d70-4c54-8f4e-6b634a275042';
  const token = 'fixture-linear-api-key';
  const path = `/api/projects/${project.id}/issue-tracker`;
  const linked = { id, provider: 'linear', teamId };
  let tracker: typeof linked | null = null;
  const { requests, router } = await renderApp({
    route: `/?settings=${project.id}&settingsTab=issue-tracker`,
    respond(request) {
      if (request.pathname !== path) return undefined;
      if (request.method === 'PUT') tracker = linked;
      if (request.method === 'DELETE') {
        tracker = null;
        return noContent();
      }
      return json(200, { encryptionAvailable: true, tracker });
    },
  });
  const provider = await waitFor(() => document.querySelector<HTMLSelectElement>('form select'));
  act(() => {
    provider.value = 'linear';
    provider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  typeInto(await waitFor(() => field('Linear team ID')), teamId);
  typeInto(field('API key')!, token);
  click(named<HTMLButtonElement>('button', 'Link tracker')!);
  await waitFor(() => hasText('Linked to Linear'));
  expect(
    requests.find((request) => request.method === 'PUT' && request.path === path)?.body,
  ).toEqual({ provider: 'linear', teamId, token });
  expect(field('API key')?.value).toBe('');
  const cache = router.options.context.queryClient;
  expect(JSON.stringify(cache.getQueryData(['issue-tracker', project.id]))).not.toContain(token);
  expect(cache.getMutationCache().getAll()).toHaveLength(0);

  click(named<HTMLButtonElement>('button', 'Disconnect')!);
  const buttons = await waitFor(() => {
    const matches = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(
      (button) => button.textContent.trim() === 'Disconnect',
    );
    return matches.length === 2 ? matches : undefined;
  });
  click(buttons[1]!);
  await waitFor(() => hasText('Issue tracker disconnected.'));
  expect(
    requests.filter((request) => request.method === 'DELETE' && request.path === path),
  ).toHaveLength(1);
});
