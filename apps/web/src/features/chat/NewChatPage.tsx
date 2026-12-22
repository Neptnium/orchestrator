/*
 * Layout adapted from NewChatPage and ChatWorkspace, Copyright 2026 Untrivial.
 * Licensed under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0).
 */
import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  APP_DISPLAY_NAME,
  MAX_SESSION_NAME_LENGTH,
  normalizeAgentOptions,
  PromptRequestSchema,
  type PromptRequest,
  type SessionDetail,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useOnboardingExample } from '../onboarding/example-task';
import { errorMessage } from '../../lib/http';
import { ContentPanel } from '../../shell/ContentPanel';
import { useShellLayout } from '../../shell/layout';
import { TopBar } from '../../shell/TopBar';
import { Button } from '../../ui/Button';
import { createSession, fetchSession } from '../session/api';
import { sendComposedPrompt } from '../session/composer/api';
import { AttachmentChips } from '../session/composer/AttachmentChips';
import { draftsReady } from '../session/composer/attachments';
import { agentChoices } from '../session/composer/catalog';
import { Composer } from '../session/composer/Composer';
import { ModelPicker, type ModelSelection } from '../session/composer/ModelPicker';
import { agentOptionsField } from '../session/composer/settings';
import { useAttachmentDrafts } from '../session/composer/use-attachment-drafts';
import { useDraftAgentOptions } from '../session/composer/use-draft-agent-options';
import { driversQuery, sessionKeys } from '../session/queries';

/**
 * Waits for the first runner handshake, which announces attachment support.
 * The prompt endpoint can accept plain text as soon as the session exists.
 * @param session - The newly created session or the last state seen on retry.
 * @returns The latest session once it can receive attachments.
 * @throws When the sandbox fails to connect in time, or a request fails.
 */
async function waitForAttachmentRunner(session: SessionDetail): Promise<SessionDetail> {
  const deadline = Date.now() + 120_000;
  let current = session;
  while (current.status === 'provisioning' && current.sandbox?.runnerConnected !== true) {
    if (Date.now() >= deadline)
      throw new Error('The sandbox is still starting. Try sending again.');
    await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    current = await fetchSession(session.id);
  }
  return current;
}

/**
 * Starts a project-less chat with the shared composer and opens the session
 * once its first message is queued.
 * @returns The new chat page.
 */
export function NewChatPage() {
  const exampleTask = useOnboardingExample();
  return <NewChatDraft key={exampleTask} exampleTask={exampleTask} />;
}

