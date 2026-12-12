import { describe, expect, it } from 'vitest';
import { project } from '../../../test/fixtures/v2/shared/project.ts';
import { readSettingsSearch, settingsHref, shownTab } from './settings-url';

describe('settings URL', () => {
  it('reads the project and the tab, and ignores anything else', () => {
    expect(readSettingsSearch({ settings: project.id, settingsTab: 'agents' })).toEqual({
      projectId: project.id,
      tab: 'agents',
    });
    expect(readSettingsSearch({ settings: project.id, settingsTab: 'danger' })).toEqual({
      projectId: project.id,
      tab: null,
    });
    expect(readSettingsSearch({ settings: 'not-a-uuid' })).toBeNull();
    expect(readSettingsSearch({})).toBeNull();
  });

  it('keeps the page, its other parameters and its hash', () => {
    const page = { pathname: '/projects/x/board', search: { q: 'iot' }, hash: 'top' };
    expect(settingsHref(page, { projectId: project.id, tab: 'scripts' })).toBe(
      `/projects/x/board?q=iot&settings=${project.id}&settingsTab=scripts#top`,
    );
    const open = { ...page, search: { q: 'iot', settings: project.id, settingsTab: 'cues' } };
    expect(settingsHref(open, null)).toBe('/projects/x/board?q=iot#top');
    expect(
      settingsHref({ pathname: '/', search: {}, hash: '' }, { projectId: project.id, tab: null }),
    ).toBe(`/?settings=${project.id}`);
  });

  it('shows General without a tab on desktop, and the navigation on phones', () => {
    const location = { projectId: project.id, tab: null };
    expect(shownTab(location, false)).toBe('general');
    expect(shownTab(location, true)).toBeNull();
    expect(shownTab({ ...location, tab: 'cues' }, true)).toBe('cues');
  });
});
