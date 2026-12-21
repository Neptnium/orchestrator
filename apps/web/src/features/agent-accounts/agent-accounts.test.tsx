// @vitest-environment jsdom
import {
  AGENT_ACCOUNTS_API_PATH,
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AGENT_LOGINS_PATH,
  PRODUCT_VERSION,
  type AgentLogin,
  agentAccountPath,
  agentLoginCancelPath,
  agentLoginCodePath,
  agentLoginPath,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  field,
  hasText,
  named,
  renderApp,
  type RenderAppOptions,
  type RenderedApp,
  typeInto,
  waitFor,
} from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { account } from '../../../test/fixtures/v2/auth/account.ts';
import type { MockRequest, MockResponse } from '../../../test/fixtures/v2/contracts.ts';
import { json } from '../../../test/fixtures/v2/responses.ts';
import { MISSING_ROUTES_TEXT } from './api';
import {
  agentAccountsSample,
  claudeKeyAccount,
  agentLogin,
  CLAUDE_KEY_ACCOUNT_ID,
  NEW_AGENT_LOGIN_ID,
} from './fixtures';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const PAGE = AGENT_ACCOUNTS_SETTINGS_PAGE_PATH;

/*
 * Dummy values in each vendor's format, built at run time so no source line
 * looks like a credential. Real credentials never appear in tests.
 */
const ANTHROPIC_KEY = ['sk', 'ant', 'api03-Dummy0Value1For2Tests3Onlyabcd'].join('-');
const CLAUDE_TOKEN = ['sk', 'ant', 'oat01-Dummy0Value1For2Tests3Onlyefgh'].join('-');
const CODE = 'fakeAuthCode0123#fakeState4567';
const CLAUDE_URL = 'https://claude.com/cai/oauth/authorize?code=true&state=fakeState4567';

/**
 * Opens the page and waits until the list is shown.
 *
 * @param options - Other `renderApp` options.
 * @returns The app.
 */
async function openPage(options: Partial<RenderAppOptions> = {}): Promise<RenderedApp> {
  const app = await renderApp({ route: PAGE, ...options });
  await waitFor(() => document.querySelector('[aria-label="Loading agent accounts"]') === null);
  return app;
}

/**
 * The section of an agent, by its heading.
 *
 * @param name - "Claude Code" or "Codex".
 * @returns The section.
 */
function section(name: string): HTMLElement {
  const found = Array.from(document.querySelectorAll<HTMLElement>('main section')).find(
    (candidate) => candidate.querySelector('h3')?.textContent === name,
  );
  if (found === undefined) throw new Error(`No section ${name}`);
  return found;
}

/**
 * A button inside an element, by its accessible name.
 *
 * @param root - Where to look.
 * @param name - Its name.
 * @returns The button.
 */
function buttonIn(root: HTMLElement, name: string): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
  );
  if (found === undefined) throw new Error(`No button ${name}`);
  return found;
}

/**
 * The requests sent to a path with a method.
 *
 * @param app - The app.
 * @param method - HTTP method.
 * @param path - URL path.
 * @returns Their bodies.
 */
function sent(app: RenderedApp, method: string, path: string): unknown[] {
  return app.requests
    .filter((request) => request.method === method && request.path === path)
    .map((request) => request.body);
}

/** Everything the browser keeps: the page, both storages. */
function kept(): string {
  const storage = (store: Storage): string =>
    Array.from({ length: store.length }, (_, index) => store.getItem(store.key(index) ?? ''))
      .filter((value) => value !== null)
      .join('\n');
  return [document.body.innerHTML, storage(localStorage), storage(sessionStorage)].join('\n');
}

/**
 * A stand-in for the server's sign-in: answers the sign-in routes with a
 * state the test moves forward, and records the codes sent.
 */
