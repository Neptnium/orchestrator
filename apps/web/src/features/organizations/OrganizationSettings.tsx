import {
  MAX_ORGANIZATION_NAME_LENGTH,
  type AuthorizationActor,
  type CurrentOrganization,
  type Me,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { SettingsRow } from '../../ui/SettingsRow';
import { TextField } from '../../ui/TextField';
import { OrganizationAgentAccounts } from '../agent-accounts/AgentAccountsPage';
import { authKeys, meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { FieldMessage } from '../project-settings/layout';
import { actionReason, organizationActor, roleLabels } from './access';
import { organizationErrorText, organizationsApi } from './api';
import { Invitations } from './Invitations';
import { Members } from './Members';
import { Policies } from './Policies';
import { Provisioning } from './Provisioning';
import { OrganizationSecrets } from './OrganizationSecrets';
import { Teams } from './Teams';
import { UsageBudgets } from './UsageBudgets';

/** Information shared by the settings views for the deployment organization. */
export interface OrganizationSettingsProps {
  organization: CurrentOrganization;
  actor: AuthorizationActor;
}

/**
 * Shows the requested section of the organization settings.
 *
 * @param props - Settings section to render.
 * @returns The organization settings layout.
 */
export function OrganizationSettings({
  section,
}: {
  section:
    | 'general'
    | 'members'
    | 'teams'
    | 'invitations'
    | 'policies'
    | 'provisioning'
    | 'secrets'
    | 'usage';
}) {
  const { data: me } = useQuery(meQuery());
  const organization = me?.currentOrganization;
  const actor = organizationActor(me, organization?.role ?? null);
  const title = {
    general: 'Organization',
    members: 'Members',
    teams: 'Teams',
    invitations: 'Invitations',
    policies: 'Policies',
    provisioning: 'Provisioning',
    secrets: 'Secrets',
    usage: 'Usage and budgets',
  }[section];
  const description = {
    general: organization == null ? undefined : roleLabels[organization.role],
    members:
      'Owners manage the organization. Admins manage members, invitations and project settings. Members work in sessions. Viewers can read project activity.',
    teams: 'Manage named groups and the resources shared with them.',
    invitations: 'Invite people by email and share their invitation link directly.',
    policies:
      'Set requirements for projects in this organization. Projects with settings violations cannot start new sessions.',
    provisioning: 'Sync users and groups from your identity provider over SCIM 2.0.',
    secrets:
      'Shared variables for new sessions across the organization’s projects. Project variables take precedence.',
    usage:
      'See usage per member, agent account, project and model, and set daily and monthly limits.',
  }[section];

  return (
    <InstanceSettingsLayout
      title={title}
      groupTitle={
        {
          general: 'Organization details',
          // The members page draws its own toolbar over the table.
          members: undefined,
          teams: 'Organization teams',
          invitations: 'Member invitations',
          policies: 'Project policy',
          provisioning: 'Directory sync',
          secrets: 'Shared variables',
          usage: 'Organization usage',
        }[section]
      }
      description={description}
    >
      {organization == null ? null : section === 'general' ? (
        <>
          <General key={organization.id} organization={organization} actor={actor} />
          {actionReason(actor, 'agent_accounts.manage') === null && (
            <OrganizationAgentAccounts key={organization.id} organizationId={organization.id} />
          )}
        </>
      ) : section === 'members' ? (
        <Members key={organization.id} organization={organization} actor={actor} />
      ) : section === 'teams' ? (
        <Teams key={organization.id} organizationId={organization.id} />
      ) : section === 'policies' ? (
        <Policies
          key={organization.id}
          organizationId={organization.id}
          canEdit={actionReason(actor, 'organization.policies.manage') === null}
        />
      ) : section === 'provisioning' ? (
        <Provisioning key={organization.id} organization={organization} actor={actor} />
      ) : section === 'secrets' ? (
        <OrganizationSecrets key={organization.id} organization={organization} actor={actor} />
      ) : section === 'usage' ? (
        <UsageBudgets key={organization.id} organization={organization} actor={actor} />
      ) : (
        <Invitations key={organization.id} organization={organization} actor={actor} />
      )}
    </InstanceSettingsLayout>
  );
}

function General({ organization, actor }: OrganizationSettingsProps) {
  const { id } = organization;
  const client = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ previousName: string; name: string } | null>(null);
  // The mutation can render before its cache update reaches the parent.
  if (saved !== null && organization.name !== saved.previousName) setSaved(null);
  const savedName = saved?.name ?? organization.name;
  const name = draft ?? savedName;
  const editReason = actionReason(actor, 'organization.update');
  const rename = useMutation({
    mutationFn: (updatedName: string) => organizationsApi.update(id, { name: updatedName }),
    onSuccess: (updated) => {
      client.setQueryData(authKeys.me, (me: Me | undefined) =>
        me?.currentOrganization?.id === id
          ? {
              ...me,
              currentOrganization: {
                ...me.currentOrganization,
                name: updated.name,
              },
            }
          : me,
      );
      setSaved({ previousName: organization.name, name: updated.name });
      setDraft(null);
    },
  });

  return (
    <form
      className="flex flex-col gap-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (editReason === null && name.trim() && name.trim() !== savedName)
          rename.mutate(name.trim());
      }}
    >
      <SettingsRow
        label="Organization name"
        description="The name displayed to members."
        className="flex-wrap border-b-0"
        control={() => (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <TextField
              label="Organization name"
              hideLabel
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
                disabled={rename.isPending || !name.trim() || name.trim() === savedName}
              >
                {rename.isPending ? 'Saving…' : 'Save name'}
              </Button>
            )}
          </div>
        )}
      />
      {editReason !== null && <FieldMessage tone="note">{editReason}</FieldMessage>}
      {rename.isError && <FieldMessage>{organizationErrorText(rename.error)}</FieldMessage>}
      {rename.isSuccess && (
        <p role="status" className="m-0 text-meta text-ink-3">
          Organization name saved.
        </p>
      )}
    </form>
  );
}
