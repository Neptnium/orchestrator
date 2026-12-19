// @vitest-environment jsdom
import { act } from 'react';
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
  const scope = named<HTMLSelectElement>('select', 'Change scope')!;
  await waitFor(() => [...scope.options].some(({ value }) => value === reviewCommit));
  act(() => {
    scope.value = reviewCommit;
    scope.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitFor(() => hasText('1 of 1 viewed'));
  expect(toggle()).toBeNull();
  expect(scopes).toEqual([reviewCommit]);
  click(named('button', `Diff for ${renamed.path}`)!);
  await waitFor(() => named('[role="region"]', `Unified diff for ${renamed.path}`));
  expect(named<HTMLInputElement>('input', `Viewed ${renamed.path}`)?.disabled).toBe(false);

  const repo = named<HTMLSelectElement>('select', 'Repository')!;
  act(() => {
    repo.selectedIndex = 1;
    repo.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitFor(() => hasText('No changes in this scope'));
  expect(named<HTMLSelectElement>('select', 'Change scope')?.value).toBe('uncommitted');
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
  expect(document.activeElement).toBe(named('select', 'Change scope'));
});