function signInServer(agent: 'claude-code' | 'codex'): {
  respond: (request: MockRequest) => MockResponse | undefined;
  set: (fields: Partial<AgentLogin>) => void;
  codes: unknown[];
} {
  let current: AgentLogin | null = null;
  const codes: unknown[] = [];
  return {
    codes,
    set: (fields) => {
      current = agentLogin(agent, { ...current, ...fields });
    },
    respond: (request) => {
      if (request.method === 'POST' && request.pathname === AGENT_LOGINS_PATH) {
        current = agentLogin(agent);
        return json(201, current);
      }
      if (current === null) return undefined;
      if (request.method === 'GET' && request.pathname === agentLoginPath(NEW_AGENT_LOGIN_ID)) {
        return json(200, current);
      }
      if (
        request.method === 'POST' &&
        request.pathname === agentLoginCodePath(NEW_AGENT_LOGIN_ID)
      ) {
        codes.push(request.body);
        current = agentLogin(agent, { ...current, status: 'verifying' });
        return json(200, current);
      }
      if (
        request.method === 'POST' &&
        request.pathname === agentLoginCancelPath(NEW_AGENT_LOGIN_ID)
      ) {
        current = agentLogin(agent, { ...current, status: 'cancelled' });
        return json(200, current);
      }
      return undefined;
    },
  };
}

describe('the entry point', () => {
  it.each([
    ['an admin', account, true],
    ['an account that is not an admin', { ...account, admin: false }, false],
  ])('opens the page for %s, from the sidebar', async (_case, me, admin) => {
    const app = await renderApp({
      route: '/',
      respond: (request) => (request.pathname === '/api/auth/me' ? json(200, me) : undefined),
    });
    click(named<HTMLButtonElement>('nav button', 'Settings')!);
    click(await waitFor(() => named('nav[aria-label="Settings sections"] a', 'Agent accounts')));
    await waitFor(() => app.router.state.location.pathname === PAGE);
    await waitFor(() => document.querySelector('main h2')?.textContent === 'Agent accounts');
    expect(document.querySelector('h1')?.textContent).toBe('Settings');
    expect(hasText(`Version ${PRODUCT_VERSION}`)).toBe(true);
    const sections = document.querySelector('nav[aria-label="Settings sections"]');
    expect(sections?.querySelector('a[aria-current="page"]')?.textContent).toBe('Agent accounts');
    // The instance's settings are for admins only.
    expect(named('nav[aria-label="Settings sections"] a', 'Source control') !== null).toBe(admin);
  });
});

