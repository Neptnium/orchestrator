// @vitest-environment jsdom
import {
  AutomationSchema,
  CreateAutomationRequestSchema,
  MAX_AUTOMATIONS_PER_PROJECT,
  SchedulePreviewRequestSchema,
  UpdateAutomationRequestSchema,
  type Automation,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, focused, press, queryByRole } from '../../../test/dom';
import {
  assets,
  automations,
  histories,
  preview,
} from '../../../test/fixtures/v2/automations/data';
import type { MockRequest } from '../../../test/fixtures/v2/contracts';
import { error, json, noContent } from '../../../test/fixtures/v2/responses';
import { fixtureId } from '../../../test/fixtures/v2/shared/ids';
import { project } from '../../../test/fixtures/v2/shared/project';
import { fixtureSessionPath, workerBySlug } from '../../../test/fixtures/v2/shared/sessions';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function input(label: string) {
  const element = field(label);
  if (element === null) throw new Error(`Missing field ${label}`);
  return element;
}

function schedule(name: string) {
  const row = automations.find((item) => item.name === name);
  if (row === undefined) throw new Error(`Missing fixture ${name}`);
  return row;
}

const nightly = schedule('Nightly triage');
const previewPath = '/api/automations/preview';
const createPath = `/api/projects/${project.id}/automations`;

function openMenu() {
  const trigger = button('New automation');
  trigger.focus();
  click(trigger);
  return trigger;
}

function openEditor() {
  const trigger = openMenu();
  click(named('[role="menuitem"]', 'Blank automation') as HTMLElement);
  return trigger;
}

