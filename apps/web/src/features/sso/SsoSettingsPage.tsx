import { isAllowed } from '@app/protocol';
import { organizationActor } from '../organizations/access';
import {
  MAX_SSO_PROVIDERS,
  type SsoOptions,
  type SsoProvider,
  type SsoProviderList,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Spinner } from '../../ui/Spinner';
import { meQuery } from '../auth/queries';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { EncryptionKeyHelp } from '../project-settings/EncryptionKeyHelp';
import { FieldMessage } from '../project-settings/layout';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { CopyValue, Notice } from '../source-control/parts';
import {
  isMissingSsoRoute,
  isSsoAdminRequired,
  MISSING_SSO_ROUTES_TEXT,
  removeSsoProvider,
  SSO_ADMIN_REQUIRED_TEXT,
  ssoErrorText,
} from './api';
import { ssoKeys, ssoOptionsQuery, ssoProvidersQuery } from './queries';
import { SamlSettings } from './SamlSettings';
import { SsoProviderForm } from './SsoProviderForm';

/**
 * The instance settings page "Single sign-on" (`/settings/sso`): the
 * OpenID Connect identity providers people can sign in with, for admins.
 * Lists them, adds one, changes or removes one.
 *
 * @returns The page.
 */
export function SsoSettingsPage() {
  return (
    <InstanceSettingsLayout
      title="Single sign-on"
      groupTitle="Sign-on providers"
      description="Let people sign in through an OpenID Connect or SAML 2.0 identity provider."
    >
      <SsoProviders />
    </InstanceSettingsLayout>
  );
}

/**
 * The identity providers with the protocol switch (OpenID Connect or
 * SAML 2.0), shown by the Single sign-on page and by Settings, Sign-in.
 *
 * @returns The content of the providers card.
 */
export function SsoProviders() {
  const [protocol, setProtocol] = useState<'oidc' | 'saml'>('oidc');
  const { data: me } = useQuery(meQuery());
  const canManage = isAllowed(organizationActor(me, null), 'instance.sso.manage');
  return (
    <>
      {canManage && (
        <div role="group" aria-label="Sign-on protocol" className="flex flex-wrap gap-2">
          <Button
            aria-pressed={protocol === 'oidc'}
            onClick={() => {
              setProtocol('oidc');
            }}
          >
            OpenID Connect
          </Button>
          <Button
            aria-pressed={protocol === 'saml'}
            onClick={() => {
              setProtocol('saml');
            }}
          >
            SAML 2.0
          </Button>
        </div>
      )}
      {protocol === 'saml' && canManage ? <SamlSettings /> : <SsoContent />}
    </>
  );
}

/**
 * Everything under the section's title: the state of the page (not an
 * admin, a server without the routes, loading, an error) or the providers.
 *
 * @returns The content.
 */
function SsoContent() {
  const me = useQuery(meQuery());
  const knownRole = me.data?.admin !== undefined || me.data?.currentOrganization !== undefined;
  const notAdmin = knownRole && !isAllowed(organizationActor(me.data, null), 'instance.sso.read');
  const options = useQuery({ ...ssoOptionsQuery(), enabled: me.data !== undefined && !notAdmin });
  const providers = useQuery({
    ...ssoProvidersQuery(),
    enabled: me.data !== undefined && !notAdmin,
  });

  if (notAdmin || isSsoAdminRequired(providers.error) || isSsoAdminRequired(options.error)) {
    return <Notice tone="info">{SSO_ADMIN_REQUIRED_TEXT}</Notice>;
  }
  if (isMissingSsoRoute(providers.error) || isMissingSsoRoute(options.error)) {
    return <Notice tone="info">{MISSING_SSO_ROUTES_TEXT}</Notice>;
  }
  const failed = providers.error ?? options.error;
  if (providers.data !== undefined && options.data !== undefined) {
    return <Providers providers={providers.data} options={options.data} />;
  }
  if (failed !== null) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-card border border-line px-4 py-4">
        <p role="alert" className="m-0 text-ink-2">
          Could not load the identity providers: {errorMessage(failed)}
        </p>
        <Button
          icon="refresh"
          disabled={providers.isFetching || options.isFetching}
          onClick={() => {
            void providers.refetch();
            void options.refetch();
          }}
          className="mobile:h-10"
        >
          Retry
        </Button>
      </div>
    );
  }
  return (
    <div className="flex justify-center py-8">
      <Spinner size={18} tone="idle" label="Loading identity providers" />
    </div>
  );
}

