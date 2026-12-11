import { useId, useState } from 'react';
import { formatToolInput } from '../../../lib/format';
import type { ToolCallItem } from '../../../lib/timeline';
import { cx } from '../../../ui/cx';
import { Icon, type IconName } from '../../../ui/Icon';
import { Spinner } from '../../../ui/Spinner';
import { toolOutputPath } from '../api';
import { CollapsedLine } from './CollapsedLine';

/** Leading icon of each tool kind. */
const KIND_ICONS: Record<ToolCallItem['toolKind'], IconName> = {
  read: 'file',
  edit: 'file',
  delete: 'trash',
  move: 'arrow-right',
  search: 'search',
  execute: 'terminal',
  fetch: 'globe',
  think: 'sparkle',
  other: 'wrench',
};

/** Classes of the two parts of the command block. */
const PART_CLASSES = 'mono m-0 overflow-x-auto px-4 py-3 text-code whitespace-pre';

/** Props of {@link ToolCallBlock}. */
export interface ToolCallBlockProps {
  /** Session id, for the full-output link. */
  sessionId: string;
  /** The tool call. */
  item: ToolCallItem;
}

/**
 * A tool call as a collapsed line (kind icon, or a spinner while it runs;
 * title; "Failed" in red) that expands to SPEC's command block: the input,
 * then the output under a hairline. A failed call starts expanded. Long
 * outputs scroll inside the block; a truncated one links to its full text.
 *
 * @param props - Session id and tool call.
 * @returns The block.
 */
export function ToolCallBlock({ sessionId, item }: ToolCallBlockProps) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = toggled ?? item.status === 'failed';
  const detailsId = useId();
  const input = formatToolInput(item.input);
  const icon =
    item.status === 'running' ? (
      <Spinner size={15} label="Running" />
    ) : (
      <Icon
        name={KIND_ICONS[item.toolKind]}
        size={15}
        className={item.status === 'failed' ? 'text-red' : undefined}
      />
    );
  const suffix =
    item.status === 'failed' ? (
      <span className="flex-none font-medium text-red">Failed</span>
    ) : item.status === 'interrupted' ? (
      <span className="flex-none">· no result</span>
    ) : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <CollapsedLine
        icon={icon}
        suffix={suffix}
        expanded={expanded}
        controlsId={detailsId}
        onToggle={() => {
          setToggled(!expanded);
        }}
      >
        <span title={`${item.name}: ${item.title}`}>{item.title}</span>
      </CollapsedLine>
      <div
        id={detailsId}
        hidden={!expanded}
        className="overflow-hidden rounded-card border border-line bg-surface"
      >
        {input !== '' && (
          <pre aria-label={`${item.name} input`} className={cx(PART_CLASSES, 'text-ink')}>
            {input}
          </pre>
        )}
        {item.output !== null && (
          <pre
            aria-label="Output"
            className={cx(
              PART_CLASSES,
              'max-h-80 overflow-y-auto text-ink-2',
              input !== '' && 'border-t border-line',
            )}
          >
            {item.output === '' ? '(no output)' : item.output}
          </pre>
        )}
        {item.output === null && input === '' && (
          <p className="m-0 px-4 py-3 text-secondary text-ink-3">No input or output yet.</p>
        )}
        {item.truncated && item.resultSeq !== null && (
          <p className="m-0 flex flex-wrap items-center gap-x-1.5 border-t border-line px-4 py-2.5 text-secondary text-ink-3">
            Output truncated.
            <a
              href={toolOutputPath(sessionId, item.resultSeq)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 underline"
            >
              Open the full output
              <Icon name="external" size={12} />
            </a>
          </p>
        )}
      </div>
    </div>
  );
}
