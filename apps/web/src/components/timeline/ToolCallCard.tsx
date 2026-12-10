import { countLines, formatToolInput } from '../../lib/format';
import type { ToolCallItem, ToolCallStatus } from '../../lib/timeline';
import { Disclosure } from '../Disclosure';
import { StatusBadge } from '../StatusBadge';
import type { StatusTone } from '../../lib/status';

const STATUS_DISPLAY: Record<ToolCallStatus, { label: string; tone: StatusTone }> = {
  running: { label: 'Running', tone: 'info' },
  completed: { label: 'Completed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  interrupted: { label: 'No result', tone: 'neutral' },
};

const PRE_CLASSES =
  'mb-2 max-h-80 overflow-auto rounded bg-zinc-100 p-2 font-mono text-xs leading-relaxed whitespace-pre dark:bg-zinc-900';

/**
 * Card of a tool call: title, kind, status, collapsible input and output.
 *
 * @remarks
 * Long outputs scroll inside their box, never the page. A truncated output
 * links to its full text, served from the server's blob store.
 *
 * @param props - The session id (for the full-output link) and the tool call item.
 * @returns The card.
 */
export function ToolCallCard({ sessionId, item }: { sessionId: string; item: ToolCallItem }) {
  const status = STATUS_DISPLAY[item.status];
  const input = formatToolInput(item.input);
  const output = item.output ?? '';
  const lines = countLines(output);
  return (
    <article className="min-w-0 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-800">
      <header className="flex flex-wrap items-center gap-2">
        <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-xs text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
          {item.toolKind}
        </span>
        <h3 className="min-w-0 flex-1 text-sm font-medium break-words">{item.title}</h3>
        <StatusBadge label={status.label} tone={status.tone} pulse={item.status === 'running'} />
      </header>
      {input !== '' && (
        <Disclosure summary={`Input (${item.name})`}>
          <pre className={PRE_CLASSES}>{input}</pre>
        </Disclosure>
      )}
      {item.output !== null && (
        <Disclosure
          summary={`Output (${lines} ${lines === 1 ? 'line' : 'lines'})`}
          open={item.status === 'failed'}
        >
          <pre className={PRE_CLASSES}>{output}</pre>
          {item.truncated && item.resultSeq !== null && (
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              Output truncated.{' '}
              <a
                className="underline"
                href={`/api/sessions/${sessionId}/events/${String(item.resultSeq)}/output`}
                target="_blank"
                rel="noreferrer"
              >
                Open the full output
              </a>
              .
            </p>
          )}
        </Disclosure>
      )}
    </article>
  );
}
