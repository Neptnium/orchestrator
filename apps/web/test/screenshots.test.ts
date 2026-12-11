import { describe, expect, it } from 'vitest';
import { SHOTS, VIEWPORTS } from '../scripts/shots';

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
});
