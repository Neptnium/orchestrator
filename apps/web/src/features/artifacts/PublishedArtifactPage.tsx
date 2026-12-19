import {
  artifactAnchorKind,
  ArtifactPublicationTokenSchema,
  PUBLISHED_ARTIFACT_VIEW_PATH,
  type PublishedArtifact,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { formatDateTime } from '../../lib/format';
import { ApiRequestError } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Loading } from '../automations/PageLayout';
import {
  fetchPublishedArtifact,
  fetchPublishedContent,
  PublicationSignInRequired,
} from './publications-api';

const RETURN_TOKEN_KEY = 'artifact-publication-sign-in';
const TEXT_PREVIEW_BYTES = 64 * 1024;
const HTML_FRAME_POLICY = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'">`;

function savedToken(): string {
  try {
    return sessionStorage.getItem(RETURN_TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

function persistToken(token: string | null) {
  try {
    if (token === null) sessionStorage.removeItem(RETURN_TOKEN_KEY);
    else sessionStorage.setItem(RETURN_TOKEN_KEY, token);
  } catch {
    // The viewer still works if browser storage is unavailable.
  }
}

type Asset = { url: string; text?: string; html?: string; truncated: boolean };

function htmlArtifact(mediaType: string) {
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

function Content({
  artifact,
  token,
  onSignIn,
}: {
  artifact: PublishedArtifact;
  token: string;
  onSignIn: () => void;
}) {
  const [asset, setAsset] = useState<Asset>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const html = htmlArtifact(artifact.mediaType);
  const text = artifactAnchorKind(artifact.mediaType) === 'lines' && !html;

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    void fetchPublishedContent(token, controller.signal)
      .then(async (blob) => {
        const excerpt = text ? await blob.slice(0, TEXT_PREVIEW_BYTES).text() : undefined;
        const page = html ? HTML_FRAME_POLICY + (await blob.text()) : undefined;
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setAsset({
          url,
          text: excerpt,
          html: page,
          truncated: text && blob.size > TEXT_PREVIEW_BYTES,
        });
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof PublicationSignInRequired) onSignIn();
        else setError(true);
      });
    return () => {
      controller.abort();
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [token, text, html, attempt, onSignIn]);

  if (error)
    return (
      <div className="grid gap-2 text-secondary">
        <p role="alert">Couldn’t load the artifact content.</p>
        <Button
          touchTarget
          onClick={() => {
            setError(false);
            setAttempt((previous) => previous + 1);
          }}
        >
          Retry
        </Button>
      </div>
    );
  if (asset === undefined) return <Loading label="Loading artifact content" />;
  const { mediaType, name } = artifact;
  return (
    <div className="grid gap-3">
      {mediaType.startsWith('image/') && (
        <img
          alt={name}
          src={asset.url}
          className="mx-auto max-h-[75svh] max-w-full object-contain"
        />
      )}
      {mediaType.startsWith('video/') && (
        <video src={asset.url} controls aria-label={name} className="max-h-[75svh] w-full" />
      )}
      {asset.html !== undefined && (
        <iframe
          srcDoc={asset.html}
          title={name}
          sandbox=""
          referrerPolicy="no-referrer"
          className="h-[65svh] w-full rounded-card border border-line bg-surface"
        />
      )}
      {mediaType === 'application/pdf' && (
        <iframe
          src={asset.url}
          title={name}
          referrerPolicy="no-referrer"
          className="h-[65svh] w-full rounded-card border border-line bg-surface"
        />
      )}
      {asset.text !== undefined && (
        <pre className="m-0 max-h-[70svh] overflow-auto rounded-card border border-line bg-surface p-4 text-secondary whitespace-pre-wrap [overflow-wrap:anywhere]">
          {asset.text || 'This file is empty.'}
        </pre>
      )}
      {asset.truncated && <p className="text-meta text-ink-3">Showing the first 64 KiB.</p>}
      <a
        href={asset.url}
        download={name}
        className="hov inline-flex min-h-10 w-fit items-center rounded-control px-2.5 text-secondary"
      >
        Download artifact
      </a>
    </div>
  );
}

/**
 * Displays a single published snapshot outside the signed-in application shell.
 * @returns Public artifact viewer.
 */
export function PublishedArtifactPage() {
  const navigate = useNavigate();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const fromLink = hash.replace(/^#/, '');
  const [fromSignIn] = useState(savedToken);
  const token = ArtifactPublicationTokenSchema.safeParse(fromLink || fromSignIn).data;
  const query = useQuery({
    queryKey: ['published-artifact', token],
    enabled: token !== undefined,
    queryFn: ({ signal }) => fetchPublishedArtifact(token ?? '', signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const signIn = useSignIn(token);

  useEffect(() => {
    if (query.error instanceof PublicationSignInRequired) signIn();
    else if (query.isSuccess || query.error instanceof ApiRequestError) {
      persistToken(null);
      if (query.isSuccess && fromLink === '' && token !== undefined) {
        void navigate({ to: PUBLISHED_ARTIFACT_VIEW_PATH, hash: token, replace: true });
      }
    }
  }, [fromLink, navigate, query.error, query.isSuccess, signIn, token]);

  useEffect(() => {
    if (query.data !== undefined) document.title = query.data.name;
  }, [query.data]);

  return (
    <main className="mx-auto grid min-h-dvh w-full max-w-[1050px] content-start gap-5 p-6 mobile:p-4">
      <meta name="referrer" content="no-referrer" />
      <meta name="robots" content="noindex" />
      {token === undefined ||
      (query.error instanceof ApiRequestError && query.error.status === 404) ? (
        <section className="rounded-panel border border-line bg-panel p-5">
          <h1 className="text-title">Artifact unavailable</h1>
          <p className="mt-2 text-secondary text-ink-3">Ask the publisher for a current link.</p>
        </section>
      ) : query.isPending || query.error instanceof PublicationSignInRequired ? (
        <Loading label="Opening artifact" />
      ) : query.isError ? (
        <div>
          <p role="alert" className="text-secondary">
            Couldn’t open this artifact.
          </p>
          <Button touchTarget onClick={() => void query.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          <header className="grid gap-1">
            <h1 className="text-title [overflow-wrap:anywhere]">{query.data.name}</h1>
            <p className="text-secondary text-ink-3 [overflow-wrap:anywhere]">
              Version {query.data.version} · {formatDateTime(query.data.publishedAt)} ·{' '}
              {query.data.publisherName}
            </p>
          </header>
          <Content
            key={`${token}:${query.data.version}`}
            artifact={query.data}
            token={token}
            onSignIn={signIn}
          />
        </>
      )}
    </main>
  );
}

function useSignIn(token: string | undefined) {
  const navigate = useNavigate();
  return useCallback(() => {
    if (token === undefined) return;
    persistToken(token);
    void navigate({
      to: '/login',
      search: { redirect: PUBLISHED_ARTIFACT_VIEW_PATH },
      replace: true,
    });
  }, [navigate, token]);
}
