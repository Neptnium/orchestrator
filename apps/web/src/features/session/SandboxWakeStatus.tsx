import type { SandboxSummary, SessionStatus } from '@app/protocol';
import { Spinner } from '../../ui/Spinner';

/**
 * Reports the retained workspace's sleep and wake progress in the conversation.
 *
 * @param props - The latest sandbox and session status from the session stream.
 * @returns A status line while the sandbox is sleeping or waking.
 */
export function SandboxWakeStatus({
  sandbox,
  sessionStatus,
}: {
  sandbox: SandboxSummary | null | undefined;
  sessionStatus: SessionStatus;
}) {
  if (sandbox == null) return null;
  const { status } = sandbox;
  if (status === 'wake_failed') {
    return (
      <p role="alert" className="m-0 px-7 py-2 text-secondary text-red">
        Sandbox wake-up failed{sandbox.statusReason === null ? '.' : ` · ${sandbox.statusReason}`}
      </p>
    );
  }
  if (status === 'waking' || (status === 'starting' && sessionStatus === 'ready')) {
    return (
      <p role="status" className="m-0 flex items-center gap-2 px-7 py-2 text-secondary text-ink-2">
        <Spinner />
        Waking sandbox…
      </p>
    );
  }
  if (status === 'sleeping' || status === 'idle_stopping') {
    return (
      <p role="status" className="m-0 px-7 py-2 text-secondary text-ink-3">
        {status === 'sleeping' ? 'Sandbox sleeping' : 'Sandbox going to sleep…'}
      </p>
    );
  }
  return null;
}
