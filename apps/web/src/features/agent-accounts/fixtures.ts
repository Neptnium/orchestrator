import {
  AddAgentAccountRequestSchema,
  AGENT_ACCOUNT_ERROR_HTTP_STATUS,
  AGENT_ACCOUNTS_API_PATH,
  AGENT_ACCOUNTS_DEFAULT_PATH,
  AGENT_LOGIN_TTL_MS,
  AGENT_LOGINS_PATH,
  type AgentAccount,
  type AgentAccountAgent,
  type AgentAccountErrorCode,
  type AgentAccountsList,
  AgentAccountSchema,
  AgentAccountsListSchema,
  type AgentLogin,
  AgentLoginSchema,
  classifyAgentSecret,
  maskAgentSecret,
  SetDefaultAgentAccountRequestSchema,
  StartAgentLoginRequestSchema,
} from '@app/protocol';
import type {
  FixtureContribution,
  MockApiOptions,
  MockResponse,
} from '../../../test/fixtures/v2/contracts.ts';
import { error, json, noContent } from '../../../test/fixtures/v2/responses.ts';
import { FIXTURE_NOW, fixtureId, fixtureTime } from '../../../test/fixtures/v2/shared/ids.ts';

declare module '../../../test/fixtures/v2/contracts.ts' {
  interface MockApiOptions {
    /** What `GET /api/agent-accounts` lists; {@link agentAccountsSample} by default. */
    agentAccounts?: AgentAccountsList;
    /** The sign-in the mock answers for its id; set by a start, a code, a cancel. */
    agentLogin?: AgentLogin;
    /** `missing`: a server from before agent accounts (its own 404). */
    agentAccountsState?: 'missing';
  }
}

/** Id of the sample Anthropic API key account. */
export const CLAUDE_KEY_ACCOUNT_ID = fixtureId(80, 1);

/** Id the mock gives an account it creates. */
export const NEW_AGENT_ACCOUNT_ID = fixtureId(80, 99);

/** Id the mock gives a sign-in it starts. */
export const NEW_AGENT_LOGIN_ID = fixtureId(81, 1);

/** Id the mock gives the `cli_login` account of a sign-in it starts. */
export const SIGN_IN_ACCOUNT_ID = fixtureId(80, 50);

/** The sample Anthropic API key account: masked, default, ready. */
export const claudeKeyAccount: AgentAccount = AgentAccountSchema.parse({
  id: CLAUDE_KEY_ACCOUNT_ID,
  agent: 'claude-code',
  kind: 'api_key',
  label: 'Anthropic API key',
  hint: 'sk-ant-api03-…x7Qa',
  status: 'ready',
  isDefault: true,
  createdAt: fixtureTime(10),
  updatedAt: fixtureTime(10),
  lastSignInAt: null,
  modelsFetchedAt: fixtureTime(0),
});

/** The sample list: one Claude Code key, nothing for Codex. */
export const agentAccountsSample: AgentAccountsList = AgentAccountsListSchema.parse({
  accounts: [claudeKeyAccount],
  agents: [
    { agent: 'claude-code', defaultAccountId: CLAUDE_KEY_ACCOUNT_ID, source: 'account' },
    { agent: 'codex', defaultAccountId: null, source: 'in_session_sign_in' },
  ],
  logins: [],
  encryptionAvailable: true,
});

/**
 * A sign-in in a given state, for tests.
 *
 * @param agent - The agent.
 * @param fields - What differs from a sign-in that just started.
 * @returns The sign-in.
 */
export function agentLogin(agent: AgentAccountAgent, fields: Partial<AgentLogin> = {}): AgentLogin {
  return AgentLoginSchema.parse({
    id: NEW_AGENT_LOGIN_ID,
    agent,
    accountId: SIGN_IN_ACCOUNT_ID,
    status: 'starting',
    url: null,
    userCode: null,
    needsCode: agent === 'claude-code',
    failure: null,
    createdAt: FIXTURE_NOW,
    expiresAt: new Date(Date.parse(FIXTURE_NOW) + AGENT_LOGIN_TTL_MS).toISOString(),
    finishedAt: null,
    ...fields,
  });
}

