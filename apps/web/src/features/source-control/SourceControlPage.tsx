import { isAllowed } from '@app/protocol';
import { organizationActor } from '../organizations/access';
import {
  MAX_SOURCE_CONTROL_CONNECTIONS,
  type CurrentOrganization,
  type SourceControlConnection,
  type SourceControlConnectionList,
  type SourceControlOptions,
  type SourceControlProviderInfo,
  type SourceControlRedirectQuery,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Spinner } from '../../ui/Spinner';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { EncryptionKeyHelp } from '../project-settings/EncryptionKeyHelp';
import { FieldMessage } from '../project-settings/layout';
import {
  ADMIN_REQUIRED_TEXT,
  isAdminRequired,
  isMissingRoute,
  MISSING_ROUTES_TEXT,
  removeSourceControlConnection,
  sourceControlErrorText,
} from './api';
import { ConnectionCard } from './ConnectionCard';
import { callbackErrorText, outcomeText, providerLabel } from './format';
import { GitHubConnectForm } from './GitHubConnectForm';
import { GitLabConnectForm } from './GitLabConnectForm';
import { MergeRules } from './MergeRules';
import { Notice, type NoticeTone } from './parts';
import {
  sourceControlKeys,
  sourceControlConnectionsQuery,
  sourceControlOptionsQuery,
} from './queries';

/** A connect form the page can open: one per provider this client has a form for. */
type ConnectForm = 'github' | 'gitlab';

/**
 * The connect form of a provider, when this client has one for its connect
 * method (an unknown provider or method gets no button).
 *
 * @param provider - A provider as the options describe it.
 * @returns The form, or null.
 */
function connectFormOf(provider: SourceControlProviderInfo): ConnectForm | null {
  if (provider.provider === 'github' && provider.connectMethod === 'app_manifest') return 'github';
  if (provider.provider === 'gitlab' && provider.connectMethod === 'oauth_application') {
    return 'gitlab';
  }
  return null;
}

/** Props of {@link SourceControlPage}. */
export interface SourceControlPageProps {
  /** What a provider's callback left in the URL. */
  query: SourceControlRedirectQuery;
  /** Drops it from the URL (the message's close button). */
  onDismissQuery: () => void;
}

/**
 * The instance settings page "Source control" (`/settings/source-control`),
 * in the frame of every instance settings page ({@link InstanceSettingsLayout}).
 * It lists the connections and connects GitHub (a one-click App)
 * and GitLab (an OAuth application); every provider callback comes back
 * here with its outcome or error in the URL. Under them, the merge rules of
 * the organization ({@link MergeRules}), for those who may change its policy.
 *
 * @param props - The callback's query and its dismiss handler.
 * @returns The page.
 */
export function SourceControlPage({ query, onDismissQuery }: SourceControlPageProps) {
  return (
    <InstanceSettingsLayout
      title="Source control"
      description="The GitHub and GitLab accounts that hold your projects’ repositories, and the rules a merge follows. Workers clone, push and open pull requests through these connections."
    >
      <SettingsGroup title="Connections" className="py-4">
        <SourceControlContent query={query} onDismissQuery={onDismissQuery} />
      </SettingsGroup>
      <MergeRules />
    </InstanceSettingsLayout>
  );
}

/**
 * Everything under the section's title: the callback's message, then the
 * state of the page (not an admin, a server without the routes, loading,
 * an error) or the connections.
 *
 * @param props - The callback's query and its dismiss handler.
 * @returns The content.
 */
