import { NewVersionNotice } from '../../components/NewVersionNotice';
import { useNewVersionAvailable, useShellNoticeSlot } from '../../lib/web-build';

/**
 * The new version notice in the signed-in shell, under the top bar. While
 * it is mounted, the root layout does not draw its own (pages outside the
 * shell, such as sign-in, get that one).
 *
 * @param props - Whether the banner is in the phone layout.
 * @returns The notice, or nothing while this tab runs the served build.
 */
export function NewVersionBanner({ compact }: { compact: boolean }) {
  useShellNoticeSlot();
  const available = useNewVersionAvailable();
  if (!available) return null;
  return <NewVersionNotice compact={compact} className={compact ? 'mx-2 mt-2' : 'mx-3 mb-2'} />;
}
