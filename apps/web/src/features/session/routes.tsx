import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { HomePage } from './HomePage';

/** `/`: the home page (empty state on desktop, session list on phones). */
export const homeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/',
  component: HomePage,
});

/**
 * `/sessions/$sessionId`: the live session page, in a chunk of its own. Its
 * child routes name the document shown in the center pane in place of the
 * conversation; the page stays mounted (stream, composer draft) while they
 * change.
 */
const sessionPageRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/sessions/$sessionId',
  component: lazyRouteComponent(() => import('./SessionRouteView'), 'SessionRouteView'),
});

/** Search of a file document: the one-based line to show, from a `path:line` link. */
export interface FileDocumentSearch {
  /** Line to scroll to and mark. */
  line?: number;
}

/**
 * `/sessions/$sessionId/files/$`: a workspace file in the center pane (the
 * splat is its workspace path, `?line=` an optional line).
 */
export const fileDocumentRoute = createRoute({
  getParentRoute: () => sessionPageRoute,
  path: 'files/$',
  validateSearch: (search: Record<string, unknown>): FileDocumentSearch => {
    const line = Number(search['line']);
    return Number.isInteger(line) && line > 0 ? { line } : {};
  },
});

/**
 * `/sessions/$sessionId/changes/$`: the workspace's changes in the center
 * pane (a turn's "Review"), opened on one file when the splat is its
 * workspace path.
 */
export const diffDocumentRoute = createRoute({
  getParentRoute: () => sessionPageRoute,
  path: 'changes/$',
});

/** `/sessions/$sessionId/pull/$number`: the session's pull request in the center pane. */
export const pullDocumentRoute = createRoute({
  getParentRoute: () => sessionPageRoute,
  path: 'pull/$number',
});

/**
 * `/sessions/$sessionId/issues/$ref`: the issue the session was started
 * from, in the center pane (`ref` is its key without a leading `#`).
 */
export const issueDocumentRoute = createRoute({
  getParentRoute: () => sessionPageRoute,
  path: 'issues/$ref',
});

/** The session page with its document routes. */
export const sessionRoute = sessionPageRoute.addChildren([
  fileDocumentRoute,
  diffDocumentRoute,
  pullDocumentRoute,
  issueDocumentRoute,
]);
