import { describeTerminal } from '../../lib/format';
import type {
  ErrorItem,
  TerminalItem,
  TextItem,
  TimelineItem,
  TurnEndItem,
} from '../../lib/timeline';
import { Disclosure } from '../Disclosure';
import { PermissionCard } from './PermissionCard';
import { ToolCallCard } from './ToolCallCard';

/**
 * Blinking block shown at the end of text that is still streaming.
 *
 * @returns The cursor.
 */
function StreamingCursor() {
  return (
    <span aria-hidden="true" className="ml-0.5 inline-block animate-pulse">
      ▍
    </span>
  );
}

/**
 * Assistant text, or collapsed reasoning.
 *
 * @param props - The text item.
 * @returns The message.
 */
function TextBlock({ item }: { item: TextItem }) {
  if (item.kind === 'reasoning') {
    return (
      <Disclosure summary={item.streaming ? 'Reasoning…' : 'Reasoning'}>
        <p className="border-l-2 border-zinc-200 pl-3 text-sm break-words whitespace-pre-wrap text-zinc-600 italic dark:border-zinc-700 dark:text-zinc-400">
          {item.text}
        </p>
      </Disclosure>
    );
  }
  return (
    <p className="break-words whitespace-pre-wrap">
      {item.text}
      {item.streaming && <StreamingCursor />}
    </p>
  );
}

/**
 * Subtle separator at the end of a turn, with the stop reason when unusual.
 *
 * @param props - The turn end item.
 * @returns The separator.
 */
function TurnSeparator({ item }: { item: TurnEndItem }) {
  const parts: string[] = [];
  if (item.stopReason !== 'end_turn')
    parts.push(`Turn ended: ${item.stopReason.replace('_', ' ')}`);
  if (item.usage !== null) {
    parts.push(`${item.usage.inputTokens} in · ${item.usage.outputTokens} out tokens`);
  }
  return (
    <div className="flex items-center gap-3 text-xs text-zinc-400 dark:text-zinc-500">
      <hr className="flex-1 border-zinc-200 dark:border-zinc-800" />
      {parts.length > 0 && <span>{parts.join(' · ')}</span>}
      <hr className="flex-1 border-zinc-200 dark:border-zinc-800" />
    </div>
  );
}

/**
 * Error reported by the agent or the runner.
 *
 * @param props - The error item.
 * @returns The alert box.
 */
function ErrorBox({ item }: { item: ErrorItem }) {
  return (
    <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-800 dark:bg-red-950/50 dark:text-red-200">
      <p className="font-semibold">
        {item.fatal ? 'Fatal agent error' : 'Agent error'}
        {item.code === null ? '' : ` (${item.code})`}
      </p>
      <p className="mt-1 break-words whitespace-pre-wrap">{item.message}</p>
    </div>
  );
}

/**
 * Banner of a terminal event: neutral when stopped, red when crashed or failed.
 *
 * @param props - The terminal item.
 * @returns The banner.
 */
function TerminalBanner({ item }: { item: TerminalItem }) {
  const danger = item.status !== 'stopped';
  return (
    <div
      className={
        danger
          ? 'rounded-lg bg-red-600 p-3 text-sm text-white'
          : 'rounded-lg bg-zinc-100 p-3 text-sm text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200'
      }
    >
      <p className="font-semibold">{describeTerminal(item)}</p>
      {item.message !== null && <p className="mt-1 break-words">{item.message}</p>}
    </div>
  );
}

/**
 * Renders one timeline item.
 *
 * @param props - The session id (for permission answers) and the item.
 * @returns The item's view.
 */
export function TimelineItemView({ sessionId, item }: { sessionId: string; item: TimelineItem }) {
  switch (item.kind) {
    case 'note':
      return (
        <p className="text-center text-xs text-zinc-500 dark:text-zinc-400">
          {item.text}
          {item.detail !== null && (
            <span className="block font-mono break-all text-zinc-400 dark:text-zinc-500">
              {item.detail}
            </span>
          )}
        </p>
      );
    case 'user-message':
      return (
        <div className="ml-auto max-w-[85%] rounded-2xl rounded-br-sm bg-zinc-900 px-3 py-2 break-words whitespace-pre-wrap text-white dark:bg-zinc-100 dark:text-zinc-900">
          <span className="sr-only">You: </span>
          {item.text}
        </div>
      );
    case 'assistant-message':
    case 'reasoning':
      return <TextBlock item={item} />;
    case 'tool-call':
      return <ToolCallCard sessionId={sessionId} item={item} />;
    case 'permission':
      return <PermissionCard sessionId={sessionId} item={item} />;
    case 'turn-end':
      return <TurnSeparator item={item} />;
    case 'error':
      return <ErrorBox item={item} />;
    case 'terminal':
      return <TerminalBanner item={item} />;
  }
}
