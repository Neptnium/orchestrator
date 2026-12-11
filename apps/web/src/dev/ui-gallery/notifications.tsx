import { Button } from '../../ui/Button';
import { CountBadge } from '../../ui/CountBadge';
import { Icon } from '../../ui/Icon';

/** Notifications of the popover sample. */
const NOTIFICATIONS = [
  {
    icon: 'message',
    tone: 'text-orange',
    title: 'Needs your input',
    description: 'Le port UART répond à 115200 bauds, quelle trame garder ?',
    context: 'cctf-2 · IoT easy : port de debug UART (toy-debug-port)',
    time: '2m',
    unread: true,
  },
  {
    icon: 'double-check',
    tone: 'text-green',
    title: 'Review complete',
    description: 'PR #94 approved, ready to merge.',
    context: 'cctf-2 · Forensics medium : reflet dans la boule de Noël',
    time: '14m',
    unread: false,
  },
] as const;

/**
 * Content of the notifications popover sample.
 *
 * @returns Header and items.
 */
export function NotificationsContent() {
  return (
    <>
      <div className="flex flex-none items-center gap-2.5 border-b border-line px-[18px] py-3.5">
        <Icon name="bell" />
        <span className="text-[15px] font-semibold">Notifications</span>
        <CountBadge count={NOTIFICATIONS.length} />
        <Button className="-mr-2.5 ml-auto">Clear all</Button>
      </div>
      {/*
        In a short popover the list shrinks and scrolls under the header, but
        not below one row (min-h-24): with less room the whole panel scrolls.
        A tab stop and a name let keyboard users scroll it (Safari does not
        make scrollable elements focusable by itself). No overscroll
        containment here: at its end the wheel moves on to the panel, which
        contains it (Popover), so the page stays put.
      */}
      <ul
        tabIndex={0}
        aria-label="Notification list"
        className="m-0 min-h-24 flex-1 list-none overflow-y-auto p-0 focus-visible:-outline-offset-2"
      >
        {NOTIFICATIONS.map((item) => (
          <li
            key={item.title}
            className={`grid grid-cols-[22px_minmax(0,1fr)_auto] gap-x-3 border-b border-line px-[18px] py-3.5 last:border-b-0 ${item.unread ? 'bg-white/4' : ''}`}
          >
            <Icon name={item.icon} className={`mt-0.5 ${item.tone}`} />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[15px] font-medium">{item.title}</span>
              <span className="text-ink-3">{item.description}</span>
              <span className="clip text-secondary text-ink-3">{item.context}</span>
            </div>
            <span className="num text-secondary text-ink-3">{item.time}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
