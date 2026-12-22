import { z } from 'zod';
import { AgentModelSchema, MAX_AGENT_MODELS } from './agent.js';
import {
  AgentKeyProviderSchema,
  AgentLoginAgentSchema,
  usesModelProvider,
} from './agent-support.js';
import { type AgentDriverId, IdSchema, TimestampSchema } from './common.js';
import type { AgentCredentialEnvName } from './agent-credential.js';
import { RUNNER_AUTH_HTTP_STATUS, type RunnerAuthErrorCode } from './runner-tokens.js';
import { SANDBOX_SIGN_IN_FAILURE_CODES } from './sandbox-compatibility.js';

/*
 * Agent accounts: the credentials each user gives the agents of their
 * sessions (docs/protocol.md, "Agent accounts"). Two ways per agent:
 *
 * - paste a key or token: an Anthropic API key or the user's own
 *   `claude setup-token` token for Claude Code, an OpenAI API key for Codex.
 *   The server stores it sealed (the settings encryption,
 *   `ORCH_ENVIRONMENT_KEY`) and never answers it back: lists show a masked
 *   hint only.
 * - sign in with the agent's CLI: the unmodified CLI runs its own login in a
 *   short-lived sandbox, on a credential volume of the account. The server
 *   relays the login URL (and Codex's one-time code) to the user and the
 *   code the user pastes back to the CLI; it never reads, stores or relays
 *   the credentials the CLI writes. Sessions of that user mount the volume
 *   for their agent.
 */

/** Agents that take an account: every real driver. */
export const AGENT_ACCOUNT_AGENTS = [
  'claude-code',
  'codex',
  'gemini-cli',
  'opencode',
  'aider',
] as const satisfies readonly Exclude<AgentDriverId, 'fake'>[];

/** Schema of an agent that takes an account. */
export const AgentAccountAgentSchema = z.enum(AGENT_ACCOUNT_AGENTS);

/** An agent that takes an account, see {@link AGENT_ACCOUNT_AGENTS}. */
export type AgentAccountAgent = z.infer<typeof AgentAccountAgentSchema>;

/**
 * Tells whether a driver takes an account.
 *
 * @param driver - A driver id.
 * @returns True for every real agent.
 */
export function isAgentAccountAgent(driver: string): driver is AgentAccountAgent {
  return (AGENT_ACCOUNT_AGENTS as readonly string[]).includes(driver);
}

/**
 * Kinds of agent account.
 *
 * @remarks
 * - `api_key`: an Anthropic API key (Claude Code, `ANTHROPIC_API_KEY`) or an
 *   OpenAI API key (Codex, `OPENAI_API_KEY`), pasted.
 * - `oauth_token`: the user's own long-lived Claude token from
 *   `claude setup-token` (`CLAUDE_CODE_OAUTH_TOKEN`), pasted. Claude Code only.
 * - `cli_login`: the agent's CLI signed in by itself, its credentials on the
 *   account's credential volume.
 */
export const AGENT_ACCOUNT_KINDS = ['api_key', 'oauth_token', 'cli_login'] as const;

/** Schema of an agent account kind. */
export const AgentAccountKindSchema = z.enum(AGENT_ACCOUNT_KINDS);

/** An agent account kind, see {@link AGENT_ACCOUNT_KINDS}. */
export type AgentAccountKind = z.infer<typeof AgentAccountKindSchema>;

/** Kinds a pasted secret can be: every kind but `cli_login`. */
export type PastedAgentAccountKind = Exclude<AgentAccountKind, 'cli_login'>;

/**
 * What a pasted secret is: its kind, the variable the agent process gets it
 * in, and the text that starts every secret of that format (shown in the
 * masked hint).
 */
export interface AgentSecretFormat {
  /** The account kind. */
  readonly kind: PastedAgentAccountKind;
  /** Variable of the agent process's environment that carries it. */
  readonly variable: AgentCredentialEnvName;
  /** The format's fixed start, for example `sk-ant-api03-`. */
  readonly prefix: string;
}

/** Longest pasted key or token, in characters. */
export const MAX_AGENT_SECRET_LENGTH = 512;

/** Anthropic API key: `sk-ant-api` then two digits, a dash and the key. */
const ANTHROPIC_API_KEY = /^(sk-ant-api\d{2}-)[A-Za-z0-9_-]{20,}$/;

/** Claude subscription token from `claude setup-token`: `sk-ant-oat` then two digits. */
const CLAUDE_OAUTH_TOKEN = /^(sk-ant-oat\d{2}-)[A-Za-z0-9_-]{20,}$/;

