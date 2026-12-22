// @vitest-environment jsdom
import {
  NEW_SESSION_APPROVAL_MODE,
  DEFAULT_ORCHESTRATOR_SUGGESTIONS,
  ProjectSchema,
  type Project,
  type RoleAgent,
  type SessionSummary,
} from '@app/protocol';
import { focusManager } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  named,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderedApp,
} from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import {
  fixtureId,
  project,
  projectRecord,
  projectSnapshot,
  sessionStreams,
  uploadedAttachment,
  workerBySlug,
  drivers,
  olderCatalogDrivers,
} from '../../../test/fixtures/v2';
import {
  FAILED_WORKER_ID,
  MESSAGED_WORKER_ID,
  ORCHESTRATOR_SESSION_ID,
  REMOVED_WORKER_ID,
  STARTED_ORCHESTRATOR_ID,
  activeHome,
  emptyHome,
  orchestratorSession,
  startedHome,
} from '../../../test/fixtures/v2/orchestrator/data';
import { error, json } from '../../../test/fixtures/v2/responses';
import { projectKeys, SCOPE_SESSIONS_REFRESH_MS } from '../projects/queries';
import { orchestratorHomeQuery } from './queries';

/** The cctf-2 orchestrator's page. */
const ROUTE = `/projects/${project.id}/orchestrator`;

/** Its REST home. */
const HOME_PATH = `/api/projects/${project.id}/orchestrator`;

/** The first prompt the tests send. */
const PROMPT = 'Ajoute des tests au solveur de star-trails.';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  focusManager.setFocused(undefined);
});

