// @vitest-environment jsdom
import { createRoute } from '@tanstack/react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { project } from '../../../test/fixtures/v2';
import { shellRoutes } from '../../app/registry';
import { shellRoute } from '../../app/shell-route';
import { PROJECT_BOARD_PATH, PROJECT_ORCHESTRATOR_PATH } from './paths';

/*
 * The board and the orchestrator chat are other features' pages. This file
 * registers stand-ins at their paths, as those features will (vitest runs
 * each test file in its own module graph, so other files keep the app's
 * routes as they are).
 */

const boardRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: PROJECT_BOARD_PATH,
  component: () => <main>Board page</main>,
});

const orchestratorRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: PROJECT_ORCHESTRATOR_PATH,
  component: () => <main>Orchestrator page</main>,
});

shellRoute.addChildren([...shellRoutes, boardRoute, orchestratorRoute]);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('project pages of other features', () => {
  it('opens the board from /projects/:projectId once the board route exists', async () => {
    const { router } = await renderApp({ route: `/projects/${project.id}` });
    await waitFor(() => router.state.location.pathname === `/projects/${project.id}/board`);
    await waitFor(() => hasText('Board page'));
    // The project stays selected in the sidebar on its board.
    const link = named<HTMLAnchorElement>('nav a', 'cctf-2');
    expect(link?.getAttribute('aria-current')).toBe('page');
  });

  it('shows the orchestrator button once the orchestrator route exists', async () => {
    const { router } = await renderApp({ route: '/' });
    const button = await waitFor(() => named<HTMLButtonElement>('nav button', 'Open orchestrator'));
    click(button);
    await waitFor(() => router.state.location.pathname === `/projects/${project.id}/orchestrator`);
    await waitFor(() => hasText('Orchestrator page'));
  });
});
