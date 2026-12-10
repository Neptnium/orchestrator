import { APP_DISPLAY_NAME } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createRoute, useNavigate } from '@tanstack/react-router';
import { useState, type SubmitEvent } from 'react';
import { Button } from '../components/Button';
import { TextField } from '../components/TextField';
import { login } from '../lib/api';
import { errorMessage } from '../lib/http';
import { queryKeys } from '../lib/queries';
import { rootRoute } from './root';

/** Search params of the login page. */
interface LoginSearch {
  /** Path to go back to after login. */
  redirect?: string;
}

/**
 * Keeps only same-site paths, so the redirect cannot send the user elsewhere.
 *
 * @param search - Raw search params.
 * @returns The validated search params.
 */
function validateLoginSearch(search: Record<string, unknown>): LoginSearch {
  const { redirect } = search;
  const safe =
    typeof redirect === 'string' && redirect.startsWith('/') && !redirect.startsWith('//');
  return safe ? { redirect } : {};
}

/**
 * Login form: email and password, posted to `/api/auth/login`.
 *
 * @returns The page.
 */
function LoginPage() {
  const { redirect } = loginRoute.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const mutation = useMutation({
    mutationFn: login,
    onSuccess: async (me) => {
      queryClient.setQueryData(queryKeys.me, me);
      await navigate({ href: redirect ?? '/', replace: true });
    },
  });

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    mutation.mutate({ email: email.trim(), password });
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-4 py-10">
      <h1 className="mb-6 text-center text-2xl font-semibold">{APP_DISPLAY_NAME}</h1>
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
        />
        <p id="login-error" role="alert" className="min-h-5 text-sm text-red-600 dark:text-red-400">
          {mutation.isError ? errorMessage(mutation.error) : ''}
        </p>
        <Button type="submit" variant="primary" disabled={mutation.isPending}>
          {mutation.isPending ? 'Logging in…' : 'Log in'}
        </Button>
      </form>
    </main>
  );
}

/** `/login`: the login page. `?redirect=` is where to go after login. */
export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  validateSearch: validateLoginSearch,
  component: LoginPage,
});
