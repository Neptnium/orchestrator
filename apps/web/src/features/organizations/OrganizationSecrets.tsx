import {
  EnvironmentVariableSchema,
  MAX_ENV_VARIABLES,
  OrganizationSecretListSchema,
  organizationSecretsPath,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, apiVoid } from '../../lib/http';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { PencilButton } from '../project-settings/controls';
import { ValueForm } from '../project-settings/EnvironmentValueForm';
import { FieldMessage } from '../project-settings/layout';
import { actionReason, organizationKeys } from './access';
import { OrganizationListState } from './fields';
import type { OrganizationSettingsProps } from './OrganizationSettings';

/**
 * Lists shared variables and lets authorized administrators manage them.
 *
 * @param props - Selected organization and caller's role.
 * @returns The organization Secrets settings section.
 */
export function OrganizationSecrets({ organization, actor }: OrganizationSettingsProps) {
  const { id } = organization;
  const queryClient = useQueryClient();
  const readReason = actionReason(actor, 'organization.secrets.read');
  const canManage = actionReason(actor, 'organization.secrets.manage') === null;
  const queryKey = organizationKeys.secrets(id);
  const list = useQuery({
    queryKey,
    queryFn: () => apiJson('GET', organizationSecretsPath(id), OrganizationSecretListSchema),
    enabled: readReason === null,
  });
  const [form, setForm] = useState<{ replacing: string | null } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey });
  const remove = useMutation({
    mutationFn: (name: string) => apiVoid('DELETE', organizationSecretsPath(id, name)),
    onSuccess: () => {
      refresh();
      setDeleting(null);
    },
  });
  if (readReason !== null) return <FieldMessage tone="note">{readReason}</FieldMessage>;
  if (list.data === undefined) {
    return (
      <OrganizationListState
        label="shared variables"
        error={list.error}
        retry={() => void list.refetch()}
      />
    );
  }
  const editing = canManage ? form : null;
  return (
    <section aria-label="Shared variables" className="flex flex-col gap-3">
      {list.isRefetchError && (
        <OrganizationListState
          label="shared variables"
          error={list.error}
          retry={() => void list.refetch()}
        />
      )}
      {canManage && editing === null && (
        <Button
          className="self-end"
          icon="plus"
          touchTarget
          disabled={list.data.length >= MAX_ENV_VARIABLES}
          onClick={() => {
            setForm({ replacing: null });
          }}
        >
          Add variable
        </Button>
      )}
      {editing !== null && (
        <div className="rounded-card border border-line-strong bg-surface">
          <ValueForm
            allowReferences
            replacing={editing.replacing}
            existing={new Set(list.data.map(({ name }) => name))}
            save={(name, input) =>
              apiJson('PUT', organizationSecretsPath(id, name), EnvironmentVariableSchema, input)
            }
            onSaved={() => {
              refresh();
              setForm(null);
            }}
            onCancel={() => {
              setForm(null);
            }}
          />
        </div>
      )}
      {list.data.length === 0 ? (
        editing === null && <p className="m-0 text-ink-3">No shared variables.</p>
      ) : (
        <ul
          aria-label="Organization variables"
          className="m-0 list-none overflow-hidden rounded-card border border-line bg-surface p-0"
        >
          {list.data.map(({ name, set }) => (
            <li
              key={name}
              className="flex min-h-[52px] items-center gap-3 border-b border-line px-4 last:border-b-0"
            >
              <span className="mono min-w-0 flex-1 [overflow-wrap:anywhere]">{name}</span>
              <span className="text-secondary text-ink-3">{set ? 'Set' : 'Not set'}</span>
              {canManage && (
                <>
                  <PencilButton
                    variant="list"
                    label={`Replace ${name}`}
                    disabled={editing !== null}
                    onClick={() => {
                      setForm({ replacing: name });
                    }}
                  />
                  <IconButton
                    icon="trash"
                    label={`Delete ${name}`}
                    disabled={editing !== null}
                    onClick={() => {
                      remove.reset();
                      setDeleting(name);
                    }}
                  />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={canManage && deleting !== null}
        title={`Delete ${deleting ?? 'variable'}?`}
        description="New sessions will stop inheriting this variable. Running sessions keep the environment they started with."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        destructive
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          if (deleting !== null) remove.mutate(deleting);
        }}
        onClose={() => {
          setDeleting(null);
        }}
      />
    </section>
  );
}
