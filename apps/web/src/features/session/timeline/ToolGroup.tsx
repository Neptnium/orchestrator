import { useId, useState } from 'react';
import { Spinner } from '../../../ui/Spinner';
import { CollapsedLine } from './CollapsedLine';
import type { ToolGroupItem } from './items';
import { ToolCallLine } from './ToolCallLine';

/**
 * The label of a group of tool calls ("Ran 2 tool calls").
 *
 * @param count - Calls in the group.
 * @returns The label.
 */
export function groupLabel(count: number): string {
  return `Ran ${count} tool ${count === 1 ? 'call' : 'calls'}`;
}

/** Props of {@link ToolGroup}. */
export interface ToolGroupProps {
  /** Session id, for the full-output links. */
  sessionId: string;
  /** The group. */
  item: ToolGroupItem;
}

/**
 * Consecutive tool calls of a turn: a single call is its own line ("Ran
 * sp"); more collapse into "Ran N tool calls", with a spinner while one runs
 * and the number of failed calls in red, expanding to the list of calls
 * (each expands to its command block).
 *
 * @param props - Session id and group.
 * @returns The block.
 */
export function ToolGroup({ sessionId, item }: ToolGroupProps) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const { calls } = item;
  const [only] = calls;
  if (calls.length === 1 && only !== undefined) {
    return <ToolCallLine sessionId={sessionId} call={only} />;
  }
  const running = calls.some((call) => call.status === 'running');
  const failed = calls.filter((call) => call.status === 'failed').length;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <CollapsedLine
        className="mobile:min-h-11"
        icon={running ? <Spinner size={15} label="Running" /> : undefined}
        suffix={
          failed > 0 ? (
            <span className="flex-none font-medium text-red">· {failed} failed</span>
          ) : undefined
        }
        expanded={expanded}
        controlsId={detailsId}
        onToggle={() => {
          setExpanded(!expanded);
        }}
      >
        {groupLabel(calls.length)}
      </CollapsedLine>
      <div id={detailsId} hidden={!expanded} className="flex min-w-0 flex-col gap-2">
        {expanded &&
          calls.map((call) => <ToolCallLine key={call.key} sessionId={sessionId} call={call} />)}
      </div>
    </div>
  );
}
