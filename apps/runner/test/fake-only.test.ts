import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AgentProcess } from '../src/drivers/agent-process.js';

it('F24: tests can never start an agent CLI, even one on PATH', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'orch-fake-cli-'));
  const marker = join(bin, 'started');
  try {
    for (const cli of ['codex', 'claude-agent-acp', 'claude']) {
      await writeFile(join(bin, cli), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      const child = new AgentProcess(cli, [], bin, { PATH: bin });
      await child.exited;
      expect(child.spawnFailed).toBe(true);
    }
    expect(existsSync(marker)).toBe(false);
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});