/** OpenAI API key: `sk-`, an optional `proj-`, `svcacct-` or `admin-`, then the key; never Anthropic's. */
const OPENAI_API_KEY = /^(sk-(?:proj-|svcacct-|admin-)?)(?!ant-)[A-Za-z0-9_-]{20,}$/;

/**
 * Recognises a pasted key or token for an agent.
 *
 * @remarks
 * Claude Code takes an Anthropic API key or a `claude setup-token` token;
 * Codex takes an OpenAI API key. The text is trimmed; anything else (a
 * Claude.ai session cookie, a password, a key of the other vendor) is not
 * accepted, so the server never stores what it cannot use.
 *
 * @param agent - The agent the secret is for.
 * @param text - What the user pasted.
 * @returns The format, or null when the text is not a key or token this
 *   agent takes.
 */
export function classifyAgentSecret(
  agent: AgentAccountAgent,
  text: string,
): AgentSecretFormat | null {
  const value = text.trim();
  if (value.length > MAX_AGENT_SECRET_LENGTH) return null;
  if (agent === 'gemini-cli') {
    return /^AIza[A-Za-z0-9_-]{35}$/.test(value)
      ? { kind: 'api_key', variable: 'GEMINI_API_KEY', prefix: 'AIza' }
      : null;
  }
  if (agent === 'claude-code' || usesModelProvider(agent)) {
    const key = ANTHROPIC_API_KEY.exec(value);
    if (key !== null)
      return { kind: 'api_key', variable: 'ANTHROPIC_API_KEY', prefix: key[1] ?? '' };
    if (agent !== 'claude-code') {
      const openai = OPENAI_API_KEY.exec(value);
      return openai === null
        ? null
        : { kind: 'api_key', variable: 'OPENAI_API_KEY', prefix: openai[1] ?? '' };
    }
    const token = CLAUDE_OAUTH_TOKEN.exec(value);
    if (token !== null) {
      return { kind: 'oauth_token', variable: 'CLAUDE_CODE_OAUTH_TOKEN', prefix: token[1] ?? '' };
    }
    return null;
  }
  const key = OPENAI_API_KEY.exec(value);
  return key === null
    ? null
    : { kind: 'api_key', variable: 'OPENAI_API_KEY', prefix: key[1] ?? '' };
}

/**
 * Builds the masked hint of a pasted secret: its format's prefix and its
 * last four characters, for example `sk-ant-api03-…x7Qa`.
 *
 * @param format - The secret's format ({@link classifyAgentSecret}).
 * @param text - The secret.
 * @returns The hint; never more than the prefix and four characters.
 */
export function maskAgentSecret(format: AgentSecretFormat, text: string): string {
  const value = text.trim();
  return `${format.prefix}…${value.slice(-4)}`;
}

/** Longest account label, in characters. */
export const MAX_AGENT_ACCOUNT_LABEL_LENGTH = 60;

/** Schema of an account label: trimmed, 1 to {@link MAX_AGENT_ACCOUNT_LABEL_LENGTH} characters. */
export const AgentAccountLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_AGENT_ACCOUNT_LABEL_LENGTH)
  .refine((label) => {
    for (let index = 0; index < label.length; index++) {
      const code = label.charCodeAt(index);
      if (code < 32 || code === 127) return false;
    }
    return true;
  }, 'No control characters');

/**
 * Status of an agent account.
 *
 * @remarks
 * - `ready`: sessions can use it.
 * - `sign_in_needed`: a `cli_login` account whose CLI has not signed in yet
 *   (its first sign-in did not finish).
 * - `unreadable`: a pasted secret sealed with a key the server no longer has
 *   (`ORCH_ENVIRONMENT_KEY` changed); paste it again.
 */
export const AGENT_ACCOUNT_STATUSES = ['ready', 'sign_in_needed', 'unreadable'] as const;

/** Schema of an agent account status. */
export const AgentAccountStatusSchema = z.enum(AGENT_ACCOUNT_STATUSES);

/** An agent account status, see {@link AGENT_ACCOUNT_STATUSES}. */
export type AgentAccountStatus = z.infer<typeof AgentAccountStatusSchema>;

/** An email reported by the CLI after it signs in. */
export const AgentAccountEmailSchema = z.email().max(320);

/**
 * Schema of an agent account as the API lists it. Write-only secrets: no
 * field carries the key or token, only `hint`.
 */
