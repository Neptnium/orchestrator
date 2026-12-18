import { useSyncExternalStore } from 'react';

/*
 * The app's keyboard shortcut registry. Features add the shortcuts they own
 * with `registerShortcut`; the keyboard shortcuts dialog lists every entry by
 * group, and the global listener (`GlobalShortcuts`) runs those that carry an
 * `onTrigger`. An entry without `onTrigger` only documents a key that its own
 * component handles (the composer's Enter, the board's "/").
 */

/** Order of the groups in the dialog; a group not listed comes after these, alphabetically. */
export const SHORTCUT_GROUP_ORDER: readonly string[] = ['General', 'Navigation', 'Chat', 'Board'];

/** What a feature registers for one shortcut. */
export interface ShortcutDefinition {
  /** Stable key; registering the same id again replaces the earlier entry. */
  id: string;
  /** Section of the dialog ("General", "Chat", "Board"). */
  group: string;
  /** What the shortcut does, in a few words. */
  label: string;
  /**
   * The alternatives that trigger it, each a chord such as `Mod+K`, `?` or
   * `Shift+Enter`. `Mod` is Command on macOS and Control elsewhere.
   */
  keys: readonly string[];
  /** Runs the shortcut from the global listener; absent when another component handles the key. */
  onTrigger?: () => void;
  /** Also run while focus is in a text field; false by default (typing a "?" is not a command). */
  allowInTextField?: boolean;
}

/** A chord split into its modifiers and its key. */
export interface ParsedChord {
  /** Command on macOS, Control elsewhere. */
  mod: boolean;
  /** Shift is required. */
  shift: boolean;
  /** Alt (Option) is required. */
  alt: boolean;
  /** The key as `KeyboardEvent.key` names it, lower-cased when it is a letter. */
  key: string;
}

/** Aliases of key names in a chord, as `KeyboardEvent.key` spells them. */
const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: 'Escape',
  escape: 'Escape',
  enter: 'Enter',
  return: 'Enter',
  space: ' ',
  tab: 'Tab',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};

/**
 * Splits a chord such as `Mod+Shift+K` into modifiers and key. A trailing
 * `+` is the plus key (`Mod++`).
 *
 * @param chord - The chord.
 * @returns The parsed chord.
 * @throws If the chord has no key.
 */
export function parseChord(chord: string): ParsedChord {
  const plusKey = chord.endsWith('+');
  const parts = (plusKey ? chord.slice(0, -1) : chord).split('+').filter((part) => part !== '');
  if (plusKey) parts.push('+');
  const key = parts.pop();
  if (key === undefined) throw new Error(`Shortcut chord has no key: "${chord}"`);
  const modifiers = parts.map((part) => part.toLowerCase());
  const named = KEY_ALIASES[key.toLowerCase()];
  return {
    mod: modifiers.includes('mod'),
    shift: modifiers.includes('shift'),
    alt: modifiers.includes('alt') || modifiers.includes('option'),
    key: named ?? (key.length === 1 ? key.toLowerCase() : key),
  };
}

/**
 * Whether a key event is the given chord. `Mod` means the platform's primary
 * modifier, and nothing else may be held: `Mod+K` does not match Ctrl+Shift+K.
 * Shift is only compared for letters and named keys, since a symbol such as
 * `?` is typed with it.
 *
 * @param event - The keydown event.
 * @param chord - A chord as {@link parseChord} reads it.
 * @param mac - Whether `Mod` is the Command key.
 * @returns True when the event is the chord.
 */
export function matchesChord(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  chord: string,
  mac: boolean,
): boolean {
  const wanted = parseChord(chord);
  const primary = mac ? event.metaKey : event.ctrlKey;
  const other = mac ? event.ctrlKey : event.metaKey;
  if (primary !== wanted.mod || other || event.altKey !== wanted.alt) return false;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (key !== wanted.key) return false;
  const symbol = wanted.key.length === 1 && wanted.key.toLowerCase() === wanted.key.toUpperCase();
  return symbol || event.shiftKey === wanted.shift;
}

/**
 * Whether the platform's primary modifier is Command (macOS and iOS).
 *
 * @returns True on Apple platforms.
 */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  try {
    // `navigator.platform` is deprecated; the user agent says "Macintosh", "iPhone"...
    const platform = (navigator as Navigator & { userAgentData?: { platform?: string } })
      .userAgentData?.platform;
    return /mac|iphone|ipad|ipod/i.test(platform ?? navigator.userAgent);
  } catch {
    // A stand-in navigator (a test's stub) whose getters refuse: assume Control.
    return false;
  }
}

/** Key caps of the named keys, as `[macOS, elsewhere]`; other keys show as typed. */
const NAMED_CAPS: Readonly<Record<string, readonly [string, string]>> = {
  Enter: ['↵', 'Enter'],
  Escape: ['Esc', 'Esc'],
  ArrowUp: ['↑', '↑'],
  ArrowDown: ['↓', '↓'],
  ArrowLeft: ['←', '←'],
  ArrowRight: ['→', '→'],
  ' ': ['Space', 'Space'],
};

/**
 * The key caps of a chord for display: `Mod+K` is `⌘ K` on macOS and
 * `Ctrl K` elsewhere.
 *
 * @param chord - The chord.
 * @param mac - Whether `Mod` is the Command key.
 * @returns One label per key cap.
 */
