import { useSessionAccess } from '../../../../lib/session-access';
import { browserUrlHost, browserUrlLabel, type BrowserCommand } from '@app/protocol';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useShellLayout } from '../../../../shell/layout';
import type { SidePanelTabProps, SidePanelToolbarProps } from '../../../../shell/extensions';
import { Button } from '../../../../ui/Button';
import { cx } from '../../../../ui/cx';
import { Icon, type IconName } from '../../../../ui/Icon';
import { IconButton } from '../../../../ui/IconButton';
import { Spinner } from '../../../../ui/Spinner';
import { StatusDot } from '../../../../ui/StatusDot';
import { browserNavigation, sendBrowserCommand, type BrowserCommandFailure } from './api';
import { useBrowserPageVisible, useBrowserPanelState } from './state';
import { watchBrowser, type BrowserViewerState } from './viewer';

const NAVIGATION_BUTTONS = [
  { op: 'back', label: 'Back', icon: 'arrow-left' },
  { op: 'forward', label: 'Forward', icon: 'arrow-right' },
  { op: 'reload', label: 'Reload', icon: 'refresh' },
] as const satisfies readonly { op: BrowserCommand['op']; label: string; icon: IconName }[];

const ENDED = 'Session ended. The last frame was not kept.';
const DISCONNECTED = 'Runner disconnected.';
const INSTANCE_UNAVAILABLE = 'This server instance cannot serve the live browser.';
const UNSUPPORTED = 'This runner does not support the live browser.';

function addressSlotId(sessionId: string): string {
  return `browser-address-${sessionId}`;
}

/**
 * Reserves the shell's address bar slot. The panel portals its form here so
 * both placements share one command lifecycle with the navigation buttons.
 *
 * @param props - Session and toolbar placement.
 * @returns The address form's container.
 */
export function BrowserAddressSlot({ sessionId, placement }: SidePanelToolbarProps) {
  return (
    <div
      id={addressSlotId(sessionId)}
      className={placement === 'top-bar' ? 'w-[clamp(120px,24.5vw,352px)]' : 'w-full'}
    />
  );
}

/**
 * Shows the live sandbox browser and its navigation controls while selected.
 *
 * @param props - Session whose browser the tab follows.
 * @returns The navigation bar, viewport and browser status.
 */
