import {
  type AgentAccountAgent,
  classifyAgentSecret,
  MAX_AGENT_ACCOUNT_LABEL_LENGTH,
} from '@app/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { Notice } from '../source-control/parts';
import { useLoginRecovery } from '../source-control/use-login-recovery';
import { addAgentAccount, agentAccountErrorText } from './api';
import { KIND_LABELS, PASTE_TEXT } from './format';
import { organizationAccountsApi } from './organization-api';
import { agentAccountsKeys } from './queries';

/** Props of {@link PasteSecretForm}. */
export interface PasteSecretFormProps {
  /** The agent the key or token is for. */
  agent: AgentAccountAgent;
  /** Whether the server can store it (it has an encryption key). */
  encryptionAvailable: boolean;
  organizationId?: string | undefined;
}

/**
 * The "paste a key or token" option of an agent: what each accepted secret
 * means, a write-only field and an optional label.
 *
 * @remarks
 * The secret is sent with a plain request (never as mutation variables,
 * which the query client keeps), the field is cleared as soon as it is
 * sent, and it is never put in the URL, storage or a log. The format is
 * checked here first, with the protocol's rule, so a text that is not a key
 * is never sent.
 *
 * @param props - Agent and whether the server can store secrets.
 * @returns The form.
 */
export function PasteSecretForm({
  agent,
  encryptionAvailable,
  organizationId,
}: PasteSecretFormProps) {
  const text = PASTE_TEXT[agent];
  const queryClient = useQueryClient();
  const recover = useLoginRecovery();
  const [secret, setSecret] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const recognized = secret.trim() === '' ? null : classifyAgentSecret(agent, secret);

  const submit = async (): Promise<void> => {
    setSaved(null);
    if (recognized === null) {
      setError(
        agent === 'claude-code'
          ? 'Paste an Anthropic API key (sk-ant-api…) or a token from claude setup-token (sk-ant-oat…)'
          : `Paste a valid ${text.field}`,
      );
      return;
    }
    const value = secret;
    setSecret('');
    setError(null);
    setSending(true);
    try {
      const request = {
        agent,
        secret: value,
        ...(label.trim() === '' ? {} : { label: label.trim() }),
      };
      const account = await (organizationId === undefined
        ? addAgentAccount(request)
        : organizationAccountsApi.add(organizationId, request));
      setLabel('');
      setSaved(`${account.label} saved${account.isDefault ? ': sessions use it now' : ''}.`);
      await queryClient.invalidateQueries({ queryKey: agentAccountsKeys.all });
    } catch (caught) {
      if (!recover(caught)) setError(agentAccountErrorText(caught));
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-3 rounded-card border border-line p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex flex-col gap-1">
        <h4 className="m-0 text-ui font-semibold">Paste a key or token</h4>
        <p className="m-0 text-secondary text-ink-2">{text.description}</p>
      </div>
      {encryptionAvailable ? (
        <>
          <TextField
            label={text.field}
            type="password"
            value={secret}
            placeholder={text.placeholder}
            autoComplete="off"
            spellCheck={false}
            hint={
              recognized === null ? undefined : `Recognized: ${KIND_LABELS[agent][recognized.kind]}`
            }
            error={error}
            onChange={(event) => {
              setSecret(event.target.value);
              setError(null);
            }}
          />
          <TextField
            label="Label (optional)"
            value={label}
            maxLength={MAX_AGENT_ACCOUNT_LABEL_LENGTH}
            placeholder={
              recognized === null ? 'Work, personal…' : KIND_LABELS[agent][recognized.kind]
            }
            onChange={(event) => {
              setLabel(event.target.value);
            }}
          />
          <div>
            <Button type="submit" variant="primary" touchTarget disabled={sending}>
              {sending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </>
      ) : (
        <Notice tone="warning">
          This server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store a key or
          token. Ask the person who runs it to set one.
        </Notice>
      )}
      {saved === null ? null : <Notice tone="success">{saved}</Notice>}
    </form>
  );
}
