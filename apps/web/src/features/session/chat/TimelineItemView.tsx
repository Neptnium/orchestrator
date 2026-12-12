import { useId, useState } from 'react';
import { describeTerminal, formatDuration } from '../../../lib/format';
import type {
  ErrorItem,
  NoteItem,
  NoteKind,
  TerminalItem,
  TextItem,
  TimelineItem,
  TurnEndItem,
} from '../../../lib/timeline';
import { Icon, type IconName } from '../../../ui/Icon';
import { AgentText } from './AgentText';
import { CollapsedLine } from './CollapsedLine';
import { PermissionCard } from './PermissionCard';
import { ToolCallBlock } from './ToolCallBlock';

/** Token counts with thousands separators ("18,420"). */
const TOKENS = new Intl.NumberFormat('en');

/** Leading icon of each kind of note. */
const NOTE_ICONS: Record<NoteKind, IconName> = {
  created: 'plus',
  cloning: 'branch',
  workspace: 'folder',
  ready: 'check',
  detached: 'info',
  history: 'info',
};

/**
 * A lifecycle note (session created, workspace ready, ...) as a collapsed
 * line, with its detail (path, commit, URL) in mono.
 *
 * @param props - The note.
 * @returns The line.
 */
function NoteLine({ item }: { item: NoteItem }) {
  return (
    <CollapsedLine icon={<Icon name={NOTE_ICONS[item.noteKind]} size={15} />}>
      {item.text}
      {item.detail !== null && (
        <span className="mono ml-2 text-code text-ink-3" title={item.detail}>
          {item.detail}
        </span>
      )}
    </CollapsedLine>
  );
}

/**
 * The user's prompt: right-aligned surface-2 bubble (SPEC.md "User message").
 *
 * @param props - The text.
 * @returns The bubble.
 */
export function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[80%] rounded-panel bg-surface-2 px-4 py-2.5 text-chat break-words whitespace-pre-wrap text-ink mobile:max-w-[88%]">
        <span className="sr-only">You: </span>
        {text}
      </div>
    </div>
  );
}

/**
 * The agent's reasoning: a collapsed "Reasoning" line that expands to the
 * text, set off by a hairline.
 *
 * @param props - The reasoning item.
 * @returns The block.
 */
function ReasoningBlock({ item }: { item: TextItem }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <CollapsedLine
        icon={<Icon name="sparkle" size={15} />}
        expanded={expanded}
        controlsId={detailsId}
        onToggle={() => {
          setExpanded(!expanded);
        }}
      >
        {item.streaming ? 'Reasoning…' : 'Reasoning'}
      </CollapsedLine>
      <p
        id={detailsId}
        hidden={!expanded}
        className="m-0 border-l-2 border-line-strong pl-3 text-ui break-words whitespace-pre-wrap text-ink-2"
      >
        {item.text}
      </p>
    </div>
  );
}

/**
 * End of a turn ("Worked for 52s"), with the stop reason when unusual and the
 * token usage when reported.
 *
 * @param props - The turn end item.
 * @returns The line.
 */
function TurnEndLine({ item }: { item: TurnEndItem }) {
  const parts: string[] = [];
  if (item.startedAt !== null) {
    parts.push(`Worked for ${formatDuration(Date.parse(item.ts) - Date.parse(item.startedAt))}`);
  } else {
    parts.push('Turn ended');
  }
  if (item.stopReason !== 'end_turn') parts.push(item.stopReason.replaceAll('_', ' '));
  if (item.usage !== null) {
    const { inputTokens, outputTokens } = item.usage;
    parts.push(`${TOKENS.format(inputTokens)} in · ${TOKENS.format(outputTokens)} out tokens`);
  }
  return <CollapsedLine className="num">{parts.join(' · ')}</CollapsedLine>;
}

/**
 * Red notice of SPEC.md "Error notice": icon, title, message.
 *
 * @param props - Title and optional message.
 * @returns The notice.
 */
function ErrorNotice({ title, message }: { title: string; message: string | null }) {
  return (
    <div className="flex items-start gap-2.5 rounded-card border border-red/30 bg-red/[0.08] px-3.5 py-3">
      <Icon name="info" className="mt-0.5 flex-none text-red" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="m-0 text-ui font-medium text-ink">{title}</p>
        {message !== null && (
          <p className="m-0 text-secondary break-words whitespace-pre-wrap text-ink-2">{message}</p>
        )}
      </div>
    </div>
  );
}

/**
 * An error reported by the agent or the runner.
 *
 * @param props - The error item.
 * @returns The notice.
 */
function AgentError({ item }: { item: ErrorItem }) {
  const title = `${item.fatal ? 'Fatal agent error' : 'Agent error'}${item.code === null ? '' : ` (${item.code})`}`;
  return <ErrorNotice title={title} message={item.message} />;
}

/**
 * How the session ended: a quiet line when stopped, a red notice with the
 * reason when it crashed or failed.
 *
 * @param props - The terminal item.
 * @returns The row.
 */
function TerminalRow({ item }: { item: TerminalItem }) {
  if (item.status === 'stopped') {
    return (
      <CollapsedLine
        icon={
          <span className="inline-flex size-[15px] items-center justify-center">
            <span className="size-[9px] rounded-[2px] border-[1.5px] border-current" />
          </span>
        }
      >
        {describeTerminal(item)}
        {item.message !== null && ` ${item.message}`}
      </CollapsedLine>
    );
  }
  return <ErrorNotice title={describeTerminal(item)} message={item.message} />;
}

/** Props of {@link TimelineItemView}. */
export interface TimelineItemViewProps {
  /** Session id, for permission answers and output links. */
  sessionId: string;
  /** The item. */
  item: TimelineItem;
}

/**
 * Renders one timeline item with its V2 chat block.
 *
 * @param props - Session id and item.
 * @returns The block.
 */
export function TimelineItemView({ sessionId, item }: TimelineItemViewProps) {
  switch (item.kind) {
    case 'note':
      return <NoteLine item={item} />;
    case 'user-message':
      return <UserBubble text={item.text} />;
    case 'assistant-message':
      return <AgentText text={item.text} />;
    case 'reasoning':
      return <ReasoningBlock item={item} />;
    case 'tool-call':
      return <ToolCallBlock sessionId={sessionId} item={item} />;
    case 'permission':
      return <PermissionCard sessionId={sessionId} item={item} />;
    case 'turn-end':
      return <TurnEndLine item={item} />;
    case 'error':
      return <AgentError item={item} />;
    case 'terminal':
      return <TerminalRow item={item} />;
  }
}
