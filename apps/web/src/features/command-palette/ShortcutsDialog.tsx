/*
 * Adapted from agent-orchestrator's `KeyboardShortcutsDialog` (frontend/src/
 * renderer/components/KeyboardShortcutsDialog.tsx), Apache License 2.0,
 * https://github.com/OrchestratorInc/agent-orchestrator: the palette's
 * surface, a search field over the shortcuts grouped by section, each row
 * with its keys at the end, and a footer of keyboard hints.
 */
import { useMemo, useState } from 'react';
import { Icon } from '../../ui/Icon';
import { closeOverlay } from './overlay-state';
import { chordText, FooterHint, PaletteFrame, PaletteFooter } from './PaletteFrame';
import { matchItem } from './search';
import {
  chordDescription,
  groupShortcuts,
  isMacPlatform,
  useShortcuts,
  type ShortcutDefinition,
} from './shortcuts';

/**
 * Spells the modifiers one way, so "cmd k", "⌘K" and "ctrl k" find the same row.
 *
 * @param shortcut - A registered shortcut.
 * @param mac - Whether `Mod` is the Command key.
 * @returns Terms that find the shortcut by its keys.
 */
function keyTerms(shortcut: ShortcutDefinition, mac: boolean): string[] {
  return shortcut.keys.flatMap((chord) => [
    chordText(chord, mac),
    chordDescription(chord, mac),
    chord.replace(/Mod/g, mac ? 'Cmd' : 'Ctrl').replace(/\+/g, ' '),
  ]);
}

/**
 * The keyboard shortcuts dialog: every shortcut in the registry, by group,
 * with a search field over their names and keys.
 *
 * @returns The dialog.
 */
export function ShortcutsDialog() {
  const [query, setQuery] = useState('');
  const shortcuts = useShortcuts();
  const mac = isMacPlatform();
  const sections = useMemo(
    () =>
      groupShortcuts(shortcuts)
        .map(({ group, shortcuts: list }) => ({
          group,
          shortcuts: list.filter(
            (shortcut) =>
              matchItem(query, {
                title: shortcut.label,
                subtitle: group,
                keywords: keyTerms(shortcut, mac),
              }) !== null,
          ),
        }))
        .filter(({ shortcuts: list }) => list.length > 0),
    [mac, query, shortcuts],
  );
  return (
    <PaletteFrame label="Keyboard shortcuts" onClose={closeOverlay}>
      <div className="flex flex-none items-center gap-2.5 border-b border-line px-4 py-3">
        <Icon name="search" className="flex-none text-ink-3" />
        <input
          type="text"
          aria-label="Search keyboard shortcuts"
          autoComplete="off"
          spellCheck={false}
          placeholder="Search keyboard shortcuts"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          className="h-6 min-w-0 flex-1 border-0 bg-transparent text-ui text-ink caret-ink outline-none placeholder:text-ink-3 focus-visible:outline-none mobile:text-[16px]"
        />
      </div>
      <div
        role="region"
        aria-label="Shortcuts"
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2"
      >
        {sections.length === 0 ? (
          <p role="status" className="m-0 px-4 py-8 text-center text-ui text-ink-3">
            No matching shortcuts
          </p>
        ) : null}
        {sections.map(({ group, shortcuts: list }) => (
          <section key={group} aria-label={group}>
            <h3 className="m-0 px-4 pt-2.5 pb-1 text-meta font-medium text-ink-3">{group}</h3>
            <ul className="m-0 list-none p-0">
              {list.map((shortcut) => (
                <li
                  key={shortcut.id}
                  className="mx-2 flex min-h-10 items-center gap-2.5 rounded-nav px-2.5 py-1 text-ui text-ink mobile:min-h-11"
                >
                  <span className="min-w-0 flex-1 truncate">{shortcut.label}</span>
                  <span className="inline-flex flex-none items-center gap-1.5 text-secondary tracking-wide text-ink-3">
                    {shortcut.keys.map((chord, index) => (
                      <span key={chord} className="inline-flex items-center gap-1.5">
                        {index > 0 ? <span aria-hidden="true">/</span> : null}
                        <span aria-hidden="true">{chordText(chord, mac)}</span>
                        <span className="sr-only">{chordDescription(chord, mac)}</span>
                      </span>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <PaletteFooter>
        <FooterHint keys={['↑', '↓']} label="Scroll" />
        <FooterHint keys={['Esc']} label="Close" />
        <span className="ml-auto inline-flex items-center gap-1.5">
          <span>Command palette</span>
          <span>{chordText('Mod+K', mac)}</span>
        </span>
      </PaletteFooter>
    </PaletteFrame>
  );
}
