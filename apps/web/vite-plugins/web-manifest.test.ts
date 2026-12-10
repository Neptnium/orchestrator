import { APP_DISPLAY_NAME } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { buildWebManifest } from './web-manifest';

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
});
