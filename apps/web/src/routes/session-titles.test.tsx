// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '../../test/dom';
import { sessionDetail, workerBySlug } from '../../test/fixtures/v2';
import { SessionHeader } from '../components/SessionHeader';
import { SessionRow } from './session-list';

/**
 * Renders a tree inside a router and a query client, as the app does.
 *
 * @param ui - The tree.
 */
async function renderInApp(ui: ReactNode): Promise<void> {
  const rootRoute = createRootRoute({ component: () => ui });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await act(async () => {
    await router.load();
  });
}

afterEach(cleanup);

describe('session titles in the current screens', () => {
  const elfRun = workerBySlug('elf-run');
  const plainChat = workerBySlug('challenge-list');

  it('shows the title in the session list, and the name when there is no title', async () => {
    await renderInApp(
      <ul>
        <SessionRow session={elfRun.summary} now={Date.now()} />
        <SessionRow session={plainChat.summary} now={Date.now()} />
      </ul>,
    );
    const rows = Array.from(document.querySelectorAll('li a')).map((row) => row.textContent);
    expect(rows[0]).toContain("OSINT easy : footing de l'elfe en GPX (elf-run)");
    expect(rows[1]).toContain('Liste des challenges');
  });

  it('shows the title in the session header', async () => {
    await renderInApp(
      <SessionHeader
        sessionId={elfRun.summary.id}
        session={sessionDetail(elfRun)}
        status={elfRun.summary.status}
        terminal={null}
        streamState="live"
      />,
    );
    expect(document.querySelector('h1')?.textContent).toBe(elfRun.title);
  });
});
