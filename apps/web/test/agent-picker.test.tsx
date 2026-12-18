// @vitest-environment jsdom
import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AGENT_DRIVER_DEFINITIONS,
  AGENT_DRIVER_IDS,
  AGENT_DRIVER_LABELS,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentLogo } from '../src/components/AgentLogo';
import { ModelPicker } from '../src/features/session/composer/ModelPicker';
import {
  agentChoices,
  connectedAgentChoices,
  searchModels,
} from '../src/features/session/composer/catalog';
import { AgentBadge } from '../src/ui/AgentBadge';
import { renderApp, typeInto, waitFor } from './app';
import { allByRole, cleanup, click, focused, press, queryByRole, render } from './dom';
import { composerSessionBySlug } from './fixtures/v2/session/composer/data';
import { disconnectedDrivers, drivers } from './fixtures/v2/session/composer/catalog';
import { project } from './fixtures/v2/shared/project';

afterEach(cleanup);

describe('driver glyphs', () => {
  it.each(AGENT_DRIVER_IDS)('defines and renders a monochrome glyph for %s', (driver) => {
    const { label, icon } = AGENT_DRIVER_DEFINITIONS[driver];
    expect(label).toBeTruthy();
    expect(AGENT_DRIVER_LABELS[driver]).toBe(label);
    expect(icon.paths[0]).toBeTruthy();

    render(<AgentBadge agent={driver} size={28} />);
    const badge = queryByRole('img');
    expect(badge?.getAttribute('aria-label')).toBe(label);
    expect(badge?.getAttribute('fill')).toBe('currentColor');
    expect(badge?.getAttribute('width')).toBe('18');
    expect(badge?.textContent).toBe('');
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

  it('offers one focused settings link with no connected providers', async () => {
    const { detail } = composerSessionBySlug('composer-codex');
    const app = await renderApp({
      route: `/sessions/${detail.id}`,
      mock: { driverCatalog: disconnectedDrivers },
    });
    const trigger = await waitFor(() =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Model: Connect an agent"]'),
    );
    press(trigger, 'ArrowDown');
    const dialog = queryByRole('dialog');
    const links = dialog?.querySelectorAll<HTMLAnchorElement>('a');
    expect(links).toHaveLength(1);
    const link = links![0]!;
    expect(focused()).toBe(link);
    expect(link.getAttribute('href')).toBe(AGENT_ACCOUNTS_SETTINGS_PAGE_PATH);
    expect(dialog?.querySelector('[role="listbox"]')).toBeNull();

    press(link, 'Escape');
    expect(queryByRole('dialog')).toBeNull();
    expect(focused()).toBe(trigger);

    click(trigger);
    click(queryByRole('dialog')!.querySelector('a')!);
    await waitFor(() => app.router.state.location.pathname === AGENT_ACCOUNTS_SETTINGS_PAGE_PATH);
  });

  it('starts a new chat with the same connected fallback shown in the picker', async () => {
    const app = await renderApp({ route: projectChat, mock: { driverCatalog: catalog.drivers } });
    await waitFor(() => document.querySelector('button[aria-label^="Model: Codex"]'));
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
    expect(started.body).toMatchObject({ driver: 'codex', model: null, effort: null });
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
    const link = await waitFor(() =>
      Array.from(
        document.querySelectorAll<HTMLAnchorElement>(
          `main a[href="${AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}"]`,
        ),
      ).find((anchor) => anchor.textContent.trim() === 'Connect an agent'),
    );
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
