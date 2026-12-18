// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chordDescription,
  chordKeyCaps,
  findTriggered,
  getShortcuts,
  groupShortcuts,
  isMacPlatform,
  isTextEntry,
  matchesChord,
  parseChord,
  registerShortcut,
  registerShortcuts,
  type ShortcutDefinition,
} from './shortcuts';

/**
 * A keydown event.
 *
 * @param key - `KeyboardEvent.key`.
 * @param init - Modifiers and target.
 * @returns The event, dispatched from `target` when one is given.
 */
function keydown(key: string, init: KeyboardEventInit & { target?: Element } = {}): KeyboardEvent {
  const { target, ...rest } = init;
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...rest });
  if (target !== undefined) Object.defineProperty(event, 'target', { value: target });
  return event;
}

/** Removes what a test registered. */
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.innerHTML = '';
});

/**
 * Registers a shortcut for the duration of a test.
 *
 * @param definition - The shortcut.
 */
function add(definition: ShortcutDefinition): void {
  cleanups.push(registerShortcut(definition));
}

describe('chords', () => {
  it('parses modifiers, named keys and the plus key', () => {
    expect(parseChord('Mod+Shift+K')).toEqual({ mod: true, shift: true, alt: false, key: 'k' });
    expect(parseChord('Esc')).toMatchObject({ key: 'Escape' });
    expect(parseChord('Mod++')).toMatchObject({ mod: true, key: '+' });
    expect(parseChord('?')).toMatchObject({ mod: false, key: '?' });
    expect(() => parseChord('')).toThrow('no key');
  });

  it('matches Mod as Command on macOS and Control elsewhere, and nothing extra', () => {
    expect(matchesChord(keydown('k', { metaKey: true }), 'Mod+K', true)).toBe(true);
    expect(matchesChord(keydown('k', { ctrlKey: true }), 'Mod+K', true)).toBe(false);
    expect(matchesChord(keydown('k', { ctrlKey: true }), 'Mod+K', false)).toBe(true);
    expect(matchesChord(keydown('k', { metaKey: true }), 'Mod+K', false)).toBe(false);
    expect(matchesChord(keydown('K', { ctrlKey: true }), 'Mod+K', false)).toBe(true);
    expect(matchesChord(keydown('k', { ctrlKey: true, shiftKey: true }), 'Mod+K', false)).toBe(
      false,
    );
    expect(matchesChord(keydown('k', { ctrlKey: true, altKey: true }), 'Mod+K', false)).toBe(false);
    expect(matchesChord(keydown('k'), 'Mod+K', false)).toBe(false);
  });

  it('matches a symbol typed with Shift, but not a letter chord with an extra Shift', () => {
    expect(matchesChord(keydown('?', { shiftKey: true }), '?', false)).toBe(true);
    expect(matchesChord(keydown('?'), '?', false)).toBe(true);
    expect(matchesChord(keydown('?', { ctrlKey: true }), '?', false)).toBe(false);
    expect(matchesChord(keydown('Enter', { shiftKey: true }), 'Shift+Enter', false)).toBe(true);
    expect(matchesChord(keydown('Enter', { shiftKey: true }), 'Enter', false)).toBe(false);
  });

  it('draws key caps for each platform', () => {
    expect(chordKeyCaps('Mod+K', true)).toEqual(['⌘', 'K']);
    expect(chordKeyCaps('Mod+K', false)).toEqual(['Ctrl', 'K']);
    expect(chordKeyCaps('Shift+Enter', true)).toEqual(['⇧', '↵']);
    expect(chordKeyCaps('Shift+Enter', false)).toEqual(['Shift', 'Enter']);
    expect(chordKeyCaps('?', false)).toEqual(['?']);
    expect(chordKeyCaps('ArrowUp', false)).toEqual(['↑']);
  });

  it('spells chords out for screen readers', () => {
    expect(chordDescription('Mod+K', true)).toBe('Command K');
    expect(chordDescription('Mod+K', false)).toBe('Control K');
    expect(chordDescription('?', false)).toBe('Question mark');
  });
});

