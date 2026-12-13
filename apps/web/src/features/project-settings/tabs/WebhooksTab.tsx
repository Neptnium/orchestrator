import {
  type ProjectWebhook,
  ProjectWebhookListSchema,
  ProjectWebhookSchema,
  type WebhookEvent,
  WEBHOOK_EVENTS,
  WebhookAttemptListSchema,
  WebhookTestReceiptSchema,
  type WebhookAttempt,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type SubmitEvent } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { TextField } from '../../../ui/TextField';
import { meQuery } from '../../auth/queries';
import { ConfirmDialog } from '../ConfirmDialog';
import { EncryptionKeyHelp } from '../EncryptionKeyHelp';
import { FieldMessage, SectionTitle, TabScroll } from '../layout';
import { useUnsavedChanges } from '../unsaved-changes';

const eventLabels: Record<WebhookEvent, string> = {
  'session.started': 'Session started',
  'session.finished': 'Session finished',
  'session.failed': 'Session failed',
  'permission.requested': 'Permission requested',
  'pull_request.opened': 'Pull request opened',
  'pull_request.merged': 'Pull request merged',
  'ci.failed': 'CI failed',
  'ci.passed': 'CI passed',
};

/**
 * Shows project webhook configuration and access to each delivery log.
 * @param props - Project id.
 * @returns The Webhooks settings tab.
 */
export function WebhooksTab({ projectId }: { projectId: string }) {
  const path = `/api/projects/${projectId}/webhooks`;
  const client = useQueryClient();
  const key = ['webhooks', projectId];
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const result = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiJson('GET', path, ProjectWebhookListSchema, undefined, signal),
  });
  const { data: user } = useQuery(meQuery());
  const admin = user?.admin === true;
  const [adding, setAdding] = useState(false);
  return (
    <TabScroll className="flex flex-col gap-3">
      <SectionTitle first>Outgoing webhooks</SectionTitle>
      {result.isError && <FieldMessage>{errorMessage(result.error)}</FieldMessage>}
      {result.isPending && (
        <p role="status" className="m-0 text-ink-3">
          Loading webhooks…
        </p>
      )}
      {result.data?.encryptionAvailable === false && (
        <div className="rounded-control border border-line p-3 text-secondary">
          <p className="mt-0">Set the encryption key to save a webhook URL or signing secret.</p>
          <EncryptionKeyHelp />
        </div>
      )}
      {result.data?.webhooks.length === 0 && (
        <p className="m-0 text-ink-3">No webhooks configured.</p>
      )}
      {result.data?.webhooks.map((hook) => (
        <WebhookCard
          key={hook.id}
          hook={hook}
          path={`${path}/${hook.id}`}
          admin={admin}
          refresh={refresh}
        />
      ))}
      {adding ? (
        <WebhookForm
          path={path}
          admin={admin}
          onClose={() => {
            setAdding(false);
          }}
          onSaved={refresh}
        />
      ) : (
        result.data?.encryptionAvailable === true && (
          <Button
            className="self-start"
            variant="primary"
            icon="plus"
            onClick={() => {
              setAdding(true);
            }}
          >
            Add webhook
          </Button>
        )
      )}
    </TabScroll>
  );
}

