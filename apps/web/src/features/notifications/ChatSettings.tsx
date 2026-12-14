import {
  type ChatDestination,
  ChatDestinationSchema,
  type ChatNotificationSettings,
  ChatNotificationSettingsSchema,
  type ChatProvider,
  type SetChatDestination,
} from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { SettingsRow } from '../../ui/SettingsRow';
import { TextField } from '../../ui/TextField';
import { meQuery } from '../auth/queries';
import { useUnsavedChanges } from '../project-settings/unsaved-changes';

interface ChatSettingsProps {
  projectId?: string;
}

const providerLabels = { slack: 'Slack', teams: 'Microsoft Teams' } as const;

function scopePath(projectId: string | undefined): string {
  return projectId === undefined
    ? '/api/notifications/chat'
    : `/api/projects/${encodeURIComponent(projectId)}/notifications/chat`;
}

/**
 * Configures and tests Slack and Teams for an account or project.
 * @param props - Project ID when editing a project override.
 * @returns The two destination settings.
 */
export function ChatSettings({ projectId }: ChatSettingsProps) {
  const client = useQueryClient();
  const userId = useQuery(meQuery()).data?.id;
  const path = scopePath(projectId);
  const settings = useQuery({
    queryKey: ['chat-notification-settings', userId, projectId],
    queryFn: () => apiJson('GET', path, ChatNotificationSettingsSchema),
    retry: false,
  });
  if (settings.isError) {
    return (
      <div>
        <p role="alert">Could not load chat notification settings.</p>
        <Button onClick={() => void settings.refetch()}>Retry</Button>
      </div>
    );
  }
  if (settings.data === undefined) return <p role="status">Loading chat settings…</p>;
  const refresh = () =>
    client.invalidateQueries({ queryKey: ['chat-notification-settings', userId] });
  return (
    <div className={projectId === undefined ? 'flex flex-col gap-2' : 'flex flex-col gap-5'}>
      <p className="m-0 text-ink-2">
        {projectId === undefined
          ? 'These destinations receive your notifications unless a project sets its own destination or disables delivery.'
          : 'Choose where notifications from this project go.'}
      </p>
      {!settings.data.available && (
        <p className="m-0 text-secondary text-ink-3">
          Chat delivery requires server settings encryption.
        </p>
      )}
      <DestinationSettings
        key={`${path}/slack`}
        provider="slack"
        settings={settings.data}
        path={path}
        project={projectId !== undefined}
        refresh={refresh}
      />
      <DestinationSettings
        key={`${path}/teams`}
        provider="teams"
        settings={settings.data}
        path={path}
        project={projectId !== undefined}
        refresh={refresh}
      />
    </div>
  );
}

interface DestinationSettingsProps {
  provider: ChatProvider;
  settings: ChatNotificationSettings;
  path: string;
  project: boolean;
  refresh: () => Promise<void>;
}

function DestinationSettings({
  provider,
  settings,
  path,
  project,
  refresh,
}: DestinationSettingsProps) {
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const status = settings[provider];
  const connected = typeof status === 'object';
  const name = providerLabels[provider];
  const endpoint = `${path}/${provider}`;
  const run = async (action: () => Promise<void>, success: string, changed: boolean) => {
    setPending(true);
    setMessage(null);
    try {
      await action();
      if (changed) {
        setEditing(false);
        await refresh();
      }
      setMessage({ text: success, error: false });
    } catch (error) {
      setMessage({ text: errorMessage(error), error: true });
    } finally {
      setPending(false);
    }
  };
  const save = (destination: SetChatDestination) =>
    run(() => apiVoid('PUT', endpoint, destination), 'Settings saved.', true);
  const connectLabel = connected ? 'Replace' : 'Connect';
  const description =
    (connected
      ? status.approvals
        ? 'Connected · Slack approvals enabled'
        : 'Connected'
      : status === 'inherited'
        ? 'Using account settings'
        : status === 'disabled'
          ? 'Disabled for this project'
          : 'No destination configured') + (provider === 'teams' ? ' · Notifications only' : '');
  const form = editing ? (
    <DestinationForm
      provider={provider}
      initialKind={connected ? status.kind : undefined}
      interactionUrl={settings.interactionUrl}
      pending={pending}
      onCancel={() => {
        setEditing(false);
        setMessage(null);
      }}
      onSave={(destination) => void save(destination)}
    />
  ) : null;
  const actions = editing ? null : (
    <div className="flex flex-wrap gap-1">
      <Button
        touchTarget
        disabled={!settings.available || pending}
        aria-label={`${connectLabel} ${name}`}
        onClick={() => {
          setEditing(true);
          setMessage(null);
        }}
      >
        {connectLabel}
      </Button>
      {(connected || status === 'inherited') && (
        <Button
          touchTarget
          disabled={!settings.available || pending}
          aria-label={`Send ${name} test`}
          onClick={() =>
            void run(
              () => apiVoid('POST', `${endpoint}/test`),
              'The provider accepted the test notification.',
              false,
            )
          }
        >
          Send test
        </Button>
      )}
      {(connected || status === 'disabled') && (
        <Button
          touchTarget
          disabled={pending}
          onClick={() => void run(() => apiVoid('DELETE', endpoint), 'Settings saved.', true)}
        >
          {project ? 'Use account settings' : 'Disconnect'}
        </Button>
      )}
      {project && status !== 'disabled' && (
        <Button touchTarget disabled={pending} onClick={() => void save({ kind: 'disabled' })}>
          Disable for project
        </Button>
      )}
    </div>
  );
  const feedback = message !== null && (
    <p role={message.error ? 'alert' : 'status'} className="m-0 text-secondary text-ink-2">
      {message.text}
    </p>
  );

  if (!project) {
    return (
      <div className="border-b border-line last:border-b-0">
        <SettingsRow
          label={name}
          description={description}
          control={() => actions}
          className="flex-wrap border-b-0"
        />
        {form}
        {feedback}
      </div>
    );
  }
  return (
    <section
      aria-label={name}
      className="flex flex-col gap-2 rounded-control border border-line p-3.5"
    >
      <h3 className="m-0 text-ui font-semibold">{name}</h3>
      <p className="m-0 text-secondary text-ink-2">{description}</p>
      {form ?? actions}
      {feedback}
    </section>
  );
}

