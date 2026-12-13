import {
  gitLabApplicationsUrl,
  normalizeSourceControlBaseUrl,
  repositoryHostOf,
  type SourceControlConnection,
  type SourceControlOptions,
  type SourceControlProviderInfo,
} from '@app/protocol';
import { useId, useState, type KeyboardEvent } from 'react';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { TextField } from '../../ui/TextField';
import { Toggle } from '../../ui/Toggle';
import { FieldMessage } from '../project-settings/layout';
import {
  browserNavigation,
  registerGitLab,
  sourceControlErrorText,
  startGitLabAuthorization,
} from './api';
import { checkGitLabDraft, isGitLabCom, isOnService, type GitLabDraftProblems } from './format';
import { CopyValue } from './parts';
import { useBackForwardReset } from './use-back-forward-reset';
import { useLoginRecovery } from './use-login-recovery';

/** Props of {@link GitLabConnectForm}. */
export interface GitLabConnectFormProps {
  /** The page's options (redirect URI and scopes to enter in GitLab). */
  options: SourceControlOptions;
  /** GitLab as the options describe it (gitlab.com as its default base URL). */
  provider: SourceControlProviderInfo;
  /** Called with the new connection once registered, before the authorization. */
  onRegistered: (connection: SourceControlConnection) => void;
  /**
   * Called when the connection is registered but its authorization could not
   * start: the form closes (the connection exists) and the page says why.
   */
  onAuthorizeFailed: (connection: SourceControlConnection, message: string) => void;
  /**
   * Called with the connection whose authorization the form starts, until
   * the browser leaves; with null once it gave up (a failure, or the page
   * restored by Back). The page keeps that connection's row from starting a
   * second authorization meanwhile.
   */
  onAuthorizing: (connectionId: string | null) => void;
  /** Closes the form. */
  onCancel: () => void;
}

/**
 * A numbered step of the form, as a heading (the number is read as "Step 1").
 *
 * @param props - Its number and title.
 * @returns The heading.
 */
function Step({ number, title }: { number: number; title: string }) {
  return (
    <h5 className="m-0 flex items-center gap-2 text-ui font-medium text-ink">
      <span
        aria-hidden="true"
        className="inline-flex size-5 flex-none items-center justify-center rounded-pill bg-surface-2 text-[11px] font-semibold text-ink-2"
      >
        {number}
      </span>
      <span>
        <span className="v2-sr-only">Step {number}: </span>
        {title}
      </span>
    </h5>
  );
}

/**
 * "Connect GitLab" (docs/protocol.md, "GitLab: OAuth application"): the
 * GitLab (gitlab.com or self-managed), the values to enter in a new OAuth
 * application there (redirect URI, scopes, confidential), the application's
 * ID and secret, then Register and authorize: the server stores the
 * application (the secret sealed, never shown again) and the browser goes to
 * GitLab to authorize it, then comes back to this page with the result.
 *
 * The secret is sent with a plain request (not as mutation variables, which
 * the query client keeps), cleared from the form as soon as it is sent, and
 * never put in the URL, storage or a log.
 *
 * @param props - Options, provider and handlers.
 * @returns The form.
 */
