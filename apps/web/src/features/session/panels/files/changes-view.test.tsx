// @vitest-environment jsdom

import { afterEach, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, waitFor } from '../../../../../test/app';
import { cleanup, click } from '../../../../../test/dom';
import { makeEvent } from '../../../../../test/fixtures';
import { fixtureSessionPath, workerBySlug } from '../../../../../test/fixtures/v2/shared/sessions';
import { json } from '../../../../../test/fixtures/v2/responses';
import { reviewChanges, reviewCommit, reviewPath } from './fixtures';
import { resetFilesViews } from './files-view';

const slug = 'sleigh-bus';
const toggle = () => named('button', `Diff for ${reviewPath}`);
const checkbox = () => named<HTMLInputElement>('input', `Viewed ${reviewPath}`);

/**
 * Picks an entry of one of the Changes toolbar's menus.
 * @param trigger - Start of the trigger's accessible name ("Change scope", "Repository").
 * @param entry - The entry's text.
 */
async function pick(trigger: string, entry: string) {
  click(document.querySelector<HTMLButtonElement>(`button[aria-label^="${trigger}"]`)!);
  click(
    await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
        item.textContent.startsWith(entry),
      ),
    ),
  );
}

async function openChanges(respond?: Parameters<typeof renderApp>[0]['respond']) {
  localStorage.setItem('shell.sidePanelTab', '"files"');
  localStorage.setItem('shell.sidePanelOpen', 'true');
  const app = await renderApp({ route: fixtureSessionPath(slug), respond });
  click(await waitFor(() => named('[role="tab"]', 'Changes')));
  await waitFor(toggle);
  return app;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetFilesViews();
  vi.unstubAllGlobals();
});

it('opens and collapses patches and only changes viewed progress on an explicit toggle', async () => {
  let viewed = false;
  const { requests } = await openChanges(({ pathname, method }) => {
    if (pathname.endsWith('/workspace/viewed')) {
      viewed = method === 'PUT';
      return json(200, { viewed });
    }
    if (pathname.endsWith('/workspace/changes')) {
      return json(200, {
        ...reviewChanges,
        files: reviewChanges.files.map((file) =>
          file.path === reviewPath ? { ...file, viewed } : file,
        ),
      });
    }
    return undefined;
  });
  expect(hasText('1 of 4 viewed')).toBe(true);
  click(toggle()!);
  await waitFor(() => named('[role="region"]', `Unified diff for ${reviewPath}`));
  expect(hasText('const response = await send(order);')).toBe(true);
  click(toggle()!);
  expect(checkbox()?.checked).toBe(false);
  expect(requests.some(({ path }) => path.includes('/workspace/viewed'))).toBe(false);
  click(checkbox()!);
  await waitFor(() => hasText('2 of 4 viewed'));
  expect(checkbox()?.checked).toBe(true);
  expect(requests.find(({ method }) => method === 'PUT')?.body).toEqual({
    identity: reviewChanges.files[0]?.identity,
  });
  click(checkbox()!);
  await waitFor(() => hasText('1 of 4 viewed') && checkbox()?.checked === false);
});

it('switches to a commit and an independent repository', async () => {
  const scopes: (string | null)[] = [];
  const renamed = reviewChanges.files[1]!;
  await openChanges(({ pathname, searchParams }) => {
    if (pathname.endsWith('/workspace/changes') && searchParams.get('scope') === 'commit') {
      scopes.push(searchParams.get('commit'));
    }
    if (pathname.endsWith('/workspace/patch') && searchParams.get('scope') === 'commit') {
      return json(200, {
        repository: 'root',
        snapshot: { ...reviewChanges.snapshot, workingTree: '9'.repeat(64) },
        path: renamed.path,
        identity: renamed.identity,
        kind: 'text',
        patch: 'rename from src/queue.ts\nrename to src/delivery/queue.ts\n',
      });
    }
    return undefined;
  });
  await pick('Change scope', reviewCommit.slice(0, 7));
  await waitFor(() => hasText('1 of 1 viewed'));
  expect(toggle()).toBeNull();
  expect(scopes).toEqual([reviewCommit]);
  click(named('button', `Diff for ${renamed.path}`)!);
  await waitFor(() => named('[role="region"]', `Unified diff for ${renamed.path}`));
  expect(named<HTMLInputElement>('input', `Viewed ${renamed.path}`)?.disabled).toBe(false);

  const repositories = () => document.querySelectorAll('[role="menuitemradio"]');
  click(document.querySelector<HTMLButtonElement>('button[aria-label^="Repository"]')!);
  const second = await waitFor(() => repositories()[1]);
  click(second as HTMLElement);
  await waitFor(() => hasText('No changes in this scope'));
  expect(named('button', 'Change scope: Uncommitted')).not.toBeNull();
});

it('retains the open patch when the snapshot advances until Refresh is pressed', async () => {
  let changed = false;
  const { streams } = await openChanges(({ pathname }) => {
    if (!changed || !pathname.endsWith('/workspace/changes')) return undefined;
    return json(200, {
      ...reviewChanges,
      snapshot: { ...reviewChanges.snapshot, workingTree: '9'.repeat(64) },
      files: reviewChanges.files.slice(1),
    });
  });
  click(toggle()!);
  await waitFor(() => named('[role="region"]', `Unified diff for ${reviewPath}`));
  changed = true;
  const lastSeq = workerBySlug(slug).summary.lastSeq;
  streams.at(-1)!.emit(
    makeEvent(lastSeq + 1, 'files.changed', {
      turnId: 'review-update',
      files: [{ path: reviewPath, change: 'modified', previousPath: null, added: 1, removed: 1 }],
      totalFiles: 1,
      linesAdded: 1,
      linesRemoved: 1,
    }),
  );
  const refresh = await waitFor(() => named('button:enabled', 'Refresh'));
  expect(hasText('Workspace changed')).toBe(true);
  expect(named('[role="region"]', `Unified diff for ${reviewPath}`)).not.toBeNull();
  click(refresh);
  await waitFor(() => !hasText('Workspace changed') && hasText('1 of 3 viewed'));
  expect(toggle()).toBeNull();
  expect(document.activeElement).toBe(named('button', 'Change scope: Uncommitted'));
});

it('draws the scope and repository pickers as menu buttons, not native selects (QA3)', async () => {
  await openChanges();
  expect(document.querySelector('select')).toBeNull();
  const scope = named<HTMLButtonElement>('button', 'Change scope: Uncommitted')!;
  expect(scope.getAttribute('aria-haspopup')).toBe('menu');
  click(scope);
  const entries = await waitFor(() =>
    Array.from(document.querySelectorAll('[role="menuitemradio"]'), (entry) => entry.textContent),
  );
  expect(entries.slice(0, 2)).toEqual(['Uncommitted', 'Branch']);
});

it('shows a patch from its first hunk, scrolling long lines sideways (QA3)', async () => {
  await openChanges();
  click(toggle()!);
  const region = await waitFor(() => named('[role="region"]', `Unified diff for ${reviewPath}`));
  const text = region.textContent;
  expect(text).not.toContain('diff --git');
  expect(text).not.toContain('--- a/');
  expect(text).not.toContain('+++ b/');
  expect(text.trimStart().startsWith('@@')).toBe(true);
  // The region scrolls; its rows share one width, the longest line's.
  expect(region.className).toContain('overflow-x-auto');
  expect(region.firstElementChild?.className).toContain('w-max');
  expect(region.firstElementChild?.className).toContain('min-w-full');
});
