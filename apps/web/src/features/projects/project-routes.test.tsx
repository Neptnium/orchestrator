// @vitest-environment jsdom
import { createRoute } from '@tanstack/react-router';
import { act, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click, focused } from '../../../test/dom';
import { DriverInfoSchema } from '@app/protocol';
import {
  CREATED_SESSION_ID,
  drivers,
  olderCatalogDrivers,
  project,
  workers,
} from '../../../test/fixtures/v2';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { error, json } from '../../../test/fixtures/v2/responses';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';
import { shellRoutes } from '../../app/registry';
import { shellRoute } from '../../app/shell-route';
import { PROJECT_BOARD_PATH, PROJECT_ORCHESTRATOR_PATH } from './paths';
import { ProjectTaskDialog } from './ProjectTaskDialog';
import { useProjectBoard } from './use-project-stream';

/*
 * The board and the orchestrator chat are other features' pages. This file
 * registers stand-ins at their paths, as those features will (vitest runs
 * each test file in its own module graph, so other files keep the app's
 * routes as they are).
 */

/**
 * Stand-in of the board page: follows the project's stream and has an empty
 * column's "+ Task", as the board feature will.
 *
 * @returns The page.
 */
function BoardStandIn() {
  const { projectId } = boardRoute.useParams();
  const { board } = useProjectBoard(projectId);
  const [open, setOpen] = useState(false);
  return (
    <main>
      Board page, {board?.columns.length ?? 0} columns
      <button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Add a task here
      </button>
      <ProjectTaskDialog
        open={open}
        projectId={projectId}
        onClose={() => {
          setOpen(false);
        }}
      />
    </main>
  );
}

const boardRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: PROJECT_BOARD_PATH,
  component: BoardStandIn,
});

const orchestratorRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: PROJECT_ORCHESTRATOR_PATH,
  component: () => <main>Orchestrator page</main>,
});

/**
 * Tells whether a route is one this file stands in for (the board and the
 * orchestrator features register them; this holds whether they are
 * registered yet or not).
 *
 * @param route - A registered route.
 * @returns True for the routes at {@link PROJECT_BOARD_PATH} and
 *   {@link PROJECT_ORCHESTRATOR_PATH}.
 */
function isStoodIn(route: { options: object }): boolean {
  return (
    'path' in route.options &&
    (route.options.path === PROJECT_BOARD_PATH || route.options.path === PROJECT_ORCHESTRATOR_PATH)
  );
}

