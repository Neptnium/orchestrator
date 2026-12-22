import { AccountPicker } from '../agent-accounts/AccountPicker';
import {
  modelProvider,
  AGENT_DRIVER_LABELS,
  AGENT_OPTION_NAMES,
  APPROVAL_MODE_INFO,
  normalizeAgentOptions,
  PromptRequestSchema,
  type ApprovalMode,
  type OrchestratorHome as OrchestratorHomeData,
  type OrchestratorSuggestion,
  type RoleAgent,
  type SessionAgentChoice,
  type SessionSummary,
} from '@app/protocol';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Icon, type IconName } from '../../ui/Icon';
import { ApprovalMenu } from '../session/composer/ApprovalMenu';
import { AttachmentChips } from '../session/composer/AttachmentChips';
import { sendComposedPrompt } from '../session/composer/api';
import { draftsReady } from '../session/composer/attachments';
import { agentChoices, initialModelId } from '../session/composer/catalog';
import { useDraftAgentOptions } from '../session/composer/use-draft-agent-options';
import { Composer } from '../session/composer/Composer';
import {
  ConnectAgentLink,
  ModelPicker,
  type ModelSelection,
} from '../session/composer/ModelPicker';
import { useAttachmentDrafts } from '../session/composer/use-attachment-drafts';
import { driversQuery } from '../session/queries';
import { ensureOrchestrator, isNotFound } from './api';
import { orchestratorKeys } from './queries';
import { RunnerWaitError, waitForRunner } from './wait-for-runner';

/** Placeholder of the home's composer (V2OrchestratorHome.html). */
export const HOME_PLACEHOLDER = 'Ask anything about this project';

/** Icon of each default suggestion (V2OrchestratorHome.html); others get the sparkle. */
const SUGGESTION_ICONS: Readonly<Record<string, IconName>> = {
  'review-changes': 'scan',
  'add-tests': 'flask',
  'trace-request': 'route',
  'simplify-code': 'sparkle',
};

/** What the picker says while a driver's model list is unknown. */
const UNKNOWN_MODELS_HINT =
  'It appears once a session of this agent has started. The orchestrator uses the default model.';

/** Which step of the first prompt failed. */
type StartStage = 'start' | 'settings' | 'wait' | 'send';

/** The agent settings the home sends, or a session runs with. */
type AgentSettings = ModelSelection & { approvalMode: ApprovalMode };

/**
 * The session runs with settings that differ from what the composer shows:
 * it existed with other settings, or the project's settings changed since
 * the home read them.
 */
class OtherSettings extends Error {
  /**
   * Keeps the session's settings.
   *
   * @param settings - What the session runs with.
   */
  constructor(readonly settings: AgentSettings) {
    super('The orchestrator runs with other settings than the composer shows');
  }
}

/**
 * The settings a session runs with.
 *
 * @param session - The session.
 * @returns Its agent, model, effort, approval mode and agent options.
 */
function settingsOf(session: SessionSummary): AgentSettings {
  const { driver, model, effort, approvalMode } = session;
  return {
    driver,
    model,
    effort,
    approvalMode,
    agentOptions: normalizeAgentOptions(session.agentOptions),
  };
}

/**
 * Checks that the session runs with the settings the composer shows.
 *
 * @param session - The last session snapshot.
 * @param asked - The settings submitted from the composer.
 * @throws StartFailure if the agent, model, effort, approval mode or agent
 *   options differ.
 */
function verifySettings(session: SessionSummary, asked: AgentSettings): void {
  const actual = settingsOf(session);
  if (
    actual.driver !== asked.driver ||
    actual.model !== asked.model ||
    actual.effort !== asked.effort ||
    actual.approvalMode !== asked.approvalMode ||
    AGENT_OPTION_NAMES.some(
      (name) => actual.agentOptions?.[name] !== normalizeAgentOptions(asked.agentOptions)[name],
    )
  ) {
    throw new StartFailure('settings', new OtherSettings(actual));
  }
}

/** Failure of the first prompt, with the request that failed. */
class StartFailure extends Error {
  /**
   * Wraps the error of one of the two requests.
   *
   * @param stage - `start`: creating the session; `settings`: it runs
   *   with other settings than shown; `wait`: waiting for its runner (a
   *   prompt with files); `send`: posting the prompt.
   * @param cause - The request's error.
   */
  constructor(
    readonly stage: StartStage,
    override readonly cause: unknown,
  ) {
    super(errorMessage(cause));
  }
}

/**
 * The line the composer shows for a failed first prompt.
 *
 * @param error - What the mutation threw.
 * @returns The message.
 */
