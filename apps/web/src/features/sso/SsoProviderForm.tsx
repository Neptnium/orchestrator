import {
  ssoCallbackPath,
  SSO_PROVIDER_SLUG_PATTERN,
  type SsoOptions,
  type SsoProvider,
} from '@app/protocol';
import { useId, useState, type SubmitEvent } from 'react';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { Toggle } from '../../ui/Toggle';
import { FieldMessage } from '../project-settings/layout';
import { CopyValue } from '../source-control/parts';
import { useLoginRecovery } from '../source-control/use-login-recovery';
import { createSsoProvider, ssoErrorText, updateSsoProvider } from './api';
import {
  checkNewProvider,
  checkProviderChanges,
  suggestSlug,
  type SsoDraftProblems,
  type SsoProviderDraft,
} from './format';

/** Props of {@link SsoProviderForm}. */
export interface SsoProviderFormProps {
  /** The provider to change; absent to add one. */
  provider?: SsoProvider;
  /** The page's options (the server's origin, for the callback URL). */
  options: SsoOptions;
  /** Called with the provider the server saved. */
  onSaved: (provider: SsoProvider) => void;
  /** Closes the form. */
  onCancel: () => void;
}

/**
 * The draft of a provider: empty to add one, its values to change it (never
 * its secret, which the server does not answer).
 *
 * @param provider - The provider to change, if any.
 * @returns The draft.
 */
function initialDraft(provider: SsoProvider | undefined): SsoProviderDraft {
  return {
    displayName: provider?.displayName ?? '',
    slug: provider?.slug ?? '',
    issuer: provider?.issuer ?? '',
    clientId: provider?.clientId ?? '',
    clientSecret: '',
    domains: provider?.allowedDomains.join(', ') ?? '',
    passwordLogin: provider?.passwordLogin ?? true,
  };
}

/**
 * "Add a provider" or "Edit <name>" (docs/sso.md): the display name, the
 * slug and the callback URL it gives (to register at the provider), the
 * issuer URL, the client ID and secret, the allowed email domains and
 * whether password login stays on. Saving sends it to the server, which
 * reads the issuer's discovery document before storing anything.
 *
 * The slug, the issuer and the client ID are fixed once the provider exists
 * (shown, not editable). The client secret is write-only: sent with a plain
 * request (not as mutation variables, which the query client keeps),
 * cleared from the form as soon as it is sent, and never put in the URL,
 * storage or a log; empty in an edit keeps the stored one.
 *
 * @param props - The provider (to change), options and handlers.
 * @returns The form.
 */
