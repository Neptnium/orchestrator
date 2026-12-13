import {
  SOURCE_CONTROL_CALLBACK_ERROR_CODES,
  SOURCE_CONTROL_STATUS_REASONS,
  SourceControlConnectionSchema,
  type SourceControlConnection,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  ENCRYPTION_KEY_FIX_TEXT,
  ENCRYPTION_KEY_ROTATION_TEXT,
  RECREATE_SERVER_COMMAND,
} from '../project-settings/encryption-key';
import {
  GITHUB_APP_ID,
  GITHUB_PENDING_ID,
  GITLAB_CONNECTED_ID,
  sourceControlConnections,
} from '../../../test/fixtures/v2/source-control/data.ts';
import {
  callbackErrorText,
  capabilityLabel,
  capabilityLabels,
  checkGitHubDraft,
  checkGitLabDraft,
  installationText,
  isGitLabCom,
  isOnService,
  limitationHasDetail,
  limitationText,
  outcomeText,
  providerLabel,
  reasonIsServerMessage,
  statusReasonText,
} from './format';

/**
 * A sample connection by id.
 *
 * @param id - Its id.
 * @returns The connection.
 */
function sample(id: string): SourceControlConnection {
  const found = sourceControlConnections.find((connection) => connection.id === id);
  if (found === undefined) throw new Error(`No sample ${id}`);
  return found;
}

/**
 * A connection of a provider this client does not know, with an unknown
 * capability and status reason.
 */
const future = SourceControlConnectionSchema.parse({
  ...sample(GITHUB_APP_ID),
  provider: 'forgejo',
  capabilities: ['repository_fetch', 'merge_queue'],
  limitations: [{ capability: 'merge_queue', reason: 'plan_required', message: 'Paid plan only' }],
  status: 'error',
  statusReason: 'quota_exceeded',
  statusMessage: 'The instance is over its quota.',
  details: { provider: 'forgejo' },
});

const GITLAB_COM = 'https://gitlab.com';

describe('labels', () => {
  it('names known providers and keeps an unknown one as sent', () => {
    expect(providerLabel('github')).toBe('GitHub');
    expect(providerLabel('gitlab')).toBe('GitLab');
    expect(providerLabel('forgejo')).toBe('forgejo');
  });

  it('labels capabilities with the provider’s word for a change request, and drops unknown ones', () => {
    expect(capabilityLabel('change_requests', 'github')).toBe('Pull requests');
    expect(capabilityLabel('change_requests', 'gitlab')).toBe('Merge requests');
    expect(capabilityLabel('change_requests', 'forgejo')).toBe('Change requests');
    expect(capabilityLabel('repository_fetch', 'gitlab')).toBe('Clone and fetch');
    expect(capabilityLabel('merge_queue', 'github')).toBeNull();
    expect(capabilityLabels(future)).toEqual(['Clone and fetch']);
    expect(capabilityLabels(sample(GITLAB_CONNECTED_ID))).toEqual([
      'Clone and fetch',
      'Branches',
      'Merge requests',
      'Checks',
      'Reviews',
    ]);
  });

  it('describes an installation: whose, what it reaches, and whether it is suspended', () => {
    const installation = {
      id: '1',
      account: { login: 'cctf-team', type: 'organization' as const },
      repositorySelection: 'selected' as const,
      suspended: false,
      manageUrl: null,
    };
    expect(installationText(installation)).toBe('cctf-team (organization) · selected repositories');
    expect(
      installationText({
        ...installation,
        account: { login: 'you', type: 'user' },
        repositorySelection: 'all',
        suspended: true,
      }),
    ).toBe('you (user) · all repositories · suspended');
  });
});

