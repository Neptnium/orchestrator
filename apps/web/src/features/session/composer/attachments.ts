import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_PROMPT,
  type AttachmentRef,
} from '@app/protocol';

/*
 * Files attached in the composer before sending: the protocol's limits
 * (`MAX_ATTACHMENTS_PER_PROMPT` files of at most `MAX_ATTACHMENT_BYTES`), and
 * the state of each upload as a pure reducer.
 */

/** Binary units, as the protocol states its limits (25 MiB). */
const UNITS = ['B', 'KiB', 'MiB', 'GiB'] as const;

/**
 * Formats a byte count for people: `512 B`, `1.5 KiB`, `25 MiB`.
 *
 * @param bytes - Byte count.
 * @returns The text.
 */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 10 || Number.isInteger(value) ? 0 : 1;
  return `${value.toFixed(digits)} ${UNITS[unit] ?? 'B'}`;
}

/** The limits, as the composer states them. */
export const ATTACHMENT_LIMITS_TEXT = `Up to ${MAX_ATTACHMENTS_PER_PROMPT} files of ${formatBytes(MAX_ATTACHMENT_BYTES)} each.`;

/** What {@link admitFiles} needs to know about a file. */
export interface FileFacts {
  /** File name. */
  name: string;
  /** Size in bytes. */
  size: number;
}

/** Result of {@link admitFiles}. */
export interface Admission {
  /** Indexes of the files to upload, in the order given. */
  accepted: number[];
  /** Why the others were refused, one sentence each. */
  errors: string[];
}

/**
 * Checks new files against the limits: each at most `MAX_ATTACHMENT_BYTES`,
 * and at most `MAX_ATTACHMENTS_PER_PROMPT` on one message.
 *
 * @param attached - How many files the message already has.
 * @param files - The new files.
 * @returns Which files to upload, and why the others are refused.
 */
export function admitFiles(attached: number, files: readonly FileFacts[]): Admission {
  const accepted: number[] = [];
  const errors: string[] = [];
  let overflow = 0;
  files.forEach((file, index) => {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      errors.push(`${file.name} is larger than ${formatBytes(MAX_ATTACHMENT_BYTES)}.`);
    } else if (attached + accepted.length >= MAX_ATTACHMENTS_PER_PROMPT) {
      overflow += 1;
    } else {
      accepted.push(index);
    }
  });
  if (overflow > 0) {
    const left = overflow === 1 ? '1 file was' : `${overflow} files were`;
    errors.push(
      `A message can carry ${MAX_ATTACHMENTS_PER_PROMPT} files at most: ${left} not added.`,
    );
  }
  return { accepted, errors };
}

/** Upload state of an attached file. */
export type DraftStatus = 'uploading' | 'uploaded' | 'failed';

/** A file attached to the message being written. */
export interface AttachmentDraft {
  /** Local key (not the server id). */
  key: string;
  /** File name. */
  name: string;
  /** Size in bytes. */
  size: number;
  /** Upload state. */
  status: DraftStatus;
  /** Share of the bytes sent, 0 to 1. */
  progress: number;
  /** The server's reference once uploaded. */
  ref: AttachmentRef | null;
  /** Why the upload failed, or null. */
  error: string | null;
}

/** Actions of {@link draftsReducer}. */
export type DraftAction =
  | { type: 'add'; drafts: AttachmentDraft[] }
  | { type: 'progress'; key: string; progress: number }
  | { type: 'uploaded'; key: string; ref: AttachmentRef }
  | { type: 'failed'; key: string; error: string }
  | { type: 'retry'; key: string }
  | { type: 'remove'; key: string }
  | { type: 'release'; keys: readonly string[] };

/**
 * Applies an upload event to the attached files.
 *
 * @param drafts - Current files, in display order.
 * @param action - What happened.
 * @returns The new list.
 */
export function draftsReducer(
  drafts: readonly AttachmentDraft[],
  action: DraftAction,
): AttachmentDraft[] {
  const update = (key: string, patch: Partial<AttachmentDraft>): AttachmentDraft[] =>
    drafts.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft));
  switch (action.type) {
    case 'add':
      return [...drafts, ...action.drafts];
    case 'progress':
      return update(action.key, { progress: Math.min(1, Math.max(0, action.progress)) });
    case 'uploaded':
      return update(action.key, { status: 'uploaded', progress: 1, ref: action.ref, error: null });
    case 'failed':
      return update(action.key, { status: 'failed', error: action.error });
    case 'retry':
      return update(action.key, { status: 'uploading', progress: 0, error: null });
    case 'remove':
      return drafts.filter((draft) => draft.key !== action.key);
    case 'release':
      return drafts.filter((draft) => !action.keys.includes(draft.key));
  }
}

/**
 * Whether the message can be sent with its files: none uploading or failed.
 *
 * @param drafts - Attached files.
 * @returns True when every file is uploaded.
 */
export function draftsReady(drafts: readonly AttachmentDraft[]): boolean {
  return drafts.every((draft) => draft.status === 'uploaded');
}
