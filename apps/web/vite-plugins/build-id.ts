import { createHash } from 'node:crypto';
import type { Plugin } from 'vite';
// Relative import on purpose: Vite bundles its config before aliases exist,
// and web-build.ts has no dependencies.
import { WEB_BUILD_ID_FILE } from '../../../packages/protocol/src/web-build.ts';

/**
 * What `__ORCH_BUILD_ID__` reads in a build until {@link stampBuildId}
 * replaces it: as long as the id, so that source maps stay exact.
 */
export const BUILD_ID_PLACEHOLDER = 'orch-build-ident';

/** Length of a build id: the first hex digits of the SHA-256 of the build. */
const ID_LENGTH = BUILD_ID_PLACEHOLDER.length;

/** One output file of a build, as Rollup hands it to `generateBundle`. */
export type OutputFile =
  | { type: 'chunk'; fileName: string; code: string }
  | { type: 'asset'; fileName: string; source: string | Uint8Array };

/**
 * Gives a build its id and writes it into the bundle.
 *
 * @remarks
 * The id is the hash of every output file, taken while each still holds
 * {@link BUILD_ID_PLACEHOLDER}: the same sources build the same id on every
 * machine and at any time (each server of a release reports the same id),
 * and any change to the built app changes it. The placeholder is then
 * replaced in every chunk with an id of the same length. HTML files are left
 * out: they only name the chunks, whose names already follow their content.
 *
 * @param bundle - The build's output files, changed in place.
 * @returns The id.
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
    if (file.type === 'chunk') file.code = file.code.replaceAll(BUILD_ID_PLACEHOLDER, id);
  }
  return id;
}

/**
 * Stamps the build id into the bundle (`__ORCH_BUILD_ID__`) and writes it
 * to `dist/build-id`, which the server reads and sends on every API answer.
 *
 * @returns The plugin, for builds only.
 */
export function buildIdPlugin(): Plugin {
  return {
    name: 'orch-build-id',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const id = stampBuildId(bundle);
      this.emitFile({ type: 'asset', fileName: WEB_BUILD_ID_FILE, source: `${id}\n` });
    },
  };
}
