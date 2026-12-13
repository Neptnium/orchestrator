import {
  isAllowed,
  scimSettingsPath,
  ScimCredentialSchema,
  ScimRoleMappingsSchema,
  ScimSettingsSchema,
  SsoAllowedDomainsSchema,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { CopyValue, Notice } from '../source-control/parts';
import { actionReason } from './access';
import { OrganizationSelect } from './fields';
import type { OrganizationSettingsProps } from './OrganizationSettings';

type Mapping = { displayName: string; role: 'viewer' | 'member' | 'admin' };
type Draft = Mapping & { key: number };

/**
 * Manages this organization's directory URL, bearer credential and group role mappings.
 * @param props - The selected organization and caller's access.
 * @returns The provisioning settings or an access message.
 */
export function Provisioning({ organization, actor }: OrganizationSettingsProps) {
  const reason = actionReason(actor, 'provisioning.manage');
  if (reason !== null) return <FieldMessage tone="note">{reason}</FieldMessage>;
  return (
    <ProvisioningControls
      id={organization.id}
      canSetDomains={isAllowed(actor, 'instance.sso.manage')}
    />
  );
}

function ProvisioningControls({ id, canSetDomains }: { id: string; canSetDomains: boolean }) {
  const client = useQueryClient();
  const path = scimSettingsPath(id);
  const credentialPath = `${path}/credential`;
  const queryKey = ['provisioning', id] as const;
  const settings = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiJson('GET', path, ScimSettingsSchema, undefined, signal),
  });
  const [token, setToken] = useState<string | null>(null);
  const [operation, setOperation] = useState<'issue' | 'revoke' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const updateCredential = async () => {
    setBusy(true);
    setError(null);
    try {
      if (operation === 'issue') {
        const credential = await apiJson('POST', credentialPath, ScimCredentialSchema);
        setToken(credential.token);
      } else {
        await apiVoid('DELETE', credentialPath);
        setToken(null);
      }
      setOperation(null);
      await client.invalidateQueries({ queryKey });
    } catch (caught) {
      setError(new Error(errorMessage(caught)));
    } finally {
      setBusy(false);
    }
  };
  if (settings.isError) return <FieldMessage>{errorMessage(settings.error)}</FieldMessage>;
  if (!settings.data) return <p role="status">Loading provisioning settings…</p>;
  const { enabled, url, roleMappings, allowedDomains } = settings.data;
  const confirm = (kind: 'issue' | 'revoke') => {
    setError(null);
    setOperation(kind);
  };

  return (
    <>
      <section
        aria-label="SCIM connection"
        className="flex flex-col items-start gap-3 border-b border-line pb-4"
      >
        <h3 className="m-0 text-[15px] font-semibold">SCIM connection</h3>
        <CopyValue label="SCIM service URL" value={url} />
        <p className="m-0 text-secondary text-ink-2">
          {enabled ? 'Provisioning credential active' : 'No provisioning credential'}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => {
              confirm('issue');
            }}
          >
            {enabled ? 'Rotate credential' : 'Generate credential'}
          </Button>
          {enabled && (
            <Button
              disabled={busy}
              className="text-red"
              onClick={() => {
                confirm('revoke');
              }}
            >
              Revoke
            </Button>
          )}
        </div>
        {token !== null && (
          <Notice tone="warning">
            <div className="flex flex-col gap-2">
              <p className="m-0">
                Copy this credential into your identity provider. It is shown only once.
              </p>
              <CopyValue label="provisioning credential" value={token} />
              <Button
                className="self-start"
                onClick={() => {
                  setToken(null);
                }}
              >
                Hide credential
              </Button>
            </div>
          </Notice>
        )}
      </section>
      <AllowedDomains
        domains={allowedDomains}
        canEdit={canSetDomains}
        save={async (domains) => {
          await apiVoid('PUT', `${path}/allowed-domains`, domains);
          await client.invalidateQueries({ queryKey });
        }}
      />
      <RoleMappings
        mappings={roleMappings}
        save={async (mappings) => {
          await apiVoid('PUT', `${path}/role-mappings`, mappings);
          await client.invalidateQueries({ queryKey });
        }}
      />
      <ConfirmDialog
        open={operation !== null}
        title={
          operation === 'revoke'
            ? 'Revoke provisioning credential?'
            : enabled
              ? 'Rotate provisioning credential?'
              : 'Generate provisioning credential?'
        }
        description={
          enabled
            ? 'The current credential will stop working immediately.'
            : 'Your identity provider uses this credential to manage directory accounts and groups.'
        }
        confirmLabel={operation === 'revoke' ? 'Revoke' : enabled ? 'Rotate' : 'Generate'}
        destructive={enabled}
        pending={busy}
        error={error}
        onClose={() => {
          setOperation(null);
        }}
        onConfirm={() => {
          void updateCredential();
        }}
      />
    </>
  );
}