export const AgentAccountSchema = z.strictObject({
  /** Last successful model catalog fetch, when known. */
  modelsFetchedAt: TimestampSchema.optional(),
  id: IdSchema,
  agent: AgentAccountAgentSchema,
  kind: AgentAccountKindSchema,
  label: AgentAccountLabelSchema,
  /** Sign-in identity, when reported by the CLI. */
  email: AgentAccountEmailSchema.optional(),
  /** Masked pasted secret (`sk-ant-api03-…x7Qa`); null for `cli_login`. */
  hint: z.string().max(40).nullable(),
  status: AgentAccountStatusSchema,
  /** Provider of a key for agents that support several providers. */
  provider: AgentKeyProviderSchema.optional(),
  /** Whether sessions of this agent use it. */
  isDefault: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  /** Last time the CLI signed in (`cli_login`); null otherwise or before the first sign-in. */
  lastSignInAt: TimestampSchema.nullable(),
});

/** An agent account as listed. */
export type AgentAccount = z.infer<typeof AgentAccountSchema>;

/**
 * Where the sessions of an agent take their credential from, for a user.
 *
 * @remarks
 * - `account`: the user's default account of that agent.
 * - `environment`: the server's own environment (`CLAUDE_CODE_OAUTH_TOKEN`),
 *   because the user has no default account.
 * - `in_session_sign_in`: nothing here; Codex asks the user to sign in with
 *   a device code inside each session (docs/real-agents.md).
 * - `none`: nothing; sessions of that agent cannot start.
 */
export const AGENT_CREDENTIAL_SOURCES = [
  'account',
  'environment',
  'in_session_sign_in',
  'none',
] as const;

/** Schema of where an agent's sessions take their credential from. */
export const AgentCredentialSourceSchema = z.enum(AGENT_CREDENTIAL_SOURCES);

/** Where an agent's sessions take their credential from, see {@link AGENT_CREDENTIAL_SOURCES}. */
export type AgentCredentialSource = z.infer<typeof AgentCredentialSourceSchema>;

/** Schema of one agent's summary for a user. */
export const AgentAccountsAgentSummarySchema = z.strictObject({
  agent: AgentAccountAgentSchema,
  /** The default account, or null. */
  defaultAccountId: IdSchema.nullable(),
  /** Where its sessions take their credential from. */
  source: AgentCredentialSourceSchema,
});

/** One agent's summary. */
export type AgentAccountsAgentSummary = z.infer<typeof AgentAccountsAgentSummarySchema>;

/**
 * Statuses of a CLI sign-in.
 *
 * @remarks
 * `starting` (the sandbox starts and the CLI has not printed its URL yet),
 * `waiting` (the URL, and for Codex the one-time code, are shown; Claude
 * waits for the code the user pastes back, Codex for the approval),
 * `verifying` (the code went to the CLI, which has not finished), then one
 * end: `succeeded`, `failed`, `cancelled` or `expired`
 * ({@link AGENT_LOGIN_TTL_MS} passed).
 */
export const AGENT_LOGIN_STATUSES = [
  'starting',
  'waiting',
  'verifying',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
] as const;

/** Schema of a sign-in status. */
export const AgentLoginStatusSchema = z.enum(AGENT_LOGIN_STATUSES);

/** A sign-in status, see {@link AGENT_LOGIN_STATUSES}. */
export type AgentLoginStatus = z.infer<typeof AgentLoginStatusSchema>;

/** Sign-in statuses that have not ended. */
export const ACTIVE_AGENT_LOGIN_STATUSES = [
  'starting',
  'waiting',
  'verifying',
] as const satisfies readonly AgentLoginStatus[];

/**
 * Tells whether a sign-in has ended.
 *
 * @param status - The sign-in's status.
 * @returns True for `succeeded`, `failed`, `cancelled` and `expired`.
 */
export function isFinishedAgentLogin(status: AgentLoginStatus): boolean {
  return !(ACTIVE_AGENT_LOGIN_STATUSES as readonly string[]).includes(status);
}

/**
 * Why a sign-in failed.
 *
 * @remarks
 * - `cli_unavailable`: the CLI could not start (the sandbox does not run the
 *   agents image).
 * - `no_login_url`: the CLI printed no sign-in address on the agent's own
 *   site in time.
 * - `code_rejected`: the CLI did not accept the code (it failed, or did not
 *   finish in time, after the code was sent).
 * - `cli_failed`: the CLI ended with an error before a code was sent (for
 *   Codex: the device code expired or was refused).
 * - `sandbox_failed`: the sign-in's sandbox could not start or stopped.
 * - `code_lost`: the code was handed to the runner but never reached it
 *   (the runner asked again); it is handed out once only, so the user
 *   starts again.
 * - `image_incompatible`: the image predates the required runner epoch or is incompatible.
 * - `runner_timeout`: the sandbox did not report sign-in progress in time.
 */