describe('Automations', () => {
  it('selects the registered navigation entry and validates cron, interval and time zone before previewing', async () => {
    const app = await renderApp({ route: '/automations' });
    expect(named('nav a', 'Automations')?.getAttribute('aria-current')).toBe('page');
    expect(named('nav a', 'Artifacts')?.getAttribute('aria-current')).toBeNull();
    await waitFor(() => button('New automation'));
    const trigger = openEditor();
    expect(focused()).toBe(input('Name'));
    await waitFor(() => document.querySelector('ol[aria-label="Next runs"] li'));
    const initialRequestCount = app.requests.filter(({ path }) => path === previewPath).length;

    typeInto(input('Schedule'), '@daily');
    expect(hasText('A schedule has five fields')).toBe(true);
    typeInto(input('Schedule'), '*/5 * * * *');
    expect(hasText('Runs must be at least 15 minutes apart')).toBe(true);
    expect(button('Create automation').disabled).toBe(true);
    typeInto(input('Schedule'), '*/15 * * * *');
    typeInto(input('Time zone'), 'Bad/Zone');
    expect(hasText('Unknown time zone')).toBe(true);
    expect(app.requests.filter(({ path }) => path === previewPath)).toHaveLength(
      initialRequestCount,
    );

    typeInto(input('Time zone'), 'Europe/Paris');
    await waitFor(() =>
      app.requests.some(
        ({ path, body }) =>
          path === previewPath &&
          SchedulePreviewRequestSchema.parse(body).schedule.cron === '*/15 * * * *',
      ),
    );
    await waitFor(() => document.querySelector('ol[aria-label="Next runs"] li'));
    expect(document.querySelectorAll('ol[aria-label="Next runs"] li')).toHaveLength(3);
    press(input('Time zone'), 'Escape');
    expect(queryByRole('dialog')).toBeNull();
    expect(focused()).toBe(trigger);
  });

  it('retries the scheduler preview after a server error', async () => {
    let calls = 0;
    await renderApp({
      route: '/automations',
      respond: ({ pathname }) => {
        if (pathname !== previewPath) return undefined;
        calls += 1;
        return calls === 1
          ? error(422, 'Unprocessable Entity', 'Scheduler declined the zone')
          : json(200, preview);
      },
    });
    await waitFor(() => button('New automation'));
    openEditor();
    await waitFor(() => hasText('Scheduler declined the zone'));
    click(button('Retry'));
    await waitFor(() => document.querySelector('ol[aria-label="Next runs"] li'));
    expect(calls).toBe(2);
  });

  it('creates with the project worker agent after a failed save and edits with an explicit driver', async () => {
    let rows = [...automations];
    let creates = 0;
    let edits = 0;
    const createdId = fixtureId(60, 99);
    const createdPath = `/api/automations/${createdId}`;
    const app = await renderApp({
      route: '/automations',
      respond: ({ pathname, method, body }) => {
        if (pathname === '/api/automations' && method === 'GET') return json(200, rows);
        if (pathname === createPath && method === 'POST') {
          creates += 1;
          if (creates === 1)
            return error(422, 'Unprocessable Entity', 'Agent temporarily unavailable');
          const created = AutomationSchema.parse({
            ...nightly,
            ...CreateAutomationRequestSchema.parse(body),
            id: createdId,
            lastRun: null,
          });
          rows.push(created);
          return json(201, created);
        }
        if (pathname === createdPath && method === 'PATCH') {
          edits += 1;
          if (edits === 1) return error(500, 'Error', 'Could not save changes');
          const updated = AutomationSchema.parse({
            ...rows.find(({ id }) => id === createdId),
            ...UpdateAutomationRequestSchema.parse(body),
          });
          rows = rows.map((row) => (row.id === createdId ? updated : row));
          return json(200, updated);
        }
        return undefined;
      },
    });
    await waitFor(() => button('New automation'));
    openEditor();
    expect(
      await waitFor(() => named('button', 'Agent: Project worker agent (Fake agent)')),
    ).toBeTruthy();
    typeInto(input('Name'), 'Check summaries');
    typeInto(input('Prompt'), 'Review the latest summaries.');
    click(button('Create automation'));
    await waitFor(() => hasText('Agent temporarily unavailable'));
    expect(input('Name').value).toBe('Check summaries');
    click(button('Create automation'));
    await waitFor(() => button('Edit Check summaries'));
    expect(queryByRole('dialog')).toBeNull();
    expect(app.requests.find(({ path }) => path === createPath)?.body).toMatchObject({ agent: {} });

    click(button('Edit Check summaries'));
    typeInto(input('Name'), 'Daily summary check');
    click(button('Agent: Project worker agent (Fake agent)'));
    click(await waitFor(() => named('[role="menuitemradio"]', 'Codex')));
    click(button('Save changes'));
    await waitFor(() => hasText('Could not save changes'));
    click(button('Save changes'));
    await waitFor(() => button('Edit Daily summary check'));
    expect(app.requests.findLast(({ path }) => path === createdPath)?.body).toMatchObject({
      name: 'Daily summary check',
      agent: { driver: 'codex' },
    });
    expect(app.requests.findLast(({ path }) => path === createdPath)?.body).not.toHaveProperty(
      'enabled',
    );
  });

  it('keeps toggle state after failure and requires confirmation to delete, with a retry after failure', async () => {
    let rows: Automation[] = [...automations];
    let toggleCalls = 0;
    let deleteCalls = 0;
    const path = `/api/automations/${nightly.id}`;
    const app = await renderApp({
      route: '/automations',
      respond: (request: MockRequest) => {
        if (request.pathname === '/api/automations') return json(200, rows);
        if (request.pathname !== path) return undefined;
        if (request.method === 'PATCH') {
          toggleCalls += 1;
          if (toggleCalls === 1) return error(503, 'Unavailable', 'Could not pause schedule');
          const updated = AutomationSchema.parse({
            ...nightly,
            ...UpdateAutomationRequestSchema.parse(request.body),
            nextRunAt: null,
          });
          rows = rows.map((row) => (row.id === nightly.id ? updated : row));
          return json(200, updated);
        }
        if (request.method === 'DELETE') {
          deleteCalls += 1;
          if (deleteCalls === 1) return error(503, 'Unavailable', 'Could not delete schedule');
          rows = rows.filter(({ id }) => id !== nightly.id);
          return noContent();
        }
        return undefined;
      },
    });
    const toggle = await waitFor(() => button('Enable Nightly triage'));
    click(toggle);
    await waitFor(() => hasText('Could not pause schedule'));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    click(toggle);
    await waitFor(() => toggle.getAttribute('aria-checked') === 'false');
    expect(app.requests.filter(({ path: target }) => target === path).at(-1)?.body).toEqual({
      enabled: false,
    });

    const trigger = button('Delete Nightly triage');
    trigger.focus();
    click(trigger);
    expect(focused()).toBe(button('Cancel'));
    click(button('Cancel'));
    expect(focused()).toBe(trigger);
    expect(deleteCalls).toBe(0);
    click(trigger);
    click(button('Delete automation'));
    await waitFor(() => hasText('Could not delete schedule'));
    expect(queryByRole('dialog')).not.toBeNull();
    click(button('Delete automation'));
    await waitFor(() => queryByRole('dialog') === null);
    expect(named('button', 'Edit Nightly triage')).toBeNull();
    expect(focused()?.textContent).toBe('Schedules');
  });

  it('reports overlap and cooldown conflicts and accepts a run for an eligible automation', async () => {
    await renderApp({ route: '/automations' });
    click(await waitFor(() => button('Run now: Check pending reviews')));
    await waitFor(() => hasText('A run is already in progress. Try again after it finishes.'));
    click(button('Run now: Forensics verification'));
    await waitFor(() =>
      hasText('Wait at least 15 minutes after the last run started before running again.'),
    );
    click(button('Run now: Nightly triage'));
    await waitFor(() => hasText('Run requested.'));
  });

  it('pages runs newest first and only links sessions with an id', async () => {
    const requestedCursors: string[] = [];
    await renderApp({
      route: '/automations',
      respond: ({ pathname, searchParams }) => {
        if (pathname === `/api/automations/${nightly.id}/runs`) {
          requestedCursors.push(searchParams.get('before') ?? '');
        }
        return undefined;
      },
    });
    click(await waitFor(() => button('Run history: Nightly triage')));
    const runs = await waitFor(() => document.querySelector('ol[aria-label="Runs"]'));
    expect(runs.children).toHaveLength(20);
    const first = histories[nightly.id]?.[0];
    const cursor = histories[nightly.id]?.[19]?.id;
    expect(runs.querySelector('time')?.dateTime).toBe(first?.scheduledFor);
    expect(runs.querySelector('a')?.getAttribute('href')).toBe(fixtureSessionPath('elf-run'));
    expect(runs.querySelectorAll('a')).toHaveLength(1);
    click(button('Load older runs'));
    await waitFor(() => runs.children.length === 21);
    expect(requestedCursors).toEqual(['', cursor]);
    expect(named('button', 'Load older runs')).toBeNull();
    expect(runs.querySelectorAll('a')).toHaveLength(1);
    press(button('Close'), 'Escape');

    click(button('Run history: Forensics verification'));
    await waitFor(() => hasText('Prompt turn failed', queryByRole('dialog') ?? document.body));
    expect(
      hasText('Minimum run interval has not elapsed', queryByRole('dialog') ?? document.body),
    ).toBe(true);
    expect(hasText('Run stopped', queryByRole('dialog') ?? document.body)).toBe(true);
  });

  it('creates an event automation with its filters, then switches it to a schedule', async () => {
    let rows: Automation[] = [...automations];
    const createdId = fixtureId(60, 98);
    const createdPath = `/api/automations/${createdId}`;
    const app = await renderApp({
      route: '/automations',
      respond: ({ pathname, method, body }) => {
        if (pathname === '/api/automations' && method === 'GET') return json(200, rows);
        if (pathname === createPath && method === 'POST') {
          const input = CreateAutomationRequestSchema.parse(body);
          const created = AutomationSchema.parse({
            ...nightly,
            ...input,
            schedule: input.schedule ?? null,
            event: input.event ?? null,
            id: createdId,
            nextRunAt: null,
            lastRun: null,
          });
          rows = [...rows, created];
          return json(201, created);
        }
        if (pathname === createdPath && method === 'PATCH') {
          const patch = UpdateAutomationRequestSchema.parse(body);
          const updated = AutomationSchema.parse({
            ...rows.find(({ id }) => id === createdId),
            ...patch,
            event: patch.schedule === undefined ? patch.event : null,
            nextRunAt: preview.nextRuns[0],
          });
          rows = rows.map((row) => (row.id === createdId ? updated : row));
          return json(200, updated);
        }
        return undefined;
      },
    });
    const inDialog = (name: string) => {
      const found = named<HTMLButtonElement>('[role="dialog"] button', name);
      if (found === null) throw new Error(`No button named "${name}" in the dialog`);
      return found;
    };
    await waitFor(() => button('New automation'));
    openEditor();
    click(inDialog('On events'));
    expect(field('Schedule')).toBeNull();
    expect(hasText('Choose at least one event.')).toBe(true);
    typeInto(input('Name'), 'Fix CI');
    typeInto(input('Prompt'), 'Fix {{pullRequest.url}}');
    expect(button('Create automation').disabled).toBe(true);
    click(inDialog('CI failed'));
    click(inDialog('Pull request merged'));
    expect(inDialog('CI failed').getAttribute('aria-pressed')).toBe('true');
    expect(inDialog('CI passed').getAttribute('aria-pressed')).toBe('false');
    typeInto(input('Branch pattern'), 'a b');
    expect(hasText('A branch pattern has no spaces')).toBe(true);
    expect(button('Create automation').disabled).toBe(true);
    typeInto(input('Branch pattern'), 'orch/**');
    click(inDialog('GitHub'));
    typeInto(input('Runs per hour, at most'), '0');
    expect(hasText('A whole number from 1 to 20')).toBe(true);
    typeInto(input('Runs per hour, at most'), '6');
    expect(hasText('{{pullRequest.url}}', queryByRole('dialog') ?? document.body)).toBe(true);
    click(button('Create automation'));
    await waitFor(() => button('Edit Fix CI'));
    const created = app.requests.find(
      ({ path, method }) => path === createPath && method === 'POST',
    );
    expect(created?.body).toMatchObject({
      name: 'Fix CI',
      prompt: 'Fix {{pullRequest.url}}',
      event: {
        events: ['ci.failed', 'pull_request.merged'],
        branchPattern: 'orch/**',
        providers: ['github'],
        maxRunsPerHour: 6,
      },
    });
    expect(created?.body).not.toHaveProperty('schedule');
    expect(hasText('On CI failed, Pull request merged')).toBe(true);
    expect(hasText('Branches orch/** · GitHub · at most 6 runs an hour')).toBe(true);
    expect(hasText('On the next event')).toBe(true);

    click(button('Edit Fix CI'));
    expect(inDialog('On events').getAttribute('aria-selected')).toBe('true');
    expect(inDialog('Pull request merged').getAttribute('aria-pressed')).toBe('true');
    expect(input('Branch pattern').value).toBe('orch/**');
    click(inDialog('On a schedule'));
    expect(input('Schedule').value).toBe('0 6 * * *');
    click(button('Save changes'));
    await waitFor(() => queryByRole('dialog') === null);
    const edit = app.requests.findLast(({ path }) => path === createdPath)?.body;
    expect(edit).toMatchObject({ schedule: { cron: '0 6 * * *' } });
    expect(edit).not.toHaveProperty('event');
    await waitFor(() => hasText('At 06:00 daily'));
  });

  it('shows the event that started each run, and the runs over the rate limit', async () => {
    await renderApp({ route: '/automations' });
    await waitFor(() => button('Edit Fix failing CI'));
    expect(hasText('On CI failed, Changes requested')).toBe(true);
    expect(hasText('Branches orch/** · GitHub · at most 4 runs an hour')).toBe(true);
    click(button('Run history: Fix failing CI'));
    const dialog = await waitFor(() => queryByRole('dialog') ?? undefined);
    await waitFor(() => hasText('CI failed · #95', dialog));
    expect(hasText('CI failed · #94', dialog)).toBe(true);
    expect(hasText('Hourly run limit reached', dialog)).toBe(true);
    expect(hasText('Branch orch/speed-trap-95/root', dialog)).toBe(true);
    press(button('Close'), 'Escape');

    click(button('Run history: Nightly triage'));
    await waitFor(() => document.querySelector('ol[aria-label="Runs"]'));
    expect(hasText('Scheduled', queryByRole('dialog') ?? document.body)).toBe(true);
    expect(hasText('CI failed', queryByRole('dialog') ?? document.body)).toBe(false);
  });

  it('shows the project limit when twenty schedules already exist', async () => {
    await renderApp({
      route: '/automations',
      mock: {
        scheduledAutomationData: Array.from({ length: MAX_AUTOMATIONS_PER_PROJECT }, (_, i) =>
          AutomationSchema.parse({
            ...nightly,
            id: fixtureId(60, i + 100),
            name: `Schedule ${String(i + 1)}`,
            lastRun: null,
          }),
        ),
      },
    });
    expect((await waitFor(() => button('New automation'))).disabled).toBe(true);
    expect(hasText('limit of 20 automations')).toBe(true);
  });
});