// The app may register the real pages already: replace them with the stand-ins.
shellRoute.addChildren([
  ...shellRoutes.filter((route) => !isStoodIn(route)),
  boardRoute,
  orchestratorRoute,
]);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('project pages of other features', () => {
  it('opens the board from /projects/:projectId once the board route exists', async () => {
    const { router } = await renderApp({ route: `/projects/${project.id}` });
    await waitFor(() => router.state.location.pathname === `/projects/${project.id}/board`);
    await waitFor(() => hasText('Board page, 4 columns'));
    // The project stays selected in the sidebar on its board.
    const link = named<HTMLAnchorElement>('nav a', 'cctf-2');
    expect(link?.getAttribute('aria-current')).toBe('page');
  });

  it('keeps project settings open when redirecting to the board', async () => {
    const path = `/projects/${project.id}`;
    const { router } = await renderApp({
      route: `${path}?settings=${project.id}&settingsTab=general`,
    });
    await waitFor(() => router.state.location.pathname === `${path}/board`);
    expect(router.state.location.search).toEqual({ settings: project.id, settingsTab: 'general' });
    await waitFor(
      () => document.querySelector('[aria-label="Project settings"] h2')?.textContent === 'General',
    );
  });

  it("opens the project's task dialog from a board with only the project id", async () => {
    const { router, requests } = await renderApp({ route: `/projects/${project.id}/board` });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(dialog.textContent).toContain('cctf-2');
    await waitFor(() => focused() === field('Task'));
    typeInto(field('Task')!, 'Web easy : la hotte du père Noël');
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(requests.find((request) => request.method === 'POST')?.body).toMatchObject({
      projectId: project.id,
      role: 'worker',
      title: 'Web easy : la hotte du père Noël',
    });
  });

  it('offers the running session picker in the task dialog, and creates the task with the options chosen', async () => {
    const { router, requests } = await renderApp({ route: `/projects/${project.id}/board` });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    await waitFor(() => focused() === field('Task'));
    typeInto(field('Task')!, 'Web easy : la hotte du père Noël');
    // No sandbox yet: the catalog alone says what Opus 5.5 takes.
    click(
      await waitFor(() =>
        document.querySelector<HTMLButtonElement>(
          '[role="dialog"] button[aria-haspopup="dialog"][aria-labelledby]',
        ),
      ),
    );
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode')));
    click(named('[role="radio"]', '200k')!);
    click(named<HTMLButtonElement>('button', 'Effort: Default')!);
    click(await waitFor(() => document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')));
    click(named('[role="menuitemradio"]', 'High')!);
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(
      requests.find((request) => request.method === 'POST' && request.path === '/api/sessions')
        ?.body,
    ).toMatchObject({
      projectId: project.id,
      role: 'worker',
      driver: 'claude-code',
      model: null,
      effort: 'high',
      agentOptions: { fastMode: true, ultracode: true, autoCompactWindow: '200k' },
    });
  });

  it('drops from the task dialog an option the refreshed catalog no longer offers, and says so', async () => {
    let refreshed = false;
    const { router, requests } = await renderApp({
      route: `/projects/${project.id}/board`,
      respond: ({ pathname }) =>
        pathname.endsWith('/drivers')
          ? json(200, refreshed ? drivers : olderCatalogDrivers)
          : undefined,
    });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    await waitFor(() => focused() === field('Task'));
    typeInto(field('Task')!, 'Web easy : la hotte du père Noël');
    const trigger = () =>
      document.querySelector<HTMLButtonElement>(
        '[role="dialog"] button[aria-haspopup="dialog"][aria-labelledby]',
      );
    click(await waitFor(trigger));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    click(await waitFor(() => named('[role="option"]', 'Sonnet 5.5')));
    click(trigger()!);
    // Not known for Sonnet in this catalog: offered from the agent's table.
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode')));

    refreshed = true;
    await act(() => router.options.context.queryClient.invalidateQueries());
    await waitFor(() => hasText('Fast mode removed: Sonnet 5.5 does not take it.'));
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    const created = requests.find(
      (request) => request.method === 'POST' && request.path === '/api/sessions',
    );
    expect(created?.body).toMatchObject({ driver: 'claude-code', model: 'sonnet-5.5' });
    expect(created?.body).not.toHaveProperty('agentOptions');
  });

  it('sends the task text as the first prompt, with the title taken from it', async () => {
    const { router, requests } = await renderApp({ route: `/projects/${project.id}/board` });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    await waitFor(() => focused() === field('Task'));
    const text = 'Inspect the workspace\nthen list the largest files in it.';
    typeInto(field('Task')!, text);
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    const created = requests.find(
      (request) => request.method === 'POST' && request.path === '/api/sessions',
    );
    expect(created?.body).toMatchObject({ title: 'Inspect the workspace', role: 'worker' });
    expect(
      requests.find(
        (request) =>
          request.method === 'POST' &&
          request.path === `/api/sessions/${CREATED_SESSION_ID}/prompts`,
      )?.body,
    ).toMatchObject({ text });
  });

  it('keeps the text and offers to open the task when its first prompt is refused', async () => {
    const { router, requests } = await renderApp({
      route: `/projects/${project.id}/board`,
      respond: ({ method, pathname }) =>
        method === 'POST' && pathname === `/api/sessions/${CREATED_SESSION_ID}/prompts`
          ? error(409, 'Conflict', 'The session is stopping.')
          : undefined,
    });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    await waitFor(() => focused() === field('Task'));
    const text = 'Inspect the workspace\nthen list the largest files.';
    typeInto(field('Task')!, text);
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() =>
      hasText('The task was created, but its instructions were not sent: The session is stopping.'),
    );
    expect(field('Task')?.value).toBe(text);
    expect(named('[role="dialog"] button', 'Start task')).toBeNull();
    // The instructions survive the dialog: copy them before opening the task.
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Copy instructions')!);
    await waitFor(() => hasText('Instructions copied.'));
    expect(writeText).toHaveBeenCalledWith(text);
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Open the task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(
      requests.filter(({ method, path }) => method === 'POST' && path === '/api/sessions'),
    ).toHaveLength(1);
  });

  it('offers only connected agents in the task form and starts with one of them', async () => {
    const driverCatalog = DriverInfoSchema.array().parse([
      { id: 'fake', available: true, reason: null },
      { id: 'claude-code', available: true, reason: null },
      ...['codex', 'gemini-cli', 'opencode', 'aider'].map((id) => ({
        id,
        available: false,
        reason: 'Connect it in Settings, Agent accounts',
      })),
    ]);
    const { requests } = await renderApp({
      route: `/projects/${project.id}/board`,
      mock: { driverCatalog },
    });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    const trigger = await waitFor(() =>
      document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-haspopup]'),
    );
    click(trigger);
    const picker = await waitFor(() => document.querySelector('[aria-label="Agent and model"]'));
    // Agents show as logos and rows: read their names from text and accessible labels.
    const names = () =>
      [
        picker.textContent,
        ...[...picker.querySelectorAll('[aria-label], [title]')].map(
          (element) =>
            `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''}`,
        ),
      ].join(' ');
    await waitFor(() => names().includes('Claude Code'));
    for (const label of ['Codex', 'Gemini CLI', 'OpenCode', 'Aider']) {
      expect(names(), label).not.toContain(label);
    }
    expect(requests.some(({ method }) => method === 'POST')).toBe(false);
  });

  it('cannot start a task with no connected agent, and its connect link leaves the dialog', async () => {
    const driverCatalog = DriverInfoSchema.array().parse(
      ['fake', 'claude-code', 'codex'].map((id) => ({
        id,
        available: false,
        reason: 'Connect it in Settings, Agent accounts',
      })),
    );
    const { router, requests } = await renderApp({
      route: `/projects/${project.id}/board`,
      mock: { driverCatalog },
    });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    await waitFor(() => focused() === field('Task'));
    typeInto(field('Task')!, 'Inspect the workspace');
    const start = await waitFor(() => {
      const button = named<HTMLButtonElement>('[role="dialog"] button', 'Start task');
      return button?.disabled === true ? button : undefined;
    });
    click(start);
    expect(requests.some(({ method }) => method === 'POST')).toBe(false);
    click(
      await waitFor(() =>
        document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-haspopup]'),
      ),
    );
    click(await waitFor(() => named<HTMLAnchorElement>('a', 'Connect an agent')));
    await waitFor(() => router.state.location.pathname.includes('agent-accounts'));
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
  });

  it('submits the selected sandbox session from the project task form', async () => {
    const source = workers[0]!.summary;
    const ownerId = '729704ac-aa6c-416e-8ee8-e4f725604ebc';
    const { router, requests } = await renderApp({
      route: `/projects/${project.id}/board`,
      respond(request) {
        if (request.pathname === '/api/auth/me') {
          return json(200, {
            id: ownerId,
            email: 'owner@example.test',
            createdAt: source.createdAt,
          });
        }
        if (request.pathname === '/api/sessions' && request.method === 'GET') {
          return json(200, [
            {
              ...source,
              ownerId,
              projectId: project.id,
              status: 'ready',
              title: 'Primary session',
            },
            {
              ...source,
              id: CREATED_SESSION_ID,
              ownerId: '4a043afd-da8f-4efb-9785-3ac3ea267245',
              projectId: project.id,
              status: 'ready',
              title: 'Another owner',
            },
          ]);
        }
      },
    });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    const sandbox = await waitFor(() =>
      document.querySelector<HTMLSelectElement>('[role="dialog"] select'),
    );
    expect(sandbox.value).toBe('');
    expect([...sandbox.options].map((option) => option.textContent)).toEqual([
      'New sandbox',
      'Run in the sandbox of Primary session',
    ]);
    sandbox.value = source.id;
    sandbox.dispatchEvent(new Event('change', { bubbles: true }));
    typeInto(field('Task')!, 'Share the checkout');
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(requests.find((request) => request.method === 'POST')?.body).toMatchObject({
      shareSandboxWithSessionId: source.id,
    });
  });

  it.each([
    { accountKind: 'legacy account', member: false },
    { accountKind: 'organization member', member: true },
  ])('starts a new task from an issue for a $accountKind', async ({ member }) => {
    const trackerId = '407693af-3ed4-48b3-a0b5-5382ecc18fec';
    const issue = {
      id: '42',
      key: '#42',
      title: 'Add keyboard shortcuts',
      url: 'https://github.example/org/repo/issues/42',
      status: 'open',
    };
    const { router, requests } = await renderApp({
      route: `/projects/${project.id}/board`,
      mock: member
        ? {
            organizationAccount: organizationAccount('member'),
            sampleProject: { ...projectRecord(), organizationId: team.id },
          }
        : undefined,
      respond(request) {
        if (request.pathname === `/api/projects/${project.id}/issue-tracker`) {
          return json(200, {
            encryptionAvailable: true,
            tracker: { id: trackerId, provider: 'github' },
          });
        }
        if (request.pathname === `/api/projects/${project.id}/issues`) {
          return json(200, {
            trackerId,
            issues: request.searchParams.get('q') === 'keyboard' ? [issue] : [],
          });
        }
        return undefined;
      },
    });
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Add a task here')));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Start from issue')));
    typeInto(await waitFor(() => field('Search issues')), 'keyboard');
    click(
      await waitFor(() => named<HTMLButtonElement>('li button', '#42 Add keyboard shortcuts open')),
    );
    expect(field('Task')?.value).toBe(issue.title);
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(
      requests.find((request) => request.method === 'POST' && request.path === '/api/sessions')
        ?.body,
    ).toMatchObject({
      projectId: project.id,
      title: issue.title,
      issue: { trackerId, issueId: issue.id },
    });
    expect(requests.some(({ path }) => path === `/api/projects/${project.id}/issue-tracker`)).toBe(
      !member,
    );
    // The server queues the issue's own first prompt: the form sends none.
    expect(requests.some(({ path }) => path.endsWith('/prompts'))).toBe(false);
  });

  it('shows the orchestrator button once the orchestrator route exists', async () => {
    const { router } = await renderApp({ route: '/' });
    const button = await waitFor(() => named<HTMLButtonElement>('nav button', 'Open orchestrator'));
    click(button);
    await waitFor(() => router.state.location.pathname === `/projects/${project.id}/orchestrator`);
    await waitFor(() => hasText('Orchestrator page'));
  });
});
