import type { MockApiOptions, MockRequest, MockResponse, MockRoute } from './contracts.ts';
import { fixtureContributions } from './discovery.ts';
import { error, noRoute } from './responses.ts';

const routes = fixtureContributions.flatMap((feature) => feature.routes ?? []);

/**
 * Finds a handler and its path captures, preferring method-specific routes.
 *
 * @param request - The request.
 * @param publicRoute - Whether to search the routes accessible while logged out.
 * @returns The matching route and captures, if any.
 */
function findRoute(request: MockRequest, publicRoute: boolean) {
  let fallback: { route: MockRoute; match: readonly string[] } | undefined;
  for (const route of routes) {
    if ((route.public === true) !== publicRoute) continue;
    if (route.method !== undefined && route.method !== request.method) continue;
    const match =
      typeof route.path === 'string'
        ? route.path === request.pathname
          ? []
          : null
        : route.path.exec(request.pathname);
    if (match === null) continue;
    if (route.method !== undefined) return { route, match };
    fallback ??= { route, match };
  }
  return fallback;
}

/**
 * Answers a REST request from the discovered fixtures. Mutation handlers
 * return the fixture response without persisting changes.
 *
 * @param request - Method, path and query.
 * @param options - Mock scenario state.
 * @returns The response.
 */
export function mockApiResponse(request: MockRequest, options: MockApiOptions): MockResponse {
  let found = findRoute(request, true);
  if (found === undefined) {
    if (!options.authenticated) return error(401, 'Unauthorized', 'Not logged in');
    found = findRoute(request, false);
  }
  return found === undefined
    ? noRoute(request)
    : found.route.respond(request, options, found.match);
}

/**
 * Applies registered state changes after the test app receives a response.
 *
 * @param request - Request that received a response.
 * @param response - Mock or test-provided response.
 * @param options - Current scenario state.
 * @returns Scenario state for the next request.
 */
export function updateMockScenario(
  request: MockRequest,
  response: MockResponse,
  options: MockApiOptions,
): MockApiOptions {
  const update = (findRoute(request, true) ?? findRoute(request, false))?.route.update;
  return update === undefined ? options : { ...options, ...update(response, request, options) };
}
