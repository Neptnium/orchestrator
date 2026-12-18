// @vitest-environment jsdom
import {
  AUTOMATION_PROMPT_VARIABLES,
  AutomationSchema,
  type Automation,
  AutomationScheduleSchema,
  CreateAutomationRequestSchema,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_PROMPT_LENGTH,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, focused, queryByRole } from '../../../test/dom';
import { automations } from '../../../test/fixtures/v2/automations/data';
import { json } from '../../../test/fixtures/v2/responses';
import { fixtureId } from '../../../test/fixtures/v2/shared/ids';
import { project } from '../../../test/fixtures/v2/shared/project';
import { ICON_NAMES } from '../../ui/Icon';
import { AUTOMATION_STARTERS } from './starters';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const createPath = `/api/projects/${project.id}/automations`;

/** The create request a starter makes once saved, in the user's own time zone. */
function requestOf(starter: (typeof AUTOMATION_STARTERS)[number]) {
  return {
    name: starter.title,
    prompt: starter.prompt,
    ...(starter.trigger.kind === 'schedule'
      ? { schedule: { cron: starter.trigger.cron, timeZone: 'Europe/Paris' } }
      : { event: starter.trigger.event }),
  };
}

function starter(id: string) {
  const found = AUTOMATION_STARTERS.find((item) => item.id === id);
  if (found === undefined) throw new Error(`Missing starter ${id}`);
  return found;
}

function enabledSwitch() {
  const found = document.querySelector<HTMLButtonElement>('[role="dialog"] [role="switch"]');
  if (found === null) throw new Error('No Enabled switch');
  return found;
}

function input(label: string) {
  const element = field(label);
  if (element === null) throw new Error(`Missing field ${label}`);
  return element;
}

describe('Automation starters catalog', () => {
  it('has unique ids and every entry is a valid create request', () => {
    expect(new Set(AUTOMATION_STARTERS.map(({ id }) => id)).size).toBe(AUTOMATION_STARTERS.length);
    for (const item of AUTOMATION_STARTERS) {
      const parsed = CreateAutomationRequestSchema.safeParse(requestOf(item));
      expect(parsed.error?.issues, item.id).toBeUndefined();
      expect(item.title.length, item.id).toBeLessThanOrEqual(MAX_AUTOMATION_NAME_LENGTH);
      expect(item.prompt.length, item.id).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
      expect(ICON_NAMES, item.id).toContain(item.icon);
      if (item.trigger.kind === 'schedule')
        expect(
          AutomationScheduleSchema.safeParse({ cron: item.trigger.cron, timeZone: 'UTC' }).success,
          item.id,
        ).toBe(true);
    }
  });

  it('uses only prompt variables the protocol fills in, and only in event starters', () => {
    for (const item of AUTOMATION_STARTERS) {
      const used = [...item.prompt.matchAll(/\{\{([^}]+)\}\}/g)].map(([, name]) => name ?? '');
      if (item.trigger.kind === 'schedule') expect(used, item.id).toEqual([]);
      for (const name of used)
        expect(Object.keys(AUTOMATION_PROMPT_VARIABLES), item.id).toContain(name);
    }
  });
});