function failureText(error: unknown): string {
  if (!(error instanceof StartFailure))
    return `The orchestrator did not start: ${errorMessage(error)}`;
  if (error.stage === 'settings' && error.cause instanceof OtherSettings) {
    const { driver, approvalMode } = error.cause.settings;
    return (
      `The orchestrator runs with ${AGENT_DRIVER_LABELS[driver]} in ` +
      `${APPROVAL_MODE_INFO[approvalMode].label}, not the settings shown: your message was not ` +
      'sent. The composer now shows its settings; send again to use them, or change them in its ' +
      'chat.'
    );
  }
  if (error.stage === 'wait' && error.cause instanceof RunnerWaitError) return error.message;
  if (error.stage !== 'start') {
    return `The orchestrator started, but your message was not sent: ${error.message}`;
  }
  return isNotFound(error.cause)
    ? 'This server has no orchestrator for this project.'
    : `The orchestrator did not start: ${error.message}`;
}

/** What the first prompt sends. */
interface FirstPrompt {
  /** The prompt, trimmed. */
  text: string;
  /** Uploaded attachments, in display order. */
  attachmentIds: string[];
  /** Keys of the drafts it carries, released once sent. */
  draftKeys: string[];
}

/** Props of {@link OrchestratorHome}. */
export interface OrchestratorHomeProps {
  /** The project. */
  projectId: string;
  /** The dormant conversation and suggestions. */
  home: OrchestratorHomeData;
  /**
   * The project's orchestrator agent (`projectRoleAgent`, the Agents tab):
   * what the composer shows until the user picks another agent or mode.
   */
  agent: RoleAgent;
  /** Called once the first prompt was accepted, with the orchestrator session. */
  onStarted: (session: SessionSummary) => void;
  /**
   * Told whether the home holds something the user has not sent yet (text,
   * files, or a send on its way), so the page keeps the home up while it does.
   */
  onDraftChange?: (held: boolean) => void;
}

/**
 * The orchestrator's home (V2OrchestratorHome.html): "What do you want to
 * work on?", the suggestions, and the composer with the orchestrator's
 * agent, model, effort and approval mode.
 *
 * @remarks
 * The composer starts with the project's orchestrator agent, model, effort
 * and approval mode, and follows a change of them until the user picks
 * another agent (or mode) in the composer. Sending leaves out what the user
 * did not change (the picker's agent, model and effort as one choice, the
 * approval mode as another): the server takes it from the project's
 * settings when it creates the session, so settings changed elsewhere are
 * never sent stale. Opening the home reserves the conversation.
 * Sending starts its sandbox
 * and then posts the prompt to it, as to any session. A
 * suggestion only fills the composer. A prompt with files waits for the
 * session's runner first: the server takes attachments only once the runner
 * announced it handles them. An existing session is returned as it is: when
 * its settings differ from the composer's, including after a runner wait,
 * nothing is sent, the composer
 * takes the session's settings and says so, and sending again accepts them.
 * When the prompt fails after the session was
 * created, the home stays with the text and the files: sending again finds
 * that session and posts the prompt once more. While a send is on its way
 * the draft is locked (text, files, suggestions, settings): what the
 * request does not carry could not be kept.
 *
 * @param props - Project, home, the project's orchestrator agent, the
 *   callback for the started session and the draft's report.
 * @returns The home.
 */
