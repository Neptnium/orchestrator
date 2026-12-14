import assert from 'node:assert/strict';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from 'vitepress';

function* links(items) {
  for (const item of items) {
    if (item.link) yield item.link.split('#')[0];
    if (item.items) yield* links(item.items);
  }
}

test('all documentation source files are built and listed in the sidebar', async () => {
  const cwd = resolve(import.meta.dirname, '../..');
  const config = await resolveConfig(import.meta.dirname, 'build');
  const sources = [
    'README.md',
    'ARCHITECTURE.md',
    'CHANGELOG.md',
    'DECISIONS.md',
    ...globSync('docs/**/*.md', { cwd, exclude: ['docs/api/**'] }),
  ].sort();
  const built = new Set(config.pages);
  const sidebar = new Set(links(config.site.themeConfig.sidebar));
  const missing = sources.filter((source) => {
    const route = `/${(config.rewrites.map[source] ?? source).replace(/\.md$/, '.html')}`;
    return !built.has(source) || !sidebar.has(route);
  });
  assert.deepEqual(
    missing,
    [],
    `Documentation missing from the site or sidebar:\n${missing.join('\n')}`,
  );
});