interface DestinationFormProps {
  provider: ChatProvider;
  initialKind: ChatDestination['kind'] | undefined;
  interactionUrl: string | null;
  pending: boolean;
  onCancel: () => void;
  onSave: (destination: ChatDestination) => void;
}

function DestinationForm({
  provider,
  initialKind,
  interactionUrl,
  pending,
  onCancel,
  onSave,
}: DestinationFormProps) {
  const [bot, setBot] = useState(initialKind === 'slack_bot');
  const [approvals, setApprovals] = useState(false);
  const [error, setError] = useState(false);
  const [dirty, setDirty] = useState(false);
  useUnsavedChanges(`chat.${provider}`, `the ${providerLabels[provider]} destination`, dirty);
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const slackApprovals = approvals
      ? {
          approvals: {
            signingSecret: fields.get('signingSecret'),
            workspaceId: fields.get('workspaceId'),
            userId: fields.get('userId'),
          },
        }
      : {};
    const parsed = ChatDestinationSchema.safeParse(
      provider === 'teams'
        ? { kind: 'teams_webhook', webhookUrl: fields.get('webhookUrl') }
        : bot
          ? {
              kind: 'slack_bot',
              botToken: fields.get('botToken'),
              channelId: fields.get('channelId'),
              ...slackApprovals,
            }
          : { kind: 'slack_webhook', webhookUrl: fields.get('webhookUrl'), ...slackApprovals },
    );
    setError(!parsed.success);
    if (parsed.success) onSave(parsed.data);
  };
  return (
    <form
      onSubmit={submit}
      autoComplete="off"
      onChange={() => {
        setDirty(true);
      }}
    >
      <fieldset disabled={pending} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
        {provider === 'slack' && (
          <label className="flex items-center gap-2 text-secondary">
            <input
              type="checkbox"
              checked={bot}
              onChange={(event) => {
                setBot(event.target.checked);
              }}
            />
            Use a Slack app bot token
          </label>
        )}
        {bot ? (
          <>
            <TextField
              label="Bot token"
              name="botToken"
              type="password"
              autoComplete="new-password"
              maxLength={4096}
              required
            />
            <TextField label="Channel ID" name="channelId" spellCheck={false} required />
          </>
        ) : (
          <TextField
            label={
              provider === 'teams' ? 'Workflow or incoming webhook URL' : 'Incoming webhook URL'
            }
            name="webhookUrl"
            type="password"
            autoComplete="new-password"
            maxLength={4096}
            required
          />
        )}
        {provider === 'slack' && (
          <>
            <label className="flex items-center gap-2 text-secondary">
              <input
                type="checkbox"
                checked={approvals}
                disabled={interactionUrl === null}
                onChange={(event) => {
                  setApprovals(event.target.checked);
                }}
              />
              Enable one-time Slack approvals
            </label>
            {interactionUrl === null && (
              <p className="m-0 text-meta text-ink-3">
                Slack approvals require a public HTTPS origin.
              </p>
            )}
            {approvals && (
              <>
                <TextField
                  label="Slack Interactivity Request URL"
                  value={interactionUrl ?? ''}
                  readOnly
                />
                <TextField
                  label="Signing secret"
                  name="signingSecret"
                  type="password"
                  autoComplete="new-password"
                  maxLength={4096}
                  required
                />
                <TextField label="Workspace ID" name="workspaceId" spellCheck={false} required />
                <TextField
                  label="Approver Slack user ID"
                  name="userId"
                  spellCheck={false}
                  required
                />
              </>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="m-0 text-secondary text-red">
            Check the destination settings and Slack IDs.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button touchTarget type="submit" variant="primary">
            {pending ? 'Saving…' : 'Save destination'}
          </Button>
          <Button touchTarget onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
