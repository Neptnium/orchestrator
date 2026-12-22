import {
  PromptRequestSchema,
  isTerminalSessionStatus,
  type AttachmentRef,
  type SessionDetail,
  type SessionEvent,
  type SessionStatus,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useMemo, useState, type ReactNode } from 'react';
import { mergeEvents } from '../../../lib/event-log';
import { ApiRequestError, errorMessage } from '../../../lib/http';
import { canSendPrompt, isTurnRunning } from '../../../lib/status';
import { AccountPicker } from '../../agent-accounts/AccountPicker';
import { meQuery } from '../../auth/queries';
import { cancelTurn, selectSessionAccount } from '../api';
import { driversQuery, sessionKeys } from '../queries';
import {
  cancelQueuedPrompt,
  editQueuedPrompt,
  fetchQueueEvents,
  reorderQueuedPrompts,
  sendComposedPrompt,
} from './api';
import { ApprovalMenu } from './ApprovalMenu';
import { AttachmentChips } from './AttachmentChips';
import { draftsReady } from './attachments';
import { agentChoices, latestModelReport } from './catalog';
import { Composer, type ComposerAction } from './Composer';
import { ComposerStatus } from './ComposerStatus';
import { ModelPicker } from './ModelPicker';
import { agentOptionsPatch, ruleDecidesInAuto } from './settings';
import {
  previewQueueChange,
  promptQueue,
  promptStarted,
  type QueueChange,
  type SentPrompt,
} from './queue';
import { QueueStrip } from './QueueStrip';
import { SharedComposerNotice } from './SharedComposerNotice';
import { useComposerLease } from './use-composer-lease';
import { useAttachmentDrafts, type Uploader } from './use-attachment-drafts';
import { useSessionSettings } from './use-session-settings';
import { isUsageLimitRefusal, UsageLimitBanner } from '../../admin-usage/UsageLimitBanner';

/**
 * Placeholder of the message box, which also explains why it is disabled.
 *
 * @param status - Session status.
 * @returns The placeholder.
 */
export function placeholderFor(status: SessionStatus): string {
  switch (status) {
    case 'provisioning':
      return 'The sandbox is starting…';
    case 'stopping':
      return 'The session is stopping…';
    case 'stopped':
    case 'crashed':
    case 'failed':
      return 'This session has ended.';
    case 'running':
    case 'waiting_permission':
      return 'Next message you send will be queued';
    case 'ready':
      return 'Message the agent';
  }
}

/**
 * Error line of a failed request, with what was attempted.
 *
 * @param action - What failed ("Sending failed").
 * @param error - The error.
 * @returns The line.
 */
function failure(action: string, error: unknown): string {
  return `${action}: ${errorMessage(error)}`;
}

/** A prompt on its way to `POST /prompts`, with what to forget once it is accepted. */
interface OutgoingPrompt {
  /** Prompt text, trimmed. */
  text: string;
  /** References of the attached files. */
  attachments: AttachmentRef[];
  /** The message box's text when sent: cleared only if unchanged since. */
  typed: string;
  /** Keys of the attached files sent, released once accepted. */
  draftKeys: string[];
}

/** Props of {@link SessionComposer}. */
export interface SessionComposerProps {
  /** Session the prompts go to. */
  sessionId: string;
  /** Its snapshot, undefined while loading. */
  session: SessionDetail | undefined;
  /** The reader can send new prompts through a link. */
  promptOnly?: boolean;
  /**
   * Current status (the snapshot's, or folded from the events while loading);
   * the page passes `stopping` from the user's stop request on.
   */
  status: SessionStatus;
  /** The session's events, in seq order. */
  events: readonly SessionEvent[];
  /** Last sequence included in the initial stream snapshot, once received. */
  replayThrough: number | null;
  /** Background task strip from the conversation. */
  backgroundTasks?: ReactNode;
  /** Uploads one file; `POST /api/attachments` by default (tests pass a stub). */
  upload?: Uploader;
}

/**
 * The composer of a session page, wired to the composer API: model pill and
 * picker (the catalog and the session's own `agent.models`; the driver is
 * fixed), approval menu, queued prompts with cancel (from the events, so
 * they survive a reload), the stop button while a turn runs, and
 * attachments uploaded before sending and sent as references.
 *
 * @param props - Session id, snapshot, status and events.
 * @returns The composer.
 */