/** The user comes back to the window: stale queries refresh. */
function refocus(): void {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

/**
 * The `GET` requests of the cctf-2 orchestrator home so far.
 *
 * @param app - The rendered app.
 * @returns How many.
 */
function homeReads(app: RenderedApp): number {
  return app.requests.filter((request) => request.method === 'GET' && request.path === HOME_PATH)
    .length;
}

/** The cctf-2 project stream, which the home must not open. */
const CCTF_STREAM = `/api/projects/${project.id}/stream`;

/**
 * The bodies of the home's `POST /api/projects/:id/orchestrator` requests so far.
 *
 * @param app - The rendered app.
 * @returns The bodies, in order.
 */
function ensureBodies(app: RenderedApp): unknown[] {
  return app.requests
    .filter((request) => request.method === 'POST' && request.path === HOME_PATH)
    .map((request) => request.body);
}

/**
 * The bodies of the prompts posted to the started orchestrator so far.
 *
 * @param app - The rendered app.
 * @returns The bodies, in order.
 */
function promptBodies(app: RenderedApp): unknown[] {
  return app.requests
    .filter((request) => request.path === `/api/sessions/${STARTED_ORCHESTRATOR_ID}/prompts`)
    .map((request) => request.body);
}

/**
 * cctf-2 with an orchestrator agent chosen in its settings (Agents tab).
 *
 * @param orchestrator - The orchestrator role's agent.
 * @returns The project, parsed.
 */
function withOrchestratorAgent(orchestrator: RoleAgent): Project {
  return ProjectSchema.parse({ ...projectRecord(), settings: { agents: { orchestrator } } });
}

/** cctf-2 whose orchestrator agent is Codex in Never ask. */
const CONFIGURED = withOrchestratorAgent({
  driver: 'codex',
  model: 'gpt-6.2-sol',
  effort: 'high',
  approvalMode: 'auto_approve',
});

/** The same project after its owner made the orchestrator stricter. */
const STRICTER = withOrchestratorAgent({
  driver: 'claude-code',
  model: 'sonnet-5.5',
  effort: null,
  approvalMode: 'approve_for_me',
});

/**
 * The composer's message box in the content panel.
 *
 * @returns The textarea, or null.
 */
function messageBox(): HTMLTextAreaElement | null {
  return document.querySelector<HTMLTextAreaElement>('main textarea');
}

/**
 * The home's agent pill for cctf-2, whose settings keep the defaults: the
 * orchestrator role's `FALLBACK_ROLE_AGENT`, the scripted fake driver.
 */
const DEFAULT_AGENT_PILL = 'Model: Fake agent, Scripted';

/**
 * Waits for the home's agent to be known, then writes and sends a prompt.
 *
 * @param text - The prompt.
 */
async function sendFromHome(text: string): Promise<void> {
  await waitFor(() => named('main button', DEFAULT_AGENT_PILL));
  typeInto(await waitFor(messageBox), text);
  click(named<HTMLButtonElement>('main button', 'Send')!);
}

/** An `XMLHttpRequest` stand-in: every upload succeeds with the fixtures' attachment. */
class UploadingXhr extends EventTarget {
  status = 0;
  responseText = '';
  withCredentials = false;
  readonly upload = new EventTarget();

  /** Starts nothing: the request is sent by {@link UploadingXhr.send}. */
  open(): void {
    // Nothing to open.
  }

  /** Ignores headers. */
  setRequestHeader(): void {
    // No headers to keep.
  }

  /** Never called by these tests. */
  abort(): void {
    // Nothing to abort.
  }

  /** Answers 201 with the uploaded attachment on the next tick. */
  send(): void {
    setTimeout(() => {
      this.status = 201;
      this.responseText = JSON.stringify(uploadedAttachment);
      this.dispatchEvent(new Event('load'));
    }, 0);
  }
}

/**
 * Picks a file with the composer's hidden file input.
 *
 * @param file - The file.
 */
function pickFile(file: File): void {
  const input = document.querySelector<HTMLInputElement>('main input[type="file"]');
  if (input === null) throw new Error('No file input');
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  act(() => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/**
 * The summary of the working orchestrator, as the project stream lists it.
 *
 * @returns The summary.
 */
function orchestratorSummary(): SessionSummary {
  const { sandbox: _sandbox, ...summary } = orchestratorSession.detail;
  return summary;
}

/**
 * Applies a scoped session list response, as the sidebar's poll would.
 *
 * @param app - The rendered app.
 * @param update - Applies the server-side changes to the previously returned list.
 */
function updateProjectSessions(
  app: RenderedApp,
  update: (sessions: SessionSummary[]) => SessionSummary[],
): void {
  act(() => {
    app.router.options.context.queryClient.setQueryData<SessionSummary[]>(
      projectKeys.sessions(project.id),
      (sessions) => update(sessions ?? []),
    );
  });
}

/**
 * The lists of the "Spawned N agents" blocks, in chat order.
 *
 * @returns The lists.
 */
function spawnLists(): HTMLUListElement[] {
  return Array.from(document.querySelectorAll<HTMLUListElement>('main ul[aria-label^="Spawned"]'));
}

/**
 * The text of each row of a spawned list.
 *
 * @param list - The list.
 * @returns One text per worker.
 */
function rowTexts(list: HTMLUListElement | undefined): string[] {
  return Array.from(list?.querySelectorAll('li') ?? []).map((row) => row.textContent);
}

/**
 * The link of the top bar to the cctf-2 orchestrator.
 *
 * @returns The link, or null.
 */
function topBarLink(): HTMLAnchorElement | null {
  return document.querySelector<HTMLAnchorElement>(`header a[href="${ROUTE}"]`);
}

describe('orchestrator home', () => {
  it('uses the available catalog driver when the project default is Fake and Fake is off', async () => {
    const app = await renderApp({
      route: ROUTE,
      respond: (request) => {
        if (request.pathname === `/api/projects/${project.id}/drivers`) {
          return json(200, [
            { id: 'claude-code', available: false, reason: 'Connect an account' },
            { id: 'codex', available: true, reason: null },
          ]);
        }
        if (request.method === 'POST' && request.pathname === HOME_PATH) {
          return json(201, {
            ...startedHome,
            session: {
              ...startedHome.session,
              driver: 'codex',
              model: null,
              effort: null,
              // A role the project never set gives a new session Auto.
              approvalMode: NEW_SESSION_APPROVAL_MODE,
            },
          });
        }
        return undefined;
      },
    });
    await waitFor(() =>
      Array.from(document.querySelectorAll('main button')).find((button) =>
        button.getAttribute('aria-label')?.startsWith('Model: Codex,'),
      ),
    );
    expect(named('main button', DEFAULT_AGENT_PILL)).toBeNull();
    typeInto(await waitFor(messageBox), PROMPT);
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => promptBodies(app).length === 1);
    expect(ensureBodies(app)).toEqual([
      { sessionId: STARTED_ORCHESTRATOR_ID, driver: 'codex', model: null, effort: null },
    ]);
  });

  it('offers the running session picker on the home, and starts the orchestrator with the options chosen', async () => {
    const chosen = {
      driver: 'claude-code',
      model: null,
      effort: null,
      approvalMode: NEW_SESSION_APPROVAL_MODE,
      agentOptions: { fastMode: true, ultracode: true, autoCompactWindow: '500k' },
    };
    const app = await renderApp({
      route: ROUTE,
      respond: (request) =>
        request.method === 'POST' && request.pathname === HOME_PATH
          ? json(201, { ...startedHome, session: { ...startedHome.session, ...chosen } })
          : undefined,
    });
    // No orchestrator runs yet: the catalog alone says what Opus 5.5 takes.
    click(await waitFor(() => named<HTMLButtonElement>('main button', DEFAULT_AGENT_PILL)));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode')));
    click(named('[role="radio"]', '500k')!);
    click(named<HTMLButtonElement>('button', 'Effort: Default')!);
    click(await waitFor(() => document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')));
    typeInto(await waitFor(messageBox), PROMPT);
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => promptBodies(app).length === 1);
    expect(ensureBodies(app)).toEqual([
      {
        sessionId: STARTED_ORCHESTRATOR_ID,
        driver: 'claude-code',
        model: null,
        effort: null,
        agentOptions: chosen.agentOptions,
      },
    ]);
    expect(hasText('not the settings shown')).toBe(false);
  });

  it('drops from the home an option the refreshed catalog no longer offers, and says so', async () => {
    let refreshed = false;
    const app = await renderApp({
      route: ROUTE,
      respond: (request) => {
        if (request.pathname.endsWith('/drivers')) {
          return json(200, refreshed ? drivers : olderCatalogDrivers);
        }
        return request.method === 'POST' && request.pathname === HOME_PATH
          ? json(201, {
              ...startedHome,
              session: {
                ...startedHome.session,
                driver: 'claude-code',
                model: 'sonnet-5.5',
                effort: null,
                approvalMode: NEW_SESSION_APPROVAL_MODE,
              },
            })
          : undefined;
      },
    });
    const pill = () =>
      document.querySelector<HTMLButtonElement>('main button[aria-label^="Model:"]');
    click(await waitFor(() => named<HTMLButtonElement>('main button', DEFAULT_AGENT_PILL)));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    click(await waitFor(() => named('[role="option"]', 'Sonnet 5.5')));
    click(pill()!);
    // Not known for Sonnet in this catalog: offered from the agent's table.
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode')));

    refreshed = true;
    await act(() => app.router.options.context.queryClient.invalidateQueries());
    await waitFor(() => hasText('Fast mode removed: Sonnet 5.5 does not take it.'));
    typeInto(await waitFor(messageBox), PROMPT);
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => promptBodies(app).length === 1);
    expect(ensureBodies(app)).toEqual([
      {
        sessionId: STARTED_ORCHESTRATOR_ID,
        driver: 'claude-code',
        model: 'sonnet-5.5',
        effort: null,
      },
    ]);
  });

  it('does not send the first prompt when the orchestrator runs without the options shown', async () => {
    const app = await renderApp({
      route: ROUTE,
      respond: (request) =>
        request.method === 'POST' && request.pathname === HOME_PATH
          ? json(200, {
              ...startedHome,
              session: {
                ...startedHome.session,
                driver: 'claude-code',
                model: null,
                effort: null,
                approvalMode: NEW_SESSION_APPROVAL_MODE,
              },
            })
          : undefined,
    });
    click(await waitFor(() => named<HTMLButtonElement>('main button', DEFAULT_AGENT_PILL)));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode')));
    typeInto(await waitFor(messageBox), PROMPT);
    click(named<HTMLButtonElement>('main button', 'Send')!);
    // An existing conversation keeps its settings: nothing is sent under others.
    await waitFor(() => hasText('not the settings shown'));
    expect(promptBodies(app)).toEqual([]);
  });

  it('shows the suggestions, and a suggestion fills the composer without sending', async () => {
    const { requests } = await renderApp({ route: ROUTE });
    await waitFor(() => hasText('What do you want to work on?'));
    const chips = Array.from(
      document.querySelectorAll('ul[aria-label="Suggestions"] button'),
      (chip) => chip.textContent,
    );
    expect(chips).toEqual(DEFAULT_ORCHESTRATOR_SUGGESTIONS.map((suggestion) => suggestion.label));
    expect(messageBox()?.placeholder).toBe('Ask anything about this project');

    click(named<HTMLButtonElement>('main button', 'Add tests')!);
    expect(messageBox()?.value).toBe(DEFAULT_ORCHESTRATOR_SUGGESTIONS[1]?.prompt);
    await settle();
    // Opening reserves a conversation. Choosing a suggestion sends no prompt.
    expect(
      requests.filter((request) => request.method === 'POST').map((request) => request.path),
    ).toEqual([`${HOME_PATH}/open`]);
    expect(document.title).toContain('cctf-2');
  });

  it('starts the reserved conversation with the first prompt, then shows its chat', async () => {
    const { requests, router, streams, projectStreams } = await renderApp({ route: ROUTE });
    // The home opens no project stream: the chat that replaces it keeps one connection.
    expect(projectStreams.filter((stream) => stream.url === CCTF_STREAM)).toEqual([]);
    await sendFromHome(PROMPT);
    await waitFor(() => streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts.map((request) => request.path)).toEqual([
      `${HOME_PATH}/open`,
      HOME_PATH,
      `/api/sessions/${STARTED_ORCHESTRATOR_ID}/prompts`,
    ]);
    // Nothing changed in the composer: the server takes the project's orchestrator agent.
    expect(posts[1]?.body).toEqual({ sessionId: STARTED_ORCHESTRATOR_ID });
    expect(posts[2]?.body).toEqual({ text: PROMPT });
    // The chat replaces the home at the same address, and takes the focus.
    expect(router.state.location.pathname).toBe(ROUTE);
    await waitFor(() => !hasText('What do you want to work on?'));
    await waitFor(() => document.activeElement?.closest('main') !== null);
    expect(projectStreams.filter((stream) => stream.url === CCTF_STREAM)).toEqual([]);
  });

  it("shows the project's orchestrator agent, and leaves its fields to the server", async () => {
    // The Agents tab named Codex for the orchestrator, although Claude Code is available too.
    const app = await renderApp({ route: ROUTE, mock: { sampleProject: CONFIGURED } });
    await waitFor(() => named('main button', 'Model: Codex, GPT-6.2-Sol, effort High'));
    expect(named('main button', 'Approval mode: Never ask')).not.toBeNull();
    typeInto(await waitFor(messageBox), PROMPT);
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => app.streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    expect(ensureBodies(app)).toEqual([{ sessionId: STARTED_ORCHESTRATOR_ID }]);
    expect(promptBodies(app)).toEqual([{ text: PROMPT }]);
  });

  it('sends only what the user changed in the composer', async () => {
    const app = await renderApp({ route: ROUTE, mock: { sampleProject: CONFIGURED } });
    const mode = await waitFor(() =>
      named<HTMLButtonElement>('main button', 'Approval mode: Never ask'),
    );
    click(mode);
    const approveForMe = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
        item.textContent.startsWith('Ask me'),
      ),
    );
    click(approveForMe);
    await waitFor(() => named('main button', 'Approval mode: Ask me'));
    typeInto(await waitFor(messageBox), PROMPT);
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => app.streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    // The agent, model and effort stay the project's, read by the server when it creates the session.
    expect(ensureBodies(app)).toEqual([
      { approvalMode: 'approve_for_me', sessionId: STARTED_ORCHESTRATOR_ID },
    ]);
    expect(promptBodies(app)).toEqual([{ text: PROMPT }]);
  });

  it('starts with the current settings when they changed after the home read them', async () => {
    // The home read Codex in Never ask; the owner then made it stricter on another device.
    const app = await renderApp({
      route: ROUTE,
      mock: { sampleProject: STRICTER },
      respond: (request) =>
        request.method === 'GET' && request.pathname === `/api/projects/${project.id}`
          ? json(200, CONFIGURED)
          : undefined,
    });
    await waitFor(() => named('main button', 'Model: Codex, GPT-6.2-Sol, effort High'));
    typeInto(await waitFor(messageBox), PROMPT);
    click(named<HTMLButtonElement>('main button', 'Send')!);
    // The session takes the settings the project has now, never the stale ones shown.
    await waitFor(() => hasText('not the settings shown'));
    expect(ensureBodies(app)).toEqual([{ sessionId: STARTED_ORCHESTRATOR_ID }]);
    // Nothing was sent under settings the composer did not show; it shows them now.
    expect(promptBodies(app)).toEqual([]);
    expect(named('main button', 'Model: Claude Code, Sonnet 5.5')).not.toBeNull();
    expect(named('main button', 'Approval mode: Ask me')).not.toBeNull();
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => app.streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    expect(promptBodies(app)).toEqual([{ text: PROMPT }]);
    const started = await app.router.options.context.queryClient.query(
      orchestratorHomeQuery(project.id),
    );
    expect(started.session).toMatchObject({
      driver: 'claude-code',
      model: 'sonnet-5.5',
      effort: null,
      approvalMode: 'approve_for_me',
    });
  });

  it('reads the project again when the home regains the focus', async () => {
    let stale = true;
    await renderApp({
      route: ROUTE,
      mock: { sampleProject: STRICTER },
      respond: (request) =>
        stale && request.method === 'GET' && request.pathname === `/api/projects/${project.id}`
          ? json(200, CONFIGURED)
          : undefined,
    });
    await waitFor(() => named('main button', 'Approval mode: Never ask'));
    stale = false;
    refocus();
    await waitFor(() => named('main button', 'Model: Claude Code, Sonnet 5.5'));
    expect(named('main button', 'Approval mode: Ask me')).not.toBeNull();
  });

  it('keeps the home and the text when the orchestrator cannot start', async () => {
    const { requests } = await renderApp({
      route: ROUTE,
      respond: (request) =>
        request.method === 'POST' && request.pathname === HOME_PATH
          ? error(503, 'Service Unavailable', 'No sandbox can start right now')
          : undefined,
    });
    await sendFromHome(PROMPT);
    await waitFor(() => hasText('The orchestrator did not start: No sandbox can start right now'));
    expect(messageBox()?.value).toBe(PROMPT);
    expect(requests.some((request) => request.path.endsWith('/prompts'))).toBe(false);
  });

  it("waits for a new session's runner before sending a first prompt with files", async () => {
    vi.stubGlobal('XMLHttpRequest', UploadingXhr);
    const starting = {
      ...sessionStreams()[STARTED_ORCHESTRATOR_ID]!.status,
      driver: 'fake',
      model: null,
      effort: null,
      approvalMode: 'auto',
    };
    // Two checks while the sandbox starts; then its runner has connected and announced itself.
    let checks = 0;
    const runnerUp = (): boolean => checks > 2;
    const { requests, streams } = await renderApp({
      route: ROUTE,
      respond: (request) => {
        if (
          request.method === 'GET' &&
          request.pathname === `/api/sessions/${STARTED_ORCHESTRATOR_ID}`
        ) {
          checks += 1;
          return json(
            200,
            runnerUp()
              ? {
                  ...starting,
                  status: 'ready',
                  activity: 'idle',
                  sandbox: { ...starting.sandbox!, status: 'running', runnerConnected: true },
                }
              : starting,
          );
        }
        // As the server: attachments need the runner's `prompt.attachments`, unknown until it connects.
        const body = request.body as { attachmentIds?: string[] } | undefined;
        if (request.pathname.endsWith('/prompts') && (body?.attachmentIds?.length ?? 0) > 0) {
          if (!runnerUp())
            return error(409, 'Conflict', 'The runner does not support this feature');
        }
        return undefined;
      },
    });
    await waitFor(() => named('main button', DEFAULT_AGENT_PILL));
    pickFile(new File(['115200 8N1'], 'capture-uart.txt', { type: 'text/plain' }));
    typeInto(await waitFor(messageBox), PROMPT);
    const send = named<HTMLButtonElement>('main button', 'Send')!;
    await waitFor(() => !send.disabled);
    click(send);
    await waitFor(() => streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    expect(hasText('does not support this feature')).toBe(false);
    const prompt = requests.find((request) => request.path.endsWith('/prompts'));
    expect(prompt?.body).toEqual({ text: PROMPT, attachmentIds: [uploadedAttachment.id] });
    // Posted once the runner was up, after the third check.
    const third = requests.filter(
      (request) => request.path === `/api/sessions/${STARTED_ORCHESTRATOR_ID}`,
    )[2];
    expect(third).toBeDefined();
    expect(requests.indexOf(prompt!)).toBeGreaterThan(requests.indexOf(third!));
  });

  it('sends a prompt with files from the home while the existing sandbox sleeps', async () => {
    vi.stubGlobal('XMLHttpRequest', UploadingXhr);
    const detail = sessionStreams()[STARTED_ORCHESTRATOR_ID]!.status;
    const existing = {
      ...startedHome.session!,
      status: 'ready',
      activity: 'idle',
      driver: 'fake',
      model: null,
      effort: null,
      approvalMode: 'auto',
    } satisfies SessionSummary;
    const { requests } = await renderApp({
      route: ROUTE,
      respond: (request) => {
        if (request.method === 'POST' && request.pathname === HOME_PATH) {
          return json(200, { ...startedHome, session: existing });
        }
        if (request.method === 'GET' && request.pathname === `/api/sessions/${existing.id}`) {
          return json(200, {
            ...existing,
            sandbox: { ...detail.sandbox!, status: 'sleeping', runnerConnected: false },
          });
        }
        return undefined;
      },
    });

    await waitFor(() => named('main button', DEFAULT_AGENT_PILL));
    pickFile(new File(['115200 8N1'], 'capture-uart.txt', { type: 'text/plain' }));
    typeInto(await waitFor(messageBox), PROMPT);
    const send = named<HTMLButtonElement>('main button', 'Send')!;
    await waitFor(() => !send.disabled);
    click(send);
    const prompt = await waitFor(() =>
      requests.find((entry) => entry.path === `/api/sessions/${existing.id}/prompts`),
    );
    expect(prompt.body).toEqual({ text: PROMPT, attachmentIds: [uploadedAttachment.id] });
  });

  it('locks the draft while the first prompt is on its way, and gives it back on failure', async () => {
    let answer = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await renderApp({
      route: ROUTE,
      respond: async (request) => {
        if (request.method !== 'POST' || request.pathname !== HOME_PATH) return undefined;
        await held;
        return error(503, 'Service Unavailable', 'No sandbox can start right now');
      },
    });
    await sendFromHome(PROMPT);
    // Nothing the request does not carry can be changed meanwhile.
    await waitFor(() => messageBox()?.disabled);
    expect(named<HTMLButtonElement>('main button', 'Add tests')?.disabled).toBe(true);
    expect(named<HTMLButtonElement>('main button', 'Attach files')?.disabled).toBe(true);
    answer();
    await waitFor(() => hasText('The orchestrator did not start'));
    expect(messageBox()?.disabled).toBe(false);
    expect(messageBox()?.value).toBe(PROMPT);
    expect(named<HTMLButtonElement>('main button', 'Add tests')?.disabled).toBe(false);
    await waitFor(() => document.activeElement === messageBox());
  });

  it('keeps the home and its draft when a refresh fails', async () => {
    let failing = false;
    const app = await renderApp({
      route: ROUTE,
      respond: (request) =>
        failing && request.method === 'GET' && request.pathname === HOME_PATH
          ? error(503, 'Service Unavailable', 'The database is not reachable')
          : undefined,
    });
    typeInto(await waitFor(messageBox), PROMPT);
    failing = true;
    refocus();
    await waitFor(() => homeReads(app) >= 2);
    await settle();
    expect(hasText('could not be loaded')).toBe(false);
    expect(messageBox()?.value).toBe(PROMPT);
  });

  it('keeps the draft when a refresh finds the session its failed prompt created', async () => {
    let failPrompt = true;
    const app = await renderApp({
      route: ROUTE,
      respond: (request) =>
        failPrompt && request.method === 'POST' && request.pathname.endsWith('/prompts')
          ? error(500, 'Internal Server Error', 'The runner did not answer')
          : undefined,
    });
    await sendFromHome(PROMPT);
    await waitFor(() => hasText('your message was not sent'));
    // The next read of the home names the session the first send created.
    refocus();
    await waitFor(() => homeReads(app) >= 2);
    await settle();
    expect(hasText('What do you want to work on?')).toBe(true);
    expect(messageBox()?.value).toBe(PROMPT);

    failPrompt = false;
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => app.streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
  });

  it('shows the chat even when an older read of the home answers after the send', async () => {
    let reads = 0;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = await renderApp({
      route: ROUTE,
      respond: async (request) => {
        if (request.method !== 'GET' || request.pathname !== HOME_PATH) return undefined;
        reads += 1;
        // The focus refresh read the home before the session existed, and answers late.
        if (reads !== 2) return undefined;
        await held;
        return json(200, emptyHome);
      },
    });
    typeInto(await waitFor(messageBox), PROMPT);
    refocus();
    await waitFor(() => reads === 2);
    await sendFromHome(PROMPT);
    await waitFor(() => app.streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    release();
    await settle();
    await settle();
    expect(hasText('What do you want to work on?')).toBe(false);
  });

  it("sends nothing under settings other than the composer's, until the user accepts them", async () => {
    // Another tab created the orchestrator meanwhile, in Never ask.
    const existing = {
      ...startedHome,
      session: { ...startedHome.session!, approvalMode: 'auto_approve' as const },
    };
    const { requests, streams } = await renderApp({
      route: ROUTE,
      respond: (request) =>
        request.method === 'POST' && request.pathname === HOME_PATH
          ? json(200, existing)
          : undefined,
    });
    await sendFromHome(PROMPT);
    // The session is returned as it is: no prompt under a mode the composer did not show.
    await waitFor(() => hasText('not the settings shown'));
    expect(requests.some((request) => request.path.endsWith('/prompts'))).toBe(false);
    expect(messageBox()?.value).toBe(PROMPT);
    // The composer now shows the session's own settings; sending again accepts them.
    expect(named('main button', 'Approval mode: Never ask')).not.toBeNull();
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    expect(
      requests.filter((request) => request.path.endsWith('/prompts')).map((r) => r.body),
    ).toEqual([{ text: PROMPT }]);
  });

  it('keeps the draft when approval mode changes while waiting for the runner', async () => {
    vi.stubGlobal('XMLHttpRequest', UploadingXhr);
    const starting = sessionStreams()[STARTED_ORCHESTRATOR_ID]!.status;
    let checks = 0;
    const { requests, streams } = await renderApp({
      route: ROUTE,
      respond: (request) => {
        if (request.method === 'POST' && request.pathname === HOME_PATH) {
          return json(200, {
            ...startedHome,
            session: {
              ...startedHome.session!,
              driver: 'fake',
              model: null,
              effort: null,
              approvalMode: checks === 0 ? 'auto' : 'auto_approve',
            },
          });
        }
        if (request.method !== 'GET' || request.pathname !== `/api/sessions/${starting.id}`) {
          return undefined;
        }
        checks += 1;
        return json(200, {
          ...starting,
          driver: 'fake',
          model: null,
          effort: null,
          ...(checks === 1
            ? { approvalMode: 'auto' }
            : {
                approvalMode: 'auto_approve',
                status: 'ready',
                activity: 'idle',
                sandbox: { ...starting.sandbox!, status: 'running', runnerConnected: true },
              }),
        });
      },
    });

    await waitFor(() => named('main button', DEFAULT_AGENT_PILL));
    pickFile(new File(['115200 8N1'], 'capture-uart.txt', { type: 'text/plain' }));
    typeInto(await waitFor(messageBox), PROMPT);
    const send = named<HTMLButtonElement>('main button', 'Send')!;
    await waitFor(() => !send.disabled);
    click(send);

    await waitFor(() => checks >= 2);
    await settle();
    expect(requests.filter((request) => request.path.endsWith('/prompts'))).toEqual([]);
    await waitFor(() => named('main button', 'Approval mode: Never ask'));
    expect(messageBox()?.value).toBe(PROMPT);
    expect(hasText('capture-uart.txt')).toBe(true);
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    expect(
      requests
        .filter((request) => request.path.endsWith('/prompts'))
        .map((request) => request.body),
    ).toEqual([{ text: PROMPT, attachmentIds: [uploadedAttachment.id] }]);
  });

  it('sends the prompt again to the session it created when the prompt failed', async () => {
    let failPrompt = true;
    const { requests, streams } = await renderApp({
      route: ROUTE,
      respond: (request) =>
        failPrompt && request.method === 'POST' && request.pathname.endsWith('/prompts')
          ? error(500, 'Internal Server Error', 'The runner did not answer')
          : undefined,
    });
    await sendFromHome(PROMPT);
    await waitFor(() =>
      hasText('The orchestrator started, but your message was not sent: The runner did not answer'),
    );
    expect(hasText('What do you want to work on?')).toBe(true);
    expect(messageBox()?.value).toBe(PROMPT);

    failPrompt = false;
    click(named<HTMLButtonElement>('main button', 'Send')!);
    await waitFor(() => streams.some((stream) => stream.url.includes(STARTED_ORCHESTRATOR_ID)));
    // The second POST finds the session the first one created (200), and the prompt goes to it.
    expect(
      requests.filter((request) => request.method === 'POST').map((request) => request.path),
    ).toEqual([
      `${HOME_PATH}/open`,
      HOME_PATH,
      `/api/sessions/${STARTED_ORCHESTRATOR_ID}/prompts`,
      HOME_PATH,
      `/api/sessions/${STARTED_ORCHESTRATOR_ID}/prompts`,
    ]);
  });

  it('degrades to a message and a link to the project when the server has no orchestrator', async () => {
    const { requests } = await renderApp({ route: ROUTE, mock: { orchestrator: 'unavailable' } });
    await waitFor(() => hasText('No orchestrator on this server'));
    const link = named<HTMLAnchorElement>('main a', 'Open cctf-2');
    expect(link?.getAttribute('href')).toBe(`/projects/${project.id}`);
    expect(messageBox()).toBeNull();
    expect(requests.filter((request) => request.method !== 'GET')).toEqual([]);
    // The rest of the project still works: its row and its top bar.
    expect(named('nav button', 'Open orchestrator')).not.toBeNull();
    expect(topBarLink()?.getAttribute('aria-current')).toBe('page');
  });

  it('tells a project that does not exist', async () => {
    await renderApp({ route: `/projects/${fixtureId(5, 99)}/orchestrator` });
    await waitFor(() => hasText('This project does not exist'));
    expect(named('main a', 'Back to home')?.getAttribute('href')).toBe('/');
  });

  it('reports a failing server and loads the home on retry', async () => {
    let failing = true;
    await renderApp({
      route: ROUTE,
      respond: (request) =>
        failing && request.pathname === HOME_PATH
          ? error(500, 'Internal Server Error', 'The database is not reachable')
          : undefined,
    });
    await waitFor(() => hasText('The orchestrator could not be loaded'));
    expect(hasText('The database is not reachable')).toBe(true);
    failing = false;
    click(named<HTMLButtonElement>('main button', 'Retry')!);
    await waitFor(() => hasText('What do you want to work on?'));
  });

  it('shows no composer before the project, whose orchestrator agent it starts with, is read', async () => {
    let failing = true;
    await renderApp({
      route: ROUTE,
      respond: (request) =>
        failing && request.method === 'GET' && request.pathname === `/api/projects/${project.id}`
          ? error(500, 'Internal Server Error', 'The database is not reachable')
          : undefined,
    });
    await waitFor(() => hasText('The orchestrator could not be loaded'));
    expect(hasText('The database is not reachable')).toBe(true);
    expect(messageBox()).toBeNull();
    failing = false;
    click(named<HTMLButtonElement>('main button', 'Retry')!);
    await waitFor(() => named('main button', DEFAULT_AGENT_PILL));
  });
});

describe('entry points', () => {
  it("opens the orchestrator from its project's row", async () => {
    const { router } = await renderApp({ route: '/' });
    click(await waitFor(() => named<HTMLButtonElement>('nav button', 'Open orchestrator')));
    await waitFor(() => router.state.location.pathname === ROUTE);
    await waitFor(() => hasText('What do you want to work on?'));
  });

  it('links the top bar to the orchestrator, with the violet dot while it works', async () => {
    let idle = false;
    const app = await renderApp({
      route: `/projects/${project.id}/board`,
      mock: { orchestrator: 'active' },
      respond: (request) =>
        idle && request.pathname === HOME_PATH
          ? json(200, {
              ...activeHome,
              session: { ...orchestratorSummary(), activity: 'idle', status: 'ready' },
            })
          : undefined,
    });
    // On the board: the text button, active, not the current page.
    const link = await waitFor(() => topBarLink());
    await waitFor(() => link.getAttribute('aria-label') === 'Orchestrator, active');
    expect(link.textContent).toBe('Orchestrator');
    expect(link.getAttribute('aria-current')).toBeNull();
    expect(named('nav button', 'Open orchestrator, active')).not.toBeNull();

    // The orchestrator goes idle: no more dot.
    idle = true;
    await act(async () => {
      await app.router.options.context.queryClient.invalidateQueries({
        queryKey: orchestratorHomeQuery(project.id).queryKey,
      });
    });
    await waitFor(() => topBarLink()?.getAttribute('aria-label') === 'Orchestrator');
    expect(named('nav button', 'Open orchestrator')).not.toBeNull();
  });

  it("marks the orchestrator's own page in the top bar", async () => {
    const app = await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    await waitFor(() => hasText('Spawned 3 agents'));
    const link = await waitFor(() => topBarLink());
    expect(link.getAttribute('aria-current')).toBe('page');
    // Icon only there: the tab says "Orchestrator".
    expect(link.textContent).toBe('');
    expect(link.getAttribute('aria-label')).toBe('Orchestrator, active');
    const stream = app.streams.find((entry) => entry.url.includes(ORCHESTRATOR_SESSION_ID));
    stream?.send('status', { ...orchestratorSession.detail, activity: 'idle', status: 'ready' });
    await waitFor(() => link.getAttribute('aria-label') === 'Orchestrator');
  });

  it("links a worker's top bar to its project's orchestrator, and no other session's", async () => {
    await renderApp({ route: `/sessions/${workerBySlug('elf-run').summary.id}` });
    await waitFor(() => topBarLink());
    cleanup();
    await renderApp({ route: `/sessions/${workerBySlug('challenge-list').summary.id}` });
    await waitFor(() => hasText('Liste des challenges', document.querySelector('header')!));
    await settle();
    expect(document.querySelector('header a[href$="/orchestrator"]')).toBeNull();
  });

  it('leaves the phone top bar to the drawer', async () => {
    await renderApp({ route: `/sessions/${workerBySlug('elf-run').summary.id}`, mobile: true });
    await waitFor(() => named('header a', 'Back to sessions'));
    await settle();
    expect(topBarLink()).toBeNull();
  });
});

describe('orchestrator chat', () => {
  it('lists its workers and their latest reports on demand', async () => {
    await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    await waitFor(() => named('button', 'Workers') !== null);
    click(named('button', 'Workers')!);
    const dialog = () => document.querySelector('[role="dialog"]');
    await waitFor(() => dialog()?.textContent.includes('Workspace prepared') === true);
    expect(dialog()?.querySelector('a')?.getAttribute('href')).toBe(
      `/sessions/${workerBySlug('elf-run').summary.id}`,
    );
    expect(dialog()?.textContent).toContain('Checkpoint');
  });
  it('keeps one event stream open with the sidebar, spawned workers and tool labels visible', async () => {
    const app = await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    await waitFor(() => hasText('Awaiting review'));
    const groups = Array.from(
      document.querySelectorAll<HTMLButtonElement>('main button[aria-expanded]'),
    ).filter((button) => button.textContent === 'Ran 3 tool calls');
    click(groups.at(-1)!);
    await waitFor(() => hasText('Created worker OSINT multi'));
    expect(
      [...app.streams, ...app.projectStreams]
        .filter((stream) => !stream.closed())
        .map((stream) => stream.url),
    ).toEqual([`/api/sessions/${ORCHESTRATOR_SESSION_ID}/stream`]);
  });

  it('keeps the stopped conversation and restarts it from the same chat', async () => {
    const app = await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    await waitFor(() => hasText('Spawned 3 agents'));
    const stream = app.streams.find((entry) => entry.url.includes(ORCHESTRATOR_SESSION_ID));
    expect(stream).toBeDefined();
    act(() => {
      stream?.send('status', {
        ...orchestratorSession.detail,
        status: 'stopped',
        activity: 'stopped',
      });
      stream?.send('session-event', {
        seq: orchestratorSession.detail.lastSeq + 1,
        ts: orchestratorSession.detail.updatedAt,
        type: 'session.stopped',
        payload: { reason: 'user' },
      });
    });
    const restart = await waitFor(() => named<HTMLButtonElement>('header button', 'Restart'));
    expect(hasText('Spawned 3 agents')).toBe(true);
    expect(stream?.closed()).toBe(false);
    click(restart);
    await waitFor(() => ensureBodies(app).length === 1);
    expect(ensureBodies(app)).toEqual([{ sessionId: ORCHESTRATOR_SESSION_ID }]);
    expect(app.router.state.location.pathname).toBe(ROUTE);
  });

  it('clears only after confirmation and switches to the fresh conversation', async () => {
    const cleared = {
      ...startedHome,
      session: {
        ...startedHome.session!,
        sandboxId: null,
        status: 'stopped',
        activity: 'stopped',
        lastSeq: 0,
      },
    };
    let replaced = false;
    const app = await renderApp({
      route: ROUTE,
      mock: { orchestrator: 'active' },
      respond: (request) => {
        if (request.pathname === `${HOME_PATH}/clear`) {
          replaced = true;
          return json(200, cleared);
        }
        if (request.pathname === `${HOME_PATH}/archive`) {
          return json(200, [
            { sessionId: ORCHESTRATOR_SESSION_ID, archivedAt: '2026-12-13T10:00:00Z' },
          ]);
        }
        return replaced && request.pathname === HOME_PATH ? json(200, cleared) : undefined;
      },
    });
    const clearRequests = () =>
      app.requests.filter((request) => request.path === `${HOME_PATH}/clear`);
    click(await waitFor(() => named<HTMLButtonElement>('header button', 'Clear')));
    click(await waitFor(() => named<HTMLButtonElement>('[role="dialog"] button', 'Cancel')));
    expect(clearRequests()).toEqual([]);
    click(await waitFor(() => named<HTMLButtonElement>('header button', 'Clear')));
    click(
      await waitFor(() => named<HTMLButtonElement>('[role="dialog"] button', 'Clear conversation')),
    );
    await waitFor(() => clearRequests().length === 1);
    await waitFor(() => hasText('What do you want to work on?'));
    expect(clearRequests().map((request) => request.body)).toEqual([
      { sessionId: ORCHESTRATOR_SESSION_ID },
    ]);
    expect(hasText('Spawned 3 agents')).toBe(false);
    click(await waitFor(() => named<HTMLButtonElement>('header button', 'History')));
    await waitFor(() =>
      document.querySelector(`[role="dialog"] a[href="/sessions/${ORCHESTRATOR_SESSION_ID}"]`),
    );
  });

  it('shows the new conversation when another tab clears the current one', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let cleared = false;
    const app = await renderApp({
      route: ROUTE,
      mock: { orchestrator: 'active' },
      respond: (request) =>
        cleared && request.method === 'GET' && request.pathname === HOME_PATH
          ? json(200, {
              ...startedHome,
              session: {
                ...startedHome.session!,
                sandboxId: null,
                status: 'stopped',
                activity: 'stopped',
                lastSeq: 0,
              },
            })
          : undefined,
    });
    await waitFor(() => hasText('Spawned 3 agents'));
    const reads = homeReads(app);
    cleared = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCOPE_SESSIONS_REFRESH_MS);
    });
    await waitFor(() => hasText('What do you want to work on?'));
    expect(homeReads(app)).toBeGreaterThan(reads);
  });

  it('asks again about a worker that came back and left while its group was folded', async () => {
    const giftWrap = workerBySlug('gift-wrap').summary;
    let deleted = false;
    const app = await renderApp({
      route: ROUTE,
      mock: { orchestrator: 'active' },
      respond: (request) =>
        deleted && request.pathname === `/api/sessions/${giftWrap.id}`
          ? error(404, 'Not Found', 'Session not found')
          : undefined,
    });
    const row = (): string | undefined =>
      rowTexts(spawnLists()[0]).find((text) => text.includes('(gift-wrap)'));
    await waitFor(() => row()?.endsWith('Archived'));
    const header = Array.from(
      document.querySelectorAll<HTMLButtonElement>('main button[aria-expanded]'),
    ).find((button) => button.textContent === 'Spawned 4 agents')!;
    click(header);
    updateProjectSessions(app, (sessions) => [{ ...giftWrap, archivedAt: null }, ...sessions]);
    await settle();
    deleted = true;
    updateProjectSessions(app, (sessions) =>
      sessions.filter((session) => session.id !== giftWrap.id),
    );
    await settle();
    click(header);
    await waitFor(() => row()?.endsWith('Removed'));
  });

  it('asks again about a worker that comes back to the scoped list and leaves it again', async () => {
    const giftWrap = workerBySlug('gift-wrap').summary;
    let deleted = false;
    const app = await renderApp({
      route: ROUTE,
      mock: { orchestrator: 'active' },
      respond: (request) =>
        deleted && request.pathname === `/api/sessions/${giftWrap.id}`
          ? error(404, 'Not Found', 'Session not found')
          : undefined,
    });
    const row = (): string | undefined =>
      rowTexts(spawnLists()[0]).find((text) => text.includes('(gift-wrap)'));
    await waitFor(() => row()?.endsWith('Archived'));
    updateProjectSessions(app, (sessions) => [{ ...giftWrap, archivedAt: null }, ...sessions]);
    await waitFor(() => row()?.endsWith('Idle'));
    // Then deleted: it leaves the stream again, and this absence gets its own lookup.
    deleted = true;
    updateProjectSessions(app, (sessions) =>
      sessions.filter((session) => session.id !== giftWrap.id),
    );
    await waitFor(() => row()?.endsWith('Removed'));
    const lookups = app.requests.filter(
      (request) => request.path === `/api/sessions/${giftWrap.id}`,
    );
    expect(lookups).toHaveLength(2);
  });

  it('draws the spawned agents and refreshes their state from the scoped list', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const elfRun = workerBySlug('elf-run').summary;
    const sessions = projectSnapshot(project.id)!.sessions;
    let needsInput = false;
    await renderApp({
      route: ROUTE,
      mock: { orchestrator: 'active' },
      respond: (request) =>
        needsInput &&
        request.method === 'GET' &&
        request.pathname === '/api/sessions' &&
        request.searchParams.get('projectId') === project.id
          ? json(
              200,
              sessions.map((session) =>
                session.id === elfRun.id
                  ? { ...session, status: 'waiting_permission', activity: 'needs_input' }
                  : session,
              ),
            )
          : undefined,
    });
    await waitFor(() => hasText('Awaiting review'));
    const latest = spawnLists()[1];
    expect(rowTexts(latest)).toEqual([
      "OSINT multi : traînées d'étoiles, durée et latitude (star-trails)Awaiting review",
      'Forensics medium : reflet dans la boule de Noël (christmas-bauble)Approved',
      "OSINT easy : footing de l'elfe en GPX (elf-run)WorkingCheckpointWorkspace prepared and the focused checks pass.",
    ]);
    const links = Array.from(latest?.querySelectorAll('a') ?? [], (a) => a.getAttribute('href'));
    expect(links.at(-1)).toBe(`/sessions/${elfRun.id}`);

    needsInput = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCOPE_SESSIONS_REFRESH_MS);
    });
    await waitFor(() => rowTexts(spawnLists()[1]).at(-1)?.includes('Needs your input'));
  });

  it('shows the workers missing from the scoped list, asking the server once', async () => {
    const app = await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    await waitFor(() => hasText('Removed'));
    const first = spawnLists()[0];
    await waitFor(() => hasText('Failed', first));
    expect(rowTexts(first)).toEqual([
      'IoT easy : port de debug UART (toy-debug-port)Needs your input',
      'Crypto easy : papier cadeau XOR (gift-wrap)Archived',
      "Crypto easy : calendrier de l'Avent chiffré (advent-cipher)Removed",
      // Its runner refused the first prompt: a failed start, in red.
      'Crypto medium : coffre-fort du traîneau (sleigh-vault)Failed',
    ]);
    // A removed worker has no session to open.
    const rows = Array.from(first?.querySelectorAll('li') ?? []);
    expect(rows.map((row) => row.querySelector('a') !== null)).toEqual([true, true, false, true]);
    expect(rows[3]?.querySelector('span.text-red')?.textContent).toBe('Failed');
    // The block stays in sight while its turn is folded under "Worked for".
    const turn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('main button[aria-expanded]'),
    ).find((button) => button.textContent.startsWith('Worked for 31s'));
    expect(turn?.getAttribute('aria-expanded')).toBe('false');

    const elfRun = workerBySlug('elf-run').summary;
    updateProjectSessions(app, (sessions) =>
      sessions.map((session) =>
        session.id === elfRun.id ? { ...session, activity: 'idle', status: 'ready' } : session,
      ),
    );
    await settle();
    const lookups = app.requests.filter(
      (request) =>
        request.path === `/api/sessions/${REMOVED_WORKER_ID}` ||
        request.path === `/api/sessions/${FAILED_WORKER_ID}` ||
        request.path === `/api/sessions/${workerBySlug('gift-wrap').summary.id}`,
    );
    expect(lookups).toHaveLength(3);
  });

  it('asks about no listed worker while the project of the orchestrator is unknown', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixtures = sessionStreams();
    const own = fixtures[ORCHESTRATOR_SESSION_ID]!;
    const app = await renderApp({
      route: ROUTE,
      mock: { orchestrator: 'active' },
      // The chat draws its rows before the session's project is known.
      streams: {
        ...fixtures,
        [ORCHESTRATOR_SESSION_ID]: { ...own, status: { ...own.status, projectId: null } },
      },
      respond: async (request) => {
        if (request.pathname === `/api/sessions/${ORCHESTRATOR_SESSION_ID}`) await held;
        return undefined;
      },
    });
    await waitFor(() => spawnLists().length === 2);
    await settle();
    release();
    await waitFor(() => hasText('Awaiting review'));
    await waitFor(() => hasText('Removed'));
    const listed = ['toy-debug-port', 'star-trails', 'christmas-bauble', 'elf-run'].map(
      (slug) => `/api/sessions/${workerBySlug(slug).summary.id}`,
    );
    expect(app.requests.filter((request) => listed.includes(request.path))).toEqual([]);
  });

  it('folds a group to its header and opens it again', async () => {
    await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    await waitFor(() => hasText('Awaiting review'));
    const headers = Array.from(
      document.querySelectorAll<HTMLButtonElement>('main button[aria-expanded]'),
    ).filter((button) => button.textContent === 'Spawned 3 agents');
    const header = headers.at(-1)!;
    const list = document.getElementById(header.getAttribute('aria-controls')!) as HTMLUListElement;
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(rowTexts(list)).toHaveLength(3);
    click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(list.hidden).toBe(true);
    expect(rowTexts(list)).toEqual([]);
    click(header);
    await waitFor(() => rowTexts(list).length === 3);
  });

  it('labels its tool calls, never with their raw names', async () => {
    await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    await waitFor(() => hasText('Listed workers'));
    const groups = Array.from(
      document.querySelectorAll<HTMLButtonElement>('main button[aria-expanded]'),
    ).filter((button) => button.textContent === 'Ran 3 tool calls');
    click(groups.at(-1)!);
    await waitFor(() =>
      hasText("Created worker OSINT multi : traînées d'étoiles, durée et latitude (star-trails)"),
    );
    expect(document.querySelector('main')?.textContent).not.toContain('mcp__');
  });

  it('says when a worker failed to start, linking to it', async () => {
    await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    const line = await waitFor(() =>
      named<HTMLAnchorElement>(
        'main a',
        'Crypto medium : coffre-fort du traîneau (sleigh-vault) failed',
      ),
    );
    expect(line.getAttribute('href')).toBe(`/sessions/${FAILED_WORKER_ID}`);
  });

  it('links the line of a waiting worker to it', async () => {
    await renderApp({ route: ROUTE, mock: { orchestrator: 'active' } });
    const line = await waitFor(() =>
      named<HTMLAnchorElement>(
        'main a',
        'IoT easy : port de debug UART (toy-debug-port) needs your input',
      ),
    );
    expect(line.getAttribute('href')).toBe(
      `/sessions/${workerBySlug('toy-debug-port').summary.id}`,
    );
    // A notice of the server, not the user's bubble.
    expect(line.closest('li')?.textContent).not.toContain('You:');
  });
});

