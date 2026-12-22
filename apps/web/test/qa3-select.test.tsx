// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { renderApp, waitFor } from './app';
import { cleanup } from './dom';
import { organizationAccount } from './fixtures/v2/organizations/data';
import { project } from './fixtures/v2/shared/project';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/**
 * Whether a select is drawn as the app's select trigger (DESIGN.md §8).
 * @param select - The select.
 * @returns True when it is the `Select` primitive.
 */
function isTrigger(select: HTMLSelectElement): boolean {
  return select.getAttribute('data-ui') === 'select';
}

describe('selects use the select trigger', () => {
  it('in project settings, Sandbox (Agent execution, Image source)', async () => {
    await renderApp({ route: `/?settings=${project.id}&settingsTab=sandbox` });
    const execution = await waitFor(() =>
      document.querySelector<HTMLSelectElement>('select[aria-label="Agent execution"]'),
    );
    const source = [...document.querySelectorAll('label')]
      .find((label) => label.textContent.trim().startsWith('Image source'))
      ?.querySelector('select');
    expect(source).toBeTruthy();
    expect([execution, source!].map(isTrigger)).toEqual([true, true]);
  });

  it('in the Jobs filters', async () => {
    await renderApp({
      route: '/jobs',
      mock: { organizationAccount: organizationAccount('member') },
    });
    await waitFor(() => document.querySelector('select[aria-label="Project"]'));
    const selects = ['Project', 'Person', 'Agent'].map((name) =>
      document.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!,
    );
    expect(selects.map(isTrigger)).toEqual([true, true, true]);
  });
});
