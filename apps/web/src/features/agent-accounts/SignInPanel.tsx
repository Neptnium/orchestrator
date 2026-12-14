import {
  type AgentLoginAgent,
  type AgentLogin,
  AgentLoginCodeSchema,
  isFinishedAgentLogin,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { AgentBadge } from '../../ui/AgentBadge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import { TextField } from '../../ui/TextField';
import { sessionKeys } from '../session/queries';
import { CopyValue, Notice } from '../source-control/parts';
import { useLoginRecovery } from '../source-control/use-login-recovery';
import {
  agentAccountErrorText,
  cancelAgentLogin,
  startAgentLogin,
  submitAgentLoginCode,
} from './api';
import { SIGN_IN_TEXT } from './format';
import { organizationAccountsApi } from './organization-api';
import { agentAccountsKeys, agentLoginQuery } from './queries';

/** Props of {@link SignInPanel}. */
export interface SignInPanelProps {
  /** The agent to sign in. */
  agent: AgentLoginAgent;
  /** A sign-in of this agent still running when the page opened, to follow. */
  running: AgentLogin | undefined;
  organizationId?: string | undefined;
  accountId?: string | undefined;
}

/**
 * The "sign in with the agent's CLI" option of an agent: what it does, its
 * button, then the sign-in's steps as they come (the address of the
 * vendor's page, the code to paste back or Codex's one-time code, the
 * outcome).
 *
 * @param props - The agent and a running sign-in to follow.
 * @returns The panel.
 */
export function SignInPanel({ agent, running, organizationId, accountId }: SignInPanelProps) {
  const text = SIGN_IN_TEXT[agent];
  const queryClient = useQueryClient();
  const [started, setStarted] = useState<string | null>(null);
  // The sign-in started here, else one still running when the page opened.
  const loginId = started ?? running?.id ?? null;
  const start = useMutation({
    mutationFn: (id: string | undefined) =>
      organizationId === undefined
        ? startAgentLogin(agent, id)
        : organizationAccountsApi.login(organizationId, { agent, accountId: id }),
    onSuccess: (login) => {
      queryClient.setQueryData(agentAccountsKeys.login(login.id), login);
      setStarted(login.id);
      void queryClient.invalidateQueries({ queryKey: agentAccountsKeys.all });
    },
  });
  return (
    <div className="flex flex-col gap-3 rounded-card border border-line p-4">
      <div className="flex flex-col gap-1">
        <h4 className="m-0 flex items-center gap-2 text-ui font-semibold">
          <AgentBadge agent={agent} />
          {text.title}
        </h4>
        <p className="m-0 text-secondary text-ink-2">{text.description}</p>
      </div>
      {loginId === null ? null : (
        <LoginProgress
          key={loginId}
          agent={agent}
          loginId={loginId}
          onRestart={(id) => {
            start.mutate(id ?? accountId);
          }}
          restarting={start.isPending}
        />
      )}
      {loginId === null ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            icon="sign-in"
            touchTarget
            disabled={start.isPending}
            onClick={() => {
              start.mutate(accountId);
            }}
          >
            {start.isPending ? 'Starting…' : text.button}
          </Button>
        </div>
      ) : null}
      {start.isError ? <Notice tone="error">{agentAccountErrorText(start.error)}</Notice> : null}
    </div>
  );
}

/** Props of {@link LoginProgress}. */
interface LoginProgressProps {
  agent: AgentLoginAgent;
  loginId: string;
  /** Starts a new sign-in (after a failure, a cancellation or an expiry). */
  onRestart: (accountId: string | null) => void;
  /** Whether a new sign-in is starting. */
  restarting: boolean;
}

/**
 * The steps of one sign-in, read again every second until it ends.
 *
 * @param props - The agent, the sign-in and the restart handler.
 * @returns The steps.
 */