function AllowedDomains({
  domains,
  canEdit,
  save,
}: {
  domains: string[];
  canEdit: boolean;
  save: (domains: string[]) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: save,
    onSuccess: () => {
      setDraft(null);
    },
  });
  return (
    <form
      className="flex flex-col items-start gap-3 border-b border-line pb-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canEdit || draft === null) return;
        const parsed = SsoAllowedDomainsSchema.safeParse(
          draft
            .split(',')
            .map((domain) => domain.trim())
            .filter(Boolean),
        );
        setInvalid(
          parsed.success ? null : (parsed.error.issues[0]?.message ?? 'Enter valid email domains.'),
        );
        if (parsed.success) change.mutate(parsed.data);
      }}
    >
      <TextField
        label="Allowed provisioning email domains"
        className="w-full max-w-[440px]"
        value={draft ?? domains.join(', ')}
        placeholder="example.com, example.org"
        readOnly={!canEdit}
        disabled={change.isPending}
        onChange={(event) => {
          setDraft(event.target.value);
          setInvalid(null);
        }}
      />
      <p className="m-0 text-secondary text-ink-2">
        An instance administrator approves the exact domains SCIM may use to create accounts or
        change their email addresses.
      </p>
      {domains.length === 0 && (
        <p className="m-0 text-secondary text-ink-2">No email domains are approved.</p>
      )}
      {canEdit && (
        <Button type="submit" disabled={draft === null || change.isPending}>
          {change.isPending ? 'Saving…' : 'Save domains'}
        </Button>
      )}
      {invalid !== null && <FieldMessage>{invalid}</FieldMessage>}
      {change.isError && <FieldMessage>{errorMessage(change.error)}</FieldMessage>}
    </form>
  );
}

function RoleMappings({
  mappings,
  save,
}: {
  mappings: Mapping[];
  save: (values: Mapping[]) => Promise<void>;
}) {
  const [draft, setDraft] = useState<Draft[] | null>(null);
  const [key, setKey] = useState(mappings.length);
  const change = useMutation({
    mutationFn: save,
    onSuccess: () => {
      setDraft(null);
    },
  });
  const [invalid, setInvalid] = useState<string | null>(null);
  const rows = draft ?? mappings.map((mapping, index) => ({ ...mapping, key: index }));
  const update = (rowKey: number, patch: Partial<Mapping>) => {
    setInvalid(null);
    setDraft(rows.map((row) => (row.key === rowKey ? { ...row, ...patch } : row)));
  };
  return (
    <form
      className="flex flex-col items-start gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = ScimRoleMappingsSchema.safeParse(
          rows.map(({ displayName, role }) => ({ displayName, role })),
        );
        if (!parsed.success)
          setInvalid(parsed.error.issues[0]?.message ?? 'Check the role mappings.');
        else change.mutate(parsed.data);
      }}
    >
      <h3 className="m-0 text-[15px] font-semibold">Group role mappings</h3>
      <p className="m-0 text-ink-2">
        Provisioned users start as viewers. The highest mapped role from their directory groups
        applies.
      </p>
      {rows.map((row) => (
        <div key={row.key} className="flex w-full flex-wrap items-end gap-2">
          <TextField
            className="min-w-[180px] flex-1"
            label="Group display name"
            value={row.displayName}
            required
            maxLength={256}
            onChange={(event) => {
              update(row.key, { displayName: event.target.value });
            }}
          />
          <OrganizationSelect
            label="Role"
            value={row.role}
            onChange={(event) => {
              const role = event.target.value;
              if (role === 'viewer' || role === 'member' || role === 'admin')
                update(row.key, { role });
            }}
          >
            <option value="viewer">Viewer</option>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </OrganizationSelect>
          <Button
            onClick={() => {
              setDraft(rows.filter((other) => other.key !== row.key));
            }}
            aria-label={`Remove mapping for ${row.displayName || 'new group'}`}
          >
            Remove
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button
          icon="plus"
          disabled={rows.length >= 100 || change.isPending}
          onClick={() => {
            const next = Math.max(key, rows.length);
            setKey(next + 1);
            setDraft([...rows, { key: next, displayName: '', role: 'member' }]);
          }}
        >
          Add mapping
        </Button>
        <Button type="submit" variant="primary" disabled={draft === null || change.isPending}>
          Save mappings
        </Button>
      </div>
      {invalid !== null && <FieldMessage>{invalid}</FieldMessage>}
      {change.isError && <FieldMessage>{errorMessage(change.error)}</FieldMessage>}
      {change.isSuccess && draft === null && (
        <p role="status" className="m-0 text-secondary text-ink-2">
          Group mappings saved.
        </p>
      )}
    </form>
  );
}