describe('Pages without a project', () => {
  it.each([
    ['/automations', 'Create a project to use automations.'],
    ['/artifacts', 'Create a project to use artifacts.'],
  ])('%s offers "New project", which opens the create-project dialog', async (route, text) => {
    await renderApp({
      route,
      respond: ({ pathname, method }) =>
        pathname === '/api/projects' && method === 'GET' ? json(200, []) : undefined,
    });
    await waitFor(() => hasText(text));
    const create = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>('main button');
      return found?.textContent.trim() === 'New project' ? found : null;
    });
    create.focus();
    click(create);
    const dialog = await waitFor(() => queryByRole('dialog'));
    expect(dialog.textContent).toContain('New project');
  });
});

describe('Artifacts', () => {
  it('combines project/session and filename filters and downloads through an attachment link', async () => {
    const scopes: URLSearchParams[] = [];
    const app = await renderApp({
      route: '/artifacts',
      respond: ({ pathname, searchParams }) => {
        if (pathname === '/api/artifacts') scopes.push(searchParams);
        return undefined;
      },
    });
    const link = await waitFor(() => named('a', 'Download triage.md'));
    expect(document.querySelectorAll('a[download]')).toHaveLength(12);
    expect(link.getAttribute('href')).toBe(`/api/artifacts/${assets[0]?.id ?? ''}/content`);
    expect(link.getAttribute('download')).toBe('triage.md');
    expect(link.hasAttribute('target')).toBe(false);
    expect(app.requests.some(({ path }) => path.endsWith('/content'))).toBe(false);

    const search = await waitFor(() =>
      named<HTMLInputElement>('input', 'Filter artifacts by name'),
    );
    typeInto(search, 'TRIAGE');
    expect(document.querySelectorAll('a[download]')).toHaveLength(1);
    typeInto(search, '');
    const elf = workerBySlug('elf-run').summary;
    click(button('Session: All sessions'));
    click(await waitFor(() => named('[role="menuitemradio"]', elf.title ?? elf.name)));
    await waitFor(() => document.querySelectorAll('a[download]').length === 3);
    expect(scopes.at(-1)?.get('projectId')).toBe(project.id);
    expect(scopes.at(-1)?.get('sessionId')).toBe(elf.id);
    typeInto(search, '.gpx');
    expect(document.querySelectorAll('a[download]')).toHaveLength(1);
    expect(named('a', 'Download elf-footing.gpx')).toBeTruthy();
  });

  it('searches older metadata pages for filenames', async () => {
    const [newest, middle] = assets;
    const older = assets.at(-1);
    if (newest === undefined || middle === undefined || older === undefined) {
      throw new Error('Artifact search needs three fixture files');
    }
    await renderApp({
      route: '/artifacts',
      respond: ({ pathname, searchParams }) => {
        if (pathname !== '/api/artifacts') return undefined;
        if (searchParams.get('before') === newest.id) {
          return json(200, { artifacts: [middle], hasMore: true });
        }
        if (searchParams.get('before') === middle.id) {
          return json(200, { artifacts: [older], hasMore: false });
        }
        return json(200, { artifacts: [newest], hasMore: true });
      },
    });
    await waitFor(() => named('a', 'Download triage.md'));
    expect(named('a', 'Download reflectivity-sample.bin')).toBeNull();
    const search = await waitFor(() =>
      named<HTMLInputElement>('input', 'Filter artifacts by name'),
    );
    typeInto(search, 'reflectivity');
    await waitFor(() => named('a', 'Download reflectivity-sample.bin'));
    expect(document.querySelectorAll('a[download]')).toHaveLength(1);
  });

  it('shows the session-scoped list inside a session', async () => {
    const scopes: URLSearchParams[] = [];
    await renderApp({
      route: fixtureSessionPath('elf-run'),
      respond: ({ pathname, searchParams }) => {
        if (pathname === '/api/artifacts') scopes.push(searchParams);
        return undefined;
      },
    });
    click(await waitFor(() => button('Artifacts')));
    await waitFor(() =>
      document.querySelector('section[aria-label="Session artifacts"] a[download]'),
    );
    expect(document.querySelectorAll('a[download]')).toHaveLength(3);
    expect(scopes.at(-1)?.get('sessionId')).toBe(workerBySlug('elf-run').summary.id);
  });
});

