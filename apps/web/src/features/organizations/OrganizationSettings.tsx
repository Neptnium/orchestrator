import {
  MAX_ORGANIZATION_NAME_LENGTH,
  type AuthorizationActor,
  type CurrentOrganization,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { authKeys, meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import {
  actionReason,
  organizationActor,
  organizationKeys,
  organizationsQuery,
  roleLabels,
  useAfterOrganizationExit,
} from './access';
import { organizationErrorText, organizationsApi } from './api';
import { Invitations } from './Invitations';
import { Members } from './Members';
import { Policies } from './Policies';
import { Provisioning } from './Provisioning';

/** Information shared by the settings views for the currently selected organization. */
export interface OrganizationSettingsProps {
  organization: CurrentOrganization;
  actor: AuthorizationActor;
}

/**
 * Selecting a settings section keeps the current organization in view.
 *
 * @param props - Settings section to render.
 * @returns The organization settings layout.
 */
export function OrganizationSettings({
  section,
}: {
  section: 'general' | 'members' | 'invitations' | 'policies' | 'provisioning';
}) {
  const { data: me } = useQuery(meQuery());
  const current = me?.currentOrganization;
  const mine = useQuery(organizationsQuery(current != null));
  const membership = mine.data?.find(({ id }) => id === current?.id);
  const actor = organizationActor(
    me,
    mine.data === undefined ? (current?.role ?? null) : (membership?.role ?? null),
  );
  const organization =
    current == null ? null : { ...current, name: membership?.name ?? current.name };
  const title = {
    general: 'General',
    members: 'Members',
    invitations: 'Invitations',
    policies: 'Policies',
    provisioning: 'Provisioning',
  }[section];
  const description = {
    general:
      organization === null
        ? undefined
        : `${organization.name} · ${actor.role === null ? 'Instance administrator' : roleLabels[actor.role]}`,
    members:
      'Owners manage the organization. Admins manage members, invitations and project settings. Members work in sessions. Viewers can read project activity.',
    invitations: 'Invite people by email and share their invitation link directly.',
    policies:
      'Set requirements for projects in this organization. Projects with settings violations cannot start new sessions.',
    provisioning: 'Sync users and groups from your identity provider over SCIM 2.0.',
  }[section];

  return (
    <InstanceSettingsLayout title={title} description={description}>
      {organization === null ? (
        <p className="m-0 text-ink-2">
          {current === undefined
            ? 'Organization settings are unavailable on this server.'
            : 'Select an organization in the sidebar to open its settings.'}
        </p>
      ) : actionReason(actor, 'organization.read') !== null ? (
        <FieldMessage>
          This organization is no longer available. Select another organization.
        </FieldMessage>
      ) : section === 'general' ? (
        <General key={organization.id} organization={organization} actor={actor} />
      ) : section === 'members' ? (
        <Members key={organization.id} organization={organization} actor={actor} />
      ) : section === 'policies' ? (
        <Policies
          key={organization.id}
          organizationId={organization.id}
          canEdit={actionReason(actor, 'organization.policies.manage') === null}
        />
      ) : section === 'provisioning' ? (
        <Provisioning key={organization.id} organization={organization} actor={actor} />
      ) : (
        <Invitations key={organization.id} organization={organization} actor={actor} />
      )}
    </InstanceSettingsLayout>
  );
}

function General({ organization, actor }: OrganizationSettingsProps) {
  const { id } = organization;
  const client = useQueryClient();
  const afterExit = useAfterOrganizationExit();
  const [draft, setDraft] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const name = draft ?? organization.name;
  const editReason = actionReason(actor, 'organization.update');
  const deleteReason = actionReason(actor, 'organization.delete');
  const rename = useMutation({
    mutationFn: (updatedName: string) => organizationsApi.update(id, { name: updatedName }),
    onSuccess: (updated) => {
      client.setQueryData(
        organizationKeys.list,
        (list: Awaited<ReturnType<typeof organizationsApi.list>> | undefined) =>
          list?.map((row) => (row.id === id ? updated : row)),
      );
      client.setQueryData(
        authKeys.me,
        (me: Awaited<ReturnType<typeof organizationsApi.select>> | undefined) =>
          me?.currentOrganization?.id === id
            ? {
                ...me,
                currentOrganization: {
                  ...me.currentOrganization,
                  name: updated.name,
                  slug: updated.slug,
                },
              }
            : me,
      );
      setDraft(null);
      void client.invalidateQueries({ queryKey: organizationKeys.list });
    },
  });
  const remove = useMutation({
    mutationFn: () => organizationsApi.delete(id),
    onSuccess: () => afterExit(id),
  });

  return (
    <>
      <form
        className="flex flex-col gap-2.5 border-b border-line pb-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (editReason === null && name.trim() && name.trim() !== organization.name)
            rename.mutate(name.trim());
        }}
      >
        <div className="flex items-end gap-3 mobile:flex-wrap">
          <TextField
            className="w-full max-w-[360px]"
            label="Organization name"
            required
            maxLength={MAX_ORGANIZATION_NAME_LENGTH}
            value={name}
            readOnly={editReason !== null}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
          />
          {editReason === null && (
            <Button
              type="submit"
              variant="primary"
              touchTarget
              disabled={rename.isPending || !name.trim() || name.trim() === organization.name}
            >
              {rename.isPending ? 'Saving…' : 'Save name'}
            </Button>
          )}
        </div>
        {editReason !== null && <FieldMessage tone="note">{editReason}</FieldMessage>}
        {rename.isError && <FieldMessage>{organizationErrorText(rename.error)}</FieldMessage>}
        {rename.isSuccess && (
          <p role="status" className="m-0 text-meta text-ink-3">
            Organization name saved.
          </p>
        )}
      </form>
      {deleteReason === null && (
        <section
          aria-labelledby="delete-organization-heading"
          className="flex flex-col items-start gap-2.5"
        >
          <h3 id="delete-organization-heading" className="m-0 text-[15px] font-semibold">
            Delete organization
          </h3>
          <p className="m-0 text-ink-2">
            An organization can be deleted after all its projects are deleted.
          </p>
          <Button
            touchTarget
            className="text-red"
            onClick={() => {
              remove.reset();
              setConfirm(true);
            }}
          >
            Delete organization
          </Button>
        </section>
      )}
      <ConfirmDialog
        open={confirm && deleteReason === null}
        title={`Delete ${organization.name}?`}
        description="This removes the organization and all its memberships and invitations."
        confirmLabel="Delete organization"
        pendingLabel="Deleting…"
        pending={remove.isPending}
        destructive
        error={remove.isError ? new Error(organizationErrorText(remove.error)) : null}
        onConfirm={() => {
          remove.mutate();
        }}
        onClose={() => {
          setConfirm(false);
        }}
      />
    </>
  );
}
