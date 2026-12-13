// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { settingsUrl } from '../../../test/fixtures/v2/project-settings/data.ts';
import {
  buttonNamed,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom.ts';
import { settingsServer } from '../../../test/fixtures/v2/project-settings/server.ts';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('adds a remote MCP server by reference, edits it and removes it', async () => {
  const server = settingsServer();
  const app = await renderApp({ route: settingsUrl('mcp', '/'), respond: server.respond });
  await waitFor(() => settingsTitle() === 'MCP servers');
  click(buttonNamed('Add MCP server'));
  const dialog = settingsDialog()!;
  const select = dialog.querySelector('select')!;
  act(() => {
    select.value = 'http';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const [name, url] = dialog.querySelectorAll('form input');
  typeInto(name as HTMLInputElement, 'docs');
  typeInto(url as HTMLInputElement, 'https://tools.example.test/mcp');
  typeInto(dialog.querySelector('textarea')!, 'Authorization=MCP_AUTH');
  click(buttonNamed('Save server'));
  const expected = {
    name: 'docs',
    type: 'http',
    url: 'https://tools.example.test/mcp',
    headers: [{ name: 'Authorization', from: 'MCP_AUTH' }],
  };
  await waitFor(() => server.project().settings.mcpServers.length === 1);
  expect(app.requests.find(({ method }) => method === 'PATCH')?.body).toEqual({
    settings: { mcpServers: [expected] },
  });
  await waitFor(() => !buttonNamed('Edit docs').disabled);
  click(buttonNamed('Edit docs'));
  expect(dialog.querySelector('textarea')?.value).toBe('Authorization=MCP_AUTH');
  click(buttonNamed('Cancel'));
  click(buttonNamed('Remove docs'));
  await waitFor(() => server.project().settings.mcpServers.length === 0);
});
