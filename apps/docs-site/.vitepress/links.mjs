import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'parse5';

const origin = 'https://docs.invalid';

function readAnchorsAndLinks(html) {
  const anchors = new Set();
  const links = new Set();

  function visit(node) {
    for (const { name, value } of node.attrs ?? []) {
      if (name === 'id' || (node.tagName === 'a' && name === 'name')) anchors.add(value);
      if (node.tagName === 'a' && name === 'href') links.add(value);
    }
    for (const child of node.childNodes ?? []) visit(child);
  }

  visit(parse(html));
  return { anchors, links };
}

/**
 * Validate rendered local links, including sidebar entries, HTML links and heading fragments.
 *
 * @param {import('vitepress').SiteConfig} config - Resolved site and build paths.
 */
export async function checkLinks({ site: { base }, pages, rewrites, outDir }) {
  const cache = new Map();
  async function loadPage(path) {
    if (!cache.has(path)) {
      try {
        cache.set(path, readAnchorsAndLinks(await readFile(join(outDir, path), 'utf8')));
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EISDIR') throw error;
        cache.set(path, null);
      }
    }
    return cache.get(path);
  }

  const errors = [];
  for (const source of [...pages, '404.md']) {
    const path = (rewrites.map[source] ?? source).replace(/\.md$/, '.html');
    const page = await loadPage(path);
    for (const href of page.links) {
      const url = new URL(href, `${origin}${base}${path}`);
      if (url.origin !== origin) continue;
      const pathname = decodeURIComponent(url.pathname);
      if (!pathname.startsWith(base)) {
        errors.push(`${source}: ${href} is outside ${base}`);
        continue;
      }
      let target = pathname.slice(base.length);
      if (pathname.endsWith('/')) target += 'index.html';
      const destination = await loadPage(target);
      if (!destination) errors.push(`${source}: ${href} has no page`);
      else if (url.hash && !destination.anchors.has(decodeURIComponent(url.hash.slice(1)))) {
        errors.push(`${source}: ${href} has no matching anchor`);
      }
    }
  }
  if (errors.length) throw new Error(`Broken documentation links:\n${errors.join('\n')}`);
}