describe('the accounts', () => {
  it('lists API key accounts with their existing masked hint', async () => {
    await openPage();
    const claude = section('Claude Code');
    expect(hasText('Sessions use Anthropic API key.', claude)).toBe(true);
    const rows = claude.querySelectorAll('ul[aria-label="Claude Code accounts"] > li');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.querySelector('[role="img"][aria-label="Claude Code"]')).not.toBeNull();
    expect(rows[0]?.textContent).toContain('Anthropic API key');
    expect(rows[0]?.querySelector('code')?.textContent).toBe(claudeKeyAccount.hint);
    expect(hasText('Default', claude)).toBe(true);
    expect(hasText('Ready', claude)).toBe(true);
    const codex = section('Codex');
    expect(hasText('each Codex session asks you to sign in with a device code', codex)).toBe(true);
    // Both ways to add one, with what each means.
    for (const name of ['Claude Code', 'Codex']) {
      const block = section(name);
      expect(block.querySelector(`h4 [role="img"][aria-label="${name}"]`)).not.toBeNull();
      expect(hasText('Paste a key or token', block)).toBe(true);
      expect(hasText('a private volume used by your sessions and model refreshes', block)).toBe(
        true,
      );
    }
    expect(hasText('sk-ant-oat', claude)).toBe(true);
  });

  it('only shows an email beneath an identified CLI account', async () => {
    const account = {
      ...claudeKeyAccount,
      id: 'c0ffee00-0000-4000-8000-000000000032',
      kind: 'cli_login' as const,
      isDefault: false,
      label: 'Subscription',
      hint: null,
    };
    const email = 'a-long-identity-for-a-subscription-account@example.com';
    await openPage({
      mock: {
        agentAccounts: {
          ...agentAccountsSample,
          accounts: [
            { ...account, email },
            { ...account, id: 'c0ffee00-0000-4000-8000-000000000033', agent: 'codex' },
            { ...claudeKeyAccount, email },
          ],
        },
      },
    });
    const [claudeRow, keyRow] = section('Claude Code').querySelectorAll('li');
    const identity = claudeRow?.querySelector(`p[title="${email}"]`);
    expect(identity?.textContent).toBe(email);
    expect(identity?.classList.contains('truncate')).toBe(true);
    expect(claudeRow?.querySelector('h4')?.textContent).toBe('Subscription');
    expect(keyRow?.querySelector('code')?.textContent).toBe(claudeKeyAccount.hint);
    expect(keyRow?.textContent).not.toContain(email);
    const codexRow = section('Codex').querySelector('li');
    expect(codexRow).not.toBeNull();
    expect(codexRow?.querySelector('p')).toBeNull();
  });

  it('warns before saving a subscription grant to selected members', async () => {
    const organizationId = 'c0ffee00-0000-4000-8000-000000000033';
    const memberId = 'c0ffee00-0000-4000-8000-000000000044';
    const base = `/api/organizations/${organizationId}`;
    const settings = `${base}/agent-accounts`;
    const sharing = `${settings}/${CLAUDE_KEY_ACCOUNT_ID}/sharing`;
    const subscription = {
      ...claudeKeyAccount,
      kind: 'oauth_token' as const,
      label: 'My subscription',
      hint: null,
    };
    const me = {
      ...account,
      currentOrganization: { id: organizationId, name: 'Team', slug: 'team', role: 'owner' },
    };
    const app = await openPage({
      mock: { agentAccounts: { ...agentAccountsSample, accounts: [subscription] } },
      respond: ({ method, pathname, body }) => {
        if (pathname === '/api/auth/me') return json(200, me);
        if (pathname === `${settings}/options`) return json(200, { accounts: [] });
        if (pathname === `${settings}/policy`) return json(200, { allowSandboxSharing: true });
        if (pathname === `${settings}/${subscription.id}/usage`) return json(200, []);
        if (pathname === sharing)
          return json(200, method === 'PUT' ? body : { everyone: false, memberIds: [] });
        if (pathname === `${base}/members`)
          return json(200, [
            {
              userId: memberId,
              email: 'member@example.com',
              role: 'member',
              joinedAt: subscription.createdAt,
              disabled: false,
            },
          ]);
      },
    });
    click(buttonIn(section('Claude Code'), 'Share'));
    await waitFor(() => hasText('Consumer subscription terms prohibit sharing'));
    const control = await waitFor(() =>
      document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]'),
    );
    click(control);
    click(button('Save sharing'));
    await waitFor(() => sent(app, 'PUT', sharing).length === 1);
    expect(sent(app, 'PUT', sharing)).toEqual([{ everyone: false, memberIds: [memberId] }]);
  });

  it('warns when an agent has no account at all', async () => {
    await openPage({
      mock: {
        agentAccounts: {
          ...agentAccountsSample,
          accounts: [],
          agents: [
            { agent: 'claude-code', defaultAccountId: null, source: 'none' },
            { agent: 'codex', defaultAccountId: null, source: 'in_session_sign_in' },
          ],
        },
      },
    });
    expect(
      hasText('Claude Code sessions cannot start until you add one', section('Claude Code')),
    ).toBe(true);
  });

  it('says so on a server from before agent accounts', async () => {
    await openPage({ mock: { agentAccountsState: 'missing' } });
    await waitFor(() => hasText(MISSING_ROUTES_TEXT));
  });

  it('removes an account after a confirmation', async () => {
    const app = await openPage();
    click(buttonIn(section('Claude Code'), 'Remove Anthropic API key'));
    await waitFor(() => hasText('Remove Anthropic API key?'));
    click(button('Remove'));
    await waitFor(() => sent(app, 'DELETE', agentAccountPath(CLAUDE_KEY_ACCOUNT_ID)).length === 1);
    await waitFor(
      () => section('Claude Code').querySelector('ul[aria-label="Claude Code accounts"]') === null,
    );
  });
});

