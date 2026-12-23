import { PUBLISHED_ARTIFACT_VIEW_PATH } from './api.js';
import { MAP_TILE_ORIGIN, PROVIDER_IMAGE_SOURCES } from './content-sources.js';

/*
 * The HTTP security headers of the application, in one place: the server
 * sends them (`apps/server/src/server.ts`), and the screenshot harness and
 * the tests that draw pages apply the same function, so that what they show
 * is what a deployed installation allows.
 *
 * Nothing here comes from configuration or from content: every host is a
 * constant of this file.
 */

/**
 * Page of the diagram frame: the only document of the application that may
 * be framed, and only by the application itself. Mermaid runs in it, with an
 * opaque origin and no network (see {@link DIAGRAM_FRAME_CONTENT_SECURITY_POLICY}).
 */
export const DIAGRAM_FRAME_PATH = '/diagram-frame.html';

/** Script of the diagram frame: receives a diagram's text, answers its size. */
export const DIAGRAM_FRAME_SCRIPT_PATH = '/diagram-frame.js';

/** Directives of every page of the application. */
const APP_DIRECTIVES = [
  "default-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "worker-src 'self'",
] as const;

/**
 * Policy of the diagram frame. `sandbox allow-scripts` gives the page an
 * opaque origin whatever frames it: its script cannot read a cookie, the
 * storage or the page of the application. `default-src 'none'` leaves it no
 * network at all (no image, font, style sheet, request or frame): a diagram
 * cannot fetch anything. Scripts come from the application's own files
 * only; inline styles, which Mermaid needs and the application's own pages
 * refuse, are allowed here, where they can load nothing.
 */
export const DIAGRAM_FRAME_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
  'sandbox allow-scripts',
].join('; ');

/**
 * The Content-Security-Policy of the application's pages.
 *
 * @remarks
 * Beyond `'self'`: images from {@link PROVIDER_IMAGE_SOURCES} and map tiles
 * from {@link MAP_TILE_ORIGIN}, and frames of the preview origins. No inline
 * script or style, no other host. An image written by an agent is never
 * drawn (the renderer's `chat` profile); this policy is what still stands if
 * that ever failed.
 *
 * @param previewFrameSource - CSP source of the session preview frames
 *   (the server's preview origin), the only part that depends on the installation.
 * @returns The policy.
 */
export function appContentSecurityPolicy(previewFrameSource: string): string {
  return [
    ...APP_DIRECTIVES,
    `img-src 'self' ${PROVIDER_IMAGE_SOURCES.join(' ')} ${MAP_TILE_ORIGIN}`,
    `frame-src 'self' ${previewFrameSource}`,
  ].join('; ');
}

/**
 * The security headers of one answer.
 *
 * @param request - Method and path asked for.
 * @param previewFrameSource - CSP source of the session preview frames.
 * @returns Header names and values, to set on the answer.
 */
export function securityHeaders(
  request: { method: string; path: string },
  previewFrameSource: string,
): Record<string, string> {
  const read = request.method === 'GET' || request.method === 'HEAD';
  if (read && request.path === DIAGRAM_FRAME_PATH) {
    return {
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': DIAGRAM_FRAME_CONTENT_SECURITY_POLICY,
      // The one page the application frames: by itself only.
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'no-referrer',
    };
  }
  const frames = `frame-src 'self' ${previewFrameSource}`;
  const viewer = request.method === 'GET' && request.path === PUBLISHED_ARTIFACT_VIEW_PATH;
  return {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': viewer
      ? `${APP_DIRECTIVES.join('; ')}; img-src 'self' blob:; media-src 'self' blob:; ${frames} blob:`
      : appContentSecurityPolicy(previewFrameSource),
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
  };
}
