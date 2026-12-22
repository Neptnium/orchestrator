import { isWebBuildId } from '../../../packages/protocol/src/web-build.ts';
import { describe, expect, it } from 'vitest';
import { BUILD_ID_PLACEHOLDER, type OutputFile, stampBuildId } from './build-id.ts';

/**
 * A small build: one chunk that reads the id, a stylesheet, and the page.
 *
 * @param code - The chunk's code around the id.
 * @param html - The page.
 * @returns The output files.
 */
function bundle(code = 'console.log(1)', html = '<html></html>'): Record<string, OutputFile> {
  return {
    'assets/index-abc.js': {
      type: 'chunk',
      fileName: 'assets/index-abc.js',
      code: `const id="${BUILD_ID_PLACEHOLDER}";${code}`,
    },
    'assets/index-def.css': { type: 'asset', fileName: 'assets/index-def.css', source: 'a{}' },
    'index.html': { type: 'asset', fileName: 'index.html', source: html },
  };
}

describe('stampBuildId', () => {
  it('gives the same sources the same id, wherever and whenever they are built', () => {
    expect(stampBuildId(bundle())).toBe(stampBuildId(bundle()));
  });

  it('changes the id with any change to the built code or assets, not with the page', () => {
    const id = stampBuildId(bundle());
    expect(stampBuildId(bundle('console.log(2)'))).not.toBe(id);
    const styled = bundle();
    styled['assets/index-def.css'] = {
      type: 'asset',
      fileName: 'assets/index-def.css',
      source: new TextEncoder().encode('b{}'),
    };
    expect(stampBuildId(styled)).not.toBe(id);
    expect(stampBuildId(bundle('console.log(1)', '<html lang="en"></html>'))).toBe(id);
  });

  it('writes an id of the placeholder length into every chunk', () => {
    const files = bundle();
    const id = stampBuildId(files);
    expect(isWebBuildId(id)).toBe(true);
    expect(id).toHaveLength(BUILD_ID_PLACEHOLDER.length);
    const chunk = files['assets/index-abc.js'];
    expect(chunk?.type === 'chunk' ? chunk.code : '').toBe(`const id="${id}";console.log(1)`);
  });
});