describe('pasting a key or token', () => {
  it('shows the server’s account limit on the paste form', async () => {
    const message =
      'The limit is 50 personal agent accounts. Remove an account before adding another.';
    await openPage({
      respond: ({ method, pathname }) =>
        method === 'POST' && pathname === AGENT_ACCOUNTS_API_PATH
          ? json(409, { code: 'limit_reached', message, statusCode: 409 })
          : undefined,
    });
    const claude = section('Claude Code');
    const input = claude.querySelector<HTMLInputElement>('input[type="password"]');
    if (input === null) throw new Error('No field');
    typeInto(input, ANTHROPIC_KEY);
    click(buttonIn(claude, 'Save'));
    await waitFor(() => hasText(message, claude));
  });

  it('checks the format first and never sends a text that is not a key', async () => {
    const app = await openPage();
    const claude = section('Claude Code');
    const input = claude.querySelector<HTMLInputElement>('input[type="password"]');
    if (input === null) throw new Error('No field');
    typeInto(input, 'my claude.ai password');
    click(buttonIn(claude, 'Save'));
    await waitFor(() => hasText('Paste an Anthropic API key', claude));
    expect(sent(app, 'POST', AGENT_ACCOUNTS_API_PATH)).toEqual([]);
  });

  it('sends a token once, write-only, and forgets it', async () => {
    const app = await openPage();
    const claude = section('Claude Code');
    const input = claude.querySelector<HTMLInputElement>('input[type="password"]');
    if (input === null) throw new Error('No field');
    expect(input.autocomplete).toBe('off');
    typeInto(input, CLAUDE_TOKEN);
    await waitFor(() => hasText('Recognized: Claude token (setup-token)', claude));
    const label = field<HTMLInputElement>('Label (optional)');
    if (label === null) throw new Error('No label field');
    typeInto(label, 'My subscription');
    click(buttonIn(claude, 'Save'));
    await waitFor(() => hasText('My subscription saved.', claude));
    expect(sent(app, 'POST', AGENT_ACCOUNTS_API_PATH)).toEqual([
      { agent: 'claude-code', secret: CLAUDE_TOKEN, label: 'My subscription' },
    ]);
    expect(input.value).toBe('');
    // The token is nowhere in the page or the storages.
    await waitFor(
      () =>
        section('Claude Code').querySelectorAll('ul[aria-label="Claude Code accounts"] > li')
          .length === 2,
    );
    expect(kept()).not.toContain(CLAUDE_TOKEN);
  });

  it('makes another account the default', async () => {
    const app = await openPage();
    const claude = section('Claude Code');
    const input = claude.querySelector<HTMLInputElement>('input[type="password"]');
    if (input === null) throw new Error('No field');
    typeInto(input, ANTHROPIC_KEY);
    click(buttonIn(claude, 'Save'));
    await waitFor(() => hasText('API key saved.', section('Claude Code')));
    click(await waitFor(() => buttonIn(section('Claude Code'), 'Use for sessions')));
    await waitFor(() => sent(app, 'PUT', '/api/agent-accounts/default').length === 1);
    expect(kept()).not.toContain(ANTHROPIC_KEY);
  });

  it('explains why a key cannot be stored without an encryption key', async () => {
    await openPage({
      mock: { agentAccounts: { ...agentAccountsSample, encryptionAvailable: false } },
    });
    const claude = section('Claude Code');
    expect(hasText('no encryption key (ORCH_ENVIRONMENT_KEY)', claude)).toBe(true);
    expect(claude.querySelector('input[type="password"]')).toBeNull();
  });
});

