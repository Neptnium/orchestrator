// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { named, renderApp, waitFor } from '../../../../test/app';
import { cleanup, click } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import { json } from '../../../../test/fixtures/v2/responses';
import {
  sessionDetail,
  sessionEvents,
  workerBySlug,
} from '../../../../test/fixtures/v2/shared/sessions.ts';
import { resetFilesViews } from '../panels/files/files-view';
import { resetOpenDocuments } from './open-documents';

afterEach(() => {
  cleanup();
  resetFilesViews();
  resetOpenDocuments();
  sessionStorage.clear();
  localStorage.clear();
});

/** The three issue states, as each host answers them. */
const ISSUES = [
  { ref: '2', status: 'open', title: 'Still open' },
  { ref: '3', status: 'closed', closedAs: 'completed', title: 'Fixed it' },
  { ref: '4', status: 'closed', closedAs: 'not_planned', title: 'Will not do' },
] as const;

const EXPECTED = [
  ['2', 'Open issue', 'issue-open', 'text-green'],
  ['3', 'Completed issue', 'issue-closed', 'text-violet'],
  ['4', 'Not planned issue', 'issue-skipped', 'text-ink-3'],
] as const;

describe.each([
  { provider: 'github', repo: null, path: (ref: string) => `issues/${ref}` },
  {
    provider: 'gitlab',
    repo: 'https://gitlab.example/team/group/project',
    path: (ref: string) => `-/issues/${ref}`,
  },
] as const)('$provider issue states', ({ provider, repo, path }) => {
  it('draws each state on the chip, its tab and its header, by shape, colour and name', async () => {
    const worker = workerBySlug('christmas-bauble');
    const detail = sessionDetail(worker);
    const base = { ...detail, repoUrl: repo ?? detail.repoUrl };
    const history = sessionEvents(worker);
    const seq = (history.at(-1)?.seq ?? 0) + 1;
    const web = base.repoUrl!.replace(/\.git$/, '');
    // Issue 9 cannot be read: its chip keeps the repository and the neutral icon.
    const hrefs = [...ISSUES.map(({ ref }) => `${web}/${path(ref)}`), `${web}/${path('9')}`];
    const reads: string[] = [];
    const requests: string[][] = [];
    const opened: string[] = [];
    await renderApp({
      route: `/sessions/${base.id}`,
      streams: {
        [base.id]: {
          status: { ...base, lastSeq: seq + 1 },
          events: [
            ...history,
            makeEvent(seq, 'turn.started', { turnId: 'states' }),
            makeEvent(seq + 1, 'assistant.delta', {
              turnId: 'states',
              messageId: 'states',
              // The same issue twice: one read serves both chips.
              text: [...hrefs, hrefs[0]]
                .map((href, index) => `[link ${String(index)}](${href})`)
                .join(' '),
            }),
          ],
        },
      },
      respond: ({ pathname, searchParams }) => {
        if (pathname === `/api/sessions/${base.id}/issue`) {
          // The whole issue: read when its document is opened, never for a chip.
          const ref = searchParams.get('ref');
          if (ref === null) return json(404, { message: 'This session has no linked issue' });
          opened.push(ref);
          const issue = ISSUES.find((candidate) => candidate.ref === ref);
          if (issue === undefined) return json(404, { message: 'Issue not found' });
          const { ref: _ref, ...rest } = issue;
          return json(200, {
            id: ref,
            key: `#${ref}`,
            url: `${web}/${path(ref)}`,
            provider,
            body: '',
            labels: [],
            assignees: [],
            author: null,
            createdAt: null,
            updatedAt: null,
            comments: [],
            commentCount: 0,
            readAt: '2026-12-22T10:00:00.000Z',
            ...rest,
          });
        }
        // The chips ask for identity and state only, all of them in one request.
        if (pathname !== `/api/sessions/${base.id}/issues/lookup`) return undefined;
        const refs = searchParams.getAll('ref');
        requests.push(refs);
        reads.push(...refs);
        return json(
          200,
          refs.map((ref) => {
            const issue = ISSUES.find((candidate) => candidate.ref === ref);
            if (issue === undefined) return null;
            const { ref: _ref, ...rest } = issue;
            return { id: ref, key: `#${ref}`, url: `${web}/${path(ref)}`, provider, ...rest };
          }),
        );
      },
    });
    const repository = new URL(web).pathname.replace(/^\//, '');
    for (const [ref, name, icon, colour] of EXPECTED) {
      // The title, as a pull request chip shows it, once the issue is read.
      const title = ISSUES.find((issue) => issue.ref === ref)!.title;
      const label = `${name} #${ref} ${title}`;
      const chip = await waitFor(() => named<HTMLAnchorElement>('main a', label));
      const glyph = chip.querySelector('svg[data-icon]');
      expect(glyph?.getAttribute('data-icon'), label).toBe(icon);
      expect(glyph?.getAttribute('class'), label).toContain(colour);
    }
    expect([...reads].sort()).toEqual(['2', '3', '4', '9']);
    // Five links, four issues: one request, and no issue read whole for a chip.
    expect(requests).toHaveLength(1);
    expect(opened).toEqual([]);
    const unknown = named<HTMLAnchorElement>('main a', `Issue #9 ${repository}`);
    expect(unknown?.querySelector('svg')?.getAttribute('class')).toContain('text-ink-3');

    // Opening one reads that issue whole, once: the tab and the header draw its state.
    click(named<HTMLAnchorElement>('main a', 'Completed issue #3 Fixed it')!);
    const tab = await waitFor(() =>
      document.querySelector<HTMLAnchorElement>(
        'ul[aria-label="Open documents"] a svg[data-icon="issue-closed"]',
      ),
    );
    expect(tab.getAttribute('class')).toContain('text-violet');
    const header = await waitFor(() =>
      document.querySelector('article header svg[data-icon="issue-closed"]'),
    );
    expect(header.parentElement?.textContent).toContain('Completed');
    expect(reads.filter((ref) => ref === '3')).toHaveLength(1);
    expect(opened).toEqual(['3']);
  });
});
