# Command palette and keyboard shortcuts

`Cmd+K` (macOS) or `Ctrl+K` opens a palette with fuzzy search over what the
user can do and reach. `?`, outside a text field, opens the list of every
keyboard shortcut. Both are one `dialogs` entry of `register.ts`
(`CommandPaletteHost`), mounted once by the signed-in layout; nothing in the
shell changed.

The look and the behaviour follow agent-orchestrator's `CommandPalette`,
`KeyboardShortcutsDialog` and `ui/command.tsx` (Apache License 2.0,
https://github.com/OrchestratorInc/agent-orchestrator). `PaletteFrame.tsx`,
`CommandPalette.tsx`, `ShortcutsDialog.tsx` and `Highlighted.tsx` say so in a
header comment. The code is this app's own (no cmdk or Radix): our primitives
(`Portal`, `ModalSurface`, `useDismiss`, `useFocusReturn`) and tokens. The
design is in `docs/design/v2/SPEC.md`, "Command palette".

## What the palette lists

`use-palette-items.tsx` builds the list from data other features already
load (it only imports their queries and open functions):

| Group           | Source                                                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recent sessions | The five latest of `sessionsQuery`, shown for an empty query                                                                                                                                             |
| Actions         | New chat, New task in the current project, Toggle sidebar, Keyboard shortcuts, Sign out                                                                                                                  |
| Navigation      | Home, the `navItems` of the shell, the archive pages (archived sessions, archived projects, each project's archive), each project, its board, orchestrator and the `projectMenuItems` (project settings) |
| Sessions        | `sessionsQuery`, by title, project name and branch                                                                                                                                                       |
| Settings        | `useSettingsSections()`: the same permission check as the settings navigation                                                                                                                            |

Nothing the user may not use is listed: settings sections an administrator
alone can open do not appear for others, and New chat and New task need
`session.create` (a viewer has neither). The palette is mounted only while it
is open, so the lists are not polled otherwise.

Ranking (`search.ts`): every word of the query must match; a word scores best
as the whole title, then its start, the start of a word, a substring, a
subsequence of at least three letters. Subtitles and keywords count for half
and are not highlighted. Ties keep the item order. `items.ts` caps each group
(8 rows while searching) and fixes the group order.

## Shortcut registry

`shortcuts.ts` is the registry the dialog lists. Add a shortcut from a
feature's `register.ts` or an effect:

```ts
import { registerShortcut } from '../command-palette/shortcuts';

useEffect(
  () =>
    registerShortcut({
      id: 'board-filter',
      group: 'Board',
      label: 'Filter the board',
      keys: ['Mod+Shift+F'], // chords: Mod (Cmd or Ctrl), Shift, Alt, then the key
      onTrigger: () => focusFilter(), // omit it when your component handles the key itself
    }),
  [],
);
```

`registerShortcut` returns the function that removes the entry. A chord is
`Mod+K`, `?`, `Shift+Enter`, `Escape`. An entry with `onTrigger` runs from
the global listener (`GlobalShortcuts`): not while typing in a text field
unless `allowInTextField` is set, and not while another modal is open. An
entry without `onTrigger` only documents a key that a component handles
itself; `builtin-shortcuts.ts` lists the ones that exist today (composer
Enter, board "/" and arrows). When one of those changes, change its line.
Groups show in the order of `SHORTCUT_GROUP_ORDER`, then alphabetically.

## Known gaps

- No theme toggle: the app has a dark theme only.
- "Toggle sidebar" presses the shell's own button (found by the ids of
  `shell/focus-targets.ts`) because the layout state lives below the layout
  that mounts dialogs. It is left out where there is none (settings pages).
- The palette does not search a session's text, only its title, project and branch.
