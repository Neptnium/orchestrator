import { useMutation } from '@tanstack/react-query';
import { ApiRequestError } from '../../lib/http';

/**
 * Hands the 401 of a plain request to the app's login recovery.
 *
 * @remarks
 * The connect forms send their requests as plain calls, so a secret never
 * becomes mutation variables, which the query client keeps. Those calls do
 * not go through the query client, whose caches are where the app turns a
 * 401 (an expired login) into the login page (`createAppQueryClient`). This
 * relays the error, which holds no secret, through a mutation that only
 * rethrows it: the mutation cache's handler clears the cache and opens the
 * login page, coming back to this page afterwards.
 *
 * @returns A function that takes a caught error and tells whether it was a
 *   401 handed to the login recovery (the page is leaving).
 */
export function useLoginRecovery(): (error: unknown) => boolean {
  const relay = useMutation({
    mutationFn: (error: ApiRequestError): Promise<never> => Promise.reject(error),
  });
  return (error) => {
    if (!(error instanceof ApiRequestError) || error.status !== 401) return false;
    relay.mutate(error);
    return true;
  };
}
