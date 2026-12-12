// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, click, render } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import { buildTimeline } from './fold';
import type { TimelineItem } from './items';
import { TimelineRow } from './TimelineRow';

afterEach(cleanup);

/** Opening events of a session whose agent is ready, then a started turn. */
const opening = [
  makeEvent(1, 'session.created', {
    name: 'demo',
    repoUrl: null,
    driver: 'fake',
    sandboxId: '00000003-0000-4000-8000-000000000001',
  }),
  makeEvent(2, 'session.ready', { workdir: '/workspace', driver: 'fake', runnerVersion: '0.1.0' }),
  makeEvent(3, 'user.message', {
    commandId: '00000004-0000-4000-8000-000000000001',
    text: 'Go',
  }),
  makeEvent(4, 'turn.started', { turnId: 't-1' }),
];

/**
 * Renders timeline items the way the chat does.
 *
 * @param items - Items to render.
 * @returns The container.
 */
function renderItems(items: readonly TimelineItem[]): HTMLElement {
  const client = new QueryClient();
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  return render(
    wrap(
      <ol>
        {items.map((item) => (
          <li key={item.key}>
            <TimelineRow sessionId="00000002-0000-4000-8000-000000000001" item={item} />
          </li>
        ))}
      </ol>,
    ),
  ).container;
}

describe('TimelineRow', () => {
  it('collapses reasoning to a line that expands to the text', () => {
    const { items } = buildTimeline([
      ...opening,
      makeEvent(5, 'reasoning.delta', {
        turnId: 't-1',
        messageId: 'r-1',
        text: 'Je compare les traces.',
      }),
      makeEvent(6, 'turn.completed', { turnId: 't-1', stopReason: 'end_turn' }),
    ]);
    const container = renderItems(items);
    const line = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent.includes('Reasoning'),
    )!;
    const text = document.getElementById(line.getAttribute('aria-controls')!)!;
    expect(text.hidden).toBe(true);
    click(line);
    expect(text.hidden).toBe(false);
    expect(text.textContent).toBe('Je compare les traces.');
  });

  it('opens a failed tool call and marks it failed', () => {
    const { items } = buildTimeline([
      ...opening,
      makeEvent(5, 'tool.call', {
        turnId: 't-1',
        toolCallId: 'c-1',
        name: 'Bash',
        title: 'make test',
        kind: 'execute',
        input: { command: 'make test' },
      }),
      makeEvent(6, 'tool.result', {
        turnId: 't-1',
        toolCallId: 'c-1',
        status: 'failed',
        output: 'exit 2',
      }),
    ]);
    const container = renderItems(items);
    const line = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent.includes('make test'),
    )!;
    expect(line.textContent).toContain('Failed');
    expect(line.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(line.getAttribute('aria-controls')!)?.textContent).toContain(
      'exit 2',
    );
  });

  it('shows the whole input of an edit logged before the rich timeline', () => {
    const { items } = buildTimeline([
      ...opening,
      makeEvent(5, 'tool.call', {
        turnId: 't-1',
        toolCallId: 'c-1',
        name: 'Edit',
        title: 'Edit challenge.toml',
        kind: 'edit',
        input: { file_path: 'challenge.toml', old_string: 'submissions = 5', new_string: '' },
      }),
      makeEvent(6, 'tool.result', {
        turnId: 't-1',
        toolCallId: 'c-1',
        status: 'completed',
        output: '',
      }),
    ]);
    const container = renderItems(items);
    const line = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent.includes('Edit challenge.toml'),
    )!;
    click(line);
    const input = document
      .getElementById(line.getAttribute('aria-controls')!)
      ?.querySelector('pre[aria-label="Edit input"]');
    expect(input?.textContent).toContain('"file_path": "challenge.toml"');
    expect(input?.textContent).toContain('"old_string": "submissions = 5"');
    expect(input?.textContent).toContain('"new_string": ""');
  });

  it('shows agent errors and how the session ended', () => {
    const stopped = buildTimeline([
      ...opening,
      makeEvent(5, 'agent.error', {
        turnId: 't-1',
        message: 'Rate limited',
        code: '429',
        fatal: false,
      }),
      makeEvent(6, 'session.stopped', { reason: 'user' }),
    ]);
    const container = renderItems(stopped.items);
    expect(container.textContent).toContain('Agent error (429)');
    expect(container.textContent).toContain('Rate limited');
    expect(container.textContent).toContain('Stopped: stopped by you.');

    cleanup();
    const failed = buildTimeline([
      ...opening.slice(0, 1),
      makeEvent(2, 'session.failed', {
        reason: 'runner_timeout',
        message: 'No runner after 120 s.',
      }),
    ]);
    const failedContainer = renderItems(failed.items);
    expect(failedContainer.textContent).toContain('Failed: the runner did not connect in time.');
    expect(failedContainer.textContent).toContain('No runner after 120 s.');
  });
});
