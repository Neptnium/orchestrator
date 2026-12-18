import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { importAppModule } from '../scripts/load-app-module';
import { MOCKUP_DIR, SHOTS, VIEWPORTS } from '../scripts/shots';
import type { mockApiResponse } from './fixtures/v2/mock-api';

/**
 * Timeout of the fixture-loading test, in milliseconds. It bundles the whole
 * fixture tree and the protocol from source, which is CPU-bound: well under
 * Vitest's 5 s default on an idle machine, but slow on a loaded host.
 */
const FIXTURE_LOAD_TIMEOUT_MS = 60_000;

describe('screenshot shot list', () => {
  it('uses the V2 viewports', () => {
    expect(VIEWPORTS).toEqual({
      desktop: { width: 1440, height: 940 },
      mobile: { width: 390, height: 844 },
    });
  });

  it('has unique kebab-case names and absolute routes', () => {
    const names = SHOTS.map((shot) => shot.name);
    expect(new Set(names).size).toBe(names.length);
    for (const shot of SHOTS) {
      expect(shot.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(shot.route.startsWith('/')).toBe(true);
    }
    expect(names).toContain('foundations');
  });

  it('points every mockup at a design file of the repository', () => {
    const root = new URL('../../../', import.meta.url);
    for (const shot of SHOTS) {
      if (shot.mockup === undefined) continue;
      expect(shot.mockup).toMatch(/^V2[\w-]+\.html$/);
      expect(existsSync(new URL(`${MOCKUP_DIR}/${shot.mockup}`, root))).toBe(true);
    }
    expect(SHOTS.find((shot) => shot.name === 'foundations')?.mockup).toBe('V2Foundations.html');
  });

  it(
    'loads the fixtures with the protocol from its sources (no protocol build needed)',
    async () => {
      const { module, dependencies } = await importAppModule<{
        mockApiResponse: typeof mockApiResponse;
      }>('test/fixtures/v2/index.ts');
      const me = module.mockApiResponse(
        { method: 'GET', pathname: '/api/auth/me', searchParams: new URLSearchParams() },
        { authenticated: true },
      );
      expect(me.status).toBe(200);
      expect(JSON.parse(me.body)).toMatchObject({ email: 'you@example.com' });
      // Resolved like the app's alias, not through the package's dist/ export.
      expect(dependencies.some((file) => file.endsWith('packages/protocol/src/index.ts'))).toBe(
        true,
      );
    },
    FIXTURE_LOAD_TIMEOUT_MS,
  );
});