describe('signing in with the CLI', () => {
  it("Claude: opens Claude's page, sends the pasted code once, and reports success", async () => {
    const server = signInServer('claude-code');
    const app = await openPage({ respond: server.respond });
    const claude = section('Claude Code');
    click(buttonIn(claude, 'Sign in with Claude'));
    await waitFor(() => hasText('Starting a sign-in sandbox…', section('Claude Code')));

    server.set({ status: 'waiting', url: CLAUDE_URL });
    const link = await waitFor(() => named<HTMLAnchorElement>('a', 'Open claude.com'), 3000);
    expect(link.href).toBe(CLAUDE_URL);
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');

    const input = field<HTMLInputElement>('2. Paste the code the page shows');
    if (input === null) throw new Error('No code field');
    typeInto(input, 'not the code');
    click(buttonIn(section('Claude Code'), 'Send the code'));
    await waitFor(() => hasText('including the # in the middle'));
    expect(server.codes).toEqual([]);

    typeInto(input, ` ${CODE} `);
    click(buttonIn(section('Claude Code'), 'Send the code'));
    await waitFor(() => hasText('Claude Code is checking the code…'));
    expect(server.codes).toEqual([{ code: CODE }]);
    expect(kept()).not.toContain(CODE);

    server.set({ status: 'succeeded', finishedAt: '2026-12-10T23:00:00.000Z' });
    await waitFor(() => hasText('Signed in.', section('Claude Code')), 3000);
    // The list is read again for the new account.
    await waitFor(() => sent(app, 'GET', AGENT_ACCOUNTS_API_PATH).length >= 2);
  });

  it("Codex: shows OpenAI's page and the one-time code, with no code to paste back", async () => {
    const server = signInServer('codex');
    await openPage({ respond: server.respond });
    click(buttonIn(section('Codex'), 'Sign in with ChatGPT'));
    await waitFor(() => hasText('Starting a sign-in sandbox…', section('Codex')));
    server.set({
      status: 'waiting',
      url: 'https://auth.openai.com/codex/device',
      userCode: 'ABCD-12345',
    });
    await waitFor(() => named('a', 'Open auth.openai.com'), 3000);
    const codex = section('Codex');
    expect(hasText('ABCD-12345', codex)).toBe(true);
    expect(hasText('Waiting for your approval', codex)).toBe(true);
    expect(field('2. Paste the code the page shows')).toBeNull();
  });

  it('shows the rebuild command for a stale sign-in sandbox, and starts again', async () => {
    const server = signInServer('claude-code');
    const app = await openPage({ respond: server.respond });
    click(buttonIn(section('Claude Code'), 'Sign in with Claude'));
    await waitFor(() => hasText('Starting a sign-in sandbox…', section('Claude Code')));
    const message =
      'The sandbox image agents:test is incompatible. Rebuild it with --profile agents up --build.';
    server.set({
      status: 'failed',
      failure: { code: 'image_incompatible', message },
    });
    await waitFor(() => hasText(message), 3000);
    expect(hasText('Starting a sign-in sandbox…', section('Claude Code'))).toBe(false);
    click(buttonIn(section('Claude Code'), 'Start again'));
    await waitFor(() => sent(app, 'POST', AGENT_LOGINS_PATH).length === 2);
  });

  it('cancels a running sign-in', async () => {
    const server = signInServer('claude-code');
    const app = await openPage({ respond: server.respond });
    click(buttonIn(section('Claude Code'), 'Sign in with Claude'));
    click(await waitFor(() => buttonIn(section('Claude Code'), 'Cancel sign-in')));
    await waitFor(() => hasText('Sign-in cancelled.'));
    expect(sent(app, 'POST', agentLoginCancelPath(NEW_AGENT_LOGIN_ID))).toHaveLength(1);
  });

  it('follows a sign-in still running when the page opens', async () => {
    const server = signInServer('codex');
    server.set({
      status: 'waiting',
      url: 'https://auth.openai.com/codex/device',
      userCode: 'WXYZ-98765',
    });
    await openPage({
      respond: server.respond,
      mock: {
        agentAccounts: {
          ...agentAccountsSample,
          logins: [
            agentLogin('codex', {
              status: 'waiting',
              url: 'https://auth.openai.com/codex/device',
              userCode: 'WXYZ-98765',
            }),
          ],
        },
      },
    });
    await waitFor(() => hasText('WXYZ-98765', section('Codex')));
  });
});
