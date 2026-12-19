import { PROJECT_MEMORY_MODES, type ProjectMemoryMode } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../../lib/http';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { useOrganizationAccess } from '../organizations/access';
import { FieldMessage } from '../project-settings/layout';
import { projectsQuery } from '../projects/queries';
import { saveMemoryPolicy } from './api';
import { MEMORY_CEILING_LABELS } from './labels';
import { MemoryBrowser } from './MemoryBrowser';
import { memoryPolicyQuery } from './queries';
import { SelectField } from './SelectField';

/**
 * The organization's ceiling on project memory modes, for its admins.
 *
 * @param props - The organization.
 * @returns The settings group.
 */
function OrganizationPolicy({ organizationId }: { organizationId: string }) {
  const client = useQueryClient();
  const query = useQuery(memoryPolicyQuery(organizationId));
  const save = useMutation({
    mutationFn: (ceiling: ProjectMemoryMode) => saveMemoryPolicy(organizationId, { ceiling }),
    onSuccess: (policy) => {
      client.setQueryData(memoryPolicyQuery(organizationId).queryKey, policy);
      return client.invalidateQueries({ queryKey: ['memory', 'settings'] });
    },
  });
  return (
    <SettingsGroup title="Organization policy" className="py-2.5">
      {query.data === undefined ? (
        query.isError ? (
          <FieldMessage>{errorMessage(query.error)}</FieldMessage>
        ) : (
          <p role="status" className="m-0 text-ink-2">
            Loading policy…
          </p>
        )
      ) : (
        <div className="flex flex-col gap-1.5">
          <SelectField
            label="Agent memory in projects"
            value={save.isPending ? save.variables : query.data.ceiling}
            disabled={save.isPending}
            onChange={(value) => {
              save.mutate(value as ProjectMemoryMode);
            }}
          >
            {[...PROJECT_MEMORY_MODES].reverse().map((mode) => (
              <option key={mode} value={mode}>
                {MEMORY_CEILING_LABELS[mode]}
              </option>
            ))}
          </SelectField>
          <p className="m-0 text-meta text-ink-3">
            Always review keeps agent entries as proposals in every project. Off everywhere stops
            giving memory to agents.
          </p>
          {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
        </div>
      )}
    </SettingsGroup>
  );
}

/**
 * Props of {@link MemoryPage}.
 */
export interface MemoryPageProps {
  /** Clock for relative times (screenshots and tests freeze it). */
  now?: number;
}

/**
 * `/settings/memory`: the project memory of every project the caller reads
 * as a member, with proposals to review; organization admins also set the
 * organization's ceiling.
 *
 * @param props - Optional clock.
 * @returns The settings page.
 */
export function MemoryPage({ now }: MemoryPageProps) {
  const { data: me } = useQuery(meQuery());
  const organizationId = me?.currentOrganization?.id;
  const access = useOrganizationAccess(undefined);
  const projects = useQuery(projectsQuery(organizationId ?? null));
  const allowed = organizationId !== undefined && access('project.memory.read') === null;
  return (
    <InstanceSettingsLayout
      title="Memory"
      description={
        allowed
          ? 'What agents and people saved about your projects. New sessions get the pinned and most used entries.'
          : undefined
      }
    >
      {allowed ? (
        <>
          {access('organization.policies.manage') === null && (
            <OrganizationPolicy organizationId={organizationId} />
          )}
          <MemoryBrowser
            projects={projects.data ?? []}
            canManage={access('project.memory.manage') === null}
            {...(now === undefined ? {} : { now })}
          />
        </>
      ) : (
        <p role="status" className="m-0 text-ink-2">
          Project member access is required.
        </p>
      )}
    </InstanceSettingsLayout>
  );
}
