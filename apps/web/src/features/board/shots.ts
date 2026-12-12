import type { ShotGroup } from '../../../scripts/shots';
import { emptyProject, statesProject } from '../../../test/fixtures/v2/board/data.ts';
import { project } from '../../../test/fixtures/v2/shared/project.ts';

/**
 * Route of a project's board.
 *
 * @param projectId - Project id.
 * @returns The path.
 */
function boardRoute(projectId: string): string {
  return `/projects/${projectId}/board`;
}

export default [
  {
    order: 90,
    shots: [
      // Board: cctf-2, a search, the empty board, every card state; phone tabs.
      {
        name: 'board',
        mockup: 'V2Board.html',
        route: boardRoute(project.id),
        viewports: ['desktop'],
        fullPage: false,
      },
      {
        name: 'board-search',
        mockup: 'V2Board.html',
        route: boardRoute(project.id),
        viewports: ['desktop'],
        fullPage: false,
        fills: [['input[aria-label="Search through board"]', 'iot']],
      },
      {
        name: 'board-empty',
        mockup: 'V2BoardCards.html',
        route: boardRoute(emptyProject.id),
        fullPage: false,
      },
      {
        name: 'board-states',
        mockup: 'V2BoardCards.html',
        route: boardRoute(statesProject.id),
        viewports: ['desktop'],
        fullPage: false,
      },
      {
        name: 'mobile-board',
        mockup: 'V2MobileBoard.html',
        route: boardRoute(project.id),
        viewports: ['mobile'],
        fullPage: false,
      },
      {
        name: 'mobile-board-review',
        route: boardRoute(project.id),
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['[role="tab"]:has-text("In review")'],
      },
    ],
  },
] satisfies readonly ShotGroup[];