export function BrowserPanel({ sessionId }: SidePanelTabProps) {
  const { browser, lastUrl, ended, runnerDisconnected } = useBrowserPanelState(sessionId);
  const { panelInline } = useShellLayout();
  const visible = useBrowserPageVisible();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [addressSlot, setAddressSlot] = useState<HTMLElement | null>(null);
  const [viewer, setViewer] = useState<BrowserViewerState>({ kind: 'connecting' });
  const [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
  const [addressFocused, setAddressFocused] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const commandInFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [commandError, setCommandError] = useState<BrowserCommandFailure | null>(null);
  const noticeId = useId();
  const commandErrorId = useId();

  useLayoutEffect(() => {
    setAddressSlot(
      canvasRef.current?.ownerDocument.getElementById(addressSlotId(sessionId)) ?? null,
    );
  }, [sessionId, panelInline]);

  const commandEnded = commandError?.code === 'session_closed';
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!visible || ended || commandEnded || canvas === null) return;
    return watchBrowser(sessionId, canvas, browser.open, setViewer);
  }, [sessionId, visible, ended, commandEnded, browser.open, retry]);

  const viewerError = viewer.kind === 'error' ? viewer : null;
  const sessionEnded = ended || commandEnded || viewerError?.code === 'session_closed';
  const picture =
    visible && !sessionEnded && browser.open && viewer.kind === 'live' ? viewer.picture : null;
  const title = browser.title || picture?.title || '';
  const currentUrl = browser.url ?? picture?.url ?? '';
  const host = browserUrlHost(currentUrl);
  const viewerReady = viewer.kind === 'ready' || picture !== null;
  const agentBrowsing = browser.agentBrowsing && !sessionEnded;

  let blocked: string | null = null;
  if (sessionEnded) blocked = ENDED;
  else if (viewerError?.code === 'unsupported' || commandError?.code === 'unsupported') {
    blocked = UNSUPPORTED;
  } else if (commandError?.code === 'not_configured') {
    blocked = commandError.message;
  } else if (viewerError?.code === 'runner_unavailable') {
    blocked = runnerDisconnected ? DISCONNECTED : INSTANCE_UNAVAILABLE;
  } else if (runnerDisconnected && !viewerReady) {
    blocked = DISCONNECTED;
  }
  const accessReason = useSessionAccess()('session.browser.control');
  const controlReason =
    accessReason ?? blocked ?? (pending ? 'A browser command is running.' : null);

  let notice: string;
  if (sessionEnded) notice = ENDED;
  else if (!visible) notice = 'Browser viewer paused.';
  else if (viewerError?.code === 'too_many_viewers') notice = 'Browser viewer limit reached.';
  else if (viewerError !== null) notice = blocked ?? viewerError.message;
  else if (blocked !== null) notice = blocked;
  else if (picture !== null)
    notice = agentBrowsing ? 'Agent is browsing · following clicks' : 'Live';
  else if (!browser.open && viewerReady) notice = 'No browser open yet.';
  else notice = 'Connecting to the browser…';

  const canRetry =
    visible &&
    !sessionEnded &&
    viewerError !== null &&
    !viewerError.retrying &&
    viewerError.code !== 'unsupported';

  async function send(command: BrowserCommand): Promise<void> {
    if (accessReason !== null || blocked !== null || commandInFlight.current) return;
    commandInFlight.current = true;
    setPending(true);
    setCommandError(null);
    const failure = await sendBrowserCommand(sessionId, command);
    commandInFlight.current = false;
    setCommandError(failure);
    setPending(false);
    if (failure === null && command.op === 'navigate') setDraft(null);
  }

  const address = (
    <form
      aria-label="Browser navigation"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (controlReason !== null) return;
        const command = browserNavigation(draft ?? currentUrl);
        if (typeof command === 'string') setValidationError(command);
        else {
          setValidationError(null);
          void send(command);
        }
      }}
      className="relative min-w-0"
    >
      <div
        className={cx(
          'flex h-[34px] items-center gap-2 rounded-[9px] border bg-surface px-2.5 text-ink-3 mobile:h-10',
          validationError === null ? 'border-line' : 'border-red',
        )}
      >
        <Icon name="globe" size={15} />
        <input
          type="text"
          inputMode="url"
          enterKeyHint="go"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-label="Search or enter a URL"
          aria-invalid={validationError === null ? undefined : true}
          aria-describedby={
            validationError !== null || commandError !== null
              ? commandErrorId
              : blocked === null
                ? undefined
                : noticeId
          }
          placeholder="Search or enter a URL"
          title={blocked ?? (currentUrl || undefined)}
          value={draft ?? (addressFocused ? currentUrl : browserUrlLabel(currentUrl))}
          disabled={accessReason !== null || blocked !== null}
          readOnly={pending}
          onFocus={() => {
            setAddressFocused(true);
          }}
          onBlur={() => {
            setAddressFocused(false);
          }}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setValidationError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && (draft !== null || validationError !== null)) {
              event.preventDefault();
              event.stopPropagation();
              setDraft(null);
              setValidationError(null);
            }
          }}
          className="mono min-w-0 flex-1 truncate rounded-sm border-0 bg-transparent text-secondary text-ink placeholder:text-ink-3 disabled:text-ink-4 mobile:text-[16px]"
        />
      </div>
    </form>
  );

  const viewport = picture?.viewport ?? browser.viewport;
  const ratio = viewport === null ? 16 / 10 : viewport.width / viewport.height;
  const statusText = validationError ?? commandError?.message ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {addressSlot === null ? address : createPortal(address, addressSlot)}
      <div className="flex h-12 flex-none items-center gap-0.5 px-2.5">
        {NAVIGATION_BUTTONS.map(({ op, label, icon }) => {
          const unavailable =
            controlReason ??
            (!browser.open
              ? 'No browser is open.'
              : op === 'back' && !browser.canGoBack
                ? 'No previous page.'
                : op === 'forward' && !browser.canGoForward
                  ? 'No next page.'
                  : null);
          return (
            <IconButton
              key={op}
              icon={icon}
              label={label}
              aria-disabled={unavailable !== null}
              aria-description={unavailable ?? undefined}
              title={unavailable ?? label}
              className="size-8 aria-disabled:text-ink-4 mobile:size-10"
              onClick={() => {
                if (unavailable === null) void send({ op });
              }}
            />
          );
        })}
        {title !== '' && (
          <span className="clip min-w-0 px-2 text-secondary text-ink-2" title={title}>
            {title}
          </span>
        )}
      </div>
      {statusText !== null && (
        <p
          id={commandErrorId}
          role="alert"
          className="m-0 px-4 pb-2 text-secondary break-words text-red"
        >
          {statusText}
        </p>
      )}
      <div className="mx-3 mb-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-line">
        <div className="@container-size relative flex min-h-0 flex-1 justify-center overflow-hidden bg-ground">
          <div
            className={cx('flex-none self-start', picture === null && 'invisible')}
            style={{ aspectRatio: ratio, width: `min(100%, calc(100cqh * ${ratio}))` }}
          >
            <canvas
              ref={canvasRef}
              role="img"
              aria-label={picture?.title || 'Live sandbox browser'}
              aria-hidden={picture === null}
              className="block h-full w-full"
            />
          </div>
          {picture === null && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 overflow-auto px-4 text-center text-secondary text-ink-3">
              {notice.startsWith('Connecting') ? <Spinner /> : <Icon name="globe" size={20} />}
              <p id={noticeId} role="status" className="m-0">
                {notice}
              </p>
              {!browser.open && !sessionEnded && lastUrl !== null && (
                <p className="clip mono m-0 max-w-full" title={lastUrl}>
                  {browserUrlLabel(lastUrl)}
                </p>
              )}
              {viewerError?.retrying === true && visible && !sessionEnded && (
                <p className="m-0 text-meta">Retrying automatically.</p>
              )}
              {canRetry && (
                <Button
                  onClick={() => {
                    setRetry((count) => count + 1);
                  }}
                  className="mobile:h-10"
                >
                  Retry
                </Button>
              )}
            </div>
          )}
        </div>
        {(picture !== null || agentBrowsing) && (
          <div className="flex h-[30px] flex-none items-center gap-2 border-t border-line bg-surface px-3 text-meta text-ink-3">
            <StatusDot tone={agentBrowsing ? 'blue' : 'green'} size={6} />
            <span
              id={picture === null ? undefined : noticeId}
              role="status"
              className="clip min-w-0"
              title={agentBrowsing ? 'Agent is browsing' : notice}
            >
              {agentBrowsing ? 'Agent is browsing · following clicks' : notice}
            </span>
            {host !== null && (
              <span className="clip mono ml-auto min-w-0" title={currentUrl}>
                {host}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
