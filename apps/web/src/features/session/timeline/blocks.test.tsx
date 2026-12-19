// @vitest-environment jsdom
import type { RunningTaskView, SessionEvent } from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { button, cleanup, click, render } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import { ChatTimeline } from './ChatTimeline';
import { FilesCard } from './FilesCard';
import { buildTimeline } from './fold';
import type { FilesChangedItem, PlanItem, ToolCallItem, ToolGroupItem } from './items';
import { PlanCard } from './PlanCard';
import { TaskStrip } from './TaskStrip';
import { ToolGroup } from './ToolGroup';
import { OUTPUT_PREVIEW_LINES } from './ToolCallLine';
import { UserBubble } from './UserBubble';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SESSION_ID = '00000002-0000-4000-8000-000000000001';
const SANDBOX_ID = '00000003-0000-4000-8000-000000000001';
const TS = '2026-12-10T22:00:00.000Z';

/**
 * Wraps a tree in the providers the blocks need.
 *
 * @param node - The tree.
 * @returns The container.
 */
function show(node: ReactNode): HTMLElement {
  return render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>)
    .container;
}

/**
 * Finds the button whose text contains a string.
 *
 * @param text - Part of its text.
 * @returns The button.
 */
function buttonWith(text: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find((candidate) =>
    candidate.textContent.includes(text),
  );
  if (found === undefined) throw new Error(`No button with "${text}"`);
  return found;
}

/**
 * The element a disclosure button controls.
 *
 * @param disclosure - The button.
 * @returns The controlled element.
 */
function controlled(disclosure: HTMLElement): HTMLElement {
  const target = document.getElementById(disclosure.getAttribute('aria-controls') ?? '');
  if (target === null) throw new Error('No controlled element');
  return target;
}

/**
 * A completed rich tool call.
 *
 * @param overrides - Fields to change.
 * @returns The call.
 */
function toolCall(overrides: Partial<ToolCallItem>): ToolCallItem {
  return {
    key: 'e5',
    seq: 5,
    ts: TS,
    kind: 'tool-call',
    turnId: 't-1',
    toolCallId: 'c-1',
    name: 'Bash',
    title: 'ao session ls',
    toolKind: 'execute',
    input: { command: 'ao session ls' },
    command: 'ao session ls --project cctf-2',
    description: null,
    paths: [],
    status: 'completed',
    output: 'cctf-2:\n  ao-2  idle',
    truncated: false,
    blobKey: null,
    resultSeq: 6,
    endedAt: '2026-12-10T22:00:04.000Z',
    exitCode: 0,
    files: [],
    ...overrides,
  };
}

/**
 * A group of calls.
 *
 * @param calls - The calls.
 * @returns The group item.
 */
function group(calls: ToolCallItem[]): ToolGroupItem {
  return { key: 'e5', seq: 5, ts: TS, kind: 'tool-group', turnId: 't-1', calls };
}

