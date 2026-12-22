import { createHash } from 'node:crypto';
import type { Plugin } from 'vite';
// Relative import on purpose: Vite bundles its config before aliases exist,
// and web-build.ts has no dependencies.
import { WEB_BUILD_ID_FILE, WEB_BUILD_META } from '../../../packages/protocol/src/web-build.ts';

/** Length of a build id: the first hex digits of the SHA-256 of the build. */
const ID_LENGTH = 16;

/** One output file of a build, as Rollup hands it to `generateBundle`. */
export type OutputFile =
  | { type: 'chunk'; fileName: string; code: string }
  | { type: 'asset'; fileName: string; source: string | Uint8Array };

/**
 * Gives a build its id and writes it into its pages.
 *
 * @remarks
 * The id is the hash of every output file but the HTML: the same sources
 * build the same id on every machine and at any time (each server of a
 * release reports the same id), and any change to the built app changes it.
 * Only the pages get the id, as a `<meta name="orch-build">` tag: the server
 * revalidates `index.html` on every load, while chunks and assets are cached
 * for a year under names hashed from their bytes, so they are never changed
 * after those names were made.
 *
 * @param bundle - The build's output files; the HTML pages are changed in place.
 * @returns The id.
 * @throws Error when a page has no `</head>` to put the tag in.
 */
export function stampBuildId(bundle: Record<string, OutputFile>): string {
  const hash = createHash('sha256');
  for (const fileName of Object.keys(bundle).sort()) {
    const file = bundle[fileName];
    if (file === undefined || fileName.endsWith('.html') || fileName === WEB_BUILD_ID_FILE) {
      continue;
    }
    hash.update(fileName).update('\0');
    hash.update(file.type === 'chunk' ? file.code : file.source).update('\0');
  }
  const id = hash.digest('hex').slice(0, ID_LENGTH);
  for (const file of Object.values(bundle)) {
    if (file.type !== 'asset' || !file.fileName.endsWith('.html')) continue;
    const html =
      typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source);
    if (!html.includes('</head>'))
      throw new Error(`${file.fileName} has no </head> for the build id`);
    file.source = html.replace('</head>', `<meta name="${WEB_BUILD_META}" content="${id}"></head>`);
  }
  return id;
}

/**
 * Writes the build id into `index.html` (read by the app, `src/lib/web-build.ts`)
 * and into `dist/build-id`, which the server reads and sends on every API
 * answer.
 *
 * @returns The plugin, for builds only.
 */
export function buildIdPlugin(): Plugin {
  return {
    name: 'orch-build-id',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      if (!('index.html' in bundle)) throw new Error('No index.html in the build for the build id');
      const id = stampBuildId(bundle);
      this.emitFile({ type: 'asset', fileName: WEB_BUILD_ID_FILE, source: `${id}\n` });
    },
  };
}
