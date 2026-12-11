import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { importAppModule } from '../scripts/load-app-module';
import { MOCKUP_DIR, SHOTS, VIEWPORTS } from '../scripts/shots';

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

  it('loads the fixtures with the protocol from its sources (no protocol build needed)', async () => {
    const { module, dependencies } = await importAppModule<{ account: { email: string } }>(
      'test/fixtures/v2/account.ts',
    );
    expect(module.account.email).toBe('you@example.com');
    // Resolved like the app's alias, not through the package's dist/ export.
    expect(dependencies.some((file) => file.endsWith('packages/protocol/src/index.ts'))).toBe(true);
  });
});
