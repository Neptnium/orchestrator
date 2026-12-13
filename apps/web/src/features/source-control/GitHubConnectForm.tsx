import type { SourceControlOptions, SourceControlProviderInfo } from '@app/protocol';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { TextField } from '../../ui/TextField';
import { FieldMessage } from '../project-settings/layout';
import { browserNavigation, sourceControlErrorText, startGitHubApp } from './api';
import {
  checkGitHubDraft,
  isOnService,
  type GitHubDraftProblems,
  type GitHubOwner,
} from './format';
import { useBackForwardReset } from './use-back-forward-reset';

/** What the page says when the browser refuses to post the manifest (CSP `form-action`). */
export const MANIFEST_BLOCKED_TEXT =
  'The browser did not send the form to GitHub: this server’s security policy (form-action) does not allow it yet. Nothing was created on GitHub.';

/** Choices of the account that owns the App. */
const OWNERS: readonly { value: GitHubOwner; label: string; description: string }[] = [
  {
    value: 'personal',
    label: 'Personal account',
    description: 'The App belongs to your GitHub account.',
  },
  {
    value: 'organization',
    label: 'Organization',
    description: 'The App belongs to an organization you own.',
  },
];

/** Props of {@link GitHubConnectForm}. */
export interface GitHubConnectFormProps {
  /** The page's options (webhooks over https or not). */
  options: SourceControlOptions;
  /** GitHub as the options describe it (its default base URL). */
  provider: SourceControlProviderInfo;
  /** Closes the form. */
  onCancel: () => void;
}

/**
 * "Connect GitHub": the one-click App of docs/protocol.md ("GitHub:
 * one-click App"). The admin picks the account that will own the App (theirs,
 * or an organization by its login), the GitHub (github.com or an Enterprise
 * Server) and optionally the App's name. Continue asks the server for the
 * manifest, then posts it to GitHub as a form, as the contract says: GitHub
 * creates the App, then asks where to install it, and the browser comes back
 * to this page with the result.
 *
 * @param props - Options, provider and close handler.
 * @returns The form.
 */
export function GitHubConnectForm({ options, provider, onCancel }: GitHubConnectFormProps) {
  const [owner, setOwner] = useState<GitHubOwner>('personal');
  const [organization, setOrganization] = useState('');
  const [baseUrl, setBaseUrl] = useState(provider.defaultBaseUrl);
  const [appName, setAppName] = useState('');
  const [problems, setProblems] = useState<GitHubDraftProblems>({});
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'leaving'>('idle');
  const cleanup = useRef<(() => void) | null>(null);
  const busy = phase !== 'idle';

  useBackForwardReset(() => {
    setPhase('idle');
  });
  useEffect(
    () => () => {
      cleanup.current?.();
    },
    [],
  );

  const submit = async (): Promise<void> => {
    if (busy) return;
    setError(null);
    const checked = checkGitHubDraft({ baseUrl, owner, organization, appName });
    if (checked.request === null) {
      setProblems(checked.problems);
      return;
    }
    setProblems({});
    const target = checked.request.baseUrl ?? provider.defaultBaseUrl;
    setPhase('starting');
    try {
      const start = await startGitHubApp(checked.request);
      if (!isOnService(start.postUrl, target)) {
        setError(`The server answered an address that is not on ${target}: nothing was sent.`);
        setPhase('idle');
        return;
      }
      setPhase('leaving');
      cleanup.current = browserNavigation.postForm(
        start.postUrl,
        { manifest: JSON.stringify(start.manifest) },
        () => {
          cleanup.current = null;
          setError(MANIFEST_BLOCKED_TEXT);
          setPhase('idle');
        },
      );
    } catch (caught) {
      setError(sourceControlErrorText(caught));
      setPhase('idle');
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
      aria-label="Connect GitHub"
      onKeyDown={onKeyDown}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      className="flex flex-col gap-4 p-4 mobile:px-3.5"
    >
      <div className="flex flex-col gap-0.5">
        <h4 className="m-0 text-[15px]/5 font-semibold">Connect GitHub</h4>
        <p className="m-0 text-secondary text-ink-3">
          Creates a GitHub App for this server, with only the permissions it uses.
        </p>
      </div>

      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-1.5 p-0 text-secondary font-medium text-ink-2">
          Owner of the App
        </legend>
        <div className="grid grid-cols-2 gap-2 mobile:grid-cols-1">
          {OWNERS.map((choice, index) => (
            <label
              key={choice.value}
              className={cx(
                'hov flex cursor-pointer items-start gap-2.5 rounded-control border px-3 py-2.5 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ink-3',
                owner === choice.value ? 'border-line-strong bg-surface-2' : 'border-line',
              )}
            >
              <input
                type="radio"
                name="github-owner"
                value={choice.value}
                checked={owner === choice.value}
                disabled={busy}
                autoFocus={index === 0}
                onChange={() => {
                  setOwner(choice.value);
                }}
                className="mt-[3px] accent-ink outline-none"
              />
              <span className="flex flex-col">
                <span className="text-ui text-ink">{choice.label}</span>
                <span className="text-secondary text-ink-3">{choice.description}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {owner === 'organization' && (
        <TextField
          label="Organization login"
          value={organization}
          disabled={busy}
          error={problems.organization ?? null}
          hint="As in github.com/your-org. You must be an owner of the organization."
          placeholder="your-org"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setOrganization(event.target.value);
            setProblems((current) => ({ ...current, organization: undefined }));
          }}
          className="max-w-[420px] mobile:max-w-none mobile:[&_input]:h-10"
        />
      )}

      <TextField
        label="GitHub address"
        value={baseUrl}
        disabled={busy}
        error={problems.baseUrl ?? null}
        hint="github.com, or the address of your GitHub Enterprise Server."
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setBaseUrl(event.target.value);
          setProblems((current) => ({ ...current, baseUrl: undefined }));
        }}
        className="max-w-[420px] mobile:max-w-none [&_input]:font-code [&_input]:text-mono mobile:[&_input]:h-10"
      />

      <TextField
        label="App name (optional)"
        value={appName}
        disabled={busy}
        error={problems.appName ?? null}
        hint="Names are unique across GitHub; you can still change it on GitHub’s page."
        placeholder="Generated when empty"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setAppName(event.target.value);
          setProblems((current) => ({ ...current, appName: undefined }));
        }}
        className="max-w-[420px] mobile:max-w-none mobile:[&_input]:h-10"
      />

      <div className="flex flex-col gap-1.5 rounded-control border border-line px-3.5 py-3">
        <span className="text-secondary font-medium text-ink-2">What happens next</span>
        <ol className="m-0 flex list-decimal flex-col gap-1 pl-5 text-secondary text-ink-3">
          <li>
            GitHub shows the App to create. It asks for contents and pull requests (read and write),
            and checks, statuses and metadata (read only).
          </li>
          <li>GitHub asks where to install it: pick the accounts and repositories workers use.</li>
          <li>GitHub brings you back here, with the App connected.</li>
        </ol>
        {!options.github.webhooks && (
          <FieldMessage tone="warning">
            This server is not reached over https, so GitHub cannot send it events: it checks GitHub
            for changes instead.
          </FieldMessage>
        )}
      </div>

      {error !== null && <FieldMessage>{error}</FieldMessage>}

      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel} disabled={busy} className="h-[34px] mobile:h-10">
          Cancel
        </Button>
        <Button variant="primary" type="submit" disabled={busy} className="h-[34px] mobile:h-10">
          {phase === 'idle' ? 'Continue to GitHub' : 'Opening GitHub…'}
        </Button>
      </div>
    </form>
  );
}