export const AGENT_LOGIN_FAILURE_CODES = [
  'cli_unavailable',
  'no_login_url',
  'code_rejected',
  'cli_failed',
  'sandbox_failed',
  'code_lost',
  'probe_signed_out',
  ...SANDBOX_SIGN_IN_FAILURE_CODES,
] as const;

/** Schema of a sign-in failure code. */
export const AgentLoginFailureCodeSchema = z.enum(AGENT_LOGIN_FAILURE_CODES);

/** A sign-in failure code, see {@link AGENT_LOGIN_FAILURE_CODES}. */
export type AgentLoginFailureCode = z.infer<typeof AgentLoginFailureCodeSchema>;

/** How long a sign-in may take from its start, in milliseconds (Codex's device codes last 15 minutes). */
export const AGENT_LOGIN_TTL_MS = 15 * 60 * 1000;

/** Longest sign-in address, in characters. */
export const MAX_AGENT_LOGIN_URL_LENGTH = 4096;

/**
 * Sites a sign-in address may be on, per agent: the vendor's own domains,
 * and their subdomains. Anything else the CLI prints is never shown.
 */
export const AGENT_LOGIN_DOMAINS: Readonly<Record<AgentAccountAgent, readonly string[]>> = {
  'claude-code': ['claude.ai', 'claude.com', 'anthropic.com'],
  codex: ['openai.com', 'chatgpt.com'],
  'gemini-cli': [],
  opencode: [],
  aider: [],
};

/**
 * Tells whether an address is a sign-in page of an agent's vendor: HTTPS,
 * no credentials in it, on one of {@link AGENT_LOGIN_DOMAINS}.
 *
 * @param agent - The agent signing in.
 * @param text - The address the CLI printed.
 * @returns True when it may be shown to the user.
 */
