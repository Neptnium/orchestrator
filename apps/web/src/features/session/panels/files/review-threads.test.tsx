// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../../../test/app';
import { cleanup, click } from '../../../../../test/dom';
import { json } from '../../../../../test/fixtures/v2/responses';
import { fixtureSessionPath } from '../../../../../test/fixtures/v2/shared/sessions';
import { resetFilesViews } from './files-view';
import {
  emptyReviewThreads,
  inlineReviewThread,
  reviewChanges,
  outdatedReviewThread,
  reviewPath,
} from './fixtures';

const threadPath = '/workspace/threads';

async function openPatch(options: Omit<Parameters<typeof renderApp>[0], 'route'> = {}) {
  localStorage.setItem('shell.sidePanelTab', '"files"');
  localStorage.setItem('shell.sidePanelOpen', 'true');
  const app = await renderApp({ route: fixtureSessionPath('sleigh-bus'), ...options });
  click(await waitFor(() => named('[role="tab"]', 'Changes')));
  click(await waitFor(() => named('button', `Diff for ${reviewPath}`)));
  await waitFor(() => named('button', 'Select old line 5'));
  return app;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetFilesViews();
  vi.unstubAllGlobals();
});

it('creates threads from the old side and a contiguous range on the new side', async () => {
  const submitted: unknown[] = [];
  await openPatch({
    respond: ({ pathname, method, body }) => {
      if (method === 'POST' && pathname.endsWith(threadPath)) {
        submitted.push(body);
        return { status: 204, contentType: '', body: '' };
      }
      return undefined;
    },
  });
  click(named('button', 'Select old line 5')!);
  click(named('button', 'Start thread')!);
  typeInto(field('Review comment')!, 'What did the old code return?');
  click(named('button', 'Start thread')!);
  await waitFor(() => submitted.length === 1 && field('Review comment') === null);

  click(named('button', 'Select new line 5')!);
  click(named('button', 'Select new line 6')!);
  click(named('button', 'Start thread')!);
  typeInto(field('Review comment')!, 'How are retries queued?');
  click(named('button', 'Start thread')!);
  await waitFor(() => submitted.length === 2);
  expect(submitted).toEqual([
    {
      anchor: {
        ...inlineReviewThread.anchor,
        side: 'old',
        start: 5,
        end: 5,
        quote: '  return send(order);',
      },
      body: 'What did the old code return?',
    },
    { anchor: inlineReviewThread.anchor, body: 'How are retries queued?' },
  ]);
});

it('relocates a unique exact quote and keeps outdated and missing-file threads with their quotes', async () => {
  const relocated = {
    ...inlineReviewThread,
    anchor: { ...inlineReviewThread.anchor, identity: '2'.repeat(64), start: 24, end: 25 },
  };
  const missing = {
    ...outdatedReviewThread,
    id: 'ee000000-0000-4000-8000-000000000099',
    anchor: { ...outdatedReviewThread.anchor, path: 'src/removed.ts', quote: 'previous contents' },
  };
  await openPatch({
    respond: ({ pathname }) =>
      pathname.endsWith(threadPath)
        ? json(200, { ...emptyReviewThreads, threads: [relocated, outdatedReviewThread, missing] })
        : undefined,
  });
  const moved = await waitFor(() =>
    named('article', `Review thread on ${reviewPath}, New lines 5–6`),
  );
  expect(moved.closest('[role="region"]')?.getAttribute('aria-label')).toBe(
    `Unified diff for ${reviewPath}`,
  );
  expect(
    hasText('retryImmediately(order);', await waitFor(() => named('section', 'Outdated'))),
  ).toBe(true);
  expect(hasText('previous contents')).toBe(true);
  expect(named('span', '2 review threads')).not.toBeNull();
});

