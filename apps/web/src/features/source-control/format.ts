import {
  changeRequestTerms,
  GitHubAppNameSchema,
  GitHubOrganizationSchema,
  GitLabApplicationIdSchema,
  GitLabApplicationSecretSchema,
  isKnownSourceControlProvider,
  MAX_SOURCE_CONTROL_DISPLAY_NAME_LENGTH,
  MIN_SECRET_LENGTH,
  normalizeSourceControlBaseUrl,
  SOURCE_CONTROL_PROVIDER_PROFILES,
  type GitHubInstallation,
  type RegisterGitLabRequest,
  type SourceControlCallbackErrorCode,
  type SourceControlConnection,
  type SourceControlConnectionStatus,
  type SourceControlLimitation,
  type SourceControlRedirectOutcome,
  type StartGitHubAppRequest,
} from '@app/protocol';
import type { StatusTone } from '../../ui/tone';
import {
  ENCRYPTION_KEY_FIX_TEXT,
  ENCRYPTION_KEY_ROTATION_TEXT,
} from '../project-settings/encryption-key';

/*
 * Words of the source control page (docs/protocol.md, "Source control"):
 * labels of statuses, reasons, capabilities and limitations, the messages of
 * a browser callback, and the checks of the two connect forms. Pure, so the
 * page and the tests share them. A value this client does not know (a newer
 * server's reason, capability or provider) gets no invented meaning: the
 * server's own message, or nothing.
 */

/**
 * Returns the name shown for a provider.
 *
 * @param provider - A provider name, known or not.
 * @returns "GitHub", "GitLab", or the name as the server sent it.
 */
export function providerLabel(provider: string): string {
  return isKnownSourceControlProvider(provider)
    ? SOURCE_CONTROL_PROVIDER_PROFILES[provider].label
    : provider;
}

/** Label of each connection status. */
export const STATUS_LABELS: Readonly<Record<SourceControlConnectionStatus, string>> = {
  connected: 'Connected',
  action_required: 'Action required',
  error: 'Error',
};

/** Colour of each connection status (SPEC.md status hues: ready, needs input, failed). */
export const STATUS_TONES: Readonly<Record<SourceControlConnectionStatus, StatusTone>> = {
  connected: 'green',
  action_required: 'orange',
  error: 'red',
};

/**
 * Explains why a connection is not connected, and what the admin does.
 *
 * @param connection - The connection.
 * @param encryptionAvailable - Whether the server has an encryption key
 *   (`SourceControlOptions.encryptionAvailable`), undefined when not known.
 *   `key_unavailable` (sealed with a key the server does not have) is the
 *   last check's: with a key now, the key may have been put back since, so
 *   the text asks for a check first and offers rotation if it fails again.
 *   Without a key, the former key goes back. A damaged secret
 *   (`secret_damaged`) gets the check and connecting again, never rotation.
 * @returns The sentence for a reason this client knows; else the server's
 *   message; null when the connection is connected.
 */
export function statusReasonText(
  connection: SourceControlConnection,
  encryptionAvailable?: boolean,
): string | null {
  if (connection.statusReason === null) return null;
  const label = providerLabel(connection.provider);
  switch (connection.statusReason) {
    case 'install_required':
      return 'Installed on no account yet. Install the App on the accounts whose repositories workers use.';
    case 'install_requested':
      return 'Installation requested: an owner of the organization must approve it on GitHub.';
    case 'authorization_required':
      return `Not authorized yet. Authorize it on ${label} to finish connecting.`;
    case 'credentials_rejected':
      return connection.provider === 'gitlab'
        ? 'GitLab refuses the application (it was deleted, or its secret renewed). Remove this connection and connect GitLab again.'
        : `${label} refuses the stored credentials (the App was deleted, or its key revoked). Remove this connection and connect ${label} again.`;
    case 'authorization_revoked':
      return `${label} refused to renew the authorization: it was revoked. Authorize again.`;
    case 'key_unavailable':
      return encryptionAvailable === true
        ? `At the last check, the server did not have the key that sealed the stored secrets (ORCH_ENVIRONMENT_KEY). If you put that key back since, use Check now. If the check fails again, ${ENCRYPTION_KEY_ROTATION_TEXT} Without that key, remove this connection and connect it again. See apps/server/README.md, “Encryption key”.`
        : `At the last check, the server could not open the stored secrets: its encryption key (ORCH_ENVIRONMENT_KEY) is missing, or is not the one that sealed them. ${ENCRYPTION_KEY_FIX_TEXT} Then use Check now.`;
    case 'secret_damaged':
      return 'At the last check, a stored secret did not open with the server’s key: it is damaged or does not belong to this connection. Use Check now to try again; if it fails again, remove this connection and connect it again.';
    case 'host_unavailable':
      return `${label} did not answer at the last check. The next successful check clears this.`;
    default:
      return connection.statusMessage ?? 'This connection needs attention.';
  }
}

