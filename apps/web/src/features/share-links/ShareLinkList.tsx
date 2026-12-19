import type { ShareLink } from '@app/protocol';
import { Button } from '../../ui/Button';

const expiryDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/**
 * Displays the active links and their management actions.
 * @param props - Link metadata and the action to request revocation.
 * @returns A list or an empty state.
 */
export function ShareLinkList({
  links,
  onRevoke,
}: {
  links: ShareLink[];
  onRevoke: (link: ShareLink) => void;
}) {
  return (
    <section aria-label="Active links" className="flex flex-col gap-2">
      <h3 className="m-0 text-ui font-medium">Active links ({links.length})</h3>
      {links.length === 0 ? (
        <p className="m-0 text-secondary text-ink-3">No active links</p>
      ) : (
        <ul className="m-0 max-h-56 list-none divide-y divide-line overflow-y-auto rounded-card border border-line p-0">
          {links.map((link, index) => (
            <li key={link.id} className="flex items-start gap-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="m-0 text-ui">
                  {link.role === 'write' ? 'Write' : 'Watch'} ·{' '}
                  {link.scope === 'organization' ? 'Organization members' : 'Any signed-in account'}
                </p>
                <p className="m-0 text-secondary text-ink-3">
                  {link.expiresAt === null
                    ? 'No expiry'
                    : `Expires ${expiryDate.format(new Date(link.expiresAt))}`}
                  {' · '}
                  {link.redemptionCount} joined
                </p>
              </div>
              <Button
                aria-label={`Revoke link ${index + 1}`}
                className="text-red"
                touchTarget
                data-link-id={link.id}
                onClick={() => {
                  onRevoke(link);
                }}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
