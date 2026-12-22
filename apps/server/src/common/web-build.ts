import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isWebBuildId, WEB_BUILD_HEADER, WEB_BUILD_ID_FILE } from '@app/protocol';
import type { NextFunction, Request, Response } from 'express';

/**
 * Reads the build id of the web app this server serves, written by the web
 * build next to its `index.html`.
 *
 * @param webDist - Directory of the built web app (`ORCH_WEB_DIST`).
 * @returns The id, or null without a built web app (development, an
 *   API-only server) or with a file that is not an id.
 */
export function readWebBuildId(webDist: string): string | null {
  let text: string;
  try {
    text = readFileSync(join(webDist, WEB_BUILD_ID_FILE), 'utf8');
  } catch {
    return null;
  }
  const id = text.trim();
  return isWebBuildId(id) ? id : null;
}

/**
 * Express middleware that tells every API client which web build this server
 * serves: the {@link WEB_BUILD_HEADER} header on each `/api` answer, errors
 * included (it is set before the route runs).
 *
 * @remarks
 * A browser tab that loaded an older bundle compares it with its own and
 * asks the person to reload. Without an id, nothing is sent and the tab
 * never asks.
 *
 * @param buildId - The id from {@link readWebBuildId}, or null.
 * @returns The middleware.
 */
export function webBuildHeader(buildId: string | null) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (buildId !== null && /^\/api(?:\/|$)/i.test(request.path)) {
      response.setHeader(WEB_BUILD_HEADER, buildId);
    }
    next();
  };
}