describe('isMacPlatform', () => {
  it('reads the user agent, and falls back to Control when the navigator refuses', () => {
    const real = navigator;
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
    expect(isMacPlatform()).toBe(true);
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' });
    expect(isMacPlatform()).toBe(false);
    // A derived navigator (a test's stub): the getter throws on it.
    vi.stubGlobal('navigator', Object.create(real));
    expect(isMacPlatform()).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe('isTextEntry', () => {
  it('is true in text fields and editable elements, false on buttons and checkboxes', () => {
    document.body.innerHTML =
      '<input id="a"><textarea id="b"></textarea><input id="c" type="checkbox"><button id="d"></button><select id="e"></select>';
    const get = (id: string): Element => document.getElementById(id) as Element;
    expect(isTextEntry(get('a'))).toBe(true);
    expect(isTextEntry(get('b'))).toBe(true);
    expect(isTextEntry(get('e'))).toBe(true);
    expect(isTextEntry(get('c'))).toBe(false);
    expect(isTextEntry(get('d'))).toBe(false);
    expect(isTextEntry(null)).toBe(false);
  });
});

describe('registry', () => {
  it('adds, replaces and removes entries, and publishes a new list on change', () => {
    const before = getShortcuts();
    const remove = registerShortcuts([
      { id: 't-a', group: 'Test', label: 'A', keys: ['a'] },
      { id: 't-b', group: 'Test', label: 'B', keys: ['b'] },
    ]);
    const after = getShortcuts();
    expect(after).not.toBe(before);
    expect(after.filter((shortcut) => shortcut.group === 'Test')).toHaveLength(2);

    const replacement: ShortcutDefinition = { id: 't-a', group: 'Test', label: 'A2', keys: ['a'] };
    const removeReplacement = registerShortcut(replacement);
    expect(getShortcuts().find((shortcut) => shortcut.id === 't-a')?.label).toBe('A2');
    // The first registration's cleanup must not remove the replacement.
    remove();
    expect(getShortcuts().map((shortcut) => shortcut.id)).toEqual(['t-a']);
    removeReplacement();
    expect(getShortcuts()).toEqual(before);
  });

  it('groups in the documented order, then alphabetically', () => {
    const list: ShortcutDefinition[] = [
      { id: '1', group: 'Zed', label: 'z', keys: ['z'] },
      { id: '2', group: 'Board', label: 'b', keys: ['b'] },
      { id: '3', group: 'General', label: 'g', keys: ['g'] },
      { id: '4', group: 'Alpha', label: 'a', keys: ['a'] },
      { id: '5', group: 'General', label: 'g2', keys: ['h'] },
    ];
    const sections = groupShortcuts(list);
    expect(sections.map((section) => section.group)).toEqual(['General', 'Board', 'Alpha', 'Zed']);
    expect(sections[0]?.shortcuts.map((shortcut) => shortcut.id)).toEqual(['3', '5']);
  });
});

describe('findTriggered', () => {
  it('runs the first entry with a handler and a matching chord', () => {
    const documented: ShortcutDefinition = { id: 'd', group: 'T', label: 'd', keys: ['Mod+J'] };
    const handled: ShortcutDefinition = {
      id: 'h',
      group: 'T',
      label: 'h',
      keys: ['Mod+J'],
      onTrigger: vi.fn(),
    };
    const list = [documented, handled];
    expect(findTriggered(keydown('j', { ctrlKey: true }), list, false)).toBe(handled);
    expect(findTriggered(keydown('x', { ctrlKey: true }), list, false)).toBeUndefined();
  });

  it('ignores a chord typed in a text field unless the entry allows it', () => {
    const input = document.createElement('input');
    document.body.append(input);
    const plain: ShortcutDefinition = {
      id: 'p',
      group: 'T',
      label: 'p',
      keys: ['?'],
      onTrigger: vi.fn(),
    };
    const allowed: ShortcutDefinition = {
      id: 'a',
      group: 'T',
      label: 'a',
      keys: ['Mod+K'],
      onTrigger: vi.fn(),
      allowInTextField: true,
    };
    expect(
      findTriggered(keydown('?', { shiftKey: true, target: input }), [plain], false),
    ).toBeUndefined();
    expect(findTriggered(keydown('?', { shiftKey: true }), [plain], false)).toBe(plain);
    expect(findTriggered(keydown('k', { ctrlKey: true, target: input }), [allowed], false)).toBe(
      allowed,
    );
  });

  it('ignores keys of an input method composing text', () => {
    const handled: ShortcutDefinition = {
      id: 'h',
      group: 'T',
      label: 'h',
      keys: ['a'],
      onTrigger: vi.fn(),
    };
    expect(findTriggered(keydown('a', { isComposing: true }), [handled], false)).toBeUndefined();
  });

  it('finds an entry registered after the listener started', () => {
    const trigger = vi.fn();
    add({ id: 't-late', group: 'Test', label: 'Late', keys: ['Alt+L'], onTrigger: trigger });
    expect(findTriggered(keydown('l', { altKey: true }), getShortcuts(), false)?.id).toBe('t-late');
  });
});
