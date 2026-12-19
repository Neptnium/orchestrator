import type { MemoryKind, MemoryStatus, ProjectMemoryMode } from '@app/protocol';

/** Sentence-case label of each entry kind. */
export const MEMORY_KIND_LABELS: Record<MemoryKind, string> = {
  convention: 'Convention',
  command: 'Command',
  pitfall: 'Pitfall',
  decision: 'Decision',
  other: 'Other',
};

/** Sentence-case label of each entry status. */
export const MEMORY_STATUS_LABELS: Record<MemoryStatus, string> = {
  active: 'Active',
  proposed: 'Proposed',
  archived: 'Archived',
};

/** Label of each project mode. */
export const MEMORY_MODE_LABELS: Record<ProjectMemoryMode, string> = {
  off: 'Off',
  review: 'Review',
  auto: 'Automatic',
};

/** What each project mode does, for the setting's description. */
export const MEMORY_MODE_DESCRIPTIONS: Record<ProjectMemoryMode, string> = {
  off: 'Agents get no memory and cannot add to it.',
  review: 'Agents get active entries; what they add waits for a member to accept it.',
  auto: 'Agents get active entries; what they add is active at once.',
};

/** Label of each organization ceiling. */
export const MEMORY_CEILING_LABELS: Record<ProjectMemoryMode, string> = {
  auto: 'Projects choose',
  review: 'Always review',
  off: 'Off everywhere',
};
