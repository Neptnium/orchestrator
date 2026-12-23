import {
  isTerminalSessionStatus,
  parentWorkspacePath,
  type SessionDetail,
  type WorkspaceFile,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useSessionAccess } from '../../../lib/session-access';
import { useShellLayout } from '../../../shell/layout';
import { cx } from '../../../ui/cx';
import { IconButton } from '../../../ui/IconButton';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { TONE_TEXT_CLASS } from '../../../ui/tone';
import { Tooltip } from '../../../ui/Tooltip';
import { workspaceErrorCode } from '../panels/files/api';
import { FileContent, GONE_CODES, type LineTarget } from '../panels/files/FileContent';
import { formatBytes, gitMark } from '../panels/files/file-kinds';
import { useFilesView } from '../panels/files/files-view';
import { PanelMessage } from '../panels/files/PanelMessage';
import { workspaceFileQuery } from '../panels/files/queries';
import { FILES_TAB_ID } from '../panels/files/use-open-in-files';
import { describeWorkspaceError } from '../panels/files/workspace-errors';
import { Markdown } from '../markdown/Markdown';
import type { DocumentRef } from './document-ref';

/** Props of {@link FileDocument}. */
export interface FileDocumentProps {
  /** Session id. */
  sessionId: string;
  /** The session, once loaded. */
  session: SessionDetail | undefined;
  /** The file, and the line to show. */
  doc: Extract<DocumentRef, { kind: 'file' }>;
}

/** Files shown rendered by default, with a toggle to their source. */
type Rendering = 'markdown' | 'svg' | null;

/**
 * How a file can be shown besides its source.
 *
 * @param name - File name.
 * @param file - What was read.
 * @returns Markdown or SVG for a complete text file of that kind, else null.
 */
function renderingOf(name: string, file: WorkspaceFile | undefined): Rendering {
  if (file?.content == null || file.content === '' || file.truncated) return null;
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (['md', 'markdown', 'mdx'].includes(extension)) return 'markdown';
  return extension === 'svg' ? 'svg' : null;
}

/**
 * Saves text as a file through the browser.
 *
 * @param name - File name.
 * @param text - Content.
 */
function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * A toolbar button with its tooltip.
 *
 * @param props - The button's icon, label, state and action.
 * @returns The button.
 */
function ToolbarButton({
  icon,
  label,
  disabled,
  onClick,
}: {
  icon: 'copy' | 'check' | 'arrow-down' | 'review';
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip content={label} placement="bottom-end">
      {(tooltip) => (
        <IconButton
          {...tooltip}
          icon={icon}
          label={label}
          size={28}
          disabled={disabled}
          onClick={onClick}
          className="mobile:size-10"
        />
      )}
    </Tooltip>
  );
}

/**
 * A workspace file in the center pane (agent-orchestrator's file tab): a
 * header with its path, git mark and size and the actions (copy the path,
 * download, open its diff in review, rendered or source view for Markdown
 * and SVG), then the content across the pane's width, highlighted, with
 * line numbers. Loading, a deleted file, a workspace error, an ended
 * session and a binary file each have their own state.
 *
 * @param props - See {@link FileDocumentProps}.
 * @returns The view.
 */
