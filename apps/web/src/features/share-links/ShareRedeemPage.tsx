import {
  SHARE_LINK_REDEEM_PATH,
  ShareLinkResourceSchema,
  ShareLinkTokenSchema,
} from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useState } from 'react';
import { ApiRequestError, apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { Wordmark } from '../../ui/Wordmark';

/** Session storage slot that keeps the link credential in the same tab through sign-in. */
export const shareTokenStorageKey = 'share-link.pending';

/**
 * Redeems the tab's share link and opens the linked resource.
 * @returns Link status while the grant is exchanged.
 */
export function ShareRedeemPage() {
  const [token] = useState(() =>
    ShareLinkTokenSchema.safeParse(sessionStorage.getItem(shareTokenStorageKey)),
  );
  const attempt = useId();
  const client = useQueryClient();
  const navigate = useNavigate();
  const redemption = useQuery({
    queryKey: ['share-link-redemption', attempt],
    queryFn: () =>
      apiJson('POST', SHARE_LINK_REDEEM_PATH, ShareLinkResourceSchema, { token: token.data }),
    enabled: token.success,
    gcTime: 0,
    retry: false,
    staleTime: Infinity,
  });
  const unavailable =
    !token.success ||
    (redemption.error instanceof ApiRequestError && redemption.error.status === 404);
  const resource = redemption.data;
  useEffect(() => {
    if (unavailable || resource !== undefined) sessionStorage.removeItem(shareTokenStorageKey);
    if (resource === undefined) return;
    // A previous visit may have cached an access refusal or a stale watch-only snapshot.
    void client.invalidateQueries({
      predicate: (query) => query.queryKey[0] !== 'share-link-redemption',
      refetchType: 'none',
    });
    if (resource.kind === 'session') {
      void navigate({
        to: '/sessions/$sessionId',
        params: { sessionId: resource.resourceId },
        replace: true,
      });
    } else {
      void navigate({
        to: '/projects/$projectId',
        params: { projectId: resource.resourceId },
        replace: true,
      });
    }
  }, [client, navigate, resource, unavailable]);
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <Wordmark />
      <section
        aria-labelledby="share-heading"
        className="flex w-full max-w-[440px] flex-col gap-4 rounded-panel border border-line bg-panel px-7 pt-6 pb-7 shadow-panel mobile:px-5"
      >
        <h1 id="share-heading" className="m-0 text-title">
          Share link
        </h1>
        {unavailable ? (
          <p role="alert" className="m-0 text-ui">
            This link is unavailable. It may have expired or been revoked. Ask the person who shared
            it for a new link.
          </p>
        ) : redemption.isError && !redemption.isFetching ? (
          <>
            <p role="alert" className="m-0 text-ui">
              {errorMessage(redemption.error)}
            </p>
            <Button
              className="self-start"
              touchTarget
              variant="secondary"
              onClick={() => {
                void redemption.refetch();
              }}
            >
              Try again
            </Button>
          </>
        ) : (
          <div role="status" className="flex items-center gap-2 text-ui">
            <Spinner /> Opening shared access…
          </div>
        )}
        <Link
          to="/"
          className="self-start text-secondary text-ink-2 mobile:flex mobile:min-h-10 mobile:items-center"
        >
          Go to home
        </Link>
      </section>
    </main>
  );
}
