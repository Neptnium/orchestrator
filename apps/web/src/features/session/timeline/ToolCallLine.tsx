import type { ToolKind } from '@app/protocol';
import { useId, useState } from 'react';
import { countLines, formatDuration } from '../../../lib/format';
import { cx } from '../../../ui/cx';
import { Icon, type IconName } from '../../../ui/Icon';
import { Spinner } from '../../../ui/Spinner';
import { HighlightedCode } from '../code/HighlightedCode';
import { fileLanguage, type CodeLanguage } from '../code/languages';
import { toolOutputPath } from './api';
import { useBlockToolLabel } from './chat-blocks';
import { CollapsedLine } from './CollapsedLine';
import type { ToolCallItem } from './items';
import { inputRepeatsPaths, lineCounts, toolInputText, toolLabel, touchedPaths } from './labels';
import { LineCounts } from './LineCounts';

/** Leading icon of each tool kind. */
const KIND_ICONS: Record<ToolKind, IconName> = {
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

/** Kinds whose block starts with the files they touch (when known) instead of their input. */
const FILE_KINDS: ReadonlySet<ToolKind> = new Set(['read', 'edit', 'delete', 'move']);

/** Lines of output shown before "Show all"; longer outputs are cut there. */
export const OUTPUT_PREVIEW_LINES = 12;

/** Classes of the parts of the command block (SPEC.md "Expanded command block"). */
const PART_CLASSES = 'mono m-0 overflow-x-auto px-4 py-3 text-code whitespace-pre';

/**
 * Grammar of a call's output: a read of one file shows that file's contents,
 * coloured like the file preview; any other output is plain text.
 *
 * @param call - The tool call.
 * @returns The file's grammar, or null.
 */
function outputLanguage(call: ToolCallItem): CodeLanguage | null {
  if (call.toolKind !== 'read') return null;
  const paths = touchedPaths(call);
  const only = paths.length === 1 ? paths[0] : undefined;
  return only === undefined ? null : fileLanguage(only.split('/').at(-1) ?? only);
}

/**
 * A call's output in the command block: the first lines of a long output,
 * with a button showing the rest.
 *
 * @param props - The output, and whether a part sits above it.
 * @returns The output part.
 */
function OutputPart({
  output,
  below,
  language,
}: {
  output: string;
  below: boolean;
  language: CodeLanguage | null;
}) {
  const [all, setAll] = useState(false);
  const lines = countLines(output);
  const long = lines > OUTPUT_PREVIEW_LINES + 3;
  const shown =
    long && !all ? output.split('\n').slice(0, OUTPUT_PREVIEW_LINES).join('\n') : output;
  return (
    <>
      <pre
        aria-label="Output"
        className={cx(
          PART_CLASSES,
          'max-h-[480px] overflow-y-auto text-ink-2',
          below && 'border-t border-line',
        )}
      >
        {output === '' ? '(no output)' : <HighlightedCode text={shown} language={language} />}
      </pre>
      {long && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => {
            setAll(!all);
          }}
          className="hov flex w-full items-center gap-1.5 border-0 border-t border-line bg-transparent px-4 py-2 text-left text-secondary text-ink-3 mobile:min-h-10"
        >
          <Icon name={all ? 'chevron-up' : 'chevron-down'} size={12} />
          {all ? 'Show less' : `Show all ${lines} lines`}
        </button>
      )}
    </>
  );
}

/**
 * The files a call touches, as the head rows of its block (the "Wrote
 * r5.md" form): file icon, full path (with the line it reported), lines
 * written.
 *
 * @param props - The call.
 * @returns The rows, or nothing when no path is known.
 */
