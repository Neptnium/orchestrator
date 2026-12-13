import { useSessionAccess } from '../../../../lib/session-access';
import { SESSION_AUTOMATION_INFO, type SessionDetail } from '@app/protocol';
import { useId } from 'react';
import { Icon } from '../../../../ui/Icon';
import { Toggle } from '../../../../ui/Toggle';
import { Tooltip } from '../../../../ui/Tooltip';
import type { PullRequestLookup } from './api';
import { PanelSection } from './PanelSection';
import { useAutomationToggle, type AutomationKey } from './use-automation-toggle';

/** The toggles of the Info panel, in the mockup's order ("Auto review" is the Review tab's). */
export const INFO_AUTOMATION_KEYS: readonly AutomationKey[] = [
  'fixCiFailures',
  'fixReviewComments',
  'archiveOnMerge',
];

/**
 * Why the toggles cannot be changed, if they cannot.
 *
 * @param session - The session.
 * @param lookup - What the server said about its pull request, if known.
 * @returns The reason, or null when they can.
 */
export function automationDisabledReason(
  session: SessionDetail,
  lookup: PullRequestLookup | undefined,
): string | null {
  if (session.archivedAt !== null) return 'Unavailable while the session is archived.';
  if (lookup?.kind === 'not_configured') {
    return 'Unavailable: no git host is configured for this repository.';
  }
  if (session.role !== 'worker' || session.projectId === null) {
    return 'Unavailable: only the worker sessions of a project open pull requests.';
  }
  return null;
}

/** Props of {@link AutomationRow}. */
interface AutomationRowProps {
  /** The session. */
  session: SessionDetail;
  /** The toggle. */
  automationKey: AutomationKey;
  /** Id of the line saying why the toggles are disabled, or undefined when they are not. */
  reasonId: string | undefined;
}

/**
 * One toggle row: label, info button with the protocol's tooltip, switch,
 * and the reason when a change did not stick.
 *
 * @param props - See {@link AutomationRowProps}.
 * @returns The row.
 */
function AutomationRow({ session, automationKey, reasonId }: AutomationRowProps) {
  const { label, description } = SESSION_AUTOMATION_INFO[automationKey];
  const toggle = useAutomationToggle(session, automationKey);
  const descriptionId = useId();
  const problemId = useId();
  const describedBy = [descriptionId, reasonId, toggle.problem === null ? undefined : problemId]
    .filter((id) => id !== undefined)
    .join(' ');
  return (
    <div className="flex flex-col">
      <div className="relative flex h-11 items-center gap-1">
        <span className="min-w-0 text-ui text-ink">{label}</span>
        <Tooltip content={description} placement="top">
          {(tooltip) => (
            <button
              {...tooltip}
              type="button"
              aria-label={`About ${label}`}
              className="hov relative inline-flex size-6 flex-none items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-ink-3 mobile:after:absolute mobile:after:-inset-2 mobile:after:content-['']"
            >
              <Icon name="info" size={14} />
            </button>
          )}
        </Tooltip>
        <span id={descriptionId} className="v2-sr-only">
          {description}
        </span>
        <Toggle
          label={label}
          checked={toggle.checked}
          onCheckedChange={(value) => {
            // Stays focusable while saving (a disabled button drops focus); presses wait.
            if (!toggle.pending) toggle.change(value);
          }}
          disabled={reasonId !== undefined}
          aria-busy={toggle.pending || undefined}
          aria-describedby={describedBy}
          className="relative ml-auto mobile:after:absolute mobile:after:-inset-y-2.5 mobile:after:inset-x-0 mobile:after:content-['']"
        />
      </div>
      {toggle.problem !== null && (
        <p id={problemId} role="alert" className="m-0 pb-2 text-secondary text-red">
          {toggle.problem}
        </p>
      )}
    </div>
  );
}

/**
 * The "Session controls" section: what the server does by itself around the
 * pull request (SESSION_AUTOMATION_INFO), each toggle saved at once.
 * Disabled, with the reason under them, when the session is archived or the
 * server follows no pull request for it.
 *
 * @param props - The session and the pull request lookup.
 * @returns The section.
 */
export function AutomationControls({
  session,
  lookup,
}: {
  session: SessionDetail;
  lookup: PullRequestLookup | undefined;
}) {
  const reason = useSessionAccess()('session.manage') ?? automationDisabledReason(session, lookup);
  const reasonId = useId();
  return (
    <PanelSection title="Session controls" gap="rows">
      {INFO_AUTOMATION_KEYS.map((key) => (
        <AutomationRow
          key={key}
          session={session}
          automationKey={key}
          reasonId={reason === null ? undefined : reasonId}
        />
      ))}
      {reason !== null && (
        <p id={reasonId} className="m-0 pt-1 text-secondary text-ink-3">
          {reason}
        </p>
      )}
    </PanelSection>
  );
}
