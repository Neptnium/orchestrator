import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type SubmitEvent } from 'react';
import { APP_DISPLAY_NAME, type SsoLoginErrorCode, type SsoLoginProvider } from '@app/protocol';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { TextField } from '../../ui/TextField';
import { Wordmark } from '../../ui/Wordmark';
import { browserNavigation } from '../source-control/api';
import { useBackForwardReset } from '../source-control/use-back-forward-reset';
import { login, startSsoLogin } from './api';
import { authKeys, ssoLoginQuery } from './queries';
import { SSO_ERROR_TEXT } from './sso-errors';

/** Props of {@link LoginPage}. */
export interface LoginPageProps {
  /** Same-site path to open after login; `/` when absent. */
  redirect?: string;
  /** Why a sign-in with an identity provider failed, from the URL. */
  ssoError?: SsoLoginErrorCode;
  /** Drops it from the URL (its close button, or another attempt). */
  onDismissSsoError?: () => void;
}

/**
 * Login page in the V2 look: the wordmark over a panel card on the ambient
 * ground. When the server has identity providers, one "Sign in with <name>"
 * button each comes first, then "or" and the password form; without any,
 * the email, password and primary "Log in" button alone, as before.
 *
 * The password form posts to `/api/auth/login`, stores the user in the query
 * cache and opens `redirect`. A provider's button starts a sign-in (the
 * server answers the provider's address) and sends the browser there; the
 * provider sends it back to the server, which logs it in and opens
 * `redirect`, or comes back here with `?sso_error=`, shown above the buttons.
 *
 * @param props - Where to go after login, and a failed sign-in's code.
 * @returns The page.
 */
export function LoginPage({ redirect, ssoError, onDismissSsoError }: LoginPageProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const sso = useQuery(ssoLoginQuery());
  const providers = sso.data?.providers ?? [];
  // The provider the browser is leaving for, and why the last start failed.
  const [leavingFor, setLeavingFor] = useState<SsoLoginProvider | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  useBackForwardReset(() => {
    setLeavingFor(null);
  });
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
    setStartError(null);
    if (ssoError !== undefined) onDismissSsoError?.();
    mutation.mutate({ email: email.trim(), password });
  };

  const signInWith = async (provider: SsoLoginProvider): Promise<void> => {
    if (leavingFor !== null) return;
    mutation.reset();
    setStartError(null);
    setLeavingFor(provider);
    try {
      const { authorizationUrl } = await startSsoLogin(
        provider.slug,
        redirect === undefined ? {} : { redirect },
        provider.saml,
      );
      browserNavigation.assign(authorizationUrl);
    } catch (error) {
      setStartError(`Could not open ${provider.displayName}: ${errorMessage(error)}`);
      setLeavingFor(null);
    }
  };

  const ssoMessage = startError ?? (ssoError === undefined ? null : SSO_ERROR_TEXT[ssoError]);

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
          <p className="m-0 text-secondary text-ink-3">
            {providers.length > 0
              ? 'Sign in with your identity provider, or with the account set up on this server.'
              : 'Use the account set up on this server.'}
          </p>
        </div>
        {ssoMessage !== null && (
          <div
            id="sso-error"
            role="alert"
            className="flex items-start gap-2 rounded-card border border-line bg-surface px-3 py-2.5 text-secondary text-red"
          >
            <p className="m-0 min-w-0 flex-1">{ssoMessage}</p>
            {startError === null && onDismissSsoError !== undefined && (
              <IconButton
                icon="x"
                label="Dismiss message"
                size={24}
                iconSize={14}
                muted
                onClick={onDismissSsoError}
                className="-my-0.5 -mr-1 mobile:size-10!"
              />
            )}
          </div>
        )}
        {providers.length > 0 && (
          <>
            <ul aria-label="Single sign-on" className="m-0 flex list-none flex-col gap-2 p-0">
              {providers.map((provider) => (
                <li key={`${provider.saml === true ? 'saml' : 'oidc'}:${provider.slug}`}>
                  <Button
                    touchTarget
                    icon="sign-in"
                    disabled={leavingFor !== null}
                    onClick={() => {
                      void signInWith(provider);
                    }}
                    className="h-10 w-full justify-center border! border-line-strong bg-surface! text-ink! disabled:text-ink-4!"
                  >
                    {leavingFor === provider
                      ? `Opening ${provider.displayName}…`
                      : `Sign in with ${provider.displayName}`}
                  </Button>
                </li>
              ))}
            </ul>
            <div aria-hidden="true" className="flex items-center gap-3 text-meta text-ink-3">
              <span className="h-px flex-1 bg-line" />
              or
              <span className="h-px flex-1 bg-line" />
            </div>
          </>
        )}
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
