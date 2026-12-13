import {
  type IssueTrackerKind,
  type IssueTrackerSettings,
  PutIssueTrackerRequestSchema,
} from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type SubmitEvent } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { TextField } from '../../../ui/TextField';
import { issueTrackerQuery, putIssueTracker, removeIssueTracker } from '../../issue-trackers/api';
import { ConfirmDialog } from '../ConfirmDialog';
import { FieldMessage, TabScroll } from '../layout';

const LABELS: Record<IssueTrackerKind, string> = {
  github: 'GitHub Issues',
  jira: 'Jira Cloud',
  linear: 'Linear',
};

function LinkForm({ projectId, settings }: { projectId: string; settings: IssueTrackerSettings }) {
  const client = useQueryClient();
  const providerId = useId();
  const { tracker, encryptionAvailable } = settings;
  const [provider, setProvider] = useState<IssueTrackerKind>(tracker?.provider ?? 'github');
  const [pending, setPending] = useState(false);
  const [unlink, setUnlink] = useState(false);
  const [unlinkError, setUnlinkError] = useState<unknown>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const hasToken = provider !== 'github';

  const save = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const parsed = PutIssueTrackerRequestSchema.safeParse(
      provider === 'github'
        ? { provider }
        : provider === 'linear'
          ? { provider, teamId: fields.get('teamId'), token: fields.get('token') }
          : {
              provider,
              site: fields.get('site'),
              projectKey: fields.get('projectKey'),
              cloudId: fields.get('cloudId') || null,
              email: fields.get('email'),
              token: fields.get('token'),
            },
    );
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the tracker settings.');
      return;
    }
    const token = form.elements.namedItem('token');
    if (token instanceof HTMLInputElement) token.value = '';
    setPending(true);
    setError(null);
    setMessage(null);
    try {
      const updated = await putIssueTracker(projectId, parsed.data);
      client.setQueryData(issueTrackerQuery(projectId).queryKey, updated);
      setMessage('Tracker settings saved.');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPending(false);
    }
  };

  const disconnect = async () => {
    setPending(true);
    setUnlinkError(null);
    try {
      await removeIssueTracker(projectId);
      client.setQueryData(issueTrackerQuery(projectId).queryKey, { ...settings, tracker: null });
      setUnlink(false);
      setMessage('Issue tracker disconnected.');
    } catch (failure) {
      setUnlinkError(failure);
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      className="flex max-w-md flex-col gap-3 pt-2"
      onSubmit={(event) => {
        void save(event);
      }}
    >
      {tracker !== null && (
        <p className="m-0 text-secondary text-ink-2">Linked to {LABELS[tracker.provider]}</p>
      )}
      <label className="text-secondary font-medium text-ink-2" htmlFor={providerId}>
        Provider
      </label>
      <select
        id={providerId}
        className="h-[34px] rounded-control border border-input-stroke bg-surface px-2.5 text-ui text-ink"
        value={provider}
        disabled={pending}
        onChange={(event) => {
          setProvider(event.target.value as IssueTrackerKind);
          setError(null);
          setMessage(null);
        }}
      >
        <option value="github">{LABELS.github}</option>
        <option value="jira">{LABELS.jira}</option>
        <option value="linear">{LABELS.linear}</option>
      </select>
      {provider === 'github' && (
        <FieldMessage tone="note">
          Uses the GitHub App for this project’s repository. The app needs Issues write access.
        </FieldMessage>
      )}
      {provider === 'jira' && (
        <>
          <TextField
            label="Jira site"
            name="site"
            placeholder="example.atlassian.net"
            required
            disabled={pending}
            defaultValue={tracker?.provider === 'jira' ? tracker.site : ''}
          />
          <TextField
            label="Jira project key"
            name="projectKey"
            placeholder="ENG"
            required
            disabled={pending}
            defaultValue={tracker?.provider === 'jira' ? tracker.projectKey : ''}
          />
          <TextField
            label="Atlassian Cloud ID"
            name="cloudId"
            hint="Required for a token with scopes."
            disabled={pending}
            defaultValue={tracker?.provider === 'jira' ? (tracker.cloudId ?? '') : ''}
          />
          <TextField
            label="Atlassian account email"
            name="email"
            type="email"
            autoComplete="off"
            disabled={pending}
            required
          />
        </>
      )}
      {provider === 'linear' && (
        <TextField
          label="Linear team ID"
          name="teamId"
          hint="Copy the UUID from the team’s settings in Linear."
          disabled={pending}
          defaultValue={tracker?.provider === 'linear' ? tracker.teamId : ''}
          required
        />
      )}
      {hasToken && (
        <TextField
          key={provider}
          label={provider === 'jira' ? 'API token' : 'API key'}
          name="token"
          type="password"
          autoComplete="new-password"
          maxLength={2048}
          disabled={pending || !encryptionAvailable}
          required
        />
      )}
      {hasToken && !encryptionAvailable && (
        <FieldMessage tone="warning">
          Set ORCH_ENVIRONMENT_KEY on the server to store tracker credentials.
        </FieldMessage>
      )}
      {tracker !== null && (
        <FieldMessage tone="note">
          Changing the linked scope ends comment updates for existing sessions.
        </FieldMessage>
      )}
      {error !== null && <FieldMessage>{error}</FieldMessage>}
      {message !== null && (
        <p role="status" className="m-0 text-meta text-ink-3">
          {message}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          touchTarget
          variant="primary"
          type="submit"
          disabled={pending || (hasToken && !encryptionAvailable)}
        >
          {pending ? 'Saving…' : tracker === null ? 'Link tracker' : 'Save tracker'}
        </Button>
        {tracker !== null && (
          <Button
            touchTarget
            disabled={pending}
            onClick={() => {
              setUnlink(true);
            }}
          >
            Disconnect
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={unlink}
        title="Disconnect issue tracker?"
        description="Existing sessions will stop posting updates to their issues."
        confirmLabel="Disconnect"
        destructive
        pending={pending}
        error={unlinkError}
        onConfirm={() => {
          void disconnect();
        }}
        onClose={() => {
          setUnlink(false);
          setUnlinkError(null);
        }}
      />
    </form>
  );
}

/**
 * Project settings for linking GitHub Issues, Jira Cloud or Linear.
 *
 * @param props - Project id.
 * @returns The tracker settings tab.
 */
export function IssueTrackerTab({ projectId }: { projectId: string }) {
  const query = useQuery(issueTrackerQuery(projectId));
  return (
    <TabScroll>
      {query.data !== undefined ? (
        <LinkForm projectId={projectId} settings={query.data} />
      ) : query.isError ? (
        <>
          <FieldMessage>{errorMessage(query.error)}</FieldMessage>
          <Button
            onClick={() => {
              void query.refetch();
            }}
          >
            Retry
          </Button>
        </>
      ) : (
        <p role="status" className="m-0 text-secondary text-ink-3">
          Loading issue tracker…
        </p>
      )}
    </TabScroll>
  );
}