/**
 * An agent account error answer.
 *
 * @param code - The error code; its status comes from the protocol.
 * @param message - The message.
 * @returns The response.
 */
export function agentAccountError(code: AgentAccountErrorCode, message: string): MockResponse {
  const status = AGENT_ACCOUNT_ERROR_HTTP_STATUS[code];
  return json(status, { statusCode: status, error: 'Error', message, code });
}

/**
 * The list of a scenario.
 *
 * @param options - Mock state.
 * @returns The list.
 */
function listOf(options: Readonly<MockApiOptions>): AgentAccountsList {
  return options.agentAccounts ?? agentAccountsSample;
}

/**
 * Builds a list with its agents' summaries recomputed from its accounts.
 *
 * @param list - The list before.
 * @param accounts - The accounts after.
 * @returns The list after.
 */
function withAccounts(list: AgentAccountsList, accounts: AgentAccount[]): AgentAccountsList {
  return AgentAccountsListSchema.parse({
    ...list,
    accounts,
    agents: list.agents.map((summary) => {
      const chosen = accounts.find(
        (account) => account.agent === summary.agent && account.isDefault,
      );
      return {
        agent: summary.agent,
        defaultAccountId: chosen?.id ?? null,
        source:
          chosen !== undefined
            ? 'account'
            : summary.agent === 'codex'
              ? 'in_session_sign_in'
              : 'none',
      };
    }),
  });
}

/**
 * The answer of a server without the routes, if the scenario says so.
 *
 * @param options - Mock state.
 * @returns NestJS's own 404, or undefined.
 */
function unavailable(options: Readonly<MockApiOptions>): MockResponse | undefined {
  return options.agentAccountsState === 'missing'
    ? error(404, 'Not Found', 'Cannot GET /api/agent-accounts')
    : undefined;
}

const accountPath = /^\/api\/agent-accounts\/([0-9a-f-]{36})$/;
const loginPath = /^\/api\/agent-accounts\/logins\/([0-9a-f-]{36})$/;
const codePath = /^\/api\/agent-accounts\/logins\/([0-9a-f-]{36})\/code$/;
const cancelPath = /^\/api\/agent-accounts\/logins\/([0-9a-f-]{36})\/cancel$/;

/**
 * The scenario's sign-in when the path names it.
 *
 * @param options - Mock state.
 * @param id - Id from the path.
 * @returns The sign-in, or a 404 answer.
 */
function loginOf(
  options: Readonly<MockApiOptions>,
  id: string | undefined,
): AgentLogin | MockResponse {
  const login = options.agentLogin;
  return login !== undefined && login.id === id
    ? login
    : agentAccountError('not_found', 'No such sign-in');
}

