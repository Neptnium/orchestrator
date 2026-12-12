import {
  CueBodySchema,
  CueDescriptionSchema,
  CueNameSchema,
  isValidCueBody,
  MAX_CUE_BODY_LENGTH,
  type Cue,
  type CueKind,
  type UpdateCueRequest,
} from '@app/protocol';
import { formatCount, schemaError } from './validation';

/*
 * The cue form's draft, checked with the protocol's cue schemas
 * (`CueNameSchema`, `CueBodySchema` and `isValidCueBody` for the kind's
 * length, `CueDescriptionSchema`), and the fields an edit changes.
 */

/** Draft of the cue form. */
export interface CueDraft {
  /** Name typed. */
  name: string;
  /** Kind chosen. */
  kind: CueKind;
  /** Prompt or command typed. */
  body: string;
  /** Description typed; blank for none. */
  description: string;
}

/** Messages of the cue form's fields. */
export interface CueErrors {
  /** Name issue. */
  name?: string;
  /** Body issue. */
  body?: string;
  /** Description issue. */
  description?: string;
}

/**
 * Checks a cue draft with the protocol's schemas.
 *
 * @param draft - The draft.
 * @returns The issues; empty when it can be saved.
 */
export function checkCueDraft(draft: CueDraft): CueErrors {
  const errors: CueErrors = {};
  const name = schemaError(CueNameSchema, draft.name, 'a name');
  if (name !== null) errors.name = name;
  const noun = draft.kind === 'command' ? 'a command' : 'a prompt';
  const body =
    schemaError(CueBodySchema, draft.body, noun) ??
    (isValidCueBody(draft.kind, draft.body.trim())
      ? null
      : `A ${draft.kind} cue holds at most ${formatCount(MAX_CUE_BODY_LENGTH[draft.kind])} characters`);
  if (body !== null) errors.body = body;
  if (draft.description.trim() !== '') {
    const description = schemaError(CueDescriptionSchema, draft.description, 'a description');
    if (description !== null) errors.description = description;
  }
  return errors;
}

/**
 * The fields an edit changes.
 *
 * @param cue - The cue before.
 * @param draft - The draft.
 * @returns The request, or null when nothing changed.
 */
export function cueChanges(cue: Cue, draft: CueDraft): UpdateCueRequest | null {
  const changes: UpdateCueRequest = {};
  if (draft.name.trim() !== cue.name) changes.name = draft.name.trim();
  if (draft.kind !== cue.kind) changes.kind = draft.kind;
  if (draft.body.trim() !== cue.body) changes.body = draft.body.trim();
  const description = draft.description.trim() === '' ? null : draft.description.trim();
  if (description !== cue.description) changes.description = description;
  return Object.keys(changes).length === 0 ? null : changes;
}