/**
 * Tells whether {@link statusReasonText} already is the server's message, so
 * it is not shown twice.
 *
 * @param connection - The connection.
 * @returns True for a status reason this client does not know.
 */
export function reasonIsServerMessage(connection: SourceControlConnection): boolean {
  switch (connection.statusReason) {
    case null:
    case 'install_required':
    case 'install_requested':
    case 'authorization_required':
    case 'credentials_rejected':
    case 'authorization_revoked':
    case 'key_unavailable':
    case 'secret_damaged':
    case 'host_unavailable':
      return false;
    default:
      return true;
  }
}

/**
 * Names a capability for people.
 *
 * @param capability - A capability name, known or not.
 * @param provider - The connection's provider, for its word for a change
 *   request ("Merge requests" on GitLab).
 * @returns The label, or null for a capability this client does not know
 *   (read as absent).
 */
export function capabilityLabel(capability: string, provider: string): string | null {
  switch (capability) {
    case 'repository_fetch':
      return 'Clone and fetch';
    case 'repository_push':
      return 'Push';
    case 'branches':
      return 'Branches';
    case 'change_requests': {
      const noun = changeRequestTerms(provider).noun;
      return `${noun.charAt(0).toUpperCase()}${noun.slice(1)}s`;
    }
    case 'checks':
      return 'Checks';
    case 'reviews':
      return 'Reviews';
    case 'webhooks':
      return 'Webhooks';
    default:
      return null;
  }
}

/**
 * The capabilities a connection declares that this client knows, labelled,
 * in the server's order.
 *
 * @param connection - The connection.
 * @returns Their labels.
 */
export function capabilityLabels(connection: SourceControlConnection): string[] {
  return connection.capabilities
    .map((capability) => capabilityLabel(capability, connection.provider))
    .filter((label) => label !== null);
}

/**
 * Explains a limitation: which capability is missing, and why.
 *
 * @param limitation - The limitation.
 * @param provider - The connection's provider.
 * @returns For example "Push unavailable: …". A reason this client does
 *   not know reads as the server's message.
 */
export function limitationText(limitation: SourceControlLimitation, provider: string): string {
  const capability = capabilityLabel(limitation.capability, provider) ?? limitation.capability;
  const label = providerLabel(provider);
  let why: string;
  switch (limitation.reason) {
    case 'push_not_confined':
      why = `${label} cannot be shown to confine a push token to one project on this instance, so workers clone and fetch only. Push through External bots (an administrator's authorization) allows it.`;
      break;
    case 'admin_required':
      why =
        'push through External bots needs an administrator who authorized with the admin_mode scope. Authorize again as an administrator.';
      break;
    case 'webhook_secret_missing':
      why = `the server holds no webhook secret for this App, so it polls ${label} for changes.`;
      break;
    case 'push_refused':
      why = `${label} refused a push credential within the last hour, so workers fetch only.`;
      break;
    default:
      why = limitation.message ?? 'not offered by this connection.';
  }
  return `${capability} unavailable: ${why}`;
}

/**
 * Tells whether a limitation's message adds to {@link limitationText}.
 *
 * @param limitation - The limitation.
 * @returns True when the reason is known and the server sent a message.
 */
export function limitationHasDetail(limitation: SourceControlLimitation): boolean {
  if (limitation.message === null) return false;
  return ['push_not_confined', 'admin_required', 'webhook_secret_missing', 'push_refused'].includes(
    limitation.reason,
  );
}

/**
 * Describes one installation of a GitHub App: whose, and what it reaches.
 *
 * @param installation - The installation.
 * @returns For example "example (organization) · selected repositories".
 */
export function installationText(installation: GitHubInstallation): string {
  const kind = installation.account.type === 'organization' ? 'organization' : 'user';
  const reach =
    installation.repositorySelection === 'all' ? 'all repositories' : 'selected repositories';
  const suspended = installation.suspended ? ' · suspended' : '';
  return `${installation.account.login} (${kind}) · ${reach}${suspended}`;
}