export function isAgentLoginUrl(agent: AgentAccountAgent, text: string): boolean {
  if (text.length > MAX_AGENT_LOGIN_URL_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
  if (url.port !== '' && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  return AGENT_LOGIN_DOMAINS[agent].some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

/** Schema of a sign-in address ({@link isAgentLoginUrl} checks the site per agent). */
export const AgentLoginUrlSchema = z.url({ protocol: /^https$/ }).max(MAX_AGENT_LOGIN_URL_LENGTH);

/** Pattern of Codex's one-time device code, for example `ABCD-1EFG2`. */
export const AGENT_LOGIN_USER_CODE_PATTERN = /^[A-Z0-9]{4,10}(?:-[A-Z0-9]{4,10}){1,2}$/;

/** Schema of a one-time device code the user enters on the vendor's page. */
export const AgentLoginUserCodeSchema = z.string().regex(AGENT_LOGIN_USER_CODE_PATTERN);

/** Longest code a user pastes back, in characters. */
export const MAX_AGENT_LOGIN_CODE_LENGTH = 2048;

/**
 * Schema of the code a user pastes back from Claude's page: trimmed, no
 * spaces, URL-safe characters and `#` (Claude's codes join two parts with
 * it).
 */
export const AgentLoginCodeSchema = z
  .string()
  .trim()
  .min(8)
  .max(MAX_AGENT_LOGIN_CODE_LENGTH)
  .regex(/^[A-Za-z0-9._~#+/=-]+$/, 'Paste the code exactly as the page shows it');

/** Schema of a sign-in as the API answers it. */
export const AgentLoginSchema = z.strictObject({
  id: IdSchema,
  agent: AgentAccountAgentSchema,
  /** The `cli_login` account it signs in; null once that account was removed. */
  accountId: IdSchema.nullable(),
  status: AgentLoginStatusSchema,
  /** The vendor's sign-in page, once the CLI printed it. */
  url: AgentLoginUrlSchema.nullable(),
  /** Codex: the one-time code to enter on that page. */
  userCode: AgentLoginUserCodeSchema.nullable(),
  /** Whether the user must paste a code back (Claude), rather than approve on the page (Codex). */
  needsCode: z.boolean(),
  /** Why it failed, with a sentence for the user; null unless `failed`. */
  failure: z
    .strictObject({ code: AgentLoginFailureCodeSchema, message: z.string().max(500) })
    .nullable(),
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
  finishedAt: TimestampSchema.nullable(),
});

/** A sign-in as the API answers it. */
export type AgentLogin = z.infer<typeof AgentLoginSchema>;

/** Schema of the answer of `GET /api/agent-accounts`. */
export const AgentAccountsListSchema = z.strictObject({
  /** Every account of the user, oldest first. */
  accounts: z.array(AgentAccountSchema),
  /** One entry per agent of {@link AGENT_ACCOUNT_AGENTS}. */
  agents: z.array(AgentAccountsAgentSummarySchema),
  /** The user's sign-ins that have not ended. */
  logins: z.array(AgentLoginSchema),
  /** Whether the server can store a pasted secret (it has `ORCH_ENVIRONMENT_KEY`). */
  encryptionAvailable: z.boolean(),
});

/** The answer of `GET /api/agent-accounts`. */
export type AgentAccountsList = z.infer<typeof AgentAccountsListSchema>;

/** Schema of `POST /api/agent-accounts`: a pasted key or token (write-only). */
export const AddAgentAccountRequestSchema = z.strictObject({
  agent: AgentAccountAgentSchema,
  /** The key or token; checked with {@link classifyAgentSecret}. */
  secret: z
    .string()
    .min(1)
    .max(MAX_AGENT_SECRET_LENGTH + 64),
  /** Optional label; a default names the kind. */
  label: AgentAccountLabelSchema.optional(),
  /** Make it the agent's default (the first account of an agent always is). */
  makeDefault: z.boolean().optional(),
});

/** Body of `POST /api/agent-accounts`. */
export type AddAgentAccountRequest = z.infer<typeof AddAgentAccountRequestSchema>;

/** Schema of `PUT /api/agent-accounts/default`: an agent's default account, or none. */
export const SetDefaultAgentAccountRequestSchema = z.strictObject({
  agent: AgentAccountAgentSchema,
  /** A `ready` account of that agent, or null for none. */
  accountId: IdSchema.nullable(),
});

/** Body of `PUT /api/agent-accounts/default`. */
export type SetDefaultAgentAccountRequest = z.infer<typeof SetDefaultAgentAccountRequestSchema>;

/** Schema of `POST /api/agent-accounts/logins`: start a CLI sign-in. */
export const StartAgentLoginRequestSchema = z.strictObject({
  agent: AgentLoginAgentSchema,
  accountId: IdSchema.optional(),
  label: AgentAccountLabelSchema.optional(),
});

/** Body of `POST /api/agent-accounts/logins`. */
export type StartAgentLoginRequest = z.infer<typeof StartAgentLoginRequestSchema>;

/** Schema of `POST /api/agent-accounts/logins/:id/code`: the code from Claude's page. */
export const SubmitAgentLoginCodeRequestSchema = z.strictObject({ code: AgentLoginCodeSchema });

/** Body of `POST /api/agent-accounts/logins/:id/code`. */
export type SubmitAgentLoginCodeRequest = z.infer<typeof SubmitAgentLoginCodeRequestSchema>;

/**
 * Error codes of the agent account routes.
 *
 * @remarks
 * - `not_found`: no such account or sign-in of this user.
 * - `invalid_secret`: the pasted text is not a key or token this agent takes.
 * - `encryption_key_missing`: the server has no `ORCH_ENVIRONMENT_KEY`, so
 *   it cannot store a key, a token or a sign-in code.
 * - `limit_reached`: too many sign-ins running on the server.
 * - `not_ready`: the account cannot be the default (its CLI has not signed
 *   in, or its secret is unreadable).
 * - `login_closed`: the sign-in ended, or does not wait for a code.
 * - `internal`: anything else.
 */
export const AGENT_ACCOUNT_ERROR_CODES = [
  'not_found',
  'invalid_secret',
  'encryption_key_missing',
  'limit_reached',
  'not_ready',
  'login_closed',
  'internal',
] as const;

/** Schema of an agent account error code. */
export const AgentAccountErrorCodeSchema = z.enum(AGENT_ACCOUNT_ERROR_CODES);

/** An agent account error code, see {@link AGENT_ACCOUNT_ERROR_CODES}. */
export type AgentAccountErrorCode = z.infer<typeof AgentAccountErrorCodeSchema>;

/** HTTP status of each agent account error code. */
export const AGENT_ACCOUNT_ERROR_HTTP_STATUS: Readonly<Record<AgentAccountErrorCode, number>> = {
  not_found: 404,
  invalid_secret: 400,
  encryption_key_missing: 409,
  limit_reached: 409,
  not_ready: 409,
  login_closed: 409,
  internal: 500,
};

/** Schema of an agent account route's error body. Never quotes a pasted secret. */
export const AgentAccountErrorSchema = z.object({
  statusCode: z.number().int(),
  error: z.string(),
  message: z.string(),
  code: AgentAccountErrorCodeSchema,
});

/** An agent account route's error body. */
export type AgentAccountError = z.infer<typeof AgentAccountErrorSchema>;

/*
 * Routes. Every route under `/api/agent-accounts` needs a login and acts on
 * the logged-in user's own accounts only.
 */

/** Status of the last manual or periodic model refresh for an account. */
export const AgentCatalogRefreshSchema = z.strictObject({
  state: z.enum(['idle', 'refreshing', 'failed']),
  fetchedAt: TimestampSchema.nullable(),
  error: z.string().nullable(),
});

/** Public status of an account's model catalog refresh. */
export type AgentCatalogRefresh = z.infer<typeof AgentCatalogRefreshSchema>;

/**
 * What can hold an agent account while its models cannot be refreshed.
 *
 * @remarks
 * A refresh of a CLI sign-in starts the CLI in a container of its own, on
 * the account's credential volume. It must never run beside another CLI on
 * that volume: a refresh token one of them rotates would sign the other
 * out.
 *
 * - `running_session`: a session of the account is starting, running a turn
 *   or waiting for a permission.
 * - `open_session`: an idle session of the account still has its sandbox
 *   started (or starting again), with the account's volume mounted.
 * - `sandbox_stopping`: a sandbox that mounted the account's volume is being
 *   stopped or removed.
 * - `sign_in`: a sign-in to the account is in progress.
 * - `model_refresh`: the container of an earlier refresh is not removed yet.
 *
 * A session that ended, and a session whose sandbox is suspended, hold
 * nothing: their container is gone.
 */
export const AGENT_ACCOUNT_HOLDER_KINDS = [
  'running_session',
  'open_session',
  'sandbox_stopping',
  'sign_in',
  'model_refresh',
] as const;

/** Schema of what holds an account, see {@link AGENT_ACCOUNT_HOLDER_KINDS}. */
export const AgentAccountHolderSchema = z.strictObject({
  kind: z.enum(AGENT_ACCOUNT_HOLDER_KINDS),
  /** The session that holds it; null when there is none, or the caller cannot read it. */
  sessionId: IdSchema.nullable(),
  /** That session's name, under the same rule. */
  name: z.string().nullable(),
});

/** What holds an account, see {@link AgentAccountHolderSchema}. */
export type AgentAccountHolder = z.infer<typeof AgentAccountHolderSchema>;

/**
 * Says what holds an account, for the refusal of a model refresh.
 *
 * @param holder - What holds the account.
 * @returns One or two sentences; "has a running session" only for a session at work.
 */
export function agentAccountHolderSentence(holder: AgentAccountHolder): string {
  const named = holder.name === null ? '' : ` (“${holder.name}”)`;
  switch (holder.kind) {
    case 'running_session':
      return `This account has a running session${named}. Try again when it's idle.`;
    case 'open_session':
      return holder.name === null
        ? 'This account is in use by an idle session whose sandbox is still started. Try again once it is stopped or suspended.'
        : `This account is in use by the idle session “${holder.name}”, whose sandbox is still started. Try again once it is stopped or suspended.`;
    case 'sandbox_stopping':
      return 'A sandbox that used this account is still shutting down. Try again in a moment.';
    case 'sign_in':
      return 'A sign-in to this account is in progress. Finish or cancel it, then try again.';
    case 'model_refresh':
      return 'The previous model refresh of this account is still being cleaned up. Try again in a moment.';
  }
}

/** Schema of the refusal of a model refresh while something holds the account (HTTP 409). */
export const AgentCatalogBusyErrorSchema = z.object({
  statusCode: z.literal(409),
  code: z.literal('account_busy'),
  message: z.string(),
  holder: AgentAccountHolderSchema,
});

/** The refusal of a model refresh while something holds the account. */
export type AgentCatalogBusyError = z.infer<typeof AgentCatalogBusyErrorSchema>;

/**
 * Builds the read and refresh route of an account's model catalog.
 * @param accountId - Account ID.
 * @param organizationId - Tenant for a shared account.
 * @returns The catalog refresh route.
 */
export function agentCatalogRefreshPath(accountId: string, organizationId?: string | null): string {
  const params = organizationId == null ? '' : `?organizationId=${IdSchema.parse(organizationId)}`;
  return `${agentAccountPath(accountId)}/models${params}`;
}

/** Marks the sign-in dispatch value so older runners refuse a writable catalog probe. */
export const AGENT_CATALOG_PROBE_PREFIX = 'probe:';

/** Enables catalog-only operation in a sign-in runner. */
export const AGENT_CATALOG_PROBE_ENV = 'ORCH_AGENT_CATALOG_PROBE';

/** Path of the list (`GET`) and of adding a pasted key or token (`POST`). */
export const AGENT_ACCOUNTS_API_PATH = '/api/agent-accounts';

/** Path that sets an agent's default account (`PUT`). */
export const AGENT_ACCOUNTS_DEFAULT_PATH = `${AGENT_ACCOUNTS_API_PATH}/default`;

/** Path that starts a CLI sign-in (`POST`). */
export const AGENT_LOGINS_PATH = `${AGENT_ACCOUNTS_API_PATH}/logins`;

/** Path of the web app's page. */
export const AGENT_ACCOUNTS_SETTINGS_PAGE_PATH = '/settings/agent-accounts';

/**
 * Path of one account: `DELETE` removes it (204).
 *
 * @param accountId - Account id.
 * @returns The path, for example `/api/agent-accounts/<id>`.
 * @throws ZodError when the id is not a UUID.
 */
export function agentAccountPath(accountId: string): string {
  return `${AGENT_ACCOUNTS_API_PATH}/${IdSchema.parse(accountId)}`;
}

/**
 * Path of one sign-in: `GET` reads it.
 *
 * @param loginId - Sign-in id.
 * @returns The path, for example `/api/agent-accounts/logins/<id>`.
 * @throws ZodError when the id is not a UUID.
 */
export function agentLoginPath(loginId: string): string {
  return `${AGENT_LOGINS_PATH}/${IdSchema.parse(loginId)}`;
}

/**
 * Path that sends the code from Claude's page to the CLI (`POST`).
 *
 * @param loginId - Sign-in id.
 * @returns The path.
 * @throws ZodError when the id is not a UUID.
 */
export function agentLoginCodePath(loginId: string): string {
  return `${agentLoginPath(loginId)}/code`;
}

/**
 * Path that cancels a sign-in (`POST`); answers the sign-in.
 *
 * @param loginId - Sign-in id.
 * @returns The path.
 * @throws ZodError when the id is not a UUID.
 */
export function agentLoginCancelPath(loginId: string): string {
  return `${agentLoginPath(loginId)}/cancel`;
}

/*
 * The sign-in sandbox. Its runner runs in sign-in mode (it attaches no
 * session): it starts the CLI's own login, and talks to the server through
 * three routes under `/api/runner/agent-logins/:id`, with the bearer token
 * the server put in its container's environment (`ORCH_RUNNER_TOKEN`), from
 * the container's own address.
 */

/** Variable of a sign-in sandbox's container naming the agent to sign in; its presence selects sign-in mode. */
export const AGENT_LOGIN_ENV = 'ORCH_AGENT_LOGIN';

/**
 * Variable of a container holding the mount point of the account's
 * credential volume: the CLI's home (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`).
 */
export const AGENT_HOME_ENV = 'ORCH_AGENT_HOME';

/** Mount point of an account's credential volume in a container. */
export const AGENT_HOME_DIR = '/agent-home';

/**
 * Path where a sign-in's runner reports the address the CLI printed
 * (`POST`, {@link RunnerAgentLoginPromptSchema}); answers 204.
 *
 * @param loginId - Sign-in id (the sandbox id of its container).
 * @returns The path.
 * @throws ZodError when the id is not a UUID.
 */
export function runnerAgentLoginPromptPath(loginId: string): string {
  return `/api/runner/agent-logins/${IdSchema.parse(loginId)}/prompt`;
}

/**
 * Path where a sign-in's runner asks for the user's code (`POST`, empty
 * body); answers {@link RunnerAgentLoginCodeResponseSchema}.
 *
 * @param loginId - Sign-in id.
 * @returns The path.
 * @throws ZodError when the id is not a UUID.
 */
export function runnerAgentLoginCodePath(loginId: string): string {
  return `/api/runner/agent-logins/${IdSchema.parse(loginId)}/code`;
}

/**
 * Path where a sign-in's runner reports how the CLI ended (`POST`,
 * {@link RunnerAgentLoginResultSchema}); answers 204.
 *
 * @param loginId - Sign-in id.
 * @returns The path.
 * @throws ZodError when the id is not a UUID.
 */
export function runnerAgentLoginResultPath(loginId: string): string {
  return `/api/runner/agent-logins/${IdSchema.parse(loginId)}/result`;
}

/** Schema of the address (and Codex's one-time code) a CLI printed. Nothing else it printed is sent. */
export const RunnerAgentLoginPromptSchema = z.strictObject({
  url: AgentLoginUrlSchema,
  userCode: AgentLoginUserCodeSchema.nullable(),
});

/** Body of a sign-in runner's prompt report. */
export type RunnerAgentLoginPrompt = z.infer<typeof RunnerAgentLoginPromptSchema>;

/**
 * Schema of the answer to a sign-in runner asking for the code: none yet,
 * the code (handed out once), or the sign-in was cancelled or ended.
 */
export const RunnerAgentLoginCodeResponseSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('waiting') }),
  z.strictObject({
    state: z.literal('probe'),
    token: z.string().max(MAX_AGENT_SECRET_LENGTH).nullable(),
  }),
  z.strictObject({ state: z.literal('code'), code: AgentLoginCodeSchema }),
  z.strictObject({ state: z.literal('closed') }),
]);

/** The answer to a sign-in runner asking for the code. */
export type RunnerAgentLoginCodeResponse = z.infer<typeof RunnerAgentLoginCodeResponseSchema>;

/**
 * Schema of how a sign-in's CLI ended.
 *
 * @remarks
 * `modelsIncomplete` is set when the runner could not ask the CLI for the
 * models outside its picker (the request failed, or a sign-in had no time
 * left for it): `models` then holds the picker's rows only, and the server
 * keeps the `featured: false` models the account already had. Without it,
 * `models` is the whole list and replaces the stored one.
 */
export const RunnerAgentLoginResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('succeeded'),
    email: AgentAccountEmailSchema.optional(),
    models: z.array(AgentModelSchema).min(1).max(MAX_AGENT_MODELS).optional(),
    modelsIncomplete: z.literal(true).optional(),
  }),
  z.strictObject({ outcome: z.literal('failed'), failure: AgentLoginFailureCodeSchema }),
]);