describe('status reasons', () => {
  it('has no reason for a connected connection', () => {
    expect(statusReasonText(sample(GITHUB_APP_ID))).toBeNull();
    expect(reasonIsServerMessage(sample(GITHUB_APP_ID))).toBe(false);
  });

  it('explains every reason this client knows, by provider where it differs', () => {
    const texts = SOURCE_CONTROL_STATUS_REASONS.map((reason) => {
      const connection = SourceControlConnectionSchema.parse({
        ...sample(GITHUB_PENDING_ID),
        status:
          reason.endsWith('_required') || reason === 'install_requested'
            ? 'action_required'
            : 'error',
        statusReason: reason,
      });
      expect(reasonIsServerMessage(connection)).toBe(false);
      return statusReasonText(connection);
    });
    expect(new Set(texts).size).toBe(SOURCE_CONTROL_STATUS_REASONS.length);
    for (const text of texts) expect(text).toMatch(/\.$/);
    const gitLabRejected = SourceControlConnectionSchema.parse({
      ...sample(GITLAB_CONNECTED_ID),
      status: 'error',
      statusReason: 'credentials_rejected',
    });
    expect(statusReasonText(gitLabRejected)).toContain('GitLab refuses the application');
    expect(texts[SOURCE_CONTROL_STATUS_REASONS.indexOf('credentials_rejected')]).toContain(
      'the App was deleted',
    );
    expect(texts[SOURCE_CONTROL_STATUS_REASONS.indexOf('key_unavailable')]).toContain(
      ENCRYPTION_KEY_FIX_TEXT,
    );
  });

  it('sends a wrong key to rotation and a missing one to restoring it', () => {
    const unreadable = SourceControlConnectionSchema.parse({
      ...sample(GITHUB_APP_ID),
      status: 'error',
      statusReason: 'key_unavailable',
    });
    // The server has a key now. The status is the last check's: the key may
    // have been put back since, so check again before rotating anything.
    const wrongKey = statusReasonText(unreadable, true);
    expect(wrongKey).toMatch(
      /^At the last check, the server did not have the key that sealed the stored secrets \(ORCH_ENVIRONMENT_KEY\)\. If you put that key back since, use Check now\. If the check fails again, add the key that sealed them to ORCH_ENVIRONMENT_PREVIOUS_KEYS/,
    );
    expect(wrongKey).toContain(ENCRYPTION_KEY_ROTATION_TEXT);
    expect(wrongKey).toContain('Without that key, remove this connection and connect it again.');
    // The right key, a damaged secret: check again, then connect again; no rotation.
    const damaged = statusReasonText(
      SourceControlConnectionSchema.parse({ ...unreadable, statusReason: 'secret_damaged' }),
      true,
    );
    expect(damaged).toBe(
      'At the last check, a stored secret did not open with the server’s key: it is damaged or does not belong to this connection. Use Check now to try again; if it fails again, remove this connection and connect it again.',
    );
    expect(damaged).not.toContain('ORCH_ENVIRONMENT_PREVIOUS_KEYS');
    expect(ENCRYPTION_KEY_ROTATION_TEXT).toContain('ORCH_ENVIRONMENT_PREVIOUS_KEYS');
    expect(ENCRYPTION_KEY_ROTATION_TEXT).toContain(RECREATE_SERVER_COMMAND);
    // No key (or not known yet): put the former key back before making a new one.
    for (const available of [false, undefined]) {
      const missing = statusReasonText(unreadable, available);
      expect(missing).toMatch(/^At the last check, the server could not open the stored secrets/);
      expect(missing).toContain(ENCRYPTION_KEY_FIX_TEXT);
      expect(missing).toMatch(/ Then use Check now\.$/);
    }
    expect(ENCRYPTION_KEY_FIX_TEXT).toMatch(
      /^If this server stored values or connections before, put back the key it used/,
    );
    expect(ENCRYPTION_KEY_FIX_TEXT).toContain(RECREATE_SERVER_COMMAND);
    expect(RECREATE_SERVER_COMMAND).toBe(
      'docker compose -f deploy/compose/docker-compose.yml up -d',
    );
  });

  it('shows the server’s message for a reason it does not know', () => {
    expect(statusReasonText(future)).toBe('The instance is over its quota.');
    expect(reasonIsServerMessage(future)).toBe(true);
    expect(statusReasonText({ ...future, statusMessage: null })).toBe(
      'This connection needs attention.',
    );
  });
});