export function GitLabConnectForm({
  options,
  provider,
  onRegistered,
  onAuthorizeFailed,
  onAuthorizing,
  onCancel,
}: GitLabConnectFormProps) {
  const [baseUrl, setBaseUrl] = useState(provider.defaultBaseUrl);
  const [applicationId, setApplicationId] = useState('');
  const [secret, setSecret] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [push, setPush] = useState(false);
  const [problems, setProblems] = useState<GitLabDraftProblems>({});
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'registering' | 'authorizing' | 'leaving'>('idle');
  const pushLabelId = useId();
  const pushDescriptionId = useId();
  const busy = phase !== 'idle';
  const selfManaged = !isGitLabCom(baseUrl, provider.defaultBaseUrl);
  const normalized = normalizeSourceControlBaseUrl(baseUrl);
  const scopes = push && selfManaged ? options.gitlab.externalBotScopes : options.gitlab.scopes;

  useBackForwardReset(() => {
    setPhase('idle');
    onAuthorizing(null);
  });
  const recoverLogin = useLoginRecovery();

  const submit = async (): Promise<void> => {
    if (busy) return;
    setError(null);
    const checked = checkGitLabDraft(
      { baseUrl, applicationId, secret, displayName, pushThroughExternalBots: push },
      provider.defaultBaseUrl,
    );
    if (checked.request === null) {
      setProblems(checked.problems);
      return;
    }
    setProblems({});
    // The secret leaves the form's state now: whatever the answer, it is not kept.
    setSecret('');
    setPhase('registering');
    let connection: SourceControlConnection;
    try {
      connection = await registerGitLab(checked.request);
    } catch (caught) {
      if (recoverLogin(caught)) return;
      setError(`${sourceControlErrorText(caught)} Enter the secret again to retry.`);
      setPhase('idle');
      return;
    }
    onRegistered(connection);
    onAuthorizing(connection.id);
    setPhase('authorizing');
    try {
      const start = await startGitLabAuthorization(connection.id);
      if (!isOnService(start.authorizeUrl, connection.baseUrl)) {
        onAuthorizing(null);
        onAuthorizeFailed(
          connection,
          `The server answered an address that is not on ${connection.baseUrl}: the browser stays here.`,
        );
        return;
      }
      setPhase('leaving');
      browserNavigation.assign(start.authorizeUrl);
    } catch (caught) {
      onAuthorizing(null);
      if (recoverLogin(caught)) return;
      onAuthorizeFailed(connection, sourceControlErrorText(caught));
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (!busy) onCancel();
  };

  return (
    <form
      noValidate
      aria-label="Connect GitLab"
      onKeyDown={onKeyDown}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      className="flex flex-col gap-4 p-4 mobile:px-3.5"
    >
      <div className="flex flex-col gap-0.5">
        <h4 className="m-0 text-[15px]/5 font-semibold">Connect GitLab</h4>
        <p className="m-0 text-secondary text-ink-3">
          Through an OAuth application you create on GitLab, then authorize.
        </p>
      </div>

      <TextField
        label="GitLab address"
        value={baseUrl}
        disabled={busy}
        error={problems.baseUrl ?? null}
        hint="gitlab.com, or the address of your self-managed GitLab."
        inputMode="url"
        autoFocus
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setBaseUrl(event.target.value);
          setProblems((current) => ({ ...current, baseUrl: undefined }));
        }}
        className="max-w-[420px] mobile:max-w-none [&_input]:font-code [&_input]:text-mono mobile:[&_input]:h-10"
      />

      <section aria-label="Create the application on GitLab" className="flex flex-col gap-2.5">
        <Step number={1} title="Create an OAuth application on GitLab" />
        <p className="m-0 text-secondary text-ink-3">
          In your user settings (Applications), a group’s, or the Admin area of a self-managed
          GitLab.{' '}
          {normalized !== null && (
            <a href={gitLabApplicationsUrl(normalized)} target="_blank" rel="noopener noreferrer">
              Open Applications on {repositoryHostOf(normalized)}
              <Icon name="external" size={12} className="ml-0.5 inline align-[-1px]" />
              <span className="v2-sr-only"> (new tab)</span>
            </a>
          )}
        </p>
        <dl className="m-0 grid grid-cols-[120px_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 rounded-control border border-line px-3.5 py-3 text-secondary mobile:grid-cols-1 mobile:gap-y-0.5">
          <dt className="text-ink-3">Redirect URI</dt>
          <dd className="m-0 min-w-0 mobile:mb-1.5">
            <CopyValue label="Redirect URI" value={options.gitlab.redirectUri} />
          </dd>
          <dt className="text-ink-3">Scopes</dt>
          <dd className="m-0 min-w-0 mobile:mb-1.5">
            <CopyValue label="Scopes" value={scopes.join(' ')} />
          </dd>
          <dt className="text-ink-3">Confidential</dt>
          <dd className="m-0 text-ink-2">Yes (leave it ticked)</dd>
        </dl>
      </section>

      <section aria-label="Enter the application" className="flex flex-col gap-3">
        <Step number={2} title="Enter what GitLab shows" />
        <div className="grid grid-cols-2 gap-3 mobile:grid-cols-1">
          <TextField
            label="Application ID"
            value={applicationId}
            disabled={busy}
            error={problems.applicationId ?? null}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setApplicationId(event.target.value);
              setProblems((current) => ({ ...current, applicationId: undefined }));
            }}
            className="[&_input]:font-code [&_input]:text-mono mobile:[&_input]:h-10"
          />
          <TextField
            label="Secret"
            type="password"
            value={secret}
            disabled={busy}
            error={problems.secret ?? null}
            hint="Write-only: stored encrypted, never shown again."
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setSecret(event.target.value);
              setProblems((current) => ({ ...current, secret: undefined }));
            }}
            className="[&_input]:font-code [&_input]:text-mono mobile:[&_input]:h-10"
          />
        </div>
        <TextField
          label="Display name (optional)"
          value={displayName}
          disabled={busy}
          error={problems.displayName ?? null}
          placeholder={normalized === null ? 'The host' : repositoryHostOf(normalized)}
          autoComplete="off"
          onChange={(event) => {
            setDisplayName(event.target.value);
            setProblems((current) => ({ ...current, displayName: undefined }));
          }}
          className="max-w-[420px] mobile:max-w-none mobile:[&_input]:h-10"
        />
        {selfManaged && (
          <div className="flex items-start gap-4 rounded-control border border-line px-3.5 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span id={pushLabelId} className="text-ui text-ink">
                Let workers push (External bots)
              </span>
              <span id={pushDescriptionId} className="text-secondary text-ink-3">
                A self-managed GitLab lets a project token read every Internal project, so workers
                only fetch. With this, the server marks each token’s bot user External, which
                confines it to one project: an administrator must authorize, and the server then
                holds an administrator’s token.
              </span>
            </div>
            <Toggle
              checked={push}
              disabled={busy}
              onCheckedChange={setPush}
              aria-labelledby={pushLabelId}
              aria-describedby={pushDescriptionId}
              touchTarget
            />
          </div>
        )}
      </section>

      <section aria-label="Authorize" className="flex flex-col gap-1.5">
        <Step number={3} title="Authorize" />
        <p className="m-0 text-secondary text-ink-3">
          GitLab asks you to authorize the application, then brings you back here.
          {push && selfManaged && ' Authorize as an administrator.'}
        </p>
      </section>

      {error !== null && <FieldMessage>{error}</FieldMessage>}

      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel} disabled={busy} className="h-[34px] mobile:h-10">
          Cancel
        </Button>
        <Button variant="primary" type="submit" disabled={busy} className="h-[34px] mobile:h-10">
          {phase === 'idle'
            ? 'Register and authorize'
            : phase === 'registering'
              ? 'Registering…'
              : 'Opening GitLab…'}
        </Button>
      </div>
    </form>
  );
}
