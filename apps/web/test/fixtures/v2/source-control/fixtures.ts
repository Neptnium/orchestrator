import {
  buildGitHubAppManifest,
  defaultGitHubAppName,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  GITHUB_APP_MANIFEST_PATH,
  gitHubAppManifestPostUrl,
  GITLAB_APPLICATIONS_PATH,
  gitLabApiUrl,
  gitLabAuthorizeUrl,
  GitHubManifestStartSchema,
  GitLabAuthorizationStartSchema,
  repositoryHostOf,
  RegisterGitLabRequestSchema,
  SOURCE_CONTROL_CONNECTIONS_PATH,
  SOURCE_CONTROL_ERROR_HTTP_STATUS,
  SOURCE_CONTROL_OPTIONS_PATH,
  SourceControlConnectionSchema,
  StartGitHubAppRequestSchema,
  type SourceControlApiError,
  type SourceControlConnection,
  type SourceControlErrorCode,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions, MockResponse } from '../contracts.ts';
import { error, json, noContent } from '../responses.ts';
import { FIXTURE_NOW, fixtureId, fixtureTime } from '../shared/ids.ts';
import {
  SOURCE_CONTROL_CODE_CHALLENGE,
  SOURCE_CONTROL_ORIGIN,
  SOURCE_CONTROL_STATE,
  sourceControlConnections,
  sourceControlOptions,
  sourceControlSamples,
} from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The connections the server lists; the samples by default. */
    sourceControlConnections?: SourceControlConnection[];
    /**
     * A server state: `missing` (no source control routes, a server from
     * before them), `forbidden` (not an admin), `error` (the list fails).
     */
    sourceControlState?: 'missing' | 'forbidden' | 'error';
    /** False: the server has no encryption key; true by default. */
    sourceControlEncryption?: boolean;
    /** False: the server is reached over plain http (no GitHub webhooks); true by default. */
    sourceControlWebhooks?: boolean;
    /** The GitLab connection registered during the scenario, listed after the others. */
    sourceControlRegistered?: SourceControlConnection;
    /** Ids of the connections removed during the scenario: no longer listed. */
    sourceControlRemoved?: string[];
  }
}

/** Id the mock gives a connection it creates. */
export const NEW_SOURCE_CONTROL_ID = fixtureId(70, 99);

/**
 * A source control error answer (`SourceControlApiError`).
 *
 * @param code - The error code; its HTTP status comes from the protocol.
 * @param message - The message.
 * @returns The response.
 */
export function sourceControlError(code: SourceControlErrorCode, message: string): MockResponse {
  const status = SOURCE_CONTROL_ERROR_HTTP_STATUS[code];
  const body: SourceControlApiError = { statusCode: status, error: 'Error', message, code };
  return json(status, body);
}

/**
 * The connections of a scenario.
 *
 * @param options - Mock state.
 * @returns The list.
 */
function connections(options: Readonly<MockApiOptions>): SourceControlConnection[] {
  const listed = options.sourceControlConnections ?? sourceControlConnections;
  const registered = options.sourceControlRegistered;
  const removed = new Set(options.sourceControlRemoved ?? []);
  return (registered === undefined ? listed : [...listed, registered]).filter(
    (connection) => !removed.has(connection.id),
  );
}

/**
 * The answer of a server that cannot serve the routes, if any.
 *
 * @param options - Mock state.
 * @returns The response, or undefined when the routes answer.
 */
function unavailable(options: Readonly<MockApiOptions>): MockResponse | undefined {
  if (options.sourceControlState === 'missing') {
    // NestJS's own 404 for an unknown route: no source control code.
    return error(404, 'Not Found', 'Cannot GET /api/source-control');
  }
  if (options.sourceControlState === 'forbidden') {
    return sourceControlError('admin_required', 'Only an admin can manage source control.');
  }
  return undefined;
}

/**
 * Finds a connection by id.
 *
 * @param options - Mock state.
 * @param id - The id from the path.
 * @returns The connection, or a 404 answer.
 */
function find(
  options: Readonly<MockApiOptions>,
  id: string | undefined,
): SourceControlConnection | MockResponse {
  return (
    connections(options).find((connection) => connection.id === id) ??
    sourceControlError('not_found', 'No such connection')
  );
}

/**
 * Tells whether a lookup found a connection.
 *
 * @param value - What {@link find} returned.
 * @returns True for a connection.
 */
function found(value: SourceControlConnection | MockResponse): value is SourceControlConnection {
  return 'id' in value;
}

const connectionPath = /^\/api\/source-control\/connections\/([^/]+)$/;
const checkPath = /^\/api\/source-control\/connections\/([^/]+)\/check$/;
const authorizePath = /^\/api\/source-control\/gitlab\/([^/]+)\/authorize$/;

