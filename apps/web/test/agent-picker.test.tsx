// @vitest-environment jsdom
import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AGENT_DRIVER_DEFINITIONS,
  AGENT_DRIVER_IDS,
  AGENT_DRIVER_LABELS,
  DriverInfoSchema,
} from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentLogo } from '../src/components/AgentLogo';
import { ModelPicker } from '../src/features/session/composer/ModelPicker';
import {
  agentChoices,
  connectedAgentChoices,
  searchModels,
} from '../src/features/session/composer/catalog';
import { sessionKeys } from '../src/features/session/queries';
import { AgentBadge } from '../src/ui/AgentBadge';
import { renderApp, typeInto, waitFor } from './app';
import { allByRole, button, cleanup, click, press, queryByRole, render } from './dom';
import { composerSessionBySlug } from './fixtures/v2/session/composer/data';
import { disconnectedDrivers, drivers } from './fixtures/v2/session/composer/catalog';
import { project } from './fixtures/v2/shared/project';

afterEach(cleanup);

describe('driver glyphs', () => {
  it.each(AGENT_DRIVER_IDS)('defines and renders an icon for %s', (driver) => {
    const { label, icon } = AGENT_DRIVER_DEFINITIONS[driver];
    expect(label).toBeTruthy();
    expect(AGENT_DRIVER_LABELS[driver]).toBe(label);

    render(<AgentBadge agent={driver} size={28} />);
    const badge = queryByRole('img');
    expect(badge?.getAttribute('aria-label')).toBe(label);
    expect(badge?.textContent).toBe('');
    if (icon.kind === 'glyph') {
      expect(badge?.getAttribute('fill')).toBe('currentColor');
      expect(badge?.getAttribute('width')).toBe('18');
    } else {
      expect(badge?.getAttribute('style')).toContain('width: 18px');
    }
  });

  it('hides a decorative glyph and names a standalone logo', () => {
    render(
      <>
        <AgentBadge agent="gemini-cli" decorative />
        <AgentLogo agent="opencode" />
      </>,
    );
    expect(allByRole('img').map((glyph) => glyph.getAttribute('aria-label'))).toEqual(['OpenCode']);
  });
});

describe('chat provider availability', () => {
  const available = drivers.filter(({ id }) => id === 'codex');
  const catalog = {
    drivers: [...disconnectedDrivers.filter(({ id }) => id !== 'codex'), ...available],
    failed: false,
  };
  const projectChat = `/projects/${project.id}/orchestrator`;

  it('hides unavailable providers and their models while preserving a loading selection', () => {
    const agents = connectedAgentChoices(agentChoices({ catalog, include: 'claude-code' }));
    expect(agents.map(({ id }) => id)).toEqual(['codex']);
    expect(searchModels(agents, 'codex', 'claude')).toEqual([]);
    expect(searchModels(agents, 'codex', 'gpt').length).toBeGreaterThan(0);
    expect(
      connectedAgentChoices(
        agentChoices({ catalog: { drivers: undefined, failed: false }, include: 'claude-code' }),
      ).map(({ id }) => id),
    ).toEqual(['claude-code']);
  });

  it('falls back to a connected provider and clears the old effort', () => {
    const onChange = vi.fn();
    render(
      <ModelPicker
        agents={agentChoices({ catalog, include: 'claude-code' })}
        value={{ driver: 'claude-code', model: 'opus-5.5', effort: 'high' }}
        onChange={onChange}
      />,
    );

    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      driver: 'codex',
      model: null,
      effort: null,
    });
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label^="Model: "]')!;
    expect(trigger.textContent).toContain('GPT-6.2-Astra');
    click(trigger);
    expect(
      allByRole('button').some((button) => button.getAttribute('aria-label') === 'Claude Code'),
    ).toBe(false);
  });

  it('keeps the running driver and its controls after the catalog stops offering it', async () => {
    const { detail } = composerSessionBySlug('composer-codex');
    const app = await renderApp({ route: `/sessions/${detail.id}` });
    const triggerName = 'Model: Codex, GPT-6.2-Sol, effort Low';
    const trigger = await waitFor(() => button(triggerName));
    press(trigger, 'ArrowDown');
    await waitFor(() => button('Claude Code'));

    act(() => {
      app.router.options.context.queryClient.setQueriesData(
        { queryKey: sessionKeys.drivers },
        disconnectedDrivers,
      );
    });

    await waitFor(
      () => queryByRole('dialog')?.querySelector('button[aria-label="Claude Code"]') === null,
    );
    expect(button(triggerName)).toBe(trigger);
    expect(button('Codex').getAttribute('aria-pressed')).toBe('true');
    expect(queryByRole('listbox')?.querySelector('[aria-selected="true"]')?.textContent).toBe(
      'GPT-6.2-Sol',
    );
    expect(button('Effort: Low').disabled).toBe(false);
  });

  it.each([
    {
      name: 'the connected fallback shown in the picker',
      driverCatalog: catalog.drivers,
      driver: 'codex',
      model: null,
    },
    {
      name: 'the first allowed model when an earlier provider has none',
      driverCatalog: DriverInfoSchema.array().parse(
        catalog.drivers.map((driver) =>
          driver.id === 'claude-code'
            ? { ...driver, available: true, reason: null, explicitModelRequired: true, models: [] }
            : { ...driver, explicitModelRequired: true },
        ),
      ),
      driver: 'codex',
      model: 'gpt-6.2-astra',
    },
    {
      name: 'the displayed provider when Fake is disabled and Codex is disconnected',
      driverCatalog: DriverInfoSchema.array().parse([
        { id: 'codex', available: false, reason: 'Connect Codex in Agent accounts' },
        { id: 'gemini-cli', available: true, reason: null },
      ]),
      driver: 'gemini-cli',
      model: null,
    },
  ] as const)('starts a new chat with $name', async ({ driverCatalog, driver, model }) => {
    const app = await renderApp({ route: projectChat, mock: { driverCatalog } });
    await waitFor(() =>
      document.querySelector(`button[aria-label^="Model: ${AGENT_DRIVER_LABELS[driver]}"]`),
    );
    typeInto(
      await waitFor(() => document.querySelector<HTMLTextAreaElement>('main textarea')),
      'Review this project',
    );
    const send = document.querySelector<HTMLButtonElement>('main button[aria-label="Send"]')!;
    expect(send.disabled).toBe(false);
    click(send);
    const started = await waitFor(() =>
      app.requests.find(({ method, path }) => method === 'POST' && path === `/api${projectChat}`),
    );
    expect(started.body).toMatchObject({ driver, model, effort: null });
  });

  it('keeps new chat from starting and offers Agent accounts when every provider is unavailable', async () => {
    const app = await renderApp({
      route: projectChat,
      mock: { driverCatalog: disconnectedDrivers },
    });
    typeInto(
      await waitFor(() => document.querySelector<HTMLTextAreaElement>('main textarea')),
      'Review this project',
    );
    const selector = `main a[href="${AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}"]`;
    const link = await waitFor(() => document.querySelector<HTMLAnchorElement>(selector));
    expect(document.querySelectorAll(selector)).toHaveLength(1);
    expect(link.textContent.trim()).toBe('Connect an agent');
    expect(
      document.querySelector<HTMLButtonElement>('main button[aria-label="Send"]')?.disabled,
    ).toBe(true);
    expect(
      app.requests.some(({ method, path }) => method === 'POST' && path === `/api${projectChat}`),
    ).toBe(false);
    click(link);
    await waitFor(() => app.router.state.location.pathname === AGENT_ACCOUNTS_SETTINGS_PAGE_PATH);
  });
});
