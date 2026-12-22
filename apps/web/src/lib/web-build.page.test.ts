// @vitest-environment jsdom
import { WEB_BUILD_META } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  document.head.innerHTML = '';
  vi.resetModules();
});

it('takes its own build from the page it loaded', async () => {
  document.head.innerHTML = `<meta name="${WEB_BUILD_META}" content="ae57b5614b58ad4e">`;
  const build = await import('./web-build');
  build.noteServerBuild('ae57b5614b58ad4e');
  expect(build.isNewVersionAvailable()).toBe(false);
  build.noteServerBuild('0123456789abcdef');
  expect(build.isNewVersionAvailable()).toBe(true);
});

it('never asks without the tag (the dev server)', async () => {
  const build = await import('./web-build');
  build.noteServerBuild('0123456789abcdef');
  expect(build.isNewVersionAvailable()).toBe(false);
});
