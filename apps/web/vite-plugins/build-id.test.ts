import { isWebBuildId, WEB_BUILD_META } from '../../../packages/protocol/src/web-build.ts';
import { describe, expect, it } from 'vitest';
import { type OutputFile, stampBuildId } from './build-id.ts';

const PAGE = '<html><head><title>App</title></head><body></body></html>';

/**
 * A small build: one chunk, a stylesheet, and the page.
 *
 * @param code - The chunk's code.
 * @param html - The page.
 * @returns The output files.
 */
function bundle(code = 'console.log(1)', html = PAGE): Record<string, OutputFile> {
  return {
    'assets/index-abc.js': { type: 'chunk', fileName: 'assets/index-abc.js', code },
    'assets/index-def.css': { type: 'asset', fileName: 'assets/index-def.css', source: 'a{}' },
    'index.html': { type: 'asset', fileName: 'index.html', source: html },
  };
}

function page(files: Record<string, OutputFile>): string {
  const html = files['index.html'];
  return html?.type === 'asset' && typeof html.source === 'string' ? html.source : '';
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
    expect(stampBuildId(bundle('console.log(1)', PAGE.replace('App', 'Other')))).toBe(id);
  });

  it('writes the id into the page only: chunks keep the bytes their cached names were hashed from', () => {
    const files = bundle();
    const id = stampBuildId(files);
    expect(isWebBuildId(id)).toBe(true);
    const chunk = files['assets/index-abc.js'];
    expect(chunk?.type === 'chunk' ? chunk.code : '').toBe('console.log(1)');
    expect(page(files)).toBe(
      `<html><head><title>App</title><meta name="${WEB_BUILD_META}" content="${id}"></head><body></body></html>`,
    );
  });

  it('changes the id when only the push worker changes, and rewrites no hashed file', () => {
    const withWorker = (worker: string) => {
      const files = bundle();
      files['push-worker.js'] = { type: 'chunk', fileName: 'push-worker.js', code: worker };
      return files;
    };
    const before = withWorker('self.onpush=()=>1');
    const after = withWorker('self.onpush=()=>2');
    const bytes = (files: Record<string, OutputFile>) =>
      Object.fromEntries(
        Object.values(files)
          .filter(({ fileName }) => !fileName.endsWith('.html'))
          .map((file) => [file.fileName, file.type === 'chunk' ? file.code : file.source]),
      );
    const built = { before: bytes(before), after: bytes(after) };
    expect(stampBuildId(before)).not.toBe(stampBuildId(after));
    // Every file but the page keeps the bytes its (hashed, cached) name came from.
    expect(bytes(before)).toEqual(built.before);
    expect(bytes(after)).toEqual(built.after);
    expect(bytes(after)['assets/index-abc.js']).toBe(bytes(before)['assets/index-abc.js']);
  });

  it('refuses a page without a head, rather than build an app that never knows its id', () => {
    expect(() => stampBuildId(bundle('x', '<html></html>'))).toThrow(/head/);
  });
});
