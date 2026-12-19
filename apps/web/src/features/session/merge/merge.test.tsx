// @vitest-environment jsdom
import {
  type MergeOptions,
  type MergeRequest,
  PullRequestDetailSchema,
  type PullRequestDetail,
  type SessionDetail,
} from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { typeInto, waitFor } from '../../../../test/app';
import { button, cleanup, click, render } from '../../../../test/dom';
import {
  mergeablePullRequest,
  mergeOptions,
  mergeRequests,
  mergeSession,
} from '../../../../test/fixtures/v2/session/merge/data';
import { pullRequestVariants } from '../../../../test/fixtures/v2/session/panels/info/data';
import { MergeControl } from './MergeControl';
import { MergeRequestCard } from './MergeRequestCard';

type FetchMock = ReturnType<typeof vi.fn<(path: string, init?: RequestInit) => Promise<Response>>>;

/** Answers the merge routes: the options, then `answers` for the mutations. */
function stubFetch(options: MergeOptions, answers: Record<string, unknown> = {}): FetchMock {
  const fetch = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>((path, init) => {
    if (init?.method === 'POST') {
      const answer = Object.entries(answers).find(([suffix]) => path.endsWith(suffix));
      if (answer !== undefined) {
        const [, body] = answer;
        return Promise.resolve(
          body instanceof Response ? body : Response.json(body, { status: 200 }),
        );
      }
    }
    if (path.endsWith('/pull-request/merge')) return Promise.resolve(Response.json(options));
    return Promise.resolve(Response.json({ message: 'not mocked' }, { status: 404 }));
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const clients = new WeakMap<HTMLElement, QueryClient>();

function show(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  clients.set(rendered.container, client);
  return rendered;
}

/** The query client a tree was rendered with, for a rerender with new props. */
function clientOf(container: HTMLElement): QueryClient {
  const client = clients.get(container);
  if (client === undefined) throw new Error('Not rendered with show()');
  return client;
}

const session: SessionDetail = { ...mergeSession, mergeRequests: [] };

/** The confirming button of the merge dialog. */
function confirmButton(): HTMLButtonElement | null {
  const dialog = document.querySelector('[role="dialog"]');
  return (
    [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
      (candidate) => candidate.textContent.trim() !== 'Cancel',
    ) ?? null
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('MergeControl', () => {
  it('merges the head the viewer sees with the default method, then with a chosen one', async () => {
    const fetch = stubFetch(mergeOptions.writer, {
      '/pull-request/merge': { merged: true, sha: 'c'.repeat(40) },
    });
    const { container } = show(
      <MergeControl session={session} pullRequest={mergeablePullRequest} />,
    );
    const merge = await waitFor(() => {
      const found = button('Squash and merge: PR #95');
      return found.disabled ? null : found;
    });
    click(merge);
    click(await waitFor(() => confirmButton()));
    await waitFor(() =>
      fetch.mock.calls.some(([, init]) => init?.method === 'POST') ? true : null,
    );
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(post?.[0]).toBe(`/api/sessions/${session.id}/pull-request/merge`);
    expect(JSON.parse(post?.[1]?.body as string) as unknown).toEqual({
      method: 'squash',
      expectedHeadSha: mergeablePullRequest.head.sha,
      pullRequestNumber: mergeablePullRequest.number,
    });

    click(button('Merge method for PR #95'));
    const rebase = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
        item.textContent.includes('Rebase and merge'),
      ),
    );
    click(rebase);
    await waitFor(() => (container.textContent.includes('Rebase and merge') ? true : null));
  });

  it('follows the merge rules of the server, not the board, for a review only the board requires', async () => {
    stubFetch(mergeOptions.writer);
    const unreviewed = PullRequestDetailSchema.parse({
      ...mergeablePullRequest,
      reviews: { state: 'required', items: [] },
    });
    show(<MergeControl session={session} pullRequest={unreviewed} />);
    await waitFor(() => (button('Squash and merge: PR #95').disabled ? null : true));
  });

  it('shows "1 of 2 approvals" and why it cannot merge yet', async () => {
    stubFetch(mergeOptions['needs-approvals']);
    const { container } = show(
      <MergeControl session={session} pullRequest={mergeablePullRequest} />,
    );
    await waitFor(() =>
      container.textContent.includes('1 of 2 approvals · set by the team Platform') ? true : null,
    );
    expect(container.textContent).toContain(
      'This merge needs 2 approvals of the latest commit; it has 1.',
    );
    expect(button('Squash and merge: PR #95').disabled).toBe(true);
  });

  it('asks for the approvals again when a review arrives', async () => {
    const fetch = stubFetch(mergeOptions['needs-approvals']);
    const { container, rerender } = show(
      <MergeControl session={session} pullRequest={mergeablePullRequest} />,
    );
    await waitFor(() => (container.textContent.includes('1 of 2 approvals') ? true : null));
    stubFetch(mergeOptions['enough-approvals']);
    const reviewed = PullRequestDetailSchema.parse({
      ...mergeablePullRequest,
      reviews: {
        state: 'approved',
        items: [
          ...mergeablePullRequest.reviews.items,
          {
            id: 'second',
            source: 'host',
            author: 'carol',
            state: 'approved',
            summary: '',
            commitSha: mergeablePullRequest.head.sha,
            submittedAt: '2026-12-19T12:00:00Z',
            url: null,
          },
        ],
      },
    });
    rerender(
      <QueryClientProvider client={clientOf(container)}>
        <MergeControl session={session} pullRequest={reviewed} />
      </QueryClientProvider>,
    );
    await waitFor(() => (container.textContent.includes('2 of 2 approvals') ? true : null));
    expect(fetch).toHaveBeenCalled();
    expect(button('Squash and merge: PR #95').disabled).toBe(false);
  });

  it('says why host approvals do not count when the author of the head is unknown', async () => {
    stubFetch({
      ...mergeOptions['needs-approvals'],
      approvals: { ...mergeOptions['needs-approvals'].approvals!, authorUnknown: true },
    });
    const { container } = show(
      <MergeControl session={session} pullRequest={mergeablePullRequest} />,
    );
    await waitFor(() =>
      container.textContent.includes('The author of the latest commit is unknown') ? true : null,
    );
    expect(button('Squash and merge: PR #95').disabled).toBe(true);
  });

  it('does not show the count of another head as the current one', async () => {
    stubFetch({
      ...mergeOptions['needs-approvals'],
      approvals: { ...mergeOptions['needs-approvals'].approvals!, headSha: 'f'.repeat(40) },
    });
    const { container } = show(
      <MergeControl session={session} pullRequest={mergeablePullRequest} />,
    );
    await waitFor(() =>
      container.textContent.includes('2 approvals needed · set by the team Platform') ? true : null,
    );
    expect(button('Squash and merge: PR #95').disabled).toBe(false);
  });

  it('merges once the head has the approvals the policy asks for', async () => {
    stubFetch(mergeOptions['enough-approvals']);
    const { container } = show(
      <MergeControl session={session} pullRequest={mergeablePullRequest} />,
    );
    await waitFor(() => (button('Squash and merge: PR #95').disabled ? null : true));
    expect(container.textContent).toContain('2 of 2 approvals');
  });

  it('asks to confirm the method, the target branch and that a merge cannot be undone', async () => {
    const fetch = stubFetch(mergeOptions.writer, {
      '/pull-request/merge': { merged: true, sha: 'c'.repeat(40) },
    });
    show(<MergeControl session={session} pullRequest={mergeablePullRequest} />);
    const merge = await waitFor(() => {
      const found = button('Squash and merge: PR #95');
      return found.disabled ? null : found;
    });
    click(merge);
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(dialog.textContent).toContain('Squash and merge PR #95?');
    expect(dialog.textContent).toContain(
      `into ${mergeablePullRequest.base.ref}. This cannot be undone.`,
    );
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    click(button('Cancel'));
    await waitFor(() => (document.querySelector('[role="dialog"]') === null ? true : null));
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('asks again when a new commit arrives while the confirmation is open', async () => {
    const fetch = stubFetch(mergeOptions.writer, {
      '/pull-request/merge': { merged: true, sha: 'c'.repeat(40) },
    });
    const { container, rerender } = show(
      <MergeControl session={session} pullRequest={mergeablePullRequest} />,
    );
    click(
      await waitFor(() => {
        const found = button('Squash and merge: PR #95');
        return found.disabled ? null : found;
      }),
    );
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(dialog.textContent).toContain(mergeablePullRequest.head.sha.slice(0, 7));
    const pushed = PullRequestDetailSchema.parse({
      ...mergeablePullRequest,
      head: { ...mergeablePullRequest.head, sha: 'd'.repeat(40) },
    });
    rerender(
      <QueryClientProvider client={clientOf(container)}>
        <MergeControl session={session} pullRequest={pushed} />
      </QueryClientProvider>,
    );
    await waitFor(() => (document.querySelector('[role="dialog"]') === null ? true : null));
    expect(container.textContent).toContain('PR #95 changed while you were confirming');
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    click(button('Squash and merge: PR #95'));
    expect((await waitFor(() => document.querySelector('[role="dialog"]'))).textContent).toContain(
      'ddddddd',
    );
    click(await waitFor(() => confirmButton()));
    await waitFor(() =>
      fetch.mock.calls.some(([, init]) => init?.method === 'POST') ? true : null,
    );
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post?.[1]?.body as string) as unknown).toMatchObject({
      expectedHeadSha: 'd'.repeat(40),
    });
  });

  it('explains why the method menu is unavailable when the repository allows one method', async () => {
    stubFetch(mergeOptions['squash-only']);
    show(<MergeControl session={session} pullRequest={mergeablePullRequest} />);
    const chevron = await waitFor(() => {
      const found = button('Merge method for PR #95');
      return found.getAttribute('aria-disabled') === 'true' ? found : null;
    });
    act(() => {
      chevron.focus();
    });
    await waitFor(() =>
      document.querySelector('[role="tooltip"]')?.textContent ===
      'This repository allows only squash merges.'
        ? true
        : null,
    );
    click(chevron);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('is disabled with the reason while the pull request cannot merge', async () => {
    stubFetch(mergeOptions.writer);
    const failing: PullRequestDetail = pullRequestVariants['checks-failing'];
    const { container } = show(<MergeControl session={session} pullRequest={failing} />);
    await waitFor(() => (container.textContent.includes('A check failed.') ? true : null));
    const merge = button('Squash and merge: PR #95');
    expect(merge.disabled).toBe(true);
    expect(merge.getAttribute('aria-describedby')).not.toBeNull();
  });

  it('shows the server refusal under the button', async () => {
    stubFetch(mergeOptions.writer, {
      '/pull-request/merge': Response.json(
        {
          statusCode: 409,
          error: 'Conflict',
          message: 'New commits were pushed since this was checked.',
          code: 'head_moved',
        },
        { status: 409 },
      ),
    });
    show(<MergeControl session={session} pullRequest={mergeablePullRequest} />);
    const merge = await waitFor(() => {
      const found = button('Squash and merge: PR #95');
      return found.disabled ? null : found;
    });
    click(merge);
    click(await waitFor(() => confirmButton()));
    const alert = await waitFor(() => document.querySelector('[role="alert"]'));
    expect(alert.textContent).toContain('New commits were pushed');
  });

  it('offers a reader "Request merge", with an optional note', async () => {
    const fetch = stubFetch(mergeOptions.reader, { '/merge-requests': mergeRequests[1] });
    show(<MergeControl session={session} pullRequest={mergeablePullRequest} />);
    click(await waitFor(() => button('Request merge')));
    const note = await waitFor(() => document.querySelector('textarea'));
    expect(document.activeElement?.textContent).toBe('Cancel');
    typeInto(note, 'Ready from my side.');
    const submit = Array.from(document.querySelectorAll('button')).find(
      (candidate) => candidate.type === 'submit',
    );
    click(submit!);
    await waitFor(() =>
      fetch.mock.calls.some(([path]) => path.endsWith('/merge-requests')) ? true : null,
    );
    const post = fetch.mock.calls.find(([path]) => path.endsWith('/merge-requests'));
    expect(JSON.parse(post?.[1]?.body as string) as unknown).toEqual({
      method: 'squash',
      expectedHeadSha: mergeablePullRequest.head.sha,
      pullRequestNumber: mergeablePullRequest.number,
      note: 'Ready from my side.',
    });
  });

  it('says a request is waiting instead of asking again', async () => {
    stubFetch(mergeOptions.reader);
    const { container } = show(
      <MergeControl session={mergeSession} pullRequest={mergeablePullRequest} />,
    );
    await waitFor(() => (container.textContent.includes('Merge requested') ? true : null));
    expect(button('Merge requested').disabled).toBe(true);
  });

  it('offers a new request when the pending one is for another pull request', async () => {
    stubFetch(mergeOptions.reader);
    const otherPull: SessionDetail = {
      ...mergeSession,
      mergeRequests: (mergeSession.mergeRequests ?? []).map((request) => ({
        ...request,
        pullRequestNumber: request.pullRequestNumber + 1,
      })),
    };
    show(<MergeControl session={otherPull} pullRequest={mergeablePullRequest} />);
    await waitFor(() => button('Request merge'));
  });

  it('draws nothing for a merged pull request', () => {
    stubFetch(mergeOptions.writer);
    const merged = PullRequestDetailSchema.parse(pullRequestVariants.merged);
    const { container } = show(<MergeControl session={session} pullRequest={merged} />);
    expect(container.textContent).toBe('');
  });
});

describe('MergeRequestCard', () => {
  const pending: MergeRequest = mergeRequests[1]!;

  it('lets someone who can merge approve, and shows the outcome', async () => {
    const fetch = stubFetch(mergeOptions.writer, {
      [`/merge-requests/${pending.id}`]: { ...pending, state: 'merged', deciderName: 'Alex' },
    });
    const { container } = show(
      <MergeRequestCard sessionId={session.id} request={pending} canDecide />,
    );
    expect(container.textContent).toContain('The agent asked to merge PR #95');
    click(
      await waitFor(() => {
        const approve = button('Approve and merge');
        return approve.disabled ? null : approve;
      }),
    );
    await waitFor(() =>
      container.textContent.includes('Merge request approved by Alex') ? true : null,
    );
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post?.[1]?.body as string) as unknown).toEqual({
      decision: 'approve',
      method: 'squash',
    });
  });

  it('approves with a method the repository allows', async () => {
    const asked: MergeRequest = { ...pending, method: 'merge' };
    const fetch = stubFetch(mergeOptions['squash-only'], {
      [`/merge-requests/${pending.id}`]: { ...asked, state: 'merged', deciderName: 'Alex' },
    });
    const { container } = show(
      <MergeRequestCard sessionId={session.id} request={asked} canDecide />,
    );
    click(
      await waitFor(() => {
        const approve = button('Approve and merge');
        return approve.disabled ? null : approve;
      }),
    );
    expect(container.textContent).toContain('Squash and merge');
    await waitFor(() =>
      fetch.mock.calls.some(([, init]) => init?.method === 'POST') ? true : null,
    );
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post?.[1]?.body as string) as unknown).toEqual({
      decision: 'approve',
      method: 'squash',
    });
  });

  it('declines only with a reason', async () => {
    const fetch = stubFetch(mergeOptions.writer, {
      [`/merge-requests/${pending.id}`]: { ...pending, state: 'declined', message: 'Not yet.' },
    });
    const { container } = show(
      <MergeRequestCard sessionId={session.id} request={pending} canDecide />,
    );
    click(button('Decline'));
    const reason = await waitFor(() => document.querySelector('textarea'));
    const submit = Array.from(document.querySelectorAll('button')).find(
      (candidate) => candidate.type === 'submit',
    )!;
    expect(submit.disabled).toBe(true);
    typeInto(reason, 'Not yet.');
    await waitFor(() => (submit.disabled ? null : true));
    click(submit);
    await waitFor(() => (container.textContent.includes('Merge request declined') ? true : null));
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post?.[1]?.body as string) as unknown).toEqual({
      decision: 'decline',
      reason: 'Not yet.',
    });
  });

  it('shows readers that someone who can merge decides', () => {
    const { container } = show(
      <MergeRequestCard sessionId={session.id} request={pending} canDecide={false} />,
    );
    expect(container.textContent).toContain('Waiting for someone who can merge.');
    expect(document.querySelectorAll('button')).toHaveLength(0);
  });

  it('shows a decided request as one line with the reason', () => {
    const { container } = show(
      <MergeRequestCard sessionId={session.id} request={mergeRequests[0]!} canDecide />,
    );
    expect(container.textContent).toContain('Merge request declined by Alex Martin · PR #95');
    expect(container.textContent).toContain('Wait for the e2e run on the new image.');
  });
});
