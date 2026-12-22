import { NOTIFICATION_TYPE_TONES, notificationTarget, type Notification } from '@app/protocol';
import { Link, useRouter } from '@tanstack/react-router';
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { formatAge } from '../../lib/format';
import { useNow } from '../../lib/use-now';
import { Button } from '../../ui/Button';
import { CountBadge } from '../../ui/CountBadge';
import { cx } from '../../ui/cx';
import { Icon, type IconName } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Spinner } from '../../ui/Spinner';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { groupNotifications, type NotificationGroup } from './fold';
import { PushSettings } from './PushSettings';
import { useNotifications } from './store';

const icons = {
  needs_input: 'message',
  worker_finished: 'double-check',
  review_completed: 'double-check',
  ci_failed: 'circle-x',
  pr_opened: 'pull-request',
  budget_threshold: 'bell',
  resource_requested: 'bell',
  session_transferred: 'arrow-right',
  session_handoff_requested: 'arrow-right',
  kill_switch: 'circle-x',
  merge_requested: 'pull-request',
  merge_request_declined: 'circle-x',
  merge_request_merged: 'pull-request',
  usage_forecast: 'bell',
  usage_spike: 'bell',
  action_blocked: 'shield',
} satisfies Record<Notification['type'], IconName>;

const tone = {
  attention: 'orange',
  success: 'green',
  fixing: 'pink',
  progress: 'blue',
  danger: 'red',
  neutral: 'idle',
} as const;

/**
 * Move focus through the available rows, from the list itself or a row.
 *
 * @param event - Keyboard event bubbling through the list.
 */
function focusRow(event: KeyboardEvent<HTMLElement>): void {
  if (
    event.key !== 'ArrowDown' &&
    event.key !== 'ArrowUp' &&
    event.key !== 'Home' &&
    event.key !== 'End'
  )
    return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-notification-row]')];
  if (rows.length === 0) return;
  const index = rows.findIndex((row) => row === event.target || row.contains(event.target as Node));
  if (index === -1 && event.target !== event.currentTarget) return;
  event.preventDefault();
  const last = rows.length - 1;
  let next: number;
  switch (event.key) {
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = last;
      break;
    case 'ArrowUp':
      next = index <= 0 ? last : index - 1;
      break;
    default:
      next = index >= last ? 0 : index + 1;
  }
  rows[next]?.focus();
}

/**
 * Draw one notification using the protocol's link target. A separate
 * disclosure expands any clipped text without selecting the notification.
 *
 * @param props - Notification, relative clock and selection action.
 * @returns A session link, provider link or read action.
 */
function NotificationRow({
  notification,
  now,
  onSelect,
}: {
  notification: Notification;
  now: number;
  onSelect: () => void;
}) {
  const target = notificationTarget(notification);
  const router = useRouter();
  const unread = notification.readAt === null;
  const age = formatAge(notification.createdAt, now);
  const rowId = useId();
  const row = useRef<HTMLAnchorElement | HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);

  useLayoutEffect(() => {
    const element = row.current;
    if (expanded || element === null) return;
    const text = [...element.querySelectorAll<HTMLElement>('[data-notification-text]')];
    const measure = (): void => {
      setClipped(
        text.some(
          (part) => part.scrollHeight > part.clientHeight || part.scrollWidth > part.clientWidth,
        ),
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const part of text) observer.observe(part);
    return () => {
      observer.disconnect();
    };
  }, [expanded, notification.title, notification.description, notification.context]);

  const attributes = {
    id: rowId,
    'data-notification-row': notification.id,
    className: cx(
      'hov grid w-full grid-cols-[22px_minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-0 bg-transparent px-[18px] py-3.5 text-left text-ink! no-underline! focus-visible:outline-offset-[-2px]',
    ),
    onClick: onSelect,
  };
  const content = (
    <>
      <span
        className={cx(
          'row-span-3 pt-0.5',
          TONE_TEXT_CLASS[tone[NOTIFICATION_TYPE_TONES[notification.type]]],
        )}
      >
        <Icon name={icons[notification.type]} size={18} />
      </span>
      <span className="flex min-w-0 items-start gap-1.5 text-[15px]/[22px] font-medium">
        <span
          data-notification-text
          className={cx('min-w-0 [overflow-wrap:anywhere]', !expanded && 'line-clamp-2')}
          title={notification.title}
        >
          {notification.title}
        </span>
        {unread && <span className="v2-sr-only">Unread.</span>}
        {target.kind === 'pull_request' && (
          <>
            <Icon name="external" size={14} className="shrink-0 text-ink-3" />
            <span className="v2-sr-only">Opens in a new tab.</span>
          </>
        )}
      </span>
      <time
        dateTime={notification.createdAt}
        className="num text-[13px]/[22px] whitespace-nowrap text-ink-3"
      >
        {age === 'now' ? 'now' : `${age} ago`}
      </time>
      <span
        data-notification-text
        className={cx(
          'col-span-2 text-ui text-ink-3 [overflow-wrap:anywhere]',
          !expanded && 'line-clamp-3',
        )}
        title={notification.description}
      >
        {notification.description}
      </span>
      {notification.context !== null && (
        <span
          data-notification-text
          className={cx(
            'col-span-2 text-secondary text-ink-3 [overflow-wrap:anywhere]',
            !expanded && 'clip',
          )}
          title={notification.context}
        >
          {notification.context}
        </span>
      )}
    </>
  );
  const setRow = (element: HTMLAnchorElement | HTMLButtonElement | null): void => {
    row.current = element;
  };
  return (
    <li className={cx('border-b border-line', unread && 'bg-badge/50')}>
      {target.kind === 'session' ? (
        <Link
          ref={setRow}
          {...attributes}
          to="/sessions/$sessionId"
          params={{ sessionId: target.sessionId }}
        >
          {content}
        </Link>
      ) : target.kind === 'app' ? (
        <a
          ref={setRow}
          {...attributes}
          href={target.path}
          onClick={(event) => {
            onSelect();
            // A plain click stays in the app; a modified one opens the page as the browser does.
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
            event.preventDefault();
            void router.navigate({ href: target.path });
          }}
        >
          {content}
        </a>
      ) : target.kind === 'pull_request' ? (
        <a ref={setRow} {...attributes} href={target.url} target="_blank" rel="noopener noreferrer">
          {content}
        </a>
      ) : (
        <button ref={setRow} type="button" {...attributes}>
          {content}
        </button>
      )}
      {(clipped || expanded) && (
        <Button
          touchTarget
          className="ml-[44px] mb-1"
          aria-expanded={expanded}
          aria-controls={rowId}
          onClick={() => {
            setExpanded(!expanded);
          }}
        >
          {expanded ? 'Show less' : 'Show full text'}
        </Button>
      )}
    </li>
  );
}

