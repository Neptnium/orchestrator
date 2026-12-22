// @vitest-environment jsdom
import {
  NETWORK_SETTINGS_PAGE_PATH,
  NETWORK_SETTINGS_PATH,
  organizationNetworkPolicyPath,
  PolicySettingsSchema,
} from '@app/protocol';
import { focusManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, renderApp, settle, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { footerAccount } from '../../../test/fixtures/v2/auth/account.ts';
import { json } from '../../../test/fixtures/v2/responses.ts';
import {
  networkSettingsDefault,
  networkSettingsFromEnvironment,
  networkSettingsLong,
} from './fixtures';
import { invalidRulesMessage, parseRulesText } from './rules-text';

afterEach(() => {
  focusManager.setFocused(undefined);
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const organizationId = footerAccount.currentOrganization?.id ?? '';
const policiesPath = `/api/organizations/${organizationId}/policies`;
const networkPolicyPath = organizationNetworkPolicyPath(organizationId);

/** The switch named by a settings row's label. */
function switchFor(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="switch"]')).find(
    (candidate) =>
      document.getElementById(candidate.getAttribute('aria-labelledby') ?? '')?.textContent ===
      label,
  );
  if (found === undefined) throw new Error(`No switch "${label}"`);
  return found;
}

/** Opens the page and waits for the allowed hosts. */
async function openPage(options: Partial<Parameters<typeof renderApp>[0]> = {}) {
  const app = await renderApp({ route: NETWORK_SETTINGS_PAGE_PATH, ...options });
  await waitFor(() => field('Hosts you add'));
  return app;
}

describe('rules-text', () => {
  it('reads one rule per line or comma, and names the invalid ones', () => {
    expect(parseRulesText(' a.example \n\n*.b.example, 10.0.0.1:22\nhttps://x')).toEqual({
      rules: ['a.example', '*.b.example', '10.0.0.1:22', 'https://x'],
      invalid: ['https://x'],
    });
    expect(invalidRulesMessage([])).toBeNull();
    expect(invalidRulesMessage(['a', 'b', 'c', 'd', 'e'])).toMatch(/“a”, “b”, “c” and 2 more/);
  });
});

describe('the network settings page', () => {
  it('shows the imported allowed hosts and the egress mode', async () => {
    await openPage();
    expect(hasText('Restricted')).toBe(true);
    expect(hasText('Set by deployment')).toBe(true);
    expect(switchFor('Built-in list').getAttribute('aria-checked')).toBe('true');
    expect(hasText('27 hosts', document.body)).toBe(true);
    expect(field<HTMLTextAreaElement>('Hosts you add')?.value).toBe(
      'pkgs.internal.example.com:8443\n*.cdn.example.com',
    );
    expect(hasText('Imported from ORCH_EGRESS_ALLOWLIST')).toBe(true);
    // Nothing changed yet: nothing to save.
    expect(button('Save allowed hosts').disabled).toBe(true);
  });

  it('saves the built-in list switch and the rules', async () => {
    const app = await openPage();
    click(switchFor('Built-in list'));
    typeInto(field<HTMLTextAreaElement>('Hosts you add')!, 'a.example\n\n*.b.example:8443');
    await settle();
    click(button('Save allowed hosts'));
    await waitFor(() => hasText('Allowed hosts saved.'));
    expect(
      app.requests.find(
        (request) => request.method === 'PUT' && request.path === NETWORK_SETTINGS_PATH,
      )?.body,
    ).toEqual({ allowedHosts: { builtIn: false, rules: ['a.example', '*.b.example:8443'] } });
    expect(hasText('Saved here')).toBe(true);
  });

  it('refuses an entry that is no host rule, and warns when nothing is allowed', async () => {
    const app = await openPage();
    typeInto(field<HTMLTextAreaElement>('Hosts you add')!, 'ok.example\nhttps://nope.example');
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(
      /Not a host rule: “https:\/\/nope\.example”/,
    );
    expect(button('Save allowed hosts').disabled).toBe(true);
    typeInto(field<HTMLTextAreaElement>('Hosts you add')!, '');
    click(switchFor('Built-in list'));
    await settle();
    expect(hasText('Restricted sandboxes will reach only the git hosts')).toBe(true);
    expect(app.requests.some((request) => request.method === 'PUT')).toBe(false);
  });

  it('says when the environment still decides, in open mode', async () => {
    await openPage({
      mock: { authenticated: true, networkSettings: networkSettingsFromEnvironment },
    });
    expect(hasText('Open')).toBe(true);
    expect(hasText('Server environment')).toBe(true);
    expect(hasText('It decides until you save here.')).toBe(true);
  });

  it('shows the default and a long list', async () => {
    await openPage({ mock: { authenticated: true, networkSettings: networkSettingsDefault } });
    expect(hasText('Nothing saved yet.')).toBe(true);
    cleanup();
    await openPage({ mock: { authenticated: true, networkSettings: networkSettingsLong } });
    expect(field<HTMLTextAreaElement>('Hosts you add')?.value.split('\n')).toHaveLength(40);
  });

  it('offers a retry when the settings cannot be read', async () => {
    await renderApp({
      route: NETWORK_SETTINGS_PAGE_PATH,
      mock: { authenticated: true, networkState: 'error' },
    });
    await waitFor(() => hasText('The settings could not be read'));
    expect(button('Retry')).toBeDefined();
  });

  it('saves only the project rules, never the rest of the policy it read', async () => {
    const before = PolicySettingsSchema.parse({
      // Projects cannot add their own hosts (the empty list).
      policy: { allowAnonymousArtifactLinks: false, allowedExtraHosts: [] },
      instanceDefaults: {},
      affectedProjects: [],
    });
    const app = await openPage({
      mock: { authenticated: true, organizationAccount: footerAccount },
      respond: (request) => {
        if (request.pathname === policiesPath && request.method === 'GET') {
          return json(200, before);
        }
        if (request.pathname === networkPolicyPath && request.method === 'PUT') {
          return json(200, before);
        }
        return undefined;
      },
    });
    await waitFor(() => document.querySelector('form[aria-label="Project rules"]'));
    const projectHosts = switchFor('Projects can add their own hosts');
    expect(projectHosts.getAttribute('aria-checked')).toBe('false');
    click(projectHosts);
    click(switchFor('Require restricted egress'));
    click(switchFor('Limit the MCP servers'));
    await settle();
    typeInto(field<HTMLTextAreaElement>('MCP servers allowed (JSON)')!, '{');
    await settle();
    expect(hasText('The MCP servers are not valid JSON.')).toBe(true);
    expect(button('Save project rules').disabled).toBe(true);
    typeInto(
      field<HTMLTextAreaElement>('MCP servers allowed (JSON)')!,
      '[{"name":"tools","type":"http","url":"https://tools.example.com/mcp"}]',
    );
    await settle();
    click(button('Save project rules'));
    await waitFor(() => hasText('Project rules saved.'));
    // The server merges these into the stored policy: the other fields
    // (`allowAnonymousArtifactLinks`) are never sent back.
    expect(
      app.requests.some((request) => request.method === 'PUT' && request.path === policiesPath),
    ).toBe(false);
    expect(
      app.requests.find((request) => request.method === 'PUT' && request.path === networkPolicyPath)
        ?.body,
    ).toEqual({
      requireRestrictedEgress: true,
      allowedExtraHosts: null,
      // The schema's default, as the server would store it anyway.
      allowedMcpServers: [
        { name: 'tools', type: 'http', url: 'https://tools.example.com/mcp', headers: [] },
      ],
    });
  });

  it('keeps an unsaved draft when a refresh changes only other policy fields', async () => {
    let reads = 0;
    const app = await openPage({
      mock: { authenticated: true, organizationAccount: footerAccount },
      respond: (request) => {
        if (request.pathname !== policiesPath || request.method !== 'GET') return undefined;
        reads += 1;
        // Another administrator changes the approvals between the two reads.
        return json(
          200,
          PolicySettingsSchema.parse({
            policy: { approvalsToMerge: reads, allowedMcpServers: [] },
            instanceDefaults: {},
            affectedProjects: [],
          }),
        );
      },
    });
    const draft = '[{"name":"tools","type":"http","url":"https://tools.example.com/mcp"}]';
    const mcp = await waitFor(() => field<HTMLTextAreaElement>('MCP servers allowed (JSON)'));
    typeInto(mcp, draft);
    await settle();
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await waitFor(() => reads >= 2);
    await settle();
    expect(field<HTMLTextAreaElement>('MCP servers allowed (JSON)')?.value).toBe(draft);
    expect(app.requests.filter((request) => request.path === policiesPath)).toHaveLength(2);
  });

  it('keeps the MCP servers under Advanced, closed, with the limit in its summary', async () => {
    const policy = (allowedMcpServers?: unknown[]) =>
      PolicySettingsSchema.parse({
        policy: allowedMcpServers === undefined ? {} : { allowedMcpServers },
        instanceDefaults: {},
        affectedProjects: [],
      });
    const advanced = () =>
      Array.from(document.querySelectorAll('details')).find((details) =>
        details.querySelector('summary')?.textContent.startsWith('Advanced'),
      );
    for (const [stored, summary] of [
      [undefined, 'Projects may declare any MCP server'],
      [[], 'No MCP server allowed'],
      [
        [{ name: 'tools', type: 'http', url: 'https://tools.example.com/mcp' }],
        '1 MCP server allowed',
      ],
    ] as const) {
      cleanup();
      await openPage({
        mock: { authenticated: true, organizationAccount: footerAccount },
        respond: (request) =>
          request.pathname === policiesPath && request.method === 'GET'
            ? json(200, policy(stored === undefined ? undefined : [...stored]))
            : undefined,
      });
      const details = await waitFor(advanced);
      expect(details.open).toBe(false);
      expect(details.querySelector('summary')?.textContent).toBe(`Advanced · ${summary}`);
    }
    // A draft does not hide the saved limit, which the server still enforces.
    click(advanced()!.querySelector('summary')!);
    await settle();
    expect(advanced()?.open).toBe(true);
    click(switchFor('Limit the MCP servers'));
    await settle();
    click(advanced()!.querySelector('summary')!);
    await settle();
    expect(advanced()?.open).toBe(false);
    expect(advanced()?.querySelector('summary')?.textContent).toBe(
      'Advanced · 1 MCP server allowed · Not saved: projects may declare any MCP server',
    );
  });

  it('keeps an MCP JSON error in sight when Advanced is closed', async () => {
    await openPage({
      mock: { authenticated: true, organizationAccount: footerAccount },
      respond: (request) =>
        request.pathname === policiesPath && request.method === 'GET'
          ? json(
              200,
              PolicySettingsSchema.parse({
                policy: { allowedMcpServers: [] },
                instanceDefaults: {},
                affectedProjects: [],
              }),
            )
          : undefined,
    });
    const details = await waitFor(() =>
      Array.from(document.querySelectorAll('details')).find((entry) =>
        entry.querySelector('summary')?.textContent.startsWith('Advanced'),
      ),
    );
    click(details.querySelector('summary')!);
    await settle();
    typeInto(field<HTMLTextAreaElement>('MCP servers allowed (JSON)')!, '{');
    await settle();
    expect(button('Save project rules').disabled).toBe(true);
    click(details.querySelector('summary')!);
    await settle();
    expect(details.open).toBe(false);
    const summary = details.querySelector('summary');
    expect(summary?.textContent).toBe(
      'Advanced · No MCP server allowed · Not saved: the MCP servers are not valid JSON',
    );
    expect(summary?.querySelector('.text-red')).not.toBeNull();
  });

  it('is listed in the settings navigation under Organization', async () => {
    await openPage();
    const link = Array.from(document.querySelectorAll('a')).find(
      (anchor) => anchor.getAttribute('href') === NETWORK_SETTINGS_PAGE_PATH,
    );
    expect(link?.textContent).toContain('Network');
  });
});
