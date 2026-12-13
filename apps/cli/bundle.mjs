import { chmod, stat } from 'node:fs/promises';
import { build } from 'esbuild-wasm';
import { APP_SLUG } from '../../packages/protocol/src/naming.ts';

const outfile = `dist/${APP_SLUG}`;
await build({
  entryPoints: ['src/main.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  conditions: ['@app/source'],
  banner: { js: '#!/usr/bin/env node' },
  legalComments: 'none',
  logLevel: 'warning',
});
await chmod(outfile, 0o755);
console.log(`${outfile} (${(await stat(outfile)).size} bytes)`);
