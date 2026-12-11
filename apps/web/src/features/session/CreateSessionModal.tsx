import {
  CreateSessionRequestSchema,
  DriverInfoSchema,
  MAX_SESSION_NAME_LENGTH,
  type AgentDriverId,
  type DriverInfo,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Menu, type MenuItem } from '../../ui/Menu';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { createSession } from './api';
import { driversQuery, sessionKeys } from './queries';

/** Field errors of the form. */
interface FieldErrors {
  name: string | null;
  repoUrl: string | null;
}

/** No field error. */
const NO_ERRORS: FieldErrors = { name: null, repoUrl: null };

/** Drivers shown before `GET /api/drivers` answers: the fake one, always available. */
const FALLBACK_DRIVERS: DriverInfo[] = DriverInfoSchema.array().parse([
  { id: 'fake', available: true, reason: null },
]);

/** Driver selected by default: the first available one, else the fake driver. */
const DEFAULT_DRIVER: AgentDriverId = 'fake';

/**
 * Menu entries of the agent picker: badge, name, and why a driver cannot be
 * used on this server.
 *
 * @param drivers - Drivers from the server.
 * @returns The entries.
 */
function driverItems(drivers: readonly DriverInfo[]): MenuItem<AgentDriverId>[] {
  return drivers.map((driver) => ({
    value: driver.id,
    label: AGENT_LABELS[driver.id],
    leading: <AgentBadge agent={driver.id} decorative />,
    description: driver.available
      ? driver.id === 'fake'
        ? 'Scripted demo agent'
        : undefined
      : `Not configured${driver.reason === null ? '' : `: ${driver.reason}`}`,
    disabled: !driver.available,
  }));
}

/** Props of {@link CreateSessionForm}. */
interface CreateSessionFormProps {
  /** Receives the name input, the dialog's first focus. */
  nameRef: RefObject<HTMLInputElement | null>;
  /** Called after the session is created (the page has moved to it). */
  onCreated: () => void;
  /** Called by the Cancel button. */
  onCancel: () => void;
}

/**
 * The form of the "New task" dialog: a name, the agent driver and an optional
 * public https git URL, validated with `CreateSessionRequestSchema` before
 * posting. Opens the new session on success.
 *
 * @param props - Name input ref, success and cancel handlers.
 * @returns The form.
 */
function CreateSessionForm({ nameRef, onCreated, onCancel }: CreateSessionFormProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [driver, setDriver] = useState<AgentDriverId>(DEFAULT_DRIVER);
  const [errors, setErrors] = useState<FieldErrors>(NO_ERRORS);
  const drivers = useQuery(driversQuery());
  const agentLabelId = useId();
  const mutation = useMutation({
    mutationFn: createSession,
    onSuccess: async (session) => {
      queryClient.setQueryData(sessionKeys.session(session.id), session);
      void queryClient.invalidateQueries({ queryKey: sessionKeys.sessions });
      onCreated();
      await navigate({ to: '/sessions/$sessionId', params: { sessionId: session.id } });
    },
  });

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedUrl = repoUrl.trim();
    const parsed = CreateSessionRequestSchema.safeParse({
      name,
      repoUrl: trimmedUrl === '' ? null : trimmedUrl,
      driver,
    });
    if (!parsed.success) {
      const fieldErrors = { ...NO_ERRORS };
      for (const issue of parsed.error.issues) {
        if (issue.path[0] === 'name') {
          fieldErrors.name = `Enter a name (up to ${MAX_SESSION_NAME_LENGTH} characters).`;
        }
        if (issue.path[0] === 'repoUrl') {
          fieldErrors.repoUrl = 'Enter a public https git URL without credentials.';
        }
      }
      setErrors(fieldErrors);
      return;
    }
    setErrors(NO_ERRORS);
    // Only what the form sets: the server applies the defaults of the other fields.
    const { name: validName, repoUrl: validUrl, driver: validDriver } = parsed.data;
    mutation.mutate({ name: validName, repoUrl: validUrl, driver: validDriver });
  };

  const items = driverItems(drivers.data ?? FALLBACK_DRIVERS);
  const selected = items.find((item) => item.value === driver);

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <TextField
        ref={nameRef}
        label="Name"
        required
        maxLength={MAX_SESSION_NAME_LENGTH}
        autoComplete="off"
        placeholder="What should the agent do?"
        value={name}
        error={errors.name}
        onChange={(event) => {
          setName(event.target.value);
        }}
        className="[&_input]:h-10"
      />
      <div className="flex flex-col gap-1.5">
        <span id={agentLabelId} className="text-secondary font-medium text-ink-2">
          Agent
        </span>
        <Menu
          label="Agent"
          items={items}
          value={driver}
          onSelect={setDriver}
          className="min-w-[280px]"
          renderTrigger={(props) => (
            <DropdownTrigger
              {...props}
              aria-labelledby={`${agentLabelId} ${props.id}`}
              leading={<AgentBadge agent={driver} decorative />}
              className="h-10 self-start"
            >
              {selected?.label ?? AGENT_LABELS[driver]}
            </DropdownTrigger>
          )}
        />
      </div>
      <TextField
        label="Git repository (optional)"
        type="url"
        inputMode="url"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="https://github.com/owner/repo.git"
        hint="Public https URL, cloned into the sandbox."
        value={repoUrl}
        error={errors.repoUrl}
        onChange={(event) => {
          setRepoUrl(event.target.value);
        }}
        className="[&_input]:h-10"
      />
      {mutation.isError && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(mutation.error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button onClick={onCancel} className="h-10 px-3.5">
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={mutation.isPending} className="h-10">
          {mutation.isPending ? 'Starting…' : 'Start task'}
        </Button>
      </div>
    </form>
  );
}

/** Props of {@link CreateSessionModal}. */
export interface CreateSessionModalProps {
  /** Whether the dialog is shown. */
  open: boolean;
  /** Closes it; focus goes back to the button that opened it. */
  onClose: () => void;
}

/**
 * The "New task" dialog (V2 modal) creating a session. The form is mounted
 * only while open, so it starts empty each time.
 *
 * @param props - Open state and close handler.
 * @returns The dialog.
 */
export function CreateSessionModal({ open, onClose }: CreateSessionModalProps) {
  const nameRef = useRef<HTMLInputElement>(null);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New task"
      className="max-w-[520px]"
      initialFocusRef={nameRef}
      closeOnVeilClick={false}
    >
      {open && <CreateSessionForm nameRef={nameRef} onCreated={onClose} onCancel={onClose} />}
    </Modal>
  );
}
