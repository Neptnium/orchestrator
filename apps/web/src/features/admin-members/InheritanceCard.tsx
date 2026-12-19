import {
  approvalModeRank,
  type OrganizationPolicy,
  type PolicySettings,
  type TeamIdentity,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { useCurrentOrganization } from '../organizations/access';
import { adminMemberKeys, adminMembersApi } from './api';

/** One line of a policy layer. */
interface PolicyLine {
  label: string;
  value: (policy: OrganizationPolicy) => string;
}

const LINES: readonly PolicyLine[] = [
  {
    label: 'Network',
    value: (policy) =>
      policy.requireRestrictedEgress === true
        ? `Allowlist${policy.allowedExtraHosts === undefined ? '' : ` · ${policy.allowedExtraHosts.length} ${policy.allowedExtraHosts.length === 1 ? 'host' : 'hosts'}`}`
        : 'Open',
  },
  {
    label: 'Pull request review',
    value: (policy) => (policy.requirePullRequestReview === true ? 'Required' : 'Optional'),
  },
  {
    label: 'Approvals to merge',
    value: (policy) => String(policy.approvalsToMerge ?? 0),
  },
  {
    label: 'Approval mode',
    value: (policy) => policy.maxApprovalMode ?? 'Any',
  },
  {
    label: 'Agents',
    value: (policy) =>
      policy.allowedAgents === undefined ? 'Any' : `${policy.allowedAgents.length} allowed`,
  },
];

/**
 * The policy that applies under an organization: its own restrictions on
 * top of the instance defaults, field by field, the stricter one winning.
 * Only the fields the card shows are merged.
 *
 * @param instance - Instance defaults.
 * @param organization - The organization's own policy.
 * @returns The effective policy of the organization's projects.
 */
export function effectivePolicy(
  instance: OrganizationPolicy,
  organization: OrganizationPolicy,
): OrganizationPolicy {
  const modes = [instance.maxApprovalMode, organization.maxApprovalMode].filter(
    (mode) => mode !== undefined,
  );
  const agents =
    instance.allowedAgents === undefined
      ? organization.allowedAgents
      : organization.allowedAgents === undefined
        ? instance.allowedAgents
        : organization.allowedAgents.filter((agent) => instance.allowedAgents?.includes(agent));
  return {
    requireRestrictedEgress:
      instance.requireRestrictedEgress === true || organization.requireRestrictedEgress === true,
    // Both lists apply; the organization's can only narrow the instance's.
    allowedExtraHosts: organization.allowedExtraHosts ?? instance.allowedExtraHosts,
    requirePullRequestReview:
      instance.requirePullRequestReview === true || organization.requirePullRequestReview === true,
    maxApprovalMode: modes.sort((a, b) => approvalModeRank(a) - approvalModeRank(b))[0],
    allowedAgents: agents,
    // Tighten only: the larger number wins.
    approvalsToMerge: Math.max(instance.approvalsToMerge ?? 0, organization.approvalsToMerge ?? 0),
  };
}

/**
 * The policy layers that apply to the organization's projects, instance
 * first, read-only, with the lines a lower layer tightens highlighted.
 *
 * @param props - The policy settings and whether the caller may open the instance defaults.
 * @returns The inheritance card.
 */
export function InheritanceCard({
  settings,
  instanceLink,
}: {
  settings: PolicySettings;
  instanceLink: boolean;
}) {
  const effective = effectivePolicy(settings.instanceDefaults, settings.policy);
  const organizationId = useCurrentOrganization()?.id;
  const teams = useQuery({
    queryKey: adminMemberKeys.teams(organizationId ?? ''),
    queryFn: ({ signal }) => adminMembersApi.teams(organizationId ?? '', signal),
    enabled: organizationId !== undefined,
  });
  // The effective policy is never looser, so a difference is a restriction the organization adds.
  const changed = LINES.filter(
    (line) => line.value(effective) !== line.value(settings.instanceDefaults),
  );
  return (
    <section
      aria-labelledby="inheritance-title"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-panel p-4"
    >
      <h3 id="inheritance-title" className="m-0 flex items-center gap-2 text-ui font-semibold">
        <Icon name="shield" size={14} className="text-ink-2" />
        Inheritance
        <span className="font-normal text-ink-3">Instance → Organization → Teams</span>
      </h3>
      <Layer
        title="Instance defaults"
        link={instanceLink ? '/settings/policy-defaults' : null}
        policy={settings.instanceDefaults}
        tightened={[]}
      />
      <p className="m-0 flex items-center justify-center gap-1 text-meta text-ink-3">
        tightens
        <Icon name="arrow-down" size={12} />
      </p>
      <Layer
        title="Organization"
        link="/settings/organization/policies"
        policy={effective}
        tightened={changed.map((line) => line.label)}
        highlight
      />
      <TeamLayer
        teams={teams.data?.teams}
        approvals={settings.policy.teamApprovalsToMerge ?? {}}
        organization={effective.approvalsToMerge ?? 0}
      />
      <p className="m-0 text-meta text-ink-3">
        Each layer can tighten the one above it, never loosen it. A team’s approvals to merge apply
        to the projects it is granted on, and a project can ask for more in its settings.
      </p>
    </section>
  );
}

/**
 * The team layer: each team's approvals to merge, the ones that ask for
 * more than the organization highlighted.
 *
 * @param props - The organization's teams (undefined while loading), their
 *   numbers, and the organization's effective number.
 * @returns The layer, or nothing when no team sets a number.
 */
function TeamLayer({
  teams,
  approvals,
  organization,
}: {
  teams: readonly TeamIdentity[] | undefined;
  approvals: Readonly<Record<string, number>>;
  organization: number;
}) {
  const rows = (teams ?? []).filter((team) => approvals[team.id] !== undefined);
  if (rows.length === 0) return null;
  return (
    <>
      <p className="m-0 flex items-center justify-center gap-1 text-meta text-ink-3">
        tightens
        <Icon name="arrow-down" size={12} />
      </p>
      <div className="rounded-control border border-line p-3">
        <span className="block font-medium text-ink">Teams</span>
        <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
          {rows.map((team) => {
            // A team never loosens: below the organization, the organization's number applies.
            const value = Math.max(approvals[team.id] ?? 0, organization);
            return (
              <div key={team.id} className="contents">
                <dt className="clip text-ink-2">{team.name} · Approvals to merge</dt>
                <dd
                  className={cx(
                    'm-0 text-right',
                    value > organization ? 'text-orange' : 'text-ink-2',
                  )}
                >
                  {value}
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
    </>
  );
}

function Layer({
  title,
  link,
  policy,
  tightened,
  highlight = false,
}: {
  title: string;
  link: '/settings/policy-defaults' | '/settings/organization/policies' | null;
  policy: OrganizationPolicy;
  tightened: readonly string[];
  highlight?: boolean;
}) {
  const body: ReactNode = (
    <>
      <span className="block font-medium text-ink">{title}</span>
      <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
        {LINES.map((line) => (
          <div key={line.label} className="contents">
            <dt className="text-ink-2">{line.label}</dt>
            <dd
              className={cx(
                'm-0 text-right',
                tightened.includes(line.label) ? 'text-orange' : 'text-ink-2',
              )}
            >
              {line.value(policy)}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
  const frame = cx(
    'block rounded-control border p-3 no-underline',
    highlight ? 'border-blue/70' : 'border-line',
  );
  return link === null ? (
    <div className={frame}>{body}</div>
  ) : (
    <Link to={link} className={cx(frame, 'text-ink hover:bg-hover')}>
      {body}
    </Link>
  );
}
