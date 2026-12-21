import type {
  MockApiOptions,
  MockRequest,
  MockResponse,
  MockRoute,
  SessionStreamFixture,
} from '../contracts.ts';
import { error } from '../responses.ts';
import { sessionStreams } from '../streams.ts';

/**
 * Builds an endpoint under `/api/sessions/:id`, resolving any fixture session.
 *
 * @param method - HTTP method, or undefined for the unknown-route fallback.
 * @param suffix - Path after the session id, without anchors, or empty for the session itself.
 * @param respond - Handler for a known session. Captures start with the whole match and session id.
 * @returns A registered mock route.
 */
export function sessionEndpoint(
  method: string | undefined,
  suffix: RegExp | '',
  respond: (
    session: SessionStreamFixture,
    request: MockRequest,
    match: readonly string[],
    options: MockApiOptions,
  ) => MockResponse,
): MockRoute {
  return {
    method,
    path: new RegExp(`^/api/sessions/([^/]+)${suffix === '' ? '' : suffix.source}$`),
    respond: (request, options, match) => {
      const id = decodeURIComponent(match[1]!);
      const streams = sessionStreams();
      return Object.hasOwn(streams, id)
        ? respond(streams[id]!, request, match, options)
        : error(404, 'Not Found', 'Session not found');
    },
  };
}
