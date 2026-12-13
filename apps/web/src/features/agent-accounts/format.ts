import { AGENT_DRIVER_LABELS, usesModelProvider } from '@app/protocol';
import type {
  AgentAccount,
  AgentAccountAgent,
  AgentAccountKind,
  AgentLoginAgent,
  AgentAccountStatus,
  AgentCredentialSource,
} from '@app/protocol';
import type { StatusTone } from '../../ui/tone';

/*
 * The words of the agent accounts page: what each kind of account is, what
 * each option means, and where each agent's sessions take their credential
 * from.
 */

/** What each kind of account is called, per agent. */
export const KIND_LABELS: Readonly<Record<AgentAccountAgent, Record<AgentAccountKind, string>>> = {
  'claude-code': {
    api_key: 'Anthropic API key',
    oauth_token: 'Claude token (setup-token)',
    cli_login: 'Claude sign-in',
  },
  codex: {
    api_key: 'OpenAI API key',
    oauth_token: 'Token',
    cli_login: 'ChatGPT sign-in',
  },
  'gemini-cli': { api_key: 'Gemini API key', oauth_token: 'Token', cli_login: 'Sign-in' },
  opencode: { api_key: 'Provider API key', oauth_token: 'Token', cli_login: 'Sign-in' },
  aider: { api_key: 'Provider API key', oauth_token: 'Token', cli_login: 'Sign-in' },
};

/** The word and colour of each account status. */
export const STATUS_LOOK: Readonly<
  Record<AgentAccountStatus, { label: string; tone: StatusTone }>
> = {
  ready: { label: 'Ready', tone: 'green' },
  sign_in_needed: { label: 'Sign-in needed', tone: 'orange' },
  unreadable: { label: 'Cannot be read', tone: 'red' },
};

/** The sign-in option of each agent: its button and what it does. */
export const SIGN_IN_TEXT: Readonly<
  Record<AgentLoginAgent, { title: string; button: string; description: string }>
> = {
  'claude-code': {
    title: 'Sign in with Claude',
    button: 'Sign in with Claude',
    description:
      'Runs Claude Code’s own sign-in (claude auth login) in a short-lived sandbox. You sign in on Claude’s page and paste back the code it shows. Claude Code keeps its credentials on a private volume that only your sessions mount: this app never reads, stores or sees them.',
  },
  codex: {
    title: 'Sign in with ChatGPT',
    button: 'Sign in with ChatGPT',
    description:
      'Runs Codex’s own device-code sign-in (codex login --device-auth) in a short-lived sandbox. You open OpenAI’s page, enter the one-time code shown here and approve. Codex keeps its credentials on a private volume that only your sessions mount: this app never reads them. Device-code sign-in must be enabled in your ChatGPT security settings.',
  },
};

const PROVIDER_KEY_TEXT = {
  field: 'Anthropic or OpenAI API key',
  placeholder: 'sk-…',
  description:
    'Add a key for each provider you use. Sessions use the default key for the model’s provider through the model gateway.',
};

/** The paste option of each agent: its field and what each accepted secret means. */
export const PASTE_TEXT: Readonly<
  Record<AgentAccountAgent, { field: string; placeholder: string; description: string }>
> = {
  'claude-code': {
    field: 'Key or token',
    placeholder: 'sk-ant-…',
    description:
      'An Anthropic API key (sk-ant-api…) bills your Anthropic API account. A token from claude setup-token (sk-ant-oat…) uses your own Claude subscription. It is stored encrypted and never shown again: only its last four characters are.',
  },
  codex: {
    field: 'OpenAI API key',
    placeholder: 'sk-…',
    description:
      'An OpenAI API key (sk-…) bills your OpenAI Platform account. It is stored encrypted and never shown again: only its last four characters are.',
  },
  'gemini-cli': {
    field: 'Gemini API key',
    placeholder: 'AIza…',
    description:
      'Paste a Gemini API key from Google AI Studio. Gemini CLI needs direct access to Google’s API.',
  },
  opencode: PROVIDER_KEY_TEXT,
  aider: PROVIDER_KEY_TEXT,
};

/**
 * Says where an agent's sessions take their credential from.
 *
 * @param agent - The agent.
 * @param source - The source the server reports.
 * @param account - The default account, when the source is one.
 * @returns The sentence, and whether it is a problem.
 */
export function sourceSentence(
  agent: AgentAccountAgent,
  source: AgentCredentialSource,
  account: AgentAccount | undefined,
): { text: string; warning: boolean } {
  switch (source) {
    case 'account':
      return {
        text: usesModelProvider(agent)
          ? 'Sessions use the default key for the model’s provider.'
          : `Sessions use ${account?.label ?? 'your default account'}.`,
        warning: false,
      };
    case 'environment':
      return {
        text: 'Sessions use the server’s own credential, set by whoever runs it, until you choose an account.',
        warning: false,
      };
    case 'in_session_sign_in':
      return {
        text: 'No account yet: each Codex session asks you to sign in with a device code.',
        warning: false,
      };
    case 'none':
      return {
        text: `No account yet: ${AGENT_DRIVER_LABELS[agent]} sessions cannot start until you add one.`,
        warning: true,
      };
  }
}

/**
 * Says what removing an account does.
 *
 * @param account - The account.
 * @returns The sentence of the confirmation.
 */
export function removalDescription(account: AgentAccount): string {
  return account.kind === 'cli_login'
    ? 'Its credential volume is deleted once no session uses it. Sessions already running keep it until they stop.'
    : 'The key or token is deleted from this server. Sessions already running keep it until they restart.';
}
