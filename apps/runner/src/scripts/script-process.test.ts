import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runScriptProcess } from './script-process.js';

it('reports a shell that cannot start', async () => {
  const output = await runScriptProcess(
    'exit 0',
    '/nonexistent/runner-script-cwd',
    {},
    500,
    new AbortController().signal,
  );
  expect(output).toMatchObject({ outcome: 'failed', exitCode: null, output: '' });
});

it('signals the process group on timeout and sends SIGKILL after ten seconds even if the shell exited', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'orch-script-test-'));
  const child = [
    'process.on("SIGTERM", () => { require("node:fs").writeFileSync("term", "received"); });',
    'process.stdout.write("ready");',
    'setTimeout(() => {}, 25000);',
  ].join('\n');
  try {
    const output = await runScriptProcess(
      '"$NODE_BIN" -e "$CHILD_SCRIPT" & wait',
      cwd,
      { NODE_BIN: process.execPath, CHILD_SCRIPT: child },
      1_000,
      new AbortController().signal,
    );
    expect(output).toMatchObject({ outcome: 'timed_out', output: 'ready' });
    expect(await readFile(join(cwd, 'term'), 'utf8')).toBe('received');
    expect(output.durationMs).toBeGreaterThanOrEqual(10_950);
    expect(output.durationMs).toBeLessThan(24_000);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});
