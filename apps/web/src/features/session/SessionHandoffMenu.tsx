import {
  MAX_PROMPT_LENGTH,
  MAX_TRANSFER_NOTE_LENGTH,
  type Continuation,
  type SessionDetail,
  type SessionStatus,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Menu } from '../../ui/Menu';
import { Modal } from '../../ui/Modal';
import { sessionHandoffApi } from './api';
import { agentChoices } from './composer/catalog';
import { ModelPicker, type ModelSelection } from './composer/ModelPicker';
import { driversQuery, sessionKeys } from './queries';
import { handoffKey } from './handoff/query';

type Mode = 'teammate' | 'continuation';
const FIELD =
  'w-full rounded-control border border-line-raised bg-surface px-3 py-2 text-ui text-ink';

function TransferForm({
  sessionId,
  ready,
  onClose,
}: {
  sessionId: string;
  ready: boolean;
  onClose: () => void;
}) {
  const [receiverId, setReceiver] = useState('');
  const [note, setNote] = useState('');
  const client = useQueryClient();
  const receivers = useQuery({
    queryKey: ['handoff-receivers', sessionId],
    queryFn: () => sessionHandoffApi.receivers(sessionId),
    staleTime: 0,
    retry: false,
  });
  const transfer = useMutation({
    mutationFn: () =>
      sessionHandoffApi.transfer(sessionId, {
        receiverId,
        ...(note.trim() === '' ? {} : { note: note.trim() }),
      }),
    onSuccess: (request) => {
      client.setQueryData(handoffKey(sessionId), request);
      void client.invalidateQueries({ queryKey: sessionKeys.session(sessionId) });
      void client.invalidateQueries({ queryKey: sessionKeys.sessions });
      onClose();
    },
  });
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        transfer.mutate();
      }}
    >
      <label className="flex flex-col gap-1.5 text-secondary text-ink-2">
        Teammate
        <select
          className={`${FIELD} mobile:min-h-10`}
          value={receiverId}
          onChange={(event) => {
            setReceiver(event.target.value);
          }}
          required
        >
          <option value="">
            {receivers.isPending ? 'Loading teammates…' : 'Choose a teammate'}
          </option>
          {receivers.data?.map(({ id, email }) => (
            <option key={id} value={id}>
              {email}
            </option>
          ))}
        </select>
      </label>
      {receivers.data?.length === 0 && (
        <p className="m-0 text-secondary text-ink-3">No eligible teammates in this project.</p>
      )}
      <label className="flex flex-col gap-1.5 text-secondary text-ink-2">
        Note (optional)
        <textarea
          className={FIELD}
          rows={3}
          maxLength={MAX_TRANSFER_NOTE_LENGTH}
          value={note}
          onChange={(event) => {
            setNote(event.target.value);
          }}
        />
      </label>
      <p className="m-0 text-secondary text-ink-3">
        The agent pauses and queued prompts are cancelled while your teammate decides.
      </p>
      {receivers.error !== null && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(receivers.error)}
        </p>
      )}
      {transfer.error !== null && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(transfer.error)}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button className="mobile:min-h-10" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          className="mobile:min-h-10"
          disabled={!ready || receiverId === '' || transfer.isPending}
        >
          {transfer.isPending ? 'Sending…' : 'Request handoff'}
        </Button>
      </div>
    </form>
  );
}

function NoteEditor({
  draft,
  session,
  ready,
  onStart,
  pending,
}: {
  draft: Continuation;
  session: SessionDetail;
  ready: boolean;
  onStart: (input: { draftId: string; note: string } & ModelSelection) => void;
  pending: boolean;
}) {
  const [note, setNote] = useState(draft.note ?? '');
  const [selection, setSelection] = useState<ModelSelection>({
    driver: session.driver,
    model: session.model,
    effort: session.effort,
  });
  const drivers = useQuery(driversQuery());
  const label = useId();
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onStart({ draftId: draft.id, note: note.trim(), ...selection });
      }}
    >
      <label className="flex flex-col gap-1.5 text-secondary text-ink-2">
        Handoff note
        <textarea
          className={FIELD}
          rows={9}
          maxLength={MAX_PROMPT_LENGTH}
          value={note}
          onChange={(event) => {
            setNote(event.target.value);
          }}
          required
        />
      </label>
      <div className="flex flex-col gap-1.5">
        <span id={label} className="text-secondary text-ink-2">
          Agent and model
        </span>
        <ModelPicker
          variant="field"
          placement="bottom-start"
          labelId={label}
          agents={agentChoices({
            catalog: { drivers: drivers.data, failed: drivers.isError },
            include: selection.driver,
          })}
          value={selection}
          onChange={setSelection}
        />
      </div>
      <p className="m-0 text-secondary text-ink-3">
        The new session starts from the pushed branch. This session stops when the new one is ready.
      </p>
      <Button
        className="self-end"
        variant="primary"
        type="submit"
        disabled={!ready || note.trim() === '' || pending}
      >
        Start new session
      </Button>
    </form>
  );
}