export function chordKeyCaps(chord: string, mac: boolean): string[] {
  const parsed = parseChord(chord);
  const caps: string[] = [];
  if (parsed.mod) caps.push(mac ? '⌘' : 'Ctrl');
  if (parsed.alt) caps.push(mac ? '⌥' : 'Alt');
  if (parsed.shift) caps.push(mac ? '⇧' : 'Shift');
  const named = NAMED_CAPS[parsed.key];
  caps.push(named === undefined ? parsed.key.toUpperCase() : named[mac ? 0 : 1]);
  return caps;
}

/**
 * Spells a chord out for screen readers: "Command K", "Control K".
 *
 * @param chord - The chord.
 * @param mac - Whether `Mod` is the Command key.
 * @returns The spoken form.
 */
export function chordDescription(chord: string, mac: boolean): string {
  const parsed = parseChord(chord);
  const words: string[] = [];
  if (parsed.mod) words.push(mac ? 'Command' : 'Control');
  if (parsed.alt) words.push(mac ? 'Option' : 'Alt');
  if (parsed.shift) words.push('Shift');
  const key = parsed.key;
  words.push(
    key === ' '
      ? 'Space'
      : key === '?'
        ? 'Question mark'
        : key.length === 1
          ? key.toUpperCase()
          : key,
  );
  return words.join(' ');
}

/**
 * Whether a key event comes from a place where typing is text: an input, a
 * textarea, a select or an editable element.
 *
 * @param target - The event target.
 * @returns True when a character key would type there.
 */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (!(target instanceof HTMLInputElement)) return false;
  return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file'].includes(
    target.type,
  );
}

/** Registered shortcuts by id, in registration order. */
const entries = new Map<string, ShortcutDefinition>();

/** Components following the registry. */
const listeners = new Set<() => void>();

/** The registry as an immutable list; replaced on every change so React sees it. */
let snapshot: readonly ShortcutDefinition[] = [];

/** Publishes the registry to its followers. */
function publish(): void {
  snapshot = Array.from(entries.values());
  for (const listener of listeners) listener();
}

/**
 * Adds shortcuts to the registry (a feature's `register.ts`, or an effect of
 * the component that owns the keys).
 *
 * @param definitions - The shortcuts; one with a known id replaces the earlier one.
 * @returns Removes exactly these entries again.
 */
export function registerShortcuts(definitions: readonly ShortcutDefinition[]): () => void {
  for (const definition of definitions) entries.set(definition.id, definition);
  publish();
  return () => {
    let changed = false;
    for (const definition of definitions) {
      if (entries.get(definition.id) === definition) {
        entries.delete(definition.id);
        changed = true;
      }
    }
    if (changed) publish();
  };
}

/**
 * Adds one shortcut to the registry.
 *
 * @param definition - The shortcut.
 * @returns Removes it again.
 */
export function registerShortcut(definition: ShortcutDefinition): () => void {
  return registerShortcuts([definition]);
}

/**
 * Subscribes to registry changes.
 *
 * @param listener - Called on every change.
 * @returns The unsubscribe function.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The registered shortcuts, in registration order.
 *
 * @returns The current list; a new array only when the registry changed.
 */
export function getShortcuts(): readonly ShortcutDefinition[] {
  return snapshot;
}

/**
 * Follows the registry.
 *
 * @returns The registered shortcuts.
 */
export function useShortcuts(): readonly ShortcutDefinition[] {
  return useSyncExternalStore(subscribe, getShortcuts, getShortcuts);
}

/** A section of the shortcuts dialog. */
export interface ShortcutSection {
  /** Group name. */
  group: string;
  /** Its shortcuts, in registration order. */
  shortcuts: readonly ShortcutDefinition[];
}

/**
 * Groups shortcuts into the dialog's sections: the groups of
 * {@link SHORTCUT_GROUP_ORDER} first, then the others alphabetically.
 *
 * @param shortcuts - Registered shortcuts.
 * @returns Non-empty sections.
 */
export function groupShortcuts(shortcuts: readonly ShortcutDefinition[]): ShortcutSection[] {
  const groups = new Map<string, ShortcutDefinition[]>();
  for (const shortcut of shortcuts) {
    const list = groups.get(shortcut.group) ?? [];
    list.push(shortcut);
    groups.set(shortcut.group, list);
  }
  const rank = (group: string): number => {
    const index = SHORTCUT_GROUP_ORDER.indexOf(group);
    return index === -1 ? SHORTCUT_GROUP_ORDER.length : index;
  };
  return Array.from(groups, ([group, list]) => ({ group, shortcuts: list })).sort(
    (a, b) => rank(a.group) - rank(b.group) || a.group.localeCompare(b.group),
  );
}

/**
 * The shortcut a key event triggers, if any: the first registered entry with
 * an `onTrigger` and a matching chord. A chord typed in a text field only
 * counts for entries that allow it.
 *
 * @param event - The keydown event.
 * @param shortcuts - Registered shortcuts.
 * @param mac - Whether `Mod` is the Command key.
 * @returns The shortcut to run, or undefined.
 */
export function findTriggered(
  event: KeyboardEvent,
  shortcuts: readonly ShortcutDefinition[],
  mac: boolean,
): ShortcutDefinition | undefined {
  if (event.isComposing) return undefined;
  const typing = isTextEntry(event.target);
  return shortcuts.find(
    (shortcut) =>
      shortcut.onTrigger !== undefined &&
      (!typing || shortcut.allowInTextField === true) &&
      shortcut.keys.some((chord) => matchesChord(event, chord, mac)),
  );
}
