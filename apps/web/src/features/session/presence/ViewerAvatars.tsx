import type { SessionPresence } from '@app/protocol';
import { cx } from '../../../ui/cx';
import { PersonAvatar } from '../timeline/PromptPerson';

const VISIBLE_VIEWERS = 3;

/**
 * Shows viewers beside the session title, highlighting the current writer.
 * @param props - The latest readable presence snapshot.
 * @returns The viewer avatars, or nothing when nobody is present.
 */
export function ViewerAvatars({ presence }: { presence: SessionPresence | undefined }) {
  if (presence === undefined || presence.viewers.length === 0) return null;
  const writer = presence.lease?.active === true ? presence.lease.userId : undefined;
  const viewers = [...presence.viewers].sort(
    (a, b) => Number(b.userId === writer) - Number(a.userId === writer),
  );
  const hidden = viewers.slice(VISIBLE_VIEWERS);
  return (
    <ul
      className="m-0 flex shrink-0 list-none items-center -space-x-1 p-0"
      aria-label="Session viewers"
    >
      {viewers.slice(0, VISIBLE_VIEWERS).map(({ userId, name }) => {
        const label = userId === writer ? `${name}, writing` : name;
        return (
          <li
            key={userId}
            title={label}
            className={cx('rounded-full ring-1', userId === writer ? 'ring-blue' : 'ring-panel')}
          >
            <PersonAvatar name={name} small />
            <span className="v2-sr-only">{label}</span>
          </li>
        );
      })}
      {hidden.length > 0 && (
        <li
          title={hidden.map(({ name }) => name).join(', ')}
          className="rounded-full bg-surface-2 px-1 text-meta text-ink-2 ring-1 ring-panel"
        >
          <span aria-hidden="true">+{hidden.length}</span>
          <span className="v2-sr-only">{hidden.map(({ name }) => name).join(', ')}</span>
        </li>
      )}
    </ul>
  );
}
