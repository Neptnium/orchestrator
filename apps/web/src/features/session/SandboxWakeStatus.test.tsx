// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '../../../test/dom';
import { sessionDetail, workerBySlug } from '../../../test/fixtures/v2';
import { SandboxWakeStatus } from './SandboxWakeStatus';

afterEach(cleanup);

it('shows sleeping, a wake spinner, and the failure reason', () => {
  const sandbox = sessionDetail(workerBySlug('elf-run')).sandbox!;
  render(<SandboxWakeStatus sandbox={{ ...sandbox, status: 'sleeping' }} sessionStatus="ready" />);
  expect(document.querySelector('[role=status]')?.textContent).toBe('Sandbox sleeping');
  cleanup();

  render(<SandboxWakeStatus sandbox={{ ...sandbox, status: 'starting' }} sessionStatus="ready" />);
  expect(document.querySelector('[role=status]')?.textContent).toBe('Waking sandbox…');
  expect(document.querySelector('[role=status] svg')).not.toBeNull();
  cleanup();

  render(
    <SandboxWakeStatus
      sandbox={{ ...sandbox, status: 'wake_failed', statusReason: 'Workspace volume missing' }}
      sessionStatus="ready"
    />,
  );
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Workspace volume missing');
});