describe('ToolGroup', () => {
  const ls = toolCall({ description: 'Listed sessions' });
  const write = toolCall({
    key: 'e7',
    toolCallId: 'c-2',
    name: 'Write',
    title: 'Write r5.md',
    toolKind: 'edit',
    input: {
      file_path: '/tmp/cctf-iot.zEx8/r5.md',
      content: "# Challenge à construire : le footing de l'elfe",
    },
    command: null,
    paths: [{ path: '/tmp/cctf-iot.zEx8/r5.md', line: null }],
    output: '',
    exitCode: null,
    files: [{ path: '/tmp/cctf-iot.zEx8/r5.md', added: 11, removed: 0 }],
  });

  it('collapses calls into "Ran N tool calls" that expands to each call', () => {
    show(<ToolGroup sessionId={SESSION_ID} item={group([ls, write])} />);
    const line = buttonWith('Ran 2 tool calls');
    expect(line.getAttribute('aria-expanded')).toBe('false');
    expect(controlled(line).hidden).toBe(true);
    expect(controlled(line).textContent).toBe('');

    click(line);
    expect(line.getAttribute('aria-expanded')).toBe('true');
    const lines = Array.from(controlled(line).querySelectorAll('button[aria-expanded]'));
    expect(lines.map((each) => each.textContent)).toEqual([
      'Listed sessions',
      'Wrote r5.mdadded +11',
    ]);

    click(buttonWith('Listed sessions'));
    const block = controlled(buttonWith('Listed sessions'));
    expect(block.querySelector('pre[aria-label="Bash input"]')?.textContent).toBe(
      'ao session ls --project cctf-2',
    );
    expect(block.querySelector('pre[aria-label="Output"]')?.textContent).toBe(
      'cctf-2:\n  ao-2  idle',
    );
    expect(block.textContent).toContain('Exit code 0');
    expect(block.textContent).toContain('4s');

    click(buttonWith('Wrote r5.md'));
    const written = controlled(buttonWith('Wrote r5.md'));
    expect(written.querySelector('li')?.textContent).toBe('/tmp/cctf-iot.zEx8/r5.mdadded +11');
    expect(written.querySelector('pre[aria-label="Write input"]')?.textContent).toBe(
      "# Challenge à construire : le footing de l'elfe",
    );

    click(line);
    expect(controlled(line).hidden).toBe(true);
  });

  it('colours the output of a one-file read with its grammar, not a command output', async () => {
    show(
      <>
        <ToolGroup
          sessionId={SESSION_ID}
          item={group([
            toolCall({
              key: 'e1',
              toolCallId: 'e1',
              name: 'Read',
              title: 'Read init.lua',
              toolKind: 'read',
              input: { file_path: 'nvim/init.lua' },
              command: null,
              paths: [{ path: 'nvim/init.lua', line: null }],
              output: 'local function greet(name)\n  return "hi " .. name\nend',
              exitCode: null,
            }),
          ])}
        />
        <ToolGroup
          sessionId={SESSION_ID}
          item={group([toolCall({ key: 'e2', toolCallId: 'e2' })])}
        />
      </>,
    );
    click(buttonWith('Read init.lua'));
    click(buttonWith('ao session ls'));
    const [read, command] = Array.from(document.querySelectorAll('pre[aria-label="Output"]'));
    await vi.waitFor(() => {
      expect(read?.querySelector('.token.keyword')?.textContent).toBe('local');
    });
    expect(read?.textContent).toBe('local function greet(name)\n  return "hi " .. name\nend');
    expect(command?.querySelector('.token')).toBeNull();
    expect(command?.textContent).toBe('cctf-2:\n  ao-2  idle');
  });

  it('keeps a read range visible, and drops an input that only repeats the path', () => {
    const read = (key: string, input: unknown) =>
      toolCall({
        key,
        toolCallId: key,
        name: 'Read',
        title: 'Read solve.py',
        toolKind: 'read',
        input,
        command: null,
        paths: [{ path: 'challenges/solve.py', line: 42 }],
        output: 'def latitude(trail_deg, minutes):',
        exitCode: null,
      });
    show(
      <>
        <ToolGroup
          sessionId={SESSION_ID}
          item={group([read('e1', { file_path: 'challenges/solve.py', offset: 42, limit: 3 })])}
        />
        <ToolGroup
          sessionId={SESSION_ID}
          item={group([read('e2', { file_path: 'challenges/solve.py' })])}
        />
      </>,
    );
    const [ranged, whole] = Array.from(document.querySelectorAll('button')).filter((b) =>
      b.textContent.includes('Read solve.py'),
    );
    click(ranged!);
    click(whole!);
    const rangedBlock = controlled(ranged!);
    expect(rangedBlock.querySelector('li')?.textContent).toBe('challenges/solve.py:42');
    expect(rangedBlock.querySelector('pre[aria-label="Read input"]')?.textContent).toBe(
      '{\n  "file_path": "challenges/solve.py",\n  "offset": 42,\n  "limit": 3\n}',
    );
    expect(controlled(whole!).querySelector('pre[aria-label="Read input"]')).toBeNull();
  });

  it('shows a single call as its own line, with a spinner while it runs', () => {
    show(
      <ToolGroup
        sessionId={SESSION_ID}
        item={group([toolCall({ command: 'sp', status: 'running', output: null, endedAt: null })])}
      />,
    );
    const line = buttonWith('Running sp');
    expect(line.querySelector('[aria-label="Running"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('tool calls');
  });

  it('counts failed calls and opens a failed call by itself', () => {
    const failed = toolCall({
      key: 'e9',
      toolCallId: 'c-3',
      command: 'make',
      status: 'failed',
      exitCode: 2,
      output: 'boom',
    });
    show(<ToolGroup sessionId={SESSION_ID} item={group([ls, failed])} />);
    expect(buttonWith('Ran 2 tool calls').textContent).toContain('· 1 failed');
    click(buttonWith('Ran 2 tool calls'));
    const line = buttonWith('Ran make');
    expect(line.getAttribute('aria-expanded')).toBe('true');
    const footer = controlled(line).textContent;
    expect(footer).toContain('Exit code 2');
  });

  it('cuts a long output and links a truncated one to its full text', () => {
    const output = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n');
    show(
      <ToolGroup
        sessionId={SESSION_ID}
        item={group([toolCall({ command: 'pnpm test', output, truncated: true, resultSeq: 42 })])}
      />,
    );
    click(buttonWith('Ran pnpm test'));
    const pre = document.querySelector('pre[aria-label="Output"]');
    expect(pre?.textContent.split('\n')).toHaveLength(OUTPUT_PREVIEW_LINES);
    const more = buttonWith('Show all 40 lines');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    click(more);
    expect(document.querySelector('pre[aria-label="Output"]')?.textContent).toBe(output);
    expect(buttonWith('Show less').getAttribute('aria-expanded')).toBe('true');
    const link = document.querySelector('a');
    expect(link?.getAttribute('href')).toBe(`/api/sessions/${SESSION_ID}/events/42/output`);
    expect(link?.textContent).toBe('Open the full output');
  });
});

/**
 * A plan with steps of the given statuses.
 *
 * @param statuses - One status per step.
 * @param ended - Whether its turn (or the session) ended.
 * @returns The plan item.
 */
function plan(statuses: PlanItem['entries'][number]['status'][], ended = false): PlanItem {
  return {
    key: 'e6',
    seq: 6,
    ts: TS,
    kind: 'plan',
    turnId: 't-1',
    planId: 'plan',
    entries: statuses.map((status, index) => ({
      content: `Step ${index + 1}`,
      status,
      priority: null,
    })),
    explanation: null,
    updatedSeq: 6,
    ended,
  };
}

describe('PlanCard', () => {
  it('shows the progress and the steps while some remain', () => {
    show(<PlanCard item={plan(['completed', 'completed', 'in_progress', 'pending', 'pending'])} />);
    const header = buttonWith('Plan');
    expect(header.textContent).toBe('Plan, 2/5 done');
    expect(header.getAttribute('aria-expanded')).toBe('true');
    const steps = controlled(header);
    expect(steps.hidden).toBe(false);
    expect(Array.from(steps.querySelectorAll('li')).map((li) => li.textContent)).toEqual([
      'Done: Step 1',
      'Done: Step 2',
      'In progress: Step 3',
      'Pending: Step 4',
      'Pending: Step 5',
    ]);
    expect(steps.querySelector('[aria-current="step"]')?.textContent).toBe('In progress: Step 3');
    click(header);
    expect(steps.hidden).toBe(true);
  });

  it('draws the step an ended plan left in progress as not finished', () => {
    show(<PlanCard item={plan(['completed', 'in_progress', 'pending'], true)} />);
    const header = buttonWith('Plan');
    expect(header.textContent).toBe('Plan, 1/3 done');
    expect(header.getAttribute('aria-expanded')).toBe('true');
    const steps = controlled(header);
    expect(Array.from(steps.querySelectorAll('li')).map((li) => li.textContent)).toEqual([
      'Done: Step 1',
      'Not finished: Step 2',
      'Pending: Step 3',
    ]);
    expect(steps.querySelector('[aria-current]')).toBeNull();
    expect(steps.querySelector('.spin')).toBeNull();
    // The pending look: the same dashed circle and ink as the pending step.
    const [, unfinished, pending] = Array.from(steps.querySelectorAll('li'));
    expect(unfinished?.querySelector('circle[stroke-dasharray]')).not.toBeNull();
    expect(unfinished?.querySelector('svg')?.outerHTML).toBe(
      pending?.querySelector('svg')?.outerHTML,
    );
    expect(unfinished?.lastElementChild?.className).toBe(pending?.lastElementChild?.className);
  });

  it('starts folded to its header once every step is done', () => {
    show(<PlanCard item={plan(['completed', 'completed'])} />);
    const header = buttonWith('Plan');
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(controlled(header).hidden).toBe(true);
    click(header);
    expect(controlled(header).hidden).toBe(false);
  });

  it('keeps the user’s choice when the plan changes', () => {
    const { rerender } = render(<PlanCard item={plan(['in_progress', 'pending'])} />);
    click(buttonWith('Plan'));
    rerender(<PlanCard item={plan(['completed', 'in_progress'])} />);
    expect(buttonWith('Plan').getAttribute('aria-expanded')).toBe('false');
    expect(buttonWith('Plan').textContent).toContain('1/2');
  });
});

describe('FilesCard', () => {
  const item: FilesChangedItem = {
    key: 'e20',
    seq: 20,
    ts: TS,
    kind: 'files-changed',
    turnId: 't-1',
    files: [
      {
        path: 'osint_multi_speed-trap_qr/challenge.toml',
        change: 'modified',
        previousPath: null,
        added: 3,
        removed: 0,
      },
      {
        path: 'osint_multi_speed-trap_qr/README.2.md',
        change: 'modified',
        previousPath: null,
        added: 1,
        removed: 1,
      },
      { path: 'assets/map.png', change: 'added', previousPath: null, added: null, removed: null },
    ],
    totalFiles: 5,
    linesAdded: 9,
    linesRemoved: 1,
  };

  it('lists the files with their counts and the files left out', () => {
    show(<FilesCard item={item} onReview={null} />);
    const card = document.querySelector('section');
    expect(card?.getAttribute('aria-label')).toBe('5 files changed');
    expect(Array.from(card?.querySelectorAll('li') ?? []).map((li) => li.textContent)).toEqual([
      'osint_multi_speed-trap_qr/challenge.toml, modifiedadded +3',
      'osint_multi_speed-trap_qr/README.2.md, modifiedadded +1removed −1',
      'assets/map.png, addedbinary',
      'and 2 more files',
    ]);
    expect(document.querySelector('button')).toBeNull();
  });

  it('links to the Review panel when there is one', () => {
    const onReview = vi.fn();
    show(<FilesCard item={item} onReview={onReview} />);
    click(button('Review'));
    expect(onReview).toHaveBeenCalledOnce();
  });
});

describe('TaskStrip', () => {
  const task: RunningTaskView = {
    taskId: 'b1',
    kind: 'monitor',
    title: 'Wait until every PR #95 check reaches a final state',
    command: null,
    summary: '3/5 checks',
    canStop: true,
    toolCallId: null,
    seq: 30,
    startedAt: '2026-12-10T21:51:00.000Z',
  };

  it('draws nothing while no task runs', () => {
    const container = show(<TaskStrip sessionId={SESSION_ID} status="running" tasks={[]} />);
    expect(container.innerHTML).toBe('');
  });

  it('shows each running task with its duration and a stop button only when stoppable', () => {
    vi.useFakeTimers({ now: Date.parse(TS) });
    try {
      show(
        <TaskStrip
          sessionId={SESSION_ID}
          status="running"
          tasks={[
            task,
            {
              ...task,
              taskId: 'b2',
              kind: 'shell',
              title: 'pnpm dev',
              summary: null,
              canStop: false,
              seq: 31,
            },
          ]}
        />,
      );
      const strip = document.querySelector('section[aria-label="Background tasks"]');
      expect(Array.from(strip?.querySelectorAll('li') ?? []).map((li) => li.textContent)).toEqual([
        'Wait until every PR #95 check reaches a final state · 3/5 checks, running for 9m',
        'pnpm dev, running for 9m',
      ]);
      expect(strip?.querySelectorAll('button[aria-label="Stop task"]')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts the tasks beyond three', () => {
    show(
      <TaskStrip
        sessionId={SESSION_ID}
        status="running"
        tasks={['a', 'b', 'c', 'd', 'e'].map((taskId, seq) => ({ ...task, taskId, seq }))}
      />,
    );
    expect(document.querySelectorAll('li')).toHaveLength(3);
    expect(document.body.textContent).toContain('2 more tasks running');
  });
});

describe('UserBubble', () => {
  it('copies the prompt and says so', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    show(<UserBubble text="Lance les cinq workers" />);
    await act(async () => {
      button('Copy message').click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('Lance les cinq workers');
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Copied');
  });

  it('says when the clipboard is not available', async () => {
    vi.stubGlobal('navigator', {});
    show(<UserBubble text="x" />);
    await act(async () => {
      button('Copy message').click();
      await Promise.resolve();
    });
    expect(button('Copy failed')).toBeDefined();
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      'Could not copy the message',
    );
  });
});

describe('ChatTimeline', () => {
  const opening: SessionEvent[] = [
    makeEvent(1, 'session.created', {
      name: 'x',
      repoUrl: null,
      driver: 'fake',
      sandboxId: SANDBOX_ID,
    }),
    makeEvent(2, 'user.message', { commandId: '00000004-0000-4000-8000-000000000001', text: 'Go' }),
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
    makeEvent(6, 'tool.result', {
      turnId: 't-1',
      toolCallId: 'c-1',
      status: 'completed',
      output: 'a',
      exitCode: 0,
    }),
    makeEvent(7, 'assistant.delta', { turnId: 't-1', messageId: 'm-2', text: 'Tout est prêt.' }),
  ];
  const completed = [
    ...opening,
    makeEvent(8, 'files.changed', {
      turnId: 't-1',
      files: [{ path: 'a.md', change: 'added', previousPath: null, added: 2, removed: null }],
      totalFiles: 1,
      linesAdded: 2,
      linesRemoved: 0,
    }),
    makeEvent(60, 'turn.completed', {
      turnId: 't-1',
      stopReason: 'end_turn',
      usage: { inputTokens: 18_420, outputTokens: 1_310 },
    }),
  ];

  /**
   * Renders the chat of a log.
   *
   * @param events - The log (seqs may skip: only the order matters here).
   * @returns The rerender function.
   */
  function chat(events: SessionEvent[]) {
    const timeline = buildTimeline(events);
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <ChatTimeline
          sessionId={SESSION_ID}
          timeline={timeline}
          queued={[]}
          status={timeline.status}
        />
      </QueryClientProvider>,
    );
  }

  it('shows every step of the running turn, and the thinking indicator', () => {
    chat(opening);
    const text = document.body.textContent;
    expect(text).toContain('Je regarde.');
    expect(text).toContain('Ran ls');
    expect(text).toContain('Tout est prêt.');
    expect(text).not.toContain('Worked for');
    // The agent's last message is still streaming: it is writing, not thinking (QA3).
    expect(text).toContain('Writing');
    expect(text).not.toContain('Thinking');
  });

  it('says Thinking while the running turn is between messages', () => {
    chat(opening.slice(0, 6));
    const text = document.body.textContent;
    expect(text).toContain('Ran ls');
    expect(text).toContain('Thinking');
    expect(text).not.toContain('Writing');
  });

  it('folds a completed turn under "Worked for", keeping its last message and files', () => {
    chat(completed);
    const head = buttonWith('Worked for');
    expect(head.textContent).toBe('Worked for 57s, 2 steps');
    expect(head.getAttribute('aria-expanded')).toBe('false');
    let text = document.body.textContent;
    expect(text).not.toContain('Je regarde.');
    expect(text).not.toContain('Ran ls');
    expect(text).toContain('Tout est prêt.');
    expect(text).toContain('1 file changed');
    expect(text).not.toContain('Thinking');

    click(head);
    expect(buttonWith('Worked for').getAttribute('aria-expanded')).toBe('true');
    expect(buttonWith('Worked for').textContent).toBe(
      'Worked for 57s · 18,420 in · 1,310 out tokens, 2 steps',
    );
    text = document.body.textContent;
    expect(text).toContain('Je regarde.');
    expect(text).toContain('Ran ls');
    // The steps come back at their place: before the last message.
    expect(text.indexOf('Ran ls')).toBeLessThan(text.indexOf('Tout est prêt.'));

    click(buttonWith('Worked for'));
    expect(document.body.textContent).not.toContain('Ran ls');
  });

  it('shows a plain "Worked for" line for a turn without steps', () => {
    chat([
      ...opening.slice(0, 3),
      makeEvent(4, 'tool.updated', { turnId: 't-1', toolCallId: 'x' }),
      makeEvent(9, 'assistant.delta', { turnId: 't-1', messageId: 'm', text: 'Oui.' }),
      makeEvent(10, 'turn.completed', { turnId: 't-1', stopReason: 'end_turn' }),
    ]);
    expect(
      Array.from(document.querySelectorAll('button')).some((b) =>
        b.textContent.includes('Worked for'),
      ),
    ).toBe(false);
    expect(document.body.textContent).toContain('Worked for 7s');
  });

  it('keeps the token usage on the plain "Worked for" line of a turn without steps', () => {
    chat([
      ...opening.slice(0, 3),
      makeEvent(4, 'tool.updated', { turnId: 't-1', toolCallId: 'x' }),
      makeEvent(9, 'assistant.delta', { turnId: 't-1', messageId: 'm', text: 'Oui.' }),
      makeEvent(10, 'turn.completed', {
        turnId: 't-1',
        stopReason: 'max_tokens',
        usage: { inputTokens: 18_420, outputTokens: 1_310 },
      }),
    ]);
    expect(document.body.textContent).toContain(
      'Worked for 7s · max tokens · 18,420 in · 1,310 out tokens',
    );
  });

  it('keeps logs without rich data as they were: every call, then the turn end line', () => {
    chat([
      ...opening.slice(0, 4),
      makeEvent(5, 'tool.call', {
        turnId: 't-1',
        toolCallId: 'c-1',
        name: 'Bash',
        title: 'ls',
        kind: 'execute',
        input: {},
      }),
      makeEvent(6, 'tool.call', {
        turnId: 't-1',
        toolCallId: 'c-2',
        name: 'Bash',
        title: 'pwd',
        kind: 'execute',
        input: {},
      }),
      makeEvent(9, 'turn.completed', { turnId: 't-1', stopReason: 'end_turn' }),
    ]);
    const text = document.body.textContent;
    expect(text).toContain('Je regarde.');
    expect(buttonWith('ls')).toBeDefined();
    expect(buttonWith('pwd')).toBeDefined();
    expect(text).not.toContain('tool calls');
    expect(text).toContain('Worked for 6s');
  });
});
