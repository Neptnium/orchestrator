import { isTerminalSessionStatus, type SessionDetail } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import type { SidePanelTabProps } from '../../../shell/extensions';
import { formatDateTime, formatRelativeTime } from '../../../lib/format';
import { errorMessage } from '../../../lib/http';
import {
  SANDBOX_STATUS_LABELS,
  SANDBOX_STATUS_TONES,
  SESSION_STATUS_LABELS,
  SESSION_STATUS_TONES,
} from '../../../lib/status';
import { useNow } from '../../../lib/use-now';
import { AgentBadge } from '../../../ui/AgentBadge';
import { AGENT_LABELS } from '../../../ui/agents';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { SectionHeader } from '../../../ui/SectionHeader';
import { SettingsRow } from '../../../ui/SettingsRow';
import { StatusDot } from '../../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../../ui/tone';
import { ConfirmDialog } from '../ConfirmDialog';
import { sessionQuery } from '../queries';
import { SessionActivityIcon } from '../SessionActivityIcon';
import { useDeleteSession, useStopSession } from '../use-session-actions';

/**
 * A side panel section with a collapsible header (SPEC.md "Side panel
 * sections"): 15px ink-2 title with a chevron.
 *
 * @param props - Title and content.
 * @returns The section.
 */
function PanelSection({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  return (
    <section className="flex flex-col gap-3">
      <SectionHeader
        title={title}
        expanded={open}
        controlsId={bodyId}
        onToggle={() => {
          setOpen(!open);
        }}
      />
      <div id={bodyId} hidden={!open}>
        {children}
      </div>
    </section>
  );
}

/**
 * One fact of the Session section: a 13px ink-3 term and its value.
 *
 * @param props - Term and value.
 * @returns The pair.
 */
function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-secondary leading-5 text-ink-3">{term}</dt>
      <dd className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ui">
        {children}
      </dd>
    </>
  );
}

/**
 * Facts about the session: status, agent, sandbox and runner, repository,
 * creation time.
 *
 * @param props - The session.
 * @returns The list.
 */
function SessionFacts({ session }: { session: SessionDetail }) {
  const now = useNow(60_000);
  const { sandbox } = session;
  return (
    <dl className="m-0 grid grid-cols-[92px_minmax(0,1fr)] gap-x-3 gap-y-3.5">
      <Fact term="Status">
        <SessionActivityIcon activity={session.activity} />
        <span className={`font-medium ${TONE_TEXT_CLASS[SESSION_STATUS_TONES[session.status]]}`}>
          {SESSION_STATUS_LABELS[session.status]}
        </span>
      </Fact>
      <Fact term="Agent">
        <AgentBadge agent={session.driver} decorative />
        {AGENT_LABELS[session.driver]}
      </Fact>
      <Fact term="Sandbox">
        {sandbox === null ? (
          <span className="text-ink-3">None</span>
        ) : (
          <>
            <StatusDot tone={SANDBOX_STATUS_TONES[sandbox.status]} />
            <span className={TONE_TEXT_CLASS[SANDBOX_STATUS_TONES[sandbox.status]]}>
              {SANDBOX_STATUS_LABELS[sandbox.status]}
            </span>
            <span className="text-ink-3">
              · {sandbox.runnerConnected ? 'runner connected' : 'runner not connected'}
            </span>
            {sandbox.statusReason !== null && (
              <span className="basis-full text-secondary text-ink-3">{sandbox.statusReason}</span>
            )}
          </>
        )}
      </Fact>
      <Fact term="Repository">
        {session.repoUrl === null ? (
          <span className="text-ink-3">None</span>
        ) : (
          <a
            href={session.repoUrl}
            target="_blank"
            rel="noreferrer"
            className="mono inline-flex min-w-0 items-center gap-1 text-mono break-all"
          >
            {session.repoUrl}
            <Icon name="external" size={12} className="flex-none" />
          </a>
        )}
      </Fact>
      <Fact term="Created">
        <time dateTime={session.createdAt} title={formatDateTime(session.createdAt)}>
          {formatRelativeTime(session.createdAt, now)}
        </time>
      </Fact>
    </dl>
  );
}

/**
 * Session controls: Stop (while the session runs) and Delete (once it has
 * ended), each behind a confirmation dialog.
 *
 * @param props - The session.
 * @returns The rows.
 */
function SessionControls({ session }: { session: SessionDetail }) {
  const [confirm, setConfirm] = useState<'stop' | 'delete' | null>(null);
  const stop = useStopSession(session.id);
  const remove = useDeleteSession(session.id);
  const ended = isTerminalSessionStatus(session.status);
  const canStop = !ended && session.status !== 'stopping';
  return (
    <div className="flex flex-col">
      <SettingsRow
        label="Stop session"
        description={
          session.status === 'stopping'
            ? 'Stopping…'
            : ended
              ? 'The session has ended.'
              : 'Stops the agent and removes the sandbox. The workspace is kept.'
        }
        control={({ labelId, descriptionId }) => (
          <Button
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            aria-haspopup="dialog"
            disabled={!canStop}
            onClick={() => {
              stop.reset();
              setConfirm('stop');
            }}
            className="border border-line-raised! bg-surface! mobile:h-10"
          >
            Stop
          </Button>
        )}
      />
      <SettingsRow
        label="Delete session"
        description={
          ended ? 'Deletes the session and its workspace.' : 'Available once the session has ended.'
        }
        className="border-b-0"
        control={({ labelId, descriptionId }) => (
          <Button
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            aria-haspopup="dialog"
            disabled={!ended}
            onClick={() => {
              remove.reset();
              setConfirm('delete');
            }}
            className="border border-line-raised! bg-surface! text-red! disabled:text-ink-4! mobile:h-10"
          >
            Delete
          </Button>
        )}
      />
      <ConfirmDialog
        open={confirm === 'stop'}
        title="Stop this session?"
        description="The agent is stopped and the sandbox removed. The workspace is kept until you delete the session."
        confirmLabel="Stop session"
        pendingLabel="Stopping…"
        pending={stop.isPending}
        error={stop.error}
        onConfirm={() => {
          stop.mutate(undefined, {
            onSuccess: () => {
              setConfirm(null);
            },
          });
        }}
        onClose={() => {
          setConfirm(null);
        }}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        title="Delete this session?"
        description="The session and its workspace are deleted. This cannot be undone."
        confirmLabel="Delete session"
        pendingLabel="Deleting…"
        destructive
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          remove.mutate(undefined, {
            onSuccess: () => {
              setConfirm(null);
            },
          });
        }}
        onClose={() => {
          setConfirm(null);
        }}
      />
    </div>
  );
}

/**
 * The side panel's Info tab: what is known about the session today (status,
 * agent, sandbox, repository, creation time) and its controls (Stop, Delete).
 *
 * @param props - Session id.
 * @returns The tab content.
 */
export function InfoTab({ sessionId }: SidePanelTabProps) {
  const { data: session, error } = useQuery(sessionQuery(sessionId));
  if (session === undefined) {
    return error === null ? (
      <p className="m-0 text-secondary text-ink-3">Loading…</p>
    ) : (
      <p role="alert" className="m-0 text-secondary text-red">
        Could not load this session: {errorMessage(error)}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-7">
      <PanelSection title="Session">
        <SessionFacts session={session} />
      </PanelSection>
      <PanelSection title="Session controls">
        <SessionControls session={session} />
      </PanelSection>
    </div>
  );
}
