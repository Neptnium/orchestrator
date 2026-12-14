// Bundles the runner's tools (src/tools/main.ts) once per test run, the way
// bundle.mjs does for the sandbox image, so tests where git runs the
// credential helper or the fake agent runs `orch-pr` use the real program.
// Tests read its path with inject('toolsPath').
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild-wasm';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    toolsPath: string;
  }
}

let dir: string | null = null;

export async function setup(project: TestProject): Promise<void> {
  dir = await mkdtemp(join(tmpdir(), 'orch-tools-'));
  const toolsPath = join(dir, 'tools.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../src/tools/main.ts', import.meta.url))],
    outdir: dir,
    entryNames: 'tools',
    chunkNames: 'tool-chunks/[name]-[hash]',
    outExtension: { '.js': '.mjs' },
    bundle: true,
    splitting: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    conditions: ['@app/source'],
    logLevel: 'silent',
  });
  project.provide('toolsPath', toolsPath);
}

export async function teardown(): Promise<void> {
  if (dir !== null) await rm(dir, { recursive: true, force: true });
}
