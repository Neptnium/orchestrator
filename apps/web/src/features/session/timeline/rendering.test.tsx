// @vitest-environment jsdom
import type { SessionEvent } from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import { AgentText } from './AgentText';
import { ChatTimeline } from './ChatTimeline';
import { foldTimeline, type TimelineFold } from './fold';

// Counts the renders of each agent text, by its text.
vi.mock('./AgentText', async (importOriginal) => {
  const original = await importOriginal<typeof import('./AgentText')>();
  return { AgentText: vi.fn(original.AgentText) };
});

afterEach(cleanup);

const SESSION_ID = '00000002-0000-4000-8000-000000000001';

/**
 * Renders of the agent text that starts with a prefix.
 *
 * @param prefix - Start of the text.
 * @returns How many times it was rendered.
 */
function rendersOf(prefix: string): number {
  return vi.mocked(AgentText).mock.calls.filter(([props]) => props.text.startsWith(prefix)).length;
}

describe('ChatTimeline rendering', () => {
  it('redraws only the rows an appended event changed', () => {
    const events: SessionEvent[] = [
      makeEvent(1, 'session.created', {
        name: 'x',
        repoUrl: null,
        driver: 'fake',
        sandboxId: '00000003-0000-4000-8000-000000000001',
      }),
      makeEvent(2, 'user.message', {
        commandId: '00000004-0000-4000-8000-000000000001',
        text: 'Go',
      }),
      makeEvent(3, 'turn.started', { turnId: 't-1' }),
      makeEvent(4, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Je regarde.' }),
      makeEvent(5, 'tool.call', {
        turnId: 't-1',
        toolCallId: 'c-1',
        name: 'Bash',
        title: 'ls',
        kind: 'execute',
        input: {},
        command: 'ls',
      }),
      makeEvent(6, 'assistant.delta', { turnId: 't-1', messageId: 'm-2', text: 'Puis' }),
    ];
    const client = new QueryClient();
    const show = (fold: TimelineFold) => (
      <QueryClientProvider client={client}>
        <ChatTimeline
          sessionId={SESSION_ID}
          timeline={fold.timeline}
          queued={[]}
          status="running"
        />
      </QueryClientProvider>
    );
    let fold = foldTimeline(null, events);
    const { rerender } = render(show(fold));
    expect([rendersOf('Je regarde'), rendersOf('Puis')]).toEqual([1, 1]);

    for (const [seq, text] of [
      [7, ' je'],
      [8, ' lance.'],
    ] as const) {
      events.push(makeEvent(seq, 'assistant.delta', { turnId: 't-1', messageId: 'm-2', text }));
      fold = foldTimeline(fold, [...events]);
      rerender(show(fold));
    }
    // The first message did not change: it was not drawn again.
    expect([rendersOf('Je regarde'), rendersOf('Puis')]).toEqual([1, 3]);
    expect(document.body.textContent).toContain('Puis je lance.');
  });
});