describe('Feature availability', () => {
  it.each([
    {
      route: '/automations',
      endpoint: '/api/automations',
      feature: 'Automations',
      empty: 'Automations run prompts',
    },
    {
      route: '/artifacts',
      endpoint: '/api/artifacts',
      feature: 'Artifacts',
      empty: 'Artifacts are files',
    },
  ])(
    'shows loading, unavailable and empty states with retry for $feature',
    async ({ route, endpoint, feature, empty }) => {
      let resolveFirst: (response: ReturnType<typeof error>) => void = () => undefined;
      const first = new Promise<ReturnType<typeof error>>((resolve) => {
        resolveFirst = resolve;
      });
      let calls = 0;
      await renderApp({
        route,
        mock: { scheduledAutomationData: [], artifactData: [] },
        respond: ({ pathname }) => {
          if (pathname !== endpoint) return undefined;
          calls += 1;
          if (calls === 1) return first;
          if (calls === 2) return error(503, 'Unavailable', 'Temporarily offline');
          return undefined;
        },
      });
      await waitFor(() => hasText(`Loading ${feature.toLowerCase()}…`));
      resolveFirst(error(404, 'Not Found', 'Not configured'));
      await waitFor(() => hasText(`${feature} are not available on this server yet.`));
      expect(named('nav a', feature)).not.toBeNull();
      click(button('Retry'));
      await waitFor(() => hasText('Temporarily offline'));
      click(button('Retry'));
      await waitFor(() => hasText(empty));
    },
  );
});
