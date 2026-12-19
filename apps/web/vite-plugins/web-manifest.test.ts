import { APP_DISPLAY_NAME } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { buildWebManifest, themeColor } from './web-manifest';

describe('buildWebManifest', () => {
  it('uses the naming constants and declares the PWA basics', () => {
    const manifest = buildWebManifest();
    expect(manifest.name).toBe(APP_DISPLAY_NAME);
    expect(manifest.short_name.length).toBeGreaterThan(0);
    expect(manifest).toMatchObject({ start_url: '/', display: 'standalone' });
    expect(manifest.icons.map((icon) => [icon.sizes, icon.purpose])).toEqual([
      ['192x192', 'any'],
      ['512x512', 'any'],
      ['512x512', 'maskable'],
    ]);
  });

  it('takes its colours from the V2 ground token', () => {
    const manifest = buildWebManifest();
    expect(manifest.theme_color).toBe('#151413');
    expect(manifest.background_color).toBe('#151413');
  });
});

describe('themeColor', () => {
  it('reads a hex colour token and refuses a missing one', () => {
    const css =
      '@theme static {\n  --color-ground: #0f1012;\n  --color-line: rgba(0, 0, 0, 0.1);\n}';
    expect(themeColor(css, 'ground')).toBe('#0f1012');
    expect(() => themeColor(css, 'line')).toThrow(/--color-line/);
    expect(() => themeColor(css, 'panel')).toThrow(/--color-panel/);
  });
});
