import {
  AGENT_MERGE_MODES,
  type AgentMergeMode,
  MERGE_METHOD_LABELS,
  MAX_APPROVALS_TO_MERGE,
  MERGE_METHODS,
  type MergeMethod,
  type Project,
} from '@app/protocol';
import { useId } from 'react';
import { errorMessage } from '../../../lib/http';
import { DropdownTrigger } from '../../../ui/DropdownTrigger';
import { Menu } from '../../../ui/Menu';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { Toggle } from '../../../ui/Toggle';
import { SettingRow } from '../controls';
import { FieldMessage } from '../layout';
import { useProjectPatch } from '../project-patch';

/*
 * The merge rows of the General tab's "Pull requests" section: the merge
 * button's default method, and what the agent's `orch-merge` does
 * (`settings.merges`, docs/protocol.md "Merging a pull request").
 */

/** Label of each agent merge mode, as the segmented control shows them. */
const AGENT_MERGE_LABELS: Readonly<Record<AgentMergeMode, string>> = {
  off: 'Off',
  ask: 'Ask',
  auto: 'Auto',
};

/** What each agent merge mode does, under the row. */
const AGENT_MERGE_DESCRIPTIONS: Readonly<Record<AgentMergeMode, string>> = {
  off: 'Workers cannot merge their pull requests.',
  ask: 'A worker’s merge becomes a request that someone who can write in the session approves or declines.',
  auto: 'Workers merge their own pull request once it can merge and its checks pass.',
};

/**
 * Label of a number of approvals to merge.
 *
 * @param count - The number.
 * @returns "None", "1 approval" or "N approvals".
 */
function approvalsLabel(count: number): string {
  return count === 0 ? 'None' : `${String(count)} ${count === 1 ? 'approval' : 'approvals'}`;
}

/** Every number a project can ask for, 0 to {@link MAX_APPROVALS_TO_MERGE}. */
const APPROVAL_COUNTS = Array.from({ length: MAX_APPROVALS_TO_MERGE + 1 }, (_, count) =>
  String(count),
);

/**
 * The merge rows: default method, approvals to merge, agent merges, and the approved review
 * the agent waits for under `auto`.
 *
 * @param props - The project.
 * @returns The rows.
 */
export function MergeSettingsRows({ project }: { project: Project }) {
  const patch = useProjectPatch(project.id);
  const reviewLabelId = useId();
  const merges = project.settings.merges;
  const error = patch.isError ? (
    <FieldMessage>Could not change the merge settings: {errorMessage(patch.error)}</FieldMessage>
  ) : undefined;
  return (
    <>
      <SettingRow
        label="Default merge method"
        description="What the merge button does first, and how workers merge when they name no method. The repository must allow it."
      >
        <Menu<MergeMethod>
          label="Default merge method"
          items={MERGE_METHODS.map((value) => ({ value, label: MERGE_METHOD_LABELS[value] }))}
          value={merges.defaultMethod}
          placement="bottom-end"
          className="min-w-[220px]"
          onSelect={(defaultMethod) => {
            if (defaultMethod !== merges.defaultMethod) {
              patch.mutate({ settings: { merges: { defaultMethod } } });
            }
          }}
          renderTrigger={(props) => (
            <DropdownTrigger
              {...props}
              disabled={patch.isPending}
              aria-label={`Default merge method: ${MERGE_METHOD_LABELS[merges.defaultMethod]}`}
              className="max-w-full mobile:h-10"
            >
              <span className="clip">{MERGE_METHOD_LABELS[merges.defaultMethod]}</span>
            </DropdownTrigger>
          )}
        />
      </SettingRow>
      <SettingRow
        label="Approvals to merge"
        description="Distinct approvals of the latest commit that every merge from the app needs. The organization and the teams granted on this project can ask for more; this project can ask for more than them, never fewer."
      >
        <Menu<string>
          label="Approvals to merge"
          items={APPROVAL_COUNTS.map((value) => ({ value, label: approvalsLabel(Number(value)) }))}
          value={String(merges.approvalsToMerge)}
          placement="bottom-end"
          className="min-w-[180px]"
          onSelect={(value) => {
            const approvalsToMerge = Number(value);
            if (approvalsToMerge !== merges.approvalsToMerge) {
              patch.mutate({ settings: { merges: { approvalsToMerge } } });
            }
          }}
          renderTrigger={(props) => (
            <DropdownTrigger
              {...props}
              disabled={patch.isPending}
              aria-label={`Approvals to merge: ${approvalsLabel(merges.approvalsToMerge)}`}
              className="max-w-full mobile:h-10"
            >
              <span className="clip">{approvalsLabel(merges.approvalsToMerge)}</span>
            </DropdownTrigger>
          )}
        />
      </SettingRow>
      <SettingRow
        roomy
        label="Agent merges"
        description={AGENT_MERGE_DESCRIPTIONS[merges.agentMerges]}
        message={error}
      >
        <SegmentedControl<AgentMergeMode>
          label="Agent merges"
          semantics="radio"
          options={AGENT_MERGE_MODES.map((value) => ({ value, label: AGENT_MERGE_LABELS[value] }))}
          value={merges.agentMerges}
          onChange={(agentMerges) => {
            if (!patch.isPending && agentMerges !== merges.agentMerges) {
              patch.mutate({ settings: { merges: { agentMerges } } });
            }
          }}
        />
      </SettingRow>
      {merges.agentMerges === 'auto' && (
        <SettingRow
          label="Require an approved review"
          labelId={reviewLabelId}
          description="Workers merge only after a review approved the latest commit."
        >
          <Toggle
            checked={merges.requireApprovedReview}
            aria-labelledby={reviewLabelId}
            disabled={patch.isPending}
            onCheckedChange={(requireApprovedReview) => {
              patch.mutate({ settings: { merges: { requireApprovedReview } } });
            }}
          />
        </SettingRow>
      )}
    </>
  );
}
