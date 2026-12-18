import type { ShotGroup } from '../../../scripts/shots';
import { longChatPrompt } from '../../../test/fixtures/v2/chat/data';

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
