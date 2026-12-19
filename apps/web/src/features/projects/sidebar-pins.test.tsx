// @vitest-environment jsdom
import { ProjectSchema, sessionDisplayTitle, type Pin } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it } from 'vitest';
import { named, renderApp, waitFor } from '../../../test/app';
import { cleanup, click, focused, press } from '../../../test/dom';
import {
  FIXTURE_NOW,
  fixtureId,
  projectRecord,
  workerBySlug,
  workers,
} from '../../../test/fixtures/v2';
import { error, json, noContent } from '../../../test/fixtures/v2/responses';

const currentProject = projectRecord();
const earlierProject = ProjectSchema.parse({
  ...currentProject,
  id: fixtureId(88, 1),
  name: 'A project',
});
const worker = workerBySlug('santa-badge').summary;
const workerTitle = sessionDisplayTitle(worker);
const menuTrigger = 'button[aria-label="cctf-2 actions"]';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function menuItem(label: string): Promise<HTMLButtonElement> {
  return waitFor(() =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (entry) => entry.textContent === label,
    ),
  );
}

function projectOrder() {
  const links = [...document.querySelectorAll<HTMLAnchorElement>('nav a[href^="/projects/"]')];
  return links
    .filter((link) => /^\/projects\/[a-f0-9-]{36}$/.test(link.pathname))
    .map((link) => link.pathname.split('/').at(-1));
}

function actions(name: string) {
  return named<HTMLButtonElement>('nav button', `${name} actions`);
}

it('pins a project in its menu and carries the order into the collapsed rail', async () => {
  const app = await renderApp({
    route: '/',
    respond: (request) =>
      request.pathname === '/api/projects'
        ? json(200, [earlierProject, currentProject])
        : undefined,
  });
  const trigger = await waitFor(() => actions(currentProject.name));
  expect(projectOrder()).toEqual([earlierProject.id, currentProject.id]);
  click(trigger);
  click(await menuItem('Pin project'));
  await waitFor(() => projectOrder()[0] === currentProject.id);
  await waitFor(() =>
    app.requests.some(
      ({ method, path }) => method === 'PUT' && path === `/api/pins/project/${currentProject.id}`,
    ),
  );
  click(await waitFor(() => named<HTMLButtonElement>('button', 'Hide sidebar')));
  await waitFor(() => named('nav a', currentProject.name));
  expect(projectOrder()).toEqual([currentProject.id, earlierProject.id]);
});

it('rolls back a failed optimistic session pin and returns focus to the menu', async () => {
  let rejectPin: (() => void) | undefined;
  const response = new Promise<void>((resolve) => {
    rejectPin = resolve;
  });
  try {
    await renderApp({
      route: `/projects/${currentProject.id}`,
      respond: async ({ method, pathname }) => {
        if (method !== 'PUT' || pathname !== `/api/pins/session/${worker.id}`) return undefined;
        await response;
        return error(403, 'Forbidden', 'Pin refused');
      },
    });
    const trigger = await waitFor(() => actions(workerTitle));
    trigger.focus();
    press(trigger, 'ArrowDown');
    press(await menuItem('Pin session'), 'Enter');
    const link = await waitFor(() =>
      document.querySelector<HTMLAnchorElement>(`nav a[href="/sessions/${worker.id}"]`),
    );
    await waitFor(() => link.textContent.includes(', pinned'));
    rejectPin?.();
    await waitFor(() =>
      document.querySelector('[role="alert"]')?.textContent.includes('Pin refused'),
    );
    expect(link.textContent).not.toContain(', pinned');
    await waitFor(() => focused() === trigger);
  } finally {
    rejectPin?.();
  }
});

