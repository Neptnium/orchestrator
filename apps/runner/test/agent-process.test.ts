import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import { AgentProcess } from '../src/drivers/agent-process.js';
import { waitFor } from './helpers.js';

// The grandchild holds the agent's stdout open and ignores SIGTERM. EOF proves
// it no longer has the pipe, even if a killed process has yet to be reaped.
const grandchild = `
  process.on('SIGTERM', () => {});
  console.log(process.pid);
  setTimeout(() => {}, 8000);
`;
const child = `
  const { spawn } = require('node:child_process');
  spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], {
    stdio: ['ignore', 'inherit', 'ignore'],
  }).unref();
  setInterval(() => {}, 1000);
`;

function killFixture(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

it.skipIf(process.platform === 'win32')(
  'F14: kills a grandchild that ignores SIGTERM after the agent exits',
  async () => {
    const agent = new AgentProcess(process.execPath, ['-e', child], process.cwd(), {});
    const { input } = agent.nodeStreams();
    const lines = createInterface({ input });
    let grandchildPid: number | undefined;
    try {
      const [line] = (await once(lines, 'line', { signal: AbortSignal.timeout(2000) })) as [string];
      grandchildPid = Number(line);
      expect(grandchildPid).toBeGreaterThan(0);
      await agent.stop(50);
      expect(await agent.exited).toContain('SIGTERM');
      await waitFor(() => input.readableEnded, 'agent group to release stdout', 2000);
    } finally {
      if (grandchildPid !== undefined && !input.readableEnded) {
        killFixture(grandchildPid);
      }
      lines.close();
      await agent.stop(50);
    }
  },
);