describe('Automation starters on the page', () => {
  it('offers the starters when the project has no automation, and a pick prefills the editor', async () => {
    const app = await renderApp({ route: '/automations', mock: { scheduledAutomationData: [] } });
    const tile = await waitFor(() => button('Daily pull request summary'));
    expect(hasText('Start from a template')).toBe(true);
    for (const item of AUTOMATION_STARTERS) expect(button(item.title)).toBeTruthy();

    tile.focus();
    click(tile);
    await waitFor(() => queryByRole('dialog'));
    expect(input('Name').value).toBe('Daily pull request summary');
    expect(input('Prompt').value).toBe(starter('daily-pull-request-summary').prompt);
    expect(input('Schedule').value).toBe('0 9 * * 1-5');
    expect(named('[role="tab"]', 'On a schedule')?.getAttribute('aria-selected')).toBe('true');
    expect(enabledSwitch().getAttribute('aria-checked')).toBe('false');
    expect(hasText('Saved paused')).toBe(true);
    expect(app.requests.filter(({ path }) => path === createPath)).toHaveLength(0);
  });

  it('creates nothing when the user cancels, and gives the page back', async () => {
    const app = await renderApp({ route: '/automations', mock: { scheduledAutomationData: [] } });
    const tile = await waitFor(() => button('Triage new issues'));
    tile.focus();
    click(tile);
    await waitFor(() => queryByRole('dialog'));
    click(button('Cancel'));
    expect(queryByRole('dialog')).toBeNull();
    expect(
      app.requests.filter(({ method, path }) => method === 'POST' && path === createPath),
    ).toHaveLength(0);
    expect(button('Triage new issues')).toBeTruthy();
  });

  it('saves a starter paused, with the edits the user made', async () => {
    const created = AutomationSchema.parse({
      ...automations[0],
      id: fixtureId(60, 98),
      lastRun: null,
      enabled: false,
      nextRunAt: null,
    });
    const app = await renderApp({
      route: '/automations',
      mock: { scheduledAutomationData: [] },
      respond: ({ pathname, method }) =>
        pathname === createPath && method === 'POST' ? json(201, created) : undefined,
    });
    click(await waitFor(() => button('Weekly dependency check')));
    await waitFor(() => queryByRole('dialog'));
    typeInto(input('Schedule'), '0 7 * * 1');
    click(button('Create automation'));
    await waitFor(() => app.requests.some(({ path }) => path === createPath));
    const body = CreateAutomationRequestSchema.parse(
      app.requests.find(({ path }) => path === createPath)?.body,
    );
    expect(body).toMatchObject({
      name: 'Weekly dependency check',
      prompt: starter('weekly-dependency-check').prompt,
      schedule: { cron: '0 7 * * 1' },
      enabled: false,
    });
  });

  it('gives focus back to the tile on cancel, and to the Schedules heading after a save removed the tiles', async () => {
    let rows: Automation[] = [];
    const created = AutomationSchema.parse({
      ...automations[0],
      id: fixtureId(60, 97),
      lastRun: null,
      enabled: false,
      nextRunAt: null,
    });
    await renderApp({
      route: '/automations',
      respond: ({ pathname, method }) => {
        if (pathname === '/api/automations' && method === 'GET') return json(200, rows);
        if (pathname === createPath && method === 'POST') {
          rows = [created];
          return json(201, created);
        }
        return undefined;
      },
    });
    const tile = await waitFor(() => button('Triage new issues'));
    tile.focus();
    click(tile);
    await waitFor(() => queryByRole('dialog'));
    click(button('Cancel'));
    expect(queryByRole('dialog')).toBeNull();
    expect(focused()).toBe(tile);

    click(tile);
    await waitFor(() => queryByRole('dialog'));
    click(button('Create automation'));
    await waitFor(() => queryByRole('dialog') === null);
    await waitFor(() => button(`Edit ${created.name}`));
    expect(focused()).toBe(named('h2', 'Schedules'));
  });

  it('can be turned on in the editor before saving', async () => {
    const app = await renderApp({ route: '/automations', mock: { scheduledAutomationData: [] } });
    click(await waitFor(() => button('Weekly release notes')));
    await waitFor(() => queryByRole('dialog'));
    click(enabledSwitch());
    expect(enabledSwitch().getAttribute('aria-checked')).toBe('true');
    click(button('Create automation'));
    await waitFor(() => app.requests.some(({ path }) => path === createPath));
    expect(app.requests.find(({ path }) => path === createPath)?.body).toMatchObject({
      enabled: true,
    });
  });

  it('lists blank and the starters in the New automation menu, and an event starter fills the filters', async () => {
    const app = await renderApp({ route: '/automations' });
    const trigger = await waitFor(() => button('New automation'));
    expect(hasText('Start from a template')).toBe(false);
    click(trigger);
    const items = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]'));
    expect(items).toHaveLength(AUTOMATION_STARTERS.length + 1);
    expect(items[0]?.textContent).toBe('Blank automation');
    expect(items.slice(1).map((item) => item.textContent)).toEqual(
      AUTOMATION_STARTERS.map((item) => expect.stringContaining(item.title) as string),
    );

    click(
      items.find((item) => item.textContent.startsWith('Investigate failing CI')) as HTMLElement,
    );
    await waitFor(() => queryByRole('dialog'));
    expect(named('[role="tab"]', 'On events')?.getAttribute('aria-selected')).toBe('true');
    expect(button('CI failed').getAttribute('aria-pressed')).toBe('true');
    expect(input('Runs per hour, at most').value).toBe('4');
    expect(input('Prompt').value).toContain('{{checks.failing}}');
    click(button('Cancel'));
    expect(
      app.requests.filter(({ method, path }) => method === 'POST' && path === createPath),
    ).toHaveLength(0);
  });

  it('still opens an empty, enabled editor from the Blank choice', async () => {
    const app = await renderApp({ route: '/automations' });
    click(await waitFor(() => button('New automation')));
    click(named('[role="menuitem"]', 'Blank automation') as HTMLElement);
    await waitFor(() => queryByRole('dialog'));
    expect(input('Name').value).toBe('');
    expect(input('Prompt').value).toBe('');
    expect(enabledSwitch().getAttribute('aria-checked')).toBe('true');
    typeInto(input('Name'), 'Mine');
    typeInto(input('Prompt'), 'Do it.');
    click(button('Create automation'));
    await waitFor(() => app.requests.some(({ path }) => path === createPath));
    expect(app.requests.find(({ path }) => path === createPath)?.body).toMatchObject({
      enabled: true,
    });
  });
});
