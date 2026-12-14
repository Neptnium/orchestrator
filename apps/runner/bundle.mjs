// Bundles the runner into one self-contained ES module, dist/runner.mjs, which
// the sandbox image runs as `node /opt/runner/runner.mjs`. Every dependency is
// inlined, @app/protocol included (from its TypeScript source, so the protocol
// package does not need to be built first).
//
// Also builds dist/tools.mjs (`/opt/runner/tools.mjs`) and its tool-chunks.
// Git's credential helper and the everyday agent tools use Node built-ins.
// The provider CLI chunk uses protocol validation and redaction from source
// and is loaded only by gh and glab.
// Also bundles the `orch-browser` command (src/browser/cli-main.ts) into
// dist/orch-browser.cjs, which the image installs on the PATH.
//
// ORCH_BUNDLE_OUTDIR: write there and not in dist/ (the runner's tests build
// the bundles into a temporary directory).
import { statSync } from 'node:fs';
import { build, stop } from 'esbuild-wasm';

const outdir = process.env.ORCH_BUNDLE_OUTDIR || 'dist';

// esbuild-wasm's own summary crashes when stdout is a file (a redirected
// build), after the first bundle: it logs warnings only, and this prints.
const report = (file) => console.log(`${file}  ${Math.round(statSync(file).size / 1024)} kB`);

try {
  await build({
    entryPoints: ['src/tools/main.ts'],
    outdir,
    entryNames: 'tools',
    chunkNames: 'tool-chunks/[name]-[hash]',
    outExtension: { '.js': '.mjs' },
    bundle: true,
    splitting: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    conditions: ['@app/source'],
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
  });
  report(`${outdir}/tools.mjs`);

  await build({
    entryPoints: ['src/main.ts'],
    outfile: `${outdir}/runner.mjs`,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    conditions: ['@app/source'],
    // ws optionally loads these native addons inside try/catch; they are not installed.
    external: ['bufferutil', 'utf-8-validate'],
    // ws is CommonJS: its require() calls of Node built-ins need a real require in ESM.
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
  });
  report(`${outdir}/runner.mjs`);

  // CommonJS with a shebang: installed without an extension, and Node reads an
  // extensionless file as CommonJS. It only uses Node built-ins.
  for (const [command, entry] of [
    ['orch-browser', 'src/browser/cli-main.ts'],
    ['orch-resources', 'src/resources/cli-main.ts'],
  ]) {
    const outfile = `${outdir}/${command}.cjs`;
    await build({
      entryPoints: [entry],
      outfile,
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'cjs',
      banner: { js: '#!/usr/bin/env node' },
      sourcemap: false,
      legalComments: 'none',
      logLevel: 'warning',
    });
    report(outfile);
  }
} finally {
  await stop();
}