function WebhookCard({
  hook,
  path,
  admin,
  refresh,
}: {
  hook: ProjectWebhook;
  path: string;
  admin: boolean;
  refresh: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [logs, setLogs] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const test = useMutation({
    mutationFn: () => apiJson('POST', `${path}/test`, WebhookTestReceiptSchema),
    onSuccess: () => {
      setLogs(true);
    },
  });
  const remove = useMutation({
    mutationFn: () => apiVoid('DELETE', path),
    onSuccess: refresh,
  });
  return (
    <article className="flex flex-col gap-2 rounded-control border border-line p-3">
      <h4 className="m-0 break-all text-ui font-semibold">{hook.origin}</h4>
      <p className="m-0 text-secondary text-ink-3">
        {hook.events.map((event) => eventLabels[event]).join(', ')}
      </p>
      {hook.allowPrivate && (
        <FieldMessage tone="warning">Private destinations allowed</FieldMessage>
      )}
      <div className="flex flex-wrap gap-1">
        <Button
          touchTarget
          onClick={() => {
            setEditing(!editing);
          }}
          aria-expanded={editing}
        >
          Edit
        </Button>
        <Button
          touchTarget
          disabled={test.isPending}
          onClick={() => {
            test.mutate();
          }}
        >
          Send test
        </Button>
        <Button
          touchTarget
          aria-expanded={logs}
          onClick={() => {
            setLogs(!logs);
          }}
        >
          Delivery log
        </Button>
        <Button
          touchTarget
          onClick={() => {
            remove.reset();
            setDeleting(true);
          }}
        >
          Delete
        </Button>
      </div>
      {test.isSuccess && (
        <p role="status" className="m-0 break-all text-meta text-ink-3">
          Test queued <code>{test.data.deliveryId}</code>
        </p>
      )}
      {test.isError && <FieldMessage>{errorMessage(test.error)}</FieldMessage>}
      {editing && (
        <WebhookForm
          hook={hook}
          path={path}
          admin={admin}
          onClose={() => {
            setEditing(false);
          }}
          onSaved={refresh}
        />
      )}
      {logs && <DeliveryLog path={path} />}
      <ConfirmDialog
        open={deleting}
        title={`Delete the webhook for ${hook.origin}?`}
        description="Queued deliveries and the delivery history for this webhook will be removed."
        confirmLabel="Delete webhook"
        pending={remove.isPending}
        error={remove.error}
        destructive
        onClose={() => {
          setDeleting(false);
        }}
        onConfirm={() => {
          remove.mutate();
        }}
      />
    </article>
  );
}

function WebhookForm({
  hook,
  path,
  admin,
  onClose,
  onSaved,
}: {
  hook?: ProjectWebhook;
  path: string;
  admin: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const id = useId();
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [events, setEvents] = useState<WebhookEvent[]>(hook?.events ?? []);
  const [allowPrivate, setAllowPrivate] = useState(hook?.allowPrivate ?? false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const eventsChanged =
    events.length !== (hook?.events.length ?? 0) ||
    events.some((event) => !hook?.events.includes(event));
  const privateChanged = allowPrivate !== (hook?.allowPrivate ?? false);
  useUnsavedChanges(
    id,
    'webhook settings',
    url !== '' || secret !== '' || eventsChanged || privateChanged,
  );

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    const input = {
      events,
      ...(url === '' ? {} : { url }),
      ...(secret === '' ? {} : { secret }),
      ...(admin && (privateChanged || (allowPrivate && url !== '')) ? { allowPrivate } : {}),
    };
    try {
      await apiJson(hook === undefined ? 'POST' : 'PATCH', path, ProjectWebhookSchema, input);
      setSecret('');
      onClose();
      await onSaved();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-3 rounded-control border border-line p-3"
      onSubmit={(event) => void save(event)}
    >
      <TextField
        label="Destination URL"
        type="url"
        required={hook === undefined}
        value={url}
        maxLength={2048}
        autoComplete="off"
        spellCheck={false}
        hint={hook === undefined ? undefined : 'Leave blank to keep the current destination.'}
        onChange={(event) => {
          if (url === '') setAllowPrivate(false);
          setUrl(event.target.value);
        }}
      />
      <TextField
        label="Signing secret"
        type="password"
        required={hook === undefined}
        value={secret}
        minLength={32}
        maxLength={256}
        autoComplete="new-password"
        hint={
          hook === undefined
            ? 'Use a random secret of at least 32 characters.'
            : 'Leave blank to keep the current signing secret.'
        }
        onChange={(event) => {
          setSecret(event.target.value);
        }}
      />
      <fieldset className="m-0 min-w-0 border-0 p-0">
        <legend className="mb-1 text-secondary font-medium text-ink-2">Events</legend>
        <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
          {WEBHOOK_EVENTS.map((event) => (
            <label key={event} className="flex items-center gap-2 text-secondary">
              <input
                type="checkbox"
                checked={events.includes(event)}
                onChange={(change) => {
                  const checked = change.target.checked;
                  setEvents((current) =>
                    checked ? [...current, event] : current.filter((value) => value !== event),
                  );
                }}
              />
              {eventLabels[event]}
            </label>
          ))}
        </div>
      </fieldset>
      {admin && (
        <label className="flex items-center gap-2 text-secondary">
          <input
            type="checkbox"
            checked={allowPrivate}
            onChange={(event) => {
              setAllowPrivate(event.target.checked);
            }}
          />
          Allow private and link-local addresses
        </label>
      )}
      {error !== null && <FieldMessage>{error}</FieldMessage>}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={pending || events.length === 0}>
          {pending ? 'Saving…' : 'Save webhook'}
        </Button>
        <Button onClick={onClose} disabled={pending}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function attemptStatus(attempt: WebhookAttempt) {
  switch (attempt.failure) {
    case 'interrupted':
      return 'Interrupted';
    case 'unsafe_destination':
      return 'Blocked destination';
    case 'credential_unavailable':
      return 'Configuration unavailable';
    case 'network_error':
      return 'Network error';
    case 'timeout':
      return 'Timed out';
    case 'http_status':
      return `HTTP ${attempt.statusCode ?? 'error'}`;
    case null:
      return attempt.finishedAt === null
        ? 'Sending'
        : `Delivered (HTTP ${attempt.statusCode ?? 'unknown'})`;
  }
}

function DeliveryLog({ path }: { path: string }) {
  const attempts = useQuery({
    queryKey: [path, 'deliveries'],
    queryFn: ({ signal }) =>
      apiJson('GET', `${path}/deliveries`, WebhookAttemptListSchema, undefined, signal),
    refetchInterval: 3000,
  });
  return (
    <section aria-label="Delivery attempts" className="border-t border-line pt-2">
      {attempts.isPending && (
        <p role="status" className="m-0 text-ink-3">
          Loading attempts…
        </p>
      )}
      {attempts.isError && <FieldMessage>{errorMessage(attempts.error)}</FieldMessage>}
      {attempts.data?.length === 0 && <p className="m-0 text-ink-3">No delivery attempts yet.</p>}
      <ul className="m-0 list-none p-0">
        {attempts.data?.map((attempt) => (
          <li
            key={`${attempt.deliveryId}:${attempt.attempt}`}
            className="border-b border-line py-2 text-secondary last:border-0"
          >
            <div className="flex flex-wrap justify-between gap-1">
              <span>
                {attempt.event === 'webhook.test' ? 'Test delivery' : eventLabels[attempt.event]}
              </span>
              <span className={attempt.failure === null ? 'text-ink-2' : 'text-red'}>
                {attemptStatus(attempt)}
              </span>
            </div>
            <p className="m-0 text-meta text-ink-3">
              Attempt {attempt.attempt} · {new Date(attempt.startedAt).toLocaleString()}
              {attempt.nextAttemptAt !== null &&
                ` · Retry due ${new Date(attempt.nextAttemptAt).toLocaleString()}`}
            </p>
            <code className="text-meta break-all text-ink-3">{attempt.deliveryId}</code>
          </li>
        ))}
      </ul>
    </section>
  );
}
