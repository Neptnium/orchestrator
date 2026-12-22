import {
  organizationPublicLinksPath,
  type PolicySettings,
  PolicySettingsSchema,
  type PublicLinks,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { SettingsRow } from '../../ui/SettingsRow';
import { Spinner } from '../../ui/Spinner';
import { Toggle } from '../../ui/Toggle';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { policiesKey, policiesPath } from '../network-settings/ProjectRules';
import { useCurrentOrganization, useOrganizationAccess } from '../organizations/access';

/**
 * The switch of the public links rule, once the policy is loaded.
 *
 * @param props - The organization, its policy settings and whether the
 *   caller may change the rule.
 * @returns The row and the outcome of the last save.
 */
function PublicLinksRow({
  organizationId,
  settings,
  canEdit,
}: {
  organizationId: string;
  settings: PolicySettings;
  canEdit: boolean;
}) {
  const queryClient = useQueryClient();
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const save = useMutation({
    mutationFn: (rules: PublicLinks) =>
      apiJson('PUT', organizationPublicLinksPath(organizationId), PolicySettingsSchema, rules),
    onSuccess: (saved) => {
      queryClient.setQueryData(policiesKey(organizationId), saved);
      void queryClient.invalidateQueries({ queryKey: ['policies'] });
      setFeedback({ error: false, message: 'Saved.' });
    },
    onError: (error) => {
      setFeedback({ error: true, message: errorMessage(error) });
    },
  });
  const allowed = settings.policy.allowAnonymousArtifactLinks !== false;
  return (
    <>
      <SettingsRow
        label="Anonymous artifact links"
        description={[
          'On: an artifact can be published with a link that opens for anyone who has it, without signing in. Off: links already shared that way stop opening, for everyone, signed in or not; they open again if this is switched back on, while they are still valid. Links for members of the organization are not affected.',
          canEdit ? '' : 'Only an organization owner can change this.',
        ]
          .filter(Boolean)
          .join(' ')}
        control={({ labelId, descriptionId }) => (
          <Toggle
            checked={allowed}
            onCheckedChange={(checked) => {
              setFeedback(null);
              // Allowed is the policy without the field, as the Policies page saved it.
              save.mutate(checked ? {} : { allowAnonymousArtifactLinks: false });
            }}
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            disabled={!canEdit || save.isPending}
            touchTarget
          />
        )}
      />
      {feedback !== null && (
        <p
          role={feedback.error ? 'alert' : 'status'}
          className={feedback.error ? 'm-0 py-2 text-red' : 'm-0 py-2 text-ink-2'}
        >
          {feedback.message}
        </p>
      )}
    </>
  );
}

/**
 * The "Public links" card of Settings › Data: whether the organization's
 * artifacts may be published with a link that opens without signing in, one
 * field of the organization's policy.
 *
 * @remarks
 * A change saves at once and sends that field only
 * (`PUT …/policies/public-links`), so what another page changed meanwhile
 * is kept. Shown to those who could open the Policies page (organization
 * administrators) and to those who may change the policy; only an
 * organization owner may switch it, as on the Policies page.
 *
 * @returns The card, its loading or error state, or nothing.
 */
export function PublicLinksCard() {
  const organization = useCurrentOrganization();
  const access = useOrganizationAccess(undefined);
  const canManage = organization != null && access('organization.policies.manage') === null;
  const visible = canManage || (organization != null && access('members.manage') === null);
  const canEdit = canManage && organization.role === 'owner';
  const organizationId = organization?.id ?? '';
  const policies = useQuery({
    queryKey: policiesKey(organizationId),
    queryFn: ({ signal }) =>
      apiJson('GET', policiesPath(organizationId), PolicySettingsSchema, undefined, signal),
    enabled: visible,
  });
  if (!visible) return null;
  return (
    <SettingsGroup title="Public links">
      {policies.data !== undefined ? (
        <PublicLinksRow
          organizationId={organizationId}
          settings={policies.data}
          canEdit={canEdit}
        />
      ) : policies.isError ? (
        <div className="flex flex-col items-start gap-2 py-3">
          <p role="alert" className="m-0 text-ink-2">
            Could not load the public links rule: {errorMessage(policies.error)}
          </p>
          <Button
            icon="refresh"
            disabled={policies.isFetching}
            onClick={() => {
              void policies.refetch();
            }}
            className="mobile:h-10"
          >
            Retry
          </Button>
        </div>
      ) : (
        <div className="flex justify-center py-4">
          <Spinner size={18} tone="idle" label="Loading the public links rule" />
        </div>
      )}
    </SettingsGroup>
  );
}
