import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { flushSync } from 'react-dom';
import { useEffect, useState, type SubmitEvent } from 'react';
import { APP_DISPLAY_NAME } from '@app/protocol';
import { ApiRequestError, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { Wordmark } from '../../ui/Wordmark';
import { completeSetup, type SetupStatus } from './api';
import { authKeys } from './queries';

/** Shortest password the server accepts (its `MIN_PASSWORD_LENGTH`). */
const MIN_PASSWORD_LENGTH = 8;

/**
 * First-run setup page, in the V2 look of the login page: the wordmark over
 * a panel card with the one-time token from the server logs, the admin's
 * email, password and its confirmation. Length and confirmation are checked
 * here before sending; the server checks the token, its expiry, the
 * password rules and the throttle, and its message is shown as it comes.
 * On success the server has logged the new admin in: the user is stored in
 * the query cache and the home page opens.
 *
 * @returns The page.
 */
export function SetupPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [token, setToken] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [checked, setChecked] = useState(false);
  const mutation = useMutation({
    mutationFn: completeSetup,
    onSuccess: async (me) => {
      queryClient.setQueryData(authKeys.me, me);
      queryClient.setQueryData<SetupStatus>(authKeys.setup, { needed: false });
      await navigate({ to: '/', replace: true });
    },
  });

  useEffect(() => {
    document.title = `Set up · ${APP_DISPLAY_NAME}`;
  }, []);

  const passwordError =
    checked && password.length < MIN_PASSWORD_LENGTH
      ? `Use at least ${String(MIN_PASSWORD_LENGTH)} characters.`
      : null;
  const confirmError = checked && confirm !== password ? 'The passwords do not match.' : null;
  const alreadyDone = mutation.error instanceof ApiRequestError && mutation.error.status === 409;

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (password.length < MIN_PASSWORD_LENGTH || confirm !== password) {
      const form = event.currentTarget;
      flushSync(() => {
        setChecked(true);
      });
      form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    mutation.mutate({ token: token.trim(), email: email.trim(), password });
  };

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <Wordmark />
      <section
        aria-labelledby="setup-heading"
        className="flex w-full max-w-[380px] flex-col gap-5 rounded-panel border border-line bg-panel px-7 pt-6 pb-7 shadow-panel mobile:px-5"
      >
        <div className="flex flex-col gap-1">
          <h1 id="setup-heading" className="m-0 text-title">
            Create the instance administrator account
          </h1>
          <p className="m-0 text-secondary text-ink-3">
            The first account on this server becomes the instance administrator.
          </p>
        </div>
        <form onSubmit={onSubmit} className="flex flex-col gap-4" aria-describedby="setup-error">
          <TextField
            label="Setup token"
            hint="Printed in the server logs, on the FIRST-RUN SETUP line. A restart prints a new one."
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            required
            value={token}
            onChange={(event) => {
              setToken(event.target.value);
            }}
            className="[&_input]:h-10 [&_input]:font-code"
          />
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
            autoComplete="new-password"
            required
            hint={
              passwordError === null
                ? `At least ${String(MIN_PASSWORD_LENGTH)} characters.`
                : undefined
            }
            error={passwordError}
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
            className="[&_input]:h-10"
          />
          <TextField
            label="Confirm password"
            type="password"
            autoComplete="new-password"
            required
            error={confirmError}
            value={confirm}
            onChange={(event) => {
              setConfirm(event.target.value);
            }}
            className="[&_input]:h-10"
          />
          <p id="setup-error" role="alert" className="m-0 min-h-[18px] text-secondary text-red">
            {mutation.isError ? errorMessage(mutation.error) : ''}
            {alreadyDone && (
              <>
                {' '}
                <Link to="/login" replace>
                  Go to the login page
                </Link>
              </>
            )}
          </p>
          <Button
            touchTarget
            type="submit"
            variant="primary"
            disabled={mutation.isPending}
            className="w-full justify-center"
          >
            {mutation.isPending ? 'Creating the account…' : 'Create account'}
          </Button>
        </form>
      </section>
    </main>
  );
}
