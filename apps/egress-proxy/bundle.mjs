// Bundles the egress proxy into one self-contained ES module,
// dist/egress-proxy.mjs, which its image runs as
// `node /opt/egress-proxy/egress-proxy.mjs`. Every dependency is inlined,
// @app/protocol included (from its TypeScript source).
import { statSync } from 'node:fs';
import { build, stop } from 'esbuild-wasm';

const outdir = process.env.ORCH_BUNDLE_OUTDIR || 'dist';
const outfile = `${outdir}/egress-proxy.mjs`;

// esbuild-wasm's own summary crashes when stdout is a file: it logs warnings
// only, and this prints the size.
try {
  await build({
    entryPoints: ['src/main.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    conditions: ['@app/source'],
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
  });
  console.log(`${outfile}  ${Math.round(statSync(outfile).size / 1024)} kB`);
} finally {
  await stop();
}
