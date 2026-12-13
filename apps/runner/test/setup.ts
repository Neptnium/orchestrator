// Fake-only guarantee for every runner test: a real agent CLI is never
// started, whatever is installed on the machine. Spawning one of these
// commands spawns a path that does not exist instead, which drivers report as
// "driver unavailable" (the same as on a host without the CLI).
import { basename } from 'node:path';
import { vi } from 'vitest';

// `script` wraps `claude auth login` in the sign-in mode (src/login/agent-login.ts).
const AGENT_CLIS = new Set([
  'codex',
  'claude',
  'claude-agent-acp',
  'gemini',
  'opencode',
  'aider',
  'script',
]);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const spawn = ((command: string, ...rest: unknown[]) =>
    (actual.spawn as (...args: unknown[]) => unknown)(
      AGENT_CLIS.has(basename(command)) ? '/nonexistent/agent-cli-blocked-in-tests' : command,
      ...rest,
    )) as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});