function FileRows({ call }: { call: ToolCallItem }) {
  const paths = touchedPaths(call);
  if (paths.length === 0) return null;
  return (
    <ul className="m-0 list-none border-b border-line p-0">
      {paths.map((path) => {
        const counts = lineCounts({ files: call.files.filter((file) => file.path === path) });
        const line = call.paths.find((entry) => entry.path === path)?.line ?? null;
        const where = line === null ? path : `${path}:${line}`;
        return (
          <li
            key={path}
            title={where}
            className="mono flex min-h-[34px] items-center gap-2 px-4 text-code text-ink-3 [&+&]:border-t [&+&]:border-line"
          >
            <Icon name={KIND_ICONS[call.toolKind]} size={13} className="flex-none" />
            <span className="clip min-w-0">{where}</span>
            {counts !== null && (
              <LineCounts added={counts.added} removed={counts.removed} className="ml-auto" />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The expanded block of a tool call: the files it touches (file kinds), its
 * command or input (left out when it only names the files above), its
 * output (cut when long), and a footer with the exit code, the duration and
 * the link to a truncated output's full text.
 *
 * @param props - Session id and call.
 * @returns The block.
 */
export function CommandBlock({ sessionId, call }: { sessionId: string; call: ToolCallItem }) {
  const paths = touchedPaths(call);
  const fileHead = FILE_KINDS.has(call.toolKind) && paths.length > 0;
  // A read, move or delete whose input only names the files shown above leaves it out.
  const repeats = fileHead && call.toolKind !== 'edit' && inputRepeatsPaths(call.input, paths);
  const input = repeats ? '' : toolInputText(call);
  const duration = call.endedAt === null ? null : Date.parse(call.endedAt) - Date.parse(call.ts);
  const facts: { text: string; failed: boolean }[] = [];
  if (call.exitCode !== null)
    facts.push({ text: `Exit code ${call.exitCode}`, failed: call.exitCode !== 0 });
  if (duration !== null && duration >= 1000)
    facts.push({ text: formatDuration(duration), failed: false });
  const truncated = call.truncated && call.resultSeq !== null;

  return (
    <div className="overflow-hidden rounded-card border border-line bg-surface">
      {fileHead && <FileRows call={call} />}
      {input !== '' && (
        <pre aria-label={`${call.name} input`} className={cx(PART_CLASSES, 'text-ink')}>
          {input}
        </pre>
      )}
      {/* A file tool's empty output says nothing its file rows do not. */}
      {call.output !== null && !(fileHead && call.output === '') && (
        <OutputPart output={call.output} below={input !== ''} language={outputLanguage(call)} />
      )}
      {call.output === null && input === '' && !fileHead && (
        <p className="m-0 px-4 py-3 text-secondary text-ink-3">No input or output yet.</p>
      )}
      {(facts.length > 0 || truncated) && (
        <p className="num m-0 flex flex-wrap items-center gap-x-1.5 border-t border-line px-4 py-2.5 text-secondary text-ink-3">
          {facts.map((fact, index) => (
            <span key={fact.text} className={cx(fact.failed && 'text-red')}>
              {index > 0 && '· '}
              {fact.text}
            </span>
          ))}
          {truncated && (
            <>
              {facts.length > 0 && <span aria-hidden="true">·</span>}
              Output truncated.
              <a
                href={toolOutputPath(sessionId, call.resultSeq ?? 0)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline"
              >
                Open the full output
                <Icon name="external" size={12} />
              </a>
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** Props of {@link ToolCallLine}. */
export interface ToolCallLineProps {
  /** Session id, for the full-output link. */
  sessionId: string;
  /** The tool call. */
  call: ToolCallItem;
}

/**
 * A tool call as a collapsed line of SPEC.md "Chat blocks": kind icon (a
 * spinner while it runs), its label ("Ran sp", "Wrote r5.md +11"), "Failed"
 * in red; it expands to the command block. A failed call starts expanded.
 * The block is only rendered while expanded, so long sessions keep a small
 * DOM.
 *
 * @param props - Session id and call.
 * @returns The line and its block.
 */
export function ToolCallLine({ sessionId, call }: ToolCallLineProps) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = toggled ?? call.status === 'failed';
  const detailsId = useId();
  const counts = call.toolKind === 'edit' ? lineCounts(call) : null;
  const label = useBlockToolLabel(sessionId, call) ?? toolLabel(call);
  const icon =
    call.status === 'running' ? (
      <Spinner size={15} label="Running" />
    ) : (
      <Icon
        name={KIND_ICONS[call.toolKind]}
        size={15}
        className={call.status === 'failed' ? 'text-red' : undefined}
      />
    );
  const suffix = (
    <>
      {counts !== null && <LineCounts added={counts.added} removed={counts.removed} />}
      {call.status === 'failed' && <span className="flex-none font-medium text-red">Failed</span>}
      {call.status === 'interrupted' && <span className="flex-none">· no result</span>}
    </>
  );

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <CollapsedLine
        className="mobile:min-h-11"
        icon={icon}
        suffix={suffix}
        expanded={expanded}
        controlsId={detailsId}
        onToggle={() => {
          setToggled(!expanded);
        }}
      >
        <span title={`${call.name}: ${call.title}`}>{label}</span>
      </CollapsedLine>
      <div id={detailsId} hidden={!expanded}>
        {expanded && <CommandBlock sessionId={sessionId} call={call} />}
      </div>
    </div>
  );
}
