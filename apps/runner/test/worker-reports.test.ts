import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { WORKER_REPORT_COMMAND } from '@app/protocol';
import { agentToolEnvironment, toolPaths } from '../src/tools/install.js';
import { Harness, waitFor } from './helpers.js';

const exec = promisify(execFile);
let harness: Harness | undefined;

afterEach(async () => {
  await harness?.cleanup();
});

it('replays a durable report after its first delivery went unacknowledged', async () => {
  const h = await Harness.create();
  harness = h;
  h.server.workerUpdates = true;
  await h.startRunner();
  const sessionId = randomUUID();
  await h.attach(sessionId);
  expect((await h.nth(sessionId, 'worker.activity')).payload.state).toBe('idle');
  await h.restartServer(0, { commitEvents: false });
  const paths = toolPaths(h.dataDir);
  const id = randomUUID();
  const result = await exec(
    join(paths.binDir, WORKER_REPORT_COMMAND),
    ['done', '--note', 'All checks passed', '--id', id],
    { env: { ...process.env, ...agentToolEnvironment(paths, sessionId, process.env.PATH ?? '') } },
  );
  expect(result.stdout).toContain(id);
  await waitFor(
    () => h.server.received.some((event) => event.type === 'worker.report'),
    'unacked report',
  );
  expect(h.storage.ofType(sessionId, 'worker.report')).toHaveLength(0);
  await h.restartServer(0);
  expect((await h.nth(sessionId, 'worker.report')).payload).toEqual({
    id,
    state: 'done',
    note: 'All checks passed',
  });
  expect(h.storage.protocolErrors).toEqual([]);
});
