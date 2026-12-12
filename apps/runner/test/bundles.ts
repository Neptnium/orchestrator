// Builds the runner's bundles into a temporary directory, the way the sandbox
// image does (bundle.mjs), so tests run the executables that are shipped:
// dist-like `runner.mjs` and the `orch-browser` command.
import { spawn } from 'node:child_process';
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runnerDir = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Longest one run of bundle.mjs may take; it takes one to three seconds. */
const BUNDLE_TIMEOUT_MS = 60_000;

/**
 * Runs bundle.mjs once. On a busy machine esbuild-wasm's helper process has
 * been seen to stall: after the deadline the whole process group is killed
 * (the helper included, which would otherwise be left behind) and the run fails.
 */
function runBundle(outdir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['bundle.mjs'], {
      cwd: runnerDir,
      env: { ...process.env, ORCH_BUNDLE_OUTDIR: outdir },
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      reject(new Error(`bundle.mjs did not finish within ${BUNDLE_TIMEOUT_MS} ms`));
    }, BUNDLE_TIMEOUT_MS);
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`bundle.mjs exited with ${String(code)}: ${stderr.slice(-500)}`));
    });
  });
}

export interface Bundles {
  /** Directory to put first in PATH: it holds an executable named `orch-browser`. */
  bin: string;
  /** The `orch-browser` executable. */
  cli: string;
  /** The runner bundle (`node runner.mjs`). */
  runner: string;
  cleanup(): Promise<void>;
}

/** Longest a hook that builds the bundles (and may start a browser) may take on a busy machine. */
export const BUNDLE_HOOK_TIMEOUT_MS = 180_000;

let shared: Promise<Bundles> | null = null;

/** Builds the bundles once per test file; `cleanup` is the caller's to call once, at the end. */
export function buildBundles(): Promise<Bundles> {
  return (shared ??= build());
}

async function build(): Promise<Bundles> {
  const bin = await mkdtemp(join(tmpdir(), 'orch-bundles-'));
  await runBundle(bin).catch(() => runBundle(bin));
  // Installed like in the image: no extension, executable.
  const cli = join(bin, 'orch-browser');
  await copyFile(join(bin, 'orch-browser.cjs'), cli);
  await chmod(cli, 0o755);
  return {
    bin,
    cli,
    runner: join(bin, 'runner.mjs'),
    cleanup: () => rm(bin, { recursive: true, force: true }),
  };
}