export function SsoProviderForm({ provider, options, onSaved, onCancel }: SsoProviderFormProps) {
  const editing = provider !== undefined;
  const [draft, setDraft] = useState<SsoProviderDraft>(() => initialDraft(provider));
  const [slugEdited, setSlugEdited] = useState(editing);
  const [problems, setProblems] = useState<SsoDraftProblems>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const headingId = useId();
  const passwordLabelId = useId();
  const passwordDescriptionId = useId();
  const recoverLogin = useLoginRecovery();
  const set = (fields: Partial<SsoProviderDraft>): void => {
    setDraft((current) => ({ ...current, ...fields }));
  };
  const callbackUrl = SSO_PROVIDER_SLUG_PATTERN.test(draft.slug)
    ? `${options.publicOrigin}${ssoCallbackPath(draft.slug)}`
    : null;

  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    let send: (() => Promise<SsoProvider>) | null = null;
    if (editing) {
      const { request, problems: found } = checkProviderChanges(draft);
      setProblems(found ?? {});
      if (request !== null) send = () => updateSsoProvider(provider.id, request);
    } else {
      const { request, problems: found } = checkNewProvider(draft);
      setProblems(found ?? {});
      if (request !== null) send = () => createSsoProvider(request);
    }
    if (send === null) return;
    const sentSecret = draft.clientSecret !== '';
    // The secret leaves the form's state now: whatever the answer, it is not kept.
    set({ clientSecret: '' });
    setBusy(true);
    let saved: SsoProvider;
    try {
      saved = await send();
    } catch (caught) {
      if (recoverLogin(caught)) return;
      setError(
        sentSecret
          ? `${ssoErrorText(caught)} Enter the client secret again to retry.`
          : ssoErrorText(caught),
      );
      setBusy(false);
      return;
    }
    onSaved(saved);
  };

  return (
    <form
      aria-labelledby={headingId}
      onSubmit={(event) => {
        void submit(event);
      }}
      noValidate
      className="flex flex-col gap-4 px-4 py-4"
    >
      <h4 id={headingId} className="m-0 text-ui font-semibold">
        {editing ? `Edit ${provider.displayName}` : 'Add an identity provider'}
      </h4>
      <TextField
        label="Display name"
        hint="The login page shows “Sign in with” and this name."
        value={draft.displayName}
        error={problems.displayName}
        maxLength={60}
        onChange={(event) => {
          const displayName = event.target.value;
          set(slugEdited ? { displayName } : { displayName, slug: suggestSlug(displayName) });
        }}
      />
      {editing ? (
        <FixedValue label="Slug" value={provider.slug} />
      ) : (
        <TextField
          label="Slug"
          hint="Names the provider in its callback URL. Fixed once saved."
          value={draft.slug}
          error={problems.slug}
          maxLength={32}
          autoCapitalize="none"
          spellCheck={false}
          onChange={(event) => {
            setSlugEdited(true);
            set({ slug: event.target.value.toLowerCase() });
          }}
        />
      )}
      <div className="flex flex-col gap-1">
        <span className="text-meta text-ink-3">
          Callback URL (the redirect URI to register at the provider)
        </span>
        {callbackUrl === null ? (
          <span className="text-secondary text-ink-3">Enter a slug to see it.</span>
        ) : (
          <CopyValue label="Callback URL" value={callbackUrl} />
        )}
      </div>
      {editing ? (
        <>
          <FixedValue label="Issuer URL" value={provider.issuer} />
          <FixedValue label="Client ID" value={provider.clientId} />
          <FieldMessage tone="note">
            The slug, issuer and client ID are fixed: remove the provider and add it again to change
            them.
          </FieldMessage>
        </>
      ) : (
        <>
          <TextField
            label="Issuer URL"
            hint="For example https://accounts.google.com. The server reads its /.well-known/openid-configuration."
            value={draft.issuer}
            error={problems.issuer}
            type="url"
            inputMode="url"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => {
              set({ issuer: event.target.value });
            }}
          />
          <TextField
            label="Client ID"
            value={draft.clientId}
            error={problems.clientId}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => {
              set({ clientId: event.target.value });
            }}
          />
        </>
      )}
      <TextField
        label="Client secret"
        type="password"
        autoComplete="new-password"
        hint={
          editing
            ? 'Stored encrypted and never shown again. Leave empty to keep the current one.'
            : 'Stored encrypted and never shown again.'
        }
        value={draft.clientSecret}
        error={problems.clientSecret}
        onChange={(event) => {
          set({ clientSecret: event.target.value });
        }}
      />
      <TextField
        label="Allowed email domains"
        hint="People with a verified address on these domains get an account at their first sign-in. Others can only sign in to an account that already exists with their email. Separate domains with commas."
        placeholder="example.com"
        value={draft.domains}
        error={problems.domains}
        autoCapitalize="none"
        spellCheck={false}
        onChange={(event) => {
          set({ domains: event.target.value });
        }}
      />
      <div className="flex items-start gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span id={passwordLabelId} className="text-ui text-ink">
            Password login
          </span>
          <span id={passwordDescriptionId} className="text-secondary text-ink-3">
            Off: accounts linked to this provider, or with an allowed domain, must sign in with it.
            The admin account always keeps its password.
          </span>
        </div>
        <Toggle
          checked={draft.passwordLogin}
          onCheckedChange={(passwordLogin) => {
            set({ passwordLogin });
          }}
          aria-labelledby={passwordLabelId}
          aria-describedby={passwordDescriptionId}
          touchTarget
        />
      </div>
      {error !== null && <FieldMessage>{error}</FieldMessage>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel} disabled={busy} className="mobile:h-10">
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={busy} className="mobile:h-10">
          {busy
            ? editing
              ? 'Saving…'
              : 'Checking the issuer…'
            : editing
              ? 'Save changes'
              : 'Add provider'}
        </Button>
      </div>
    </form>
  );
}

/**
 * A value that cannot change, with its label.
 *
 * @param props - Label and value.
 * @returns The value.
 */
function FixedValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-meta text-ink-3">{label}</span>
      <span className="mono text-[12.5px] break-all text-ink-2">{value}</span>
    </div>
  );
}