export default {
  samples: sourceControlSamples,
  routes: [
    {
      method: 'GET',
      path: SOURCE_CONTROL_OPTIONS_PATH,
      respond: (_request, options) =>
        unavailable(options) ??
        json(
          200,
          sourceControlOptions({
            encryptionAvailable: options.sourceControlEncryption ?? true,
            webhooks: options.sourceControlWebhooks ?? true,
          }),
        ),
    },
    {
      method: 'GET',
      path: SOURCE_CONTROL_CONNECTIONS_PATH,
      respond: (_request, options) => {
        if (options.sourceControlState === 'error') {
          return sourceControlError('internal', 'Service temporarily unavailable');
        }
        return unavailable(options) ?? json(200, connections(options));
      },
    },
    {
      method: 'GET',
      path: connectionPath,
      respond: (_request, options, [, id]) => {
        const connection = find(options, id);
        return unavailable(options) ?? (found(connection) ? json(200, connection) : connection);
      },
    },
    {
      method: 'POST',
      path: checkPath,
      respond: (_request, options, [, id]) => {
        const connection = find(options, id);
        if (!found(connection)) return connection;
        return json(
          200,
          SourceControlConnectionSchema.parse({ ...connection, checkedAt: FIXTURE_NOW }),
        );
      },
    },
    {
      method: 'DELETE',
      path: connectionPath,
      respond: (_request, options, [, id]) => {
        if (id === ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID) {
          return sourceControlError(
            'environment_managed',
            'This connection comes from the ORCH_GITHUB_* variables',
          );
        }
        const connection = find(options, id);
        return found(connection) ? noContent() : connection;
      },
      update: (response, request, options) => {
        const id = connectionPath.exec(request.pathname)?.[1];
        return response.status === 204 && id !== undefined
          ? { sourceControlRemoved: [...(options.sourceControlRemoved ?? []), id] }
          : {};
      },
    },
    {
      method: 'POST',
      path: GITHUB_APP_MANIFEST_PATH,
      respond: ({ body }, options) => {
        if (options.sourceControlEncryption === false) {
          return sourceControlError('encryption_key_missing', 'No ORCH_ENVIRONMENT_KEY');
        }
        const request = StartGitHubAppRequestSchema.parse(body);
        const baseUrl = request.baseUrl;
        return json(
          201,
          GitHubManifestStartSchema.parse({
            connectionId: NEW_SOURCE_CONTROL_ID,
            postUrl: gitHubAppManifestPostUrl(baseUrl, request.organization, SOURCE_CONTROL_STATE),
            manifest: buildGitHubAppManifest({
              name: request.appName ?? defaultGitHubAppName('m4n1f3st'),
              publicOrigin: SOURCE_CONTROL_ORIGIN,
              connectionId: NEW_SOURCE_CONTROL_ID,
            }),
            state: SOURCE_CONTROL_STATE,
            expiresAt: fixtureTime(180),
          }),
        );
      },
    },
    {
      method: 'POST',
      path: GITLAB_APPLICATIONS_PATH,
      respond: ({ body }, options) => {
        if (options.sourceControlEncryption === false) {
          return sourceControlError('encryption_key_missing', 'No ORCH_ENVIRONMENT_KEY');
        }
        const request = RegisterGitLabRequestSchema.parse(body);
        if (connections(options).some((connection) => connection.baseUrl === request.baseUrl)) {
          return sourceControlError(
            'already_connected',
            `A connection already serves ${request.baseUrl}`,
          );
        }
        return json(
          201,
          SourceControlConnectionSchema.parse({
            id: NEW_SOURCE_CONTROL_ID,
            provider: 'gitlab',
            vcs: 'git',
            capabilities: [],
            limitations: [],
            source: 'settings',
            displayName: request.displayName ?? repositoryHostOf(request.baseUrl),
            baseUrl: request.baseUrl,
            repositoryHost: repositoryHostOf(request.baseUrl),
            apiUrl: gitLabApiUrl(request.baseUrl),
            status: 'action_required',
            statusReason: 'authorization_required',
            statusMessage: null,
            details: {
              provider: 'gitlab',
              applicationId: request.applicationId,
              scopes: [],
              user: null,
              authorizedAt: null,
              version: null,
              pushThroughExternalBots: request.pushThroughExternalBots,
              pushConfinement: null,
            },
            createdAt: FIXTURE_NOW,
            updatedAt: FIXTURE_NOW,
            checkedAt: null,
          }),
        );
      },
      update: (response) =>
        response.status === 201
          ? {
              sourceControlRegistered: SourceControlConnectionSchema.parse(
                JSON.parse(response.body),
              ),
            }
          : {},
    },
    {
      method: 'POST',
      path: authorizePath,
      respond: (_request, options, [, id]) => {
        const connection = find(options, id);
        if (!found(connection)) return connection;
        const details = connection.details;
        if (details.provider !== 'gitlab' || !('applicationId' in details)) {
          return sourceControlError('wrong_provider', 'Not a GitLab connection');
        }
        return json(
          200,
          GitLabAuthorizationStartSchema.parse({
            authorizeUrl: gitLabAuthorizeUrl({
              baseUrl: connection.baseUrl,
              applicationId: details.applicationId,
              redirectUri: sourceControlOptions().gitlab.redirectUri,
              state: SOURCE_CONTROL_STATE,
              codeChallenge: SOURCE_CONTROL_CODE_CHALLENGE,
              pushThroughExternalBots: details.pushThroughExternalBots,
            }),
            state: SOURCE_CONTROL_STATE,
            expiresAt: fixtureTime(130),
          }),
        );
      },
    },
  ],
} satisfies FixtureContribution;
