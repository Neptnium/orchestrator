import {
  type AgentDriverId,
  CreateSessionRequestSchema,
  MAX_SESSION_NAME_LENGTH,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState, type SubmitEvent } from 'react';
import { createSession } from '../lib/api';
import { errorMessage } from '../lib/http';
import { driversQuery, queryKeys } from '../lib/queries';
import { Button } from './Button';
import { TextField } from './TextField';

/** Field errors of the form. */
interface FieldErrors {
  name: string | null;
  repoUrl: string | null;
}

const NO_ERRORS: FieldErrors = { name: null, repoUrl: null };

/** Human labels of the agent drivers. */
const DRIVER_LABELS: Record<AgentDriverId, string> = {
  fake: 'Fake agent (scripted demo)',
  'claude-code': 'Claude Code',
  codex: 'Codex',
};

/**
 * Form creating a session: a name, an agent driver and an optional public https git URL,
 * validated with `CreateSessionRequestSchema` before posting. Navigates to
 * the new session on success.
 *
 * @returns The form.
 */
export function CreateSessionForm() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [driver, setDriver] = useState<AgentDriverId>('fake');
  const drivers = useQuery(driversQuery());
  const [errors, setErrors] = useState<FieldErrors>(NO_ERRORS);
  const mutation = useMutation({
    mutationFn: createSession,
    onSuccess: async (session) => {
      queryClient.setQueryData(queryKeys.session(session.id), session);
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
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
        if (issue.path[0] === 'name')
          fieldErrors.name = `Enter a name (up to ${MAX_SESSION_NAME_LENGTH} characters).`;
        if (issue.path[0] === 'repoUrl') {
          fieldErrors.repoUrl = 'Enter a public https git URL without credentials.';
        }
      }
      setErrors(fieldErrors);
      return;
    }
    setErrors(NO_ERRORS);
    mutation.mutate(parsed.data);
  };

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
    >
      <h2 className="font-semibold">New session</h2>
      <TextField
        label="Name"
        required
        maxLength={MAX_SESSION_NAME_LENGTH}
        value={name}
        error={errors.name}
        onChange={(event) => {
          setName(event.target.value);
        }}
      />
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Agent</span>
        <select
          className="min-h-10 rounded-md border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900"
          value={driver}
          onChange={(event) => {
            setDriver(event.target.value as AgentDriverId);
          }}
        >
          {(drivers.data ?? [{ id: 'fake' as const, available: true, reason: null }]).map((d) => (
            <option key={d.id} value={d.id} disabled={!d.available} title={d.reason ?? undefined}>
              {DRIVER_LABELS[d.id]}
              {d.available ? '' : ' (not configured)'}
            </option>
          ))}
        </select>
      </label>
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
      />
      {mutation.isError && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {errorMessage(mutation.error)}
        </p>
      )}
      <Button type="submit" variant="primary" disabled={mutation.isPending} className="self-start">
        {mutation.isPending ? 'Creating…' : 'Create session'}
      </Button>
    </form>
  );
}
