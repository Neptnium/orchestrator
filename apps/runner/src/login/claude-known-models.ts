import { z } from 'zod';

/**
 * The adapter's request for the models Claude Code knows (`claude-agent-acp`,
 * its `known-models` module).
 *
 * @remarks
 * It needs no session. Without candidates it answers the models of Claude
 * Code's own picker, by concrete id. With candidates it adds each one whose
 * name Claude Code has in the catalog built into its version; an id it does
 * not know, or a retired model, is left out. The adapter passes every
 * candidate to one start of Claude Code, as picker rows of its settings: the
 * number of candidates does not change the number of starts.
 */
export const CLAUDE_KNOWN_MODELS_METHOD = '_providers/models';

/** Most candidate ids one request names. */
export const MAX_CLAUDE_CANDIDATES = 100;

const CONCRETE_ID = /^claude-([a-z]+)-(\d{1,2})(?:-\d{1,2})?(?:-\d{8})?(?:\[\d+m\])?$/;

const KnownModelsSchema = z.object({
  knownModels: z.array(z.object({ id: z.string(), name: z.string() })),
  knownCandidates: z.array(z.object({ id: z.string(), knownId: z.string() })),
});

/** A model Claude Code knows, under its own name. */
export interface KnownClaudeModel {
  /** The concrete model id. */
  id: string;
  /** Claude Code's name for it, for example "Opus 4.8". */
  name: string;
}

/**
 * The ids to ask Claude Code about, built from the ids it reported itself.
 *
 * @remarks
 * No list is kept in code: it would miss the next release. For each family
 * among the reported ids (`claude-opus-5-5` gives `opus`), every version of
 * its highest reported major and of the one before, newest first:
 * `claude-opus-5-9` down to `claude-opus-5-0`, `claude-opus-5`, then the same
 * for 4. Most of them do not exist; Claude Code names only the ones it knows.
 *
 * @param reported - Concrete ids of the models Claude Code's picker runs.
 * @returns Candidate ids, without the reported ones, at most {@link MAX_CLAUDE_CANDIDATES}.
 */
export function claudeCandidateIds(reported: readonly string[]): string[] {
  const majors = new Map<string, number>();
  const known = new Set<string>();
  for (const raw of reported) {
    const id = raw.trim().toLowerCase();
    known.add(id);
    const match = CONCRETE_ID.exec(id);
    const family = match?.[1];
    if (family === undefined) continue;
    majors.set(family, Math.max(majors.get(family) ?? 0, Number(match?.[2])));
  }
  const ids: string[] = [];
  for (const [family, highest] of majors) {
    for (const major of [highest, highest - 1]) {
      if (major < 1) continue;
      for (let minor = 9; minor >= 0; minor -= 1) {
        ids.push(`claude-${family}-${major.toString()}-${minor.toString()}`);
      }
      ids.push(`claude-${family}-${major.toString()}`);
    }
  }
  return ids.filter((id) => !known.has(id)).slice(0, MAX_CLAUDE_CANDIDATES);
}

/**
 * Asks Claude Code which older or other versions it knows.
 *
 * @param ask - Sends {@link CLAUDE_KNOWN_MODELS_METHOD}: without candidates
 * (`null`) first, then once with all of them.
 * @returns The candidates Claude Code named, newest first within a family. A
 * candidate that is another spelling of a model of the picker is left out.
 * @throws When the adapter refuses the request or answers another shape.
 */
export async function knownClaudeModels(
  ask: (candidates: readonly string[] | null) => Promise<unknown>,
): Promise<KnownClaudeModel[]> {
  const builtIn = KnownModelsSchema.parse(await ask(null)).knownModels;
  const candidates = claudeCandidateIds(builtIn.map(({ id }) => id));
  if (candidates.length === 0) return [];
  const answer = KnownModelsSchema.parse(await ask(candidates));
  const names = new Map(answer.knownModels.map(({ id, name }) => [id, name.trim()]));
  const shown = new Set(builtIn.map(({ name }) => name.trim()));
  const own = new Set(
    answer.knownCandidates.filter(({ id, knownId }) => id === knownId).map(({ id }) => id),
  );
  return candidates.flatMap((id) => {
    const name = names.get(id);
    if (!own.has(id) || name === undefined || name === '' || name === id || shown.has(name)) {
      return [];
    }
    shown.add(name);
    return [{ id, name }];
  });
}