export function SessionComposer({
  sessionId,
  session,
  promptOnly = false,
  status,
  events,
  replayThrough,
  backgroundTasks,
  upload,
}: SessionComposerProps) {
  const [text, setText] = useState('');
  const [sent, setSent] = useState<SentPrompt[]>([]);
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  const [refetchedQueueEvents, setRefetchedQueueEvents] = useState<readonly SessionEvent[]>([]);
  const [queueNotice, setQueueNotice] = useState<{ message: string } | null>(null);
  const viewerId = useQuery(meQuery()).data?.id;
  const enabled = canSendPrompt(status);
  // Link writers observe the lease. Only member writers can claim it.
  const composerLease = useComposerLease(
    sessionId,
    viewerId,
    enabled,
    session?.multipleWriters === true,
    promptOnly ? '' : text,
  );
  const drafts = useAttachmentDrafts(upload);
  const settings = useSessionSettings(sessionId, session, events);
  const drivers = useQuery(
    driversQuery(
      session?.projectId,
      session?.accountId ?? undefined,
      session?.accountOrganizationId,
    ),
  );
  const client = useQueryClient();
  const selectAccount = useMutation({
    mutationFn: (accountId: string) => selectSessionAccount(sessionId, accountId),
    onSuccess: (next) => {
      client.setQueryData(sessionKeys.session(sessionId), next);
    },
  });

  const send = useMutation({
    mutationFn: async (prompt: OutgoingPrompt & { afterSeq: number }) => {
      if (!promptOnly) await composerLease.beforeSend();
      return sendComposedPrompt(
        sessionId,
        prompt.text,
        prompt.attachments.map((ref) => ref.id),
      );
    },
    onError: composerLease.refreshOnConflict,
    onSuccess: ({ commandId }, { text: sentText, attachments, typed, draftKeys, afterSeq }) => {
      setSent((current) => [...current, { commandId, text: sentText, attachments, afterSeq }]);
      // Only what was sent: text typed and files added meanwhile stay for the next message.
      setText((current) => (current === typed ? '' : current));
      drafts.release(draftKeys);
    },
  });
  // Removing a file deletes it on the server, and a prompt naming a deleted
  // file is refused: the files of the prompt on its way stay until it settles.
  const sendingKeys = useMemo(
    () => new Set(send.isPending ? send.variables.draftKeys : []),
    [send.isPending, send.variables],
  );
  const stop = useMutation({ mutationFn: () => cancelTurn(sessionId) });
  const cancelPrompt = useMutation({
    mutationFn: (commandId: string) => cancelQueuedPrompt(sessionId, commandId),
    onMutate: (commandId) => {
      setCancelling((current) => new Set(current).add(commandId));
    },
    onError: (_error, commandId) => {
      setCancelling((current) => {
        const next = new Set(current);
        next.delete(commandId);
        return next;
      });
    },
  });

  const queueEvents = useMemo(
    () => mergeEvents(events, refetchedQueueEvents),
    [events, refetchedQueueEvents],
  );
  const changeQueue = useMutation({
    mutationFn: (change: QueueChange) =>
      change.kind === 'edit'
        ? editQueuedPrompt(sessionId, change.commandId, change.text)
        : reorderQueuedPrompts(sessionId, change.promptCommandIds),
    onError: (error) => {
      setQueueNotice({ message: errorMessage(error) });
      if (!(error instanceof ApiRequestError) || error.status !== 409) return;
      void client.invalidateQueries({ queryKey: sessionKeys.session(sessionId) });
      void fetchQueueEvents(sessionId, queueEvents.at(-1)?.seq ?? 0)
        .then((fresh) => {
          setRefetchedQueueEvents((previous) => mergeEvents(previous, fresh));
        })
        .catch(() => {
          // The live stream still reconciles the queue when it reconnects.
        });
    },
  });
  useEffect(() => {
    if (queueNotice === null) return;
    const timeout = setTimeout(() => {
      setQueueNotice(null);
    }, 4000);
    return () => {
      clearTimeout(timeout);
    };
  }, [queueNotice]);

  const driver = session?.driver;
  const selectionSeq = session?.accountSelectionSeq ?? 0;
  const report = useMemo(
    () =>
      driver === undefined
        ? null
        : latestModelReport(
            events.filter((event) => event.seq > selectionSeq),
            driver,
          ),
    [events, driver, selectionSeq],
  );
  const terminal = isTerminalSessionStatus(status);
  const changeId = changeQueue.data?.commandId;
  const awaitingQueueChange =
    changeQueue.isPending ||
    (changeId !== undefined &&
      !queueEvents.some(
        (event) =>
          (event.type === 'prompt.edited' || event.type === 'prompts.reordered') &&
          event.payload.commandId === changeId,
      ));
  const queue = useMemo(() => {
    if (terminal) return [];
    const entries = promptQueue(queueEvents, sent);
    return awaitingQueueChange && changeQueue.variables !== undefined
      ? previewQueueChange(entries, changeQueue.variables)
      : entries;
  }, [terminal, queueEvents, sent, awaitingQueueChange, changeQueue.variables]);
  const refreshSettingsConflict = useEffectEvent(() => {
    composerLease.refreshOnConflict(settings.error);
  });
  useEffect(() => {
    refreshSettingsConflict();
  }, [settings.error]);
  const running = isTurnRunning(status);
  // The runner applies settings once it has started and announced them (the
  // server answers 409 before); after the session ended there is nothing to change.
  const configurable = enabled && !composerLease.blocked;
  const settingsReason = composerLease.blocked
    ? 'Another writer is using the composer.'
    : status === 'provisioning'
      ? 'Available once the agent has started.'
      : status === 'stopping'
        ? 'The session is stopping.'
        : 'This session has ended.';
  const parsed = PromptRequestSchema.safeParse({ text });
  const filesReady = draftsReady(drafts.drafts);
  // A prompt sent before the runner applied a settings change could start its
  // turn under the old approval mode (or model): it waits for `session.configured`.
  const canSubmit =
    enabled &&
    !composerLease.blocked &&
    parsed.success &&
    filesReady &&
    !settings.applying &&
    !send.isPending &&
    !selectAccount.isPending;
  const submitHint = settings.applying
    ? 'Waiting for the agent to apply the new settings'
    : filesReady
      ? undefined
      : 'Wait for the files to finish uploading';
  const action: ComposerAction =
    !promptOnly && running && text.trim() === '' && drafts.drafts.length === 0
      ? 'stop'
      : running
        ? 'queue'
        : 'send';

  const errors = [
    ...drafts.notices,
    ...drafts.drafts.flatMap((draft) =>
      draft.status === 'failed'
        ? [`${draft.name} could not be uploaded: ${draft.error ?? ''}`]
        : [],
    ),
    ...(send.error === null || isUsageLimitRefusal(send.error)
      ? []
      : [failure('Sending failed', send.error)]),
    ...(stop.error === null ? [] : [failure('The turn could not be stopped', stop.error)]),
    ...(cancelPrompt.error === null
      ? []
      : [
          // A 409 has several causes (runner without the feature, session not
          // taking input...): "already started" only when the events say so.
          promptStarted(events, cancelPrompt.variables)
            ? 'That message has already started, it can no longer be cancelled.'
            : failure('The message could not be cancelled', cancelPrompt.error),
        ]),
    ...(selectAccount.error === null
      ? []
      : [failure('Account could not be changed', selectAccount.error)]),
    ...(settings.error === null ? [] : [failure('The setting was not changed', settings.error)]),
  ];

  return (
    <Composer
      backgroundTasks={backgroundTasks}
      statusRegion={
        <ComposerStatus
          queue={queue}
          events={events}
          replayThrough={replayThrough}
          cancelling={cancelling}
          sending={send.isPending}
          drafts={drafts.drafts}
        />
      }
      text={text}
      onTextChange={setText}
      placeholder={placeholderFor(status)}
      disabled={!enabled}
      readOnly={composerLease.blocked}
      working={running}
      action={action}
      canSubmit={canSubmit}
      submitHint={submitHint}
      busy={action === 'stop' ? stop.isPending : send.isPending}
      onSubmit={() => {
        if (!parsed.success || composerLease.blocked) return;
        const sentDrafts = drafts.drafts.filter((draft) => draft.ref !== null);
        send.mutate({
          text: parsed.data.text,
          attachments: sentDrafts.flatMap((draft) => (draft.ref === null ? [] : [draft.ref])),
          typed: text,
          afterSeq: events.at(-1)?.seq ?? 0,
          draftKeys: sentDrafts.map((draft) => draft.key),
        });
      }}
      onStop={() => {
        stop.mutate();
      }}
      onFiles={drafts.add}
      attachments={
        <AttachmentChips
          drafts={drafts.drafts}
          locked={sendingKeys}
          onRemove={(key) => {
            if (!sendingKeys.has(key)) drafts.remove(key);
          }}
          onRetry={drafts.retry}
        />
      }
      above={
        <div className="relative">
          <div role="status" className="pointer-events-none absolute right-4 bottom-full z-10 mb-2">
            {queueNotice !== null && (
              <span className="block rounded-control bg-surface-2 px-3 py-2 text-secondary text-ink shadow-popover">
                {queueNotice.message}
              </span>
            )}
          </div>
          <UsageLimitBanner sessionId={sessionId} refusal={send.error} />
          {composerLease.shared && (
            <SharedComposerNotice
              lease={composerLease.lease}
              viewerId={viewerId}
              canTakeOver={!promptOnly && composerLease.canTakeOver}
              takingOver={composerLease.takingOver}
              error={composerLease.notice}
              onTakeOver={composerLease.takeOver}
            />
          )}
          {!promptOnly && (
            <QueueStrip
              entries={queue}
              cancelling={cancelling}
              canCancel={enabled}
              canManage={enabled && session?.supportsPromptQueueManagement === true}
              updating={awaitingQueueChange}
              viewerId={viewerId}
              onChange={(change) => {
                setQueueNotice(null);
                changeQueue.mutate(change);
              }}
              onCancel={(commandId) => {
                cancelPrompt.mutate(commandId);
              }}
            />
          )}
        </div>
      }
      modelControl={
        !promptOnly &&
        driver !== undefined && (
          <>
            <ModelPicker
              agents={agentChoices({
                catalog: { drivers: drivers.data, failed: drivers.isError },
                lockedDriver: driver,
                report,
              })}
              value={{
                driver,
                model: settings.settings.model,
                effort: settings.settings.effort,
                agentOptions: settings.settings.agentOptions,
              }}
              onChange={(next) => {
                const current = settings.settings;
                const agentOptions = agentOptionsPatch(
                  current.agentOptions,
                  next.agentOptions ?? {},
                );
                const modelChanged = next.model !== current.model || next.effort !== current.effort;
                settings.change({
                  ...(modelChanged || agentOptions === undefined
                    ? { model: next.model, effort: next.effort }
                    : {}),
                  ...(agentOptions === undefined ? {} : { agentOptions }),
                });
              }}
              disabled={!configurable}
              disabledReason={settingsReason}
              pending={
                settings.pending.model || settings.pending.effort || settings.pending.agentOptions
              }
              onRetry={() => {
                void drivers.refetch();
              }}
            />
            {session?.accountSwitchable === true && !terminal && (
              <AccountPicker
                driver={driver}
                model={session.model}
                modelGatewayApi={session.modelGatewayApi}
                organizationId={session.accountOrganizationId}
                value={session.accountId}
                onChange={(id) => {
                  if (id !== undefined && id !== session.accountId) selectAccount.mutate(id);
                }}
                apiOnly
                disabled={
                  status !== 'ready' ||
                  composerLease.blocked ||
                  selectAccount.isPending ||
                  send.isPending ||
                  queue.length > 0
                }
              />
            )}
          </>
        )
      }
      approvalControl={
        !promptOnly &&
        session !== undefined && (
          <ApprovalMenu
            driver={session.driver}
            ruleDecides={ruleDecidesInAuto(events)}
            value={settings.settings.approvalMode}
            onChange={(approvalMode) => {
              settings.change({ approvalMode });
            }}
            pending={settings.pending.approvalMode}
            disabled={!configurable}
            disabledReason={settingsReason}
          />
        )
      }
      errors={errors}
      onDismissErrors={() => {
        drafts.dismissNotices();
        // Only failed requests: resetting one in flight would forget it (and
        // re-enable Send while the prompt is still on its way).
        for (const request of [send, stop, cancelPrompt, selectAccount]) {
          if (request.isError) request.reset();
        }
        settings.dismissError();
      }}
    />
  );
}
