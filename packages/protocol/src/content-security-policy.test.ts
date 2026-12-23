import { describe, expect, it } from 'vitest';
import {
  appContentSecurityPolicy,
  DIAGRAM_FRAME_CONTENT_SECURITY_POLICY,
  DIAGRAM_FRAME_PATH,
  securityHeaders,
} from './content-security-policy.js';
import { PROVIDER_IMAGE_SOURCES } from './content-sources.js';
import { isProviderImageUrl } from './rendered-markdown.js';

const PREVIEW = 'https://*.preview.example';

/*
 * The whole policy, written out: widening it is a visible change of this
 * file, to be reviewed as one.
 */
const APP_POLICY =
  "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; " +
  "object-src 'none'; worker-src 'self'; " +
  "img-src 'self' https://camo.githubusercontent.com " +
  'https://private-user-images.githubusercontent.com https://user-images.githubusercontent.com ' +
  'https://github.com/user-attachments/ ' +
  'https://github-production-user-asset-6210df.s3.amazonaws.com ' +
  'https://tile.openstreetmap.org; ' +
  "frame-src 'self' https://*.preview.example";

const FRAME_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; " +
  "form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";

describe('Content-Security-Policy', () => {
  it('is this exact text for the pages of the application', () => {
    expect(appContentSecurityPolicy(PREVIEW)).toBe(APP_POLICY);
    for (const [method, path] of [
      ['GET', '/'],
      ['GET', '/sessions/1'],
      ['POST', '/api/sessions'],
      ['GET', '/assets/app.js'],
      // Only reading the frame page gets the frame's policy.
      ['POST', DIAGRAM_FRAME_PATH],
      ['GET', `${DIAGRAM_FRAME_PATH}/`],
      ['GET', '/diagram-frame.js'],
    ] as const) {
      expect(securityHeaders({ method, path }, PREVIEW), `${method} ${path}`).toEqual({
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': APP_POLICY,
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin',
      });
    }
  });

  it('allows no inline script or style, no wildcard host and no scheme-wide source', () => {
    expect(APP_POLICY).not.toMatch(
      /unsafe-inline|unsafe-eval|\*\.(?!preview\.example)|https:(?!\/\/)|data:|blob:/,
    );
    expect(APP_POLICY).not.toMatch(/script-src|style-src|connect-src/);
  });

  it('is this exact text for the diagram frame: no network, an opaque origin, framed by the application only', () => {
    expect(DIAGRAM_FRAME_CONTENT_SECURITY_POLICY).toBe(FRAME_POLICY);
    for (const method of ['GET', 'HEAD']) {
      expect(securityHeaders({ method, path: DIAGRAM_FRAME_PATH }, PREVIEW)).toEqual({
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': FRAME_POLICY,
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'no-referrer',
      });
    }
    // Nothing but the application's scripts and inline styles: no image,
    // font, request, frame, form or worker.
    expect(FRAME_POLICY).not.toMatch(
      /img-src|font-src|connect-src|frame-src|https?:|allow-same-origin/,
    );
  });

  it('keeps the published artifact viewer as it was', () => {
    expect(
      securityHeaders({ method: 'GET', path: '/published-artifact' }, PREVIEW)[
        'Content-Security-Policy'
      ],
    ).toBe(
      "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; " +
        "object-src 'none'; worker-src 'self'; img-src 'self' blob:; media-src 'self' blob:; " +
        "frame-src 'self' https://*.preview.example blob:",
    );
  });
});

describe('provider image addresses', () => {
  it('accepts what the policy lists, and nothing else', () => {
    for (const source of PROVIDER_IMAGE_SOURCES) {
      expect(APP_POLICY).toContain(source);
    }
    for (const address of [
      'https://camo.githubusercontent.com/8f4a/68747470',
      'https://private-user-images.githubusercontent.com/1/2-uuid.png?jwt=a.b.c',
      'https://user-images.githubusercontent.com/1/2-uuid.png',
      'https://github.com/user-attachments/assets/0f8c2f1e-0d6c-4f0c-9d5a-1b2c3d4e5f60',
      'https://github-production-user-asset-6210df.s3.amazonaws.com/1/2-uuid.png?X-Amz-Signature=x',
    ]) {
      expect(isProviderImageUrl(address), address).toBe(true);
    }
    for (const address of [
      'http://camo.githubusercontent.com/a/b',
      'https://camo.githubusercontent.com:8443/a/b',
      'https://user:secret@camo.githubusercontent.com/a/b',
      'https://camo.githubusercontent.com.evil.example/a/b',
      'https://evil.example/camo.githubusercontent.com/a',
      // Other hosts of GitHub serve what anyone wrote: not listed.
      'https://raw.githubusercontent.com/attacker/repo/main/p.png',
      'https://gist.githubusercontent.com/attacker/1/raw/p.png',
      'https://avatars.githubusercontent.com/u/1',
      'https://github.com/octocat.png',
      'https://github.com/user-attachmentsX/assets/1',
      'https://other-bucket.s3.amazonaws.com/1/2.png',
      'https://tile.openstreetmap.org/1/2/3.png',
      'data:image/png;base64,iVBORw0KGgo=',
      '//camo.githubusercontent.com/a/b',
      'not an address',
    ]) {
      expect(isProviderImageUrl(address), address).toBe(false);
    }
  });
});