describe('limitations', () => {
  it('says which capability is missing and why, for each known reason', () => {
    const text = (reason: string, provider = 'gitlab') =>
      limitationText({ capability: 'repository_push', reason, message: null }, provider);
    expect(text('push_not_confined')).toMatch(/^Push unavailable: GitLab cannot be shown/);
    expect(text('admin_required')).toContain('admin_mode');
    expect(text('push_refused')).toContain('within the last hour');
    expect(
      limitationText(
        { capability: 'webhooks', reason: 'webhook_secret_missing', message: null },
        'github',
      ),
    ).toBe(
      'Webhooks unavailable: the server holds no webhook secret for this App, so it polls GitHub for changes.',
    );
  });

  it('reads an unknown reason as the server’s message, and shows a known reason’s message as detail', () => {
    const [unknown] = future.limitations;
    if (unknown === undefined) throw new Error('No limitation');
    expect(limitationText(unknown, 'forgejo')).toBe('merge_queue unavailable: Paid plan only');
    expect(limitationHasDetail(unknown)).toBe(false);
    expect(
      limitationText({ capability: 'checks', reason: 'plan_required', message: null }, 'github'),
    ).toBe('Checks unavailable: not offered by this connection.');
    expect(
      limitationHasDetail({
        capability: 'repository_push',
        reason: 'push_refused',
        message: 'gitlab.com Free has no project access tokens',
      }),
    ).toBe(true);
  });
});

describe('callback messages', () => {
  it('explains every callback error, each differently', () => {
    const texts = SOURCE_CONTROL_CALLBACK_ERROR_CODES.map(callbackErrorText);
    expect(new Set(texts).size).toBe(SOURCE_CONTROL_CALLBACK_ERROR_CODES.length);
    expect(callbackErrorText('state_expired')).toBe(
      'The connection took too long and expired. Start it again.',
    );
    expect(callbackErrorText('state_used')).toContain('already used');
    expect(callbackErrorText('conversion_failed')).toContain('delete it on GitHub');
    expect(callbackErrorText('encryption_key_missing')).toContain(ENCRYPTION_KEY_FIX_TEXT);
  });

  it('names the connection an outcome is about, and says when it is not connected yet', () => {
    expect(outcomeText('installed', sample(GITHUB_APP_ID))).toBe(
      'Orchestrator-k3v9q2xa is installed and connected. Workers can use its repositories.',
    );
    expect(outcomeText('installed', sample(GITHUB_PENDING_ID))).toBe(
      'cctf-ci was installed, and is not connected yet: see its status below.',
    );
    expect(outcomeText('installed', undefined)).toBe(
      'GitHub App installed. Workers can use its repositories.',
    );
    expect(outcomeText('install_requested', undefined)).toContain('an owner of the organization');
    expect(outcomeText('authorized', sample(GITLAB_CONNECTED_ID))).toBe(
      'gitlab.example.com is authorized. Workers can use its projects.',
    );
    expect(outcomeText('authorized', undefined)).toBe(
      'GitLab authorized. Workers can use its projects.',
    );
  });
});

describe('the GitHub form', () => {
  const draft = {
    baseUrl: 'https://github.com',
    owner: 'personal' as const,
    organization: 'ignored',
    appName: '',
  };

  it('builds the request of a personal App with the default name', () => {
    expect(checkGitHubDraft(draft)).toEqual({
      problems: null,
      request: { baseUrl: 'https://github.com', organization: null, appName: null },
    });
  });

  it('normalises the base URL and trims the organization and the name', () => {
    expect(
      checkGitHubDraft({
        baseUrl: ' https://GHE.example.com/ ',
        owner: 'organization',
        organization: ' cctf-team ',
        appName: ' cctf-ci ',
      }).request,
    ).toEqual({
      baseUrl: 'https://ghe.example.com',
      organization: 'cctf-team',
      appName: 'cctf-ci',
    });
  });

  it('refuses a missing or malformed organization, a base URL with a path, and a long name', () => {
    expect(
      checkGitHubDraft({ ...draft, owner: 'organization', organization: ' ' }).problems,
    ).toEqual({
      organization: 'Enter the organization’s login.',
    });
    expect(
      checkGitHubDraft({ ...draft, owner: 'organization', organization: 'my org' }).problems
        ?.organization,
    ).toContain('letters, digits');
    expect(
      checkGitHubDraft({ ...draft, baseUrl: 'https://github.com/orgs' }).problems?.baseUrl,
    ).toContain('without a path');
    expect(
      checkGitHubDraft({ ...draft, baseUrl: 'http://github.com' }).problems?.baseUrl,
    ).toBeDefined();
    expect(checkGitHubDraft({ ...draft, appName: 'x'.repeat(35) }).problems).toEqual({
      appName: 'At most 34 characters.',
    });
  });
});

