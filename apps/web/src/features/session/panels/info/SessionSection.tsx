import { formatBytes } from '../../composer/attachments';
import { isTerminalSessionStatus, type SessionDetail } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { formatDateTime, formatRelativeTime } from '../../../../lib/format';
import { useSessionAccess } from '../../../../lib/session-access';
import {
  SANDBOX_STATUS_LABELS,
  SANDBOX_STATUS_TONES,
  SESSION_STATUS_LABELS,
  SESSION_STATUS_TONES,
} from '../../../../lib/status';
import { useNow } from '../../../../lib/use-now';
import { AgentBadge } from '../../../../ui/AgentBadge';
import { AGENT_LABELS } from '../../../../ui/agents';
import { Button } from '../../../../ui/Button';
import { Icon } from '../../../../ui/Icon';
import { SettingsRow } from '../../../../ui/SettingsRow';
import { StatusDot } from '../../../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../../../ui/tone';
import { ConfirmDialog } from '../../ConfirmDialog';
import { SessionActivityIcon } from '../../SessionActivityIcon';
import { useDeleteSession, useStopRequested, useStopSession } from '../../use-session-actions';
import { PanelSection } from './PanelSection';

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
  const { sandbox, sandboxSharing } = session;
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
            {sandboxSharing !== undefined && (
              <span className="basis-full text-secondary text-ink-3">
                {
                  sandboxSharing.sessions.filter(({ status }) => !isTerminalSessionStatus(status))
                    .length
                }
                {' / '}
                {sandboxSharing.limit} active sessions shown
              </span>
            )}
            {sandbox.statusReason !== null && (
              <span className="basis-full text-secondary text-ink-3">{sandbox.statusReason}</span>
            )}
          </>
        )}
      </Fact>
      {sandbox?.computeLimits != null && (
        <Fact term="Resources">
          <span>
            {sandbox.computeLimits.cpus} CPU · {formatBytes(sandbox.computeLimits.memoryBytes)}{' '}
            memory
          </span>
        </Fact>
      )}
      {session.sandboxSharing !== undefined && session.sandboxSharing.sessions.length > 1 && (
        <Fact term="Shared with">
          <ul className="m-0 flex w-full flex-col gap-1.5 p-0">
            {session.sandboxSharing.sessions
              .filter(({ id }) => id !== session.id)
              .map((member) => (
                <li key={member.id} className="flex list-none items-baseline justify-between gap-2">
                  <Link
                    to="/sessions/$sessionId"
                    params={{ sessionId: member.id }}
                    className="min-w-0 break-words underline"
                  >
                    {member.title}
                  </Link>
                  <span className="text-secondary text-ink-3">
                    {SESSION_STATUS_LABELS[member.status]}
                  </span>
                </li>
              ))}
          </ul>
        </Fact>
      )}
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
 * Stop (while the session runs) and Delete (once it has ended), each behind
 * a confirmation dialog. Stop shows the stop in progress from the request
 * on, before the status says `stopping`.
 *
 * @param props - The session.
 * @returns The rows.
 */
function SessionLifecycle({ session }: { session: SessionDetail }) {
  const [confirm, setConfirm] = useState<'stop' | 'delete' | null>(null);
  const stop = useStopSession(session.id, session.sandboxId);
  const remove = useDeleteSession(session.id);
  const requested = useStopRequested(session.id, session.status, session.sandboxId);
  const permanent = session.role === 'orchestrator' && session.projectId !== null;
  const ended = isTerminalSessionStatus(session.status);
  const stopping = requested || session.status === 'stopping';
  const canStop = !ended && !stopping;
  const otherSessions =
    session.sandboxSharing?.sessions.filter(({ id }) => id !== session.id) ?? [];
  const peersActive = otherSessions.some(({ status }) => !isTerminalSessionStatus(status));
  return (
    <div className="flex flex-col">
      <SettingsRow
        label="Stop session"
        description={
          peersActive
            ? ended
              ? 'This session has ended.'
              : 'The sandbox stays available to its other sessions.'
            : session.sandboxSharing !== undefined
              ? 'Stops this agent. Sandbox compute follows its remaining sessions.'
              : stopping
                ? 'Stopping the agent, then removing the sandbox.'
                : ended
                  ? 'The sandbox has stopped.'
                  : 'Stops the agent and removes the sandbox. The workspace is kept.'
        }
        control={({ labelId, descriptionId }) => (
          <Button
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            aria-haspopup="dialog"
            aria-busy={stopping || undefined}
            disabled={!canStop}
            onClick={() => {
              stop.reset();
              setConfirm('stop');
            }}
            className="border border-line-raised! bg-surface! mobile:h-10"
          >
            {stopping ? 'Stopping…' : 'Stop'}
          </Button>
        )}
      />
      {!permanent && (
        <SettingsRow
          label="Delete session"
          description={
            ended
              ? otherSessions.length > 0
                ? 'Deletes this session’s history.'
                : 'Deletes the session and its workspace.'
              : 'Available once the session has ended.'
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
      )}
      <ConfirmDialog
        open={confirm === 'stop'}
        title="Stop this session?"
        description={
          peersActive
            ? 'The agent stops. Other sessions can keep using the sandbox.'
            : session.sandboxSharing !== undefined
              ? 'This agent stops. The sandbox stays available while another session is active.'
              : permanent
                ? 'The agent and sandbox stop. Your conversation stays in the project orchestrator.'
                : 'The agent is stopped and the sandbox removed. The workspace is kept until you delete the session.'
        }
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
        description={
          otherSessions.length > 0
            ? 'The session history is deleted. The shared workspace volume stays with the other sessions.'
            : 'The session and its workspace are deleted. This cannot be undone.'
        }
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
 * The "Session" section of the Info tab, after the mockup's sections: what is
 * known about the session (status, agent, sandbox and runner, repository,
 * creation time) and its Stop and Delete controls.
 *
 * @param props - The session.
 * @returns The section.
 */
export function SessionSection({ session }: { session: SessionDetail }) {
  const canManage = useSessionAccess()('session.manage') === null;
  const build = session.sandbox?.buildLog;
  return (
    <PanelSection title="Session">
      <SessionFacts session={session} />
      {build != null && (
        <details className="text-secondary">
          <summary className="cursor-pointer">
            Sandbox build log ({build.status === 'cached' ? 'cached image' : build.status})
          </summary>
          {build.truncated && <p className="text-ink-3">Earlier output was truncated.</p>}
          {build.output !== '' && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-code">
              {build.output}
            </pre>
          )}
        </details>
      )}
      {canManage && <SessionLifecycle session={session} />}
    </PanelSection>
  );
}