function NewChatDraft({ exampleTask }: { exampleTask: string }) {
  const { isMobile } = useShellLayout();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const composer = useRef<HTMLDivElement>(null);
  const sending = useRef(false);
  const [text, setText] = useState(exampleTask);
  const [choice, setChoice] = useState<ModelSelection>();
  const [created, setCreated] = useState<SessionDetail>();
  const drafts = useAttachmentDrafts();
  const drivers = useQuery(driversQuery());
  const offered = drivers.data?.filter((driver) => driver.available) ?? [];
  const selectedDriver = offered.find((driver) => driver.id === choice?.driver) ?? offered[0];
  const agents = agentChoices({ catalog: { drivers: drivers.data, failed: drivers.isError } });
  const draft: ModelSelection | undefined =
    selectedDriver === undefined
      ? undefined
      : choice?.driver === selectedDriver.id
        ? choice
        : { driver: selectedDriver.id, model: null, effort: null };
  // With its agent options (`{}`: none on), so the picker offers them here as
  // in a running session; they are sent at creation and apply before the
  // first turn. A draft keeps only what the catalog offers now for its model,
  // and the page says when one was removed.
  const drafted = useDraftAgentOptions(agents, created === undefined ? draft : undefined);
  const selection: ModelSelection | undefined =
    created !== undefined
      ? {
          driver: created.driver,
          model: created.model,
          effort: created.effort,
          agentOptions: normalizeAgentOptions(created.agentOptions),
        }
      : draft && { ...draft, agentOptions: drafted.agentOptions };
  const needsModel =
    created === undefined &&
    selectedDriver?.explicitModelRequired === true &&
    selection?.model === null;
  const canStart = selection !== undefined && !needsModel;
  const prompt = PromptRequestSchema.safeParse({
    text,
    attachmentIds: drafts.drafts.flatMap(({ ref }) => (ref === null ? [] : [ref.id])),
  });
  const ready = draftsReady(drafts.drafts);

  const send = useMutation({
    mutationFn: async ({ text, attachmentIds }: PromptRequest) => {
      let session = created;
      if (session === undefined && selection !== undefined) {
        const [firstLine = text] = text.split('\n', 1);
        const name = firstLine.slice(0, MAX_SESSION_NAME_LENGTH).trim();
        const { agentOptions, ...agent } = selection;
        session = await createSession({
          name,
          ...agent,
          // Chosen here, stored with the session, applied before its first turn.
          ...agentOptionsField(agentOptions),
          ...(selection.driver === 'aider' ? { approvalMode: 'auto_approve' } : {}),
        });
        setCreated(session);
        queryClient.setQueryData(sessionKeys.session(session.id), session);
        void queryClient.invalidateQueries({ queryKey: sessionKeys.sessions });
      }
      if (session === undefined) throw new Error('Choose an agent to start a chat.');
      if (attachmentIds.length > 0) {
        session = await waitForAttachmentRunner(session);
        setCreated(session);
        queryClient.setQueryData(sessionKeys.session(session.id), session);
      }
      await sendComposedPrompt(session.id, text, attachmentIds);
      return session.id;
    },
    onSettled: () => {
      sending.current = false;
    },
  });

  useEffect(() => {
    document.title = `New chat · ${APP_DISPLAY_NAME}`;
  }, []);
  useEffect(() => {
    if (!isMobile) composer.current?.querySelector('textarea')?.focus();
  }, [isMobile]);
  useEffect(() => {
    if (!isMobile && send.isError && document.activeElement === document.body) {
      composer.current?.querySelector('textarea')?.focus();
    }
  }, [isMobile, send.isError]);

  return (
    <>
      <TopBar page={{ kind: 'page' }} />
      <ContentPanel>
        <div className="flex min-w-0 flex-1 overflow-y-auto px-6 py-8 mobile:px-3">
          <div ref={composer} className="m-auto w-full max-w-2xl">
            <h1 className="m-0 mb-5 text-center text-2xl font-normal tracking-tight sm:text-3xl">
              What can I help with?
            </h1>
            <Composer
              text={text}
              onTextChange={setText}
              placeholder="Ask anything…"
              disabled={send.isPending}
              action="send"
              canSubmit={canStart && prompt.success && ready}
              {...(!ready
                ? { submitHint: 'Wait for uploads to finish or remove failed attachments.' }
                : {})}
              busy={send.isPending}
              onSubmit={() => {
                if (sending.current || !canStart || !prompt.success || !ready) return;
                sending.current = true;
                send.mutate(prompt.data, {
                  onSuccess: (sessionId) => {
                    void navigate({
                      to: '/sessions/$sessionId',
                      params: { sessionId },
                      replace: true,
                    });
                  },
                });
              }}
              onStop={() => undefined}
              onFiles={drafts.add}
              statusRegion={
                <span role="status" className="sr-only">
                  {send.isPending ? 'Sending message…' : ''}
                </span>
              }
              attachments={
                <AttachmentChips
                  drafts={drafts.drafts}
                  {...(send.isPending
                    ? { locked: new Set(drafts.drafts.map(({ key }) => key)) }
                    : {})}
                  onRemove={drafts.remove}
                  onRetry={drafts.retry}
                />
              }
              modelControl={
                selection !== undefined && (
                  <ModelPicker
                    agents={agents}
                    value={selection}
                    onChange={setChoice}
                    disabled={send.isPending || created !== undefined}
                    onRetry={() => void drivers.refetch()}
                  />
                )
              }
              errors={
                send.error === null ? drafts.notices : [...drafts.notices, errorMessage(send.error)]
              }
            />
            {drafted.removedNote !== null && (
              <p role="status" className="mt-3 mb-0 text-center text-secondary text-ink-3">
                {drafted.removedNote}
              </p>
            )}
            {needsModel && (
              <p role="status" className="mt-3 mb-0 text-center text-secondary text-ink-3">
                Choose a model to send your message.
              </p>
            )}
            {selection === undefined && (
              <div className="mt-3 flex flex-wrap items-center justify-center gap-x-2 text-secondary text-ink-3">
                {drivers.isPending ? (
                  <span role="status">Loading agents…</span>
                ) : drivers.isError ? (
                  <>
                    <span role="alert">Could not load agents.</span>
                    <Button touchTarget onClick={() => void drivers.refetch()}>
                      Retry
                    </Button>
                  </>
                ) : (
                  <>
                    <span>No agent account connected.</span>
                    <Link
                      to={AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}
                      className="inline-flex items-center rounded-control text-ink underline mobile:min-h-10"
                    >
                      Agent accounts settings
                    </Link>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </ContentPanel>
    </>
  );
}