export default {
  samples: [
    { name: 'agent accounts list', schema: AgentAccountsListSchema, value: agentAccountsSample },
    { name: 'agent account', schema: AgentAccountSchema, value: claudeKeyAccount },
  ],
  routes: [
    {
      method: 'GET',
      path: AGENT_ACCOUNTS_API_PATH,
      respond: (_request, options) => unavailable(options) ?? json(200, listOf(options)),
    },
    {
      method: 'POST',
      path: AGENT_ACCOUNTS_API_PATH,
      respond: (request, options) => {
        const body = AddAgentAccountRequestSchema.safeParse(request.body);
        if (!body.success) return error(400, 'Bad Request', 'Invalid request body');
        const format = classifyAgentSecret(body.data.agent, body.data.secret);
        if (format === null) return agentAccountError('invalid_secret', 'This is not a key');
        const list = listOf(options);
        if (!list.encryptionAvailable) {
          return agentAccountError('encryption_key_missing', 'No ORCH_ENVIRONMENT_KEY');
        }
        const hasDefault = list.accounts.some(
          (account) => account.agent === body.data.agent && account.isDefault,
        );
        return json(
          201,
          AgentAccountSchema.parse({
            id: NEW_AGENT_ACCOUNT_ID,
            agent: body.data.agent,
            kind: format.kind,
            label: body.data.label ?? (format.kind === 'oauth_token' ? 'Claude token' : 'API key'),
            hint: maskAgentSecret(format, body.data.secret),
            status: 'ready',
            isDefault: body.data.makeDefault === true || !hasDefault,
            createdAt: FIXTURE_NOW,
            updatedAt: FIXTURE_NOW,
            lastSignInAt: null,
          }),
        );
      },
      update: (response, _request, options) => {
        if (response.status !== 201) return {};
        const added = AgentAccountSchema.parse(JSON.parse(response.body));
        const list = listOf(options);
        const accounts = list.accounts.map((account) =>
          added.isDefault && account.agent === added.agent
            ? { ...account, isDefault: false }
            : account,
        );
        return { agentAccounts: withAccounts(list, [...accounts, added]) };
      },
    },
    {
      method: 'PUT',
      path: AGENT_ACCOUNTS_DEFAULT_PATH,
      respond: (request, options) => {
        const body = SetDefaultAgentAccountRequestSchema.safeParse(request.body);
        if (!body.success) return error(400, 'Bad Request', 'Invalid request body');
        const list = listOf(options);
        if (
          body.data.accountId !== null &&
          !list.accounts.some((account) => account.id === body.data.accountId)
        ) {
          return agentAccountError('not_found', 'No such agent account');
        }
        return json(
          200,
          withAccounts(
            list,
            list.accounts.map((account) =>
              account.agent === body.data.agent
                ? { ...account, isDefault: account.id === body.data.accountId }
                : account,
            ),
          ),
        );
      },
      update: (response) =>
        response.status === 200
          ? { agentAccounts: AgentAccountsListSchema.parse(JSON.parse(response.body)) }
          : {},
    },
    {
      method: 'DELETE',
      path: accountPath,
      respond: (_request, options, [, id]) =>
        listOf(options).accounts.some((account) => account.id === id)
          ? noContent()
          : agentAccountError('not_found', 'No such agent account'),
      update: (response, request, options) => {
        const id = accountPath.exec(request.pathname)?.[1];
        if (response.status !== 204 || id === undefined) return {};
        const list = listOf(options);
        return {
          agentAccounts: withAccounts(
            list,
            list.accounts.filter((account) => account.id !== id),
          ),
        };
      },
    },
    {
      method: 'POST',
      path: AGENT_LOGINS_PATH,
      respond: (request) => {
        const body = StartAgentLoginRequestSchema.safeParse(request.body);
        if (!body.success) return error(400, 'Bad Request', 'Invalid request body');
        return json(201, agentLogin(body.data.agent));
      },
      update: (response) =>
        response.status === 201
          ? { agentLogin: AgentLoginSchema.parse(JSON.parse(response.body)) }
          : {},
    },
    {
      method: 'GET',
      path: loginPath,
      respond: (_request, options, [, id]) => {
        const login = loginOf(options, id);
        return 'status' in login && 'agent' in login ? json(200, login) : login;
      },
    },
    {
      method: 'POST',
      path: codePath,
      respond: (_request, options, [, id]) => {
        const login = loginOf(options, id);
        if (!('agent' in login)) return login;
        if (login.status !== 'waiting' || !login.needsCode) {
          return agentAccountError('login_closed', 'This sign-in does not wait for a code');
        }
        return json(200, { ...login, status: 'verifying' });
      },
      update: (response) =>
        response.status === 200
          ? { agentLogin: AgentLoginSchema.parse(JSON.parse(response.body)) }
          : {},
    },
    {
      method: 'POST',
      path: cancelPath,
      respond: (_request, options, [, id]) => {
        const login = loginOf(options, id);
        if (!('agent' in login)) return login;
        return json(200, { ...login, status: 'cancelled', finishedAt: FIXTURE_NOW });
      },
      update: (response) =>
        response.status === 200
          ? { agentLogin: AgentLoginSchema.parse(JSON.parse(response.body)) }
          : {},
    },
  ],
} satisfies FixtureContribution;
