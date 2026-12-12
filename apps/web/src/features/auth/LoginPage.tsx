import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type SubmitEvent } from 'react';
import { APP_DISPLAY_NAME } from '@app/protocol';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { Wordmark } from '../../ui/Wordmark';
import { login } from './api';
import { authKeys } from './queries';

/** Props of {@link LoginPage}. */
export interface LoginPageProps {
  /** Same-site path to open after login; `/` when absent. */
  redirect?: string;
}

/**
 * Login page in the V2 look: the wordmark over a panel card with email,
 * password and the primary "Log in" button, on the ambient ground. Posts to
 * `/api/auth/login`, stores the user in the query cache and opens `redirect`.
 *
 * @param props - Where to go after login.
 * @returns The page.
 */
export function LoginPage({ redirect }: LoginPageProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const mutation = useMutation({
    mutationFn: login,
    onSuccess: async (me) => {
      queryClient.setQueryData(authKeys.me, me);
      await navigate({ href: redirect ?? '/', replace: true });
    },
  });

  useEffect(() => {
    document.title = `Log in · ${APP_DISPLAY_NAME}`;
  }, []);

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    mutation.mutate({ email: email.trim(), password });
  };

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <Wordmark />
      <section
        aria-labelledby="login-heading"
        className="flex w-full max-w-[380px] flex-col gap-5 rounded-panel border border-line bg-panel px-7 pt-6 pb-7 shadow-panel mobile:px-5"
      >
        <div className="flex flex-col gap-1">
          <h1 id="login-heading" className="m-0 text-title">
            Log in
          </h1>
          <p className="m-0 text-secondary text-ink-3">Use the account set up on this server.</p>
        </div>
        <form onSubmit={onSubmit} className="flex flex-col gap-4" aria-describedby="login-error">
          <TextField
            label="Email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
            className="[&_input]:h-10"
          />
          <TextField
            label="Password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
            className="[&_input]:h-10"
          />
          <p id="login-error" role="alert" className="m-0 min-h-[18px] text-secondary text-red">
            {mutation.isError ? errorMessage(mutation.error) : ''}
          </p>
          <Button
            touchTarget
            type="submit"
            variant="primary"
            disabled={mutation.isPending}
            className="w-full justify-center"
          >
            {mutation.isPending ? 'Logging in…' : 'Log in'}
          </Button>
        </form>
      </section>
    </main>
  );
}
