import type { ShotGroup } from '../../../scripts/shots';
import { longChatPrompt } from '../../../test/fixtures/v2/chat/data';
import { neverProbedDrivers } from '../../../test/fixtures/v2/session/composer/catalog';

/** Selector of the composer's model pill. */
const MODEL_PILL = 'button[aria-label^="Model:"]';

/** Selectors of the picker's agent tiles and of its effort row. */
const CLAUDE = 'button[aria-label="Claude Code"]';
const CODEX = 'button[aria-label="Codex"]';
const EFFORT = 'button[aria-label^="Effort: "]';
const FAST_MODE = 'button[aria-label="Fast mode"]';

/** Submits the filled draft and optionally holds the create response for the pending capture. */
function submitDraft() {
  if (new URLSearchParams(location.search).has('pending')) {
    const fetchResponse = window.fetch.bind(window);
    window.fetch = (input, init) =>
      input === '/api/sessions' && init?.method === 'POST'
        ? new Promise<Response>(() => undefined)
        : fetchResponse(input, init);
  }
  document.addEventListener('input', (event) => {
    if (!(event.target instanceof HTMLTextAreaElement)) return;
    const form = event.target.form;
    requestAnimationFrame(() => form?.requestSubmit());
  });
}

export default [
  {
    order: 35,
    shots: [
      { name: 'new-chat', route: '/chat/new', waitFor: 'button[aria-label^="Model:"]' },
      // The picker of a new chat, with no session and no sandbox: the same
      // controls as a running session, from the account's catalog alone.
      {
        name: 'new-chat-picker-claude',
        route: '/chat/new',
        fullPage: false,
        clicks: [MODEL_PILL, CLAUDE],
        waitForAfter: FAST_MODE,
      },
      {
        name: 'new-chat-picker-claude-ultracode',
        route: '/chat/new',
        fullPage: false,
        clicks: [MODEL_PILL, CLAUDE, EFFORT],
        waitForAfter: '[role="menuitemcheckbox"]',
      },
      {
        // Chosen before the sandbox starts: fast mode, 500k and Ultracode on.
        name: 'new-chat-picker-claude-chosen',
        route: '/chat/new',
        fullPage: false,
        clicks: [
          MODEL_PILL,
          CLAUDE,
          FAST_MODE,
          '[role="radio"]:has-text("500k")',
          EFFORT,
          '[role="menuitemcheckbox"]',
        ],
        waitForAfter: '[role="menuitemcheckbox"][aria-checked="true"]',
      },
      {
        // Codex: no window and no Ultracode; fast mode on the models with one.
        name: 'new-chat-picker-codex',
        route: '/chat/new',
        fullPage: false,
        clicks: [MODEL_PILL, CODEX, '[role="option"]:has-text("GPT-6.2-Sol")', MODEL_PILL],
        waitForAfter: FAST_MODE,
      },
      {
        name: 'new-chat-picker-codex-no-fast-mode',
        route: '/chat/new',
        fullPage: false,
        clicks: [MODEL_PILL, CODEX],
        waitForAfter: '[role="option"]:has-text("GPT-6.2-Astra")',
      },
      {
        // An account nothing was read from yet: the agent's own table.
        name: 'new-chat-picker-never-probed',
        route: '/chat/new',
        fullPage: false,
        mock: { driverCatalog: neverProbedDrivers },
        clicks: [MODEL_PILL, CLAUDE, EFFORT],
        waitForAfter: '[role="menuitemcheckbox"]',
      },
      { name: 'new-chat-no-account', route: '/chat/new', mock: { chatCatalog: 'unconfigured' } },
      { name: 'new-chat-catalog-error', route: '/chat/new', mock: { chatCatalog: 'error' } },
      {
        name: 'new-chat-model-required',
        route: '/chat/new',
        mock: { chatCatalog: 'requires-model' },
        fills: [['textarea', 'Help me plan the spring trail survey.']],
        waitForAfter: 'text=Choose a model to send your message.',
      },
      { name: 'new-chat-long-prompt', route: '/chat/new', fills: [['textarea', longChatPrompt]] },
      {
        name: 'new-chat-create-error',
        route: '/chat/new',
        mock: { chatCreateError: true },
        waitFor: 'button[aria-label^="Model:"]',
        initScript: submitDraft,
        fills: [['textarea', 'Help me plan the spring trail survey.']],
        waitForAfter: '[role="alert"]',
      },
      {
        name: 'new-chat-sending',
        route: '/chat/new?pending',
        waitFor: 'button[aria-label^="Model:"]',
        initScript: submitDraft,
        fills: [['textarea', 'Help me plan the spring trail survey.']],
        waitForAfter: 'textarea:disabled',
      },
    ],
  },
] satisfies readonly ShotGroup[];
