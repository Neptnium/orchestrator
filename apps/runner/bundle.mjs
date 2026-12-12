// Bundles the runner into one self-contained ES module, dist/runner.mjs, which
// the sandbox image runs as `node /opt/runner/runner.mjs`. Every dependency is
// inlined, @app/protocol included (from its TypeScript source, so the protocol
// package does not need to be built first).
//
// Also bundles the runner's tools into dist/tools.mjs (`/opt/runner/tools.mjs`):
// git's credential helper and the pull request command, which agents and git
// run as separate processes. Node built-ins only, so it starts fast.
import { build } from 'esbuild-wasm';

await build({
  entryPoints: ['src/tools/main.ts'],
  outfile: 'dist/tools.mjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
});

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/runner.mjs',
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
  logLevel: 'info',
});
