import {
  invitationTokenFromHash,
  MIN_ACCOUNT_PASSWORD_LENGTH,
  type InvitationPreview,
  type Me,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { isUnauthorized } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { TextField } from '../../ui/TextField';
import { Wordmark } from '../../ui/Wordmark';
import { login, logout } from '../auth/api';
import { authKeys, meQuery } from '../auth/queries';
import { FieldMessage } from '../project-settings/layout';
import { organizationKeys, roleLabels } from './access';
import { organizationError, organizationErrorText, organizationsApi } from './api';

/**
 * Public invitation route. The invitation token stays in the fragment and JSON request bodies.
 *
 * @returns The public invitation page.
 */
export function AcceptInvitationPage() {
  const hash = useLocation({ select: (location) => location.hash });
  const token = invitationTokenFromHash(hash);
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <Wordmark />
      <section
        aria-labelledby="invitation-heading"
        className="flex w-full max-w-[440px] flex-col gap-4 rounded-panel border border-line bg-panel px-7 pt-6 pb-7 shadow-panel mobile:px-5"
      >
        <h1 id="invitation-heading" className="m-0 text-title">
          Organization invitation
        </h1>
        {token === null ? (
          <FieldMessage>
            This invitation link is invalid. Ask an organization administrator for a new one.
          </FieldMessage>
        ) : (
          <InvitationDetails key={token} token={token} />
        )}
        <Link to="/login" className="self-start text-secondary text-ink-2">
          Go to login
        </Link>
      </section>
    </main>
  );
}

function InvitationDetails({ token }: { token: string }) {
  const previewId = useId();
  const preview = useQuery({
    queryKey: ['invitation-preview', previewId],
    queryFn: ({ signal }) => organizationsApi.preview(token, signal),
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  });
  const me = useQuery({ ...meQuery(), retry: false });

  if (preview.isError) {
    return (
      <>
        <FieldMessage>{organizationErrorText(preview.error)}</FieldMessage>
        {organizationError(preview.error) === null && (
          <Button
            touchTarget
            onClick={() => {
              void preview.refetch();
            }}
          >
            Try again
          </Button>
        )}
      </>
    );
  }
  if (me.isError && !isUnauthorized(me.error)) {
    return (
      <>
        <FieldMessage>Could not check your account. {organizationErrorText(me.error)}</FieldMessage>
        <Button
          touchTarget
          onClick={() => {
            void me.refetch();
          }}
        >
          Try again
        </Button>
      </>
    );
  }
  if (preview.data === undefined || me.isPending) return <Spinner label="Checking invitation" />;
  return <InvitationForm preview={preview.data} token={token} me={me.data} />;
}

function InvitationForm({
  preview,
  token,
  me,
}: {
  preview: InvitationPreview;
  token: string;
  me: Me | undefined;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [password, setPassword] = useState('');
  const [existingAccount, setExistingAccount] = useState(preview.accountExists);
  const [notice, setNotice] = useState('');
  const wrongAccount =
    me !== undefined && me.email.trim().toLowerCase() !== preview.email.trim().toLowerCase();
  const join = async (account: Me) => {
    client.setQueryData(authKeys.me, account);
    void client.invalidateQueries({ queryKey: organizationKeys.list });
    await navigate({ to: '/', replace: true });
  };
  const mutation = useMutation({
    mutationFn: async (action: 'login' | 'register' | 'accept' | 'logout') => {
      if (action === 'logout') {
        await logout();
        client.removeQueries({
          predicate: (query) =>
            query.queryKey[0] !== 'invitation-preview' && query.queryKey[0] !== authKeys.me[0],
        });
        await client.resetQueries({ queryKey: authKeys.me });
      } else if (action === 'login') {
        client.setQueryData(authKeys.me, await login({ email: preview.email, password }));
      } else {
        await join(
          action === 'register'
            ? await organizationsApi.register(token, password)
            : await organizationsApi.accept(token),
        );
      }
    },
    onSuccess: () => {
      setPassword('');
    },
    onError: (error, action) => {
      if (action === 'accept' && isUnauthorized(error)) {
        void client.resetQueries({ queryKey: authKeys.me });
      }
      const code = organizationError(error)?.code;
      if (code === 'account_exists') {
        setExistingAccount(true);
        setPassword('');
        setNotice(organizationErrorText(error));
        return;
      }
      setNotice(organizationErrorText(error));
    },
  });
  const code = organizationError(mutation.error)?.code;
  const closed =
    code === 'invitation_expired' ||
    code === 'invitation_revoked' ||
    code === 'invitation_used' ||
    code === 'invitation_not_found' ||
    code === 'already_member';
  const needLogout = wrongAccount || code === 'invitation_email_mismatch';
  const action = needLogout
    ? 'logout'
    : me !== undefined
      ? 'accept'
      : existingAccount
        ? 'login'
        : 'register';

  return (
    <>
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-[20px]/7 font-semibold [overflow-wrap:anywhere]">
          {preview.organizationName}
        </h2>
        <p className="m-0 text-ink-2 [overflow-wrap:anywhere]">
          Invitation for {preview.email} · {roleLabels[preview.role]}
        </p>
        <p className="m-0 text-meta text-ink-3">
          Expires{' '}
          <time dateTime={preview.expiresAt}>{new Date(preview.expiresAt).toLocaleString()}</time>
        </p>
      </div>
      {needLogout && notice === '' && (
        <FieldMessage>
          This invitation is for a different email. Sign out to use the invited account.
        </FieldMessage>
      )}
      {notice !== '' && <FieldMessage>{notice}</FieldMessage>}
      {!closed && (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            setNotice('');
            mutation.mutate(action);
          }}
        >
          {(action === 'login' || action === 'register') && (
            <TextField
              label={action === 'login' ? 'Password' : 'Create password'}
              type="password"
              autoComplete={action === 'login' ? 'current-password' : 'new-password'}
              required
              minLength={action === 'register' ? MIN_ACCOUNT_PASSWORD_LENGTH : undefined}
              hint={
                action === 'register'
                  ? `At least ${MIN_ACCOUNT_PASSWORD_LENGTH} characters.`
                  : undefined
              }
              value={password}
              className="[&_input]:h-11"
              onChange={(event) => {
                setPassword(event.target.value);
              }}
            />
          )}
          <Button
            touchTarget
            variant="primary"
            type="submit"
            className="justify-center"
            disabled={mutation.isPending}
          >
            {mutation.isPending
              ? 'Please wait…'
              : action === 'logout'
                ? 'Sign out'
                : action === 'accept'
                  ? 'Accept invitation'
                  : action === 'login'
                    ? 'Log in'
                    : 'Create account and join'}
          </Button>
        </form>
      )}
      {code === 'already_member' && <Link to="/">Open the app</Link>}
    </>
  );
}