export function FileDocument({ sessionId, session, doc }: FileDocumentProps) {
  const { path } = doc;
  const access = useSessionAccess();
  const ended = session !== undefined && isTerminalSessionStatus(session.status);
  // Known once the session is: a reader without workspace access sees why, not a spinner.
  const denied = session === undefined ? null : access('session.workspace.read');
  const readable = session !== undefined && !ended && denied === null;
  const sandboxStatus = session?.sandbox?.status;
  const {
    data: lastRead,
    error,
    isPending,
    refetch,
  } = useQuery({
    ...workspaceFileQuery(sessionId, path, readable),
    refetchOnMount:
      sandboxStatus === 'sleeping' ||
      sandboxStatus === 'idle_stopping' ||
      sandboxStatus === 'wake_failed'
        ? 'always'
        : true,
  });
  const [, files] = useFilesView(sessionId);
  const { panelInline, setPanelOpen, setPanelTab, setSheetOpen } = useShellLayout();
  const [copied, setCopied] = useState(false);
  // Null until the reader picks: a line link opens on the source, other links on the preview.
  const [choice, setChoice] = useState<'preview' | 'source' | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => {
      setCopied(false);
    }, 1500);
    return () => {
      clearTimeout(timer);
    };
  }, [copied]);
  // A new object for each requested line, so the same line scrolls again.
  const lineTarget = useMemo<LineTarget>(
    () => (doc.line === undefined ? null : { line: doc.line }),
    [doc.line],
  );

  const gone = error !== null && GONE_CODES.has(workspaceErrorCode(error));
  // Content read before access was withdrawn is not shown again.
  const file = gone || denied !== null ? undefined : lastRead;
  const name = path.slice(path.lastIndexOf('/') + 1);
  const folder = parentWorkspacePath(path) ?? '';
  const mark = gitMark(file?.git ?? null);
  const rendering = renderingOf(name, file);
  const shownAs = choice ?? (lineTarget === null ? 'preview' : 'source');
  const rendered = rendering !== null && shownAs === 'preview';
  const text = file?.kind === 'text' ? file.content : null;

  let body;
  if (denied !== null) {
    body = <PanelMessage icon="lock" title="You cannot read this workspace" description={denied} />;
  } else if (ended) {
    body = (
      <PanelMessage
        icon="folder"
        title="Session ended"
        description="Its runner stopped with it, so the workspace can no longer be read."
      />
    );
  } else if (file !== undefined) {
    if (rendered && rendering === 'markdown' && text !== null) {
      body = (
        <div className="min-h-0 flex-1 overflow-y-auto px-7 py-6 mobile:px-4">
          <div className="mx-auto w-full max-w-chat">
            <Markdown text={text} layout="document" breaks={false} />
          </div>
        </div>
      );
    } else if (rendered && rendering === 'svg' && text !== null) {
      body = (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-code-bg p-6">
          {/* An <img> never runs the SVG's scripts. */}
          <img
            alt={name}
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`}
            className="max-h-full max-w-full"
          />
        </div>
      );
    } else {
      body = <FileContent file={file} name={name} lineTarget={lineTarget} />;
    }
  } else if (error !== null) {
    const problem = describeWorkspaceError(error, 'file');
    body = (
      <PanelMessage
        alert
        icon="file"
        title={problem.title}
        description={problem.description}
        onRetry={
          problem.retry
            ? () => {
                void refetch();
              }
            : undefined
        }
      />
    );
  } else if (isPending && readable) body = <PanelMessage busy title="Loading the file…" />;
  else body = <PanelMessage busy title="Loading the session…" />;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-14 flex-none items-center gap-3 border-b border-line px-5 py-2 mobile:px-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="m-0 clip min-w-0 text-ui font-medium text-ink" title={path}>
              {name}
            </h2>
            {mark !== null && denied === null && (
              <span
                title={mark.label}
                className={cx('mono flex-none text-meta font-medium', TONE_TEXT_CLASS[mark.tone])}
              >
                {mark.letter}
                <span className="sr-only"> ({mark.label.toLowerCase()})</span>
              </span>
            )}
          </div>
          <p className="m-0 flex min-w-0 items-center gap-1.5 text-meta text-ink-3">
            <span className="mono clip min-w-0" title={folder === '' ? undefined : folder}>
              {folder === '' ? 'Workspace root' : folder}
            </span>
            {file !== undefined && (
              <>
                <span aria-hidden="true">·</span>
                <span className="num flex-none">{formatBytes(file.size)}</span>
              </>
            )}
          </p>
        </div>
        {rendering !== null && (
          <SegmentedControl
            label="File view"
            value={shownAs}
            options={[
              { value: 'preview', label: 'Preview' },
              { value: 'source', label: 'Source' },
            ]}
            onChange={setChoice}
          />
        )}
        <div className="flex flex-none items-center gap-1">
          <ToolbarButton
            icon={copied ? 'check' : 'copy'}
            label={copied ? 'Path copied' : 'Copy path'}
            onClick={() => {
              void navigator.clipboard.writeText(path).then(() => {
                setCopied(true);
              });
            }}
          />
          <ToolbarButton
            icon="arrow-down"
            label={file?.truncated === true ? 'Download the loaded part' : 'Download'}
            disabled={text === null}
            onClick={() => {
              if (text !== null) download(name, text);
            }}
          />
          {mark !== null && denied === null && (
            <ToolbarButton
              icon="review"
              label="Open in review diff"
              onClick={() => {
                files.openInReview(path);
                setPanelTab(FILES_TAB_ID);
                if (panelInline) setPanelOpen(true);
                else setSheetOpen(true);
              }}
            />
          )}
        </div>
        <span aria-live="polite" className="sr-only">
          {copied ? 'Path copied' : ''}
        </span>
      </header>
      {body}
    </div>
  );
}
