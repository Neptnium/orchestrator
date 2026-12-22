import { type OrganizationPolicy, type PolicySettings, projectsCanAddHosts } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { Icon } from '../../ui/Icon';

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
        ? `Allowlist${projectsCanAddHosts(policy) ? '' : ' · no project hosts'}`
        : 'Open',
  },
  {
    label: 'Review enforced by the git host',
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
 * The policy that applies to the organization's projects, read-only: the
 * organization's policy, the one policy layer. A project can only tighten
 * it, in its own settings.
 *
 * @param props - The policy settings. `instanceLink` is no longer used: the
 *   instance defaults were folded into the organization's policy.
 * @returns The inheritance card.
 */
export function InheritanceCard({
  settings,
}: {
  settings: PolicySettings;
  instanceLink?: boolean;
}) {
  return (
    <section
      aria-labelledby="inheritance-title"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-panel p-4"
    >
      <h3 id="inheritance-title" className="m-0 flex items-center gap-2 text-ui font-semibold">
        <Icon name="shield" size={14} className="text-ink-2" />
        Inheritance
        <span className="font-normal text-ink-3">Organization → Projects</span>
      </h3>
      <Layer title="Organization" link="/settings/organization/policies" policy={settings.policy} />
      <p className="m-0 text-meta text-ink-3">
        A project can tighten the organization’s policy, never loosen it: it can ask for more
        approvals to merge in its settings.
      </p>
    </section>
  );
}

function Layer({
  title,
  link,
  policy,
}: {
  title: string;
  link: '/settings/organization/policies';
  policy: OrganizationPolicy;
}) {
  return (
    <Link
      to={link}
      className="block rounded-control border border-blue/70 p-3 text-ink no-underline hover:bg-hover"
    >
      <span className="block font-medium text-ink">{title}</span>
      <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
        {LINES.map((line) => (
          <div key={line.label} className="contents">
            <dt className="text-ink-2">{line.label}</dt>
            <dd className="m-0 text-right text-ink-2">{line.value(policy)}</dd>
          </div>
        ))}
      </dl>
    </Link>
  );
}