describe("the orchestrator's messages in a worker's chat", () => {
  /** Restores the layout getters a test replaced. */
  let restore = (): void => undefined;

  afterEach(() => {
    restore();
  });

  /**
   * Gives elements a height (jsdom has no layout): a long text overflows the
   * folded height of a message.
   */
  function stubHeights(): void {
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const client = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.textContent.length > 300 ? 240 : 48;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 96,
    });
    restore = () => {
      if (scroll !== undefined)
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scroll);
      if (client !== undefined)
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', client);
      restore = () => undefined;
    };
  }

  /**
   * The orchestrator's messages on the page.
   *
   * @returns The blocks.
   */
  function messages(): HTMLElement[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>('article[aria-label="Message from the orchestrator"]'),
    );
  }

  it('shows the orchestrator as their author, linking to its chat, never as the user', async () => {
    await renderApp({ route: `/sessions/${MESSAGED_WORKER_ID}` });
    await waitFor(() => messages().length === 2);
    for (const message of messages()) {
      const author = message.querySelector('a');
      expect(author?.textContent).toBe('Orchestrator');
      expect(author?.getAttribute('href')).toBe(`/sessions/${ORCHESTRATOR_SESSION_ID}`);
      expect(message.querySelector('time')?.getAttribute('datetime')).not.toBeNull();
    }
    expect(messages()[0]?.textContent).toContain('Orchestrator Crée le challenge OSINT multi');
    // No bubble of the user in this chat: every prompt came from the orchestrator.
    expect(hasText('You:', document.querySelector('main')!)).toBe(false);
  });

  it('folds a long message under "Show more"', async () => {
    stubHeights();
    await renderApp({ route: `/sessions/${MESSAGED_WORKER_ID}` });
    await waitFor(() => messages().length === 2);
    const [short, long] = messages();
    expect(short?.querySelector('button[aria-controls]')).toBeNull();
    const more = await waitFor(() =>
      long?.querySelector<HTMLButtonElement>('button[aria-controls]'),
    );
    expect(more.textContent).toBe('Show more');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    const body = document.getElementById(more.getAttribute('aria-controls')!)!;
    expect(body.style.maxHeight).toBe('96px');
    click(more);
    expect(more.textContent).toBe('Show less');
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(body.style.maxHeight).toBe('');
  });

  it('heads the message with the author and the time on phones', async () => {
    stubHeights();
    await renderApp({ route: `/sessions/${MESSAGED_WORKER_ID}`, mobile: true });
    await waitFor(() => messages().length === 2);
    const long = messages()[1]!;
    const head = long.firstElementChild;
    expect(head?.querySelector('a')?.textContent).toBe('Orchestrator');
    expect(head?.querySelector('time')).not.toBeNull();
    // The text starts below the head, folded to three lines.
    expect(head?.textContent).not.toContain("L'utilisateur");
    const body = document.getElementById(
      long.querySelector('button[aria-controls]')!.getAttribute('aria-controls')!,
    )!;
    expect(body.style.maxHeight).toBe('72px');
  });
});
