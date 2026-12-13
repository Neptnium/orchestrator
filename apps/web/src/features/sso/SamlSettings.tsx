import {
  INSTANCE_ORGANIZATIONS_PATH,
  OrganizationListSchema,
  SAML_AUTH_PATH,
  SAML_METADATA_LIMIT,
  SAML_PROVIDERS_PATH,
  SamlProviderInputSchema,
  SamlProviderSchema,
  SamlProvidersSchema,
  SSO_PROVIDER_SLUG_PATTERN,
  type SamlProvider,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { OrganizationSelect } from '../organizations/fields';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { CopyValue } from '../source-control/parts';

const providerKey = ['saml-providers'] as const;
type Editor = { kind: 'new' } | { kind: 'rotate'; provider: SamlProvider };

/**
 * Lists SAML providers, imports IdP metadata and displays the SP configuration.
 * @returns SAML provider settings and actions.
 */
export function SamlSettings() {
  const client = useQueryClient();
  const providers = useQuery({
    queryKey: providerKey,
    queryFn: ({ signal }) =>
      apiJson('GET', SAML_PROVIDERS_PATH, SamlProvidersSchema, undefined, signal),
  });
  const organizations = useQuery({
    queryKey: ['instance-organizations'],
    queryFn: ({ signal }) =>
      apiJson('GET', INSTANCE_ORGANIZATIONS_PATH, OrganizationListSchema, undefined, signal),
  });
  const [editor, setEditor] = useState<Editor | null>(null);
  const [removing, setRemoving] = useState<SamlProvider | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => apiVoid('DELETE', `${SAML_PROVIDERS_PATH}/${id}`),
    onSuccess: async () => {
      setRemoving(null);
      await client.invalidateQueries({ queryKey: providerKey });
    },
  });
  if (providers.isError) return <FieldMessage>{errorMessage(providers.error)}</FieldMessage>;
  if (!providers.data) return <p role="status">Loading SAML providers…</p>;
  return (
    <section aria-label="SAML identity providers" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-[15px] font-semibold">SAML identity providers</h3>
        <Button
          icon="plus"
          disabled={editor !== null}
          onClick={() => {
            setEditor({ kind: 'new' });
          }}
        >
          Add SAML provider
        </Button>
      </div>
      {organizations.isError && <FieldMessage>{errorMessage(organizations.error)}</FieldMessage>}
      {editor !== null && (
        <SamlForm
          origin={providers.data.origin}
          organizations={organizations.data ?? []}
          editor={editor}
          onCancel={() => {
            setEditor(null);
          }}
          onSaved={() => {
            setEditor(null);
            void client.invalidateQueries({ queryKey: providerKey });
          }}
        />
      )}
      {providers.data.providers.length === 0 && (
        <p className="m-0 text-ink-3">No SAML providers configured.</p>
      )}
      {providers.data.providers.map((provider) => (
        <article
          key={provider.id}
          className="flex flex-col gap-2 rounded-card border border-line p-4"
        >
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="m-0 flex-1 text-[15px] font-semibold">{provider.displayName}</h4>
            <Button
              disabled={editor !== null}
              onClick={() => {
                setEditor({ kind: 'rotate', provider });
              }}
            >
              Rotate metadata
            </Button>
            <Button
              className="text-red"
              onClick={() => {
                remove.reset();
                setRemoving(provider);
              }}
            >
              Remove
            </Button>
          </div>
          <p className="m-0 break-all text-secondary text-ink-2">
            {provider.organizationId === null
              ? 'Entire instance'
              : (organizations.data?.find(({ id }) => id === provider.organizationId)?.name ??
                provider.organizationId)}
            {' · '}
            {provider.issuer}
          </p>
          <SpDetails callback={provider.callbackUrl} />
        </article>
      ))}
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.displayName ?? 'SAML provider'}?`}
        description="This removes the provider’s login option and identity links."
        confirmLabel="Remove provider"
        destructive
        pending={remove.isPending}
        error={remove.error}
        onClose={() => {
          setRemoving(null);
        }}
        onConfirm={() => {
          if (removing) remove.mutate(removing.id);
        }}
      />
    </section>
  );
}

function SpDetails({ callback }: { callback: string }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="m-0 text-secondary text-ink-2">ACS URL and SP entity ID (audience)</p>
      <CopyValue label="ACS URL and SP entity ID" value={callback} />
    </div>
  );
}

function SamlForm({
  editor,
  origin,
  organizations,
  onCancel,
  onSaved,
}: {
  editor: Editor;
  origin: string;
  organizations: { id: string; name: string }[];
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [slug, setSlug] = useState('');
  const [metadataKind, setMetadataKind] = useState<'url' | 'xml'>('url');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    setBusy(true);
    try {
      const file = form.get('metadataFile');
      if (
        metadataKind === 'xml' &&
        (!(file instanceof File) || file.size === 0 || file.size > SAML_METADATA_LIMIT)
      ) {
        throw new Error('Choose an XML metadata file up to 128 KB.');
      }
      const metadata = {
        kind: metadataKind,
        value:
          metadataKind === 'xml' && file instanceof File
            ? await file.text()
            : form.get('metadataUrl'),
      };
      if (editor.kind === 'rotate') {
        await apiJson(
          'PUT',
          `${SAML_PROVIDERS_PATH}/${editor.provider.id}/metadata`,
          SamlProviderSchema,
          { metadata },
        );
      } else {
        const domains = form.get('domains');
        const input = SamlProviderInputSchema.safeParse({
          slug,
          displayName: form.get('displayName'),
          organizationId: form.get('organizationId') || null,
          emailAttribute: form.get('emailAttribute'),
          allowedDomains: (typeof domains === 'string' ? domains : '')
            .split(',')
            .map((domain) => domain.trim())
            .filter(Boolean),
          metadata,
        });
        if (!input.success)
          throw new Error(input.error.issues[0]?.message ?? 'Check the provider settings.');
        await apiJson('POST', SAML_PROVIDERS_PATH, SamlProviderSchema, input.data);
      }
      onSaved();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-3 rounded-card border border-line p-4"
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <h4 className="m-0 text-[15px] font-semibold">
        {editor.kind === 'rotate'
          ? `Rotate metadata for ${editor.provider.displayName}`
          : 'New SAML provider'}
      </h4>
      {editor.kind === 'new' && (
        <>
          <TextField name="displayName" label="Display name" required />
          <TextField
            label="Slug"
            value={slug}
            onChange={(event) => {
              setSlug(event.target.value);
            }}
            required
            maxLength={32}
          />
          {SSO_PROVIDER_SLUG_PATTERN.test(slug) && (
            <SpDetails callback={`${origin}${SAML_AUTH_PATH}/${slug}/callback`} />
          )}
          <OrganizationSelect name="organizationId" label="Scope">
            <option value="">Entire instance</option>
            {organizations.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </OrganizationSelect>
          <TextField label="Email attribute" name="emailAttribute" defaultValue="email" required />
          <TextField
            label="Allowed domains for new accounts"
            name="domains"
            placeholder="example.com, example.org"
          />
        </>
      )}
      <OrganizationSelect
        label="IdP metadata source"
        value={metadataKind}
        onChange={(event) => {
          setMetadataKind(event.target.value === 'xml' ? 'xml' : 'url');
        }}
      >
        <option value="url">HTTPS URL</option>
        <option value="xml">XML upload</option>
      </OrganizationSelect>
      {metadataKind === 'url' ? (
        <TextField label="Metadata URL" name="metadataUrl" type="url" required />
      ) : (
        <TextField
          label="Metadata XML file"
          name="metadataFile"
          type="file"
          accept=".xml,application/xml,text/xml"
          required
        />
      )}
      {error !== null && <FieldMessage>{error}</FieldMessage>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Importing…' : 'Import metadata'}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
