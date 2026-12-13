import { PERSONAL_TOKENS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button } from '../../ui/Button';
import { logout } from './api';
import { meQuery } from './queries';

/**
 * Sidebar footer entry: the signed-in account and "Log out". Logging out
 * clears every cached query and opens the login page.
 *
 * @returns The entry.
 */
export function AccountFooter() {
  const { data: me } = useQuery(meQuery());
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const mutation = useMutation({
    mutationFn: logout,
    onSettled: async () => {
      queryClient.clear();
      await navigate({ to: '/login', replace: true });
    },
  });
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <Link
        to={PERSONAL_TOKENS_SETTINGS_PAGE_PATH}
        aria-label="User settings"
        className="clip hov min-w-0 flex-1 rounded-control px-2.5 py-2 text-secondary text-ink-3 no-underline"
        title={me?.email}
        activeProps={{ className: 'bg-surface-2 text-ink!' }}
      >
        {me?.email}
      </Link>
      <Button
        onClick={() => {
          mutation.mutate();
        }}
        disabled={mutation.isPending}
        className="mobile:h-11"
      >
        {mutation.isPending ? 'Logging out…' : 'Log out'}
      </Button>
    </div>
  );
}
