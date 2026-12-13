import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Mount this as /opt/runner/runner.mjs in the experimental image. The
// launcher runs the same entry in its real restricted environment.
const launcher = '/opt/runner/orch-agent-confine';
if (process.env.ORCH_AGENT_HOST_NATIVE === '1') {
  const privateFile = join(process.env.HOME, 'marker');
  writeFileSync(privateFile, 'private data');
  assert.equal(readFileSync(privateFile, 'utf8'), 'private data');
  assert.throws(() => readFileSync(process.env.ORCH_TEST_NEIGHBOR, 'utf8'), { code: 'EACCES' });
  assert.equal(spawnSync('/bin/sh', ['-c', 'exit']).error?.code, 'EACCES');
  console.log('Sibling home and host shell denied.');
} else {
  const probe = spawnSync(launcher, ['--probe'], { stdio: 'inherit' });
  if (probe.status === 125) process.exit(125);
  assert.equal(probe.status, 0);
  const own = mkdtempSync('/tmp/orch-agent-host-');
  const peer = mkdtempSync('/tmp/orch-agent-host-');
  try {
    const neighbor = join(peer, 'marker');
    writeFileSync(neighbor, 'simulated neighboring credential', { mode: 0o600 });
    const child = spawnSync(launcher, [], {
      cwd: own,
      env: { HOME: own, ORCH_TEST_NEIGHBOR: neighbor },
      stdio: 'inherit',
    });
    assert.equal(child.status, 0);
  } finally {
    rmSync(own, { recursive: true, force: true });
    rmSync(peer, { recursive: true, force: true });
  }
}
