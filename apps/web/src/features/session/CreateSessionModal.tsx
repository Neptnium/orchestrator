import { AccountPicker } from '../agent-accounts/AccountPicker';
import {
  modelProvider,
  APPROVAL_MODE_INFO,
  CreateSessionRequestSchema,
  DEFAULT_APPROVAL_MODE,
  MAX_SESSION_NAME_LENGTH,
  type ApprovalMode,
  type CreateSessionRequest,
  type SessionDetail,
} from '@app/protocol';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { createSession } from './api';
import { ApprovalMenu } from './composer/ApprovalMenu';
import { agentChoices } from './composer/catalog';
import { ModelPicker, type ModelSelection } from './composer/ModelPicker';
import { driversQuery, sessionKeys } from './queries';

/** Field errors of the form. */
interface FieldErrors {
  name: string | null;
  repoUrl: string | null;
}

/** No field error. */
const NO_ERRORS: FieldErrors = { name: null, repoUrl: null };

/** What the picker says while a driver's model list is unknown. */
const UNKNOWN_MODELS_HINT =
  'Models can load when an account connects or a session starts. Until then the default model is used.';

/** The dialog's create request, owned by the dialog so it knows when it may close. */
type CreateMutation = UseMutationResult<SessionDetail, Error, CreateSessionRequest>;

/** Props of {@link CreateSessionForm}. */
interface CreateSessionFormProps {
  /** Receives the name input, the dialog's first focus. */
  nameRef: RefObject<HTMLInputElement | null>;
  /** The create request (pending state, error, `mutate`). */
  mutation: CreateMutation;
  /** Called by the Cancel button (disabled while the request runs). */
  onCancel: () => void;
}

/**
 * The form of the "New task" dialog: a name, the agent, model and effort
 * (the composer's model picker), the approval mode and an optional public
 * https git URL, validated with `CreateSessionRequestSchema` before posting.
 *
 * @param props - Name input ref, create request and cancel handler.
 * @returns The form.
 */
function CreateSessionForm({ nameRef, mutation, onCancel }: CreateSessionFormProps) {
  const [name, setName] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [chosenSelection, setSelection] = useState<ModelSelection>();
  const [accountId, setAccountId] = useState<string>();
  const [chosenApproval, setApprovalMode] = useState<ApprovalMode>(DEFAULT_APPROVAL_MODE);
  const [errors, setErrors] = useState<FieldErrors>(NO_ERRORS);
  const drivers = useQuery({
    ...driversQuery(undefined, accountId),
    placeholderData: keepPreviousData,
  });
  const offered = drivers.data ?? [];
  const defaultDriver = offered.find(({ available }) => available) ?? offered[0];
  const selection = offered.some(({ id }) => id === chosenSelection?.driver)
    ? chosenSelection
    : defaultDriver && { driver: defaultDriver.id, model: null, effort: null };
  const approvalMode = selection?.driver === 'aider' ? 'auto_approve' : chosenApproval;
  const agentLabelId = useId();
  const approvalLabelId = useId();

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selection === undefined) return;
    const trimmedUrl = repoUrl.trim();
    const parsed = CreateSessionRequestSchema.safeParse({
      name,
      repoUrl: trimmedUrl === '' ? null : trimmedUrl,
      ...selection,
      approvalMode,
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
    const { data } = parsed;
    mutation.mutate({
      name: data.name,
      repoUrl: data.repoUrl,
      driver: data.driver,
      model: data.model,
      effort: data.effort,
      approvalMode: data.approvalMode,
      ...(accountId === undefined ? {} : { accountId }),
    });
  };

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
      <div className="flex min-w-0 flex-col gap-1.5">
        <span id={agentLabelId} className="text-secondary font-medium text-ink-2">
          Agent and model
        </span>
        {selection === undefined ? (
          <div className="flex items-center gap-2 text-secondary text-ink-3">
            <span role="status">
              {drivers.isFetching
                ? 'Loading agents…'
                : drivers.isError
                  ? 'Could not load agents.'
                  : 'No agents are offered.'}
            </span>
            {drivers.isError && !drivers.isFetching && (
              <Button
                onClick={() => {
                  void drivers.refetch();
                }}
              >
                Retry
              </Button>
            )}
          </div>
        ) : (
          <ModelPicker
            variant="field"
            placement="bottom-start"
            labelId={agentLabelId}
            agents={agentChoices({ catalog: { drivers: drivers.data, failed: drivers.isError } })}
            value={selection}
            onChange={(next) => {
              if (
                next.driver !== selection.driver ||
                modelProvider(next.model) !== modelProvider(selection.model)
              )
                setAccountId(undefined);
              setSelection(next);
            }}
            unknownHint={UNKNOWN_MODELS_HINT}
            onRetry={() => {
              void drivers.refetch();
            }}
          />
        )}
      </div>
      {selection !== undefined && (
        <AccountPicker
          driver={selection.driver}
          model={selection.model}
          value={accountId}
          onChange={setAccountId}
        />
      )}
      <div className="flex flex-col gap-1.5">
        <span id={approvalLabelId} className="text-secondary font-medium text-ink-2">
          Approval
        </span>
        <ApprovalMenu
          variant="field"
          {...(selection === undefined ? {} : { driver: selection.driver })}
          labelId={approvalLabelId}
          value={approvalMode}
          onChange={setApprovalMode}
        />
        <span className="text-secondary text-ink-3">
          {selection?.driver === 'aider'
            ? 'Aider runs headless with Auto-approve.'
            : `${APPROVAL_MODE_INFO[approvalMode].description}. You can change it in the session.`}
        </span>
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
        <Button touchTarget onClick={onCancel} disabled={mutation.isPending} className="px-3.5">
          Cancel
        </Button>
        {selection !== undefined && (
          <Button touchTarget type="submit" variant="primary" disabled={mutation.isPending}>
            {mutation.isPending ? 'Starting…' : 'Start task'}
          </Button>
        )}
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
 * The "New task" dialog (V2 modal) creating a session, then opening it. The
 * form is mounted only while open, so it starts empty each time. While the
 * request runs the dialog cannot be closed (Cancel, the close button and
 * Escape are off): closing it would not stop the request, which would still
 * open the new session, and submitting again would create a second one.
 *
 * @param props - Open state and close handler.
 * @returns The dialog.
 */
export function CreateSessionModal({ open, onClose }: CreateSessionModalProps) {
  const nameRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const mutation = useMutation({
    mutationFn: createSession,
    onSuccess: async (session) => {
      queryClient.setQueryData(sessionKeys.session(session.id), session);
      void queryClient.invalidateQueries({ queryKey: sessionKeys.sessions });
      onClose();
      await navigate({ to: '/sessions/$sessionId', params: { sessionId: session.id } });
    },
  });
  const close = (): void => {
    if (mutation.isPending) return;
    // The next opening starts without the last attempt's error.
    mutation.reset();
    onClose();
  };
  return (
    <Modal
      open={open}
      onClose={close}
      title="New task"
      className="max-w-[520px]"
      initialFocusRef={nameRef}
      closeOnVeilClick={false}
      dismissible={!mutation.isPending}
    >
      {open && <CreateSessionForm nameRef={nameRef} mutation={mutation} onCancel={close} />}
    </Modal>
  );
}