function SessionGroup({
  group,
  now,
  clearing,
  onRead,
  onReadGroup,
  onClearGroup,
}: {
  group: NotificationGroup;
  now: number;
  clearing: boolean;
  onRead: (notification: Notification) => void;
  onReadGroup: () => void;
  onClearGroup: () => void;
}) {
  const panel = useId();
  const [expanded, setExpanded] = useState(false);
  const { latest, rows, unreadCount, total } = group;
  const age = formatAge(latest.createdAt, now);
  const label = latest.context ?? latest.title;
  return (
    <li className="rounded-control bg-badge/50">
      <div className="flex items-center gap-1 pr-1.5">
        <button
          type="button"
          className="hov grid min-w-0 flex-1 grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2.5 rounded-control border-0 bg-transparent px-2.5 py-2 text-left text-ink focus-visible:outline-offset-[-2px]"
          data-notification-row={latest.id}
          aria-expanded={expanded}
          aria-controls={panel}
          onClick={() => {
            setExpanded(!expanded);
          }}
        >
          <Icon
            name={icons[latest.type]}
            size={16}
            className={cx('mt-0.5', TONE_TEXT_CLASS[tone[NOTIFICATION_TYPE_TONES[latest.type]]])}
          />
          <span className="min-w-0">
            <span
              className={cx('block truncate text-[13px]/5', unreadCount > 0 && 'font-medium')}
              title={latest.title}
            >
              {latest.title}
            </span>
            {latest.context !== null && (
              <span className="block truncate text-secondary text-ink-3" title={latest.context}>
                {latest.context}
              </span>
            )}
          </span>
          <span className="flex items-center gap-1.5">
            <time
              dateTime={latest.createdAt}
              className="num whitespace-nowrap text-secondary text-ink-3"
            >
              {age === 'now' ? 'now' : `${age} ago`}
            </time>
            {unreadCount > 0 && (
              <span aria-label={`${unreadCount} unread`} className="num text-secondary text-blue">
                {unreadCount}
              </span>
            )}
            <Icon
              name={expanded ? 'chevron-down' : 'chevron-right'}
              size={12}
              className="text-ink-3"
            />
          </span>
        </button>
        <IconButton
          icon="double-check"
          iconSize={14}
          label={`Mark session notifications as read for ${label}`}
          className="size-7! mobile:size-10!"
          disabled={unreadCount === 0 || clearing}
          onClick={onReadGroup}
        />
        <IconButton
          icon="trash"
          iconSize={14}
          label={`Clear session notifications for ${label}`}
          className="size-7! mobile:size-10!"
          disabled={clearing}
          onClick={onClearGroup}
        />
      </div>
      <ul id={panel} hidden={!expanded} className="m-0 list-none pb-1 pl-3">
        {expanded &&
          rows.map((notification) => (
            <NotificationRow
              key={notification.id}
              notification={notification}
              now={now}
              onSelect={() => {
                onRead(notification);
              }}
            />
          ))}
        {expanded && total > rows.length && (
          <li className="px-3 py-1 text-secondary text-ink-3">
            Showing {rows.length} of {total} notices
          </li>
        )}
      </ul>
    </li>
  );
}