it('keeps threads beyond the first diff batch actionable until their lines are shown', async () => {
  const distant = {
    ...inlineReviewThread,
    anchor: { ...inlineReviewThread.anchor, start: 275, end: 275, quote: 'line 275' },
  };
  const patch = [
    '@@ -5,1 +5,301 @@',
    ' shared',
    ...Array.from({ length: 300 }, (_, index) => `+line ${index + 6}`),
  ].join('\n');
  await openPatch({
    respond: ({ pathname }) => {
      if (pathname.endsWith(threadPath)) {
        return json(200, { ...emptyReviewThreads, threads: [distant] });
      }
      if (pathname.endsWith('/workspace/patch')) {
        return json(200, {
          repository: 'root',
          snapshot: reviewChanges.snapshot,
          path: reviewPath,
          identity: distant.anchor.identity,
          kind: 'text',
          patch,
        });
      }
      return undefined;
    },
  });

  expect(named('button', 'Select new line 275')).toBeNull();
  const deferred = await waitFor(() => named('section', 'Threads below visible lines'));
  expect(hasText('Does the queue deduplicate retries', deferred)).toBe(true);
  click(named('button', 'Reply')!);
  expect(field('Reply')).not.toBeNull();
  click(named('button', 'Cancel')!);
  click(named('button', 'Show more diff lines')!);

  const inline = await waitFor(() =>
    named('article', `Review thread on ${reviewPath}, New line 275`),
  );
  expect(inline.closest('[role="region"]')?.getAttribute('aria-label')).toBe(
    `Unified diff for ${reviewPath}`,
  );
  expect(named('section', 'Threads below visible lines')).toBeNull();
});

it('previews the exact prompt, refreshes after a conflict, and requires a second confirmation', async () => {
  let revised = false;
  const submitted: { preview: string; note: string }[] = [];
  await openPatch({
    respond: ({ pathname, method, body }) => {
      if (method === 'GET' && pathname.endsWith(threadPath)) {
        const current = revised
          ? {
              ...inlineReviewThread,
              comments: inlineReviewThread.comments.map((comment) => ({
                ...comment,
                body: 'Check the revised queue.',
              })),
            }
          : inlineReviewThread;
        return json(200, { ...emptyReviewThreads, threads: [current] });
      }
      if (method === 'POST' && pathname.endsWith('/send')) {
        submitted.push(body as { preview: string; note: string });
        if (!revised) {
          revised = true;
          return json(409, {
            statusCode: 409,
            error: 'Conflict',
            message: 'The thread changed.',
            code: 'review_thread_changed',
          });
        }
        return json(202, { commandId: 'ee000000-0000-4000-8000-000000000066' });
      }
      return undefined;
    },
  });
  click(await waitFor(() => named('button', 'Ask the agent')));
  await waitFor(() => document.querySelector('[role="dialog"]'));
  typeInto(field('Note (optional)')!, 'Explain the retry.\nName: still a note');
  const before = named('pre', 'Message preview')!.textContent;
  expect(before).toContain('- Camille wrote:');
  expect(before).toContain('  > Name: still a note');
  click(named('button', 'Send to agent')!);
  const refresh = await waitFor(() => named('button', 'Refresh preview'));
  expect(named<HTMLButtonElement>('button', 'Send to agent')?.disabled).toBe(true);
  click(refresh);
  await waitFor(() => hasText('Check the revised queue.', named('pre', 'Message preview')!));
  const after = named('pre', 'Message preview')!.textContent;
  expect(submitted).toHaveLength(1);
  click(named('button', 'Send to agent')!);
  await waitFor(() => document.querySelector('[role="dialog"]') === null);
  expect(submitted).toEqual([
    { preview: before, note: 'Explain the retry.\nName: still a note' },
    { preview: after, note: 'Explain the retry.\nName: still a note' },
  ]);
});

it('asks directly about a fresh selection through the same preview dialog', async () => {
  const app = await openPatch({
    respond: ({ pathname, method }) =>
      method === 'POST' && pathname.endsWith('/send-selection')
        ? json(202, { commandId: 'ee000000-0000-4000-8000-000000000066' })
        : undefined,
  });
  click(named('button', 'Select old line 5')!);
  click(await waitFor(() => named('button', 'Ask the agent about this selection')));
  const preview = (await waitFor(() => named('pre', 'Message preview'))).textContent;
  expect(preview).toContain('Selection: Old line 5');
  click(named('button', 'Send to agent')!);
  await waitFor(() => document.querySelector('[role="dialog"]') === null);
  expect(
    app.requests.find(({ method, path }) => method === 'POST' && path.endsWith('/send-selection'))
      ?.body,
  ).toEqual({
    preview,
    note: '',
    anchor: { ...inlineReviewThread.anchor, side: 'old', end: 5, quote: '  return send(order);' },
  });
});
