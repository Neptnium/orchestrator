import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { SettingsRow } from '../../ui/SettingsRow';
import {
  CreatedPersonalTokenSchema,
  MAX_PERSONAL_TOKEN_EXPIRY_DAYS,
  PERSONAL_TOKEN_SCOPES,
  PersonalTokenListSchema,
  type PersonalToken,
  type PersonalTokenScope,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';

const PATH = '/api/auth/tokens';
const KEY = ['personal-tokens'] as const;

function tokenDate(value: string) {
  return new Date(value).toLocaleString();
}

/**
 * User settings for issuing, inspecting and revoking personal access tokens.
 * @returns The tokens page.
 */
export function TokensPage() {
  const client = useQueryClient();
  const now = useNow();
  const tokens = useQuery({
    queryKey: KEY,
    queryFn: ({ signal }) => apiJson('GET', PATH, PersonalTokenListSchema, undefined, signal),
  });
  const [selected, setSelected] = useState<PersonalToken | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => apiVoid('DELETE', `${PATH}/${id}`),
    onSuccess: async () => {
      setSelected(null);
      await client.invalidateQueries({ queryKey: KEY });
    },
  });
  return (
    <>
      <InstanceSettingsLayout
        title="Tokens"
        description="Use personal access tokens to call the HTTP API as your account. Access to organization resources depends on your current membership and the token’s scopes."
      >
        <SettingsGroup title="Create a token">
          <TokenForm onCreated={() => void client.invalidateQueries({ queryKey: KEY })} />
        </SettingsGroup>
        <SettingsGroup title="Your tokens" className="pb-2">
          {tokens.isPending && <p role="status">Loading tokens…</p>}
          {tokens.isError && <p role="alert">{errorMessage(tokens.error)}</p>}
          {tokens.data?.length === 0 && (
            <p className="text-ink-3">You have no personal access tokens.</p>
          )}
          <ul className="m-0 list-none p-0">
            {tokens.data?.map((token) => (
              <li
                key={token.id}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3"
              >
                <div className="min-w-0 text-secondary">
                  <p className="m-0 font-semibold break-words">{token.name}</p>
                  <p className="m-0 break-words text-ink-2">{token.scopes.join(', ')}</p>
                  <p className="m-0 text-ink-3">
                    {Date.parse(token.expiresAt) <= now ? 'Expired' : 'Expires'}{' '}
                    {tokenDate(token.expiresAt)}
                  </p>
                  <p className="m-0 text-ink-3">
                    {token.lastUsedAt === null
                      ? 'Unused'
                      : `Last used ${tokenDate(token.lastUsedAt)}`}
                  </p>
                </div>
                <Button
                  touchTarget
                  aria-label={`Revoke ${token.name}`}
                  onClick={() => {
                    revoke.reset();
                    setSelected(token);
                  }}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        </SettingsGroup>
      </InstanceSettingsLayout>
      <ConfirmDialog
        open={selected !== null}
        title={`Revoke ${selected?.name ?? 'token'}?`}
        description="API requests using this token will lose access."
        confirmLabel="Revoke token"
        destructive
        pending={revoke.isPending}
        error={revoke.error}
        onClose={() => {
          setSelected(null);
        }}
        onConfirm={() => {
          if (selected !== null) revoke.mutate(selected.id);
        }}
      />
    </>
  );
}

function TokenForm({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState('');
  const [days, setDays] = useState('30');
  const [scopes, setScopes] = useState<PersonalTokenScope[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const result = await apiJson('POST', PATH, CreatedPersonalTokenSchema, {
        name,
        scopes,
        expiresInDays: Number(days),
      });
      setToken(result.token);
      setCopied(false);
      setName('');
      setScopes([]);
      onCreated();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  async function copyToken(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setError(null);
      setCopied(true);
    } catch {
      setError('Select the token value to copy it.');
    }
  }

  if (token !== null) {
    return (
      <section
        aria-label="New token"
        className="flex flex-col gap-3 rounded-control border border-line p-4"
      >
        <p role="status" className="m-0 text-ink-2">
          Copy your token now. This is the only time it appears.
        </p>
        <TextField
          label="Token value"
          value={token}
          readOnly
          autoComplete="off"
          spellCheck={false}
        />
        <div className="flex gap-2">
          <Button
            variant="primary"
            onClick={() => {
              void copyToken(token);
            }}
          >
            {copied ? 'Copied' : 'Copy token'}
          </Button>
          <Button
            onClick={() => {
              setToken(null);
              setError(null);
            }}
          >
            Done
          </Button>
        </div>
        {error !== null && (
          <p role="alert" className="m-0 text-red">
            {error}
          </p>
        )}
      </section>
    );
  }
  return (
    <form onSubmit={(event) => void create(event)} className="flex flex-col pb-4">
      <SettingsRow
        label="Name"
        description="Identify this token in your list."
        control={() => (
          <TextField
            label="Name"
            hideLabel
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
            required
            maxLength={100}
            className="w-44 mobile:w-32"
          />
        )}
      />
      <SettingsRow
        label="Expiry"
        description="How long the token can be used."
        control={({ labelId, descriptionId }) => (
          <select
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            value={days}
            onChange={(event) => {
              setDays(event.target.value);
            }}
            className="h-[34px] rounded-control border border-input-stroke bg-surface px-2.5 text-ink"
          >
            <option value="7">7 days</option>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value={MAX_PERSONAL_TOKEN_EXPIRY_DAYS}>
              {MAX_PERSONAL_TOKEN_EXPIRY_DAYS} days
            </option>
          </select>
        )}
      />
      <fieldset className="m-0 mt-3 min-w-0 border-0 p-0">
        <legend className="mb-2 text-secondary font-medium text-ink-2">Scopes</legend>
        <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
          {PERSONAL_TOKEN_SCOPES.map((scope) => (
            <label key={scope} className="flex items-center gap-2 text-secondary">
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setScopes((current) =>
                    checked ? [...current, scope] : current.filter((value) => value !== scope),
                  );
                }}
              />
              <code className="break-all">{scope}</code>
            </label>
          ))}
        </div>
      </fieldset>
      {error !== null && (
        <p role="alert" className="m-0 text-red">
          {error}
        </p>
      )}
      <Button
        type="submit"
        variant="primary"
        className="mt-4 self-end"
        disabled={pending || scopes.length === 0}
      >
        {pending ? 'Creating…' : 'Create token'}
      </Button>
    </form>
  );
}