function SourceControlContent({ query, onDismissQuery }: SourceControlPageProps) {
  const me = useQuery(meQuery());
  const knownRole = me.data?.admin !== undefined || me.data?.currentOrganization !== undefined;
  const notAdmin = knownRole && !isAllowed(organizationActor(me.data, null), 'source_control.read');
  const options = useQuery({
    ...sourceControlOptionsQuery(),
    enabled: me.data !== undefined && !notAdmin,
  });
  const connections = useQuery({
    ...sourceControlConnectionsQuery(),
    enabled: me.data !== undefined && !notAdmin,
  });

  let body: ReactNode;
  if (notAdmin || isAdminRequired(connections.error) || isAdminRequired(options.error)) {
    body = <Notice tone="info">{ADMIN_REQUIRED_TEXT}</Notice>;
  } else if (isMissingRoute(connections.error) || isMissingRoute(options.error)) {
    body = <Notice tone="info">{MISSING_ROUTES_TEXT}</Notice>;
  } else if (connections.data !== undefined) {
    body = (
      <Connections
        connections={connections.data}
        options={options.data}
        optionsError={options.error}
        optionsRetrying={options.isFetching}
        onRetryOptions={() => {
          void options.refetch();
        }}
        highlighted={query.connection}
        organization={me.data?.currentOrganization ?? undefined}
      />
    );
  } else if (connections.isError) {
    body = (
      <LoadError
        text={`Could not load the connections: ${errorMessage(connections.error)}`}
        retrying={connections.isFetching}
        onRetry={() => {
          void connections.refetch();
        }}
      />
    );
  } else {
    body = (
      <div className="flex justify-center py-8">
        <Spinner size={18} tone="idle" label="Loading connections" />
      </div>
    );
  }

  return (
    <>
      <FlowMessage query={query} connections={connections.data} onDismiss={onDismissQuery} />
      {body}
    </>
  );
}

/** Props of {@link FlowMessage}. */
interface FlowMessageProps {
  /** The callback's query. */
  query: SourceControlRedirectQuery;
  /** The connections, once loaded (to name the one the flow was about). */
  connections: SourceControlConnectionList | undefined;
  /** Drops the query from the URL. */
  onDismiss: () => void;
}

/**
 * What a provider's callback achieved (`?outcome=`) or why it failed
 * (`?error=`): a notice above the list, focused when the page opens with it
 * so a screen reader reads it first, with a close button.
 *
 * @param props - Query, connections and dismiss handler.
 * @returns The notice, or nothing.
 */
function FlowMessage({ query, connections, onDismiss }: FlowMessageProps) {
  const shown = query.error !== undefined || query.outcome !== undefined;
  const shownAtOpen = useRef(shown);
  useEffect(() => {
    // Only when the page opens with a message: not on every list refresh.
    if (shownAtOpen.current) document.getElementById(FLOW_MESSAGE_ID)?.focus();
  }, []);
  if (!shown) return null;
  const connection = connections?.find((entry) => entry.id === query.connection);
  let tone: NoticeTone;
  let text: string;
  if (query.error !== undefined) {
    tone = 'error';
    text = callbackErrorText(query.error);
  } else if (query.outcome !== undefined) {
    const waiting =
      query.outcome === 'install_requested' ||
      (connection !== undefined && connection.status !== 'connected');
    tone = waiting ? 'warning' : 'success';
    text = outcomeText(query.outcome, connection);
  } else {
    return null;
  }
  return (
    <Notice
      id={FLOW_MESSAGE_ID}
      tone={tone}
      focusable
      end={
        <IconButton
          icon="x"
          label="Dismiss message"
          size={28}
          iconSize={14}
          muted
          onClick={onDismiss}
          className="-my-1 -mr-1.5 mobile:size-10!"
        />
      }
    >
      {text}
    </Notice>
  );
}

/** Id of the callback's message, which takes focus when the page opens with it. */
const FLOW_MESSAGE_ID = 'source-control-flow-message';

/**
 * A failed load, with Retry.
 *
 * @param props - Message, retry state and handler.
 * @returns The block.
 */
