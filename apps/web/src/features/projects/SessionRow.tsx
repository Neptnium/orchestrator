import { sessionDisplayTitle, type SessionSummary } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useRef, type ReactNode } from 'react';
import { formatAge, formatDateTime, formatRelativeTime } from '../../lib/format';
import { errorMessage } from '../../lib/http';
import { focusWhenRendered } from '../../shell/focus-targets';
import { useShellLayout } from '../../shell/layout';
import { cx } from '../../ui/cx';
import { HoverCard, type HoverCardTriggerProps } from '../../ui/HoverCard';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Menu } from '../../ui/Menu';
import { sessionDisplayState } from './session-state';
import { SessionPreview } from './SessionPreview';
import { SessionStatusIcon } from './SessionStatusIcon';
import { useSessionUpdate } from './use-session-update';

/** Props of {@link SessionRow}. */
export interface SessionRowProps {
  /** The session. */
  session: SessionSummary;
  /** Current time, for the age label. */
  now: number;
  /** Indented 14px more, under a project row. */
  nested?: boolean;
  /** Has the pin and archive actions; false on a server without them. */
  editable?: boolean;
}

/**
 * Id of a row's pin button, to give it focus back after the row moved.
 *
 * @param sessionId - Session id.
 * @returns The element id.
 */
function pinButtonId(sessionId: string): string {
  return `session-pin-${sessionId}`;
}

/**
 * The first link of a list row next to `row`, where focus goes once the row
 * leaves the list (archived).
 *
 * @param row - The row about to leave.
 * @returns The next row's link, else the previous one's, else null.
 */
function neighbourLink(row: HTMLElement | null): HTMLElement | null {
  const sibling = row?.nextElementSibling ?? row?.previousElementSibling ?? null;
  return sibling?.querySelector<HTMLElement>('a[href]') ?? null;
}

/**
 * A session row of the sidebar (SPEC.md "Sidebar", session row): status
 * icon in the state's hue, title (shimmering while the agent works), time
 * since the last activity, a pin before it when pinned. On hover and focus
 * the time gives way to the pin and archive buttons, and a hover card
 * previews the session. Phones have no hover: a 40px actions menu at the
 * right of the row pins and archives instead.
 *
 * @param props - Session, current time and nesting.
 * @returns The list item.
 */
export function SessionRow({ session, now, nested = false, editable = true }: SessionRowProps) {
  const { isMobile } = useShellLayout();
  const update = useSessionUpdate(session.id);
  const rowRef = useRef<HTMLLIElement>(null);
  const title = sessionDisplayTitle(session);
  const state = sessionDisplayState(session);
  const lastActivity = session.lastActivityAt ?? session.updatedAt;
  const pinned = session.pinnedAt !== null;
  const pinId = pinButtonId(session.id);

  const togglePin = (): void => {
    if (update.isPending) return;
    const hadFocus = document.activeElement?.id === pinId;
    update.mutate(
      { pinned: !pinned },
      {
        onSuccess: () => {
          // Pinning moves the row: keep focus on its button.
          if (hadFocus) focusWhenRendered(pinId);
        },
      },
    );
  };

  const archive = (): void => {
    if (update.isPending) return;
    const next = neighbourLink(rowRef.current);
    // Not `mutate(…, { onSuccess })`: the row unmounts as soon as the answer
    // is applied, and per-call callbacks do not run for an unmounted row.
    update.mutateAsync({ archived: true }).then(
      () => {
        requestAnimationFrame(() => {
          next?.focus();
        });
      },
      () => undefined, // Shown by the row's alert (`update.error`).
    );
  };

  const link = (trigger?: HoverCardTriggerProps): ReactNode => (
    <Link
      {...trigger}
      to="/sessions/$sessionId"
      params={{ sessionId: session.id }}
      className={cx(
        'flex min-w-0 items-center gap-2.5 rounded-nav text-ui text-ink-2 transition-colors motion-reduce:transition-none',
        // Phones: the actions menu button sits at the right; desktop: the hover buttons replace the time.
        isMobile ? 'h-11' : 'h-8 group-hover/row:bg-hover group-hover/row:text-ink',
        !editable && 'pr-2.5',
        editable &&
          (isMobile
            ? 'pr-12'
            : 'pr-2.5 group-focus-within/row:pr-[60px] group-hover/row:pr-[60px]'),
        nested ? 'pl-6' : 'pl-2.5',
      )}
      activeProps={{ className: 'bg-selected text-ink' }}
    >
      <SessionStatusIcon state={state} />
      <span className="clip min-w-0 flex-1">
        {session.activity === 'working' ? <span className="shimmer">{title}</span> : title}
      </span>
      <span className="sr-only">
        , {state.label}
        {pinned ? ', pinned' : ''}, last activity {formatRelativeTime(lastActivity, now)}
      </span>
      <span
        className={cx(
          'flex flex-none items-center gap-1.5 text-ink-3',
          editable && !isMobile && 'group-focus-within/row:hidden group-hover/row:hidden',
        )}
      >
        {pinned && <Icon name="pin" size={12} />}
        <time
          aria-hidden="true"
          dateTime={lastActivity}
          title={formatDateTime(lastActivity)}
          className="num text-meta"
        >
          {formatAge(lastActivity, now)}
        </time>
      </span>
    </Link>
  );

  return (
    <li ref={rowRef} className="group/row relative">
      {isMobile ? (
        link()
      ) : (
        <HoverCard placement="right-start" content={<SessionPreview session={session} now={now} />}>
          {(trigger) => link(trigger)}
        </HoverCard>
      )}
      {!editable ? null : isMobile ? (
        <div className="absolute top-0 right-0.5 flex h-11 items-center">
          <Menu
            label={`${title} actions`}
            items={[
              { value: 'pin', label: pinned ? 'Unpin' : 'Pin', leading: <Icon name="pin" /> },
              { value: 'archive', label: 'Archive', leading: <Icon name="archive" /> },
            ]}
            placement="bottom-end"
            className="min-w-[180px]"
            onSelect={(action) => {
              if (action === 'pin') togglePin();
              else archive();
            }}
            renderTrigger={(props) => (
              <IconButton
                {...props}
                icon="more-vertical"
                label={`${title} actions`}
                muted
                className="size-10!"
              />
            )}
          />
        </div>
      ) : (
        <div className="absolute top-0 right-1 flex h-8 items-center gap-0.5 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100">
          <IconButton
            id={pinId}
            icon="pin"
            label={pinned ? `Unpin ${title}` : `Pin ${title}`}
            size={24}
            iconSize={14}
            muted
            aria-busy={update.isPending || undefined}
            onClick={togglePin}
          />
          <IconButton
            icon="archive"
            label={`Archive ${title}`}
            size={24}
            iconSize={14}
            muted
            aria-busy={update.isPending || undefined}
            onClick={archive}
          />
        </div>
      )}
      {update.isError && (
        <p
          role="alert"
          className={cx('m-0 pt-0.5 pb-1 text-meta text-red', nested ? 'pl-6' : 'pl-2.5')}
        >
          Could not update the session: {errorMessage(update.error)}
        </p>
      )}
    </li>
  );
}
