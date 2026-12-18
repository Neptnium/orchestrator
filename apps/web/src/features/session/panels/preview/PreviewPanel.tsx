import { useSessionAccess } from '../../../../lib/session-access';
import { useQuery } from '@tanstack/react-query';
import { PREVIEW_GRANT_PATH, PreviewGrantSchema, PreviewPortsSchema } from '@app/protocol';
import { useEffect, useId, useRef, useState } from 'react';
import { apiJson, errorMessage } from '../../../../lib/http';
import type { SidePanelTabProps } from '../../../../shell/extensions';
import { IconButton } from '../../../../ui/IconButton';

interface Navigation {
  revision: number;
  url?: string;
  error?: string;
}

/** Lists the session's TCP listeners and embeds an authenticated preview of one.
 * @param props - Session whose sandbox supplies the listeners.
 * @returns The port picker, preview controls and isolated frame.
 */
export function PreviewPanel({ sessionId }: SidePanelTabProps) {
  const reason = useSessionAccess()('session.preview');
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/preview`;
  const ports = useQuery({
    queryKey: ['preview-ports', sessionId],
    queryFn: ({ signal }) => apiJson('GET', `${base}/ports`, PreviewPortsSchema, undefined, signal),
    refetchInterval: 3000,
    enabled: reason === null,
  });

  if (reason !== null) return <p className="p-5 text-sm text-ink-3">{reason}</p>;
  if (ports.isPending)
    return <p className="p-5 text-sm text-ink-3">Looking for listening ports…</p>;
  if (ports.isError)
    return (
      <p role="alert" className="p-5 text-sm text-ink-2">
        {errorMessage(ports.error)}
      </p>
    );
  if (ports.data.ports.length === 0) {
    return (
      <p className="p-5 text-sm text-ink-3">Start a dev server in the sandbox to see it here.</p>
    );
  }
  return <PortPreview key={sessionId} base={base} ports={ports.data.ports} />;
}

function PortPreview({ base, ports }: { base: string; ports: number[] }) {
  const [selected, setSelected] = useState<number>();
  const port = selected !== undefined && ports.includes(selected) ? selected : ports[0];
  if (port === undefined) return null;
  return <PreviewFrame key={port} base={base} port={port} ports={ports} select={setSelected} />;
}

function PreviewFrame({
  base,
  port,
  ports,
  select,
}: {
  base: string;
  port: number;
  ports: readonly number[];
  select: (port: number) => void;
}) {
  const selectorId = useId();
  const [revision, setRevision] = useState(0);
  const [navigation, setNavigation] = useState<Navigation>();
  const [tabError, setTabError] = useState<string>();
  const openingTab = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    void grantUrl(base, port, controller.signal).then(
      (url) => {
        if (!controller.signal.aborted) setNavigation({ revision, url });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setNavigation({ revision, error: errorMessage(error) });
      },
    );
    return () => {
      controller.abort();
    };
  }, [base, port, revision]);

  async function openTab(): Promise<void> {
    if (openingTab.current) return;
    const tab = window.open('about:blank', '_blank');
    if (tab === null) {
      setTabError('Allow pop-ups to open the preview in a new tab.');
      return;
    }
    tab.opener = null;
    openingTab.current = true;
    setTabError(undefined);
    try {
      const url = await grantUrl(base, port);
      if (!tab.closed) tab.location.replace(url);
    } catch (error) {
      tab.close();
      setTabError(errorMessage(error));
    } finally {
      openingTab.current = false;
    }
  }

  const current = navigation?.revision === revision ? navigation : undefined;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <label className="text-sm text-ink-2" htmlFor={selectorId}>
          Port
        </label>
        <select
          id={selectorId}
          value={port}
          onChange={(event) => {
            select(Number(event.currentTarget.value));
          }}
          className="h-8 rounded-control border border-line bg-surface px-2 font-mono text-sm text-ink"
        >
          {ports.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
        <IconButton
          icon="refresh"
          label="Reload preview"
          onClick={() => {
            setRevision((value) => value + 1);
          }}
        />
        <IconButton
          icon="external"
          label="Open preview in a new tab"
          onClick={() => {
            void openTab();
          }}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {tabError === undefined ? null : (
          <p role="alert" className="px-3 py-2 text-sm text-ink-2">
            {tabError}
          </p>
        )}
        {current?.url === undefined ? (
          <p
            role={current?.error === undefined ? 'status' : 'alert'}
            className="p-5 text-sm text-ink-3"
          >
            {current?.error ?? 'Opening preview…'}
          </p>
        ) : (
          <iframe
            key={current.url}
            title={`Preview on port ${port}`}
            src={current.url}
            className="min-h-0 w-full flex-1 border-0 bg-surface"
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"
          />
        )}
      </div>
    </div>
  );
}

async function grantUrl(base: string, port: number, signal?: AbortSignal): Promise<string> {
  const { url } = await apiJson('POST', `${base}/grants`, PreviewGrantSchema, { port }, signal);
  const parsed = new URL(url);
  if (
    parsed.origin === window.location.origin ||
    parsed.pathname !== PREVIEW_GRANT_PATH ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    !(
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && parsed.hostname.endsWith('.localhost'))
    )
  ) {
    throw new Error('The preview URL is invalid.');
  }
  return parsed.href;
}
