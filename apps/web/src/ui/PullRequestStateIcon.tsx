import type { PullRequestState } from '@app/protocol';
import { cx } from './cx';
import { PULL_REQUEST_STATE_LOOK } from './document-state';
import { Icon } from './Icon';
import { TONE_TEXT_CLASS } from './tone';

/**
 * The icon of a pull or merge request in its state: shape and colour of
 * {@link PULL_REQUEST_STATE_LOOK} (open green, draft grey, merged violet,
 * closed red). Decorative: the caller names the state in words.
 *
 * @param props - The state, the icon size and extra classes.
 * @returns The icon.
 */
export function PullRequestStateIcon({
  state,
  size,
  className,
}: {
  state: PullRequestState;
  size?: number;
  className?: string;
}) {
  const look = PULL_REQUEST_STATE_LOOK[state];
  return (
    <Icon
      name={look.icon}
      {...(size === undefined ? {} : { size })}
      className={cx('flex-none', TONE_TEXT_CLASS[look.tone], className)}
    />
  );
}