function LoadError({
  text,
  retrying,
  onRetry,
}: {
  text: string;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-card border border-line px-4 py-4">
      <p role="alert" className="m-0 text-ink-2">
        {text}
      </p>
      <Button icon="refresh" disabled={retrying} onClick={onRetry} className="mobile:h-10">
        {retrying ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  );
}

/** Props of {@link Connections}. */
interface ConnectionsProps {
  /** The connections. */
  connections: SourceControlConnectionList;
  /** The options, once loaded: without them nothing can be connected. */
  options: SourceControlOptions | undefined;
  /** Why the options could not be loaded, or null. */
  optionsError: Error | null;
  /** Whether the options are being loaded again. */
  optionsRetrying: boolean;
  /** Loads the options again. */
  onRetryOptions: () => void;
  /** The connection a callback was about, drawn highlighted. */
  highlighted: string | undefined;
  /** Organization whose repository grants the admin can change. */
  organization: CurrentOrganization | undefined;
}

/** The retry instructions for a registered GitLab connection. */
interface AuthorizationFailure {
  /** The row that offers the retry action. */
  connectionId: string;
  /** The failure and how to retry. */
  text: string;
}

/**
 * The "Connections" group: its heading with the connect buttons, the open
 * connect form, the warnings (no encryption key, the limit), and the list or
 * its empty state. Removing a connection asks first.
 *
 * @param props - Connections, options and highlight.
 * @returns The section.
 */
function Connections({
  connections,
  options,
  optionsError,
  optionsRetrying,
  onRetryOptions,
  highlighted,
  organization,
}: ConnectionsProps) {
  const queryClient = useQueryClient();
  const now = useNow(60_000);
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openers = useRef(new Map<ConnectForm, HTMLButtonElement>());
  const focusAfter = useRef<{ to: 'heading' } | { to: 'opener'; form: ConnectForm } | null>(null);
  const [form, setForm] = useState<ConnectForm | null>(null);
  const [authorizationFailure, setAuthorizationFailure] = useState<AuthorizationFailure | null>(
    null,
  );
  const [removing, setRemoving] = useState<SourceControlConnection | null>(null);
  // The connection the GitLab connect form is authorizing, if any.
  const [handoff, setHandoff] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const retryAvailable =
    authorizationFailure !== null &&
    connections.some((connection) => connection.id === authorizationFailure.connectionId);
  // The form's failed request can render before the registration reaches the list.
  if (form === 'gitlab' && retryAvailable) setForm(null);

  useEffect(() => {
    if (form === null && authorizationFailure !== null) {
      (openers.current.get('gitlab') ?? headingRef.current)?.focus();
    }
  }, [form, authorizationFailure]);

  useEffect(() => {
    const target = focusAfter.current;
    if (target === null) return;
    focusAfter.current = null;
    if (target.to === 'opener') (openers.current.get(target.form) ?? headingRef.current)?.focus();
    else headingRef.current?.focus();
  });

  /*
   * A change the server confirmed (a check, a registration, a removal) is
   * applied to the list after the list reads still in flight are cancelled:
   * one that read the server before the change and answered after would
   * otherwise replace the list and undo it. The list is then read again.
   */
  const applyToList = async (
    change: (list: SourceControlConnectionList) => SourceControlConnectionList,
  ): Promise<void> => {
    const key = sourceControlKeys.connections;
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    queryClient.setQueryData<SourceControlConnectionList>(key, (list) =>
      list === undefined ? undefined : change(list),
    );
    void queryClient.invalidateQueries({ queryKey: key, exact: true });
  };
  // A check only updates a row still listed: its answer may arrive after the
  // connection was removed, and must not bring it back.
  const update = (connection: SourceControlConnection): void => {
    void applyToList((list) =>
      list.map((entry) => (entry.id === connection.id ? connection : entry)),
    );
  };
  // A registration adds the new connection (or updates it, if a read listed it first).
  const add = (connection: SourceControlConnection): void => {
    void applyToList((list) =>
      list.some((entry) => entry.id === connection.id)
        ? list.map((entry) => (entry.id === connection.id ? connection : entry))
        : [...list, connection],
    );
  };

  const remove = useMutation({
    mutationFn: (connection: SourceControlConnection) =>
      removeSourceControlConnection(connection.id),
    onSuccess: async (_answer, connection) => {
      await applyToList((list) => list.filter((entry) => entry.id !== connection.id));
      setRemoving(null);
      setAnnouncement(`${connection.displayName} removed.`);
      focusAfter.current = { to: 'heading' };
    },
  });

  const close = (which: ConnectForm): void => {
    focusAfter.current = { to: 'opener', form: which };
    setForm(null);
  };

  const stored = connections.filter((connection) => connection.source === 'settings').length;
  const full = stored >= MAX_SOURCE_CONTROL_CONNECTIONS;
  const noKey = options?.encryptionAvailable === false;
  const providers =
    options?.providers.flatMap((provider) => {
      const which = connectFormOf(provider);
      return which === null ? [] : [{ provider, which }];
    }) ?? [];
  const openProvider = providers.find((entry) => entry.which === form)?.provider;
  const count =
    connections.length === 1 ? '1 connection' : `${String(connections.length)} connections`;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
        <h3
          id={headingId}
          ref={headingRef}
          tabIndex={-1}
          className="m-0 text-[15px]/5 font-semibold outline-none"
        >
          Connections
        </h3>
        <span className="text-secondary text-ink-3">{count}</span>
        <div className="ml-auto flex flex-wrap gap-1">
          {providers.map(({ provider, which }) => (
            <Button
              key={which}
              ref={(node) => {
                if (node === null) openers.current.delete(which);
                else openers.current.set(which, node);
              }}
              icon="plus"
              disabled={form !== null || noKey || full}
              onClick={() => {
                setAuthorizationFailure(null);
                setForm(which);
              }}
              className="mobile:h-10"
            >
              Connect {provider.label}
            </Button>
          ))}
        </div>
      </div>

      {optionsError !== null && options === undefined && (
        <LoadError
          text={`Could not load what can be connected: ${errorMessage(optionsError)}`}
          retrying={optionsRetrying}
          onRetry={onRetryOptions}
        />
      )}
      {noKey && (
        <Notice tone="warning">
          <p className="m-0">
            This server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store a
            connection’s secrets: connecting is off.
          </p>
          <EncryptionKeyHelp className="mt-2 text-secondary" />
        </Notice>
      )}
      {full && (
        <FieldMessage tone="note">
          {MAX_SOURCE_CONTROL_CONNECTIONS} of {MAX_SOURCE_CONTROL_CONNECTIONS} connections: remove
          one to connect another.
        </FieldMessage>
      )}

      {form !== null && options !== undefined && openProvider !== undefined && (
        <div className="rounded-card border border-line-strong bg-surface">
          {form === 'github' ? (
            <GitHubConnectForm
              options={options}
              provider={openProvider}
              onCancel={() => {
                close('github');
              }}
            />
          ) : (
            <GitLabConnectForm
              options={options}
              provider={openProvider}
              onRegistered={add}
              onAuthorizing={setHandoff}
              onAuthorizeFailed={(connection, message) => {
                setAuthorizationFailure({
                  connectionId: connection.id,
                  text: `${connection.displayName} is registered, but its authorization could not start: ${message} Use “Authorize on GitLab” in its row to try again.`,
                });
              }}
              onCancel={() => {
                close('gitlab');
              }}
            />
          )}
        </div>
      )}

      {retryAvailable && <Notice tone="error">{authorizationFailure.text}</Notice>}

      {connections.length === 0 ? (
        form === null && (
          <p className="m-0 rounded-card border border-dashed border-line-strong px-4 py-6 text-center text-secondary text-ink-3">
            No source control connected yet.{' '}
            {providers.length > 0
              ? `Connect ${providers.map(({ provider }) => provider.label).join(' or ')} so workers can clone, push and open pull requests.`
              : 'Workers clone public repositories without credentials until one is connected.'}
          </p>
        )
      ) : (
        <ul aria-label="Connections" className="m-0 flex list-none flex-col gap-3 p-0">
          {connections.map((connection) => (
            <ConnectionCard
              key={connection.id}
              connection={connection}
              {...(organization === undefined ? {} : { organization })}
              now={now}
              highlighted={connection.id === highlighted}
              handoff={connection.id === handoff}
              encryptionAvailable={options?.encryptionAvailable}
              onChecked={update}
              onRemove={() => {
                remove.reset();
                setRemoving(connection);
              }}
            />
          ))}
        </ul>
      )}

      {options !== undefined && (
        <p className="m-0 text-secondary text-ink-3">
          Providers send you back to{' '}
          <span className="mono text-[12.5px]">{options.publicOrigin}</span>. Set ORCH_PUBLIC_ORIGIN
          on the server when that is not the address you use.
        </p>
      )}
      <p role="status" className="v2-sr-only">
        {announcement}
      </p>

      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.displayName ?? 'this connection'}?`}
        description={removing === null ? '' : removalDescription(removing)}
        confirmLabel="Remove"
        pendingLabel="Removing…"
        destructive
        pending={remove.isPending}
        error={remove.isError ? new Error(sourceControlErrorText(remove.error)) : null}
        onConfirm={() => {
          if (removing !== null) remove.mutate(removing);
        }}
        onClose={() => {
          setRemoving(null);
        }}
      />
    </section>
  );
}

/**
 * What removing a connection does, for its confirmation.
 *
 * @param connection - The connection.
 * @returns The description.
 */
function removalDescription(connection: SourceControlConnection): string {
  const label = providerLabel(connection.provider);
  const kept =
    connection.provider === 'github'
      ? 'The App stays on GitHub: delete it there, from its page.'
      : connection.provider === 'gitlab'
        ? 'The OAuth application stays on GitLab: delete it there.'
        : `What it created on ${label} stays there.`;
  return `Projects on ${connection.repositoryHost} stop using it at once, and the tokens it gave workers are revoked. ${kept}`;
}
