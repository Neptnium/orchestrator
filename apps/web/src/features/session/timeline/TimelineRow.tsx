import { PersonAvatar } from './PromptPerson';
import { Link } from '@tanstack/react-router';
import { memo, useId, useState } from 'react';
import { describeTerminal, formatDuration } from '../../../lib/format';
import { Icon, type IconName } from '../../../ui/Icon';
import { AgentText } from './AgentText';
import { promptBlockFor, rowBlockFor, useChatBlocks } from './chat-blocks';
import { CollapsedLine } from './CollapsedLine';
import { FilesCard } from './FilesCard';
import type {
  BlockItem,
  ErrorItem,
  NoteItem,
  NoteKind,
  TerminalItem,
  TextItem,
  TimelineItem,
  TurnEndItem,
  TurnItem,
  UserMessageItem,
} from './items';
import { PermissionCard } from './PermissionCard';
import { PlanCard } from './PlanCard';
import { ToolCallLine } from './ToolCallLine';
import { ToolGroup } from './ToolGroup';
import type { OpenTurnDiff } from './review-target';
import { UserBubble, type PromptSender } from './UserBubble';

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
  network: 'shield',
  refused: 'shield',
  handoff: 'arrow-right',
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
      {item.sessionLink === undefined ? (
        item.text
      ) : (
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: item.sessionLink }}
          className="text-ink-2 underline"
        >
          {item.text}
        </Link>
      )}
      {item.detail !== null && (
        <span className="mono ml-2 text-code text-ink-3" title={item.detail}>
          {item.detail}
        </span>
      )}
    </CollapsedLine>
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
 * Token usage of a turn ("18,420 in · 1,310 out tokens").
 *
 * @param usage - Usage reported with `turn.completed`.
 * @returns The text.
 */
function formatUsage(usage: { inputTokens: number; outputTokens: number }): string {
  return `${TOKENS.format(usage.inputTokens)} in · ${TOKENS.format(usage.outputTokens)} out tokens`;
}

/**
 * How long a turn worked ("Worked for 52s"), or "Turn ended" without its
 * start.
 *
 * @param startedAt - `turn.started` timestamp, or null.
 * @param endedAt - `turn.completed` timestamp.
 * @returns The text.
 */
function workedFor(startedAt: string | null, endedAt: string): string {
  if (startedAt === null) return 'Turn ended';
  return `Worked for ${formatDuration(Date.parse(endedAt) - Date.parse(startedAt))}`;
}

/**
 * End of a turn ("Worked for 52s"), with the stop reason when unusual and the
 * token usage when reported. Timelines without rich data.
 *
 * @param props - The turn end item.
 * @returns The line.
 */
function TurnEndLine({ item }: { item: TurnEndItem }) {
  const parts = [workedFor(item.startedAt, item.ts)];
  if (item.stopReason !== 'end_turn') parts.push(item.stopReason.replaceAll('_', ' '));
  if (item.usage !== null) parts.push(formatUsage(item.usage));
  return <CollapsedLine className="num">{parts.join(' · ')}</CollapsedLine>;
}

/** Props of {@link TurnHead}. */
interface TurnHeadProps {
  /** The turn. */
  item: TurnItem;
  /** Items its fold hides (see `turn-fold.ts`); 0 makes the head a plain line. */
  steps: number;
  /** Whether the steps are shown. */
  expanded: boolean;
  /** Shows or hides the steps of a turn. */
  onToggle: ((turnId: string) => void) | undefined;
}

/**
 * Head of a completed turn (rich timelines): "Worked for 52s" with the stop
 * reason when unusual, a disclosure that shows the turn's steps, and the
 * token usage once open (always, on the plain line of a turn without steps).
 * Draws nothing until the turn completed.
 *
 * @param props - The turn and its fold.
 * @returns The line, or nothing.
 */