/**
 * The message of a browser callback that failed (`?error=`).
 *
 * @param code - The error code.
 * @returns What happened and what to do.
 */
export function callbackErrorText(code: SourceControlCallbackErrorCode): string {
  switch (code) {
    case 'admin_required':
      return 'The connection was not finished: log in as the admin who started it, then start it again.';
    case 'state_invalid':
      return 'This link does not belong to a connection the server started. Start the connection again.';
    case 'state_expired':
      return 'The connection took too long and expired. Start it again.';
    case 'state_used':
      return 'This link was already used (a reload, or a second tab). If the connection is not listed below, start it again.';
    case 'denied':
      return 'The authorization was refused on GitLab. Authorize again to connect.';
    case 'conversion_failed':
      return 'GitHub refused to finish creating the App: its code expired or was already used. Start again. If GitHub created an App, delete it on GitHub.';
    case 'token_exchange_failed':
      return 'GitLab refused the authorization: check the application ID, the secret and the redirect URI of the application, then authorize again.';
    case 'encryption_key_missing':
      return `The server lost its encryption key (ORCH_ENVIRONMENT_KEY), so it stored nothing. ${ENCRYPTION_KEY_FIX_TEXT} Then start again.`;
    case 'host_unavailable':
      return 'The provider did not answer. Try again in a moment.';
    case 'internal':
      return 'Something went wrong on the server. Start again. If GitHub created an App meanwhile, delete it on GitHub: the server log names it.';
  }
}

/**
 * The message of a browser callback that succeeded (`?outcome=`).
 *
 * @param outcome - What the callback achieved.
 * @param connection - The connection it was about, when the page has it.
 * @returns The message.
 */
export function outcomeText(
  outcome: SourceControlRedirectOutcome,
  connection: SourceControlConnection | undefined,
): string {
  const name = connection?.displayName;
  switch (outcome) {
    case 'installed':
      if (connection !== undefined && connection.status !== 'connected') {
        return `${connection.displayName} was installed, and is not connected yet: see its status below.`;
      }
      return name === undefined
        ? 'GitHub App installed. Workers can use its repositories.'
        : `${name} is installed and connected. Workers can use its repositories.`;
    case 'install_requested':
      return 'Installation requested: an owner of the organization must approve it on GitHub. The connection updates once they do.';
    case 'authorized':
      return name === undefined
        ? 'GitLab authorized. Workers can use its projects.'
        : `${name} is authorized. Workers can use its projects.`;
  }
}

/** Who owns a GitHub App created from the page. */
export type GitHubOwner = 'personal' | 'organization';

/** What the GitHub connect form holds. */
export interface GitHubDraft {
  /** Base URL as typed (github.com or a GitHub Enterprise Server). */
  baseUrl: string;
  /** The admin's own account, or an organization. */
  owner: GitHubOwner;
  /** Organization login as typed; read only for `organization`. */
  organization: string;
  /** App name as typed; empty for the server's default. */
  appName: string;
}

/** Problems of a {@link GitHubDraft}, by field. */
export interface GitHubDraftProblems {
  /** Of the base URL. */
  baseUrl?: string;
  /** Of the organization login. */
  organization?: string;
  /** Of the App name. */
  appName?: string;
}

/** Message of a base URL that is not one ({@link normalizeSourceControlBaseUrl}). */
const BASE_URL_PROBLEM =
  'Enter the https address of the service, for example https://gitlab.example.com, without a path.';

/**
 * Checks the GitHub connect form, and builds its request.
 *
 * @param draft - The form's values.
 * @returns The problems by field, or the request when there are none.
 */
export function checkGitHubDraft(
  draft: GitHubDraft,
):
  | { problems: GitHubDraftProblems; request: null }
  | { problems: null; request: StartGitHubAppRequest } {
  const problems: GitHubDraftProblems = {};
  const baseUrl = normalizeSourceControlBaseUrl(draft.baseUrl);
  if (baseUrl === null) problems.baseUrl = BASE_URL_PROBLEM;
  const organization = draft.organization.trim();
  if (draft.owner === 'organization') {
    if (organization === '') problems.organization = 'Enter the organization’s login.';
    else if (!GitHubOrganizationSchema.safeParse(organization).success) {
      problems.organization =
        'An organization login has letters, digits, hyphens and underscores only.';
    }
  }
  const appName = draft.appName.trim();
  if (appName !== '' && !GitHubAppNameSchema.safeParse(appName).success) {
    problems.appName = 'At most 34 characters.';
  }
  if (baseUrl === null || Object.keys(problems).length > 0) return { problems, request: null };
  return {
    problems: null,
    request: {
      baseUrl,
      organization: draft.owner === 'organization' ? organization : null,
      appName: appName === '' ? null : appName,
    },
  };
}

