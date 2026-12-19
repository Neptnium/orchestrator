import type { SessionSummary } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useRef, type ReactNode } from 'react';
import { formatAge, formatDateTime, formatRelativeTime } from '../../lib/format';
import { errorMessage } from '../../lib/http';
import { useShellLayout } from '../../shell/layout';
import { cx } from '../../ui/cx';
import { HoverCard, type HoverCardTriggerProps } from '../../ui/HoverCard';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Menu, type MenuItem } from '../../ui/Menu';
import { useSessionTitleEditor } from '../session/use-session-actions';
import { sessionDisplayState } from './session-state';
import { SessionPreview } from './SessionPreview';
import { SessionStatusIcon } from './SessionStatusIcon';
import { usePinRow } from './use-sidebar';
import { useSessionUpdate } from './use-session-update';

/** Props of {@link SessionRow}. */
export interface SessionRowProps {
  /** The session. */
  session: SessionSummary;
  /** Current time, for the age label. */
  now: number;
  /** Indented 14px more, under a project row. */
  nested?: boolean;
  /** Can archive the session. Pinning needs only read access. */
  editable?: boolean;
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
 * since the last activity or a pin mark. Hover and focus reveal the actions
 * menu and the archive shortcut. Phones have a persistent 40px menu trigger.
 *
 * @param props - Session, current time and nesting.
 * @returns The list item.
 */
export function SessionRow({ session, now, nested = false, editable = true }: SessionRowProps) {
  const { isMobile } = useShellLayout();
  const update = useSessionUpdate(session.id);
  const rowRef = useRef<HTMLLIElement>(null);
  const rename = useSessionTitleEditor(
    session,
    () => rowRef.current?.querySelector<HTMLElement>('button[aria-haspopup="menu"]') ?? null,
  );
  const { title } = rename;
  const state = sessionDisplayState(session);
  const lastActivity = session.lastActivityAt ?? session.updatedAt;
  const pin = usePinRow({ kind: 'session', session });
  const pinned = pin.pinned;
  const items: MenuItem<string>[] = [];
  if (pin.available) {
    items.push({
      value: 'pin',
      label: pinned ? 'Unpin session' : 'Pin session',
      leading: <Icon name="pin" />,
      disabled: pin.updating,
    });
    if (pin.canMoveUp || pin.canMoveDown) {
      items.push(
        {
          value: 'move-up',
          label: 'Move up',
          leading: <Icon name="arrow-up" />,
          disabled: pin.updating || !pin.canMoveUp,
        },
        {
          value: 'move-down',
          label: 'Move down',
          leading: <Icon name="arrow-down" />,
          disabled: pin.updating || !pin.canMoveDown,
        },
      );
    }
  }
  if (rename.allowed && (editable || session.canWrite !== undefined)) {
    items.push({ value: 'rename', label: 'Rename', disabled: rename.pending });
  }
  if (editable)
    items.push({ value: 'archive', label: 'Archive', leading: <Icon name="archive" /> });
  const hasMenu = items.length > 0;
  const hasActions = hasMenu || editable;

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
      {...pin.drag}
      to="/sessions/$sessionId"
      params={{ sessionId: session.id }}
      className={cx(
        'flex min-w-0 items-center gap-2.5 rounded-nav text-ui text-ink-2 transition-colors motion-reduce:transition-none',
        // Phones: the actions menu button sits at the right; desktop: the hover buttons replace the time.
        isMobile ? 'h-11' : 'h-8 group-hover/row:bg-hover group-hover/row:text-ink',
        !hasActions && 'pr-2.5',
        hasActions &&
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
          hasActions && !isMobile && 'group-focus-within/row:hidden group-hover/row:hidden',
        )}
      >
        {pinned ? (
          <Icon name="pin" size={12} />
        ) : (
          <time
            aria-hidden="true"
            dateTime={lastActivity}
            title={formatDateTime(lastActivity)}
            className="num text-meta"
          >
            {formatAge(lastActivity, now)}
          </time>
        )}
      </span>
    </Link>
  );

  return (
    <li ref={rowRef} className="group/row relative">
      {rename.input !== null ? (
        <div
          className={cx(
            'flex min-w-0 items-center gap-2.5 rounded-nav bg-selected pr-2.5',
            isMobile ? 'h-11' : 'h-8',
            nested ? 'pl-6' : 'pl-2.5',
          )}
        >
          <SessionStatusIcon state={state} />
          <input
            {...rename.input}
            className="h-full min-w-0 flex-1 rounded-nav border-0 bg-transparent p-0 text-ui text-ink mobile:text-base"
          />
          {pinned && <Icon name="pin" size={12} className="text-ink-3" />}
        </div>
      ) : isMobile ? (
        link()
      ) : (
        <HoverCard placement="right-start" content={<SessionPreview session={session} now={now} />}>
          {(trigger) => link(trigger)}
        </HoverCard>
      )}
      {hasActions && rename.input === null && (
        <div
          className={cx(
            'absolute top-0 right-0.5 flex items-center',
            isMobile
              ? 'h-11'
              : 'h-8 gap-0.5 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100',
          )}
        >
          {hasMenu && (
            <Menu
              label={`${title} actions`}
              items={items}
              placement="bottom-end"
              className="min-w-[180px]"
              onSelect={(action) => {
                if (action === 'rename') rename.begin();
                else if (action === 'pin') pin.toggle();
                else if (action === 'move-up') pin.moveUp();
                else if (action === 'move-down') pin.moveDown();
                else archive();
              }}
              renderTrigger={(props) => (
                <IconButton
                  {...props}
                  icon="more-vertical"
                  label={`${title} actions`}
                  muted
                  size={24}
                  iconSize={14}
                  className="mobile:size-10!"
                />
              )}
            />
          )}
          {editable && !isMobile && (
            <IconButton
              icon="archive"
              label={`Archive ${title}`}
              size={24}
              iconSize={14}
              muted
              aria-busy={update.isPending || undefined}
              onClick={archive}
            />
          )}
        </div>
      )}
      {rename.error !== null && (
        <p
          role="alert"
          className={cx('m-0 pt-0.5 pb-1 text-meta text-red', nested ? 'pl-6' : 'pl-2.5')}
        >
          Could not rename session: {errorMessage(rename.error)}
        </p>
      )}
      {pin.error !== null && (
        <p
          role="alert"
          className={cx('m-0 pt-0.5 pb-1 text-meta text-red', nested ? 'pl-6' : 'pl-2.5')}
        >
          Could not update pin: {errorMessage(pin.error)}
        </p>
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