/** How a sign-in's CLI ended. */
export type RunnerAgentLoginResult = z.infer<typeof RunnerAgentLoginResultSchema>;

/**
 * Error codes of the sign-in runner routes: the runner token codes
 * (`unauthorized` only: a sign-in token has no generation nor scopes),
 * `login_closed` (the sign-in ended: the runner stops the CLI and exits) and
 * `internal`.
 */
export const RUNNER_AGENT_LOGIN_ERROR_CODES = [
  'unauthorized',
  'login_closed',
  'internal',
] as const satisfies readonly (RunnerAuthErrorCode | 'login_closed' | 'internal')[];

/** Schema of a sign-in runner route's error code. */
export const RunnerAgentLoginErrorCodeSchema = z.enum(RUNNER_AGENT_LOGIN_ERROR_CODES);

/** A sign-in runner route's error code, see {@link RUNNER_AGENT_LOGIN_ERROR_CODES}. */
export type RunnerAgentLoginErrorCode = z.infer<typeof RunnerAgentLoginErrorCodeSchema>;

/** HTTP status of each sign-in runner route error code. */
export const RUNNER_AGENT_LOGIN_HTTP_STATUS: Readonly<Record<RunnerAgentLoginErrorCode, number>> = {
  unauthorized: RUNNER_AUTH_HTTP_STATUS.unauthorized,
  login_closed: 410,
  internal: 500,
};

/** Schema of a sign-in runner route's error body. */
export const RunnerAgentLoginErrorSchema = z.object({
  statusCode: z.number().int(),
  error: z.string(),
  message: z.string(),
  code: RunnerAgentLoginErrorCodeSchema,
});

/** A sign-in runner route's error body. */
export type RunnerAgentLoginError = z.infer<typeof RunnerAgentLoginErrorSchema>;

/** How often a sign-in's runner asks for the code, in milliseconds. */
export const AGENT_LOGIN_CODE_POLL_MS = 1000;

/** How long a sign-in's CLI has to print its address, in milliseconds. */
export const AGENT_LOGIN_URL_TIMEOUT_MS = 60_000;

/** How long a sign-in's CLI has to finish once it got the code, in milliseconds. */
export const AGENT_LOGIN_VERIFY_TIMEOUT_MS = 60_000;