function TurnHead({ item, steps, expanded, onToggle }: TurnHeadProps) {
  if (item.endedAt === null) return null;
  const parts = [workedFor(item.startedAt, item.endedAt)];
  if (item.stopReason !== null && item.stopReason !== 'end_turn') {
    parts.push(item.stopReason.replaceAll('_', ' '));
  }
  // Without steps to open, the line keeps the usage; with steps, it shows once opened.
  if (steps === 0 || onToggle === undefined) {
    if (item.usage !== null) parts.push(formatUsage(item.usage));
    return <CollapsedLine className="num">{parts.join(' · ')}</CollapsedLine>;
  }
  if (expanded && item.usage !== null) parts.push(formatUsage(item.usage));
  return (
    <CollapsedLine
      className="num"
      expanded={expanded}
      onToggle={() => {
        onToggle(item.turnId);
      }}
    >
      {parts.join(' · ')}
      <span className="sr-only">
        , {steps} {steps === 1 ? 'step' : 'steps'}
      </span>
    </CollapsedLine>
  );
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

/**
 * A prompt: the block registered for its source when there is one (a
 * message of the orchestrator), else the user's bubble.
 *
 * @param props - Session id and the prompt.
 * @returns The block.
 */
function PromptRow({
  sessionId,
  item,
  sender,
}: {
  sessionId: string;
  item: UserMessageItem;
  sender: PromptSender | undefined;
}) {
  const blocks = useChatBlocks();
  const { source } = item;
  const Prompt = source === undefined ? undefined : promptBlockFor(blocks, source.kind)?.Prompt;
  if (source === undefined || Prompt === undefined)
    return (
      <UserBubble
        text={item.text}
        sender={sender}
        system={source !== undefined && item.authorId === undefined}
      />
    );
  return (
    <article aria-label={sender?.name}>
      {sender !== undefined && (
        <div
          aria-hidden="true"
          className="mb-1 flex min-w-0 items-center gap-1.5 text-meta text-ink-3"
        >
          <PersonAvatar name={sender.name} small />
          <span className="truncate" title={sender.name}>
            {sender.name}
          </span>
        </div>
      )}
      <Prompt
        sessionId={sessionId}
        text={item.text}
        source={source}
        ts={item.ts}
        MessageText={AgentText}
      />
    </article>
  );
}

/**
 * A row of a registered chat block, or nothing when the block is gone.
 *
 * @param props - Session id and the block item.
 * @returns The block's row.
 */
function BlockRow({ sessionId, item }: { sessionId: string; item: BlockItem }) {
  const Row = rowBlockFor(useChatBlocks(), item.blockId)?.Row;
  return Row === undefined ? null : <Row sessionId={sessionId} row={item.row} />;
}

/** Props of {@link TimelineRow}. */
export interface TimelineRowProps {
  /** Session id, for permission answers and output links. */
  sessionId: string;
  /** The item. */
  item: TimelineItem;
  /** Display identity of the sender on a prompt row. */
  sender?: PromptSender;
  /** For a turn head: how many items its fold hides. */
  steps?: number;
  /** For a turn head: whether its steps are shown. */
  expanded?: boolean;
  /** For a turn head: shows or hides the steps of a turn. */
  onToggleTurn?: (turnId: string) => void;
  /** For a files card: opens its diff in the center pane, or null when the workspace cannot be read. */
  onReview?: OpenTurnDiff | null;
}

/**
 * Renders one timeline item with its V2 chat block.
 *
 * @param props - Session id, item, and the turn fold or Review target it needs.
 * @returns The block.
 */
function TimelineRowView({
  sessionId,
  item,
  sender,
  steps = 0,
  expanded = false,
  onToggleTurn,
  onReview = null,
}: TimelineRowProps) {
  switch (item.kind) {
    case 'note':
      return <NoteLine item={item} />;
    case 'user-message':
      return <PromptRow sessionId={sessionId} item={item} sender={sender} />;
    case 'block':
      return <BlockRow sessionId={sessionId} item={item} />;
    case 'assistant-message':
      return <AgentText text={item.text} />;
    case 'reasoning':
      return <ReasoningBlock item={item} />;
    case 'tool-call':
      return <ToolCallLine sessionId={sessionId} call={item} />;
    case 'tool-group':
      return <ToolGroup sessionId={sessionId} item={item} />;
    case 'permission':
      return <PermissionCard sessionId={sessionId} item={item} />;
    case 'turn-end':
      return <TurnEndLine item={item} />;
    case 'turn':
      return <TurnHead item={item} steps={steps} expanded={expanded} onToggle={onToggleTurn} />;
    case 'plan':
      return <PlanCard item={item} />;
    case 'files-changed':
      return <FilesCard item={item} onReview={onReview} />;
    case 'error':
      return <AgentError item={item} />;
    case 'terminal':
      return <TerminalRow item={item} />;
  }
}

/**
 * One timeline item as its chat block, redrawn only when its props change:
 * the fold replaces the items it changes and keeps the others, so a new
 * event redraws only the rows it touched.
 */
export const TimelineRow = memo(TimelineRowView);