it('shows all pinned sessions above the cap and lets a phone unpin from its menu', async () => {
  const sidebarPins: Pin[] = workers.map(({ summary }) => ({
    kind: 'session',
    id: summary.id,
    pinnedAt: FIXTURE_NOW,
    position: null,
  }));
  const app = await renderApp({
    route: `/projects/${currentProject.id}`,
    mobile: true,
    mock: { sidebarPins },
  });
  click(await waitFor(() => named<HTMLButtonElement>('button', 'Open navigation')));
  await waitFor(
    () =>
      document.querySelectorAll('[role="dialog"] nav a[href^="/sessions/"]').length >=
      workers.length,
  );
  const trigger = await waitFor(() =>
    named<HTMLButtonElement>('[role="dialog"] button', `${workerTitle} actions`),
  );
  click(trigger);
  click(await menuItem('Unpin session'));
  await waitFor(() =>
    app.requests.some(
      ({ method, path }) => method === 'DELETE' && path === `/api/pins/session/${worker.id}`,
    ),
  );
});

it('moves a pinned project with the keyboard and leaves unpinned projects in place', async () => {
  const third = ProjectSchema.parse({ ...currentProject, id: fixtureId(88, 2), name: 'B project' });
  const sidebarPins: Pin[] = [earlierProject, currentProject].map(({ id }) => ({
    kind: 'project',
    id,
    pinnedAt: FIXTURE_NOW,
    position: null,
  }));
  const app = await renderApp({
    route: '/',
    mock: { sidebarPins },
    respond: ({ pathname, method }) => {
      if (pathname === '/api/projects') return json(200, [earlierProject, third, currentProject]);
      if (pathname === '/api/pins/order' && method === 'PATCH') return noContent();
      return undefined;
    },
  });
  const trigger = await waitFor(() => document.querySelector<HTMLButtonElement>(menuTrigger));
  await waitFor(() => projectOrder()[1] === currentProject.id);
  trigger.focus();
  press(trigger, 'ArrowDown');
  const move = await menuItem('Move up');
  move.focus();
  press(move, 'Enter');
  await waitFor(() =>
    app.requests.some(({ method, path }) => method === 'PATCH' && path === '/api/pins/order'),
  );
  expect(app.requests.find(({ path }) => path === '/api/pins/order')?.body).toEqual({
    kind: 'project',
    ids: [currentProject.id, earlierProject.id],
  });
  await waitFor(() => projectOrder()[0] === currentProject.id);
  expect(projectOrder()).toEqual([currentProject.id, earlierProject.id, third.id]);
});

it('drags pinned sessions within their list and ignores unpinned drop targets', async () => {
  const first = workerBySlug('star-trails').summary;
  const second = worker;
  const unpinned = workerBySlug('sleigh-bus').summary;
  const sidebarPins: Pin[] = [first, second].map(({ id }, position) => ({
    kind: 'session',
    id,
    pinnedAt: FIXTURE_NOW,
    position,
  }));
  const app = await renderApp({ route: `/projects/${currentProject.id}`, mock: { sidebarPins } });
  const sessionLink = (id: string) =>
    waitFor(() => document.querySelector<HTMLAnchorElement>(`nav a[href="/sessions/${id}"]`));
  const source = await sessionLink(second.id);
  const target = await sessionLink(first.id);
  const other = await sessionLink(unpinned.id);
  const data = new Map<string, string>();
  const transfer = {
    get types() {
      return [...data.keys()];
    },
    setData(type: string, value: string) {
      data.set(type, value);
    },
    getData(type: string) {
      return data.get(type) ?? '';
    },
  };
  const drag = (element: HTMLElement, type: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: transfer });
    act(() => {
      element.dispatchEvent(event);
    });
  };
  expect(source.draggable).toBe(true);
  drag(source, 'dragstart');
  drag(other, 'drop');
  expect(app.requests.some(({ path }) => path === '/api/pins/order')).toBe(false);
  drag(target, 'drop');
  await waitFor(() => app.requests.some(({ path }) => path === '/api/pins/order'));
  expect(app.requests.find(({ path }) => path === '/api/pins/order')?.body).toEqual({
    kind: 'session',
    projectId: currentProject.id,
    ids: [second.id, first.id],
  });
});