/** Which form is open: adding, or changing one provider. */
type OpenForm = { kind: 'add' } | { kind: 'edit'; provider: SsoProvider };

/** Props of {@link Providers}. */
interface ProvidersProps {
  /** The providers. */
  providers: SsoProviderList;
  /** The page's options. */
  options: SsoOptions;
}

/**
 * The "Identity providers" group: its heading with Add provider, the
 * warnings (no encryption key, the limit), the open form, and the list or
 * its empty state. Removing a provider asks first.
 *
 * @param props - Providers and options.
 * @returns The section.
 */
function Providers({ providers, options }: ProvidersProps) {
  const queryClient = useQueryClient();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [form, setForm] = useState<OpenForm | null>(null);
  const [removing, setRemoving] = useState<SsoProvider | null>(null);
  const [announcement, setAnnouncement] = useState('');
  // Set before a change that closes a form or removes a card: the heading takes the focus after it.
  const focusHeading = useRef(false);

  useEffect(() => {
    if (!focusHeading.current) return;
    focusHeading.current = false;
    headingRef.current?.focus();
  });

  /*
   * A change the server confirmed is applied to the list after the reads
   * still in flight are cancelled (one that answered late would undo it),
   * then the list is read again.
   */
  const applyToList = async (change: (list: SsoProviderList) => SsoProviderList): Promise<void> => {
    await queryClient.cancelQueries({ queryKey: ssoKeys.providers, exact: true });
    queryClient.setQueryData<SsoProviderList>(ssoKeys.providers, (list) =>
      list === undefined ? undefined : change(list),
    );
    void queryClient.invalidateQueries({ queryKey: ssoKeys.providers, exact: true });
  };

  const saved = (provider: SsoProvider, added: boolean): void => {
    void applyToList((list) =>
      list.some((entry) => entry.id === provider.id)
        ? list.map((entry) => (entry.id === provider.id ? provider : entry))
        : [...list, provider],
    );
    setForm(null);
    setAnnouncement(`${provider.displayName} ${added ? 'added' : 'saved'}.`);
    focusHeading.current = true;
  };

  const remove = useMutation({
    mutationFn: (provider: SsoProvider) => removeSsoProvider(provider.id),
    onSuccess: async (_answer, provider) => {
      await applyToList((list) => list.filter((entry) => entry.id !== provider.id));
      setRemoving(null);
      setAnnouncement(`${provider.displayName} removed.`);
      focusHeading.current = true;
    },
  });

  const noKey = !options.encryptionAvailable;
  const full = providers.length >= MAX_SSO_PROVIDERS;
  const count = providers.length === 1 ? '1 provider' : `${String(providers.length)} providers`;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
        <h3
          id={headingId}
          ref={headingRef}
          tabIndex={-1}
          className="m-0 text-[15px]/5 font-semibold outline-none"
        >
          Identity providers
        </h3>
        <span className="text-secondary text-ink-3">{count}</span>
        <Button
          icon="plus"
          disabled={form !== null || noKey || full}
          onClick={() => {
            setForm({ kind: 'add' });
          }}
          className="ml-auto mobile:h-10"
        >
          Add provider
        </Button>
      </div>

      {noKey && (
        <Notice tone="warning">
          <p className="m-0">
            This server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store a client
            secret: adding a provider is off.
          </p>
          <EncryptionKeyHelp className="mt-2 text-secondary" />
        </Notice>
      )}
      {full && (
        <FieldMessage tone="note">
          {MAX_SSO_PROVIDERS} of {MAX_SSO_PROVIDERS} providers: remove one to add another.
        </FieldMessage>
      )}

      {form?.kind === 'add' && (
        <div className="rounded-card border border-line-strong bg-surface">
          <SsoProviderForm
            options={options}
            onSaved={(provider) => {
              saved(provider, true);
            }}
            onCancel={() => {
              setForm(null);
              focusHeading.current = true;
            }}
          />
        </div>
      )}

      {providers.length === 0 ? (
        form === null && (
          <p className="m-0 rounded-card border border-dashed border-line-strong px-4 py-6 text-center text-secondary text-ink-3">
            No identity provider yet. Add one and the login page offers to sign in with it; password
            login stays as it is.
          </p>
        )
      ) : (
        <ul aria-label="Identity providers" className="m-0 flex list-none flex-col gap-3 p-0">
          {providers.map((provider) =>
            form?.kind === 'edit' && form.provider.id === provider.id ? (
              <li key={provider.id} className="rounded-card border border-line-strong bg-surface">
                <SsoProviderForm
                  provider={provider}
                  options={options}
                  onSaved={(changed) => {
                    saved(changed, false);
                  }}
                  onCancel={() => {
                    setForm(null);
                    focusHeading.current = true;
                  }}
                />
              </li>
            ) : (
              <ProviderCard
                key={provider.id}
                provider={provider}
                disabled={form !== null}
                onEdit={() => {
                  setForm({ kind: 'edit', provider });
                }}
                onRemove={() => {
                  remove.reset();
                  setRemoving(provider);
                }}
              />
            ),
          )}
        </ul>
      )}

      <p className="m-0 text-secondary text-ink-3">
        Providers send people back to{' '}
        <span className="mono text-[12.5px]">{options.publicOrigin}</span>. Set ORCH_PUBLIC_ORIGIN
        on the server when that is not the address people use.
      </p>
      <p role="status" className="v2-sr-only">
        {announcement}
      </p>

      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.displayName ?? 'this provider'}?`}
        description="Its button leaves the login page and its account links are deleted. The accounts stay: those with a password can still log in with it, the others cannot log in until a provider links them again."
        confirmLabel="Remove"
        pendingLabel="Removing…"
        destructive
        pending={remove.isPending}
        error={remove.isError ? new Error(ssoErrorText(remove.error)) : null}
        onConfirm={() => {
          if (removing !== null) remove.mutate(removing);
        }}
        onClose={() => {
          setRemoving(null);
        }}
      />
    </section>
  );
}

/** Props of {@link ProviderCard}. */
interface ProviderCardProps {
  /** The provider. */
  provider: SsoProvider;
  /** Whether its actions wait (a form is open). */
  disabled: boolean;
  /** Opens its form. */
  onEdit: () => void;
  /** Asks to remove it. */
  onRemove: () => void;
}

/**
 * One provider: its monogram, name and issuer, Edit and Remove, then what
 * matters to set it up and to know what it does (callback URL, client ID,
 * new accounts, password login, linked accounts).
 *
 * @param props - The provider and its handlers.
 * @returns The list item.
 */
function ProviderCard({ provider, disabled, onEdit, onRemove }: ProviderCardProps) {
  const monogram = provider.displayName
    .replace(/[^\p{L}\p{N}]/gu, '')
    .slice(0, 2)
    .toUpperCase();
  const rows: { label: string; value: ReactNode }[] = [
    {
      label: 'Callback URL',
      value: <CopyValue label="Callback URL" value={provider.callbackUrl} />,
    },
    {
      label: 'Client ID',
      value: <span className="mono text-[12.5px] break-all">{provider.clientId}</span>,
    },
    {
      label: 'New accounts',
      value:
        provider.allowedDomains.length === 0
          ? 'None: only accounts that already exist can sign in'
          : `Created for ${provider.allowedDomains.join(', ')}`,
    },
    {
      label: 'Password login',
      value: provider.passwordLogin ? 'On' : 'Off for its accounts and domains (not for the admin)',
    },
    {
      label: 'Linked accounts',
      value:
        provider.linkedAccounts === 1 ? '1 account' : `${String(provider.linkedAccounts)} accounts`,
    },
  ];
  return (
    <li className="flex flex-col gap-3 rounded-card border border-line bg-surface px-4 py-3">
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="inline-flex size-8 flex-none items-center justify-center rounded-control bg-surface-2 text-[12px] font-semibold tracking-[0.02em] text-ink-2"
        >
          {monogram}
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <h4 className="m-0 text-ui font-semibold">{provider.displayName}</h4>
          <span className="text-secondary break-all text-ink-3">{provider.issuer}</span>
        </div>
        <div className="flex flex-none items-center gap-1">
          <Button disabled={disabled} onClick={onEdit} className="mobile:h-10">
            Edit
          </Button>
          <IconButton
            icon="trash"
            label={`Remove ${provider.displayName}`}
            disabled={disabled}
            onClick={onRemove}
            muted
            className="mobile:size-10!"
          />
        </div>
      </div>
      <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 text-secondary mobile:grid-cols-1">
        {rows.map(({ label, value }) => (
          <div key={label} className="contents">
            <dt className="text-ink-3">{label}</dt>
            <dd className="m-0 min-w-0 text-ink-2">{value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}
