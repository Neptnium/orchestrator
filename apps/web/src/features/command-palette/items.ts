import type { ReactNode } from 'react';
import type { IconName } from '../../ui/Icon';
import { rankItems, type MatchSpan, type Searchable } from './search';

/*
 * What the palette lists, and how a query arranges it into groups. The data
 * comes from `use-palette-items.ts`; everything here is pure.
 */

/** Groups of the palette, in display order. */
export type PaletteGroupId =
  'recent' | 'actions' | 'navigation' | 'sessions' | 'settings' | 'archived';

/** One row of the palette. */
export interface PaletteItem extends Searchable {
  /** Stable key, unique across groups. */
  id: string;
  /** The group it is listed under. */
  group: PaletteGroupId;
  /** 16px icon, unless `leading` replaces it. */
  icon?: IconName;
  /** Replaces the icon (a session's activity icon). */
  leading?: ReactNode;
  /** Chord shown at the row's end, such as `?` (documentation: the global listener runs it). */
  shortcut?: string;
  /** Does what the row says; the palette closes first. */
  run: () => void;
}

/** What a group shows and when. */
interface GroupSpec {
  /** Heading. */
  label: string;
  /** Most rows shown while the query is empty (0 hides the group until a search). */
  emptyLimit: number;
  /** Most rows shown for a query (0 never lists the group while searching). */
  searchLimit: number;
}

/** Groups in display order. */
export const PALETTE_GROUPS: Readonly<Record<PaletteGroupId, GroupSpec>> = {
  recent: { label: 'Recent sessions', emptyLimit: 5, searchLimit: 0 },
  actions: { label: 'Actions', emptyLimit: 20, searchLimit: 8 },
  navigation: { label: 'Navigation', emptyLimit: 8, searchLimit: 8 },
  sessions: { label: 'Sessions', emptyLimit: 0, searchLimit: 8 },
  settings: { label: 'Settings', emptyLimit: 0, searchLimit: 8 },
  archived: { label: 'Archived sessions', emptyLimit: 0, searchLimit: 5 },
};

/** The order of {@link PALETTE_GROUPS}. */
const GROUP_ORDER = Object.keys(PALETTE_GROUPS) as PaletteGroupId[];

/** A row with the spans of its title the query matched. */
export interface PaletteEntry {
  /** The row. */
  item: PaletteItem;
  /** Matched spans of its title, for highlighting. */
  spans: MatchSpan[];
}

/** A heading and its rows. */
export interface PaletteGroup {
  /** Which group. */
  id: PaletteGroupId;
  /** Heading. */
  label: string;
  /** Rows, best match first. */
  entries: PaletteEntry[];
}

/**
 * Arranges items for a query: rows matching it, best first within each group
 * (a group's items keep their order for an empty query), at most the group's
 * limit, groups in fixed order, empty groups left out.
 *
 * @param items - Every item the palette can show.
 * @param query - What the user typed.
 * @returns The groups to draw; their rows in order are the keyboard's list.
 */
export function arrangeResults(items: readonly PaletteItem[], query: string): PaletteGroup[] {
  const searching = query.trim() !== '';
  const groups: PaletteGroup[] = [];
  for (const id of GROUP_ORDER) {
    const spec = PALETTE_GROUPS[id];
    const limit = searching ? spec.searchLimit : spec.emptyLimit;
    if (limit === 0) continue;
    const ranked = rankItems(
      query,
      items.filter((item) => item.group === id),
      (item) => item,
    );
    if (ranked.length === 0) continue;
    groups.push({
      id,
      label: spec.label,
      entries: ranked.slice(0, limit).map(({ item, match }) => ({ item, spans: match.spans })),
    });
  }
  return groups;
}

/**
 * The rows of the groups in keyboard order.
 *
 * @param groups - Arranged groups.
 * @returns Every row, top to bottom.
 */
export function flattenGroups(groups: readonly PaletteGroup[]): PaletteEntry[] {
  return groups.flatMap((group) => group.entries);
}

/**
 * The index a selection moves to: one step, wrapping at both ends.
 *
 * @param current - Selected index.
 * @param delta - 1 for down, -1 for up.
 * @param count - Number of rows.
 * @returns The next index, or 0 when there are no rows.
 */
export function moveSelection(current: number, delta: 1 | -1, count: number): number {
  if (count === 0) return 0;
  return (current + delta + count) % count;
}