/**
 * The notifications panel shared by the desktop popover and the phone sheet.
 *
 * @param props - List focus target and close callback.
 * @returns Panel header, scrollable list and device push preferences.
 */
export function NotificationListView({
  listRef,
  close,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  close: () => void;
}) {
  const now = useNow(60_000);
  const { state, centre } = useNotifications();
  const { list, error, loading, unavailable, paging, clearing } = state;
  const groups = list === null ? [] : groupNotifications(list);
  const select = (notification: Notification): void => {
    if (notification.readAt === null) void centre.read({ ids: [notification.id] });
    close();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-notification-panel>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-[18px] py-3.5 mobile:px-3 mobile:py-2">
        <Icon name="bell" className="shrink-0 text-ink-2" />
        <h2 className="m-0 text-[15px]/[22px] font-semibold">Notifications</h2>
        {list !== null && <CountBadge count={list.total} variant="mono" />}
        <Button
          className="ml-auto h-7! rounded-chip! px-2! mobile:h-10!"
          disabled={list === null || list.unreadCount === 0 || clearing}
          onClick={() => {
            listRef.current?.focus();
            void centre.read({ all: true });
          }}
        >
          Mark all read
        </Button>
        <Button
          className="h-7! rounded-chip! px-2! mobile:h-10!"
          disabled={list === null || list.total === 0 || clearing}
          onClick={() => {
            listRef.current?.focus();
            void centre.clear();
          }}
        >
          Clear all
        </Button>
      </div>
      {error !== null && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-[18px] py-2 text-ui">
          <span role="alert" className="text-ink-2">
            {error}
          </span>
          <Button
            className="mobile:min-h-10"
            onClick={() => {
              centre.retry();
            }}
          >
            Retry
          </Button>
        </div>
      )}
      <div
        ref={listRef}
        role="region"
        aria-label="Notification list"
        aria-busy={loading || paging || clearing}
        tabIndex={0}
        onKeyDown={focusRow}
        className="min-h-24 max-h-[520px] overflow-y-auto focus-visible:outline-offset-[-2px] mobile:min-h-0 mobile:max-h-none mobile:flex-1"
      >
        {loading && (
          <p
            role="status"
            className="flex items-center justify-center gap-2 py-10 text-ui text-ink-3"
          >
            <Spinner size={16} /> Loading notifications…
          </p>
        )}
        {unavailable && (
          <p className="px-[18px] py-8 text-center text-ui text-ink-3">
            Notifications are unavailable on this server.
          </p>
        )}
        {list?.notifications.length === 0 && !unavailable && (
          <div className="flex flex-col items-center gap-2.5 px-[18px] py-9 text-ui text-ink-3">
            <span className="grid size-11 place-items-center rounded-control bg-surface-2">
              <Icon name="double-check" size={20} />
            </span>
            No notifications yet.
          </div>
        )}
        {groups.length > 0 && (
          <ul className="m-0 grid list-none gap-1 px-2 py-1">
            {groups.map((group) => {
              const { sessionId } = group;
              return sessionId === null ? (
                <NotificationRow
                  key={group.key}
                  notification={group.latest}
                  now={now}
                  onSelect={() => {
                    select(group.latest);
                  }}
                />
              ) : (
                <SessionGroup
                  key={group.key}
                  group={group}
                  now={now}
                  clearing={clearing}
                  onRead={select}
                  onReadGroup={() => {
                    listRef.current?.focus();
                    void centre.read({ sessionId });
                  }}
                  onClearGroup={() => {
                    listRef.current?.focus();
                    void centre.clear(sessionId);
                  }}
                />
              );
            })}
          </ul>
        )}
        {list?.hasMore === true && (
          <div className="px-[18px] py-2 text-center">
            <Button
              disabled={paging || clearing}
              className="mobile:min-h-10"
              onClick={() => {
                void centre.more();
              }}
            >
              {paging ? 'Loading older notifications…' : 'Load older notifications'}
            </Button>
          </div>
        )}
      </div>
      <Link
        to="/settings/notifications"
        onClick={close}
        className="hov shrink-0 border-t border-line px-[18px] py-2 text-secondary text-ink-2 no-underline"
      >
        Slack and Teams settings
      </Link>
      <PushSettings />
    </div>
  );
}
