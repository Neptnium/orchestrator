import { type OrganizationPolicy, type PolicySettings, projectsCanAddHosts } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { Icon } from '../../ui/Icon';
import { policyFieldHomes } from '../instance-settings/policy-homes';

/** One line of a policy layer. */
interface PolicyLine {
  label: string;
  /** The policy field it shows: the line links to the page that edits it. */
  field: keyof OrganizationPolicy;
  value: (policy: OrganizationPolicy) => string;
}

const LINES: readonly PolicyLine[] = [
  {
    label: 'Network',
    field: 'requireRestrictedEgress',
    value: (policy) =>
      policy.requireRestrictedEgress === true
        ? `Allowlist${projectsCanAddHosts(policy) ? '' : ' · no project hosts'}`
        : 'Open',
  },
  {
    label: 'Review enforced by the git host',
    field: 'requirePullRequestReview',
    value: (policy) => (policy.requirePullRequestReview === true ? 'Required' : 'Optional'),
  },
  {
    label: 'Approvals to merge',
    field: 'approvalsToMerge',
    value: (policy) => String(policy.approvalsToMerge ?? 0),
  },
  {
    label: 'Approval mode',
    field: 'maxApprovalMode',
    value: (policy) => policy.maxApprovalMode ?? 'Any',
  },
  {
    label: 'Agents',
    field: 'allowedAgents',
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
      <Layer title="Organization" policy={settings.policy} />
      <p className="m-0 text-meta text-ink-3">
        A project can tighten the organization’s policy, never loosen it: it can ask for more
        approvals to merge in its settings.
      </p>
    </section>
  );
}

// Each line opens the page that edits its field: there is no page for the
// whole policy.
function Layer({ title, policy }: { title: string; policy: OrganizationPolicy }) {
  return (
    <div className="rounded-control border border-blue/70 p-3 text-ink">
      <span className="block font-medium text-ink">{title}</span>
      <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
        {LINES.map((line) => (
          <div key={line.label} className="contents">
            <dt className="text-ink-2">
              <Link
                to={policyFieldHomes(line.field)[0]?.path ?? '/settings'}
                className="inline-flex min-h-6 items-center text-ink-2 underline-offset-2 hover:underline mobile:min-h-10"
              >
                {line.label}
              </Link>
            </dt>
            <dd className="m-0 text-right text-ink-2">{line.value(policy)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
