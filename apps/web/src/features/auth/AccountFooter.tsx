import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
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
      <span className="clip min-w-0 flex-1 px-2.5 text-secondary text-ink-3" title={me?.email}>
        <span className="sr-only">Signed in as </span>
        {me?.email}
      </span>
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