export function OrchestratorHome({
  projectId,
  home,
  agent,
  onStarted,
  onDraftChange,
}: OrchestratorHomeProps) {
  const queryClient = useQueryClient();
  const [accountId, setAccountId] = useState<string>();
  const drivers = useQuery({
    ...driversQuery(projectId, accountId),
    placeholderData: keepPreviousData,
  });
  const drafts = useAttachmentDrafts();
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<ModelSelection | null>(null);
  const [chosenMode, setApprovalMode] = useState<ApprovalMode | null>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const preferred: ModelSelection = chosen ?? {
    driver: agent.driver,
    model: agent.model,
    effort: agent.effort,
  };
  const choices = agentChoices({
    catalog: {
      drivers: drivers.data?.filter(
        ({ explicitModelRequired, models }) => !explicitModelRequired || models.length > 0,
      ),
      failed: drivers.isError,
    },
  });
  const preferredAvailable = choices.some(
    (choice) => choice.id === preferred.driver && choice.available === true,
  );
  const fallback = preferredAvailable ? undefined : choices.find((choice) => choice.available);
  const draft: ModelSelection | undefined = preferredAvailable
    ? preferred
    : fallback && { driver: fallback.id, model: initialModelId(fallback), effort: null };
  // With its agent options (`{}`: none on), so the picker offers them here as
  // in a running session; the first start sends them with the rest. Only what
  // the catalog offers now for the model: a refresh, another account or
  // another model can take an option away, and the home then says so.
  const drafted = useDraftAgentOptions(choices, draft);
  const selection: ModelSelection | undefined = draft && {
    ...draft,
    agentOptions: drafted.agentOptions,
  };
  const selectedAccountId = fallback === undefined ? accountId : undefined;
  const approvalMode =
    selection?.driver === 'aider' ? 'auto_approve' : (chosenMode ?? agent.approvalMode);

  // Waiting for a runner stops when the home goes away (created here: StrictMode remounts).
  const leaving = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    leaving.current = controller;
    return () => {
      controller.abort();
    };
  }, []);
  const [waitingForRunner, setWaitingForRunner] = useState(false);

  const start = useMutation({
    mutationFn: async ({
      prompt,
      asked,
      choice,
    }: {
      prompt: FirstPrompt;
      asked: AgentSettings;
      choice: SessionAgentChoice;
    }) => {
      let started: Awaited<ReturnType<typeof ensureOrchestrator>>;
      try {
        started = await ensureOrchestrator(projectId, choice, home.session?.id, asked.agentOptions);
      } catch (error) {
        throw new StartFailure('start', error);
      }
      // An existing session keeps its settings: never send under others than shown.
      verifySettings(started.session, asked);
      if (choice.accountId !== undefined && started.session.accountId !== choice.accountId)
        throw new StartFailure(
          'start',
          new Error('The active orchestrator uses a different account'),
        );
      if (prompt.attachmentIds.length > 0) {
        let ready: SessionSummary;
        setWaitingForRunner(true);
        try {
          ready = await waitForRunner(started.session.id, leaving.current?.signal);
        } catch (error) {
          throw new StartFailure('wait', error);
        } finally {
          setWaitingForRunner(false);
        }
        verifySettings(ready, asked);
      }
      try {
        await sendComposedPrompt(started.session.id, prompt.text, prompt.attachmentIds);
      } catch (error) {
        throw new StartFailure('send', error);
      }
      return started;
    },
    onError: (error) => {
      // Show what the session runs with: sending again accepts it.
      if (!(error instanceof StartFailure) || !(error.cause instanceof OtherSettings)) return;
      const { approvalMode: mode, ...selected } = error.cause.settings;
      setChosen(selected);
      setApprovalMode(mode);
    },
    onSuccess: async (started, { prompt }) => {
      // A read of the home still on its way predates the session: it must not overwrite it.
      await queryClient.cancelQueries({ queryKey: orchestratorKeys.home(projectId) });
      drafts.release(prompt.draftKeys);
      setText('');
      queryClient.setQueryData(orchestratorKeys.home(projectId), started);
      onStarted(started.session);
    },
  });

  const sending = start.isPending;
  const held = sending || text.trim() !== '' || drafts.drafts.length > 0;
  useEffect(() => {
    onDraftChange?.(held);
  }, [held, onDraftChange]);
  // A failed send gives the draft back: focus returns to the box.
  useEffect(() => {
    if (start.isError) composerRef.current?.querySelector('textarea')?.focus();
  }, [start.isError]);

  const parsed = PromptRequestSchema.safeParse({ text });
  const filesReady = draftsReady(drafts.drafts);
  const canSubmit = parsed.success && filesReady && !sending && selection !== undefined;
  const errors = [
    ...drafts.notices,
    ...drafts.drafts.flatMap((draft) =>
      draft.status === 'failed'
        ? [`${draft.name} could not be uploaded: ${draft.error ?? ''}`]
        : [],
    ),
    ...(start.isError ? [failureText(start.error)] : []),
  ];

  const choose = (suggestion: OrchestratorSuggestion): void => {
    setText(suggestion.prompt);
    // The user reads and sends it: put them in the box, at the end of the text.
    requestAnimationFrame(() => {
      const box = composerRef.current?.querySelector('textarea');
      if (box === null || box === undefined) return;
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    });
  };

  return (
    <div className="flex min-h-full w-full flex-1 flex-col items-center justify-center gap-[22px] px-8 pt-10 pb-[110px] mobile:justify-end mobile:gap-4 mobile:px-3 mobile:pt-6 mobile:pb-[max(12px,env(safe-area-inset-bottom))]">
      <h1 className="m-0 text-center text-display mobile:text-[24px] mobile:leading-8">
        What do you want to work on?
      </h1>
      {home.suggestions.length > 0 && (
        <ul
          aria-label="Suggestions"
          className="m-0 flex list-none flex-wrap justify-center gap-2 p-0 mobile:gap-1"
        >
          {home.suggestions.map((suggestion) => (
            <li key={suggestion.id}>
              <button
                type="button"
                title={suggestion.prompt}
                disabled={sending}
                onClick={() => {
                  choose(suggestion);
                }}
                className="hov inline-flex h-9 max-w-full items-center gap-2 rounded-control border-0 bg-transparent px-3 text-chat whitespace-nowrap text-ink-2 disabled:text-ink-4 mobile:h-10"
              >
                <Icon
                  name={SUGGESTION_ICONS[suggestion.id] ?? 'sparkle'}
                  className="flex-none text-ink-3"
                />
                <span className="clip">{suggestion.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div ref={composerRef} className="mt-1 w-full max-w-chat">
        <Composer
          text={text}
          onTextChange={setText}
          placeholder={HOME_PLACEHOLDER}
          action="send"
          disabled={sending}
          canSubmit={canSubmit}
          submitHint={filesReady ? undefined : 'Wait for the files to finish uploading'}
          busy={sending}
          onSubmit={() => {
            if (!parsed.success || selection === undefined) return;
            const sent = drafts.drafts.filter((draft) => draft.ref !== null);
            const { driver, model, effort } = selection;
            start.mutate({
              asked: { ...selection, approvalMode },
              // Preserve the server's project defaults when the chat still uses them.
              choice: {
                ...(chosen !== null || fallback !== undefined ? { driver, model, effort } : {}),
                ...(selectedAccountId === undefined ? {} : { accountId: selectedAccountId }),
                ...(chosenMode === null && driver !== 'aider' ? {} : { approvalMode }),
              },
              prompt: {
                text: parsed.data.text,
                attachmentIds: sent.flatMap((draft) => (draft.ref === null ? [] : [draft.ref.id])),
                draftKeys: sent.map((draft) => draft.key),
              },
            });
          }}
          onStop={() => undefined}
          onFiles={drafts.add}
          attachments={
            // Locked with the rest of the draft while it is sent.
            <fieldset disabled={sending} className="contents">
              <AttachmentChips
                drafts={drafts.drafts}
                onRemove={drafts.remove}
                onRetry={drafts.retry}
              />
            </fieldset>
          }
          modelControl={
            selection === undefined ? (
              drivers.isLoading ? (
                <span role="status" className="text-secondary text-ink-3">
                  Loading agents…
                </span>
              ) : drivers.data === undefined && drivers.isError ? (
                <span className="flex items-center gap-2 text-secondary text-ink-3">
                  <span role="status">Could not load agents.</span>
                  <Button onClick={() => void drivers.refetch()}>Retry</Button>
                </span>
              ) : (
                <ConnectAgentLink />
              )
            ) : (
              <>
                <ModelPicker
                  agents={choices}
                  value={selection}
                  onChange={(next) => {
                    if (
                      fallback !== undefined ||
                      next.driver !== selection.driver ||
                      modelProvider(next.model) !== modelProvider(selection.model)
                    )
                      setAccountId(undefined);
                    setChosen(next);
                  }}
                  disabled={sending}
                  unknownHint={UNKNOWN_MODELS_HINT}
                  onRetry={() => {
                    void drivers.refetch();
                  }}
                />
                <AccountPicker
                  driver={selection.driver}
                  model={selection.model}
                  organizationId={home.session?.accountOrganizationId}
                  value={
                    selectedAccountId ??
                    (fallback === undefined ? (home.session?.accountId ?? undefined) : undefined)
                  }
                  onChange={(id) => {
                    if (fallback !== undefined) setChosen(selection);
                    setAccountId(id);
                  }}
                  disabled={sending}
                />
              </>
            )
          }
          approvalControl={
            selection !== undefined && (
              <ApprovalMenu
                driver={selection.driver}
                value={approvalMode}
                onChange={setApprovalMode}
                disabled={sending}
              />
            )
          }
          errors={errors}
          onDismissErrors={() => {
            drafts.dismissNotices();
            if (start.isError) start.reset();
          }}
        />
        <p role="status" className="m-0 mt-2 text-center text-secondary text-ink-3">
          {waitingForRunner
            ? 'Starting the orchestrator before sending your files…'
            : (drafted.removedNote ?? '')}
        </p>
      </div>
    </div>
  );
}
