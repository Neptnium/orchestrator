import {
  builtInAgentInstructions,
  sessionInstructionsPath,
  SessionInstructionsSchema,
  type SessionDetail,
  type SessionInstructions,
} from '@app/protocol';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiJson, errorMessage } from '../../../../lib/http';
import { PanelSection } from './PanelSection';

/**
 * A session's captured instructions.
 *
 * @param sessionId - Session.
 * @returns Query options for `GET /api/sessions/:id/instructions`.
 */
export function sessionInstructionsQuery(sessionId: string) {
  return queryOptions({
    queryKey: ['session-instructions', sessionId] as const,
    queryFn: ({ signal }) =>
      apiJson(
        'GET',
        sessionInstructionsPath(sessionId),
        SessionInstructionsSchema,
        undefined,
        signal,
      ),
    // The text is captured once, but which parts the reader may see follows their current
    // access: read it again whenever the section mounts or the window regains focus.
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });
}

/** One part: its title, and why it is hidden when it is. */
const PARTS = [
  {
    key: 'organization',
    title: 'Organization instructions',
    hidden: 'Only organization admins can read these.',
  },
  {
    key: 'context',
    title: 'Organization context',
    hidden: 'Only organization members can read it.',
  },
  { key: 'memory', title: 'Project memory', hidden: 'Only project members can read it.' },
] as const;

/**
 * One collapsed part with its exact text, read-only.
 *
 * @param props - Title and body.
 * @returns The disclosure.
 */
function Part({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details className="group min-w-0 border-b border-line last:border-b-0">
      <summary className="flex min-h-8 cursor-default items-center text-ui text-ink mobile:min-h-10">
        {title}
      </summary>
      <div className="pb-2.5">{children}</div>
    </details>
  );
}

/**
 * The exact Markdown the agent received.
 *
 * @param props - Text.
 * @returns A scrollable, read-only block.
 */
function Text({ text }: { text: string }) {
  return (
    <pre className="mono m-0 max-h-72 overflow-auto rounded-control bg-code-bg px-2.5 py-2 text-meta whitespace-pre-wrap text-code-ink [overflow-wrap:anywhere]">
      {text}
    </pre>
  );
}

/**
 * The parts of a loaded answer.
 *
 * @param props - The answer.
 * @returns The disclosures.
 */
function Parts({ instructions }: { instructions: SessionInstructions }) {
  return (
    <div className="flex min-w-0 flex-col">
      <Part title="Built-in instructions (role template)">
        <p className="m-0 mb-2 text-meta text-ink-3">
          The template for this role. The runner adds the merge and orchestrator lines it had when
          the session started.
        </p>
        <Text text={builtInAgentInstructions(instructions.role)} />
      </Part>
      {PARTS.map((part) => {
        const text = instructions[part.key];
        return (
          <Part key={part.key} title={part.title}>
            {text === null ? (
              <p className="m-0 text-secondary text-ink-3">{part.hidden}</p>
            ) : text === '' ? (
              <p className="m-0 text-secondary text-ink-3">This session received none.</p>
            ) : (
              <Text text={text} />
            )}
          </Part>
        );
      })}
    </div>
  );
}

/**
 * The Info panel's "Instructions" section: what the agent was told when the
 * session was created (built-in instructions, the organization's, the
 * organization context block and the project memory block), read-only,
 * each part shown only to who may read it.
 *
 * @param props - The session.
 * @returns The section.
 */
export function InstructionsSection({ session }: { session: SessionDetail }) {
  const query = useQuery(sessionInstructionsQuery(session.id));
  return (
    <PanelSection title="Instructions" gap="rows">
      {/* A refused read (access withdrawn) must not leave the previous answer on screen. */}
      {query.isError ? (
        <p role="alert" className="m-0 text-secondary text-red">
          Could not load the instructions: {errorMessage(query.error)}
        </p>
      ) : query.data !== undefined ? (
        <Parts instructions={query.data} />
      ) : (
        <p className="m-0 text-secondary text-ink-3">Loading…</p>
      )}
    </PanelSection>
  );
}
