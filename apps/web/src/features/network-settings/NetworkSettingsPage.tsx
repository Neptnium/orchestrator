import {
  NETWORK_SETTINGS_PATH,
  NetworkSettingsSchema,
  PolicySettingsSchema,
  projectsCanAddHosts,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { actionReason, organizationActor, useOrganizationAccess } from '../organizations/access';
import { useState } from 'react';
import {
  AllowedHostsForm,
  EgressModeGroup,
  networkSettingsKey,
  type SaveFeedback,
} from './AllowedHosts';
import { policiesKey, policiesPath, ProjectRulesForm } from './ProjectRules';

/**
 * A failed read, with a way to try again.
 *
 * @param props - The error and the retry.
 * @returns The message and button.
 */
function LoadError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <p role="alert" className="m-0 text-red">
        {errorMessage(error)}
      </p>
      <Button size="sm" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

/**
 * The installation's part: egress mode and allowed hosts.
 *
 * @param props - Whether the viewer may save.
 * @returns The groups, or their loading or error state.
 */
function InstallationNetwork({ canManage }: { canManage: boolean }) {
  const [feedback, setFeedback] = useState<SaveFeedback | null>(null);
  const settings = useQuery({
    queryKey: networkSettingsKey,
    queryFn: ({ signal }) =>
      apiJson('GET', NETWORK_SETTINGS_PATH, NetworkSettingsSchema, undefined, signal),
  });
  if (settings.data === undefined) {
    return settings.isError ? (
      <LoadError
        error={settings.error}
        retry={() => {
          void settings.refetch();
        }}
      />
    ) : (
      <Spinner label="Loading the allowed hosts" />
    );
  }
  return (
    <>
      <EgressModeGroup mode={settings.data.egressMode} />
      <AllowedHostsForm
        // A save or another administrator's change starts the form again.
        key={`${settings.data.source}-${settings.data.updatedAt ?? ''}`}
        settings={settings.data}
        canManage={canManage}
        feedback={feedback}
        onFeedback={setFeedback}
      />
    </>
  );
}

/**
 * The organization's part: its policy's network rules for projects.
 *
 * @param props - The organization.
 * @returns The form, or its loading or error state.
 */
function OrganizationNetwork({ organizationId }: { organizationId: string }) {
  const [feedback, setFeedback] = useState<SaveFeedback | null>(null);
  const policies = useQuery({
    queryKey: policiesKey(organizationId),
    queryFn: ({ signal }) =>
      apiJson('GET', policiesPath(organizationId), PolicySettingsSchema, undefined, signal),
  });
  if (policies.data === undefined) {
    return policies.isError ? (
      <LoadError
        error={policies.error}
        retry={() => {
          void policies.refetch();
        }}
      />
    ) : (
      <Spinner label="Loading the project rules" />
    );
  }
  return (
    <ProjectRulesForm
      // Only a change of the fields it edits starts the form again: a refresh
      // that changes other policy fields keeps an unsaved draft.
      key={JSON.stringify([
        organizationId,
        policies.data.policy.requireRestrictedEgress,
        projectsCanAddHosts(policies.data.policy),
        policies.data.policy.allowedMcpServers,
      ])}
      organizationId={organizationId}
      settings={policies.data}
      feedback={feedback}
      onFeedback={setFeedback}
    />
  );
}

/**
 * Settings › Network: what sandboxes may reach, and the MCP servers projects
 * may declare.
 *
 * @remarks
 * Two scopes on one page: the allowed hosts are the installation's
 * (instance administrators), the project rules are the organization
 * policy's (organization administrators). Each part shows only to whom may
 * change it.
 *
 * @returns The page.
 */
export function NetworkSettingsPage() {
  const me = useQuery(meQuery());
  const access = useOrganizationAccess(undefined);
  const instance = organizationActor(me.data, null);
  const canReadHosts = actionReason(instance, 'instance.policies.read') === null;
  const canManageHosts = actionReason(instance, 'instance.policies.manage') === null;
  const organizationId = me.data?.currentOrganization?.id;
  const canEditRules =
    organizationId !== undefined && access('organization.policies.manage') === null;
  return (
    <InstanceSettingsLayout
      title="Network"
      description="The hosts sandboxes may reach, and the MCP servers projects may declare."
    >
      {me.isPending ? (
        <Spinner label="Loading network settings" />
      ) : me.isError ? (
        <LoadError
          error={me.error}
          retry={() => {
            void me.refetch();
          }}
        />
      ) : !canReadHosts && !canEditRules ? (
        <p role="alert" className="m-0">
          Only an administrator can change network settings.
        </p>
      ) : (
        <div className="flex min-w-0 flex-col gap-6">
          {canReadHosts && <InstallationNetwork canManage={canManageHosts} />}
          {canEditRules && <OrganizationNetwork organizationId={organizationId} />}
        </div>
      )}
    </InstanceSettingsLayout>
  );
}