function LoginProgress({ agent, loginId, onRestart, restarting }: LoginProgressProps) {
  const queryClient = useQueryClient();
  const login = useQuery(agentLoginQuery(loginId));
  const recover = useLoginRecovery();
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const cancel = useMutation({
    mutationFn: () => cancelAgentLogin(loginId),
    onSuccess: (next) => {
      queryClient.setQueryData(agentAccountsKeys.login(loginId), next);
    },
  });
  const status = login.data?.status;
  const finished = status !== undefined && isFinishedAgentLogin(status);
  useEffect(() => {
    if (finished) void queryClient.invalidateQueries({ queryKey: agentAccountsKeys.all });
    if (status === 'succeeded')
      void queryClient.invalidateQueries({ queryKey: sessionKeys.drivers });
  }, [finished, queryClient, status]);

  if (login.data === undefined) {
    return login.isError ? (
      <Notice tone="error">{agentAccountErrorText(login.error)}</Notice>
    ) : (
      <Progress text="Reading the sign-in…" />
    );
  }
  const current = login.data;

  // The code goes with a plain request and the field is cleared at once: it
  // is never kept by the query client.
  const send = async (): Promise<void> => {
    const parsed = AgentLoginCodeSchema.safeParse(code);
    if (!parsed.success) {
      setCodeError('Paste the whole code the page shows, including the # in the middle');
      return;
    }
    setSending(true);
    setCodeError(null);
    try {
      const next = await submitAgentLoginCode(loginId, parsed.data);
      setCode('');
      queryClient.setQueryData(agentAccountsKeys.login(loginId), next);
    } catch (error) {
      if (!recover(error)) setCodeError(agentAccountErrorText(error));
    } finally {
      setSending(false);
    }
  };

  const cancelButton = finished ? null : (
    <Button
      touchTarget
      disabled={cancel.isPending}
      onClick={() => {
        cancel.mutate();
      }}
    >
      {cancel.isPending ? 'Cancelling…' : 'Cancel sign-in'}
    </Button>
  );
  const restartButton = (
    <Button
      variant="primary"
      icon="refresh"
      touchTarget
      disabled={restarting}
      onClick={() => {
        onRestart(current.accountId);
      }}
    >
      {restarting ? 'Starting…' : 'Start again'}
    </Button>
  );

  return (
    <div aria-live="polite" className="flex flex-col gap-3">
      {current.status === 'starting' ? <Progress text="Starting a sign-in sandbox…" /> : null}
      {current.status === 'waiting' && current.url !== null ? (
        <ol className="m-0 flex list-none flex-col gap-3 p-0">
          <li className="flex flex-col gap-1.5">
            <span className="text-secondary text-ink-2">
              1. Open {agent === 'claude-code' ? 'Claude’s' : 'OpenAI’s'} page and sign in.
            </span>
            <a
              href={current.url}
              target="_blank"
              rel="noopener noreferrer"
              className="hov inline-flex w-fit items-center gap-1.5 rounded-control border border-line px-3 py-1.5 text-ui text-ink no-underline"
            >
              Open {new URL(current.url).hostname}
              <Icon name="external" size={14} />
            </a>
          </li>
          {agent === 'claude-code' ? (
            <li>
              <form
                className="flex flex-col gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void send();
                }}
              >
                <TextField
                  label="2. Paste the code the page shows"
                  value={code}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setCode(event.target.value);
                  }}
                  error={codeError}
                />
                <div>
                  <Button type="submit" variant="primary" touchTarget disabled={sending}>
                    {sending ? 'Sending…' : 'Send the code'}
                  </Button>
                </div>
              </form>
            </li>
          ) : (
            <li className="flex flex-col gap-1.5">
              <span className="text-secondary text-ink-2">2. Enter this one-time code there:</span>
              {current.userCode === null ? null : (
                <CopyValue label="One-time code" value={current.userCode} />
              )}
              <Progress text="Waiting for your approval (the code lasts 15 minutes)…" />
            </li>
          )}
        </ol>
      ) : null}
      {current.status === 'verifying' ? (
        <Progress text="Claude Code is checking the code…" />
      ) : null}
      {current.status === 'succeeded' ? (
        <Notice tone="success">
          Signed in. Sessions you start from now on can use this sign-in; its credentials stay on
          your private volume.
        </Notice>
      ) : null}
      {current.status === 'failed' ? (
        <Notice tone="error">{current.failure?.message ?? 'The sign-in failed.'}</Notice>
      ) : null}
      {current.status === 'cancelled' ? <Notice tone="info">Sign-in cancelled.</Notice> : null}
      {current.status === 'expired' ? (
        <Notice tone="warning">The sign-in took too long and was stopped.</Notice>
      ) : null}
      {cancel.isError ? <Notice tone="error">{agentAccountErrorText(cancel.error)}</Notice> : null}
      <div className="flex flex-wrap items-center gap-3">
        {cancelButton}
        {finished && current.status !== 'succeeded' ? restartButton : null}
      </div>
    </div>
  );
}

/**
 * A step in progress: a spinner and its sentence.
 *
 * @param props - The sentence.
 * @returns The line.
 */
function Progress({ text }: { text: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-secondary text-ink-2">
      <Spinner />
      {text}
    </span>
  );
}
