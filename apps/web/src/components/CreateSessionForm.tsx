import { CreateSessionRequestSchema, MAX_SESSION_NAME_LENGTH } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState, type SubmitEvent } from 'react';
import { createSession } from '../lib/api';
import { errorMessage } from '../lib/http';
import { queryKeys } from '../lib/queries';
import { Button } from './Button';
import { TextField } from './TextField';

/** Field errors of the form. */
interface FieldErrors {
  name: string | null;
  repoUrl: string | null;
}

const NO_ERRORS: FieldErrors = { name: null, repoUrl: null };

/**
 * Form creating a session: a name and an optional public https git URL,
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