describe('the GitLab form', () => {
  const draft = {
    baseUrl: 'https://gitlab.com',
    applicationId: ' 8f2c0b1e ',
    secret: ' gloas-secret-value ',
    displayName: '',
    pushThroughExternalBots: false,
  };

  it('builds the request, trimmed, with the host as the default name', () => {
    expect(checkGitLabDraft(draft, GITLAB_COM)).toEqual({
      problems: null,
      request: {
        baseUrl: 'https://gitlab.com',
        applicationId: '8f2c0b1e',
        secret: 'gloas-secret-value',
        displayName: null,
        pushThroughExternalBots: false,
      },
    });
  });

  it('keeps push through External bots only off gitlab.com', () => {
    expect(
      checkGitLabDraft({ ...draft, pushThroughExternalBots: true }, GITLAB_COM).request
        ?.pushThroughExternalBots,
    ).toBe(false);
    expect(
      checkGitLabDraft(
        { ...draft, baseUrl: 'https://gitlab.example.com', pushThroughExternalBots: true },
        GITLAB_COM,
      ).request?.pushThroughExternalBots,
    ).toBe(true);
    expect(isGitLabCom('https://GITLAB.com/', GITLAB_COM)).toBe(true);
    expect(isGitLabCom('https://gitlab.example.com', GITLAB_COM)).toBe(false);
  });

  it('refuses a missing or malformed ID, a short or spaced secret, and a long name', () => {
    expect(
      checkGitLabDraft({ ...draft, applicationId: '', secret: '' }, GITLAB_COM).problems,
    ).toEqual({
      applicationId: 'Enter the application ID GitLab shows.',
      secret: 'Enter the secret GitLab shows.',
    });
    expect(
      checkGitLabDraft({ ...draft, applicationId: 'a/b' }, GITLAB_COM).problems?.applicationId,
    ).toContain('letters, digits');
    expect(checkGitLabDraft({ ...draft, secret: 'short' }, GITLAB_COM).problems).toEqual({
      secret: 'At least 8 characters.',
    });
    expect(checkGitLabDraft({ ...draft, secret: 'with a space' }, GITLAB_COM).problems).toEqual({
      secret: 'A secret has no spaces.',
    });
    expect(
      checkGitLabDraft({ ...draft, displayName: 'x'.repeat(101) }, GITLAB_COM).problems,
    ).toEqual({
      displayName: 'At most 100 characters.',
    });
    expect(
      checkGitLabDraft({ ...draft, baseUrl: 'gitlab' }, GITLAB_COM).problems?.baseUrl,
    ).toBeDefined();
  });
});

describe('isOnService', () => {
  it('accepts only an address on the chosen service’s origin', () => {
    expect(isOnService('https://github.com/settings/apps/new?state=x', 'https://github.com')).toBe(
      true,
    );
    expect(
      isOnService('https://gitlab.example.com/oauth/authorize?x=1', 'https://GITLAB.example.com/'),
    ).toBe(true);
    expect(
      isOnService('https://github.com.evil.example/settings/apps/new', 'https://github.com'),
    ).toBe(false);
    expect(isOnService('http://github.com/settings/apps/new', 'https://github.com')).toBe(false);
    expect(isOnService('/relative', 'https://github.com')).toBe(false);
    expect(isOnService('https://github.com/x', 'not a url')).toBe(false);
  });
});