/** What the GitLab connect form holds. */
export interface GitLabDraft {
  /** Base URL as typed (gitlab.com or a self-managed GitLab). */
  baseUrl: string;
  /** The OAuth application's ID. */
  applicationId: string;
  /** The application's secret: write-only. */
  secret: string;
  /** Display name; empty for the host. */
  displayName: string;
  /** Push through External bots (not for gitlab.com). */
  pushThroughExternalBots: boolean;
}

/** Problems of a {@link GitLabDraft}, by field. */
export interface GitLabDraftProblems {
  /** Of the base URL. */
  baseUrl?: string;
  /** Of the application ID. */
  applicationId?: string;
  /** Of the secret. */
  secret?: string;
  /** Of the display name. */
  displayName?: string;
}

/**
 * Tells whether a base URL is gitlab.com, where push needs no opt-in.
 *
 * @param baseUrl - Base URL as typed.
 * @param gitLabCom - gitlab.com's base URL (the provider's default).
 * @returns True when it normalises to gitlab.com, or is not a base URL yet.
 */
export function isGitLabCom(baseUrl: string, gitLabCom: string): boolean {
  const normalized = normalizeSourceControlBaseUrl(baseUrl);
  return normalized === null || normalized === normalizeSourceControlBaseUrl(gitLabCom);
}

/**
 * Checks the GitLab connect form, and builds its request.
 *
 * @param draft - The form's values.
 * @param gitLabCom - gitlab.com's base URL, where the External bots opt-in
 *   does not apply.
 * @returns The problems by field, or the request when there are none.
 */
export function checkGitLabDraft(
  draft: GitLabDraft,
  gitLabCom: string,
):
  | { problems: GitLabDraftProblems; request: null }
  | { problems: null; request: RegisterGitLabRequest } {
  const problems: GitLabDraftProblems = {};
  const baseUrl = normalizeSourceControlBaseUrl(draft.baseUrl);
  if (baseUrl === null) problems.baseUrl = BASE_URL_PROBLEM;
  const applicationId = draft.applicationId.trim();
  if (applicationId === '') problems.applicationId = 'Enter the application ID GitLab shows.';
  else if (!GitLabApplicationIdSchema.safeParse(applicationId).success) {
    problems.applicationId =
      'An application ID has letters, digits, dots, hyphens and underscores only.';
  }
  const secret = draft.secret.trim();
  if (secret === '') problems.secret = 'Enter the secret GitLab shows.';
  else if (secret.length < MIN_SECRET_LENGTH) {
    problems.secret = `At least ${String(MIN_SECRET_LENGTH)} characters.`;
  } else if (!GitLabApplicationSecretSchema.safeParse(secret).success) {
    problems.secret = 'A secret has no spaces.';
  }
  const displayName = draft.displayName.trim();
  if (displayName.length > MAX_SOURCE_CONTROL_DISPLAY_NAME_LENGTH) {
    problems.displayName = `At most ${String(MAX_SOURCE_CONTROL_DISPLAY_NAME_LENGTH)} characters.`;
  }
  if (baseUrl === null || Object.keys(problems).length > 0) return { problems, request: null };
  return {
    problems: null,
    request: {
      baseUrl,
      applicationId,
      secret,
      displayName: displayName === '' ? null : displayName,
      pushThroughExternalBots: draft.pushThroughExternalBots && !isGitLabCom(baseUrl, gitLabCom),
    },
  };
}

/**
 * Tells whether an address the server answered is on the service the admin
 * chose: the browser sends a manifest or an authorization only there.
 *
 * @param url - The address (`postUrl`, `authorizeUrl`).
 * @param baseUrl - The service's base URL.
 * @returns True when both have the same origin.
 */
export function isOnService(url: string, baseUrl: string): boolean {
  const target = URL.parse(url);
  const service = normalizeSourceControlBaseUrl(baseUrl);
  return target !== null && service !== null && target.origin === service;
}
