import type {
  CurrentOrganization,
  GitHubConnectionDetails,
  GitLabConnectionDetails,
  SourceControlConnection,
} from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { formatRelativeTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { FieldMessage } from '../project-settings/layout';
import {
  browserNavigation,
  checkSourceControlConnection,
  sourceControlErrorText,
  startGitLabAuthorization,
} from './api';
import {
  capabilityLabels,
  installationText,
  isOnService,
  limitationHasDetail,
  limitationText,
  providerLabel,
  reasonIsServerMessage,
  STATUS_TONES,
  statusReasonText,
} from './format';
import { RepositoryAccess } from './RepositoryAccess';
import { ProviderTile, StatusBadge } from './parts';
import { useBackForwardReset } from './use-back-forward-reset';

/** Classes of a link drawn as the primary button. */
const PRIMARY_LINK =
  'inline-flex h-[34px] flex-none items-center gap-1.5 rounded-control border border-black/25 bg-ink px-3 text-ui font-semibold whitespace-nowrap text-on-light no-underline shadow-primary hover:bg-white mobile:h-10';

/** Classes of a link drawn as the ghost button. */
const GHOST_LINK =
  'hov inline-flex h-[34px] flex-none items-center gap-2 rounded-control px-2.5 text-ui whitespace-nowrap text-ink-2 no-underline hover:text-ink-2 mobile:h-10';

/** Props of {@link ConnectionCard}. */
export interface ConnectionCardProps {
  /** The connection. */
  connection: SourceControlConnection;
  /** Current time, for "Checked 5 minutes ago". */
  now: number;
  /** The connection a provider's callback was about: drawn highlighted. */
  highlighted: boolean;
  /** Called with the connection after a check. */
  onChecked: (connection: SourceControlConnection) => void;
  /** Asks to remove it. */
  onRemove: () => void;
  /** Whether the server has an encryption key; undefined while not known. */
  encryptionAvailable?: boolean;
  /**
   * The GitLab connect form is authorizing this connection (the browser may
   * leave at any moment): its Authorize and Check now wait.
   */
  handoff?: boolean;
  /** Organization whose repository grants the admin can change. */
  organization?: CurrentOrganization;
}

/**
 * A row of the connection list: the provider's monogram, the name, the
 * provider and host, the status with its reason, what the connection reaches
 * (a GitHub App's installations, a GitLab user), what it offers and what it
 * does not (with why), and its actions: install or authorize when it waits
 * for the admin, check now, open on the provider, remove.
 *
 * @param props - Connection, time, highlight and handlers.
 * @returns The list item.
 */
export function ConnectionCard({
  connection,
  now,
  highlighted,
  onChecked,
  onRemove,
  encryptionAvailable,
  handoff = false,
  organization,
}: ConnectionCardProps) {
  const titleId = useId();
  const label = providerLabel(connection.provider);
  const reason = statusReasonText(connection, encryptionAvailable);
  const details = connection.details;
  const offers = capabilityLabels(connection);
  const [leaving, setLeaving] = useState(false);
  const [authorizeError, setAuthorizeError] = useState<string | null>(null);
  useBackForwardReset(() => {
    setLeaving(false);
  });

  const check = useMutation({
    mutationFn: () => checkSourceControlConnection(connection.id),
    onSuccess: onChecked,
  });
  const authorize = useMutation({
    mutationFn: () => startGitLabAuthorization(connection.id),
    onSuccess: (start) => {
      if (!isOnService(start.authorizeUrl, connection.baseUrl)) {
        setAuthorizeError(
          `The server answered an address that is not on ${connection.baseUrl}: the browser stays here.`,
        );
        return;
      }
      setLeaving(true);
      browserNavigation.assign(start.authorizeUrl);
    },
  });
  // A GitLab authorization in progress for this connection: this row's, the
  // connect form's (handoff), or the browser leaving for GitLab. Its OAuth
  // state lives on the server, so the row's other actions wait: a second
  // authorization, a check, and a removal (which would drop that state while
  // the browser still goes to GitLab).
  const authorizing = authorize.isPending || leaving || handoff;
  const actionError =
    authorizeError ??
    (authorize.isError ? sourceControlErrorText(authorize.error) : null) ??
    (check.isError ? sourceControlErrorText(check.error) : null);

  return (
    <li
      aria-labelledby={titleId}
      className={cx(
        'flex flex-col gap-3 rounded-card border bg-surface p-4 mobile:px-3.5',
        highlighted
          ? 'border-line-strong shadow-[0_0_0_1px_var(--color-line-strong)]'
          : 'border-line',
      )}
    >
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <ProviderTile provider={connection.provider} />
        <div className="flex min-w-0 flex-1 flex-col">
          <h4
            id={titleId}
            className="clip m-0 text-ui font-semibold"
            title={connection.displayName}
          >
            {connection.displayName}
          </h4>
          <span className="text-secondary text-ink-3">
            {label} · <span className="mono text-[12.5px]">{connection.repositoryHost}</span>
            {connection.source === 'environment' && ' · from the server’s environment'}
          </span>
        </div>
        <StatusBadge status={connection.status} />
      </div>

      {reason !== null && (
        <p className={cx('m-0 text-secondary', TONE_TEXT_CLASS[STATUS_TONES[connection.status]])}>
          {reason}
        </p>
      )}
      {connection.statusMessage !== null && !reasonIsServerMessage(connection) && (
        <p className="m-0 text-meta text-ink-3">
          {label} said: <q>{connection.statusMessage}</q>
        </p>
      )}

      <dl className="m-0 grid grid-cols-[96px_minmax(0,1fr)] gap-x-4 gap-y-2 text-secondary mobile:grid-cols-1 mobile:gap-y-1">
        {details.provider === 'github' && 'installations' in details && (
          <Fact term="Reaches">
            <GitHubReach details={details} />
          </Fact>
        )}
        {details.provider === 'gitlab' && 'user' in details && (
          <Fact term="Reaches">
            <GitLabReach details={details} />
          </Fact>
        )}
        <Fact term="Offers">
          {offers.length === 0 ? (
            <span className="text-ink-3">Nothing yet</span>
          ) : (
            <ul aria-label="Capabilities" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
              {offers.map((offer) => (
                <li key={offer}>
                  <Chip variant="neutral">{offer}</Chip>
                </li>
              ))}
            </ul>
          )}
        </Fact>
      </dl>

      {connection.limitations.length > 0 && (
        <ul aria-label="Limitations" className="m-0 flex list-none flex-col gap-1 p-0">
          {connection.limitations.map((limitation) => (
            <li
              key={`${limitation.capability}-${limitation.reason}`}
              className="text-secondary text-orange"
            >
              {limitationText(limitation, connection.provider)}
              {limitationHasDetail(limitation) && (
                <span className="block text-meta text-ink-3">{limitation.message}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-x-1 gap-y-2 border-t border-line pt-3">
        <span className="mr-auto pr-2 text-meta text-ink-3">
          {connection.checkedAt === null
            ? 'Not checked yet'
            : `Checked ${formatRelativeTime(connection.checkedAt, now)}`}
        </span>
        <PrimaryAction
          connection={connection}
          leaving={leaving || handoff}
          authorizing={authorize.isPending}
          onAuthorize={() => {
            setAuthorizeError(null);
            // Only a finished check's error: resetting a pending one would
            // detach it while its request goes on, and enable a second one.
            if (check.isError) check.reset();
            authorize.mutate();
          }}
        />
        {details.provider === 'github' && 'htmlUrl' in details && details.htmlUrl !== null && (
          <a
            href={details.htmlUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={GHOST_LINK}
          >
            <Icon name="external" />
            Open on GitHub
            <span className="v2-sr-only"> (new tab)</span>
          </a>
        )}
        <Button
          icon="refresh"
          aria-label={`Check ${connection.displayName} now`}
          disabled={check.isPending || authorizing}
          onClick={() => {
            // Only a finished authorization's error, never a pending request.
            if (authorize.isError) authorize.reset();
            setAuthorizeError(null);
            check.mutate();
          }}
          className="mobile:h-10"
        >
          {check.isPending ? 'Checking…' : 'Check now'}
        </Button>
        {connection.source === 'settings' && (
          <IconButton
            icon="trash"
            label={`Remove ${connection.displayName}`}
            aria-haspopup="dialog"
            disabled={authorizing}
            onClick={(event) => {
              event.currentTarget.focus();
              onRemove();
            }}
            className="mobile:size-10!"
          />
        )}
      </div>
      {connection.source === 'environment' && (
        <FieldMessage tone="note">
          Set by the server’s ORCH_GITHUB_* variables: change them to replace or remove it.
        </FieldMessage>
      )}
      {actionError !== null && <FieldMessage>{actionError}</FieldMessage>}
      {organization !== undefined && connection.status === 'connected' && (
        <RepositoryAccess connection={connection} organization={organization} />
      )}
    </li>
  );
}

/**
 * One term of a connection's facts.
 *
 * @param props - The term and its description.
 * @returns The pair.
 */
function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-ink-3">{term}</dt>
      <dd className="m-0 min-w-0 text-ink-2">{children}</dd>
    </>
  );
}

/**
 * Where a GitHub App is installed: each account, what it gave the App, and
 * the link to change the installation on GitHub.
 *
 * @param props - The App's details.
 * @returns The list, or "No installation yet".
 */
function GitHubReach({ details }: { details: GitHubConnectionDetails }) {
  if (details.installations.length === 0) {
    return <span className="text-ink-3">No installation yet</span>;
  }
  return (
    <ul aria-label="Installations" className="m-0 flex list-none flex-col gap-1 p-0">
      {details.installations.map((installation) => (
        <li key={installation.id} className="flex flex-wrap items-center gap-x-2">
          <span className={installation.suspended ? 'text-orange' : undefined}>
            {installationText(installation)}
          </span>
          {installation.manageUrl !== null && (
            <a
              href={installation.manageUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-meta"
            >
              Manage
              <span className="v2-sr-only"> {installation.account.login} on GitHub (new tab)</span>
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Whose projects a GitLab connection reaches: the user who authorized, the
 * scopes granted and GitLab's version.
 *
 * @param props - The connection's details.
 * @returns The facts, or "No user yet".
 */
function GitLabReach({ details }: { details: GitLabConnectionDetails }) {
  if (details.user === null) {
    return (
      <span className="text-ink-3">No user yet: authorize to choose whose projects it reaches</span>
    );
  }
  const user = details.user;
  const handle = `@${user.username}`;
  return (
    <span className="flex flex-col gap-0.5">
      <span>
        The projects of{' '}
        {user.webUrl === null ? (
          handle
        ) : (
          <a href={user.webUrl} target="_blank" rel="noopener noreferrer">
            {handle}
            <span className="v2-sr-only"> (new tab)</span>
          </a>
        )}
        {user.name !== '' && <span className="text-ink-3"> ({user.name})</span>}
      </span>
      <span className="text-meta text-ink-3">
        Scopes: {details.scopes.length === 0 ? 'none' : details.scopes.join(', ')}
        {details.version !== null && ` · GitLab ${details.version}`}
      </span>
    </span>
  );
}

/** Props of {@link PrimaryAction}. */
interface PrimaryActionProps {
  /** The connection. */
  connection: SourceControlConnection;
  /** The browser is leaving for the provider. */
  leaving: boolean;
  /** An authorization is being started. */
  authorizing: boolean;
  /** Starts a GitLab authorization. */
  onAuthorize: () => void;
}

/**
 * What the connection waits for, as its row's main action: install a GitHub
 * App installed nowhere (a link to GitHub's installation page), authorize a
 * GitLab connection (again, once connected).
 *
 * @param props - Connection, state and handler.
 * @returns The action, or nothing.
 */
function PrimaryAction({ connection, leaving, authorizing, onAuthorize }: PrimaryActionProps) {
  const details = connection.details;
  if (details.provider === 'github' && 'installUrl' in details) {
    if (details.installUrl === null || details.installations.length > 0) return null;
    return (
      <a href={details.installUrl} className={PRIMARY_LINK}>
        Install on GitHub
      </a>
    );
  }
  if (details.provider === 'gitlab' && connection.source === 'settings') {
    const connected = connection.status === 'connected';
    return (
      <Button
        variant={connected ? 'ghost' : 'primary'}
        disabled={authorizing || leaving}
        aria-label={`${connected ? 'Authorize again' : 'Authorize'} ${connection.displayName} on GitLab`}
        onClick={onAuthorize}
        className="mobile:h-10"
      >
        {leaving || authorizing
          ? 'Opening GitLab…'
          : connected
            ? 'Authorize again'
            : 'Authorize on GitLab'}
      </Button>
    );
  }
  return null;
}
