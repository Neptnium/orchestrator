// @vitest-environment jsdom
import { CreateTaskSyncRuleSchema, taskSyncItemRetryPath, taskSyncPath } from '@app/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, focused, queryByRole } from '../../../test/dom';
import { error, json } from '../../../test/fixtures/v2/responses';
import { project } from '../../../test/fixtures/v2/shared/project';
import {
  taskSyncMock,
  taskSyncItems,
  taskSyncOverview,
  taskSyncRules,
} from '../../../test/fixtures/v2/task-sync/data';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function input(label: string) {
  const element = field(label);
  if (element === null) throw new Error(`Missing field ${label}`);
  return element;
}

const rulesPath = `${taskSyncPath(project.id)}/rules`;

describe('Task Sync', () => {
  it('is in the Factory group and lists rules, synced issues and their errors', async () => {
    await renderApp({
      route: '/task-sync',
      mock: taskSyncMock,
    });
    await waitFor(() => hasText('Agent-ready bugs'));
    // The Task Sync row follows Jobs in the single Factory group.
    const link = await waitFor(() => named('a', 'Task Sync'));
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(
      Array.from(link.closest('section')?.querySelectorAll('a') ?? []).map((a) =>
        a.getAttribute('href'),
      ),
    ).toEqual(['/jobs', '/task-sync']);
    expect(hasText('GitHub issues with a rule’s label become worker sessions.')).toBe(true);
    expect(hasText('Paused')).toBe(true);
    expect(hasText('Permission denied:')).toBe(true);
    const list = document.querySelector('ul[aria-label="Synced issues"]');
    expect(list?.querySelectorAll(':scope > li')).toHaveLength(taskSyncItems.length);
    for (const label of ['Working', 'Pull request open', 'Closed', 'Not started']) {
      expect(hasText(label)).toBe(true);
    }
    expect(hasText('Read-only on the tracker')).toBe(true);
    expect(hasText('Session not created:')).toBe(true);
    const long = taskSyncItems[1]!.issue.title;
    expect(named('a', `#402${long}`)?.getAttribute('title')).toBe(long);
    expect(named('a', 'Pull request')?.getAttribute('href')).toBe(taskSyncItems[1]!.pullRequestUrl);
  });

  it('creates a rule after validating its label, and closes the dialog', async () => {
    const app = await renderApp({ route: '/task-sync' });
    await waitFor(() => button('New rule'));
    const trigger = button('New rule');
    trigger.focus();
    click(trigger);
    expect(focused()).toBe(input('Name'));
    typeInto(input('Name'), 'Docs fixes');
    typeInto(input('Label'), 'docs"; drop');
    expect(hasText('Use letters, digits, spaces and _ . : / - only')).toBe(true);
    expect(button('Create rule').disabled).toBe(true);
    typeInto(input('Label'), 'docs');
    typeInto(input('Check every (minutes)'), '2');
    expect(hasText('Between 5 and 1440 minutes')).toBe(true);
    typeInto(input('Check every (minutes)'), '30');
    expect(button('Create rule').disabled).toBe(false);
    click(button('Create rule'));
    await waitFor(() => queryByRole('dialog') === null);
    const request = app.requests.find(
      ({ path, method }) => path === rulesPath && method === 'POST',
    );
    expect(CreateTaskSyncRuleSchema.parse(request?.body)).toMatchObject({
      name: 'Docs fixes',
      label: 'docs',
      assignee: null,
      pollMinutes: 30,
      writeBack: { commentOnStart: true, commentOnPullRequest: true, closeOnMerge: false },
    });
    expect(focused()).toBe(trigger);
  });

  it('retries a synced issue and deletes a rule after confirming', async () => {
    const app = await renderApp({ route: '/task-sync' });
    await waitFor(() => button('Retry #405'));
    click(button('Retry #405'));
    const failed = taskSyncItems[4]!;
    await waitFor(() =>
      app.requests.some(({ path }) => path === taskSyncItemRetryPath(project.id, failed.id)),
    );

    click(button(`Delete ${taskSyncRules[0]!.name}`));
    expect(named('[role="dialog"] h2', 'Delete rule?') ?? hasText('Delete rule?')).toBeTruthy();
    click(button('Cancel'));
    expect(queryByRole('dialog')).toBeNull();
    click(button(`Delete ${taskSyncRules[0]!.name}`));
    click(button('Delete rule'));
    await waitFor(() =>
      app.requests.some(
        ({ path, method }) =>
          method === 'DELETE' && path === `${rulesPath}/${taskSyncRules[0]!.id}`,
      ),
    );
  });

  it('asks for a tracker first, and hides changes from non-admins', async () => {
    await renderApp({
      route: '/task-sync',
      mock: { taskSyncData: { ...taskSyncOverview, tracker: null, rules: [], items: [] } },
    });
    await waitFor(() => hasText('Link an issue tracker first'));
    expect(button('Issue tracker settings')).toBeTruthy();
    cleanup();

    await renderApp({
      route: '/task-sync',
      mock: { taskSyncData: { ...taskSyncOverview, canManage: false } },
    });
    await waitFor(() => hasText('Agent-ready bugs'));
    expect(document.querySelector('button[aria-label^="Retry"]')).toBeNull();
    expect(
      Array.from(document.querySelectorAll('button')).some((b) => b.textContent === 'New rule'),
    ).toBe(false);
    expect(
      document.querySelector(`button[aria-label="Edit ${taskSyncRules[0]!.name}"]`),
    ).toBeNull();
  });

  it('shows empty lists, and a load error with retry', async () => {
    let calls = 0;
    await renderApp({
      route: '/task-sync',
      respond: ({ pathname }) => {
        if (pathname !== taskSyncPath(project.id)) return undefined;
        calls += 1;
        return calls === 1
          ? error(503, 'Unavailable', 'Service temporarily unavailable')
          : json(200, { ...taskSyncOverview, rules: [], items: [] });
      },
    });
    await waitFor(() => hasText('Service temporarily unavailable'));
    click(button('Retry'));
    await waitFor(() => hasText('No rules yet.'));
    expect(hasText('No issues synced yet.')).toBe(true);
  });
});