function ContinuationForm({
  session,
  ready,
  onClose,
}: {
  session: SessionDetail;
  ready: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const key = ['handoff-continuation', session.id];
  const query = useQuery({
    queryKey: key,
    queryFn: () => sessionHandoffApi.continuation(session.id),
    refetchInterval: ({ state }) =>
      state.data?.status === 'writing' || state.data?.status === 'starting' ? 1000 : false,
    staleTime: 0,
    retry: false,
  });
  const receive = (next: Continuation) => {
    client.setQueryData(key, next);
  };
  const request = useMutation({
    mutationFn: () => sessionHandoffApi.requestNote(session.id),
    onSuccess: receive,
  });
  const start = useMutation({
    mutationFn: (input: Parameters<typeof sessionHandoffApi.continue>[1]) =>
      sessionHandoffApi.continue(session.id, input),
    onSuccess: (next) => {
      receive(next);
      void client.invalidateQueries({ queryKey: sessionKeys.sessions });
    },
  });
  const draft = query.data;
  const error = start.error ?? request.error ?? query.error;
  const editing = draft?.status === 'draft' || (draft?.status === 'failed' && draft.note !== null);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {query.isPending && (
        <p role="status" className="m-0 text-ink-2">
          Loading handoff…
        </p>
      )}
      {draft?.status === 'writing' && (
        <p role="status" className="m-0 text-ink-2">
          The agent is writing the handoff note…
        </p>
      )}
      {draft?.status === 'starting' && (
        <p role="status" className="m-0 text-ink-2">
          Starting the new session…
        </p>
      )}
      {error !== null && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(error)}
        </p>
      )}
      {draft?.error != null && (
        <p role="alert" className="m-0 text-secondary text-red">
          {draft.error}
        </p>
      )}
      {draft?.successorId != null && (
        <Link to="/sessions/$sessionId" params={{ sessionId: draft.successorId }} onClick={onClose}>
          Open new session
        </Link>
      )}
      {editing && (
        <NoteEditor
          key={draft.id}
          draft={draft}
          session={session}
          ready={ready}
          onStart={(input) => {
            start.mutate(input);
          }}
          pending={start.isPending}
        />
      )}
      {(draft === null || (draft?.status === 'failed' && draft.note === null)) && (
        <>
          <p className="m-0 text-ink-2">
            Ask the current agent for a note you can review and edit before starting a new session.
          </p>
          {!ready && (
            <p className="m-0 text-secondary text-ink-3">Wait for the session to be idle.</p>
          )}
          <Button
            className="self-end"
            variant="primary"
            onClick={() => {
              request.mutate();
            }}
            disabled={!ready || request.isPending}
          >
            Request handoff note
          </Button>
        </>
      )}
    </div>
  );
}

/**
 * Opens the teammate or continuation form from the session actions menu.
 * @param props - Session and live status used to gate requests.
 * @returns The handoff menu and its dialog.
 */
export function SessionHandoffMenu({
  session,
  status,
}: {
  session: SessionDetail;
  status: SessionStatus;
}) {
  const [mode, setMode] = useState<Mode | 'choose' | null>(null);
  const close = () => {
    setMode(null);
  };
  const ready = status === 'ready';
  const canRequest = ready || status === 'running' || status === 'waiting_permission';
  if (session.sandboxSharing !== undefined) return null;
  return (
    <>
      <Menu
        label="Session actions"
        items={[
          { value: 'choose', label: 'Hand off', leading: <Icon name="arrow-right" size={16} /> },
        ]}
        placement="bottom-end"
        onSelect={setMode}
        renderTrigger={(props) => (
          <IconButton {...props} icon="more-vertical" label="Session actions" muted />
        )}
      />
      <Modal
        open={mode !== null}
        onClose={close}
        title="Hand off session"
        className={
          mode === 'teammate' ? 'max-w-[420px] [&_[aria-label=Close]]:hidden' : 'max-w-[520px]'
        }
      >
        {mode === 'continuation' && (
          <Button
            onClick={() => {
              setMode('choose');
            }}
            className="mb-3"
          >
            Handoff options
          </Button>
        )}
        {mode === 'choose' && (
          <div className="flex flex-col items-stretch gap-2">
            <Button
              onClick={() => {
                setMode('teammate');
              }}
            >
              Hand off to a teammate
            </Button>
            <Button
              onClick={() => {
                setMode('continuation');
              }}
            >
              Continue in a new session
            </Button>
          </div>
        )}
        {mode === 'teammate' && (
          <TransferForm sessionId={session.id} ready={canRequest} onClose={close} />
        )}
        {mode === 'continuation' && (
          <ContinuationForm session={session} ready={ready} onClose={close} />
        )}
      </Modal>
    </>
  );
}
